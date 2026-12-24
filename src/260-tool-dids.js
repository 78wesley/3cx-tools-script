// =====================================================================
// Tool: DID numbers (add many numbers to a trunk, route and name many numbers at once)
// =====================================================================
// A trunk lists its numbers in Trunks.DidNumbers; adding numbers sends the trunk's whole list back with the new ones
// (PATCH Trunks). Each number is routed by an inbound rule (InboundRules: Data = the number, a destination for
// office hours, out of office hours and holidays); DidNumbers lists every number with its rule (RoutingRule).
// The web meeting bridge trunk is left out (see isWebMeetingTrunk).
// Routing a number changes its rule (PATCH) or creates one (POST), shaped like the PBX's other DID rules.
// The name of a number is the name of its rule (RuleName). The 3CX console sets it with the pencil at the number on its
// destination (Pbx.SetRoutes sends it as DisplayName), and RuleName is the only field 3CX has for it, so the tool writes
// that (PATCH InboundRules). A number without a route has no rule, so it can only get a name once it is routed.
// After each change the tool reads 3CX again and reports what it has.
const TRUNK_DIDS = ['Id,Number,DidNumbers,Tags,Gateway($select=Name,TemplateFilename)', 'Id,Number,DidNumbers,Gateway($select=Name,TemplateFilename)',
  'Id,Number,DidNumbers,Gateway($select=Name)', 'Id,Number,DidNumbers,Gateway'].map((x) => '/Trunks?$select=' + x);
// The web meeting bridge is a trunk too (tag WM; the console leaves it out of outbound rules). Its numbers are dial-in
// numbers for web meetings, not DIDs to route, so the tools leave it out. Without tags: by its gateway name or template.
const isWebMeetingTrunk = (t) => (t.Tags || []).some((x) => (x?.Name ?? x) === 'WM') ||
  /web\s*meeting/i.test(`${t.Gateway?.Name || ''} ${t.Gateway?.TemplateFilename || ''}`);
const DID_MAX = 10000;
// "3100001000-999" = 3100001000 to 3100001999 (the end replaces the last digits), "3100001000-3100001999" too
function parseDids(text) {
  const numbers = [], errors = [];
  for (const tok of String(text || '').split(/[\s,;]+/).filter(Boolean)) {
    const m = /^(\+?)(\d+)(?:-(\d+))?$/.exec(tok);
    if (!m) { errors.push(`"${tok}" is not a number or range`); continue; }
    const [, plus, a, b] = m;
    if (!b) { numbers.push(plus + a); continue; }
    const end = b.length < a.length ? a.slice(0, a.length - b.length) + b : b;
    if (end.length !== a.length) { errors.push(`"${tok}": the end has more digits than the start`); continue; }
    const from = BigInt(a), to = BigInt(end);
    if (to < from) { errors.push(`"${tok}": the end is before the start`); continue; }
    if (to - from >= BigInt(DID_MAX)) { errors.push(`"${tok}": more than ${DID_MAX} numbers`); continue; }
    for (let x = from; x <= to; x++) numbers.push(plus + x.toString().padStart(a.length, '0'));
  }
  return { numbers: [...new Set(numbers)], errors };
}
const didKey = (trunkId, number) => `${trunkId}|${number}`;
// Peer types a DID can go to, and the destination type for them
const DID_TARGET = { Extension: 'Extension', Queue: 'Queue', RingGroup: 'RingGroup', IVR: 'IVR', RoutePoint: 'RoutePoint' };

const RULE_DESTS = ['OfficeHoursDestination', 'OutOfOfficeHoursDestination', 'HolidaysDestination'];
const inboundDests = (id) => entityFields(`/InboundRules(${id})`, id, `?$select=Id,${RULE_DESTS}`);
const trunkDids = async (id) => (stripOdata(await api(`/Trunks(${id})?$select=Id,DidNumbers`)).DidNumbers || []).map(String);
const setTrunkDids = (id, list) => api(`/Trunks(${id})`, patchOf(id, { DidNumbers: list }));
// The rules that route a number, as 3CX has them now
const rulesFor = async (number) => (await getAll(`/InboundRules?$select=Id,Data&$filter=Data eq '${String(number).replace(/'/g, "''")}'`)).map(stripOdata);
const ruleName = (id) => entityFields(`/InboundRules(${id})`, id, '?$select=Id,RuleName');
// A pasted number is found by its digits: Excel drops the leading 0 of 0201234567 and the + of +31201234567
const didDigits = (s) => String(s ?? '').replace(/\D/g, '').replace(/^0+/, '');
// Column titles of a pasted list of names, in English and Dutch (Export CSV has Number and Name)
const DID_HEADERS = {
  number: ['number', 'did', 'did number', 'ddi', 'ddi number', 'phone number', 'nummer', 'did nummer', 'telefoonnummer', 'number of the did'],
  name: ['name', 'display name', 'description', 'label', 'rule', 'rule name', 'naam', 'weergavenaam', 'omschrijving', 'beschrijving'],
};

function mountDids(root, ctx) {
  const kit = toolKit(root, ctx, {
    ticks: true, filters: ['search', 'trunk', 'filter'],
    top: `${SEARCH_FILTER('number, name, destination')}
      <label>Trunk<select data-r="trunk"><option value="">All trunks</option></select></label>
      <label>Show
        <select data-r="filter"><option value="">All numbers</option><option value="free">Without a route</option><option value="routed">With a route</option><option value="changed">Changed names</option><option value="sel">Selected only</option></select>
      </label>`,
    tools: `<button data-r="add">Add numbers</button><span class="tx-sep"></span><button data-r="assign">Route</button><button data-r="unroute">Remove route</button>
      <span class="tx-sep"></span><button data-r="name">Set name</button><button data-r="paste">Paste names</button><button data-r="revert">Discard changes</button>`,
    foot: '<button data-r="save" class="tx-primary">Save names</button>',
    render: () => render(), load: (fresh) => load(fresh), dirty: () => pending.size > 0,
    buttons: () => {
      const n = selected.size, routed = rows.filter((x) => selected.has(x.key) && x.rule?.Id != null).length;
      $('assign').textContent = n ? `Route ${plural(n, 'number')}` : 'Route';
      $('assign').disabled = !n;
      $('unroute').disabled = !routed;
      $('name').disabled = !routed;
      $('name').textContent = routed ? `Name ${plural(routed, 'number')}` : 'Set name';
      $('add').disabled = !trunks.length;
      $('revert').disabled = $('save').disabled = !pending.size;
      $('save').textContent = pending.size ? `Save ${plural(pending.size, 'name')}` : 'Save names';
    },
  });
  const { $, status } = kit;
  let trunks = [];   // { id, number, name, dids: [] }
  let rows = [];     // { key, number, trunk, rule }
  let rules = [];
  let peers = new Map();
  let selected = new Set(); // row keys
  let pending = new Map();  // row key -> the new name, not saved yet
  let cur = null;           // { k, edit, typed }: the row whose name has the focus; edit: typing in it

  const dest = (row) => destText(row.rule?.OfficeHoursDestination, peers);
  const ooo = (row) => {
    const r = row.rule;
    if (!r || !r.OutOfOfficeHoursDestination || destKey(r.OutOfOfficeHoursDestination) === destKey(r.OfficeHoursDestination)) return '';
    return destText(r.OutOfOfficeHoursDestination, peers);
  };

  // --- Names ---
  const origName = (x) => String(x.rule?.RuleName ?? '');
  const nameOf = (x) => (pending.has(x.key) ? pending.get(x.key) : origName(x));
  const nameLock = (x) => (x.rule?.Id == null ? 'no route yet: route it first, then it can get a name' : '');
  const nameBad = (x) => (pending.has(x.key) && !pending.get(x.key) ? 'a name is needed' : '');
  // Mark a new name; the name 3CX has removes the mark. Returns '' or why it can't
  function stage(x, v) {
    v = String(v ?? '').replace(/\s+/g, ' ').trim();
    if (nameLock(x)) return nameLock(x);
    if (v === origName(x)) pending.delete(x.key); else pending.set(x.key, v);
    return '';
  }
  // What the destination of a number is called, for {dest}: the name of the user, queue, ..., or the external number
  function destName(d) {
    if (!d?.To) return '';
    if (d.To === 'External') return String(d.External || d.Number || '');
    if (!DEST_NUMBERED.has(d.To)) return DEST_LABEL[d.To] || d.To;
    const n = String(d.Number ?? '');
    return peers.get(n)?.name || d.Name || n;
  }
  // A name from a pattern: {dest} the name of where the number goes, {ext} its extension number, {number} the number
  const fillName = (pattern, x) => {
    const d = x.rule?.OfficeHoursDestination;
    const part = { dest: destName(d), ext: DEST_NUMBERED.has(d?.To) ? String(d.Number ?? '') : '', number: x.number };
    return String(pattern).replace(/\{(dest|ext|number)\}/gi, (_, t) => part[t.toLowerCase()]).replace(/\s+/g, ' ').trim();
  };
  const nameCell = (x) => {
    if (cur?.edit && cur.k === x.key) return `<input class="tx-in" data-in="name" value="${esc(nameOf(x))}" aria-label="Name of ${esc(x.number)}">`;
    const why = nameLock(x) || nameBad(x);
    return `<span class="tx-cell${nameBad(x) ? ' tx-no' : ''}${cur?.k === x.key ? ' tx-cur' : ''}" data-f="name" tabindex="-1"${why ? ` title="${esc(why)}"` : ''}>${esc(nameOf(x)) || '&nbsp;'}</span>`;
  };

  const L = kit.list({
    selected: () => selected, key: (x) => x.key, csv: 'dids', onTick: kit.hidePanel, extra: () => (pending.size ? ` · ${pending.size} changed` : ''),
    empty: () => (rows.length ? 'No numbers match the filters.' : 'No DID numbers. Use Add numbers to add them to a trunk.'),
    cols: [
      { id: 'Number', label: 'Number', w: 'minmax(130px,.8fr)', val: (x) => x.number, html: (x) => `<b>${esc(x.number)}</b>` },
      { id: 'Name', label: 'Name', w: 'minmax(150px,1fr)', val: nameOf, html: (x) => nameCell(x), title: () => '',
        cls: (x) => `tx-ed${pending.has(x.key) ? ' tx-chg' : ''}${nameLock(x) ? ' tx-faint' : ''}` },
      { id: 'Trunk', label: 'Trunk', w: 'minmax(120px,.8fr)', val: (x) => x.trunk?.name || '' },
      { id: 'Dest', label: 'Goes to', w: 'minmax(180px,1.3fr)', val: (x) => (x.rule ? dest(x) : ''), html: (x) => (x.rule ? esc(dest(x)) : '<span class="tx-faint">No route</span>') },
      { id: 'Ooo', label: 'Out of office hours', w: 'minmax(150px,1fr)', val: ooo },
    ],
    onClick: (e, x) => {
      const c = e.target.closest('[data-f], [data-in]');
      if (!c || (c.dataset.f && nameLock(x))) return false; // a number without a route: the click ticks it
      if (c.dataset.f) go(x.key, true);
      return true;
    },
  });

  async function load(fresh = false) {
    status('Loading numbers...');
    try {
      const [t, dids, r, p] = await Promise.all([
        firstWorking(TRUNK_DIDS),
        firstWorking(['/DidNumbers?$expand=RoutingRule', '/DidNumbers']).catch(() => []),
        firstWorking(['/InboundRules?$expand=TrunkDN($select=Id,Number,Name)', '/InboundRules']).catch(() => []),
        loadPeers().catch(() => new Map()),
      ]);
      peers = p;
      rules = r.map(stripOdata);
      const bridges = t.filter(isWebMeetingTrunk), bridgeIds = new Set(bridges.map((x) => x.Id));
      trunks = t.filter((x) => Array.isArray(x.DidNumbers) && !bridgeIds.has(x.Id))
        .map((x) => ({ id: x.Id, number: String(x.Number ?? ''), name: x.Gateway?.Name || x.Number || '#' + x.Id, dids: x.DidNumbers }));
      const bridgeNumbers = new Set([...bridges.flatMap((x) => x.DidNumbers || []), ...dids.filter((d) => bridgeIds.has(d.TrunkId)).map((d) => d.Number)].map(String));
      kit.note(bridgeNumbers.size ? `${plural(bridgeNumbers.size, 'number')} of the web meeting bridge (${bridges.map((x) => x.Gateway?.Name || x.Number).join(', ')}) ` +
        `${bridgeNumbers.size === 1 ? 'is' : 'are'} not shown: those are dial-in numbers for web meetings.` : '');
      const byKey = new Map();
      const add = (trunkId, number, rule) => {
        const k = didKey(trunkId, number);
        const row = byKey.get(k) || { key: k, number: String(number), trunk: trunks.find((x) => x.id === trunkId), rule: null };
        row.rule = row.rule || rule || null;
        byKey.set(k, row);
      };
      for (const tr of trunks) for (const n of tr.dids) add(tr.id, n);
      for (const d of dids) if (!bridgeIds.has(d.TrunkId)) add(d.TrunkId, d.Number, d.RoutingRule ? stripOdata(d.RoutingRule) : null);
      // A rule that DidNumbers did not link: the rule for this number (on this trunk, if the rule names one)
      for (const row of byKey.values()) {
        const full = rules.find((x) => (row.rule?.Id != null && x.Id === row.rule.Id) ||
          (row.rule?.Id == null && String(x.Data) === row.number && (!x.TrunkDN?.Id || x.TrunkDN.Id === row.trunk?.id)));
        if (full) row.rule = full;
      }
      rows = [...byKey.values()];
      selected = new Set([...selected].filter((k) => byKey.has(k)));
      // Names not saved yet stay marked, unless 3CX has them by now (Reload starts afresh)
      const keep = fresh ? [] : [...pending];
      pending = new Map();
      for (const [k, v] of keep) if (byKey.has(k)) stage(byKey.get(k), v);
      if (cur && !byKey.has(cur.k)) cur = null;
      kit.fill('trunk', options(trunks.map((x) => [x.id, `${x.name} (${x.dids.length})`]), 'All trunks'));
      render();
      status(`${plural(rows.length, 'number')} on ${plural(trunks.length, 'trunk')}, ${rows.filter((x) => !x.rule).length} without a route. Click a name to change it.`);
      return '';
    } catch (e) {
      status('Error: ' + errorText(e));
      return errorText(e);
    }
  }

  function render() {
    const match = kit.matcher($('search').value), tr = $('trunk').value, f = $('filter').value;
    L.draw(rows.filter((x) => {
      if (tr && String(x.trunk?.id) !== tr) return false;
      if (f === 'free' && x.rule) return false;
      if (f === 'routed' && !x.rule) return false;
      if (f === 'changed' && !pending.has(x.key)) return false;
      if (f === 'sel' && !selected.has(x.key)) return false;
      return match(x.number, () => `${x.number} ${nameOf(x)} ${dest(x)} ${ooo(x)}`);
    }), rows.length);
    focusCur();
  }

  // --- The name with the focus, and typing in it (like the Users sheet, with one column) ---
  const cellEl = () => cur && $('list').querySelector(`.tx-r[data-k="${cur.k}"] [data-${cur.edit ? 'in' : 'f'}="name"]`);
  // force: also when the focus is somewhere else, such as in Search (a filter draws the list again while typing there)
  function focusCur(force = false) {
    const el = cellEl(), at = document.activeElement;
    if (!el || (!force && at && at !== document.body && !$('list').contains(at))) return;
    el.focus();
    if (el.tagName === 'INPUT' && cur.typed != null) { el.value = cur.typed; cur.typed = null; }
  }
  // What was typed in the name being edited is marked
  function keepTyped() {
    const el = cur?.edit && cellEl(), x = el && rows.find((r) => r.key === cur.k);
    if (!x) return;
    const why = stage(x, el.value);
    if (why) status(`${x.number}: ${why}`);
    kit.sync();
  }
  function go(k, edit = false, typed = null) {
    keepTyped();
    const was = cur?.k;
    cur = { k, edit, typed };
    L.refresh([...new Set([was, k].filter(Boolean))]);
    focusCur(true);
  }
  // To the name dr rows further, without typing in it
  function move(dr) {
    const list = L.shown, i = list.findIndex((r) => r.key === cur.k), was = cur.k;
    cur = { k: list[Math.max(0, Math.min(list.length - 1, i + dr))]?.key ?? was, edit: false };
    L.refresh([...new Set([was, cur.k])]);
    focusCur(true);
  }
  $('list').addEventListener('keydown', (e) => {
    if (!cur || kit.busy || !e.target.closest('[data-f], [data-in]')) return;
    const x = rows.find((r) => r.key === cur.k);
    if (!x) return;
    if (cur.edit) {
      if (e.key === 'Enter' || e.key === 'Tab') { e.preventDefault(); keepTyped(); move(e.shiftKey ? -1 : 1); }
      else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); move(0); }
      return;
    }
    if (e.key === 'ArrowUp' || e.key === 'ArrowDown') { e.preventDefault(); move(e.key === 'ArrowUp' ? -1 : 1); }
    else if (nameLock(x)) return;
    else if (e.key === 'Enter' || e.key === 'F2') { e.preventDefault(); go(cur.k, true); }
    else if (e.key === 'Delete' || e.key === 'Backspace') { e.preventDefault(); go(cur.k, true, ''); }
    else if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) { e.preventDefault(); go(cur.k, true, e.key); }
  });
  // Leaving a name keeps what was typed, wherever the focus goes
  $('list').addEventListener('focusout', (e) => {
    if (!cur?.edit || !e.target.matches('[data-in]') || $('list').contains(e.relatedTarget)) return;
    setTimeout(() => {
      if (!cur?.edit || document.activeElement === cellEl()) return;
      keepTyped();
      cur.edit = false;
      L.refresh([cur.k]);
    }, 0);
  });

  // A list of numbers with names: two columns, with or without titles (Export CSV with the names filled in works too).
  // Resolves { marks: [[row, name]], missing: numbers not found } or { error }
  function readNames(table) {
    const head = (table[0] || []).map((h) => String(h).toLowerCase().replace(/[_.-]/g, ' ').replace(/\s+/g, ' ').trim());
    let num = head.findIndex((h) => DID_HEADERS.number.includes(h)), name = head.findIndex((h) => DID_HEADERS.name.includes(h));
    const known = num >= 0 || name >= 0;
    if (num < 0) num = name === 0 ? 1 : 0;
    if (name < 0) name = num === 0 ? 1 : 0;
    // A first row without digits where the number should be is a row of titles too
    const titled = known || !/\d/.test(table[0]?.[num] ?? '');
    const lines = (titled ? table.slice(1) : table).filter((r) => r.some(Boolean));
    if (!lines.length) return { error: titled && table.length ? 'Only a title row: add the numbers below it.' : '' };
    if (lines.every((r) => r.length < 2)) return { error: 'Two columns are needed: the number and its name.' };
    const byDigits = new Map();
    for (const x of rows) { const d = didDigits(x.number); byDigits.set(d, [...(byDigits.get(d) || []), x]); }
    const marks = [], missing = [];
    for (const r of lines) {
      const d = didDigits(r[num]), found = (d && byDigits.get(d)) || [];
      if (!found.length) missing.push(r[num] || '(empty)');
      for (const x of found) marks.push([x, r[name] ?? '']);
    }
    return { marks, missing };
  }
  // Mark the names of a list; resolves what was not taken over
  const markNames = (marks) => marks.map(([x, v]) => [x, stage(x, v)]).filter(([, why]) => why).map(([x, why]) => `${x.number} (${why})`);

  // Paste into a name: one column goes down from there; two or more columns are a list of numbers and names
  $('list').addEventListener('paste', (e) => {
    const text = e.clipboardData?.getData('text/plain') ?? '';
    if (!cur || kit.busy || !e.target.closest('[data-f], [data-in]') || (cur.edit && !/[\t\n]/.test(text.replace(/\r?\n$/, '')))) return;
    e.preventDefault();
    keepTyped();
    cur.k = e.target.closest('.tx-r[data-k]')?.dataset.k ?? cur.k; // the name it was pasted into
    const block = text.includes('\t') ? parseTable(text).rows : text.replace(/\r\n?/g, '\n').replace(/\n+$/, '').split('\n').map((l) => [l]);
    let done, why, missing = [];
    if (block.some((r) => r.length > 1)) {
      const x = readNames(block);
      if (x.error) { status(x.error); return; }
      why = markNames(x.marks);
      done = x.marks.length - why.length;
      missing = x.missing;
    } else {
      const r0 = Math.max(0, L.shown.findIndex((r) => r.key === cur.k));
      const marks = block.map(([v], i) => [L.shown[r0 + i], v]).filter(([x]) => x);
      why = markNames(marks);
      done = marks.length - why.length;
      if (marks.length < block.length) why.push(`${plural(block.length - marks.length, 'name')} (no number below)`);
    }
    cur.edit = false;
    render();
    status(`${plural(done, 'name')} pasted. Check them and click Save.${why.length ? `\nNot taken over: ${few(why, 8)}` : ''}${missing.length ? `\nNot found: ${few(missing)}` : ''}`);
  });

  // --- One name, or a pattern, for the ticked numbers ---
  $('name').onclick = () => {
    const sel = rows.filter((x) => selected.has(x.key) && !nameLock(x)), skipped = rows.filter((x) => selected.has(x.key) && nameLock(x));
    if (!sel.length || kit.busy) return;
    const P = kit.panel(`
      <div class="tx-panel-h">Name ${plural(sel.length, 'number')}</div>
      <div class="tx-prow"><label>Name<input data-p="v" value="{dest}" style="width:280px"></label>
        <span class="tx-muted">Insert:</span><button data-p="t-dest" data-t="{dest}" title="The name of the user, queue, ... the number goes to">Destination name</button>
        <button data-p="t-ext" data-t="{ext}" title="The extension number the number goes to">Extension</button><button data-p="t-number" data-t="{number}" title="The DID number itself">Number</button></div>
      <div class="tx-muted"><code>{dest}</code> becomes the name of where each number goes during office hours, <code>{ext}</code> its extension number and
        <code>{number}</code> the number itself, so <code>{dest}</code> names every number after its user or queue. Without these, every number gets the same name.</div>
      <div class="tx-muted" data-p="info" style="margin:6px 0 10px"></div>
      <div class="tx-prow" style="margin:0"><button data-p="go" class="tx-primary">Mark changes</button><button data-p="cancel">Cancel</button><span class="tx-muted">Nothing is saved until you click Save.</span></div>`);
    const plan = () => sel.map((x) => [x, fillName(P('v').value, x)]);
    const info = () => {
      const pl = plan(), ok = pl.filter(([, v]) => v), empty = pl.filter(([, v]) => !v);
      P('info').textContent = (ok.length ? `For example: ${ok.slice(0, 3).map(([x, v]) => `${x.number} → ${v}`).join(', ')}${ok.length > 3 ? ', …' : ''}.` : '') +
        (empty.length ? ` ${plural(empty.length, 'number')} would get no name and ${empty.length === 1 ? 'is' : 'are'} skipped: ${few(empty.map(([x]) => x.number), 5)}.` : '') +
        (skipped.length ? ` ${plural(skipped.length, 'ticked number')} without a route ${skipped.length === 1 ? 'is' : 'are'} left out.` : '');
      P('go').disabled = !ok.length;
      P('go').textContent = ok.length ? `Mark ${plural(ok.length, 'name')}` : 'Mark changes';
    };
    for (const t of ['t-dest', 't-ext', 't-number']) {
      P(t).onclick = () => {
        const el = P('v'), at = el.selectionStart ?? el.value.length, end = el.selectionEnd ?? at;
        el.value = el.value.slice(0, at) + P(t).dataset.t + el.value.slice(end);
        el.focus();
        el.setSelectionRange?.(at + P(t).dataset.t.length, at + P(t).dataset.t.length);
        info();
      };
    }
    P('v').oninput = info;
    P('v').onkeydown = (e) => { if (e.key === 'Enter' && !P('go').disabled) { e.preventDefault(); P('go').click(); } };
    P('cancel').onclick = kit.hidePanel;
    P('go').onclick = () => {
      const marks = plan().filter(([, v]) => v);
      markNames(marks);
      kit.hidePanel();
      render();
      status(`${plural(marks.length, 'name')} marked. Check them and click Save.`);
    };
    P('v').focus();
    P('v').select();
    info();
  };

  // --- A list of numbers and names, from Excel or a CSV ---
  $('paste').onclick = () => {
    const P = kit.panel(`
      <div class="tx-panel-h">Paste names</div>
      <div class="tx-muted" style="margin-bottom:6px">Copy two columns from Excel: the number and its name, with or without titles. A file from Export CSV with the
        Name column filled in works too. A number is found by its digits, also when Excel dropped its leading 0 or +.</div>
      <textarea data-p="text" rows="6" placeholder="Number&#9;Name&#10;3100001000&#9;Reception&#10;3100001001&#9;Sales"></textarea>
      <div class="tx-muted" data-p="info" style="margin:6px 0 10px"></div>
      <div class="tx-prow" style="margin:0"><button data-p="go" class="tx-primary" disabled>Mark changes</button><button data-p="cancel">Cancel</button><span class="tx-muted">Nothing is saved until you click Save.</span></div>`);
    const read = () => { const t = parseTable(P('text').value).rows; return t.length ? readNames(t) : { error: '' }; };
    P('text').oninput = () => {
      const x = read(), ok = (x.marks || []).filter(([r]) => !nameLock(r)), off = (x.marks || []).filter(([r]) => nameLock(r));
      P('go').disabled = !!x.error || !ok.length;
      P('info').className = x.error ? 'tx-no' : 'tx-muted';
      P('info').textContent = x.error ?? `${plural(ok.length, 'number')} found.` +
        (off.length ? ` Without a route, so no name yet: ${few(off.map(([r]) => r.number))}.` : '') + (x.missing.length ? ` Not found: ${few(x.missing)}.` : '');
    };
    P('cancel').onclick = kit.hidePanel;
    P('go').onclick = () => {
      const x = read();
      if (x.error) return;
      const why = markNames(x.marks);
      kit.hidePanel();
      render();
      status(`${plural(x.marks.length - why.length, 'name')} marked. Check them and click Save.${why.length ? `\nNot taken over: ${few(why, 8)}` : ''}` +
        (x.missing.length ? `\nNot found: ${few(x.missing)}` : ''));
    };
    P('text').focus();
  };
  $('revert').onclick = () => { pending = new Map(); cur = null; render(); kit.sync(); };

  // --- Save the names: one PATCH per rule, read back ---
  $('save').onclick = async () => {
    if (cur?.edit) { keepTyped(); cur.edit = false; }
    const todo = rows.filter((x) => pending.has(x.key) && x.rule?.Id != null);
    if (!todo.length || kit.busy) return render();
    const bad = todo.filter(nameBad);
    if (bad.length) { render(); return tell('Check the red names', `Every number needs a name. Empty now: ${few(bad.map((x) => x.number))}`); }
    // A rule that routes the number on two trunks is written once, with the name typed last
    const items = [...new Map(todo.map((x) => [x.rule.Id, x])).values()];
    if (!(await preview({
      title: `Name ${plural(items.length, 'number')}`, head: ['Number', 'Goes to', 'Now', 'New'], action: 'Save', file: 'did-names',
      note: 'The name of a number is the name of its inbound rule. 3CX shows it with the number at its destination.',
      rows: items.map((x) => [x.number, dest(x), origName(x) || 'empty', nameOf(x)]),
    }))) return;
    cur = null;
    await kit.batch({
      title: 'Name numbers', items, noun: 'name', done: 'saved', rest: 'What was not saved is still marked in green.',
      label: (x) => `${x.number}: ${nameOf(x)}`, key: (x) => x.key,
      fn: (x, undo) => writeFields({ undo, key: x.key, label: x.number, rows: [['Name', nameOf(x), origName(x) || 'empty']], target: ruleName(x.rule.Id),
        sent: { RuleName: nameOf(x) }, name: () => 'the name' }),
      after: (results) => results.forEach((r) => { if (r.state === 'ok') pending.delete(r.key); }),
    });
  };

  // --- Add numbers to a trunk ---
  $('add').onclick = () => {
    const P = kit.panel(`
      <div class="tx-panel-h">Add numbers to a trunk</div>
      <div class="tx-prow"><label>Trunk<select data-p="trunk" class="tx-wide">${options(trunks.map((x) => [x.id, `${x.name} (${x.dids.length} numbers)`]))}</select></label></div>
      <label>Numbers: one per line, or separated by commas. A range: <code>3100001000-999</code> or <code>3100001000-3100001999</code>
        <textarea data-p="text" rows="4" placeholder="3100001000-999"></textarea></label>
      <div class="tx-muted" data-p="info" style="margin:6px 0 10px"></div>
      <div class="tx-prow" style="margin:0"><button data-p="go" class="tx-primary" disabled>Add</button><button data-p="cancel">Cancel</button></div>`);
    if ($('trunk').value) P('trunk').value = $('trunk').value;
    const parsed = () => {
      const { numbers, errors } = parseDids(P('text').value);
      const tr = trunks.find((x) => String(x.id) === P('trunk').value), have = new Set(tr?.dids.map(String));
      return { tr, errors, add: numbers.filter((n) => !have.has(n)), already: numbers.filter((n) => have.has(n)) };
    };
    const info = () => {
      const { add, already, errors } = parsed();
      P('info').textContent = errors.length ? errors.join('; ')
        : !add.length && !already.length ? '' : `${plural(add.length, 'new number')}${add.length ? `: ${add[0]}${add.length > 1 ? ` to ${add[add.length - 1]}` : ''}` : ''}` +
          (already.length ? `. ${plural(already.length, 'number')} ${already.length === 1 ? 'is' : 'are'} already on this trunk.` : '.');
      P('info').className = errors.length ? 'tx-no' : 'tx-muted';
      P('go').disabled = !!errors.length || !add.length;
      P('go').textContent = add.length ? `Add ${plural(add.length, 'number')}` : 'Add';
    };
    P('text').oninput = info;
    P('trunk').onchange = info;
    P('cancel').onclick = kit.hidePanel;
    P('go').onclick = async () => {
      const { tr, add, errors } = parsed();
      if (errors.length || !add.length || kit.busy) return;
      if (!(await preview({ title: `Add ${plural(add.length, 'number')} to trunk ${tr.name}`, head: ['Number', 'Trunk'], rows: add.map((n) => [n, tr.name]), action: 'Add', file: 'new-dids' }))) return;
      await kit.batch({
        title: `Add numbers to ${tr.name}`, items: [tr], noun: 'trunk', verb: 'Adding to', done: 'updated', label: () => `${tr.name}: ${plural(add.length, 'number')}`,
        fn: async (_, undo) => {
          // The trunk's list as 3CX has it now, so numbers added elsewhere in the meantime are kept
          await setTrunkDids(tr.id, [...new Set([...(await trunkDids(tr.id)), ...add])]);
          undo.add({ label: tr.name, rows: add.map((n) => [n, 'on the trunk', 'removed']), fn: async () => {
            // A number that has a route by now stays
            const routed = new Set();
            for (const n of add) if ((await rulesFor(n)).length) routed.add(n);
            await setTrunkDids(tr.id, (await trunkDids(tr.id)).filter((n) => !add.includes(n) || routed.has(n)));
            return routed.size ? `${plural(routed.size, 'number')} with a route now stayed: ${[...routed].slice(0, 10).join(', ')}` : '';
          } });
          const after = new Set(await trunkDids(tr.id)), lost = add.filter((n) => !after.has(n));
          return lost.length ? { state: 'warn', text: `3CX did not keep ${plural(lost.length, 'number')}: ${lost.slice(0, 10).join(', ')}` } : { text: 'Tick them and use Route to send them to a user, queue or other destination.' };
        },
        after: ([r]) => { if (r.state !== 'fail') kit.setFilters({ trunk: String(tr.id), filter: 'free' }); },
      });
    };
    info();
  };

  // --- Route numbers ---
  $('assign').onclick = () => {
    const sel = rows.filter((x) => selected.has(x.key));
    if (!sel.length || kit.busy) return;
    // Default: the most common length of user extension numbers
    const lens = new Map();
    for (const p of peers.values()) if (p.type === 'Extension') lens.set(p.number.length, (lens.get(p.number.length) || 0) + 1);
    const common = [...lens].sort((a, b) => b[1] - a[1])[0]?.[0] || 3;
    const P = kit.panel(`
      <div class="tx-panel-h">Route ${plural(sel.length, 'number')}</div>
      <div class="tx-prow">
        <label>How<select data-p="mode"><option value="one">All to one destination</option><option value="tail">Each to the extension in its last digits</option></select></label>
        <label data-p="one-w">Destination${destField('dest', peers, { none: false })}</label>
        <label data-p="tail-w" style="display:none">Last digits<input data-p="digits" type="number" min="1" max="8" value="${common}" style="width:80px"></label>
      </div>
      <label class="tx-inline"><input type="checkbox" data-p="all" checked> Also out of office hours and on holidays (the destination's own office hours then apply)</label>
      <label class="tx-inline"><input type="checkbox" data-p="cid"> Make the number the outbound caller ID of the user it goes to</label>
      <div class="tx-muted" data-p="info" style="margin-top:10px"></div>
      <div class="tx-prow" style="margin:10px 0 0"><button data-p="go" class="tx-primary">Route</button><button data-p="cancel">Cancel</button></div>`);
    const D = wireDest(P, 'dest');
    // The destination for each number, or why it has none
    const plan = () => sel.map((x) => {
      if (P('mode').value === 'one') return { x, d: D.valid() ? D.get(peers) : null, why: 'enter the external number' };
      const n = Number(P('digits').value) || 0, tail = x.number.slice(-n), p = peers.get(tail);
      if (!n || !p || !DID_TARGET[p.type]) return { x, d: null, why: `no extension ${tail}` };
      return { x, d: { To: DID_TARGET[p.type], Number: p.number, Name: p.name, Type: p.type } };
    });
    const info = () => {
      P('one-w').style.display = P('mode').value === 'one' ? '' : 'none';
      P('tail-w').style.display = P('mode').value === 'tail' ? '' : 'none';
      const pl = plan(), ok = pl.filter((p) => p.d);
      P('info').textContent = ok.length < pl.length ? `${pl.length - ok.length} skipped: ${pl.filter((p) => !p.d).slice(0, 5).map((p) => `${p.x.number} (${p.why})`).join(', ')}${pl.length - ok.length > 5 ? ', …' : ''}` : '';
      P('go').disabled = !ok.length;
      P('go').textContent = ok.length ? `Route ${plural(ok.length, 'number')}` : 'Route';
    };
    for (const n of ['mode', 'dest', 'dest-ext', 'digits']) { P(n).addEventListener('input', info); P(n).addEventListener('change', info); }
    P('cancel').onclick = kit.hidePanel;
    P('go').onclick = () => route(plan().filter((p) => p.d), P('all').checked, P('cid').checked);
    info();
  };

  async function route(todo, all, cid) {
    if (!todo.length || kit.busy) return;
    const moving = todo.filter((p) => p.x.rule);
    // Outbound caller ID: per user the last number routed to that user
    const cids = cid ? [...new Map(todo.filter((p) => p.d.To === 'Extension').map((p) => [p.d.Number, p.x.number]))] : [];
    if (!(await preview({
      title: `Route ${plural(todo.length, 'number')}`, warn: [moving.length && `${plural(moving.length, 'number')} ${moving.length === 1 ? 'has' : 'have'} a route now, which changes.`],
      head: ['Number', 'What', 'Now', 'New'], action: 'Route', file: 'did-routes',
      rows: [...todo.map((p) => [p.x.number, 'Goes to', p.x.rule ? dest(p.x) : 'no route', destText(p.d, peers)]),
        ...cids.map(([ext, number]) => [ext, 'Outbound caller ID of the user', peers.get(ext)?.name || '', number])],
    }))) return;
    // A new rule looks like the PBX's other DID rules; without one, like the console's defaults
    const like = rules.find((r) => r.Condition === 'BasedOnDID') || {};
    const base = {
      Condition: 'BasedOnDID', CallType: like.CallType || 'AllCalls',
      AlterDestinationDuringOutOfOfficeHours: like.AlterDestinationDuringOutOfOfficeHours ?? false,
      AlterDestinationDuringHolidays: like.AlterDestinationDuringHolidays ?? false,
      ...(like.Hours ? { Hours: clone(like.Hours) } : {}),
    };
    const items = [...todo.map((p) => ({ p })), ...cids.map(([ext, number]) => ({ ext, number }))];
    await kit.batch({
      title: 'Route numbers', items, noun: 'change', verb: 'Routing', done: 'done', rest: 'The others stay selected.',
      label: (it) => (it.p ? `${it.p.x.number} → ${destText(it.p.d, peers)}` : `Caller ID of ${it.ext}: ${it.number}`), key: (it) => (it.p ? it.p.x.key : null),
      fn: async (it, undo) => {
        if (it.ext) {
          const u = peers.get(it.ext), target = entityFields(`/Users(${u.id})`, u.id, '?$select=Id,OutboundCallerID'), was = await target.read();
          return writeFields({ undo, label: `Caller ID of ${it.ext}`, rows: [['Outbound caller ID', it.number, was.OutboundCallerID || 'empty']], target, was,
            sent: { OutboundCallerID: it.number }, name: () => 'the caller ID' });
        }
        const { x, d } = it.p, dests = { OfficeHoursDestination: d, ...(all || !x.rule ? { OutOfOfficeHoursDestination: d, HolidaysDestination: d } : {}) };
        if (x.rule?.Id != null) {
          return writeFields({ undo, key: x.key, label: x.number, rows: [['Goes to', destText(d, peers), dest(x)]], target: inboundDests(x.rule.Id), sent: dests, name: (k) => ROUTE_LABEL[k] || k });
        }
        const made = await api('/InboundRules', { method: 'POST', body: JSON.stringify({ ...base, RuleName: x.number, Data: x.number, TrunkDN: { Id: x.trunk.id, Number: x.trunk.number }, ...dests }) });
        const id = made?.Id ?? (await rulesFor(x.number)).pop()?.Id;
        if (id == null) return { state: 'warn', text: '3CX accepted the rule, but it was not found afterwards: Reload to check' };
        undo.add({ key: x.key, label: x.number, rows: [['Goes to', destText(d, peers), 'no route']], fn: async () => {
          if (!covers(dests, await inboundDests(id).read())) throw new Error('the route was changed after this run, so it is left as it is');
          await api(`/InboundRules(${id})`, { method: 'DELETE' });
        } });
        return covers(dests, await inboundDests(id).read()) ? {} : { state: 'warn', text: '3CX shows another destination' };
      },
      after: (results) => results.forEach((r) => { if (r.state === 'ok' && r.key) selected.delete(r.key); }),
    });
  }

  $('unroute').onclick = async () => {
    const sel = rows.filter((x) => selected.has(x.key) && x.rule?.Id != null);
    if (!sel.length || kit.busy) return;
    if (!(await preview({
      title: `Remove the route of ${plural(sel.length, 'number')}`, note: 'Calls to them then have no destination. The numbers stay on their trunk.',
      head: ['Number', 'Now', 'New'], rows: sel.map((x) => [x.number, dest(x), 'no route']), action: 'Remove route', danger: true, file: 'did-routes',
    }))) return;
    await kit.batch({
      title: 'Remove routes', items: sel, noun: 'number', verb: 'Removing the route of', done: 'have no route now', label: (x) => x.number, key: (x) => x.key,
      fn: async (x, undo) => {
        const { Id, ...rule } = x.rule;
        await api(`/InboundRules(${Id})`, { method: 'DELETE' });
        undo.add({ key: x.key, label: x.number, rows: [['Goes to', 'no route', dest(x)]], fn: async () => {
          if ((await rulesFor(x.number)).length) throw new Error('has a route again, so it is left as it is');
          await api('/InboundRules', { method: 'POST', body: JSON.stringify({ ...rule, TrunkDN: rule.TrunkDN ? { Id: rule.TrunkDN.Id, Number: rule.TrunkDN.Number } : undefined }) });
        } });
        return (await rulesFor(x.number)).some((r) => r.Id === Id) ? { state: 'warn', text: '3CX still has the rule' } : {};
      },
    });
  };

  load();
  return kit.handle();
}
