// =====================================================================
// Tool: Phone settings (provisioning settings of the users' IP phones)
// =====================================================================
// Fields of Phone.Settings. A phone's template lists the values it accepts (list); only those are offered.
const XFER = { BXfer: 'Blind', AttXfer: 'Attended' };
const PHONE_SETTINGS = [
  { key: 'XferType', label: 'Transfer', long: 'Transfer type', w: '90px' },
  { key: 'ScreenSaver', label: 'Screensaver', long: 'Screensaver timeout', list: 'ScreenSaverTimeouts', w: 'minmax(105px,.8fr)' },
  { key: 'Backlight', label: 'Backlight', long: 'Backlight timeout', list: 'BacklightTimeouts', w: 'minmax(105px,.8fr)' },
  { key: 'PowerLed', label: 'Power LED', list: 'PowerLedSettings', w: 'minmax(110px,.9fr)' },
  { key: 'PhoneLanguage', label: 'Language', list: 'Languages', w: 'minmax(95px,.8fr)' },
  { key: 'TimeZone', label: 'Time zone', list: 'TimeZones', w: 'minmax(130px,1fr)' },
  { key: 'DateFormat', label: 'Date format', list: 'DateFormats', w: 'minmax(100px,.8fr)' },
  { key: 'TimeFormat', label: 'Time format', list: 'TimeFormats', w: 'minmax(110px,.8fr)' },
  { key: 'RingTone', label: 'Ring tone', list: 'RingTones', w: 'minmax(95px,.8fr)' },
  { key: 'QueueRingTone', label: 'Queue ring tone', list: 'QueueRingTones', w: 'minmax(110px,.8fr)' },
];
const settingDef = (key) => PHONE_SETTINGS.find((s) => s.key === key);
const settingText = (s, v) => (v == null || v === '' ? '' : s.key === 'XferType' ? XFER[v] || String(v) : String(v));
// Phone.TemplateName is a file name (yealinkT4x.ph.xml): match template ids with or without the extension
const tplKey = (name) => String(name || '').toLowerCase().replace(/(\.ph)?\.xml$/, '');
const TEMPLATE_QUERY = '/PhoneTemplates?$select=Id,XferTypeEnabled,' + PHONE_SETTINGS.filter((s) => s.list).map((s) => s.list).join(',');

const macKey = (m) => String(m || '').replace(/[^0-9a-f]/gi, '').toUpperCase();
// The settings of one phone of a user, for writeFields. raw: the phone as it was loaded, or only its MacAddress. The
// user's whole phone list goes back: a phone left out could be removed from the user.
function phoneSettings(userId, raw) {
  let list = [];
  const find = () => list.find((x) => (raw.Id != null ? x.Id === raw.Id : !!raw.MacAddress) && (!raw.MacAddress || macKey(x.MacAddress) === macKey(raw.MacAddress)));
  return {
    async read() {
      list = stripOdata(await api(`/Users(${userId})?$select=Id&$expand=Phones`))?.Phones;
      if (!Array.isArray(list)) throw new Error('the phones of this user could not be read');
      if (!find()) throw new Error('this phone is no longer in the phone list of the user in 3CX: reload and try again');
      return find().Settings || {};
    },
    mac: () => find()?.MacAddress,
    write: (fields) => {
      const p = find();
      p.Settings = { ...p.Settings, ...fields };
      return api(`/Users(${userId})`, patchOf(userId, { Phones: list }));
    },
  };
}

function mountPhones(root, ctx) {
  const kit = toolKit(root, ctx, {
    ticks: true, filters: ['search', 'dept', 'model', 'filter'],
    top: `${SEARCH_FILTER('number, name, model, MAC, value')}${DEPT_FILTER}
      <label>Model<select data-r="model" style="max-width:240px"><option value="">All models</option></select></label>
      ${SHOW_FILTER(['changed', 'Changes only'])}`,
    tools: `<button data-r="edit">Change settings</button><button data-r="revert">Discard changes</button>
      <span class="tx-sep"></span><button data-r="reprov">Reprovision</button>`,
    foot: '<button data-r="save" class="tx-primary">Save</button>',
    render: () => render(), load, dirty: () => pending.size > 0,
    buttons: () => {
      const n = selected.size;
      $('edit').textContent = n > 1 ? `Change ${n} phones` : 'Change settings';
      $('edit').disabled = !n;
      $('reprov').disabled = !n || pending.size > 0;
      $('reprov').title = pending.size ? 'Save or discard your changes first' : 'Send the selected phones their configuration again';
      $('revert').disabled = $('save').disabled = !pending.size;
    },
  });
  const { $, status } = kit;
  let phones = [];          // one row per phone: { key, user, raw, set, model, tpl }
  let seen = new Map();     // template -> setting -> values phones use now (when the template's own list is missing)
  let pending = new Map();  // phone key -> { setting: new value }
  let selected = new Set();

  const orig = (ph, k) => ph.set[k] ?? null;
  const now = (ph, k) => { const p = pending.get(ph.key); return p && k in p ? p[k] : orig(ph, k); };
  const phoneText = (ph) => `${ph.user.Number} ${ph.user.name}, ${ph.model}`;
  // [setting, now, new] of each marked change
  const changesOf = (ph) => Object.entries(pending.get(ph.key) || {}).map(([k, v]) => {
    const s = settingDef(k);
    return [s.long || s.label, settingText(s, orig(ph, k)) || 'not set', settingText(s, v)];
  });

  const L = kit.list({
    selected: () => selected, key: (ph) => ph.key, minWidth: 1560, csv: 'phone-settings',
    onTick: kit.hidePanel, // an open form belongs to the previous selection
    extra: () => ` · ${pending.size} changed`, empty: () => (phones.length ? 'No phones match the filters.' : 'No phones found.'),
    cols: [
      { id: 'Number', label: 'Number', w: '80px', val: (ph) => ph.user.Number, html: (ph) => `<b>${esc(ph.user.Number)}</b>` },
      { id: 'Name', label: 'User', w: 'minmax(130px,1fr)', val: (ph) => ph.user.name },
      { id: 'Dept', label: 'Department', w: 'minmax(110px,.8fr)', val: (ph) => deptNames(ph.user) },
      { id: 'Model', label: 'Phone', w: 'minmax(130px,1fr)', val: (ph) => ph.model, title: (ph) => [ph.raw.TemplateName, ph.raw.MacAddress].filter(Boolean).join(' · ') },
      ...PHONE_SETTINGS.map((s) => {
        const changed = (ph) => s.key in (pending.get(ph.key) || {}), was = (ph) => settingText(s, orig(ph, s.key)) || 'not set';
        return {
          id: s.key, label: s.label, long: s.long, w: s.w, val: (ph) => settingText(s, now(ph, s.key)),
          cls: (ph) => (changed(ph) ? 'tx-chg' : now(ph, s.key) == null ? 'tx-faint' : ''),
          html: (ph) => esc(settingText(s, now(ph, s.key)) || '–'),
          title: (ph) => (changed(ph) ? `${settingText(s, now(ph, s.key))} (was: ${was(ph)})` : was(ph)),
        };
      }),
    ],
  });

  // The values a phone accepts: the list of its template, or else the values phones with the same template use now
  function allowed(ph, s) {
    if (s.key === 'XferType') return ph.tpl?.XferTypeEnabled === false ? [] : Object.keys(XFER);
    const list = ph.tpl?.[s.list];
    return Array.isArray(list) ? list : [...(seen.get(tplKey(ph.raw.TemplateName))?.get(s.key) || [])];
  }

  // Mark a change; setting a phone back to its value in 3CX removes the mark
  function stage(ph, k, v) {
    const p = { ...pending.get(ph.key) };
    if (v === orig(ph, k)) delete p[k]; else p[k] = v;
    if (Object.keys(p).length) pending.set(ph.key, p); else pending.delete(ph.key);
  }

  // The marked changes stay, for the phones where 3CX does not have them yet; fresh: drop them
  async function load(fresh = false) {
    status('Loading users, phones and phone templates...');
    try {
      const [list, tpls] = await Promise.all([loadUserList(USERS_PHONES), getAll(TEMPLATE_QUERY).catch(() => null)]);
      const byTpl = new Map((tpls || []).map((t) => [tplKey(t.Id), t]));
      phones = list.users.flatMap((u) => u.rawPhones.map((p, i) => ({
        key: `${u.id}:${p.Id ?? 'i' + i}`, user: u, raw: p, set: p.Settings || {},
        model: p.Name || p.TemplateName || 'Phone', tpl: byTpl.get(tplKey(p.TemplateName)) || null,
      })));
      seen = new Map();
      for (const ph of phones) {
        const t = tplKey(ph.raw.TemplateName);
        if (!seen.has(t)) seen.set(t, new Map());
        for (const s of PHONE_SETTINGS) {
          const v = orig(ph, s.key);
          if (v == null || v === '') continue;
          if (!seen.get(t).has(s.key)) seen.get(t).set(s.key, new Set());
          seen.get(t).get(s.key).add(v);
        }
      }
      const keep = fresh ? [] : [...pending];
      pending = new Map();
      for (const [k, ch] of keep) {
        const ph = phones.find((x) => x.key === k);
        if (ph) Object.entries(ch).forEach(([s, v]) => stage(ph, s, v));
      }
      selected = new Set([...selected].filter((k) => phones.some((ph) => ph.key === k)));
      kit.fill('dept', options(list.depts.map((d) => [d.id, d.name]), 'All departments'));
      kit.fill('model', options([...new Set(phones.map((ph) => ph.model))].sort(cmp).map((m) => [m, m]), 'All models'));
      const lost = phones.filter((ph) => !ph.tpl).length;
      kit.note(!list.feats.phones ? 'This 3CX version did not return the phones of the users.'
        : !tpls ? 'The phone templates could not be loaded. Only values that phones with the same template use now are offered.'
        : lost ? `${plural(lost, 'phone')} use a template that was not found. For those, only values that phones with the same template use now are offered.` : '');
      render();
      status(`${plural(phones.length, 'phone')} of ${plural(new Set(phones.map((ph) => ph.user.id)).size, 'user')}. Tick phones and click Change settings.`);
      return '';
    } catch (e) {
      status('Error: ' + errorText(e));
      return errorText(e);
    }
  }

  function render() {
    const match = kit.matcher($('search').value), dept = $('dept').value, model = $('model').value, f = $('filter').value;
    L.draw(phones.filter((ph) => {
      if (!match(ph.user.Number, () => [ph.user.Number, ph.user.name, deptNames(ph.user), ph.model, ph.raw.TemplateName, ph.raw.MacAddress,
        ...PHONE_SETTINGS.map((s) => settingText(s, now(ph, s.key)))].join(' '))) return false;
      if (dept && !ph.user.depts.some((d) => d.id === dept)) return false;
      if (model && ph.model !== model) return false;
      return f === 'sel' ? selected.has(ph.key) : f === 'changed' ? pending.has(ph.key) : true;
    }), phones.length);
  }

  // --- Change settings (only ticked settings change) ---
  $('edit').onclick = () => {
    const sel = phones.filter((ph) => selected.has(ph.key));
    if (!sel.length || kit.busy) return;
    const field = (s) => {
      const lists = sel.map((ph) => allowed(ph, s));
      const values = [...new Set(lists.flat())];
      // What the selected phones have in 3CX now, most common first; that value is preselected
      const count = new Map();
      sel.forEach((ph) => { const v = orig(ph, s.key); count.set(v, (count.get(v) || 0) + 1); });
      const common = [...count].sort((a, b) => b[1] - a[1]);
      const inUse = common.slice(0, 4).map(([v, n]) => `${settingText(s, v) || 'not set'} (${n})`).join(', ') + (common.length > 4 ? ', …' : '');
      const pick = common.find(([v]) => values.includes(v))?.[0];
      const control = values.length
        ? `<select data-p="${s.key}" data-for="${s.key}" style="width:100%">${values.map((v) => `<option value="${esc(v)}" ${v === pick ? 'selected' : ''}>${esc(settingText(s, v))}${lists.every((l) => l.includes(v)) ? '' : ' (not on all models)'}</option>`).join('')}</select>`
        : '<span class="tx-faint">Not available for these phones</span>';
      return `<label class="tx-inline"><input type="checkbox" data-p="c-${s.key}" ${values.length ? '' : 'disabled'}> ${esc(s.long || s.label)}</label>
        <div>${control}<div class="tx-faint" style="font-size:12px;margin-top:2px">Now: ${esc(inUse)}</div></div>`;
    };
    const half = Math.ceil(PHONE_SETTINGS.length / 2);
    const models = new Set(sel.map((ph) => ph.model)).size;
    const P = kit.panel(`
      <div class="tx-panel-h">Change ${plural(sel.length, 'phone')}${models > 1 ? ` (${models} models)` : ''}</div>
      <div class="tx-muted" style="margin-bottom:8px">Only ticked settings change. The lists show the values the templates of these phones allow.</div>
      <div class="tx-mecols"><div class="tx-me">${PHONE_SETTINGS.slice(0, half).map(field).join('')}</div>
        <div class="tx-me">${PHONE_SETTINGS.slice(half).map(field).join('')}</div></div>
      <div class="tx-prow" style="margin:12px 0 0"><button data-p="go" class="tx-primary">Mark changes</button><button data-p="cancel">Cancel</button></div>`);
    // Picking a value ticks the setting
    $('panel').querySelectorAll('[data-for]').forEach((el) => {
      el.addEventListener('change', () => { P('c-' + el.dataset.for).checked = true; });
    });
    P('cancel').onclick = kit.hidePanel;
    P('go').onclick = () => {
      const on = PHONE_SETTINGS.filter((s) => P('c-' + s.key).checked);
      if (!on.length) return tell('Tick at least one setting');
      const skipped = new Map();
      for (const ph of sel) {
        for (const s of on) {
          const v = P(s.key).value;
          if (allowed(ph, s).includes(v)) { stage(ph, s.key, v); continue; }
          const why = `${ph.model}: ${s.long || s.label} "${settingText(s, v)}"`;
          skipped.set(why, (skipped.get(why) || 0) + 1);
        }
      }
      kit.hidePanel();
      render();
      const marked = sel.filter((ph) => pending.has(ph.key)).length;
      status(`${plural(marked, 'phone')} with changes, shown in green. Check them and click Save.` +
        (skipped.size ? `\nNot available on these phones, left as they are:\n${[...skipped].map(([w, n]) => `${w} (${plural(n, 'phone')})`).join('\n')}` : ''));
    };
  };
  $('revert').onclick = () => { pending = new Map(); render(); };

  $('save').onclick = async () => {
    const todo = phones.filter((ph) => pending.has(ph.key));
    if (!todo.length || kit.busy) return;
    if (!(await preview({
      title: `Change the settings of ${plural(todo.length, 'phone')}`, head: ['Number', 'Name', 'Phone', 'Setting', 'Now', 'New'], action: 'Save', file: 'phone-settings',
      rows: todo.flatMap((ph) => changesOf(ph).map((c) => [ph.user.Number, ph.user.name, ph.model, ...c])),
    }))) return;
    await kit.batch({
      title: 'Phone settings', items: todo, noun: 'phone', done: 'saved in 3CX. If a phone does not show the change, reprovision it', rest: 'What was not saved is still marked in green.',
      label: phoneText, key: (ph) => ph.key,
      fn: (ph, undo) => writeFields({
        undo, key: ph.key, label: phoneText(ph), rows: changesOf(ph).map(([what, was, now]) => [what, now, was]),
        target: phoneSettings(ph.user.id, ph.raw), sent: { ...pending.get(ph.key) }, name: (k) => settingDef(k).label,
      }),
    });
  };

  // --- Reprovision: 3CX sends the phone its configuration again ---
  $('reprov').onclick = async () => {
    const sel = phones.filter((ph) => selected.has(ph.key)), todo = sel.filter((ph) => ph.raw.MacAddress);
    if (!todo.length) return tell('Not possible', 'The selected phones have no MAC address in 3CX, so they cannot be reprovisioned from here.');
    if (!(await preview({
      title: `Reprovision ${plural(todo.length, 'phone')}`, note: '3CX sends each phone its configuration again.', warn: ['Some phones restart to apply it, which ends calls in progress.',
        sel.length > todo.length && `${plural(sel.length - todo.length, 'phone')} without a MAC address will be skipped.`],
      head: ['Number', 'Name', 'Phone', 'MAC address'], rows: todo.map((ph) => [ph.user.Number, ph.user.name, ph.model, ph.raw.MacAddress]), action: 'Reprovision', file: 'reprovision',
    }))) return;
    kit.begin();
    const results = await kit.run(todo, {
      verb: 'Reprovisioning', label: phoneText, key: (ph) => ph.key,
      fn: async (ph) => { await api('/Users/Pbx.ReprovisionPhone', { method: 'POST', body: JSON.stringify({ mac: ph.raw.MacAddress }) }); },
    });
    kit.end();
    status(`3CX accepted the reprovision of ${results.filter((r) => r.state === 'ok').length} of ${plural(todo.length, 'phone')}.`);
    kit.showResults(results);
  };

  load();
  return kit.handle();
}
