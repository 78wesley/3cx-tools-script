// =====================================================================
// Tool: Call handling (queues, ring groups and digital receptionists: settings side by side, copy, duplicate, renumber,
// delete)
// =====================================================================
// Reads the settings of all queues or ring groups (only the fields this 3CX build has), lets you change one setting
// for many at once, and saves with PATCH Queues / RingGroups, sending only the changed fields. Then it reads them
// again and reports what 3CX did not keep.
const POLLING_LABEL = {
  Hunt: 'Hunt (in order)', RingAll: 'Ring all', HuntRandomStart: 'Hunt, random start', NextAgent: 'Round robin (next agent)',
  LongestWaiting: 'Longest waiting', LeastTalkTime: 'Least talk time', FewestAnswered: 'Fewest answered', HuntBy3s: 'Hunt by threes',
  First3Available: 'First 3 available', SkillBasedRouting_RingAll: 'Skills: ring all', SkillBasedRouting_HuntRandomStart: 'Skills: hunt, random start',
  SkillBasedRouting_RoundRobin: 'Skills: round robin', SkillBasedRouting_FewestAnswered: 'Skills: fewest answered',
};
const RING_LABEL = { Hunt: 'Hunt (in order)', RingAll: 'Ring all', Paging: 'Paging' };
const QREC_LABEL = { Disabled: 'Off', AllowToOptOut: 'On, caller can opt out', AskToOptIn: 'Caller must opt in' };
const IVRTYPE_LABEL = { Default: 'Standard', CodeBased: 'Call flow', ScriptBased: 'Script', Wakeup: 'Wake-up call' };
const IVRKEY_LABEL = { EndCall: 'End call', Extension: '', RingGroup: 'Ring group', Queue: 'Queue', IVR: 'Digital receptionist', VoiceMail: 'Voicemail', CallByName: 'Dial by name', RepeatPrompt: 'Repeat the prompt', CustomInput: 'Custom input' };
const QS_TYPES = {
  queue: { label: 'Queues', one: 'queue', entity: 'Queues', members: 'Agents', width: 1700, fields: [
    { key: 'PollingStrategy', label: 'Ring strategy', type: 'enum', values: POLLING_LABEL, w: 'minmax(150px,1fr)' },
    { key: 'RingTimeout', label: 'Ring (s)', long: 'Ring time per agent (seconds)', type: 'int', w: '72px' },
    { key: 'MasterTimeout', label: 'Max wait (s)', long: 'Maximum wait in the queue (seconds)', type: 'int', w: '90px' },
    { key: 'MaxCallersInQueue', label: 'Max callers', long: 'Maximum callers in the queue', type: 'int', w: '86px' },
    { key: 'WrapUpTime', label: 'Wrap-up (s)', long: 'Wrap-up time (seconds)', type: 'int', w: '86px' },
    { key: 'SLATime', label: 'SLA (s)', long: 'SLA time (seconds)', type: 'int', w: '68px' },
    { key: 'AnnounceQueuePosition', label: 'Position', long: 'Announce the queue position', type: 'bool', w: '70px' },
    { key: 'AnnouncementInterval', label: 'Every (s)', long: 'Announce every (seconds)', type: 'int', w: '72px' },
    { key: 'CallbackEnableTime', label: 'Callback (s)', long: 'Offer a callback after (seconds)', type: 'int', w: '88px' },
    { key: 'PriorityQueue', label: 'Priority', long: 'Priority queue', type: 'bool', w: '66px' },
    { key: 'Recording', label: 'Recording', type: 'enum', values: QREC_LABEL, w: 'minmax(100px,.7fr)' },
    { key: 'ForwardNoAnswer', label: 'If no answer', long: 'Destination if no answer', type: 'dest', w: 'minmax(160px,1.1fr)' },
    { key: 'IntroFile', label: 'Intro', long: 'Intro prompt', type: 'file', w: 'minmax(110px,.8fr)' },
    { key: 'OnHoldFile', label: 'Music on hold', type: 'file', w: 'minmax(110px,.8fr)' },
  ] },
  ringgroup: { label: 'Ring groups', one: 'ring group', entity: 'RingGroups', members: 'Members', width: 0, fields: [
    { key: 'RingStrategy', label: 'Ring strategy', type: 'enum', values: RING_LABEL, w: 'minmax(140px,1fr)' },
    { key: 'RingTime', label: 'Ring (s)', long: 'Ring time (seconds)', type: 'int', w: '80px' },
    { key: 'ForwardNoAnswer', label: 'If no answer', long: 'Destination if no answer', type: 'dest', w: 'minmax(180px,1.3fr)' },
    { key: 'GreetingFile', label: 'Greeting', type: 'file', w: 'minmax(130px,1fr)' },
  ] },
  // A key goes to ForwardDN as ForwardType says (a type and a number, not a destination): shown, not changed here
  ivr: { label: 'Digital receptionists', one: 'digital receptionist', entity: 'Receptionists', members: 'Forwards', count: 'Keys', expand: 'Forwards', width: 0, fields: [
    { key: 'PromptFilename', label: 'Prompt', long: 'Menu prompt', type: 'file', w: 'minmax(150px,1fr)' },
    { key: 'Timeout', label: 'Wait (s)', long: 'Seconds to wait for a key', type: 'int', w: '80px' },
    { key: 'TimeoutForwardDN', label: 'If no key', long: 'Where a call goes when no key is pressed', type: 'ivrkey', typeField: 'TimeoutForwardType', ro: true, w: 'minmax(170px,1.1fr)' },
    { key: 'TimeoutForwardType', hidden: true },
    { key: 'InvalidKeyForwardDN', label: 'Wrong key', long: 'Where a call goes after a key without a choice', type: 'text', ro: true, w: '100px' },
    { key: 'IVRType', label: 'Type', type: 'enum', values: IVRTYPE_LABEL, ro: true, w: '110px' },
  ] },
};
const ivrKeyText = (type, dn, peers) => (IVR_NUMBERED.has(type) ? `${type === 'VoiceMail' ? 'Voicemail ' : type === 'Extension' ? '' : (IVRKEY_LABEL[type] || type) + ' '}${dn ?? ''}${peers?.get(String(dn))?.name ? ' ' + peers.get(String(dn)).name : ''}`
  : IVRKEY_LABEL[type] || type || '');

// Copy settings: what a queue or ring group can take over from another one, per part. Recording and the agents are off
// at first: those are seldom the same everywhere.
const QS_COPY = {
  queue: [
    { id: 'ring', label: 'Ring strategy and times', on: true, fields: ['PollingStrategy', 'RingTimeout', 'MasterTimeout', 'MaxCallersInQueue', 'WrapUpTime', 'PriorityQueue', 'AgentAvailabilityMode', 'SkillBasedRingAllCumulativePollingEnabled', 'AutoLogoutMissedCalls'] },
    { id: 'dest', label: 'Destinations (no answer, breaks, holidays, out of office)', on: true, fields: ['ForwardNoAnswer', 'BreakRoute', 'HolidaysRoute', 'OutOfOfficeRoute'] },
    { id: 'prompts', label: 'Prompts and music', on: true, fields: ['EnableIntro', 'IntroFile', 'OnHoldFile', 'GreetingFile', 'PlayFullPrompt', 'PromptSet', 'StopBackgroundWhenPrompt', 'ComfortPrompts', 'ComfortPromptsEnabled', 'ComfortPromptsInterval', 'DestinationNoAnswerPrompt'] },
    { id: 'announce', label: 'Announcements', on: true, fields: ['AnnounceQueuePosition', 'AnnouncementInterval', 'AnnounceEstimatedWaitTime', 'AnnounceEstimatedWaitTimeInterval'] },
    { id: 'callback', label: 'Callback', on: true, fields: ['CallbackEnableTime', 'CallbackPrefix', 'CallbackOfferOnly', 'CallbackOfferPrompt'] },
    { id: 'sla', label: 'SLA, notifications and statistics', on: true, fields: ['SLATime', 'NotifyCodes', 'VMEmailList', 'VMEmailOptions', 'ResetQueueStatisticsSchedule', 'ResetStatisticsScheduleEnabled'] },
    { id: 'rec', label: 'Recording and transcription', on: false, fields: ['Recording', 'TranscriptionMode'] },
    { id: 'members', label: 'Agents', on: false, fields: ['Agents'] },
  ],
  ringgroup: [
    { id: 'ring', label: 'Ring strategy and time', on: true, fields: ['RingStrategy', 'RingTime'] },
    { id: 'dest', label: 'Destinations (no answer, breaks, holidays, out of office)', on: true, fields: ['ForwardNoAnswer', 'BreakRoute', 'HolidaysRoute', 'OutOfOfficeRoute'] },
    { id: 'prompts', label: 'Greeting', on: true, fields: ['GreetingFile'] },
    { id: 'sla', label: 'Voicemail notifications', on: true, fields: ['VMEmailList', 'VMEmailOptions'] },
    { id: 'members', label: 'Members', on: false, fields: ['Members'] },
  ],
  ivr: [
    { id: 'prompt', label: 'Prompt', on: true, fields: ['PromptFilename', 'PromptSet'] },
    { id: 'timeout', label: 'Wait, no key and wrong key', on: true, fields: ['Timeout', 'TimeoutForwardDN', 'TimeoutForwardType', 'TimeoutForwardPeerType', 'InvalidKeyForwardDN'] },
    { id: 'dest', label: 'Destinations (breaks, holidays, out of office)', on: true, fields: ['BreakRoute', 'HolidaysRoute', 'OutOfOfficeRoute'] },
    { id: 'members', label: 'Keys', on: false, fields: ['Forwards'] },
  ],
};
// A name for a field without a column
const qsFieldName = (k) => k.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/\bV M\b/, 'Voicemail').toLowerCase().replace(/^./, (c) => c.toUpperCase());
// A destination to the template's own number becomes the target's own
function ownNumber(v, from, to) {
  const out = clone(v);
  eachDest(out, (d) => { if (String(d.Number ?? '') === from.number) Object.assign(d, { Number: to.number, Name: to.name }); });
  return out;
}

function mountQueueSettings(root, ctx) {
  const kit = toolKit(root, ctx, {
    ticks: true, filters: ['search', 'filter'],
    top: `<label>Type<select data-r="type">${options(Object.entries(QS_TYPES).map(([k, t]) => [k, t.label]))}</select></label>
      ${SEARCH_FILTER('number, name')}${SHOW_FILTER(['changed', 'Changes only'])}`,
    tools: `<button data-r="change">Change setting</button><button data-r="copy" title="Make one the template and copy its settings to the ticked ones">Copy settings</button><button data-r="revert">Discard changes</button>
      <span class="tx-sep"></span><button data-r="dup">Duplicate</button><button data-r="renumber">Renumber</button><button data-r="delete" class="tx-danger">Delete unused</button>`,
    foot: '<button data-r="save" class="tx-primary">Save</button>',
    render: () => render(), load: (fresh) => load(fresh), dirty: () => pending.size > 0,
    buttons: () => {
      const n = selected.size, changed = pending.size;
      $('change').disabled = !n || !fields.some((f) => !f.ro && !f.hidden);
      $('dup').disabled = $('delete').disabled = !n;
      $('change').textContent = n ? `Change setting of ${n}` : 'Change setting';
      $('copy').disabled = !n || items.length < 2;
      $('revert').disabled = !changed;
      $('save').disabled = !changed;
      $('save').textContent = changed ? `Save ${plural(changed, T().one)}` : 'Save';
      $('type').disabled = kit.busy;
    },
  });
  const { $, status } = kit;
  let type = QS_TYPES[ctx.params?.type] ? ctx.params.type : QS_TYPES[kit.stored('type')] ? kit.stored('type') : 'queue';
  $('type').value = type;
  let items = [];          // { id, number, name, members, raw }
  let fields = [];         // the fields of this type that this 3CX returned, with a column
  let pending = new Map(); // id as text -> { field: new value }
  let selected = new Set();
  let peers = new Map(), prompts = [];
  const T = () => QS_TYPES[type];
  const def = (k) => fields.find((f) => f.key === k) || T().fields.find((f) => f.key === k);
  const label = (k) => def(k)?.long || def(k)?.label || qsFieldName(k);

  const value = (x, k) => { const p = pending.get(String(x.id)); return p && k in p ? p[k] : x.raw[k]; };
  const fileName = (v) => prompts.find((p) => p.file === v)?.name || v || '';
  function show(k, v) {
    const f = def(k);
    if (v === undefined) return '';
    if (f?.type === 'enum') return f.values[v] || v || '';
    if (f?.type === 'file' || (typeof v === 'string' && isAudio(v))) return fileName(v);
    if (typeof v === 'boolean') return v ? 'yes' : 'no';
    if (isDest(v)) return destText(v, peers);
    if (v && typeof v === 'object' && 'Route' in v) return `${destText(v.Route, peers) || 'as usual'}${v.IsPromptEnabled && v.Prompt ? `, prompt ${fileName(v.Prompt)}` : ''}`;
    if (Array.isArray(v)) return v.map((x) => (x && typeof x === 'object' ? x.Number ?? JSON.stringify(x) : x)).join(', ');
    if (v && typeof v === 'object') return JSON.stringify(v);
    return v ?? '';
  }
  // [setting, now, new] of the changes of one item
  const changeRows = (x) => Object.entries(pending.get(String(x.id)) || {}).map(([k, v]) => [label(k), String(show(k, x.raw[k])) || 'empty', String(show(k, v)) || 'empty']);

  const L = kit.list({
    selected: () => selected, key: (x) => x.id, onTick: kit.hidePanel, extra: () => (pending.size ? ` · ${pending.size} changed` : ''),
    // The agents or members count opens them in Queue & ring group members
    onClick: (e, x) => {
      const m = e.target.closest('[data-members]');
      if (m) { e.preventDefault(); ctx.openTool('members', { group: { type, number: x.number } }); }
      return !!m;
    },
    rowClass: (x) => (pending.has(String(x.id)) ? 'add' : ''),
    empty: () => (items.length ? 'Nothing matches the filters.' : `No ${T().label.toLowerCase()}.`),
    cols: [],
  });
  const columns = () => [
    { id: 'Number', label: 'Number', w: '70px', val: (x) => x.number, html: (x) => `<b>${esc(x.number)}</b>` },
    { id: 'Name', label: 'Name', w: 'minmax(140px,1fr)', val: (x) => x.name },
    { id: 'Members', label: T().count || T().members, long: type === 'ivr' ? 'Keys' : `${T().members}: click to change them`, w: '70px', val: (x) => (value(x, T().members) || []).length || x.members,
      html: (x) => { const n = (value(x, T().members) || []).length || x.members; return type === 'ivr' ? String(n) : `<a href="#" data-members title="Open in Queue & ring group members">${n}</a>`; } },
    ...fields.filter((f) => !f.hidden).map((f) => (f.type === 'ivrkey' ? {
      id: f.key, label: f.label, long: f.long, w: f.w, val: (x) => ivrKeyText(x.raw[f.typeField], x.raw[f.key], peers),
    } : {
      id: f.key, label: f.label, long: f.long, w: f.w, val: (x) => (f.type === 'int' ? value(x, f.key) ?? null : String(show(f.key, value(x, f.key)))),
      text: (x) => String(show(f.key, value(x, f.key))), cls: (x) => (f.key in (pending.get(String(x.id)) || {}) ? 'tx-chg' : ''),
      title: (x) => (f.key in (pending.get(String(x.id)) || {}) ? `${show(f.key, value(x, f.key))} (was: ${show(f.key, x.raw[f.key]) || 'empty'})` : String(show(f.key, x.raw[f.key]))),
    })),
  ];
  L.cols = columns();

  // The changes that are not saved stay, for the items where 3CX does not have them yet; fresh: drop them
  async function load(fresh = false) {
    status(`Loading ${T().label.toLowerCase()}...`);
    try {
      const t = T(), want = type;
      const [res, p, cp] = await Promise.all([
        getFields((sel) => `/${t.entity}?$select=Id,Number,Name${sel ? ',' + sel : ''}&$expand=${t.expand || `${t.members}($select=Number)`}&$orderby=Number`, t.fields.map((f) => f.key)),
        loadPeers().catch(() => new Map()),
        getAll('/CustomPrompts?$select=Filename,DisplayName').catch(() => []),
      ]);
      if (kit.closed || type !== want) return '';
      peers = p;
      prompts = cp.map((x) => ({ file: x.Filename, name: x.DisplayName || x.Filename })).sort((a, b) => cmp(a.name, b.name));
      fields = t.fields.filter((f) => res.fields.includes(f.key));
      const keep = fresh ? [] : [...pending];
      items = res.data.map((x) => ({ id: x.Id, number: String(x.Number ?? ''), name: x.Name || '', members: (x[t.members] || []).length, raw: stripOdata(x) }));
      pending = new Map();
      for (const [id, ch] of keep) {
        const x = items.find((y) => String(y.id) === id);
        if (!x) continue;
        const left = Object.fromEntries(Object.entries(ch).filter(([k, v]) => !(k in x.raw) || !covers(v, x.raw[k])));
        if (Object.keys(left).length) pending.set(id, left);
      }
      selected = new Set([...selected].filter((id) => items.some((x) => String(x.id) === id)));
      const missing = t.fields.filter((f) => !f.hidden && !res.fields.includes(f.key)).map((f) => f.long || f.label);
      kit.note(missing.length ? `Not available on this 3CX version: ${missing.join(', ')}.` : '');
      L.cols = columns();
      L.minWidth = t.width;
      render();
      status(`${plural(items.length, t.one)}. Tick some, then Change setting or Copy settings.`);
      return '';
    } catch (e) {
      status('Error: ' + errorText(e));
      return errorText(e);
    }
  }

  function render() {
    const match = kit.matcher($('search').value), f = $('filter').value;
    L.draw(items.filter((x) => match(x.number, () => `${x.number} ${x.name}`) && (f === 'sel' ? selected.has(String(x.id)) : f === 'changed' ? pending.has(String(x.id)) : true)), items.length);
  }

  function stage(x, k, v) {
    const ch = { ...(pending.get(String(x.id)) || {}) };
    if (covers(v, x.raw[k]) && covers(x.raw[k], v)) delete ch[k]; else ch[k] = clone(v);
    if (Object.keys(ch).length) pending.set(String(x.id), ch); else pending.delete(String(x.id));
  }

  // --- Change one setting of the ticked ones ---
  $('change').onclick = () => {
    const sel = items.filter((x) => selected.has(String(x.id)));
    if (!sel.length) return;
    const P = kit.panel(`
      <div class="tx-panel-h">Change a setting of ${plural(sel.length, T().one)}</div>
      <div class="tx-prow">
        <label>Setting<select data-p="field">${options(fields.filter((f) => !f.ro && !f.hidden).map((f) => [f.key, f.long || f.label]))}</select></label>
        <label>New value<span data-p="slot"></span></label>
      </div>
      <div class="tx-muted" data-p="now" style="margin-bottom:10px"></div>
      <div class="tx-prow" style="margin:0"><button data-p="go" class="tx-primary">Apply to ${plural(sel.length, T().one)}</button><button data-p="cancel">Cancel</button>
        <span class="tx-muted">Nothing is saved until you click Save.</span></div>`);
    let get = () => undefined;
    const slot = () => {
      const f = def(P('field').value);
      const vals = [...new Set(sel.map((x) => JSON.stringify(value(x, f.key))))];
      P('now').textContent = `Now: ${vals.map((v) => show(f.key, v === undefined ? undefined : JSON.parse(v)) || 'empty').slice(0, 6).join(' · ')}${vals.length > 6 ? ' …' : ''}`;
      const first = value(sel[0], f.key);
      if (f.type === 'enum') {
        P('slot').innerHTML = `<select data-p="v">${options(Object.entries(f.values))}</select>`;
        if (first) P('v').value = first;
        get = () => P('v').value;
      } else if (f.type === 'bool') {
        P('slot').innerHTML = '<select data-p="v"><option value="1">yes</option><option value="0">no</option></select>';
        P('v').value = first ? '1' : '0';
        get = () => P('v').value === '1';
      } else if (f.type === 'int') {
        P('slot').innerHTML = `<input data-p="v" type="number" min="0" step="1" style="width:120px" value="${esc(first ?? '')}">`;
        get = () => { const n = Number(P('v').value); return P('v').value !== '' && Number.isInteger(n) && n >= 0 ? n : undefined; };
      } else if (f.type === 'file') {
        P('slot').innerHTML = `<select data-p="v" class="tx-wide">${options(prompts.map((p) => [p.file, p.name]), '(none)')}</select>`;
        P('v').value = first || '';
        if (P('v').selectedIndex < 0) P('v').value = '';
        get = () => P('v').value;
      } else if (f.type === 'dest') {
        P('slot').innerHTML = destField('v', peers, { extras: [['VoiceMailOfDestination', 'Voicemail of the ' + T().one]] });
        const D = wireDest(P, 'v');
        D.set(first);
        get = () => (D.valid() ? D.get(peers) : undefined);
      }
    };
    P('field').onchange = slot;
    P('cancel').onclick = kit.hidePanel;
    P('go').onclick = () => {
      const f = def(P('field').value), v = get();
      if (v === undefined) return tell('Enter a valid value');
      sel.forEach((x) => stage(x, f.key, v));
      kit.hidePanel();
      render();
      status(`${plural(sel.filter((x) => pending.has(String(x.id))).length, T().one)} with changes, shown in green. Check them and click Save.`);
    };
    slot();
  };

  // --- Copy settings from a template queue or ring group ---
  $('copy').onclick = () => {
    const sel = items.filter((x) => selected.has(String(x.id)));
    if (!sel.length) return;
    const parts = QS_COPY[type];
    const P = kit.panel(`
      <div class="tx-panel-h">Copy settings to ${plural(sel.length, T().one)}</div>
      <div class="tx-prow"><label>From (the template)<select data-p="src" class="tx-wide">${options(items.map((x) => [x.id, `${x.number} ${x.name}`]))}</select></label></div>
      <div class="tx-chips">${parts.map((p) => `<label><input type="checkbox" data-part="${p.id}" ${p.on ? 'checked' : ''}> ${esc(p.label)}</label>`).join('')}</div>
      <div class="tx-muted" style="margin-bottom:10px">A destination to the template itself (such as its voicemail) becomes each ${T().one}'s own. The template itself is skipped. Nothing is saved until you click Save.</div>
      <div class="tx-prow" style="margin:0"><button data-p="go" class="tx-primary">Mark changes</button><button data-p="cancel">Cancel</button></div>`);
    const other = items.find((x) => !selected.has(String(x.id)));
    if (other) P('src').value = String(other.id);
    P('cancel').onclick = kit.hidePanel;
    P('go').onclick = async () => {
      const src = items.find((x) => String(x.id) === P('src').value), keys = parts.filter((p) => $('panel').querySelector(`[data-part="${p.id}"]`).checked).flatMap((p) => p.fields);
      if (!keys.length) return tell('Tick at least one part');
      const targets = sel.filter((x) => x !== src);
      if (!targets.length) return tell('Nothing to copy to', 'Tick other ones than the template.');
      P('go').disabled = true;
      status(`Reading the settings of ${plural(items.length, T().one)}...`);
      try {
        // All copied fields of all of them, so the preview can show what each has now
        const t = T(), plain = keys.filter((k) => k !== t.members), withMembers = keys.includes(t.members);
        const { data, fields: got } = await getFields((sel2) => `/${t.entity}?$select=Id${sel2 ? ',' + sel2 : ''}${withMembers ? `&$expand=${t.members}` : ''}&$orderby=Number`, plain, false, `copy:${type}:${plain}`);
        for (const r of data.map(stripOdata)) { const x = items.find((y) => y.id === r.Id); if (x) Object.assign(x.raw, r); }
        const use = [...got, ...(withMembers ? [t.members] : [])], lost = keys.filter((k) => !use.includes(k));
        for (const x of targets) for (const k of use.filter((f) => src.raw[f] !== undefined)) stage(x, k, k === t.members ? (src.raw[k] || []).map(RENUMBER_KINDS[type].lists[k]) : ownNumber(src.raw[k], src, x));
        kit.hidePanel();
        render();
        const n = targets.filter((x) => pending.has(String(x.id))).length;
        status(`${plural(n, T().one)} with changes from ${src.number} ${src.name}, shown in green. Settings without a column are in the preview of Save.` +
          (lost.length ? `\nNot available on this 3CX version: ${lost.map(label).join(', ')}.` : ''));
      } catch (e) { P('go').disabled = false; status('Error: ' + errorText(e)); }
    };
  };
  $('revert').onclick = () => { pending = new Map(); render(); };

  $('save').onclick = async () => {
    const todo = items.filter((x) => pending.has(String(x.id)));
    if (!todo.length || kit.busy) return;
    if (!(await preview({
      title: `Change ${plural(todo.length, T().one)}`, head: ['Number', 'Name', 'Setting', 'Now', 'New'], action: 'Save', file: 'queue-settings',
      rows: todo.flatMap((x) => changeRows(x).map((r) => [x.number, x.name, ...r])),
    }))) return;
    const t = T();
    await kit.batch({
      title: `${t.label} settings`, items: todo, noun: t.one, done: 'saved', rest: 'What was not saved is still marked in green.', label: (x) => `${x.number} ${x.name}`, key: (x) => x.id,
      fn: (x, undo) => {
        const ch = pending.get(String(x.id)), keys = Object.keys(ch), plain = keys.filter((k) => k !== t.members);
        const target = entityFields(`/${t.entity}(${x.id})`, x.id, `?$select=Id${plain.length ? ',' + plain.join(',') : ''}${keys.includes(t.members) ? `&$expand=${t.members}` : ''}`);
        return writeFields({ undo, key: String(x.id), label: `${x.number} ${x.name}`, rows: changeRows(x).map(([w, was, now]) => [w, now, was]), target, sent: ch, name: label });
      },
      // Saved: no longer a change, also for the settings that have no column (and are not read again)
      after: (results) => results.forEach((r) => { if (r.state === 'ok') pending.delete(String(r.item.id)); }),
    });
  };

  // --- Duplicate, renumber and delete (see duplicatePanel, renumberPanel and deleteUnused) ---
  const entry = (x) => ({ id: x.id, number: x.number, name: x.name, key: String(x.id) });
  const unsaved = () => {
    if (!pending.size) return false;
    tell('Save or discard your changes first', 'Duplicate, Renumber and Delete unused read them from 3CX again.');
    return true;
  };
  const ticked = () => items.filter((x) => selected.has(String(x.id))).map(entry);
  const clear = () => selected.clear();
  $('dup').onclick = () => { if (!unsaved()) duplicatePanel(kit, type, ticked(), clear); };
  $('renumber').onclick = () => { if (!unsaved()) renumberPanel(kit, type, ticked(), items.map(entry)); };
  $('delete').onclick = () => { if (!unsaved()) deleteUnused(kit, type, ticked()); };

  $('type').onchange = async () => {
    if (!(await kit.discardOk())) { $('type').value = type; return; }
    type = $('type').value;
    kit.store({ type });
    pending = new Map();
    selected.clear();
    kit.hidePanel();
    kit.hideResults();
    load(true);
  };

  load();
  return kit.handle();
}
