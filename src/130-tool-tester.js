// =====================================================================
// Tool: Outbound rule tester (simulation only, never places a call)
// =====================================================================
const inRanges = (value, ranges) => ranges.some(([a, b]) => Number(value) >= Number(a) && Number(value) <= Number(b));

// Extensions that are not users. Call flow apps (RoutePoint) are system-wide: never in a department.
const SYSTEM_KINDS = { RoutePoint: 'call flow app', Queue: 'queue', RingGroup: 'ring group', IVR: 'digital receptionist' };
const SYSTEM_QUERIES = [
  `/Peers?$select=Number,Name,Type&$expand=MemberOf($select=GroupID,Name,IsPrimary)&$filter=${Object.keys(SYSTEM_KINDS).map((k) => `Type eq '${k}'`).join(' or ')}&$orderby=Number`,
  '/CallFlowApps?$select=Number,Name&$orderby=Number',
];
async function loadSystemExtensions() {
  return (await firstWorking(SYSTEM_QUERIES)).map((p) => {
    const type = p.Type || 'RoutePoint';
    return {
      Number: String(p.Number), name: p.Name || '', kind: SYSTEM_KINDS[type], callerId: '',
      depts: type === 'RoutePoint' ? [] : (p.MemberOf || []).filter((g, _, all) => g.IsPrimary || !all.some((x) => x.IsPrimary)).map((g) => ({ id: String(g.GroupID), name: g.Name || '' }))
        .filter((d) => d.name && !isHiddenDept(d.name)),
    };
  }).filter((p) => p.kind);
}

const ruleNumbers = (r) => String(r.Prefix || '').split(/[,;\s]+/).filter(Boolean);

function testRule(r, num, ext, deptIds, depts, emergency = false) {
  const any = { ok: true, any: true, text: 'any' };
  const prefixes = ruleNumbers(r);
  const len = rangesToText(r.NumberLengthRanges);
  const dn = rangesToText(r.DNRanges);
  const checks = {
    prefix: prefixes.length ? { ok: prefixes.some((p) => (emergency ? num === p : num.startsWith(p))), text: prefixes.join(', ') } : emergency ? { ok: false, text: 'no number set' } : any,
    len: len ? { ok: inRanges(num.length, parseRanges(len)), text: len } : any,
    dn: dn ? { ok: /^\d+$/.test(ext) && inRanges(ext, parseRanges(dn)), text: dn } : any,
    dept: r.GroupIds?.length ? { ok: r.GroupIds.some((id) => deptIds.includes(id)), text: ruleDepts(r, depts).join(', ') } : any,
  };
  // Extensions and departments are alternatives in 3CX: when a rule has both, one match is enough
  if (dn && r.GroupIds?.length) {
    if (checks.dn.ok) checks.dept.soft = !checks.dept.ok;
    else if (checks.dept.ok) checks.dn.soft = true;
  }
  return { r, emergency, checks, match: Object.values(checks).every((c) => c.ok || c.soft) };
}

// Caller ID in the order 3CX documents: outbound rule, user, default of the trunk, main trunk number.
// value null = not known, '' = empty in 3CX
function callerIdOf(route, ext, user, trunk) {
  const known = (v, has, why) => (has && v !== undefined ? { value: String(v || '').trim() } : { value: null, why });
  const sources = [
    { value: String(route.CallerID || '').trim(), from: 'outbound rule' },
    { ...known(user?.callerId, user, !ext ? 'no extension' : user ? 'not available' : 'unknown user'), from: 'user' },
    { ...known(trunk?.callerId, trunk, 'not available'), from: 'trunk default' },
    { ...known(trunk?.mainNumber, trunk, 'not available'), from: 'main trunk number' },
  ];
  // An unknown source stops the search: anything after it would be a guess
  const used = sources.find((x) => x.value !== '');
  return { sources, used };
}

function mountTester(root, ctx) {
  const kit = toolKit(root, ctx, {
    filters: ['num', 'ext', 'dept'],
    top: `<label>Dialed number<input data-r="num" placeholder="0612345678, 0031201234567" style="width:320px"></label>
      <label>From extension<input data-r="ext" list="tx-ext-list" placeholder="e.g. 101" style="width:190px" autocomplete="off"><datalist id="tx-ext-list" data-r="extlist"></datalist></label>
      <label>Department<select data-r="dept"><option value="">From extension</option></select></label>
      <button data-r="move" class="tx-b" style="display:none"></button>`,
    render: () => run(), load, buttons: () => { $('csv').disabled = !tested.length; $('csv').title = tested.length ? '' : 'Enter a number first'; },
  });
  const { $, status } = kit;
  let data = { rules: [], depts: [], trunks: [] };
  let users = [];     // everything that can call out: users and system extensions
  let emergency = [];
  let emergencyLoaded = false;
  let ready = false;
  let tested = [];    // the rows of the CSV: one per number and route

  async function load() {
    ready = false;
    status('Loading rules and users...');
    try {
      data = await loadOutbound(TRUNKS_TESTER);
      const notes = [];
      const part = (p, what) => p.catch(() => { notes.push(`${what} could not be loaded.`); return null; });
      const [list, system, sos] = await Promise.all([
        part(loadUserList(USERS_TESTER), 'Users'),
        part(loadSystemExtensions(), 'Call flow apps and other system extensions'),
        part(firstWorking(EMERGENCY_QUERIES), 'Emergency numbers'),
      ]);
      const known = list?.users || [];
      users = [...known, ...(system || []).filter((p) => !known.some((u) => u.Number === p.Number))].sort((a, b) => cmp(a.Number, b.Number));
      // Emergency rules go first; some 3CX versions may also return them in the normal list
      const sosRules = [...(sos || []).map(stripOdata), ...data.rules.filter((r) => r.EmergencyRule)];
      emergency = sosRules.filter((r, k) => sosRules.findIndex((x) => x.Id === r.Id) === k).sort(byPrio);
      data.rules = data.rules.filter((r) => !emergency.some((e) => e.Id === r.Id));
      emergencyLoaded = !!sos || emergency.length > 0;
      $('extlist').innerHTML = users.map((u) => `<option value="${esc(u.Number)}">${esc(u.name)}${u.kind ? ` (${u.kind})` : ''}</option>`).join('');
      kit.fill('dept', options(data.depts.map((d) => [d.id, d.name]), 'From extension'));
      ready = true;
      status('Simulation, no call is placed. The trunk template or provider can still change the caller ID.' + notes.map((n) => ' ' + n).join(''));
      run();
      return '';
    } catch (e) {
      status('Error: ' + errorText(e));
      return errorText(e);
    }
  }

  // What one route does with a number: digits sent, caller ID and where that comes from
  function routeInfo(x, num, ext, user) {
    const trunk = data.trunks.find((t) => t.id === x.TrunkId && !t.ruleOnly);
    const { sources, used } = callerIdOf(x, ext, user, trunk);
    const callerId = !used ? '<span class="tx-no">none set</span>'
      : used.value === null ? `<span class="tx-muted">depends on ${used.from}</span>`
      : `<b>${esc(used.value)}</b> <span class="tx-muted">from ${used.from}</span>`;
    return { trunk, sources, used, callerId, name: esc(trunkName(x, data.trunks)),
      dials: (x.Prepend || '') + num.slice(Number(x.StripDigits) || 0) + (x.Append || '') };
  }

  // All rules in the order 3CX checks them: emergency rules are forced, so they are always on top.
  // Fields that nothing was entered for are listed, but not judged.
  function ruleList(all, hit, num, ext, user) {
    const from = !!(num || ext || $('dept').value);
    const cell = (c, judge = true) => {
      const plain = !judge || c.any || c.soft;
      return `<div class="tx-wrap ${plain ? 'tx-faint' : c.ok ? 'tx-ok' : 'tx-no'}"${c.soft ? ' title="No match, but the extension or the department is enough"' : ''}>${plain ? '' : c.ok ? '✓ ' : '✕ '}${esc(c.text)}</div>`;
    };
    const routes = (r) => (r.Routes || []).filter(routeSet).map((x) => {
      const { name, used } = routeInfo(x, num, ext, user);
      const cid = !used ? 'no caller ID' : used.value === null ? `depends on ${used.from}` : used.value;
      return `<div>${name} <span class="tx-faint">${esc(cid)}</span></div>`;
    }).join('') || '<span class="tx-faint">No trunk</span>';
    const none = emergency.length ? '' : `<div class="tx-r" style="--cols:1fr"><div class="tx-no">${emergencyLoaded
      ? 'No emergency numbers are set in 3CX.' : 'Emergency numbers could not be loaded.'}</div></div>`;
    return `<div class="tx-list" style="--cols:36px minmax(150px,1.3fr) minmax(80px,.8fr) 70px minmax(90px,.8fr) minmax(110px,1fr) minmax(190px,1.5fr) 96px">
      <div class="tx-r tx-h" style="position:static"><div>#</div><div>Rule</div><div>Prefix</div><div>Length</div><div>Extension</div><div>Department</div><div>Trunk and caller ID</div><div>Result</div></div>
      ${none}${all.map((t) => `<div class="tx-r ${t === hit ? 'tx-hitrow' : ''}"><div class="tx-faint">${t.emergency ? '' : data.rules.indexOf(t.r) + 1}</div>
        <div class="tx-wrap">${t.emergency ? '<span class="tx-badge rem">emergency</span> ' : ''}${esc(t.r.Name)}</div>
        ${cell(t.checks.prefix, !!num)}${cell(t.checks.len, !!num)}${cell(t.checks.dn, from)}${cell(t.checks.dept, from)}<div class="tx-wrap">${routes(t.r)}</div>
        <div>${t === hit ? '<span class="tx-badge new">used</span>' : num && t.match ? '<span class="tx-badge" title="Also matches, but a rule above it is used first">later match</span>' : ''}</div></div>`).join('')}
    </div>`;
  }

  function routeTable(routes, num, ext, user) {
    const notes = [];
    const rows = routes.map((x, i) => {
      const { trunk, sources, used, callerId, name, dials } = routeInfo(x, num, ext, user);
      if (trunk?.reformats) notes.push(`${trunk.name} has caller ID reformatting rules, so the number it sends can look different.`);
      if (user?.kind && used?.from !== 'outbound rule') notes.push(`If this ${user.kind} forwards an incoming call, the original caller's number may be sent instead, depending on the trunk settings.`);
      return `<div class="tx-r"><div class="tx-faint">${i ? 'then' : 'first'}</div><div class="tx-wrap"><b>${name}</b></div>
        <div class="tx-wrap"><code>${esc(dials)}</code></div><div class="tx-wrap">${callerId}</div>
        ${sources.map((c) => `<div class="tx-wrap ${c === used && c.value ? 'tx-ok' : 'tx-faint'}">${esc(c.value === null ? c.why : c.value || '–')}</div>`).join('')}</div>`;
    }).join('');
    return `<div class="tx-list tx-cid" style="--cols:50px minmax(110px,1fr) minmax(120px,1fr) minmax(170px,1.5fr) repeat(4,minmax(95px,.9fr))">
      <div class="tx-r tx-h" style="position:static"><div></div><div>Trunk</div><div>Dials</div><div>Caller ID</div><div>Outbound rule</div><div>User</div><div>Trunk default</div><div>Main number</div></div>
      ${rows}</div>${[...new Set(notes)].map((n) => `<div class="tx-muted" style="margin:-4px 0 12px">${esc(n)}</div>`).join('')}`;
  }

  function run() {
    if (!ready) return;
    const nums = $('num').value.split(/[,;\n]+/).map((n) => n.replace(/[^\d+*#]/g, '')).filter(Boolean);
    const ext = $('ext').value.trim();
    const user = users.find((u) => u.Number === ext);
    // First option = the departments the user is in now; any other option is a what-if and changes nothing in 3CX
    const currentIds = (user?.depts || []).map((d) => Number(d.id));
    const currentNames = (user?.depts || []).map((d) => d.name).join(', ') || 'no department (system-wide)';
    $('dept').options[0].text = user ? `Current: ${currentNames}` : 'From extension';
    const picked = Number($('dept').value) || null;
    const pickedName = picked && data.depts.find((d) => d.id === picked)?.name;
    const deptIds = picked ? [picked] : currentIds;
    const canMove = picked && user && !user.kind && !currentIds.includes(picked);
    $('move').style.display = canMove ? '' : 'none';
    $('move').textContent = `Move user to ${pickedName}`;
    const who = ext && (user ? `${ext} ${user.name}${user.kind ? ` (${user.kind})` : ''}` : `${ext} (unknown extension, tested without department)`);
    const from = [who, picked ? `tested in ${pickedName}` : user && currentNames].filter(Boolean).join(', ');
    const ruleLabel = (t) => (!t ? 'no matching rule' : t.emergency ? `emergency rule: ${t.r.Name || t.r.Prefix}` : `rule ${data.rules.indexOf(t.r) + 1}: ${t.r.Name}`);

    const testAll = (num, ids) => [
      ...emergency.map((r) => testRule(r, num, ext, ids, data.depts, true)),
      ...data.rules.map((r) => testRule(r, num, ext, ids, data.depts))];

    tested = [];
    if (!nums.length) {
      kit.sync();
      $('list').innerHTML = `<section class="tx-res"><h3>Enter a number to see which rule 3CX would use.</h3>${ruleList(testAll('', deptIds), null, '', ext, user)}</section>`;
      return;
    }
    $('list').innerHTML = nums.map((num) => {
      const all = testAll(num, deptIds);
      const hit = all.find((t) => t.match);
      const routes = (hit?.r.Routes || []).filter(routeSet);
      for (const x of routes.length ? routes : [null]) {
        const { used, dials } = x ? routeInfo(x, num, ext, user) : {};
        tested.push([num, ext, picked ? pickedName : user ? currentNames : '', hit ? hit.r.Name : 'no matching rule', x ? trunkName(x, data.trunks) : '', dials ?? '', used?.value ?? '', used?.from ?? '']);
      }
      let compare = '';
      if (picked && user) {
        const now = testAll(num, currentIds).find((t) => t.match);
        compare = `<div class="tx-now">Current department (${esc(currentNames)}): ` + (now?.r === hit?.r
          ? 'same result' : `<b>${esc(ruleLabel(now))}</b>`) + '</div>';
      }
      const head = hit
        ? `<div class="tx-hit">Uses ${esc(ruleLabel(hit))}</div>` + (routes.length
          ? routeTable(routes, num, ext, user)
          : '<div class="tx-miss">This rule has no trunk, so the call has no route out.</div>')
        : '<div class="tx-miss">No rule matches this number.</div>';
      return `<section class="tx-res"><h3>${esc(num)} <span class="tx-muted">${from ? 'from ' + esc(from) : 'no extension given'}</span></h3>${compare}${head}
        ${ruleList(all, hit, num, ext, user)}</section>`;
    }).join('');
    kit.sync();
  }

  // --- Move the user to the picked department, keeping the role ---
  $('move').onclick = async () => {
    const user = users.find((u) => u.Number === $('ext').value.trim()), target = data.depts.find((d) => d.id === Number($('dept').value));
    if (!user || user.kind || !target || kit.busy) return;
    const who = `${user.Number} ${user.name}`;
    let now;
    try { now = await readUserDept(user.Number); } catch (e) { return status(`Error: ${errorText(e)}\nNothing was changed.`); }
    if (now.shown.length > 1) return status(`${who} has a role in several departments. Change this in 3CX itself. Nothing was changed.`);
    if (!now.role) return status(`The role of ${who} could not be read. Nothing was changed.`);
    if (!(await preview({
      title: `Move ${who} to ${target.name}`, note: 'This changes the user in 3CX. Office hours, holidays and what the user can see may change with it.',
      head: ['User', 'What', 'Now', 'New'], rows: [[who, 'Department', now.shown[0].Name, target.name], [who, 'Role', now.role, `${now.role} (stays the same)`]], action: 'Move', file: 'move-user',
    }))) return;
    const typed = { num: $('num').value, ext: $('ext').value };
    await kit.batch({
      title: `Move ${who}`, items: [user], noun: 'user', verb: 'Moving', done: `now in ${target.name}`, label: () => who,
      fn: async (u, undo) => {
        const { from, role, problem } = await moveUserDept(u.Number, target.id);
        undo.add({ label: who, rows: [['Department', target.name, from.name]], fn: undoMoveDept(u.Number, from.id, target.id) });
        return problem ? { state: 'warn', text: problem } : { text: `role ${role}` };
      },
      after: ([r]) => { if (r.state === 'ok') kit.setFilters(typed); },
    });
  };
  $('csv').onclick = () => downloadCsv(`3cx-rule-test-${today()}.csv`, [['Number', 'From', 'Department', 'Rule', 'Trunk', 'Dials', 'Caller ID', 'Caller ID from'], ...tested]);

  load();
  return kit.handle();
}
