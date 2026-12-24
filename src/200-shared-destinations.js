// =====================================================================
// Shared by the tools: fields per 3CX build, destinations, schedules
// =====================================================================
// Field names and enum values come from the XAPI spec (swagger.yaml of 3CX 20.0.10.1821).

// GET with $select of the fields this 3CX build has: on a 400 that names one of the fields, leave it out and try again.
// make(select) builds the path. Resolves { data, fields }; data is a list (all pages) or, with one, a single entity.
// key: what the fields are remembered under (default: the path), so a rejected field is not asked again
const fieldsKnown = new Map();
async function getFields(make, fields, one = false, key = make(fields.join(','))) {
  let f = fieldsKnown.get(key) || [...fields];
  for (let i = 0; i <= fields.length; i++) {
    try {
      const path = make(f.join(','));
      const data = one ? stripOdata(await api(path)) : await getAll(path);
      fieldsKnown.set(key, f);
      return { data, fields: f };
    } catch (e) {
      const reply = String(e.message).split(' -> ').slice(1).join(' -> ');
      if (!/^400/.test(reply)) throw e;
      const quoted = [...reply.matchAll(/'([A-Za-z0-9_]+)'/g)].map((m) => m[1]);
      const bad = f.find((x) => quoted.includes(x)) || f.find((x) => new RegExp(`\\b${x}\\b`).test(reply));
      if (!bad) throw e;
      f = f.filter((x) => x !== bad);
    }
  }
  throw new Error('3CX refused the fields: ' + fields.join(', '));
}

// True when every value in sent is in got too. Names and tags of destinations are left out: 3CX fills them in.
function covers(sent, got) {
  if (Array.isArray(sent)) return Array.isArray(got) && got.length === sent.length && sent.every((x, i) => covers(x, got[i]));
  if (sent && typeof sent === 'object') return Object.keys(sent).every((k) => k === 'Name' || k === 'Tags' || covers(sent[k], got?.[k]));
  return (sent ?? null) === (got ?? null) || (sent === '' && got == null) || (sent == null && got === '');
}

// --- Extensions and destinations ---
// Every number in the PBX (users, queues, ring groups, digital receptionists, call flow apps, ...): Map number -> peer
async function loadPeers() {
  const data = await firstWorking(['/Peers?$select=Id,Number,Name,Type&$orderby=Number', '/Peers?$orderby=Number']);
  return new Map(data.filter((p) => p.Number != null && p.Number !== '')
    .map((p) => [String(p.Number), { id: p.Id, number: String(p.Number), name: p.Name || '', type: p.Type || '' }]));
}
const PEER_LABEL = { Extension: 'User', Queue: 'Queue', RingGroup: 'Ring group', IVR: 'Digital receptionist', RoutePoint: 'Call flow app',
  Fax: 'Fax', Conference: 'Conference', Parking: 'Park', ExternalLine: 'Trunk', Group: 'Department', SpecialMenu: 'Special menu' };
const peerText = (p) => (p ? `${p.type && p.type !== 'Extension' ? (PEER_LABEL[p.type] || p.type) + ' ' : ''}${p.number}${p.name ? ' ' + p.name : ''}` : '');

// Pbx.DestinationType
const DEST_LABEL = { None: 'End call', VoiceMail: 'Voicemail', Extension: 'Extension', Queue: 'Queue', RingGroup: 'Ring group',
  IVR: 'Digital receptionist', External: 'External number', Fax: 'Fax', Boomerang: 'Back to the caller', Deflect: 'Deflect',
  VoiceMailOfDestination: 'Voicemail of the destination', Callback: 'Callback', RoutePoint: 'Call flow app', ProceedWithNoExceptions: 'Go on as usual' };
// Destinations that name an extension of this PBX in Number; External has its number in External
const DEST_NUMBERED = new Set(['VoiceMail', 'Extension', 'Queue', 'RingGroup', 'IVR', 'Fax', 'RoutePoint']);
const isDest = (o) => !!o && typeof o === 'object' && 'To' in o;
function destText(d, peers) {
  if (!d || !d.To) return '';
  if (d.To === 'External') return `External ${d.External || d.Number || ''}`.trim();
  if (!DEST_NUMBERED.has(d.To)) return DEST_LABEL[d.To] || d.To;
  const n = String(d.Number ?? ''), name = peers?.get(n)?.name || d.Name || '';
  const kind = d.To === 'Extension' ? '' : d.To === 'VoiceMail' ? 'Voicemail ' : (DEST_LABEL[d.To] || d.To) + ' ';
  return `${kind}${n}${name ? ' ' + name : ''}`;
}
const destKey = (d) => (!d || !d.To ? '' : d.To === 'External' ? 'External|' + (d.External || '') : DEST_NUMBERED.has(d.To) ? `${d.To}|${d.Number ?? ''}` : d.To);
// Options of a <select> for a destination, values as destKey; "External|" needs the number from a separate input
function destOptions(peers, { none = true, extras = [] } = {}) {
  const all = [...peers.values()].sort((a, b) => cmp(a.number, b.number));
  const opt = (v, t) => `<option value="${esc(v)}">${esc(t)}</option>`;
  const group = (label, type, to) => {
    const list = all.filter((p) => p.type === type);
    return list.length ? `<optgroup label="${esc(label)}">${list.map((p) => opt(`${to}|${p.number}`, `${p.number} ${p.name}`)).join('')}</optgroup>` : '';
  };
  return (none ? opt('None', 'End call') : '') + extras.map(([v, t]) => opt(v, t)).join('') + opt('External|', 'External number…') +
    group('Users', 'Extension', 'Extension') + group('Voicemail of', 'Extension', 'VoiceMail') + group('Queues', 'Queue', 'Queue') +
    group('Ring groups', 'RingGroup', 'RingGroup') + group('Digital receptionists', 'IVR', 'IVR') + group('Call flow apps', 'RoutePoint', 'RoutePoint');
}
function makeDest(value, external, peers) {
  const [to, number] = String(value).split('|');
  if (to === 'External') return { To: 'External', External: String(external || '').trim() };
  if (!number) return { To: to };
  const p = peers.get(number);
  return { To: to, Number: number, ...(p?.name ? { Name: p.name } : {}), ...(p?.type ? { Type: p.type } : {}) };
}
// A destination field: a select plus an input for an external number, shown only when needed
const destField = (name, peers, opts) => `<span class="tx-dest"><select data-p="${name}" class="tx-wide">${destOptions(peers, opts)}</select>` +
  `<input data-p="${name}-ext" placeholder="external number" style="display:none;width:160px"></span>`;
function wireDest(P, name) {
  const sync = () => { P(name + '-ext').style.display = P(name).value === 'External|' ? '' : 'none'; };
  P(name).addEventListener('change', sync);
  sync();
  return {
    set: (d) => { P(name).value = destKey(d); if (P(name).selectedIndex < 0) P(name).selectedIndex = 0; P(name + '-ext').value = d?.External || ''; sync(); },
    get: (peers) => makeDest(P(name).value, P(name + '-ext').value, peers),
    valid: () => P(name).value !== 'External|' || /\d/.test(P(name + '-ext').value),
  };
}

// Call each destination in o with (destination, path); path names the field, such as "ForwardNoAnswer"
function eachDest(o, fn, path = '') {
  if (Array.isArray(o)) o.forEach((x, i) => eachDest(x, fn, path));
  else if (o && typeof o === 'object') {
    if (isDest(o)) fn(o, path);
    for (const [k, v] of Object.entries(o)) if (v && typeof v === 'object') eachDest(v, fn, path ? `${path}.${k}` : k);
  }
}
const ROUTE_LABEL = {
  ForwardNoAnswer: 'If no answer', 'BreakRoute.Route': 'During breaks', 'HolidaysRoute.Route': 'On holidays',
  'OutOfOfficeRoute.Route': 'Out of office hours', 'OfficeRoute.Route': 'During office hours',
  OfficeHoursDestination: 'During office hours', OutOfOfficeHoursDestination: 'Out of office hours', HolidaysDestination: 'On holidays',
  CustomOperator: 'Custom operator',
};
const FWD_LABEL = {
  NoAnswerInternal: 'no answer, internal calls', NoAnswerExternal: 'no answer, external calls', BusyInternal: 'busy, internal calls',
  BusyExternal: 'busy, external calls', NotRegisteredInternal: 'not registered, internal calls', NotRegisteredExternal: 'not registered, external calls',
  Internal: 'internal calls', External: 'external calls',
};
const profileName = (p) => p.CustomName || p.Name || 'Status';
const fwdLabel = (p, path) => `${profileName(p)}: ${FWD_LABEL[path.split('.').pop()] || path}`;

// --- Schedules (Pbx.Schedule: Type, IgnoreHolidays, Periods of { DayOfWeek, Start, Stop } with times as HH:MM:SS) ---
const WEEK = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
const hm = (t) => String(t || '').slice(0, 5);
function dayRanges(s) {
  const by = Object.fromEntries(WEEK.map((d) => [d, []]));
  for (const p of s?.Periods || []) if (by[p.DayOfWeek]) by[p.DayOfWeek].push([p.Start, p.Stop]);
  for (const d of WEEK) by[d].sort((a, b) => cmp(a[0], b[0]));
  return by;
}
const rangesText = (list) => list.map(([a, b]) => `${hm(a)}-${hm(b)}`).join(', ');
// "9-12:30, 13:00-17" -> [['09:00:00', '12:30:00'], ['13:00:00', '17:00:00']]; 24:00 is the end of the day
function parseTimeRanges(text) {
  const out = [];
  for (const part of String(text || '').split(/[,;]+/).map((x) => x.trim()).filter(Boolean)) {
    const m = /^(\d{1,2})(?:[:.](\d{2}))?\s*(?:-|–|to)\s*(\d{1,2})(?:[:.](\d{2}))?$/i.exec(part);
    if (!m) throw new Error(`"${part}" is not a time range such as 09:00-17:00`);
    const time = (h, mi, end) => {
      h = Number(h); mi = Number(mi || 0);
      if (end && h === 24 && mi === 0) return '23:59:59';
      if (h > 23 || mi > 59) throw new Error(`"${part}": no such time`);
      return `${pad(h)}:${pad(mi)}:00`;
    };
    const a = time(m[1], m[2]), b = time(m[3], m[4], true);
    if (b <= a) throw new Error(`"${part}": the end must be after the start`);
    out.push([a, b]);
  }
  out.sort((x, y) => cmp(x[0], y[0]));
  for (let i = 1; i < out.length; i++) if (out[i][0] < out[i - 1][1]) throw new Error(`${rangesText([out[i - 1]])} and ${rangesText([out[i]])} overlap`);
  return out;
}
const periodsOf = (by) => WEEK.flatMap((d) => (by[d] || []).map(([Start, Stop]) => ({ DayOfWeek: d, Start, Stop })));
const sameRanges = (a, b) => WEEK.every((d) => rangesText(a[d] || []) === rangesText(b[d] || []));

// --- The department of a user ---
// 3CX gives a user a role per department. A user in one department can be moved to another one, with the same role.
// The user is read again before and after, because the API does not document what happens to the other entries in Groups.
async function readUserDept(number) {
  const [u] = (await firstWorking(['Id,PrimaryGroupId', 'Id'].map((f) =>
    `/Users?$filter=Number eq '${number}'&$select=${f}&$expand=Groups($select=GroupId,Name;$expand=Rights($select=RoleName))`))).map(stripOdata);
  if (!u) throw new Error('user not found');
  const groups = u.Groups || [], shown = groups.filter((g) => !isHiddenDept(g.Name));
  return { ...u, shown, hidden: groups.filter((g) => isHiddenDept(g.Name)), role: shown[0]?.Rights?.RoleName };
}
// Resolves { from: the department before, problem: '' or what is not as expected afterwards }
async function moveUserDept(number, deptId) {
  const u = await readUserDept(number), role = u.role;
  if (u.shown.length > 1) throw new Error('has a role in several departments: change this in 3CX itself. Nothing was changed');
  if (!role) throw new Error('the role could not be read. Nothing was changed');
  const entry = (g) => (g.Rights?.RoleName ? { GroupId: g.GroupId, Rights: { RoleName: g.Rights.RoleName } } : { GroupId: g.GroupId });
  await api(`/Users(${u.Id})`, patchOf(u.Id, {
    ...(u.PrimaryGroupId == null ? {} : { PrimaryGroupId: deptId }), Groups: [{ GroupId: deptId, Rights: { RoleName: role } }, ...u.hidden.map(entry)],
  }));
  const now = await readUserDept(number);
  const ok = (now.PrimaryGroupId == null || now.PrimaryGroupId === deptId) && now.shown.length === 1 && now.shown[0].GroupId === deptId && now.role === role;
  return { from: { id: u.shown[0].GroupId, name: u.shown[0].Name }, role,
    problem: ok ? '' : `not as expected, check this user in 3CX. Role in: ${now.shown.map((g) => g.Name).join(', ') || 'no department'}. Role: ${now.role || 'unknown'}` };
}
// Undo of that, unless the user was moved again
const undoMoveDept = (number, from, to) => async () => {
  if ((await readUserDept(number)).shown[0]?.GroupId !== to) throw new Error('moved again after this run, so it is left as it is');
  const { problem } = await moveUserDept(number, from);
  if (problem) throw new Error(problem);
};
