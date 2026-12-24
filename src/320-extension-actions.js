// =====================================================================
// Renumber, duplicate and delete users, queues, ring groups and digital receptionists (for the Users and Call handling pages)
// =====================================================================
// 3CX cannot change the number of a user, queue, ring group or digital receptionist. To renumber one, the tool creates a
// new one with the new number and the settings of the old one (POST), points every place that names the old number to
// the new one (as Replace in Where is it used), moves a user's phones, and only then deletes the old one (DELETE). A
// user's logins (passwords, e-mail) go to the new user last, when the old one is gone and they cannot clash. Creating
// first means that nothing is lost when a step fails: the old one is still there. There is no undo: to go back,
// renumber again. They are done in an order that frees a number before it is taken again (101 → 102 after 102 → 103); a
// circle (101 ↔ 102) needs a free number in between. Queues, ring groups and digital receptionists can also be duplicated.
// Delete takes only what nothing points to (users also without a phone, and not registered now); Undo creates them again.
// entries: [{ id, number, name, key }]: the Id in 3CX, the number, a name, and the key of the row on the page.
const RENUMBER_FORMAT = '3cx-tools/renumber-backup';
// Fields a new user does not get from the old one at first: lists that are set later, and logins that must be unique
const RENUMBER_LATER = ['Id', 'Phones', 'ForwardingProfiles', 'ForwardingExceptions', 'Blfs', 'EmailAddress', 'AccessPassword', 'AuthID', 'AuthPassword',
  'DeskphonePassword', 'VMPIN', 'SIPID', 'ClickToCallId'];
const RENUMBER_LOGINS = ['AuthID', 'AuthPassword', 'AccessPassword', 'VMPIN', 'DeskphonePassword', 'SIPID'];
const RENUMBER_SECRET = ['AccessPassword', 'AuthID', 'AuthPassword', 'DeskphonePassword', 'VMPIN', 'SIPID', 'Secret'];
const MUST_KEEP = ['Number', 'FirstName', 'LastName', 'Groups', 'PrimaryGroupId'];
const FULL_USER = ['Groups($expand=Rights),Phones,ForwardingProfiles,ForwardingExceptions', 'Groups,Phones,ForwardingProfiles', 'Groups,Phones'];

// Point every destination in o from old numbers to new ones
function mapNumbers(o, map, peers) {
  const out = clone(o);
  eachDest(out, (d) => { if (map.has(String(d.Number ?? ''))) { d.Number = map.get(String(d.Number)); d.Name = peers.get(d.Number)?.name || d.Name; } });
  return out;
}
function mapKeys(xml, map, cx) {
  const keys = parseBlfs(xml);
  if (!keys) return xml;
  for (const k of keys) {
    const [n, ...rest] = String(k.value || '').split('\n');
    if (!map.has(n.trim())) continue;
    const to = map.get(n.trim());
    if (k.kind === 'CustomSpeedDial') k.value = [to, ...rest].join('\n');
    else Object.assign(k, { value: to, id: String(cx.users.get(to)?.Id ?? k.id) });
  }
  return renderBlfs(keys);
}
// A copy without passwords and other secrets, for the file
const noSecrets = (o) => (Array.isArray(o) ? o.map(noSecrets) : o && typeof o === 'object'
  ? Object.fromEntries(Object.entries(o).filter(([k]) => !RENUMBER_SECRET.includes(k) && !SNAP_SECRET.test(k)).map(([k, v]) => [k, noSecrets(v)])) : o);
const userByNumber = async (n) => (await getAll(`/Users?$filter=Number eq '${String(n).replace(/'/g, "''")}'&$select=Id,Number,FirstName,LastName`)).map(stripOdata)[0] || null;
async function readFullUser(id) {
  let last;
  for (const ex of FULL_USER) {
    try { return stripOdata(await api(`/Users(${id})?$expand=${ex}`)); } catch (e) { last = e; if (!/-> 400/.test(e.message)) throw e; }
  }
  throw last;
}
// POST to an entity set; a field 3CX refuses (named in a 400) is left out and the request sent again, unless it is one of
// keep. Resolves the fields left out
async function createEntity(set, body, keep) {
  const dropped = [];
  for (let i = 0; i <= 20; i++) {
    try { await api(`/${set}`, { method: 'POST', body: JSON.stringify(body) }); return dropped; } catch (e) {
      const reply = String(e.message).split(' -> ').slice(1).join(' -> ');
      if (!/^400/.test(reply)) throw e;
      const quoted = [...reply.matchAll(/['"]([A-Za-z0-9_]+)['"]/g)].map((m) => m[1]), keys = Object.keys(body).filter((k) => !keep.includes(k));
      const bad = keys.find((k) => quoted.includes(k)) || keys.find((k) => new RegExp(`\\b${k}\\b`).test(reply));
      if (!bad) throw e;
      delete body[bad];
      dropped.push(bad);
    }
  }
  throw new Error(`3CX refused the new ${set === 'Users' ? 'user' : 'one'}`);
}
async function createUser(body) { return createEntity('Users', body, MUST_KEEP); }

// Queues, ring groups and digital receptionists. lists: the lists in it, and how each item is sent back; src: the
// source of the references engine; peer: its type among the extensions
const RENUMBER_KINDS = {
  user: { label: 'Users', one: 'user', Kind: 'User' },
  queue: { label: 'Queues', one: 'queue', Kind: 'Queue', set: 'Queues', src: 'queues', peer: 'Queue', count: 'Agents', listQuery: 'Agents($select=Number)',
    lists: { Agents: (m) => ({ Number: m.Number, SkillGroup: m.SkillGroup || '1' }), Managers: (m) => ({ Number: m.Number }) }, members: ['Agents', 'Managers'] },
  ringgroup: { label: 'Ring groups', one: 'ring group', Kind: 'Ring group', set: 'RingGroups', src: 'ringGroups', peer: 'RingGroup', count: 'Members', listQuery: 'Members($select=Number)',
    lists: { Members: (m) => ({ Number: m.Number }) }, members: ['Members'] },
  ivr: { label: 'Digital receptionists', one: 'digital receptionist', Kind: 'Digital receptionist', set: 'Receptionists', src: 'ivrs', peer: 'IVR', count: 'Forwards', listQuery: 'Forwards',
    lists: { Forwards: ({ Id, ...f }) => f }, members: [] },
};
const ENTITY_KEEP = ['Number', 'Name'];
const entityByNumber = async (set, n) => (await getAll(`/${set}?$filter=Number eq '${String(n).replace(/'/g, "''")}'&$select=Id,Number,Name`)).map(stripOdata)[0] || null;
// The whole queue, ring group or digital receptionist, with its lists and departments
async function readFullEntity(K, id) {
  const lists = Object.keys(K.lists).join(',');
  let last;
  for (const ex of [`${lists},Groups`, lists, '']) {
    try { return stripOdata(await api(`/${K.set}(${id})${ex ? `?$expand=${ex}` : ''}`)); } catch (e) { last = e; if (!/-> 400/.test(e.message)) throw e; }
  }
  throw last;
}
// Every number in a queue, ring group or digital receptionist that is in the map becomes the new one: destinations, and
// the keys and timeouts of a digital receptionist
function mapEntity(o, map, peers) {
  const out = mapNumbers(o, map, peers);
  const n = (v) => (map.has(String(v ?? '')) ? map.get(String(v)) : v);
  if (Array.isArray(out.Forwards)) out.Forwards = out.Forwards.map((f) => (IVR_NUMBERED.has(f.ForwardType) ? { ...f, ForwardDN: n(f.ForwardDN) } : f));
  for (const k of ['TimeoutForwardDN', 'InvalidKeyForwardDN']) if (k in out) out[k] = n(out[k]);
  return out;
}
// The body to create a copy of it: without its id, the lists as 3CX takes them, the departments as roles. members: also
// the agents or members
function entityBody(K, full, number, members = true) {
  const body = Object.fromEntries(Object.entries(full).filter(([k]) => k !== 'Id' && !k.includes('@odata')));
  body.Number = number;
  for (const [f, clean] of Object.entries(K.lists)) {
    if (!members && K.members.includes(f)) delete body[f];
    else if (Array.isArray(full[f])) body[f] = full[f].map(clean);
  }
  if (Array.isArray(full.Groups)) body.Groups = full.Groups.filter((g) => !isHiddenDept(g.Name)).map((g) => ({ GroupId: g.GroupId, ...(g.Rights?.RoleName ? { Rights: { RoleName: g.Rights.RoleName } } : {}) }));
  return body;
}
// Create it; a list 3CX left out of the new one is sent again. Resolves { id, dropped }
async function createCopy(K, body) {
  const dropped = await createEntity(K.set, { ...body }, ENTITY_KEEP);
  const made = await entityByNumber(K.set, body.Number);
  if (!made) throw new Error(`3CX accepted it, but ${body.Number} was not found afterwards`);
  const again = Object.keys(K.lists).filter((f) => dropped.includes(f) && Array.isArray(body[f]));
  if (again.length) await api(`/${K.set}(${made.Id})`, patchOf(made.Id, Object.fromEntries(again.map((f) => [f, body[f]]))));
  return { id: made.Id, dropped: dropped.filter((f) => !again.includes(f)) };
}
// The order to do the users in: a user whose new number is another user's old number comes after that user
function renumberOrder(items) {
  const out = [], left = [...items];
  while (left.length) {
    const i = left.findIndex((x) => !left.some((y) => y !== x && y.old === x.new));
    out.push(...left.splice(i < 0 ? 0 : i, 1));
  }
  return out;
}


// Users as they are now: phones, registration and roles, for Delete unused (later queries for older 3CX versions)
const USERS_LIVE = [
  '/Users?$select=Id,Number,FirstName,LastName,IsRegistered&$expand=Phones($select=MacAddress),Groups($select=GroupId,Name;$expand=Rights($select=RoleName))',
  '/Users?$select=Id,Number,FirstName,LastName,IsRegistered&$expand=Phones($select=MacAddress)',
  '/Users?$select=Id,Number,FirstName,LastName,IsRegistered&$expand=Phones',
  '/Users?$select=Id,Number,FirstName,LastName',
];
// Roles that run the PBX: such a user is deleted in 3CX itself, never in bulk
const ADMIN_ROLES = { system_owners: 'a system owner', system_admins: 'a system admin' };
// Undo of deleting a user: the same number, settings and logins again (as Renumber creates a user)
const recreateUser = (full, name) => async () => {
  const n = String(full.Number);
  if (await userByNumber(n)) throw new Error('the number is used again');
  const body = Object.fromEntries(Object.entries(full).filter(([k]) => !RENUMBER_LATER.includes(k) && !k.includes('@odata')));
  body.Number = n;
  if (Array.isArray(full.Groups)) body.Groups = full.Groups.filter((g) => !isHiddenDept(g.Name)).map((g) => ({ GroupId: g.GroupId, ...(g.Rights?.RoleName ? { Rights: { RoleName: g.Rights.RoleName } } : {}) }));
  const dropped = await createUser(body), made = await userByNumber(n), notes = [];
  if (!made) throw new Error(`3CX accepted the user, but ${n} was not found afterwards`);
  const id = made.Id;
  try {
    const own = stripOdata(await api(`/Users(${id})?$select=Id&$expand=ForwardingProfiles`)), patch = {};
    if (Array.isArray(full.ForwardingProfiles)) patch.ForwardingProfiles = profilesFor(full.ForwardingProfiles, { Number: null }, { Number: n, name }, own.ForwardingProfiles || []);
    // A key for the user's own number points to the user's new Id
    if (full.Blfs) patch.Blfs = mapKeys(full.Blfs, new Map([[n, n]]), { users: new Map([[n, { Id: id }]]) });
    if (full.ForwardingExceptions?.length) patch.ForwardingExceptions = full.ForwardingExceptions.map(({ Id, ...e }) => e);
    if (Object.keys(patch).length) await api(`/Users(${id})`, patchOf(id, patch));
  } catch (e) { notes.push(`forwarding and keys not put back: ${errorText(e)}`); }
  try {
    const logins = { ...(full.EmailAddress ? { EmailAddress: full.EmailAddress } : {}), ...Object.fromEntries(RENUMBER_LOGINS.filter((k) => full[k]).map((k) => [k, full[k]])) };
    if (Object.keys(logins).length) await api(`/Users(${id})`, patchOf(id, logins));
  } catch (e) { notes.push(`logins not put back: ${errorText(e)}`); }
  if (dropped.length) notes.push(`left out: ${dropped.join(', ')}`);
  return notes.join('; ');
};

// Undo of deleting a queue, ring group or digital receptionist: the same number, settings and members again
const recreateEntity = (K, full) => async () => {
  const n = String(full.Number);
  if (await entityByNumber(K.set, n)) throw new Error('the number is used again');
  const { dropped } = await createCopy(K, entityBody(K, full, n, true));
  return dropped.length ? `left out: ${dropped.join(', ')}` : '';
};
// What each kind loses when it is deleted
const DELETE_LOSES = {
  user: 'Voicemail messages, greetings, call history and recordings of these users are lost: Undo does not bring those back.',
  queue: 'The statistics and call history of these queues are lost: Undo does not bring those back.',
};


// The number of digits of an extension on this PBX (Extension Number Length, a system setting); null when 3CX does not
// tell. 3CX refuses a user, queue, ring group or digital receptionist with another length ("Number: WARNINGS.INVALID").
let extensionDigits;
async function extensionLength() {
  if (extensionDigits === undefined) {
    try { extensionDigits = Number(stripOdata(await api('/Defs/Pbx.GetSystemParameters()'))?.ENL) || null; } catch { extensionDigits = null; }
  }
  return extensionDigits;
}
// Why a new number cannot be used, or ''. map: old number -> new number; peers: every number in 3CX now; len: the number
// of digits an extension must have, if known
function planProblem(map, peers, old, len = null) {
  const to = map.get(old);
  if (!to) return 'no new number';
  if (!/^\d+$/.test(to)) return 'not a number';
  if (len && to.length !== len) return `${to.length} digits: extensions on this PBX have ${len}`;
  if (to === old) return 'the same number';
  const twice = [...map].find(([o, n]) => n === to && o !== old);
  if (twice) return `also planned for ${twice[0]}`;
  const p = peers.get(to);
  // A number that is renumbered away itself is free after that one is done
  if (p && !(map.has(to) && map.get(to) !== to)) return `${to} exists: ${peerText(p)}`;
  // The new one is made before the old one goes, so numbers can't go round in a circle
  for (let x = to, n = 0; map.has(x) && n <= map.size; x = map.get(x), n++) if (map.get(x) === old) return 'a circle: use a free number in between';
  return '';
}

// --- Renumber: a form for the new numbers, then a preview, then the run ---
// ticked: the ticked entries; all: every entry on the page (a list can name any of them); after(results) runs after the run
async function renumberPanel(kit, kind, ticked, all, after = () => {}) {
  const K = RENUMBER_KINDS[kind], user = kind === 'user';
  kit.status('Checking the numbers...');
  let peers, len;
  try { [peers, len] = await Promise.all([loadPeers(), extensionLength()]); } catch (e) { return kit.status('Error: ' + errorText(e)); }
  kit.status('');
  const P = kit.panel(`
    <div class="tx-panel-h">Renumber ${K.label.toLowerCase()}${len ? ` <span class="tx-muted">(extensions on this PBX have ${len} digits)</span>` : ''}</div>
    <div class="tx-prow">
      <label>New numbers<select data-p="how"><option value="prefix">Other first digits (1xx becomes 2xx)</option><option value="add">Add or subtract</option><option value="list">A list: old and new number per line</option></select></label>
      <label data-p="w-prefix">First digits<span class="tx-dest"><input data-p="from" placeholder="1" style="width:70px"> become <input data-p="to" placeholder="2" style="width:70px"></span></label>
      <label data-p="w-add" style="display:none">Add (or a minus)<input data-p="add" type="number" value="100" style="width:110px"></label>
    </div>
    <textarea data-p="list" rows="5" style="display:none" placeholder="101 201&#10;102 202"></textarea>
    <div class="tx-chips tx-places" data-p="pairs" style="margin:6px 0"></div>
    ${user ? `<label class="tx-inline"><input type="checkbox" data-p="keep" checked> Keep the same logins: phones and the 3CX app keep working with the same passwords</label>
    <label class="tx-inline"><input type="checkbox" data-p="copy" checked> Save a copy of these users first (a file without passwords)</label>` : ''}
    <div class="tx-muted" style="margin:8px 0 10px">The new ${K.one} is created first; the old one is deleted only when everything else worked. ${user
      ? 'Voicemail messages and greetings of the old users are not moved, and call history and recordings keep the old number.' : 'Statistics and call history stay with the old number.'}</div>
    <div class="tx-prow" style="margin:0"><button data-p="go" class="tx-primary">Next</button><button data-p="cancel">Cancel</button></div>`);
  const find = (n) => all.find((e) => e.number === n);
  // [entry, new number] of what the form gives
  const pairs = () => {
    const how = P('how').value;
    if (how === 'list') return parseTable(P('list').value.replace(/[ \t]*[;,\t ][ \t]*/g, '\t')).rows.filter((r) => r[0]).map((r) => [find(r[0]) || { number: r[0] }, r[1] || '']);
    if (how === 'add') { const n = Number(P('add').value); return ticked.map((e) => [e, Number.isFinite(n) && /^\d+$/.test(e.number) ? String(Number(e.number) + n).padStart(e.number.length, '0') : '']); }
    const a = P('from').value.trim(), b = P('to').value.trim();
    return ticked.filter((e) => a && e.number.startsWith(a)).map((e) => [e, b + e.number.slice(a.length)]);
  };
  const plan = () => {
    const p = pairs(), map = new Map(p.filter(([e]) => e.id != null).map(([e, n]) => [e.number, n]));
    return { p, map, bad: p.map(([e, n]) => [e, n, e.id == null ? `not a ${K.one} here` : planProblem(map, peers, e.number, len)]).filter(([, , w]) => w) };
  };
  const sync = () => {
    const how = P('how').value;
    P('w-prefix').style.display = how === 'prefix' ? '' : 'none';
    P('w-add').style.display = how === 'add' ? '' : 'none';
    P('list').style.display = how === 'list' ? '' : 'none';
    const { p, map } = plan();
    P('pairs').innerHTML = p.map(([e, n]) => { const why = e.id == null ? `not a ${K.one} here` : planProblem(map, peers, e.number, len);
      return `<span>${esc(e.number)} → <b>${esc(n || '?')}</b> ${esc(e.name || '')}${why ? ` <span class="tx-no">${esc(why)}</span>` : ''}</span>`; }).join('') ||
      `<span class="tx-faint">${how === 'prefix' ? `Type the first digits${ticked.length ? '' : ', and tick what to renumber'}.` : 'Nothing yet.'}</span>`;
    P('go').disabled = !p.length || plan().bad.length > 0;
    P('go').textContent = p.length ? `Next: ${plural(map.size, K.one)}` : 'Next';
  };
  for (const n of ['how', 'from', 'to', 'add', 'list']) P(n).addEventListener('input', sync);
  P('how').onchange = sync;
  P('cancel').onclick = kit.hidePanel;
  P('go').onclick = () => {
    const { map, bad } = plan();
    if (bad.length || !map.size) return;
    renumberRun(kit, kind, all.filter((e) => map.has(e.number)), map, { keep: !!P('keep')?.checked, copy: !!P('copy')?.checked, after });
  };
  sync();
}

async function renumberRun(kit, kind, entries, map, { keep = true, copy = false, after = () => {} } = {}) {
  const K = RENUMBER_KINDS[kind], user = kind === 'user';
  kit.begin();
  kit.status(`Reading the ${K.label.toLowerCase()} and every place that points to them...`);
  let refs, items;
  try {
    refs = await loadRefs();
    const ids = new Set(entries.map((e) => e.id)), src = user ? 'users' : K.src;
    items = [];
    for (const e of entries) {
      const full = user ? await readFullUser(e.id) : await readFullEntity(K, e.id);
      const all = refs.places.filter((p) => p.number === e.number && p.kind !== 'cover');
      // A place inside one that is renumbered too is in its copy already
      items.push({ id: e.id, key: e.key, old: e.number, new: map.get(e.number), name: e.name, full, info: all.filter((p) => p.kind === 'info'),
        places: all.filter((p) => p.kind !== 'info' && !(p.src === src && ids.has(p.id))) });
    }
  } catch (e) {
    kit.end();
    return kit.status('Error: ' + errorText(e));
  }
  kit.end();
  if (kit.closed) return;
  items = renumberOrder(items);
  if (user && copy) {
    saveJson(`3cx-renumber-${location.hostname}-${today()}.json`, {
      format: RENUMBER_FORMAT, version: 1, pbx: location.host, made: new Date().toISOString(),
      users: items.map((x) => ({ old: x.old, new: x.new, name: x.name, user: noSecrets(x.full) })), places: items.flatMap((x) => x.places),
    });
  }
  kit.status('Check every change in the preview.');
  const info = items.flatMap((x) => x.info.map((p) => `${p.owner} · ${p.what} (${p.why})`));
  const rows = items.flatMap((x) => {
    const L1 = `${x.old} → ${x.new}`;
    return user ? [[L1, `User ${x.new} ${x.name}`, 'New user', '', `created with the settings of ${x.old}`],
      ...x.places.map((p) => [L1, p.owner, p.what, x.old, x.new]),
      ...(x.full.Phones || []).map((ph) => [L1, ph.Name || ph.TemplateName || 'Phone', `Phone ${ph.MacAddress}`, `on ${x.old}`, `on ${x.new}`]),
      [L1, `User ${x.old} ${x.name}`, 'Old user', 'exists', 'deleted'],
      [L1, `User ${x.new} ${x.name}`, 'Logins', '', keep ? `the same passwords as ${x.old}` : 'new passwords; welcome email']]
      : [[L1, `${K.Kind} ${x.new} ${x.name}`, `New ${K.one}`, '', `created with the settings of ${x.old}`],
        ...x.places.map((p) => [L1, p.owner, p.what, x.old, x.new]),
        [L1, `${K.Kind} ${x.old} ${x.name}`, `Old ${K.one}`, 'exists', 'deleted']];
  });
  if (!(await preview({
    title: `Renumber ${plural(items.length, K.one)}`, head: [user ? 'User' : 'Number', 'Place', 'What', 'Now', 'New'], action: 'Renumber', danger: true, file: 'renumber', rows,
    warn: ['Undo is not possible: to go back, renumber again from the new to the old numbers.',
      user ? 'Voicemail messages and greetings of the old users are not moved. Call history and recordings keep the old number.'
        : `Statistics and call history stay with the old ${K.one}${kind === 'queue' ? ', and the agents are logged in to the new queue as they are to all queues' : ''}.`,
      info.length && `Not changed: ${info.join('; ')}.`],
  }))) return kit.status('Nothing was renumbered.');
  const made = []; // copies made in this run, to point them to the numbers that are done later
  kit.hidePanel();
  await kit.batch({
    title: 'Renumber', items, noun: K.one, verb: 'Renumbering', done: 'renumbered', rest: 'The others were left as they are; see the results.',
    label: (it) => `${it.old} → ${it.new} ${it.name}`, key: (it) => it.key,
    fn: (it) => (user ? renumberUser(kit, it, map, refs, keep) : renumberEntity(kit, K, it, items, refs, made)),
    after,
  });
}

// Move every place that points to the old number. Resolves [done, failed]
async function movePlaces(it, refs, notes) {
  let done = 0, bad = 0;
  for (const item of refItems(it.places.map((p) => ({ place: p, from: it.old, to: it.new })))) {
    try {
      const r = await refRun(item, { add() {} }, refs.cx, null);
      if (r.state && r.state !== 'ok') { bad++; notes.push(`${item.label}: ${r.text}`); } else done += item.changes.length;
    } catch (e) { bad++; notes.push(`${item.label}: ${errorText(e)}`); }
  }
  return [done, bad];
}

// One user: create, own settings, places, phones, delete, logins, reprovision
async function renumberUser(kit, it, map, refs, keep) {
  const { old, full } = it, to = it.new, say = (m) => kit.status(`${old} → ${to}: ${m}`), notes = [];
  // 1. The new user (or the one an earlier run made)
  say('creating the new user...');
  let dropped = [];
  const there = await userByNumber(to);
  if (there && !(there.FirstName === full.FirstName && there.LastName === full.LastName)) throw new Error(`${to} exists`);
  if (!there) {
    const body = Object.fromEntries(Object.entries(full).filter(([k]) => !RENUMBER_LATER.includes(k) && !k.includes('@odata')));
    body.Number = to;
    if (Array.isArray(full.Groups)) body.Groups = full.Groups.filter((g) => !isHiddenDept(g.Name)).map((g) => ({ GroupId: g.GroupId, ...(g.Rights?.RoleName ? { Rights: { RoleName: g.Rights.RoleName } } : {}) }));
    dropped = await createUser(body);
  }
  const made = await userByNumber(to);
  if (!made) throw new Error(`3CX accepted the new user, but ${to} was not found afterwards`);
  const newId = made.Id;
  refs.cx.peers.set(to, { id: newId, number: to, name: it.name, type: 'Extension' });
  refs.cx.users.set(to, { Id: newId, Number: to });
  // 2. The old user's own forwarding, exceptions and keys, with every number of the plan changed
  say('copying the forwarding and keys...');
  try {
    const own = stripOdata(await api(`/Users(${newId})?$select=Id&$expand=ForwardingProfiles`));
    const patch = {};
    // Numbers first, then the statuses matched by name (so a number is changed only once)
    if (Array.isArray(full.ForwardingProfiles)) patch.ForwardingProfiles = profilesFor(mapNumbers(full.ForwardingProfiles, map, refs.cx.peers), { Number: null }, { Number: to, name: it.name }, own.ForwardingProfiles || []);
    if (full.Blfs) patch.Blfs = mapKeys(full.Blfs, map, refs.cx);
    if (full.ForwardingExceptions?.length) patch.ForwardingExceptions = mapNumbers(full.ForwardingExceptions.map(({ Id, ...e }) => e), map, refs.cx.peers);
    if (Object.keys(patch).length) await api(`/Users(${newId})`, patchOf(newId, patch));
  } catch (e) { notes.push(`forwarding and keys not copied: ${errorText(e)}`); }
  // 3. Every place that points to the old number
  say(`moving ${plural(it.places.length, 'place')}...`);
  const [placesDone, placesBad] = await movePlaces(it, refs, notes);
  // 4. The phones
  const phones = (full.Phones || []).map(({ Id, ...ph }) => ph);
  let phonesOk = true;
  if (phones.length) {
    say(`moving ${plural(phones.length, 'phone')}...`);
    let off = false;
    try {
      await api(`/Users(${it.id})`, patchOf(it.id, { Phones: [] }));
      off = true;
      await api(`/Users(${newId})`, patchOf(newId, { Phones: phones }));
      const now = stripOdata(await api(`/Users(${newId})?$select=Id&$expand=Phones`)).Phones || [];
      const lost = phones.filter((ph) => !now.some((x) => macKey(x.MacAddress) === macKey(ph.MacAddress)));
      if (lost.length) { phonesOk = false; notes.push(`3CX did not keep ${plural(lost.length, 'phone')} on ${to}: ${lost.map((ph) => ph.MacAddress).join(', ')}`); }
    } catch (e) { phonesOk = false; notes.push(`phones not moved: ${errorText(e)}`); }
    // Phones that did not reach the new user go back to the old one, so they are not lost
    if (!phonesOk && off) {
      try {
        await api(`/Users(${newId})`, patchOf(newId, { Phones: [] }));
        await api(`/Users(${it.id})`, patchOf(it.id, { Phones: full.Phones }));
        notes.push(`the phones are back on ${old}`);
      } catch (e) { notes.push(`the phones could not be put back on ${old} either (${errorText(e)}): add them in 3CX`); }
    }
  }
  // 5. The old user, only when all went well
  const why = !phonesOk ? 'the phones did not move' : placesBad ? `${plural(placesBad, 'place')} did not change` : '';
  if (why) return { state: 'warn', text: `${old} is still there, because ${why}. ${notes.join('; ')}` };
  say(`deleting ${old}...`);
  try { await api(`/Users(${it.id})`, { method: 'DELETE' }); } catch (e) { return { state: 'warn', text: `${old} is still there: 3CX did not delete it (${errorText(e)}). ${notes.join('; ')}`.trim() }; }
  it.deleted = true;
  // 6. The logins, now that the old user is gone
  say('setting the logins...');
  try {
    const logins = { ...(full.EmailAddress ? { EmailAddress: full.EmailAddress } : {}),
      ...(keep ? Object.fromEntries(RENUMBER_LOGINS.filter((k) => full[k]).map((k) => [k, full[k]])) : {}) };
    if (Object.keys(logins).length) await api(`/Users(${newId})`, patchOf(newId, logins));
    if (!keep) await api(`/Users(${newId})/Pbx.SendWelcomeEmail`, { method: 'POST', body: '{}' });
  } catch (e) { notes.push(`logins: ${errorText(e)}`); }
  // 7. The phones get their configuration with the new number
  for (const ph of phones) {
    try { await api('/Users/Pbx.ReprovisionPhone', { method: 'POST', body: JSON.stringify({ mac: ph.MacAddress }) }); } catch (e) { notes.push(`reprovision of ${ph.MacAddress}: ${errorText(e)}`); }
  }
  const text = `${to} created, ${plural(placesDone, 'place')}, ${plural(phones.length, 'phone')}, ${old} deleted${dropped.length ? `; left out: ${dropped.join(', ')}` : ''}`;
  return notes.length ? { state: 'warn', text: `${text}. ${notes.join('; ')}` } : { text };
}

// One queue, ring group or digital receptionist: create, point the copies made before to it, places, delete
async function renumberEntity(kit, K, it, items, refs, made) {
  const { old, full } = it, to = it.new, say = (m) => kit.status(`${old} → ${to}: ${m}`), notes = [];
  // Numbers of the plan that exist already: the ones done, and this one itself
  const done = new Map([[old, to], ...items.filter((x) => x.made).map((x) => [x.old, x.new])]);
  // 1. The new one (or the one an earlier run made)
  say(`creating the new ${K.one}...`);
  let id, dropped = [];
  const there = await entityByNumber(K.set, to);
  if (there && there.Name !== full.Name) throw new Error(`${to} exists`);
  if (there) id = there.Id;
  else ({ id, dropped } = await createCopy(K, mapEntity(entityBody(K, full, to), done, refs.cx.peers)));
  it.made = true;
  refs.cx.peers.set(to, { id, number: to, name: it.name, type: K.peer });
  // Copies made before point to this one's old number: now to the new one
  for (const m of made) {
    try {
      const cur = await readFullEntity(K, m.id), next = mapEntity(cur, new Map([[old, to]]), refs.cx.peers);
      const fields = Object.keys(next).filter((f) => f !== 'Groups' && JSON.stringify(next[f]) !== JSON.stringify(cur[f]));
      const body = Object.fromEntries(fields.map((f) => [f, K.lists[f] && Array.isArray(next[f]) ? next[f].map(K.lists[f]) : next[f]]));
      if (fields.length) await api(`/${K.set}(${m.id})`, patchOf(m.id, body));
    } catch (e) { notes.push(`${m.number} still points to ${old}: ${errorText(e)}`); }
  }
  made.push({ id, number: to });
  // 2. Every place that points to the old number
  say(`moving ${plural(it.places.length, 'place')}...`);
  const [placesDone, placesBad] = await movePlaces(it, refs, notes);
  // 3. The old one, only when all went well
  if (placesBad) return { state: 'warn', text: `${old} is still there, because ${plural(placesBad, 'place')} did not change. ${notes.join('; ')}` };
  say(`deleting ${old}...`);
  try { await api(`/${K.set}(${it.id})`, { method: 'DELETE' }); } catch (e) { return { state: 'warn', text: `${old} is still there: 3CX did not delete it (${errorText(e)}). ${notes.join('; ')}`.trim() }; }
  it.deleted = true;
  const text = `${to} created, ${plural(placesDone, 'place')}, ${old} deleted${dropped.length ? `; left out: ${dropped.join(', ')}` : ''}`;
  return notes.length ? { state: 'warn', text: `${text}. ${notes.join('; ')}` } : { text };
}

// --- Duplicate queues, ring groups or digital receptionists: a copy with a new number and name ---
async function duplicatePanel(kit, kind, sel, after = () => {}) {
  const K = RENUMBER_KINDS[kind];
  kit.status('Checking the numbers...');
  let peers, len;
  try { [peers, len] = await Promise.all([loadPeers(), extensionLength()]); } catch (e) { return kit.status('Error: ' + errorText(e)); }
  kit.status('');
  // The first free number above each one, that no other copy takes
  const taken = new Set(peers.keys()), free = (n) => {
    let x = Number(n);
    do x++; while (taken.has(String(x).padStart(n.length, '0')));
    const v = String(x).padStart(n.length, '0');
    taken.add(v);
    return v;
  };
  const P = kit.panel(`
    <div class="tx-panel-h">Duplicate ${plural(sel.length, K.one)}</div>
    <div class="tx-me" style="grid-template-columns:minmax(200px,auto) 120px minmax(220px,1fr);max-width:820px">
      <span class="tx-muted">Copy of</span><span class="tx-muted">New number</span><span class="tx-muted">New name</span>
      ${sel.map((u, i) => `<span>${esc(u.number)} ${esc(u.name)}</span><input data-p="num${i}" value="${esc(/^\d+$/.test(u.number) ? free(u.number) : '')}"><input data-p="name${i}" value="${esc(`${u.name} (copy)`)}">`).join('')}
    </div>
    ${K.members.length ? `<label class="tx-inline" style="margin-top:8px"><input type="checkbox" data-p="members" checked> Also copy the ${kind === 'queue' ? 'agents and managers' : 'members'}</label>`
      : '<div class="tx-muted" style="margin-top:8px">The keys of the menu are copied too.</div>'}
    <div class="tx-muted" style="margin-top:4px">All other settings are copied as they are. Nothing points to the copies yet.</div>
    <div class="tx-no" data-p="err" style="margin:6px 0"></div>
    <div class="tx-prow" style="margin:0"><button data-p="go" class="tx-primary">Duplicate</button><button data-p="cancel">Cancel</button></div>`);
  P('cancel').onclick = kit.hidePanel;
  P('go').onclick = async () => {
    const copies = sel.map((u, i) => ({ from: u, to: P('num' + i).value.trim(), name: P('name' + i).value.trim() }));
    const why = copies.map((c) => (!/^\d+$/.test(c.to) ? `${c.from.number}: enter a number` : len && c.to.length !== len ? `${c.to}: extensions on this PBX have ${len} digits`
      : peers.has(c.to) ? `${c.to} exists: ${peerText(peers.get(c.to))}`
      : copies.filter((x) => x.to === c.to).length > 1 ? `${c.to}: twice` : !c.name ? `${c.from.number}: enter a name` : '')).filter(Boolean);
    if (why.length) { P('err').textContent = why.join('; '); return; }
    const members = P('members') ? P('members').checked : true;
    const who = kind === 'queue' ? 'agents and managers' : 'members';
    if (!(await preview({
      title: `Duplicate ${plural(copies.length, K.one)}`, head: ['Number', 'Name', 'New number', 'New name'], action: 'Duplicate', file: 'duplicate',
      note: `All settings are copied${K.members.length ? (members ? `, with the ${who}` : `, without the ${who}`) : ', with the keys'}.`,
      rows: copies.map((c) => [c.from.number, c.from.name, c.to, c.name]),
    }))) return;
    kit.hidePanel();
    await kit.batch({
      title: `Duplicate ${K.label.toLowerCase()}`, items: copies, noun: K.one, verb: 'Copying', done: 'created', label: (c) => `${c.from.number} ${c.from.name} → ${c.to}`, key: (c) => c.from.key,
      fn: async (c, undo) => {
        const full = await readFullEntity(K, c.from.id), body = entityBody(K, full, c.to, members);
        body.Name = c.name;
        const { id, dropped } = await createCopy(K, body);
        undo.add({ key: c.from.key, label: `${c.to} ${c.name}`, rows: [[`${K.Kind} ${c.to}`, 'created', 'deleted']], fn: async () => {
          const now = await entityByNumber(K.set, c.to);
          if (!now || now.Id !== id) throw new Error('changed in 3CX after this run, so it is left as it is');
          await api(`/${K.set}(${id})`, { method: 'DELETE' });
        } });
        return { text: `${c.to} ${c.name} created${dropped.length ? `; left out: ${dropped.join(', ')}` : ''}` };
      },
      after,
    });
  };
}

// --- Delete what nothing uses: users (also without a phone, and not registered now), queues, ring groups, menus ---
// entries: [{ number, name, key }] of one kind; after(results) runs after the run
async function deleteUnused(kit, kind, entries, after = () => {}) {
  const K = RENUMBER_KINDS[kind], user = kind === 'user';
  kit.hideResults();
  kit.begin();
  kit.status('Checking that nothing uses them...');
  let refs, live = new Map();
  try {
    refs = await loadRefs();
    if (user) live = new Map((await firstWorking(USERS_LIVE)).map((u) => [String(u.Number), stripOdata(u)]));
  } catch (e) {
    kit.end();
    return kit.status('Error: ' + errorText(e));
  }
  kit.end();
  kit.status('');
  // A part this 3CX does not have (404) cannot point to anything; one that could not be read for another reason might
  const blocking = refs.failed.filter((f) => !/\(404\)/.test(f));
  if (blocking.length) return tell('Not deleted', `These could not be read: ${blocking.join('; ')}, so it is not known whether they are used.`);
  const uses = (n) => refs.places.filter((p) => p.number === n && p.kind !== 'cover');
  const role = (u) => (u?.Groups || []).map((g) => ADMIN_ROLES[g.Rights?.RoleName]).find(Boolean);
  const why = (e) => {
    const used = uses(e.number), counted = used.filter((p) => p.kind !== 'info');
    if (counted.length) return `used ${counted.length}×`;
    if (used.length) return `named in ${used[0].owner} · ${used[0].what}`;
    if (!user) return '';
    const u = live.get(e.number);
    if (!u) return 'not found among the users';
    if (role(u)) return `${role(u)}: delete it in 3CX itself`;
    if (!Array.isArray(u.Phones)) return 'phones unknown';
    if (u.Phones.length) return `has ${plural(u.Phones.length, 'phone')}`;
    if (!('IsRegistered' in u)) return 'registration unknown';
    if (u.IsRegistered === true) return 'registered now';
    return '';
  };
  const todo = entries.filter((e) => !why(e)), left = entries.filter(why);
  if (!todo.length) return tell('Nothing to delete', left.map((e) => `${e.number} ${e.name}: ${why(e)}`).join('\n'));
  const P = kit.panel(`
    <div class="tx-panel-h">Delete ${plural(todo.length, K.one)} that nothing uses</div>
    <div class="tx-muted" style="margin-bottom:6px">Nothing points to ${todo.length === 1 ? 'it' : 'them'}${user ? `, and ${todo.length === 1 ? 'it has' : 'they have'} no IP phone and no phone or app registered now` : ''}.</div>
    ${left.length ? `<div class="tx-muted" style="margin-bottom:6px">Left out: ${left.map((e) => `${esc(e.number)} (${esc(why(e))})`).join(', ')}.</div>` : ''}
    <label class="tx-inline"><input type="checkbox" data-p="copy" checked> Save a copy of them first (a file without passwords)</label>
    <div class="tx-prow" style="margin:10px 0 0"><button data-p="go" class="tx-primary tx-red">Delete</button><button data-p="cancel">Cancel</button></div>`);
  P('cancel').onclick = kit.hidePanel;
  P('go').onclick = async () => {
    const copy = P('copy').checked;
    // Everything of each one, for the copy and for Undo
    kit.begin();
    const read = await kit.run(todo, {
      verb: 'Reading', label: (e) => `${e.number} ${e.name}`.trim(), key: (e) => e.key,
      fn: async (e) => {
        if (user) return { full: await readFullUser(live.get(e.number).Id) };
        const x = await entityByNumber(K.set, e.number);
        if (!x) throw new Error(`no ${K.one} with this number`);
        return { full: await readFullEntity(K, x.Id) };
      },
    });
    kit.end();
    if (kit.closed) return;
    const bad = read.filter((x) => x.state !== 'ok');
    if (bad.length) { kit.showResults(read, 'Reading'); return kit.status(`Nothing was deleted: ${plural(bad.length, K.one)} could not be read.`); }
    const items = read.map((x) => ({ number: x.item.number, name: x.item.name, key: x.item.key, full: x.full }));
    if (copy) saveJson(`3cx-deleted-${location.hostname}-${today()}.json`, { format: '3cx-tools/deleted', version: 1, pbx: location.host, made: new Date().toISOString(),
      items: items.map((x) => ({ type: K.Kind, ...noSecrets(x.full) })) });
    if (!(await preview({
      title: `Delete ${plural(items.length, K.one)}`, head: user ? ['Number', 'Name', 'E-mail', 'Now', 'New'] : ['Number', 'Name', 'Now', 'New'], action: 'Delete', danger: true, file: 'delete',
      note: `Undo last change creates them again with the same number and settings${user ? ' and logins' : K.members.length ? ', with their members' : ', with their keys'}, until the page is reloaded.`,
      warn: [DELETE_LOSES[kind], 'Call flow apps are not checked: something used only there shows as not used.'],
      rows: items.map((x) => (user ? [x.number, x.name, x.full.EmailAddress || '', 'exists', 'deleted'] : [x.number, x.name, 'exists', 'deleted'])),
    }))) return kit.status('Nothing was deleted.');
    kit.hidePanel();
    await kit.batch({
      title: `Delete ${K.label.toLowerCase()}`, undoNote: DELETE_LOSES[kind] || '', items, noun: K.one, verb: 'Deleting', done: 'deleted',
      label: (x) => `${x.number} ${x.name}`.trim(), key: (x) => x.key,
      fn: async (x, undo) => {
        await api(`/${user ? 'Users' : K.set}(${x.full.Id})`, { method: 'DELETE' });
        undo.add({ key: x.key, label: `${x.number} ${x.name}`.trim(), rows: [[K.Kind, 'deleted', 'created again']], fn: user ? recreateUser(x.full, x.name) : recreateEntity(K, x.full) });
        return (await (user ? userByNumber(x.number) : entityByNumber(K.set, x.number))) ? { state: 'warn', text: '3CX still lists it' } : {};
      },
      after,
    });
  };
}
