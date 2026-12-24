// =====================================================================
// Tool: Queue & ring group members
// =====================================================================
const MEMBER_TYPES = {
  queue: {
    label: 'Queue', plural: 'queues', entity: 'Queues', field: 'Agents', fields: 'Number,SkillGroup',
    clean: (a) => ({ Number: a.Number, SkillGroup: a.SkillGroup || '1' }),
    make: (n) => ({ Number: n, SkillGroup: '1' }),
  },
  ringgroup: {
    label: 'Ring group', plural: 'ring groups', entity: 'RingGroups', field: 'Members', fields: 'Number',
    clean: (m) => ({ Number: m.Number }),
    make: (n) => ({ Number: n }),
  },
};

// Each tool asks only for the fields it shows. Later queries are fallbacks for other 3CX versions.
// phones: how to expand Phones, or '' for no phones
const userQueries = (fields, extra, phones = '') => {
  const base = 'Number,FirstName,LastName' + (fields ? ',' + fields : '');
  const full = base + (extra ? ',' + extra : '');
  const q = (select, expand) => `/Users?$select=${select}${expand ? `&$expand=${expand}` : ''}&$orderby=Number`;
  const role = '$expand=Rights($select=RoleName)'; // needed to recognise the user's own department
  const ph = phones ? ',' + phones : '';
  return [
    q(`${full},PrimaryGroupId`, `Groups($select=GroupId,Name;$filter=${NO_FAVORITES};${role})${ph}`),
    q(`${full},PrimaryGroupId`, `Groups($select=GroupId,Name;${role})${ph}`),
    q(full, `Groups($select=GroupId,Name;${role})${ph}`),
    q(full, `Groups($select=GroupId,Name)${ph}`),
    q(base, 'Groups($select=GroupId,Name)'),
    q(base),
  ];
};
const USERS_MEMBERS = userQueries('EmailAddress', 'IsRegistered', 'Phones($select=Name,TemplateName,MacAddress)');
const USERS_MEMBERSHIPS = userQueries('Id', 'QueueStatus');
const USERS_TESTER = userQueries('', 'OutboundCallerID');
const USERS_PHONES = userQueries('Id', '', 'Phones'); // whole phone objects, with all their settings
const USERS_BLF = userQueries('Id', 'Blfs');

// Groups also lists departments the user can only look into: for a system owner or admin that is
// every other department, with the role 'observers'. Those are not departments the user belongs to.
// If more than one real department is left, the main one (PrimaryGroupId) counts.
function mainDept(u, groups) {
  const own = groups.filter((d) => d.role !== 'observers');
  const main = own.find((d) => d.id === String(u.PrimaryGroupId));
  return main ? [main] : own;
}

// Users with departments, phones, registration and queue status, as far as this 3CX build returns them
async function loadUserList(queries) {
  const depts = await getDepartments().catch(() => []);
  const data = await firstWorking(queries);
  const users = data.map((u) => ({
    raw: stripOdata(u),
    // Departments the user has a role in (not those an admin only looks into)
    ownDepts: (u.Groups || []).filter((g) => g.Rights?.RoleName !== 'observers' && !isHiddenDept(g.Name)).length,
    id: u.Id,
    Number: String(u.Number),
    name: `${u.FirstName || ''} ${u.LastName || ''}`.trim(),
    email: u.EmailAddress || '',
    depts: mainDept(u, (u.Groups || []).map((g) => {
      const id = g.GroupId ?? g.Id;
      return { id: String(id), name: g.Name || depts.find((d) => d.id === id)?.name || '', role: g.Rights?.RoleName };
    }).filter((d) => d.name && !isHiddenDept(d.name))),
    phones: (u.Phones || []).map((p) => p.Name || p.TemplateName || p.MacAddress || 'Phone'),
    rawPhones: stripOdata(u.Phones || []),
    reg: u.IsRegistered,
    queueStatus: u.QueueStatus,
    callerId: u.OutboundCallerID, // undefined = not returned by this 3CX version
    blfs: u.Blfs,
  }));
  return {
    users,
    depts: depts.length ? depts.map((d) => ({ id: String(d.id), name: d.name }))
      : [...new Map(users.flatMap((u) => u.depts).map((d) => [d.id, d])).values()].sort((a, b) => cmp(a.name, b.name)),
    feats: {
      depts: data.some((u) => Array.isArray(u.Groups)),
      phones: data.some((u) => Array.isArray(u.Phones)),
      reg: data.some((u) => typeof u.IsRegistered === 'boolean'),
      blfs: data.some((u) => 'Blfs' in u),
    },
  };
}

const groupQueries = (entity, field, select) => [`${field}($select=${select})`, field]
  .map((x) => `/${entity}?$select=Id,Name,Number&$expand=${x}&$orderby=Number`);

function mountMembers(root, ctx) {
  const kit = toolKit(root, ctx, {
    ticks: true, filters: ['search', 'dept', 'phone', 'reg', 'filter'],
    top: `<label>Type
        <select data-r="type"><option value="queue">Queue</option><option value="ringgroup">Ring group</option></select>
      </label>
      <label><span data-r="grouplabel">Queue</span><select data-r="group" class="tx-wide"><option value="">Loading...</option></select></label>
      ${SEARCH_FILTER('1xx, john, support')}${DEPT_FILTER}
      <label>Phone
        <select data-r="phone"><option value="">Any</option><option value="yes">Has phone</option><option value="no">No phone</option></select>
      </label>
      <label>Registered
        <select data-r="reg"><option value="">Any</option><option value="yes">Registered</option><option value="no">Not registered</option></select>
      </label>
      ${SHOW_FILTER(['nonmembers', 'Not selected only'], ['changed', 'Changes only'])}`,
    tools: '<button data-r="revert" title="Back to the members 3CX has now">Discard changes</button>',
    foot: '<button data-r="save" class="tx-primary">Save</button>',
    render: () => render(), load, dirty: () => changes() > 0,
    buttons: () => { $('save').disabled = $('revert').disabled = !changes(); },
  });
  const { $, status } = kit;
  const T = () => MEMBER_TYPES[$('type').value];

  let users = [], groups = [], feats = {};
  let original = new Set(), selected = new Set(); // numbers: the members 3CX has, and those that are ticked
  let shownGroup = '', shownType = 'queue';

  const curGroup = () => groups.find((g) => String(g.Id) === $('group').value);
  const diff = () => ({ add: [...selected].filter((n) => !original.has(n)), del: [...original].filter((n) => !selected.has(n)) });
  const changes = () => { const { add, del } = diff(); return add.length + del.length; };
  const mark = (u) => { const s = selected.has(u.Number), o = original.has(u.Number); return s && !o ? 'add' : !s && o ? 'remove' : o ? 'member' : ''; };

  const L = kit.list({
    selected: () => selected, key: (u) => u.Number, empty: 'No users match the filters.', csv: 'members',
    rowClass: (u) => ({ add: 'add', remove: 'del' }[mark(u)] || ''),
    extra: () => { const { add, del } = diff(); return ` · +${add.length} / −${del.length}`; },
    cols: [
      { id: 'Number', label: 'Number', w: '100px', val: (u) => u.Number,
        html: (u) => `${feats.reg ? `<span class="tx-dot ${u.reg ? 'on' : ''}" title="${u.reg ? 'Registered' : 'Not registered'}"></span>` : ''}<b>${esc(u.Number)}</b>` },
      { id: 'Name', label: 'Name', w: 'minmax(150px,1.2fr)', val: (u) => u.name },
      { id: 'Dept', label: 'Department', w: 'minmax(130px,1fr)', val: deptNames },
      { id: 'Phone', label: 'Phone', w: 'minmax(110px,.9fr)', val: (u) => u.phones.join(', '), cls: () => 'tx-faint' },
      { id: 'Email', label: 'E-mail', w: 'minmax(160px,1.2fr)', val: (u) => u.email, cls: () => 'tx-faint' },
      { id: 'Status', label: 'Status', w: '110px', val: mark,
        html: (u) => ({ add: '<span class="tx-badge new">+ add</span>', remove: '<span class="tx-badge rem">− remove</span>', member: '<span class="tx-badge">member</span>' }[mark(u)] || '') },
    ],
  });

  async function loadUsers() {
    status('Loading users...');
    const res = await loadUserList(USERS_MEMBERS);
    ({ users, feats } = res);
    kit.fill('dept', options(res.depts.map((d) => [d.id, d.name]), 'All departments'));
    kit.able('dept', feats.depts);
    kit.able('phone', feats.phones);
    kit.able('reg', feats.reg);
  }

  // pick(group): the one to show; keep: the changes to mark again, where 3CX does not have them yet
  async function loadGroups(pick = () => false, keep = null) {
    const t = T();
    $('grouplabel').textContent = t.label;
    status(`Loading ${t.plural}...`);
    const list = await firstWorking(groupQueries(t.entity, t.field, t.fields));
    if (T() !== t) return; // type was switched again while loading
    groups = list;
    $('group').innerHTML = options(groups.map((g) => [g.Id, `${g.Number} – ${g.Name} (${(g[t.field] || []).length})`])) || `<option value="">No ${t.plural} found</option>`;
    const g = groups.find(pick);
    if (g) $('group').value = String(g.Id);
    setGroup();
    if (keep && String(curGroup()?.Id) === keep.id) {
      keep.add.forEach((n) => selected.add(n));
      keep.del.forEach((n) => selected.delete(n));
      render();
    }
    status(`${plural(groups.length, t.label.toLowerCase())}, ${plural(users.length, 'user')}. Tick the users that should be in it.`);
  }

  function setGroup() {
    original = new Set((curGroup()?.[T().field] || []).map((m) => String(m.Number)));
    selected = new Set(original);
    shownGroup = $('group').value;
    shownType = $('type').value;
    if (shownGroup) kit.store({ group: { type: shownType, id: shownGroup } });
    render();
  }

  // The changes that are not saved stay (when a save failed); fresh: drop them
  async function load(fresh = false) {
    const was = $('group').value, keep = fresh ? null : { id: was, ...diff() };
    try {
      await loadUsers();
      await loadGroups((g) => String(g.Id) === was, keep);
      return '';
    } catch (e) {
      status('Error: ' + errorText(e));
      return errorText(e);
    }
  }

  function render() {
    const match = kit.matcher($('search').value);
    const f = $('filter').value, dept = $('dept').value, phone = $('phone').value, reg = $('reg').value;
    L.draw(users.filter((u) => {
      if (!match(u.Number, () => [u.Number, u.name, u.email, deptNames(u)].join(' '))) return false;
      if (dept && !u.depts.some((d) => d.id === dept)) return false;
      if (phone && !!u.phones.length !== (phone === 'yes')) return false;
      if (reg && u.reg !== (reg === 'yes')) return false;
      const s = selected.has(u.Number);
      return f === 'sel' ? s : f === 'nonmembers' ? !s : f === 'changed' ? s !== original.has(u.Number) : true;
    }), users.length);
  }

  $('revert').onclick = () => { selected = new Set(original); render(); };
  // On cancel the dropdown goes back, so Save can never apply these changes to another group
  $('group').onchange = async () => {
    if (!(await kit.discardOk())) { $('group').value = shownGroup; return; }
    kit.hideResults();
    setGroup();
  };
  const switchType = async (pick) => {
    groups = []; // nothing can be saved until the new list is in
    $('group').innerHTML = '<option value="">Loading...</option>';
    setGroup();
    try { await loadGroups(pick); } catch (e) { status('Error: ' + errorText(e)); }
  };
  $('type').onchange = async () => {
    if (!(await kit.discardOk())) { $('type').value = shownType; return; }
    kit.hideResults();
    switchType();
  };

  $('save').onclick = async () => {
    const t = T(), g = curGroup(), { add, del } = diff();
    if (!g || !changes()) return;
    const name = (n) => users.find((u) => u.Number === n)?.name || '';
    const by = (list) => list.sort(cmp);
    const lines = [...by(add).map((n) => [n, name(n), '', 'member']), ...by(del).map((n) => [n, name(n), 'member', 'removed'])];
    if (!(await preview({
      title: `${t.label} ${g.Number} – ${g.Name}`, note: `${plural(add.length, 'user')} to add, ${del.length} to remove.`,
      head: ['Number', 'Name', 'Now', 'New'], rows: lines, action: 'Save', file: 'members',
    }))) return;
    await kit.batch({
      title: `Members of ${t.label.toLowerCase()} ${g.Number}`, items: [g], noun: t.label.toLowerCase(), label: (x) => `${t.label} ${x.Number} ${x.Name}: +${add.length} / −${del.length}`,
      fn: async (x, undo) => {
        const before = await readMembers(t, x.Id);
        await writeMembers(t, x.Id, membersWith(t, before, add, del));
        undo.add({ label: `${t.label} ${x.Number} ${x.Name}`, rows: lines.map(([n, who, was, now]) => [`${n} ${who}`, now, was || 'removed']), fn: undoMembers(t, x.Id, before, add, del) });
        const now = new Set((await readMembers(t, x.Id)).map((m) => String(m.Number)));
        const wrong = [...add.filter((n) => !now.has(n)).map((n) => `${n} is not in it`), ...del.filter((n) => now.has(n)).map((n) => `${n} is still in it`)];
        return wrong.length ? { state: 'warn', text: wrong.join(', ') } : {};
      },
    });
  };

  // The group from a link, or the last one of this browser tab
  const start = ctx.params?.group || kit.stored('group');
  if (start?.type === 'ringgroup') $('type').value = 'ringgroup';
  (async () => {
    try {
      await loadUsers();
      await loadGroups((g) => (start?.number ? String(g.Number) === start.number : String(g.Id) === start?.id));
    } catch (e) { status('Error: ' + errorText(e)); }
  })();
  return kit.handle();
}

// --- The members of one queue or ring group (t: a MEMBER_TYPES entry) ---
const readMembers = async (t, id) => stripOdata(await api(`/${t.entity}(${id})?$select=Id&$expand=${t.field}`))[t.field] || [];
const writeMembers = (t, id, list) => api(`/${t.entity}(${id})`, patchOf(id, { [t.field]: list }));
// Existing members keep their place and settings, new ones come last with the defaults
const membersWith = (t, list, add, del) => {
  const out = new Set(del), have = new Set(list.map((m) => String(m.Number)));
  return list.filter((m) => !out.has(String(m.Number))).map(t.clean).concat(add.filter((n) => !have.has(n)).map(t.make));
};
// Back to the list as it was, in its order; when the members were changed after that, only add and del are turned around
const undoMembers = (t, id, before, add, del) => async () => {
  const numbers = (list) => list.map((m) => String(m.Number)), had = numbers(before);
  const now = await readMembers(t, id), untouched = numbers(now).join() === numbers(membersWith(t, before, add, del)).join();
  const lost = before.filter((m) => del.includes(String(m.Number)) && !numbers(now).includes(String(m.Number)));
  await writeMembers(t, id, untouched ? before.map(t.clean) : [...membersWith(t, now, [], add.filter((n) => !had.includes(n))), ...lost.map(t.clean)]);
  return untouched ? '' : 'the members were changed again in 3CX after this run; only this run was turned back';
};
