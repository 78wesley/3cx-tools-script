// =====================================================================
// Tool: Health check (reads only)
// =====================================================================
// Reads phones, users, DID numbers and every place that points to an extension (see loadRefs), and lists what looks
// wrong or is worth a look, each with a link to the tool where it is fixed. Each source is optional: what can't be read
// is named, the other checks still run.
const HEALTH_SOURCES = {
  devices: ['phones', () => firstWorking(SIP_DEVICES)],
  users: ['users', () => firstWorking([
    '/Users?$select=Id,Number,FirstName,LastName,EmailAddress,Enabled,IsRegistered&$expand=Phones($select=MacAddress)&$orderby=Number',
    '/Users?$select=Id,Number,FirstName,LastName,EmailAddress,IsRegistered&$expand=Phones($select=MacAddress)&$orderby=Number',
    '/Users?$select=Id,Number,FirstName,LastName,EmailAddress&$orderby=Number',
  ])],
  dids: ['DID numbers', () => firstWorking(['/DidNumbers?$expand=RoutingRule($select=Id)', '/DidNumbers'])],
  trunks: ['trunks', () => firstWorking(TRUNK_DIDS)],
  refs: ['queues, ring groups, rules and forwarding', () => loadRefs()],
};

// The checks, from what could be read; a check whose source is missing is left out. An item: { a, b, c, link }; link opens
// the tool to fix it, as { tool, params }. A check's own link opens that tool for all its items.
function healthChecks(s) {
  const out = [];
  const add = (id, level, title, hint, items, needs, link = null) => { if (needs.every((k) => s[k])) out.push({ id, level, title, hint, items, link }); };
  const now = Date.now();
  const who = (u) => `${u.Number} ${`${u.FirstName || ''} ${u.LastName || ''}`.trim()}`.trim();
  const to = (tool, filters, more = {}) => ({ tool, params: { filters, ...more } });
  // One row per phone: a phone with lines for several extensions has a row for each in SipDevices
  const phones = s.devices ? [...new Map(s.devices.map(sipDevice).filter((d) => d.mac).map((d) => [d.mac, d])).values()] : [];
  const phoneItem = (d, extra, link) => ({ a: `${d.number} ${d.name}`.trim(), b: `${d.model} · ${d.mac}`, c: extra, link });

  add('offline', 'warn', 'Phones offline', '3CX has these IP phones, but they are not registered now.',
    phones.filter((d) => d.online === false).map((d) => phoneItem(d, d.prov, to('routers', { search: d.mac, show: 'all' }))), ['devices'], to('routers', { online: 'off', show: 'all' }));
  add('firmware', 'info', 'Phones with a firmware update', 'Upgrade them in Phone firmware.',
    phones.filter((d) => d.fwOutdated).map((d) => phoneItem(d, d.fwVersion ? 'now ' + d.fwVersion : '', to('firmware', { search: d.mac, fw: 'update' }))), ['devices'], to('firmware', { fw: 'update' }));
  add('rps', 'info', 'Phones with an expired RPS entry', 'Only matters for a phone that is reset or replaced. Renew it in Phone RPS.',
    phones.filter((d) => d.capable && (d.expires == null || d.expires < now)).map((d) => phoneItem(d, d.expires == null ? 'no date' : 'expired ' + new Date(d.expires).toLocaleDateString(), to('rps', { search: d.mac, rps: 'expired' }))),
    ['devices'], to('rps', { rps: 'expired' }));

  const users = s.users || [];
  add('email', 'info', 'Users without an email address', 'They get no welcome email, voicemail or missed call emails. Fill them in with Edit users.',
    users.filter((u) => !u.EmailAddress).map((u) => ({ a: who(u), b: '', c: '', link: to('usersheet', { search: String(u.Number), missing: 'email' }) })), ['users'], to('usersheet', { missing: 'email' }));
  if (users.some((u) => 'IsRegistered' in u) && users.some((u) => Array.isArray(u.Phones))) {
    add('nophone', 'info', 'Users without a phone or app', 'No IP phone in 3CX and not registered with an app now. The link shows where the extension is used, before you remove it.',
      users.filter((u) => !(u.Phones || []).length && u.IsRegistered === false).map((u) => ({ a: who(u), b: '', c: '', link: to('usage', { search: String(u.Number) }) })), ['users']);
  }

  const r = s.refs, data = r?.data || {};
  const memberOf = new Map(); // number -> ['Queue 800 Sales', ...]
  for (const p of r?.places || []) if (p.kind === 'list' && p.field !== 'Managers') memberOf.set(p.number, [...(memberOf.get(p.number) || []), p.owner]);
  const group = (x, type) => ({ a: `${x.Number} ${x.Name || ''}`.trim(), b: '', c: '', link: { tool: 'members', params: { group: { type, number: String(x.Number) } } } });
  if (data.queues) add('emptyq', 'warn', 'Queues without agents', 'Calls to these queues reach nobody.', data.queues.filter((q) => !(q.Agents || []).length).map((q) => group(q, 'queue')), ['refs']);
  if (data.ringGroups) add('emptyrg', 'warn', 'Ring groups without members', 'Calls to these ring groups reach nobody.', data.ringGroups.filter((g) => !(g.Members || []).length).map((g) => group(g, 'ringgroup')), ['refs']);
  if (users.some((u) => 'Enabled' in u)) {
    add('disabled', 'warn', 'Disabled users in queues or ring groups', 'They are still agents or members, but cannot take calls.',
      users.filter((u) => u.Enabled === false && memberOf.has(String(u.Number))).map((u) => ({ a: who(u), b: memberOf.get(String(u.Number)).join(', '), c: '', link: to('memberships', { search: String(u.Number) }) })), ['users', 'refs']);
  }

  // Forwarding to external numbers: calls that leave the PBX at the company's cost (and a known abuse route)
  if (data.users?.some((u) => Array.isArray(u.ForwardingProfiles))) {
    const items = [];
    for (const u of data.users) for (const p of u.ForwardingProfiles || []) {
      eachDest(p, (d, path) => { if (d.To === 'External' && (d.External || d.Number)) items.push({ a: who(u), b: fwdLabel(p, path), c: d.External || d.Number }); });
    }
    add('external', 'info', 'Forwarding to external numbers', 'Check that each number is meant: these calls go out over your trunks. Change them in the forwarding of the user in 3CX.', items, ['refs']);
  }

  // Places that point to an extension that does not exist (deleted, or renumbered)
  if (r) {
    add('broken', 'warn', 'Destinations that do not exist', 'These point to an extension, queue or other number that 3CX does not have. The link lets you point them to another one.',
      r.places.filter((p) => p.number && p.kind !== 'info' && !r.cx.peers.has(p.number)).map((p) => ({ a: p.owner, b: p.what, c: p.number, link: to('usage', { search: p.number, type: 'missing' }) })),
      ['refs'], to('usage', { type: 'missing' }));
  }

  if (s.dids) {
    const ruled = new Set((data.rules || []).map((x) => String(x.Data || '')));
    const bridge = new Set((s.trunks || []).filter(isWebMeetingTrunk).map((t) => t.Id)); // dial-in numbers of web meetings
    add('dids', 'info', 'DID numbers without a route', 'Calls to these numbers have no destination. Route them in DID numbers.',
      s.dids.filter((x) => !x.RoutingRule && !ruled.has(String(x.Number)) && !bridge.has(x.TrunkId)).map((x) => ({ a: x.Number, b: '', c: '', link: to('dids', { search: String(x.Number) }) })),
      ['dids'], to('dids', { filter: 'free' }));
  }
  return out;
}

function mountHealth(root, ctx) {
  const kit = toolKit(root, ctx, {
    filters: ['search', 'show'],
    top: `${SEARCH_FILTER('number, name, text')}
      <label>Show<select data-r="show"><option value="found">Checks that found something</option><option value="">All checks</option></select></label>`,
    tools: '<button data-r="expand">Expand all</button><button data-r="collapse">Collapse all</button><span class="tx-muted">Reads only: nothing is changed. Click an item to fix it.</span>',
    render: () => render(), load,
  });
  const { $, status } = kit;
  let checks = [], first = true;
  const tools = new Map(TOOLS.map((t) => [t.id, t.title]));
  const open = (link) => ctx.openTool(link.tool, link.params);

  const L = kit.list({
    key: (it) => it.key, csv: 'health', counts: () => `${plural(L.shown.length, 'item')} shown`,
    empty: () => (checks.length ? 'Nothing found.' : ''),
    csvCols: [{ label: 'Check', text: (it) => it.check.title }],
    cols: [
      { id: 'a', label: 'Item', w: 'minmax(180px,1fr)', val: (it) => it.a },
      { id: 'b', label: 'Detail', w: 'minmax(200px,1.3fr)', val: (it) => it.b },
      { id: 'c', label: 'More', w: 'minmax(140px,1fr)', val: (it) => it.c },
      { id: 'fix', label: '', w: '150px', sort: false, csv: false, val: () => '', html: (it) => (it.link ? `<button class="tx-b" data-open>${esc(tools.get(it.link.tool) ? 'Open in ' + tools.get(it.link.tool) : 'Open')}</button>` : '') },
    ],
    rowClass: (it) => (it.link ? 'tx-row tx-go' : ''),
    onClick: (e, it) => { if (it.link) open(it.link); return true; },
  });

  async function load() {
    status('Checking...');
    const keys = Object.keys(HEALTH_SOURCES);
    const got = await Promise.allSettled(keys.map((k) => HEALTH_SOURCES[k][1]()));
    if (kit.closed) return '';
    const s = {}, failed = [];
    got.forEach((r, i) => { if (r.status === 'fulfilled') s[keys[i]] = r.value; else failed.push(`${HEALTH_SOURCES[keys[i]][0]} (${errorText(r.reason)})`); });
    if (s.refs?.failed.length) failed.push(...s.refs.failed);
    checks = healthChecks(s).map((c) => ({ ...c, items: c.items.map((it, i) => ({ ...it, key: `${c.id}:${i}`, check: c })) }));
    kit.note(failed.length ? `Could not read: ${failed.join('; ')}. The checks that need them are left out.` : '');
    render();
    // The first time, the checks with few items start open
    if (first) {
      first = false;
      L.fold(true);
      checks.filter((c) => c.items.length && c.items.length <= 20).forEach((c) => L.unfold(c.id));
    }
    const found = checks.filter((c) => c.items.length);
    status(`${plural(checks.length, 'check')}: ${found.length ? `${found.length} found something (${plural(found.reduce((n, c) => n + c.items.length, 0), 'item')})` : 'nothing found'}.`);
    return '';
  }

  function render() {
    const match = kit.matcher($('search').value), q = $('search').value.trim();
    const groups = [];
    for (const c of checks) {
      const items = c.items.filter((it) => match(it.a, () => `${it.a} ${it.b} ${it.c}`));
      if (($('show').value === 'found' || q) && !items.length) continue;
      const mark = !c.items.length ? '<span class="tx-ok">✓</span>' : c.level === 'warn' ? '<span class="tx-warn">⚠</span>' : '<span class="tx-muted">ℹ</span>';
      groups.push({ key: c.id, rows: items, empty: 'Nothing found.',
        html: `${mark}<b>${esc(c.title)}</b><span class="tx-gr">${esc(c.hint)}</span><span class="sp"></span>
          ${c.link && c.items.length ? `<button class="tx-b" data-check="${esc(c.id)}">Open in ${esc(tools.get(c.link.tool) || c.link.tool)}</button>` : ''}
          <span class="tx-gn">${c.items.length}${items.length < c.items.length ? ` · ${items.length} shown` : ''}</span>` });
    }
    L.draw(groups.flatMap((g) => g.rows), checks.reduce((n, c) => n + c.items.length, 0), groups);
  }

  $('list').addEventListener('click', (e) => {
    const b = e.target.closest('[data-check]');
    if (b) open(checks.find((c) => c.id === b.dataset.check).link);
  });
  $('expand').onclick = () => L.fold(false);
  $('collapse').onclick = () => L.fold(true);
  load();
  return kit.handle({ resume: () => load() });
}
