// =====================================================================
// Tool: Copy from a template user
// =====================================================================
// Copies chosen parts of one user's settings to many users: per user the tool reads the fields again, sends only
// the chosen fields (PATCH Users), and reads them once more to report what 3CX kept. Forwarding goes per status
// (by name) into each user's own forwarding profiles; a destination that is the template user's own extension
// or voicemail becomes the user's own. Only the fields this 3CX build has are read and copied.
const TEMPLATE_SECTIONS = [
  { id: 'fwd', label: 'Forwarding rules', fields: ['ForwardingProfiles'], on: true,
    about: "Every status (Available, Away, Out of office, custom statuses). A destination that is the template user's own extension or voicemail becomes each user's own." },
  { id: 'hours', label: 'Office hours and breaks', fields: ['Hours', 'BreakTime', 'OfficeHoursProps'], on: true },
  { id: 'vm', label: 'Voicemail', fields: ['VMEnabled', 'VMEmailOptions', 'VMPlayCallerID', 'VMPlayMsgDateTime', 'VMDisablePinAuth'], on: true },
  { id: 'opts', label: 'Options', fields: ['SendEmailMissedCalls', 'CallScreening', 'HideInPhonebook', 'AllowLanOnly', 'PinProtected', 'PinProtectTimeout'], on: false },
  { id: 'app', label: 'App permissions', fields: ['MyPhoneShowRecordings', 'MyPhoneAllowDeleteRecordings', 'MyPhoneHideForwardings', 'MyPhonePush'], on: false },
  { id: 'lang', label: 'Language and prompts', fields: ['Language', 'PromptSet'], on: false },
  { id: 'rec', label: 'Call recording', fields: ['RecordCalls', 'RecordExternalCallsOnly', 'RecordEmailNotify', 'AllowOwnRecordings', 'ForbidRecording'], on: false,
    about: 'Recording calls has legal requirements (consent, GDPR): check them before copying this.' },
];
const TEMPLATE_LABEL = {
  Hours: 'Office hours', BreakTime: 'Breaks', OfficeHoursProps: 'Office hours options',
  VMEnabled: 'Voicemail on', VMEmailOptions: 'Voicemail by email', VMPlayCallerID: 'Play caller ID', VMPlayMsgDateTime: 'Play date and time',
  VMDisablePinAuth: 'No PIN to listen to voicemail', SendEmailMissedCalls: 'Email missed calls', CallScreening: 'Call screening',
  HideInPhonebook: 'Hidden in the phonebook', AllowLanOnly: 'Only on the local network', PinProtected: 'Phone locked with PIN',
  PinProtectTimeout: 'Lock after (min)', MyPhoneShowRecordings: 'App shows recordings', MyPhoneAllowDeleteRecordings: 'App may delete recordings',
  MyPhoneHideForwardings: 'App hides forwarding', MyPhonePush: 'Push notifications', Language: 'Language', PromptSet: 'Prompt set',
  RecordCalls: 'Record calls', RecordExternalCallsOnly: 'External calls only', RecordEmailNotify: 'Email about recordings',
  AllowOwnRecordings: 'May access own recordings', ForbidRecording: 'Recording not allowed',
};

// The template's forwarding profiles for one user: matched by name, with the template's own number made the user's
function profilesFor(tplProfiles, tpl, user, userProfiles) {
  return userProfiles.map((own) => {
    const src = tplProfiles.find((p) => p.Name === own.Name);
    if (!src) return own;
    const p = clone(src);
    p.Id = own.Id;
    eachDest(p, (d) => {
      if ((d.To === 'Extension' || d.To === 'VoiceMail') && String(d.Number) === String(tpl.Number)) { d.Number = user.Number; d.Name = user.name; }
    });
    return p;
  });
}

function templateValue(f, v, peers) {
  if (v === undefined) return '–';
  if (typeof v === 'boolean') return v ? 'yes' : 'no';
  if (f === 'Hours' || f === 'BreakTime') {
    const by = dayRanges(v);
    const days = WEEK.filter((d) => by[d].length).map((d) => `${d.slice(0, 3)} ${rangesText(by[d])}`).join('; ');
    return `${v?.Type || ''}${days ? ': ' + days : ''}` || 'none';
  }
  if (Array.isArray(v)) return v.join(', ') || 'none';
  return v === null || v === '' ? 'none' : String(v);
}
function profileSummary(p, peers) {
  const parts = [];
  eachDest(p, (d, path) => { if (d.To) parts.push(`${FWD_LABEL[path.split('.').pop()] || path} → ${destText(d, peers)}`); });
  return parts.join('; ') || 'no forwarding set';
}

const templateName = (f) => TEMPLATE_LABEL[f] || (f === 'ForwardingProfiles' ? 'Forwarding rules' : f);
// Read one user's fields (only those this 3CX has), with the forwarding profiles if they are asked for
async function readTemplateFields(id, fields) {
  const plain = fields.filter((f) => f !== 'ForwardingProfiles'), fwd = fields.includes('ForwardingProfiles');
  const { data: u } = await getFields((sel) => `/Users(${id})?$select=Id,Number${sel ? ',' + sel : ''}${fwd ? '&$expand=ForwardingProfiles' : ''}`, plain, true, 'user:' + plain.join(','));
  return u;
}
// What the template sets for one user: the fields that differ from what the user has now
function templatePatch(t, tplUser, user, cur, fields) {
  const patch = {};
  for (const f of fields) {
    if (f === 'ForwardingProfiles') {
      if (!Array.isArray(cur.ForwardingProfiles)) throw new Error('3CX did not return the forwarding profiles of this user');
      const next = profilesFor(t.ForwardingProfiles || [], tplUser, user, cur.ForwardingProfiles);
      if (!covers(next, cur.ForwardingProfiles)) patch.ForwardingProfiles = next;
    } else if (!covers(t[f], cur[f])) patch[f] = clone(t[f]);
  }
  return patch;
}
// [setting, now, new] for each change of a patch
function templateRows(cur, patch, peers) {
  return Object.keys(patch).flatMap((f) => (f !== 'ForwardingProfiles' ? [[templateName(f), templateValue(f, cur[f], peers), templateValue(f, patch[f], peers)]]
    : patch[f].map((p) => [p, cur[f].find((x) => x.Id === p.Id)]).filter(([p, was]) => !covers(p, was))
      .map(([p, was]) => [`Forwarding: ${profileName(p)}`, profileSummary(was || {}, peers), profileSummary(p, peers)])));
}

function mountTemplate(root, ctx) {
  const kit = toolKit(root, ctx, {
    ticks: true, filters: ['search', 'dept', 'filter'],
    top: `<label>Template user<select data-r="tpl" class="tx-wide"><option value="">Loading...</option></select></label>
      ${SEARCH_FILTER('number, name, 1xx')}${DEPT_FILTER}${SHOW_FILTER()}
      <div style="flex-basis:100%">
        <div class="tx-chips" data-r="sections" style="margin:4px 0">${TEMPLATE_SECTIONS.map((s) =>
          `<label title="${esc(s.about || '')}"><input type="checkbox" data-sec="${s.id}" ${s.on ? 'checked' : ''}> ${esc(s.label)}</label>`).join('')}</div>
        <pre class="tx-report" data-r="preview" style="max-height:140px;overflow:auto"></pre>
      </div>`,
    foot: '<button data-r="apply" class="tx-primary">Copy</button>',
    render: () => render(), load: (fresh) => load(fresh),
    buttons: () => {
      const n = selected.size;
      $('apply').textContent = n ? `Copy to ${plural(n, 'user')}` : 'Copy';
      $('apply').disabled = !n || !tpl || !sections().length;
    },
  });
  const { $, status } = kit;
  let data = { users: [], depts: [] };
  let peers = new Map();
  let tpl = null;           // { user, values } of the template user, as 3CX returns it now
  let selected = new Set(); // user ids as text

  const sections = () => TEMPLATE_SECTIONS.filter((s) => root.querySelector(`[data-sec="${s.id}"]`).checked);
  const person = (u) => `${u.Number} ${u.name}`.trim();
  const L = kit.list({
    selected: () => selected, key: (u) => u.id, csv: 'template-users', empty: () => (data.users.length ? 'No users match the filters.' : ''),
    cols: [
      { id: 'Number', label: 'Number', w: '80px', val: (u) => u.Number, html: (u) => `<b>${esc(u.Number)}</b>` },
      { id: 'Name', label: 'Name', w: 'minmax(180px,1.4fr)', val: (u) => u.name },
      { id: 'Dept', label: 'Department', w: 'minmax(140px,1fr)', val: deptNames },
      { id: 'Email', label: 'E-mail', w: 'minmax(160px,1fr)', val: (u) => u.email, cls: () => 'tx-faint' },
    ],
  });

  async function load() {
    status('Loading users...');
    try {
      [data, peers] = await Promise.all([loadUserList(userQueries('Id,EmailAddress')), loadPeers().catch(() => new Map())]);
      if (kit.closed) return '';
      const keep = $('tpl').value || kit.stored('tpl') || '';
      $('tpl').innerHTML = options(data.users.map((u) => [u.id, person(u)]), 'Choose a user');
      $('tpl').value = keep;
      if ($('tpl').selectedIndex < 0) $('tpl').value = '';
      kit.fill('dept', options(data.depts.map((d) => [d.id, d.name]), 'All departments'));
      selected = new Set([...selected].filter((id) => data.users.some((u) => String(u.id) === id)));
      status(`${plural(data.users.length, 'user')}. Choose the template user, what to copy, and tick the users to copy it to.`);
      await loadTemplate();
      return '';
    } catch (e) {
      status('Error: ' + errorText(e));
      return errorText(e);
    }
  }

  async function loadTemplate() {
    const id = $('tpl').value;
    tpl = null;
    kit.store({ tpl: id });
    if (!id) { $('preview').textContent = 'Choose the template user to see what is copied.'; return render(); }
    const user = data.users.find((u) => String(u.id) === id);
    $('preview').textContent = `Reading ${person(user)}...`;
    render();
    try {
      const values = await readTemplateFields(id, TEMPLATE_SECTIONS.flatMap((s) => s.fields));
      if (kit.closed || $('tpl').value !== id) return;
      tpl = { user, values };
      selected.delete(id);
    } catch (e) { $('preview').textContent = 'Could not read the template user: ' + errorText(e); }
    showTemplate();
    render();
  }

  function showTemplate() {
    if (!tpl) return;
    const v = tpl.values, out = [];
    for (const s of sections()) {
      const have = s.fields.filter((f) => f in v);
      if (!have.length) { out.push(`${s.label}: not available on this 3CX version`); continue; }
      if (s.id === 'fwd') {
        out.push(`${s.label}:`);
        for (const p of v.ForwardingProfiles || []) out.push(`  ${profileName(p)}: ${profileSummary(p, peers)}`);
        continue;
      }
      out.push(`${s.label}: ` + have.map((f) => `${templateName(f)} ${templateValue(f, v[f], peers)}`).join(' · '));
      if (s.about) out.push('  ' + s.about);
    }
    $('preview').textContent = out.join('\n') || 'Tick what to copy.';
  }

  function render() {
    const match = kit.matcher($('search').value), dept = $('dept').value, f = $('filter').value;
    L.draw(data.users.filter((u) => {
      if (String(u.id) === $('tpl').value) return false;
      if (!match(u.Number, () => `${u.Number} ${u.name} ${u.email}`)) return false;
      if (dept && !u.depts.some((d) => d.id === dept)) return false;
      return f !== 'sel' || selected.has(String(u.id));
    }), data.users.length);
  }

  $('apply').onclick = async () => {
    const secs = sections(), fields = secs.flatMap((s) => s.fields).filter((f) => f in (tpl?.values || {}));
    const users = data.users.filter((u) => selected.has(String(u.id)));
    if (!fields.length || !users.length || kit.busy) return;
    // Read every user first, so the preview shows what changes for each of them
    kit.begin();
    const plans = await kit.run(users, {
      verb: 'Reading', label: person, key: (u) => u.id,
      fn: async (u) => { const cur = await readTemplateFields(u.id, fields); return { cur, patch: templatePatch(tpl.values, tpl.user, u, cur, fields) }; },
    });
    kit.end();
    if (kit.closed) return;
    const unread = plans.filter((r) => r.state !== 'ok'), same = plans.filter((r) => r.state === 'ok' && !Object.keys(r.patch).length);
    const todo = plans.filter((r) => r.state === 'ok' && Object.keys(r.patch).length);
    status('');
    if (!todo.length) {
      if (unread.length) kit.showResults(plans.map((r) => (r.state === 'ok' ? { ...r, text: 'already the same' } : r)), 'Reading');
      return tell('Nothing to copy', `${same.length ? `${plural(same.length, 'user')} already ${same.length === 1 ? 'has' : 'have'} these settings.` : ''}${unread.length ? ` ${plural(unread.length, 'user')} could not be read.` : ''}`);
    }
    if (!(await preview({
      title: `Copy from ${person(tpl.user)} to ${plural(todo.length, 'user')}`, note: `This replaces these settings of each user: ${secs.map((s) => s.label.toLowerCase()).join(', ')}.`,
      warn: [secs.some((s) => s.id === 'rec') && 'Call recording is included: check the legal requirements (consent, GDPR) first.',
        same.length && `${plural(same.length, 'user')} already ${same.length === 1 ? 'has' : 'have'} these settings and ${same.length === 1 ? 'is' : 'are'} left out.`,
        unread.length && `${plural(unread.length, 'user')} could not be read and ${unread.length === 1 ? 'is' : 'are'} left out: ${unread.map((r) => r.label).join(', ')}.`],
      head: ['User', 'Setting', 'Now', 'New'], rows: todo.flatMap((r) => templateRows(r.cur, r.patch, peers).map((x) => [r.label, ...x])), action: 'Copy', file: 'template',
    }))) return;
    await kit.batch({
      title: `Copy from ${tpl.user.Number}`, items: todo.map((r) => r.item), noun: 'user', done: 'have the settings of the template', rest: 'The others stay selected.',
      label: person, key: (u) => u.id,
      fn: async (u, undo) => {
        const target = { read: () => readTemplateFields(u.id, fields), write: (f) => api(`/Users(${u.id})`, patchOf(u.id, f)) };
        const cur = await target.read(), patch = templatePatch(tpl.values, tpl.user, u, cur, fields);
        if (!Object.keys(patch).length) return { text: 'already the same' };
        return writeFields({ undo, key: String(u.id), label: person(u), rows: templateRows(cur, patch, peers).map(([w, was, now]) => [w, now, was]), target, was: cur, sent: patch, name: templateName });
      },
      after: (results) => results.forEach((r) => { if (r.state === 'ok') selected.delete(String(r.item.id)); }),
    });
  };

  $('sections').addEventListener('change', () => { showTemplate(); kit.sync(); });
  $('tpl').onchange = () => { kit.hideResults(); loadTemplate(); };
  load();
  return kit.handle();
}
