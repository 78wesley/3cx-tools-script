// =====================================================================
// References: every place that points to an extension
// =====================================================================
// Used by Where is it used, the health check and Renumber extensions. A place is one field that names an extension
// number. Its kind says how it is changed:
//   list   a member of a list: queue agents and managers, ring group members (users only)
//   dest   a destination (Pbx.Destination): forwarding of users, routes of queues, ring groups, digital receptionists,
//          departments and inbound rules
//   ivr    a key of a digital receptionist, with its ForwardType and PeerType
//   dn     a number in a text field, with the fields that say what type of extension it is
//   blf    a BLF or speed dial key of a user, in the XML of Blfs (see parseBlfs)
//   range  an outbound rule that names the extension on its own; cover: a rule with a range that holds it, which is
//          shown but is not a use
//   info   shown, but not changed here (FXS lines, the emergency notification, website links)
// A place in the extension's own settings (forwarding to its own voicemail) is not a use, so it is left out.
const DEST_OF_PEER = { Extension: 'Extension', Queue: 'Queue', RingGroup: 'RingGroup', IVR: 'IVR', Fax: 'Fax', RoutePoint: 'RoutePoint' };
const IVR_OF_PEER = { Extension: 'Extension', Queue: 'Queue', RingGroup: 'RingGroup', IVR: 'IVR' };
const IVR_NUMBERED = new Set(['Extension', 'RingGroup', 'Queue', 'IVR', 'VoiceMail']); // key types with a number in ForwardDN
const kindOf = (p) => (PEER_LABEL[p?.type] || p?.type || 'extension').toLowerCase();

// A path into an object: field names, and { by, v } for the element of a list whose field by has the value v
const getAt = (o, path) => path.reduce((x, s) => (x == null ? x : typeof s === 'object' ? (Array.isArray(x) ? x.find((e) => e?.[s.by] === s.v) : undefined) : x[s]), o);
// Every destination in o: [path, destination]. List elements are found again by Name (forwarding profiles) or Id
function destsIn(o, path = []) {
  if (Array.isArray(o)) return o.flatMap((x, i) => destsIn(x, [...path, x?.Name != null ? { by: 'Name', v: x.Name } : x?.Id != null ? { by: 'Id', v: x.Id } : i]));
  if (!o || typeof o !== 'object') return [];
  return [...(isDest(o) ? [[path, o]] : []), ...Object.entries(o).flatMap(([k, v]) => (v && typeof v === 'object' ? destsIn(v, [...path, k]) : []))];
}
const pathText = (path) => path.filter((s) => typeof s === 'string').join('.');

// --- Extension ranges of outbound rules ---
const isNum = (v) => /^\d+$/.test(String(v ?? ''));
const rangeHas = (e, n) => isNum(n) && isNum(e.From) && Number(e.From) <= Number(n) && Number(n) <= Number(isNum(e.To) ? e.To : e.From);
const single = (e, n) => String(e.From) === String(n) && (!e.To || String(e.To) === String(n));
// Add a number to a list of ranges, and join ranges that touch (only numbers of the same length)
function addToRanges(list, n) {
  if (list.some((e) => rangeHas(e, n))) return list.map((e) => ({ ...e }));
  const all = [...list.map((e) => ({ ...e })), { From: String(n), To: String(n) }];
  const nums = all.filter((e) => isNum(e.From) && isNum(e.To || e.From)).sort((a, b) => Number(a.From) - Number(b.From));
  const out = all.filter((e) => !nums.includes(e)), merged = [];
  for (const e of nums) {
    const last = merged[merged.length - 1], to = e.To || e.From;
    if (last && last.From.length === e.From.length && Number(e.From) <= Number(last.To) + 1) last.To = String(Math.max(Number(last.To), Number(to))).padStart(last.To.length, '0');
    else merged.push({ From: String(e.From), To: String(to) });
  }
  return [...merged, ...out];
}
const rangesKey = (list) => (list || []).map((e) => `${e.From}-${e.To || e.From}`).sort().join();

// How each kind is read and changed. now(x, place, change): the number the place has now in x, so the change can tell
// whether it is still to do (from), done already (to), or changed by someone else; '' or undefined when it is empty or
// gone. set(x, place, change, cx) changes x and returns '' or why it can't. cx: { peers, users } (users: number -> { Id }).
// With change.restore, set also fills a place that is empty: Renumber puts back what 3CX cleared when it deleted the
// old user. A place is plain data (it goes into the plan file of Renumber); what it needs more is in PLACE_RULES.
const typeOf = (cx, n) => cx.peers.get(String(n))?.type;
const memberOf = (n) => ({ Number: n.Number });
const ivrCheck = (type, peer) => (type === 'VoiceMail' ? (peer.type === 'Extension' ? '' : 'only a user has voicemail') : IVR_OF_PEER[peer.type] ? '' : `calls cannot be sent to a ${kindOf(peer)}`);
const PLACE_RULES = {
  'queues.Agents': { clean: (m) => ({ Number: m.Number, SkillGroup: m.SkillGroup || '1' }) },
  'queues.Managers': { clean: memberOf },
  'ringGroups.Members': { clean: memberOf },
  'ivrs.TimeoutForwardDN': {
    also: ['TimeoutForwardType', 'TimeoutForwardPeerType'], numbered: (o) => IVR_NUMBERED.has(o.TimeoutForwardType),
    restore: (o, p) => { if (!IVR_NUMBERED.has(o.TimeoutForwardType)) o.TimeoutForwardType = p.type; },
    check: (o, peer) => ivrCheck(o.TimeoutForwardType, peer),
    retype: (o, peer) => { if (o.TimeoutForwardType !== 'VoiceMail') o.TimeoutForwardType = IVR_OF_PEER[peer.type]; o.TimeoutForwardPeerType = peer.type; },
  },
  // This field has no type of its own: the new extension must be of the same type as the old one
  'ivrs.InvalidKeyForwardDN': { check: (o, peer, was) => (!was || was === peer.type ? '' : `the old one is a ${kindOf({ type: was })}, and ${peer.number} is not`) },
  'parking.AutoPickupForwardDN': {
    also: ['AutoPickupForwardType'], restore: (o, p) => { o.AutoPickupForwardType = p.type; },
    check: (o, peer) => (o.AutoPickupForwardType === 'ExtensionVoiceMail' ? (peer.type === 'Extension' ? '' : 'only a user has voicemail')
      : o.AutoPickupForwardType === 'RoutePoint' ? (peer.type === 'RoutePoint' ? '' : 'it must be a call flow app') : peer.type === 'RoutePoint' ? 'a call flow app is set in another way here' : ''),
  },
};
const ruleOf = (p) => PLACE_RULES[`${p.src}.${p.field}`] || {};
const REF_KINDS = {
  list: {
    now: (x, p, c) => { const ns = (x[p.field] || []).map((m) => String(m.Number)); return ns.includes(c.from) ? c.from : ns.includes(c.to) ? c.to : undefined; },
    set(x, p, c, cx) {
      if (typeOf(cx, c.to) !== 'Extension') return `${c.to} is not a user, and only users can be ${p.what.toLowerCase()}s`;
      const list = x[p.field] || [], has = list.some((m) => String(m.Number) === c.to), was = list.some((m) => String(m.Number) === c.from);
      x[p.field] = (has ? list.filter((m) => String(m.Number) !== c.from) : was ? list.map((m) => (String(m.Number) === c.from ? { ...m, Number: c.to } : m))
        : [...list, { Number: c.to, ...(p.skill ? { SkillGroup: p.skill } : {}) }]).map(ruleOf(p).clean || memberOf);
      return '';
    },
  },
  dest: {
    now: (x, p) => { const d = getAt(x[p.field], p.path); return d && DEST_NUMBERED.has(d.To) ? String(d.Number ?? '') : d ? '' : undefined; },
    set(x, p, c, cx) {
      const d = getAt(x[p.field], p.path), peer = cx.peers.get(c.to);
      if (!d) return 'this setting is gone';
      const vm = d.To === 'VoiceMail' || (!DEST_NUMBERED.has(d.To) && p.to === 'VoiceMail'); // a cleared one becomes what it was
      if (vm && peer.type !== 'Extension') return `${c.to} is not a user, so it has no voicemail`;
      if (!vm && !DEST_OF_PEER[peer.type]) return `calls cannot be sent to a ${kindOf(peer)}`;
      Object.assign(d, { To: vm ? 'VoiceMail' : DEST_OF_PEER[peer.type], Number: c.to, Name: peer.name, Type: peer.type });
      return '';
    },
  },
  ivr: {
    now: (x, p) => { const f = (x.Forwards || []).find((k) => k.Input === p.input); return f && IVR_NUMBERED.has(f.ForwardType) ? String(f.ForwardDN ?? '') : f?.ForwardType === 'EndCall' ? '' : f ? `(${f.ForwardType})` : undefined; },
    set(x, p, c, cx) {
      let f = (x.Forwards || []).find((k) => k.Input === p.input);
      if (!f) { f = { Input: p.input, ForwardType: p.type, ForwardDN: '' }; x.Forwards = [...(x.Forwards || []), f]; }
      const type = IVR_NUMBERED.has(f.ForwardType) ? f.ForwardType : p.type, peer = cx.peers.get(c.to), why = ivrCheck(type, peer);
      if (why) return why;
      Object.assign(f, { ForwardDN: c.to, ForwardType: type === 'VoiceMail' ? 'VoiceMail' : IVR_OF_PEER[peer.type], PeerType: peer.type });
      return '';
    },
  },
  dn: {
    now: (x, p) => (ruleOf(p).numbered && !ruleOf(p).numbered(x) ? '' : String(x[p.field] ?? '')),
    set(x, p, c, cx) {
      const r = ruleOf(p), peer = cx.peers.get(c.to);
      if (c.restore && !REF_KINDS.dn.now(x, p)) r.restore?.(x, p);
      const why = r.check?.(x, peer, typeOf(cx, c.from));
      if (why) return why;
      x[p.field] = c.to;
      r.retype?.(x, peer);
      return '';
    },
  },
  blf: {
    // Another kind of key on that button now is not this key: it is left alone
    now: (x, p) => { const k = (parseBlfs(x.Blfs) || []).find((b) => b.no === p.no); return !k ? '' : k.kind !== p.blf ? `(${blfText(k)})` : String(k.value || '').split('\n')[0].trim(); },
    set(x, p, c, cx) {
      const keys = parseBlfs(x.Blfs);
      if (!keys) return 'the keys of this user could not be read';
      let k = keys.find((b) => b.no === p.no);
      if (!k) { k = { no: p.no, kind: p.blf, typeId: blfKind(p.blf)?.id ?? 0, id: '-1', value: p.blf === 'CustomSpeedDial' ? [c.to, ...(p.rest || [])].join('\n') : '' }; keys.push(k); }
      if (k.kind === 'CustomSpeedDial') k.value = [c.to, ...String(k.value).split('\n').slice(1)].join('\n');
      else {
        const u = cx.users.get(c.to);
        if (!u) return `${c.to} is not a user, and this key needs one`;
        Object.assign(k, { value: c.to, id: String(u.Id) });
      }
      x.Blfs = renderBlfs(keys);
      return '';
    },
  },
  range: {
    now: (x, p, c) => { const l = x.DNRanges || []; return l.some((e) => single(e, c.from)) ? c.from : l.some((e) => rangeHas(e, c.to) || single(e, c.to)) ? c.to : ''; },
    set(x, p, c) { x.DNRanges = addToRanges((x.DNRanges || []).filter((e) => !single(e, c.from)), c.to); return ''; },
  },
  cover: {
    now: (x, p, c) => { const l = x.DNRanges || []; return l.some((e) => rangeHas(e, c.to)) ? c.to : l.some((e) => rangeHas(e, c.from)) ? c.from : undefined; },
    set(x, p, c) { x.DNRanges = addToRanges(x.DNRanges || [], c.to); return ''; },
  },
  info: { now: () => undefined, set: () => 'this tool does not change it' },
};

// --- Where to look ---
// queries: [$select, $expand] per 3CX version, tried in order. A source with single is one settings object.
// scan(x, put) calls put(kind, field, number, what, more) for each place; what names the place for people.
const ROUTES = ['ForwardNoAnswer', 'BreakRoute', 'HolidaysRoute', 'OutOfOfficeRoute'];
const scanDests = (x, put, fields, label = (path) => ROUTE_LABEL[path] || path) => {
  for (const f of fields) for (const [path, d] of destsIn(x[f])) if (DEST_NUMBERED.has(d.To) && d.Number) put('dest', f, d.Number, label(pathText([f, ...path]), x, f, path), { path, to: d.To });
};
const REF_SOURCES = [
  { key: 'users', label: 'users', entity: 'Users', order: 'Number', name: (x) => `User ${x.Number} ${`${x.FirstName || ''} ${x.LastName || ''}`.trim()}`.trim(),
    queries: [['Id,Number,FirstName,LastName,Blfs', 'ForwardingProfiles,ForwardingExceptions'], ['Id,Number,FirstName,LastName,Blfs', 'ForwardingProfiles'], ['Id,Number,FirstName,LastName,Blfs', '']],
    // The keys in the form renderBlfs writes, so what was sent can be compared with what 3CX has
    fix: (x) => { const keys = parseBlfs(x.Blfs); return keys ? { ...x, Blfs: renderBlfs(keys) } : x; },
    link: (x) => ({ tool: 'template', params: { filters: { search: x.Number } } }),
    scan(x, put) {
      scanDests(x, put, ['ForwardingProfiles'], (_, o, f, path) => fwdLabel(getAt(o[f], path.slice(0, 1)) || {}, pathText(path)));
      for (const [path, d] of destsIn(x.ForwardingExceptions)) {
        const e = getAt(x.ForwardingExceptions, path.slice(0, 1)) || {};
        if (DEST_NUMBERED.has(d.To) && d.Number) put('dest', 'ForwardingExceptions', d.Number, `Forwarding exception${e.Data ? ' for ' + e.Data : ''}`, { path, to: d.To });
      }
      for (const k of parseBlfs(x.Blfs) || []) {
        const n = String(k.value || '').split('\n')[0].trim();
        if (['BLF', 'SpeedDial', 'CustomSpeedDial'].includes(k.kind) && n) {
          put('blf', 'Blfs', n, `${k.kind === 'BLF' ? 'BLF' : 'Speed dial'} key ${k.no}`, { no: k.no, blf: k.kind, rest: k.kind === 'CustomSpeedDial' ? String(k.value).split('\n').slice(1) : undefined,
            link: { tool: 'blf', params: { filters: { search: x.Number } } } });
        }
      }
    } },
  { key: 'queues', label: 'queues', entity: 'Queues', order: 'Number', name: (x) => `Queue ${x.Number} ${x.Name || ''}`.trim(),
    queries: [[`Id,Number,Name,${ROUTES}`, 'Agents($select=Number,SkillGroup),Managers($select=Number)'], [`Id,Number,Name,${ROUTES}`, 'Agents,Managers'], ['Id,Number,Name', 'Agents']],
    link: (x) => ({ tool: 'callhandling', params: { type: 'queue', filters: { search: x.Number } } }),
    scan(x, put) {
      const group = { link: { tool: 'members', params: { group: { type: 'queue', number: String(x.Number) } } } };
      (x.Agents || []).forEach((a) => put('list', 'Agents', a.Number, 'Agent', { skill: a.SkillGroup || '1', ...group }));
      (x.Managers || []).forEach((a) => put('list', 'Managers', a.Number, 'Manager'));
      scanDests(x, put, ROUTES);
    } },
  { key: 'ringGroups', label: 'ring groups', entity: 'RingGroups', order: 'Number', name: (x) => `Ring group ${x.Number} ${x.Name || ''}`.trim(),
    queries: [[`Id,Number,Name,${ROUTES}`, 'Members($select=Number)'], [`Id,Number,Name,${ROUTES}`, 'Members'], ['Id,Number,Name', 'Members']],
    link: (x) => ({ tool: 'callhandling', params: { type: 'ringgroup', filters: { search: x.Number } } }),
    scan(x, put) {
      (x.Members || []).forEach((a) => put('list', 'Members', a.Number, 'Member', { link: { tool: 'members', params: { group: { type: 'ringgroup', number: String(x.Number) } } } }));
      scanDests(x, put, ROUTES);
    } },
  { key: 'ivrs', label: 'digital receptionists', entity: 'Receptionists', order: 'Number', name: (x) => `Digital receptionist ${x.Number} ${x.Name || ''}`.trim(),
    queries: [['Id,Number,Name,TimeoutForwardDN,TimeoutForwardType,TimeoutForwardPeerType,InvalidKeyForwardDN,BreakRoute,HolidaysRoute,OutOfOfficeRoute', 'Forwards'], ['', 'Forwards']],
    link: (x) => ({ tool: 'callhandling', params: { type: 'ivr', filters: { search: x.Number } } }),
    scan(x, put) {
      for (const f of x.Forwards || []) if (IVR_NUMBERED.has(f.ForwardType) && f.ForwardDN) put('ivr', 'Forwards', f.ForwardDN, `Key ${f.Input}${f.ForwardType === 'VoiceMail' ? ' (voicemail)' : ''}`, { input: f.Input, type: f.ForwardType });
      if (x.TimeoutForwardDN && IVR_NUMBERED.has(x.TimeoutForwardType)) put('dn', 'TimeoutForwardDN', x.TimeoutForwardDN, 'No input', { type: x.TimeoutForwardType });
      if (x.InvalidKeyForwardDN) put('dn', 'InvalidKeyForwardDN', x.InvalidKeyForwardDN, 'Invalid key');
      scanDests(x, put, ['BreakRoute', 'HolidaysRoute', 'OutOfOfficeRoute']);
    } },
  { key: 'groups', label: 'departments', entity: 'Groups', order: 'Name', filter: NO_FAVORITES, name: (x) => `Department ${x.Name || ''}`.trim(),
    queries: [['Id,Name,OfficeRoute,OutOfOfficeRoute,BreakRoute,HolidaysRoute,CustomOperator', ''], ['Id,Name,OfficeRoute,OutOfOfficeRoute,BreakRoute,HolidaysRoute', '']],
    link: (x) => ({ tool: 'officehours', params: { filters: { search: x.Name } } }),
    scan: (x, put) => scanDests(x, put, ['OfficeRoute', 'OutOfOfficeRoute', 'BreakRoute', 'HolidaysRoute', 'CustomOperator']) },
  { key: 'rules', label: 'inbound rules', entity: 'InboundRules', name: (x) => `Inbound rule ${x.RuleName || x.Data || x.Id}${x.RuleName && x.Data ? ` (${x.Data})` : ''}`,
    queries: [['Id,RuleName,Data,OfficeHoursDestination,OutOfOfficeHoursDestination,HolidaysDestination', ''], ['', '']],
    link: (x) => ({ tool: 'dids', params: { filters: { search: x.Data || x.RuleName } } }),
    scan: (x, put) => scanDests(x, put, ['OfficeHoursDestination', 'OutOfOfficeHoursDestination', 'HolidaysDestination']) },
  { key: 'outbound', label: 'outbound rules', entity: 'OutboundRules', order: 'Priority', name: (x) => `Outbound rule ${x.Name || x.Id}`,
    queries: [['Id,Name,DNRanges', '']], same: (a, b) => rangesKey(a) === rangesKey(b),
    link: (x) => ({ tool: 'outbound', params: { filters: { search: x.Name } } }),
    scan(x, put) {
      for (const e of x.DNRanges || []) {
        if (single(e, e.From)) put('range', 'DNRanges', e.From, 'From extensions');
        else put('cover', 'DNRanges', null, `From extensions ${e.From}-${e.To}`, { range: e });
      }
    } },
  { key: 'general', label: 'operator', single: '/GeneralSettingsForPbx', name: () => 'System settings', queries: [['OperatorExtension', '']],
    scan: (x, put) => { if (x.OperatorExtension) put('dn', 'OperatorExtension', x.OperatorExtension, 'Operator'); } },
  { key: 'parking', label: 'call parking', single: '/CallParkingSettings', name: () => 'Call parking', queries: [['AutoPickupForwardDN,AutoPickupForwardType', '']],
    scan(x, put) {
      if (!x.AutoPickupForwardDN || !['DN', 'ExtensionVoiceMail', 'RoutePoint'].includes(x.AutoPickupForwardType)) return;
      put('dn', 'AutoPickupForwardDN', x.AutoPickupForwardDN, 'Not picked up', { type: x.AutoPickupForwardType });
    } },
  { key: 'hotel', label: 'hotel services', single: '/HotelServices', name: () => 'Hotel services', queries: [['NoAnswerDestination', '']],
    scan: (x, put) => scanDests(x, put, ['NoAnswerDestination'], () => 'If no answer') },
  { key: 'fxs', label: 'FXS gateways', entity: 'Fxs', name: (x) => `FXS ${x.Name || x.Model || x.MacAddress}`, queries: [['MacAddress,Name,Model,FxsLines', '']],
    scan: (x, put) => (x.FxsLines || []).forEach((l) => l.Number && put('info', 'FxsLines', l.Number, `Line ${l.Key ?? ''}`.trim(), { why: 'the line of an FXS gateway: change it in 3CX' })) },
  { key: 'emergency', label: 'emergency notification', single: '/EmergencyNotificationsSettings', name: () => 'Emergency notification', queries: [['', 'EmergencyDNPrompt'], ['', '']],
    scan: (x, put) => { const n = x.EmergencyDNPrompt?.Number; if (n) put('info', 'EmergencyDNPrompt', n, 'Is told about emergency calls', { why: 'change it in the 3CX emergency settings' }); } },
  { key: 'weblinks', label: 'website links', entity: 'WebsiteLinks', name: (x) => `Website link ${x.Name || x.Link}`, queries: [['Id,Link,Name', 'DN($select=Number,Name)'], ['', 'DN']],
    scan: (x, put) => { const n = x.DN?.Number; if (n) put('info', 'DN', n, 'Calls and chats go to', { why: 'change it in the 3CX website link' }); } },
];
const REF_SOURCE = Object.fromEntries(REF_SOURCES.map((s) => [s.key, s]));

const refQuery = (s, [select, expand], id) => (s.single || `/${s.entity}${id == null ? '' : `(${id})`}`) + '?' +
  [select && `$select=${select}`, expand && `$expand=${expand}`, id == null && s.filter && `$filter=${s.filter}`, id == null && s.order && `$orderby=${s.order}`].filter(Boolean).join('&');
async function readSource(s) {
  if (s.single) {
    for (const q of s.queries) {
      try { return [(s.fix || ((x) => x))(stripOdata(await api(refQuery(s, q))))]; } catch (e) { if (q === s.queries[s.queries.length - 1] || !/-> (400|404|501)/.test(e.message)) throw e; }
    }
  }
  return (await firstWorking(s.queries.map((q) => refQuery(s, q)))).map((x) => (s.fix || ((y) => y))(stripOdata(x)));
}
// Read and write the fields of one entity of a source, as the list was read (for writeFields)
function refTarget(s, id) {
  const at = workingQuery.get(refQuery(s, s.queries[0])) || 0;
  return {
    read: async () => (s.fix || ((x) => x))(stripOdata(await api(refQuery(s, s.queries[at], s.single ? null : id)))),
    write: (fields) => api(s.single || `/${s.entity}(${id})`, patchOf(s.single ? null : id, fields)),
  };
}

// The places in one entity
function placesOf(s, x) {
  const out = [], owner = s.name(x), own = String(x.Number ?? '');
  s.scan(x, (kind, field, number, what, more = {}) => {
    if (number != null && String(number) === own && kind !== 'cover') return; // its own voicemail and the like
    out.push({ src: s.key, id: s.single ? null : x.Id ?? x.MacAddress ?? x.Link, owner, kind, field, number: number == null ? null : String(number).trim(), what, link: s.link?.(x), ...more });
  });
  return out;
}

// Read every source. Resolves { places, cx, failed, data }: cx is what changes need, failed names what could not be read.
async function loadRefs() {
  const [peers, ...got] = await Promise.allSettled([loadPeers(), ...REF_SOURCES.map(readSource)]);
  if (peers.status !== 'fulfilled') throw peers.reason;
  const failed = [], places = [], data = {};
  got.forEach((r, i) => {
    const s = REF_SOURCES[i];
    // Settings that this 3CX version or this user's rights do not have are not worth a note
    if (r.status !== 'fulfilled') { if (!s.single && !['fxs', 'weblinks'].includes(s.key)) failed.push(`${s.label} (${errorText(r.reason)})`); return; }
    data[s.key] = r.value;
    for (const x of r.value) places.push(...placesOf(s, x));
  });
  const users = new Map((data.users || []).map((u) => [String(u.Number), u]));
  return { places, data, failed, cx: { peers: peers.value, users } };
}
// The places that point to a number; covering ranges only with cover
const placesFor = (places, n, cover = false) => places.filter((p) => (p.kind === 'cover' ? cover && rangeHas(p.range, n) : p.number === String(n)));

// --- Changes: point places to another number ---
// changes: [{ place, from, to }]. One item per entity, so all its places are written at once.
function refItems(changes) {
  const by = new Map();
  for (const c of changes) {
    const k = `${c.place.src}:${c.place.id}`;
    if (!by.has(k)) by.set(k, { key: k, label: c.place.owner, src: c.place.src, id: c.place.id, changes: [] });
    by.get(k).changes.push(c);
  }
  return [...by.values()];
}
// Write one item: read the entity again, change each place that still has the old number, write and check
async function refRun(item, undo, cx, key = item.changes[0].from) {
  const s = REF_SOURCE[item.src], target = refTarget(s, item.id), fresh = await target.read(), work = clone(fresh);
  const fields = new Set(), notes = [];
  let already = 0;
  for (const c of item.changes) {
    const h = REF_KINDS[c.place.kind], now = h.now(work, c.place, c), empty = now == null || now === '';
    if (now === c.to) { already++; continue; }
    if (now !== c.from && !(c.restore && empty)) { notes.push(`${c.place.what}: ${empty ? 'no longer there' : `${/^\(/.test(now) ? 'has another key' : `points to ${now}`} now`}, so it is left as it is`); continue; }
    if (!cx.peers.get(c.to)) { notes.push(`${c.place.what}: ${c.to} does not exist in 3CX (yet)`); continue; }
    const why = h.set(work, c.place, c, cx);
    if (why) { notes.push(`${c.place.what}: ${why}`); continue; }
    fields.add(c.place.field);
    (ruleOf(c.place).also || []).forEach((f) => fields.add(f));
  }
  if (!fields.size) return notes.length ? { state: already ? 'warn' : 'skip', text: notes.join('; '), key } : { text: 'already done', key };
  const sent = Object.fromEntries([...fields].map((f) => [f, work[f]]));
  const r = await writeFields({
    undo, key, label: item.label, rows: item.changes.map((c) => [c.place.what, c.to, c.from]), target, sent, was: fresh, same: s.same ? (a, b, k) => (k === 'DNRanges' ? s.same(a, b) : covers(a, b)) : covers,
    name: (f) => item.changes.find((c) => c.place.field === f)?.place.what || f,
  });
  const text = [r.text, ...notes].filter(Boolean).join('; ');
  return { state: r.state || (notes.length ? 'warn' : 'ok'), text, key };
}
