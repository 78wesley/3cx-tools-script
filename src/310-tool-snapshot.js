// =====================================================================
// Tool: Snapshot & compare (save the configuration, and see what changed)
// =====================================================================
// A snapshot is a JSON file with the settings of the chosen parts, keyed by number or name instead of 3CX's ids, so two
// snapshots, a snapshot and this PBX now, or two PBXs can be compared. Only the fields listed here are saved, and never
// passwords, PINs or provisioning links; SNAP_SECRET also drops any field whose name looks like one. It only compares:
// nothing is put back from a snapshot.
const SNAP_FORMAT = '3cx-tools/snapshot';
const SNAP_SECRET = /password|secret|token|authid|provlink|provisioning|^vmpin$|^pin$|pincode|apikey|accesskey/i;
const QUEUE_SNAP_FIELDS = [...new Set(['Name', ...QS_TYPES.queue.fields.map((f) => f.key), ...QS_COPY.queue.flatMap((p) => p.fields).filter((f) => f !== 'Agents')])];

// A value as people read it: destinations, routes and schedules as text, lists of members as numbers
function snapValue(v) {
  if (v == null || v === '') return null;
  if (Array.isArray(v)) {
    if (v.every((x) => x && typeof x === 'object' && 'Number' in x)) return v.map((x) => String(x.Number) + (x.SkillGroup && x.SkillGroup !== '1' ? ` (skill ${x.SkillGroup})` : '')).join(', ');
    return v.map((x) => (x && typeof x === 'object' ? JSON.stringify(snapObject(x)) : String(x))).join(', ');
  }
  if (typeof v !== 'object') return v;
  if (isDest(v)) return destText(v) || 'none';
  if ('Route' in v && ('IsPromptEnabled' in v || 'Prompt' in v)) return `${destText(v.Route) || 'as usual'}${v.IsPromptEnabled && v.Prompt ? `, prompt ${v.Prompt}` : ''}`;
  if ('Periods' in v) return `${v.Type || ''}${v.IgnoreHolidays ? ', ignores holidays' : ''}: ${weekText(dayRanges(v))}`;
  return snapObject(v);
}
function snapObject(o) {
  const out = {};
  for (const [k, v] of Object.entries(o || {})) {
    if (SNAP_SECRET.test(k) || k === 'Id' || k.includes('@odata')) continue;
    const x = snapValue(v);
    if (x != null && !(typeof x === 'object' && !Object.keys(x).length)) out[k] = x;
  }
  return out;
}
// Read with these fields (those this 3CX has), trying each $expand in turn
async function snapRead(make, fields, expands = ['']) {
  let last;
  for (const ex of expands) {
    try { return (await getFields((s) => make(s, ex), fields, false, `snap:${make('', ex)}:${fields}`)).data.map(stripOdata); } catch (e) { last = e; }
  }
  throw last;
}
const snapSel = (base, s) => [base, s].filter(Boolean).join(',');
const SNAP_PARTS = [
  { id: 'users', label: 'Users', personal: true, read: async () => (await snapRead((s, ex) => `/Users?$select=${snapSel('Number', s)}${ex}&$orderby=Number`,
    ['FirstName', 'LastName', 'EmailAddress', 'Mobile', 'OutboundCallerID', 'Enabled', 'Language', 'PromptSet', 'VMEnabled', 'VMEmailOptions', 'RecordCalls', 'SendEmailMissedCalls',
      'CallScreening', 'HideInPhonebook', 'Hours', 'BreakTime', 'Blfs'],
    ['&$expand=ForwardingProfiles,Groups($select=Name;$expand=Rights($select=RoleName))', '&$expand=ForwardingProfiles', '']))
    .map((u) => {
      const { Number, ForwardingProfiles, Groups, Blfs, ...rest } = u;
      const keys = parseBlfs(Blfs);
      return [Number, { ...snapObject(rest),
        ...(Groups ? { Departments: Groups.filter((g) => g.Rights?.RoleName !== 'observers' && !isHiddenDept(g.Name)).map((g) => `${g.Name}${g.Rights?.RoleName ? ` (${g.Rights.RoleName})` : ''}`).join(', ') } : {}),
        ...(ForwardingProfiles ? { Forwarding: Object.fromEntries(ForwardingProfiles.map((p) => [profileName(p), snapObject({ ...p, Name: undefined, CustomName: undefined })])) } : {}),
        ...(keys?.length ? { Keys: Object.fromEntries(keys.map((k) => [`Button ${k.no}`, blfText(k)])) } : {}) }];
    }) },
  { id: 'queues', label: 'Queues', read: async () => (await snapRead((s, ex) => `/Queues?$select=${snapSel('Number', s)}${ex}&$orderby=Number`, QUEUE_SNAP_FIELDS,
    ['&$expand=Agents($select=Number,SkillGroup),Managers($select=Number)', '&$expand=Agents', ''])).map(({ Number, ...q }) => [Number, snapObject(q)]) },
  { id: 'ringGroups', label: 'Ring groups', read: async () => (await snapRead((s, ex) => `/RingGroups?$select=${snapSel('Number', s)}${ex}&$orderby=Number`,
    ['Name', 'RingStrategy', 'RingTime', 'ForwardNoAnswer', 'BreakRoute', 'HolidaysRoute', 'OutOfOfficeRoute', 'GreetingFile', 'VMEmailList', 'VMEmailOptions'],
    ['&$expand=Members($select=Number)', '&$expand=Members', ''])).map(({ Number, ...g }) => [Number, snapObject(g)]) },
  { id: 'ivrs', label: 'Digital receptionists', read: async () => (await snapRead((s, ex) => `/Receptionists?$select=${snapSel('Number', s)}${ex}&$orderby=Number`,
    ['Name', 'PromptFilename', 'Timeout', 'TimeoutForwardDN', 'TimeoutForwardType', 'InvalidKeyForwardDN', 'BreakRoute', 'HolidaysRoute', 'OutOfOfficeRoute'], ['&$expand=Forwards', '']))
    .map(({ Number, Forwards, ...r }) => [Number, { ...snapObject(r), ...(Forwards ? { Keys: Object.fromEntries(Forwards.map((f) => [`Key ${f.Input}`, `${f.ForwardType}${f.ForwardDN ? ' ' + f.ForwardDN : ''}`])) } : {}) }]) },
  { id: 'groups', label: 'Departments', read: async () => (await snapRead((s, ex) => `/Groups?$select=${snapSel('Name', s)}${ex}&$filter=${NO_FAVORITES}&$orderby=Name`,
    ['Hours', 'BreakTime', 'OfficeRoute', 'OutOfOfficeRoute', 'BreakRoute', 'HolidaysRoute', 'TimeZoneId'], ['&$expand=OfficeHolidays', '']))
    .map(({ Name, OfficeHolidays, ...g }) => [Name, { ...snapObject(g), ...(OfficeHolidays ? { Holidays: OfficeHolidays.map((h) => `${h.Name} ${holidayDate(h)}`).sort(cmp).join(', ') } : {}) }]) },
  { id: 'inbound', label: 'Inbound rules', read: async () => (await snapRead((s, ex) => `/InboundRules?$select=${snapSel('Data', s)}${ex}`,
    ['RuleName', 'Condition', 'CallType', 'OfficeHoursDestination', 'OutOfOfficeHoursDestination', 'HolidaysDestination', 'AlterDestinationDuringOutOfOfficeHours', 'AlterDestinationDuringHolidays', 'Hours'],
    ['&$expand=TrunkDN($select=Number,Name)', ''])).map(({ Data, TrunkDN, ...r }) => [Data || r.RuleName, { ...snapObject(r), ...(TrunkDN ? { Trunk: TrunkDN.Name || TrunkDN.Number } : {}) }]) },
  { id: 'outbound', label: 'Outbound rules', read: async () => {
    const [rules, depts] = await Promise.all([getAll('/OutboundRules?$select=Name,Priority,Prefix,NumberLengthRanges,DNRanges,GroupIds,GroupNames,Routes&$orderby=Priority'), getDepartments().catch(() => [])]);
    const seen = new Map();
    return rules.map(stripOdata).sort(byPrio).map((r, i) => {
      const n = (seen.get(r.Name) || 0) + 1;
      seen.set(r.Name, n);
      return [n > 1 ? `${r.Name} (${n})` : r.Name, snapObject({ Position: i + 1, Prefix: r.Prefix, Length: rangesToText(r.NumberLengthRanges), Extensions: rangesToText(r.DNRanges),
        Departments: ruleDepts(r, depts.map((d) => ({ id: d.id, name: d.name }))).join(', '), Routes: (r.Routes || []).filter(routeSet).map((x, k) => `${k + 1}. ${routeText(x, [])}`).join('; ') })];
    });
  } },
  { id: 'trunks', label: 'Trunks', read: async () => (await snapRead((s, ex) => `/Trunks?$select=${snapSel('Number', s)}${ex}`, ['ExternalNumber', 'OutboundCallerID', 'SimultaneousCalls', 'DidNumbers'], ['&$expand=Gateway($select=Name)', '']))
    .map(({ Number, Gateway, DidNumbers, ...t }) => [Gateway?.Name || Number, { Number, ...snapObject(t), ...(DidNumbers ? { 'DID numbers': [...DidNumbers].map(String).sort(cmp).join(', ') } : {}) }]) },
  { id: 'phones', label: 'Phones', read: async () => (await firstWorking(SIP_DEVICES)).map(sipDevice).filter((d) => d.mac)
    .map((d) => [`${d.mac}${d.number ? ` (${d.number})` : ''}`, snapObject({ Extension: d.number, Model: d.model, Firmware: d.fwVersion, Provisioning: d.prov })]) },
  { id: 'system', label: 'System settings', read: async () => {
    const one = async (path, fields) => { try { return (await getFields((s) => `${path}?$select=${s}`, fields, true)).data; } catch { return null; } };
    const [general, parking, moh] = await Promise.all([one('/GeneralSettingsForPbx', ['OperatorExtension']), one('/CallParkingSettings', ['AutoPickupEnabled', 'AutoPickupForwardDN', 'AutoPickupForwardType', 'AutoPickupTimeout', 'MaximumParkedCalls', 'MusicOnHold']),
      one('/MusicOnHoldSettings', ['MusicOnHold'])]);
    return [['General', general], ['Call parking', parking], ['Music on hold', moh]].filter(([, v]) => v).map(([k, v]) => [k, snapObject(v)]);
  } },
];

// Every value of an item as path -> text, for comparing
function flatSnap(o, path = '', out = {}) {
  if (o && typeof o === 'object' && !Array.isArray(o)) { for (const [k, v] of Object.entries(o)) flatSnap(v, path ? `${path} · ${k}` : k, out); }
  else out[path] = o == null ? '' : String(o);
  return out;
}
const SNAP_FIELD_NAME = (p) => p.split(' · ').map((k) => TEMPLATE_LABEL[k] || QS_TYPES.queue.fields.find((f) => f.key === k)?.long || qsFieldName(k)).join(' · ');
// The differences between two snapshots: [{ part, key, what, a, b, kind }]
function snapDiff(A, B) {
  const out = [];
  for (const p of SNAP_PARTS) {
    const a = A.parts?.[p.id], b = B.parts?.[p.id];
    if (!a || !b) continue;
    for (const key of [...new Set([...Object.keys(a), ...Object.keys(b)])].sort(cmp)) {
      if (!(key in b)) { out.push({ part: p.id, key, what: '', a: 'exists', b: '', kind: 'removed' }); continue; }
      if (!(key in a)) { out.push({ part: p.id, key, what: '', a: '', b: 'exists', kind: 'added' }); continue; }
      const fa = flatSnap(a[key]), fb = flatSnap(b[key]);
      for (const path of [...new Set([...Object.keys(fa), ...Object.keys(fb)])]) {
        if ((fa[path] ?? '') !== (fb[path] ?? '')) out.push({ part: p.id, key, what: SNAP_FIELD_NAME(path), a: fa[path] ?? '', b: fb[path] ?? '', kind: 'changed' });
      }
    }
  }
  return out;
}

function mountSnapshot(root, ctx) {
  const kit = toolKit(root, ctx, {
    filters: ['search', 'part', 'kind'],
    top: `${SEARCH_FILTER('item, setting, value')}
      <label>Part<select data-r="part"><option value="">All parts</option>${options(SNAP_PARTS.map((p) => [p.id, p.label]))}</select></label>
      <label>Change<select data-r="kind"><option value="">All changes</option><option value="changed">Changed</option><option value="added">Added</option><option value="removed">Removed</option></select></label>
      <div style="flex-basis:100%" class="tx-chips" data-r="parts">${SNAP_PARTS.map((p) => `<label${p.personal ? ' title="Names, e-mail addresses and mobile numbers: keep the file safe"' : ''}><input type="checkbox" data-part="${p.id}" ${p.personal ? '' : 'checked'}> ${esc(p.label)}${p.personal ? ' (personal data)' : ''}</label>`).join('')}</div>`,
    tools: '<button data-r="save" class="tx-primary">Save snapshot</button><button data-r="compare">Compare</button><span class="tx-muted">Reads only: nothing is changed, and nothing is put back from a snapshot.</span>',
    render: () => render(), load: async () => { status('Save a snapshot of the ticked parts, or compare two snapshots, or a snapshot with this PBX now.'); render(); return ''; },
    buttons: () => { $('save').disabled = !parts().length; },
  });
  const { $, status } = kit;
  let diff = [], sides = ['', ''];
  const parts = () => SNAP_PARTS.filter((p) => root.querySelector(`[data-part="${p.id}"]`).checked);
  const partLabel = (id) => SNAP_PARTS.find((p) => p.id === id)?.label || id;

  const L = kit.list({
    key: (d) => `${d.part}|${d.key}|${d.what}`, csv: 'compare', empty: () => (diff.length ? 'Nothing matches the filters.' : sides[0] ? 'No differences.' : 'Nothing compared yet.'),
    csvCols: [{ label: 'Part', text: (d) => partLabel(d.part) }],
    cols: [],
  });
  const columns = () => [
    { id: 'key', label: 'Item', w: 'minmax(150px,1fr)', val: (d) => d.key, html: (d) => `<b>${esc(d.key)}</b>` },
    { id: 'what', label: 'Setting', w: 'minmax(170px,1.2fr)', val: (d) => d.what, wrap: true },
    { id: 'a', label: sides[0] || 'A', w: 'minmax(170px,1.3fr)', val: (d) => d.a, wrap: true, cls: () => 'tx-faint' },
    { id: 'b', label: sides[1] || 'B', w: 'minmax(170px,1.3fr)', val: (d) => d.b, wrap: true },
    { id: 'kind', label: 'Change', w: '90px', val: (d) => d.kind, html: (d) => `<span class="tx-badge ${{ added: 'new', removed: 'rem' }[d.kind] || ''}">${d.kind}</span>` },
  ];
  L.cols = columns();

  function render() {
    const match = kit.matcher($('search').value), part = $('part').value, kind = $('kind').value;
    const rows = diff.filter((d) => (!part || d.part === part) && (!kind || d.kind === kind) && match('', () => `${d.key} ${d.what} ${d.a} ${d.b}`));
    const groups = SNAP_PARTS.map((p) => ({ key: p.id, rows: rows.filter((d) => d.part === p.id) })).filter((g) => g.rows.length)
      .map((g) => ({ ...g, html: `<b>${esc(partLabel(g.key))}</b><span class="sp"></span><span class="tx-gn">${plural(new Set(g.rows.map((d) => d.key)).size, 'item')}, ${plural(g.rows.length, 'difference')}</span>` }));
    L.draw(rows, diff.length, groups);
  }

  // This PBX now, as a snapshot of these parts
  async function take(list) {
    const snap = { format: SNAP_FORMAT, version: 1, pbx: location.host, taken: new Date().toISOString(), parts: {}, failed: [] };
    for (const p of list) {
      if (kit.closed) break;
      status(`Reading ${p.label.toLowerCase()}...`);
      try { snap.parts[p.id] = Object.fromEntries((await p.read()).filter(([k]) => k != null && k !== '').map(([k, v]) => [String(k), v])); }
      catch (e) { snap.failed.push(`${p.label.toLowerCase()} (${errorText(e)})`); }
    }
    return snap;
  }
  const stamp = (s) => `${s.pbx}, ${String(s.taken).slice(0, 16).replace('T', ' ')}`;

  $('save').onclick = async () => {
    const list = parts();
    if (!list.length || kit.busy) return;
    kit.begin();
    const snap = await take(list);
    kit.end();
    if (kit.closed) return;
    if (!Object.keys(snap.parts).length) return status(`Nothing could be read: ${snap.failed.join('; ')}`);
    saveJson(`3cx-snapshot-${location.hostname}-${today()}.json`, snap);
    const n = Object.values(snap.parts).reduce((x, p) => x + Object.keys(p).length, 0);
    status(`Saved: ${plural(n, 'item')} in ${plural(Object.keys(snap.parts).length, 'part')}.` + (snap.parts.users ? ' The file holds personal data: keep it safe, and delete it when you no longer need it.' : '') +
      (snap.failed.length ? `\nCould not read: ${snap.failed.join('; ')}.` : ''));
  };

  $('compare').onclick = () => {
    const side = (n, def) => `<div><label>${n === 'a' ? 'Compare' : 'With'}<select data-p="${n}">${options([['file', 'A snapshot file'], ['now', 'This PBX now']])}</select></label>
      <input type="file" accept=".json,application/json" data-p="${n}-file" style="margin-top:6px"><div class="tx-muted" data-p="${n}-info"></div></div>`;
    const P = kit.panel(`
      <div class="tx-panel-h">Compare</div>
      <div class="tx-prow" style="align-items:flex-start;gap:28px">${side('a')}${side('b')}</div>
      <div class="tx-muted" style="margin-bottom:10px">Only the parts that both sides have are compared. A file from another PBX works too.</div>
      <div class="tx-prow" style="margin:0"><button data-p="go" class="tx-primary">Compare</button><button data-p="cancel">Cancel</button></div>`);
    P('b').value = 'now';
    const files = {};
    for (const n of ['a', 'b']) {
      const sync = () => { P(`${n}-file`).style.display = P(n).value === 'file' ? '' : 'none'; };
      P(n).onchange = sync;
      sync();
      P(`${n}-file`).onchange = async () => {
        const f = P(`${n}-file`).files[0];
        files[n] = null;
        try {
          const j = JSON.parse(await f.text());
          if (j.format !== SNAP_FORMAT || !j.parts) throw new Error('this is not a snapshot of 3CX Tools');
          files[n] = j;
          P(`${n}-info`).textContent = `${stamp(j)}: ${Object.keys(j.parts).map(partLabel).join(', ')}`;
        } catch (e) { P(`${n}-info`).textContent = 'Cannot use this file: ' + e.message; }
      };
    }
    P('cancel').onclick = kit.hidePanel;
    P('go').onclick = async () => {
      const pick = (n) => (P(n).value === 'now' ? 'now' : files[n]);
      const a = pick('a'), b = pick('b');
      if (!a || !b) return tell('Choose the files', 'Choose a snapshot file for each side that is not This PBX now.');
      if (a === 'now' && b === 'now') return tell('Choose a file', 'At least one side must be a snapshot file.');
      // This PBX now: only the parts the file has
      const want = SNAP_PARTS.filter((p) => (a === 'now' ? b : a).parts[p.id]);
      kit.begin();
      const now = a === 'now' || b === 'now' ? await take(want) : null;
      kit.end();
      if (kit.closed) return;
      const A = a === 'now' ? now : a, B = b === 'now' ? now : b;
      sides = [a === 'now' ? 'Now' : stamp(A), b === 'now' ? 'Now' : stamp(B)];
      diff = snapDiff(A, B);
      L.cols = columns();
      kit.setFilters({});
      render();
      const items = new Set(diff.map((d) => `${d.part}|${d.key}`)).size, count = (k) => new Set(diff.filter((d) => d.kind === k).map((d) => `${d.part}|${d.key}`)).size;
      const both = SNAP_PARTS.filter((p) => A.parts[p.id] && B.parts[p.id]).map((p) => p.label.toLowerCase());
      status(`${plural(diff.length, 'difference')} in ${plural(items, 'item')}: ${count('changed')} changed, ${count('added')} added, ${count('removed')} removed. Compared: ${both.join(', ') || 'nothing (no parts in common)'}.` +
        (now?.failed.length ? `\nCould not read: ${now.failed.join('; ')}.` : ''));
    };
  };

  $('parts').addEventListener('change', () => kit.sync());
  status('Save a snapshot of the ticked parts, or compare two snapshots, or a snapshot with this PBX now.');
  render();
  return kit.handle();
}
