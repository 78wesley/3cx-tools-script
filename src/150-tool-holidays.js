// =====================================================================
// Tool: Department holidays (matrix editor + copier)
// =====================================================================
function holidayDate(h) {
  if (h.Day != null && h.Month != null) {
    let s = `${pad(h.Day)}-${pad(h.Month)}${h.Year ? '-' + h.Year : ''}`;
    const multi = h.DayEnd != null && h.MonthEnd != null &&
      (h.DayEnd !== h.Day || h.MonthEnd !== h.Month || (h.YearEnd || 0) !== (h.Year || 0));
    if (multi) s += ` → ${pad(h.DayEnd)}-${pad(h.MonthEnd)}${h.YearEnd ? '-' + h.YearEnd : ''}`;
    return s;
  }
  const k = Object.keys(h).find((x) => /date/i.test(x) && h[x]);
  return k ? String(h[k]).slice(0, 10) : '';
}
const holidaySort = (h) => (h.Month != null ? `${h.Year || 0}`.padStart(4, '0') + pad(h.Month) + pad(h.Day || 0) : holidayDate(h));
// Identity of a holiday across departments: name + dates (department copies may have their own Id)
const holidayKey = (h) => `${String(h.Name || '').trim().toLowerCase()}|${holidayDate(h)}`;

// Change the holidays of one department. add: holidays to have, del: keys of those to remove; the others stay as they are.
// Resolves { added, removed, wrong }: what was really changed, and what 3CX did not take over.
async function changeHolidays(id, add, del) {
  const read = async () => stripOdata(await api(`/Groups(${id})?$select=Id&$expand=OfficeHolidays`)).OfficeHolidays || [];
  const cur = await read(), have = new Set(cur.map(holidayKey)), out = new Set(del);
  const added = add.filter((h) => !have.has(holidayKey(h))), removed = cur.filter((h) => out.has(holidayKey(h)));
  const fresh = (h) => { const { Id, Group, ...rest } = h; return rest; }; // a new entry for this department
  if (added.length || removed.length) await api(`/Groups(${id})`, patchOf(id, { OfficeHolidays: [...cur.filter((h) => !out.has(holidayKey(h))), ...added.map(fresh)] }));
  const now = new Set((await read()).map(holidayKey));
  return { added, removed, wrong: [...added.filter((h) => !now.has(holidayKey(h))), ...removed.filter((h) => now.has(holidayKey(h)))].map((h) => h.Name || holidayDate(h)) };
}

function mountHolidays(root, ctx) {
  const kit = toolKit(root, ctx, {
    filters: ['hsearch', 'dsearch', 'filter'],
    top: `<label>Search holidays<input data-r="hsearch" placeholder="name or date" style="min-width:200px"></label>
      <label>Search departments<input data-r="dsearch" placeholder="department name" style="min-width:200px"></label>
      <label>Departments<select data-r="filter"><option value="all">All</option><option value="changed">Changes only</option><option value="sel">Ticked only</option></select></label>`,
    tools: `<span class="tx-muted">Copy holidays from</span><select data-r="src" style="min-width:180px"></select>
      <span class="tx-muted">to ticked departments:</span>
      <select data-r="mode"><option value="merge">Merge (add missing)</option><option value="replace">Replace</option></select>
      <button data-r="copy">Apply</button><span class="tx-sep"></span>
      <button data-r="tickall">Tick visible departments</button><button data-r="ticknone">Untick all</button><button data-r="revert">Discard changes</button>`,
    foot: '<button data-r="save" class="tx-primary">Save</button>',
    render: () => render(), load, dirty: () => changes().length > 0,
    buttons: () => {
      const ch = changes();
      $('counts').textContent = `${vRows.length} holidays · ${vDepts.length} departments · ${targets.size} ticked · ${plural(ch.length, 'department')} changed`;
      $('copy').disabled = !targets.size;
      $('copy').title = targets.size ? '' : 'Tick the target departments in the header first';
      $('revert').disabled = $('save').disabled = !ch.length;
    },
  });
  const { $, status } = kit;
  let depts = []; // { id, name, items: [], byKey: Map }
  let rowsMap = new Map(); // key -> { key, item, global }
  let rows = [];
  let orig = {}, sel = {}; // department id -> Set of holiday keys: what 3CX has, and what it should be
  let targets = new Set();
  let vDepts = [], vRows = [];

  const changes = () => depts
    .map((d) => ({ d, add: [...sel[d.id]].filter((k) => !orig[d.id].has(k)), del: [...orig[d.id]].filter((k) => !sel[d.id].has(k)) }))
    .filter((c) => c.add.length || c.del.length);

  // The changes that are not saved stay; fresh: drop them
  async function load(fresh = false) {
    try {
      status('Loading departments and holidays...');
      const keep = fresh ? [] : changes();
      // All holiday fields are needed: saving replaces a department's complete list
      const data = await getAll(`/Groups?$select=Id,Name&$expand=OfficeHolidays&$filter=${NO_FAVORITES}&$orderby=Name`);
      let globals = [];
      try {
        globals = await getAll('/Holidays?$select=Name,IsRecurrent,HolidayPrompt,Day,Month,Year,DayEnd,MonthEnd,YearEnd,TimeOfStartDate,TimeOfEndDate');
      } catch { /* global list optional */ }
      depts = data.map((g) => {
        const items = stripOdata(g.OfficeHolidays || []);
        return { id: g.Id, name: g.Name || '#' + g.Id, items, byKey: new Map(items.map((h) => [holidayKey(h), h])) };
      }).sort((a, b) => cmp(a.name, b.name));
      const before = rowsMap;
      rowsMap = new Map();
      stripOdata(globals).forEach((h) => { const k = holidayKey(h); if (!rowsMap.has(k)) rowsMap.set(k, { key: k, item: h, global: true }); });
      depts.forEach((d) => d.items.forEach((h) => { const k = holidayKey(h); if (!rowsMap.has(k)) rowsMap.set(k, { key: k, item: h, global: false }); }));
      orig = {}; sel = {};
      depts.forEach((d) => { orig[d.id] = new Set(d.byKey.keys()); sel[d.id] = new Set(orig[d.id]); });
      for (const c of keep) {
        if (!sel[c.d.id]) continue;
        c.add.forEach((k) => { if (!rowsMap.has(k)) rowsMap.set(k, before.get(k)); sel[c.d.id].add(k); });
        c.del.forEach((k) => sel[c.d.id].delete(k));
      }
      rows = [...rowsMap.values()].sort((a, b) => cmp(holidaySort(a.item), holidaySort(b.item)) || cmp(a.item.Name, b.item.Name));
      targets = new Set([...targets].filter((id) => depts.some((d) => String(d.id) === id)));
      kit.fill('src', options(depts.map((d) => [d.id, `${d.name} (${d.items.length})`])));
      kit.note(globals.length ? '' : 'No global holiday list could be read; only holidays already used by a department are shown.');
      render();
      status(`${plural(depts.length, 'department')}, ${plural(rows.length, 'holiday')}. Click a cell to add or remove a holiday; + and − on a row do that for the ticked departments.`);
      return '';
    } catch (e) {
      status('Error: ' + errorText(e));
      return errorText(e);
    }
  }

  function render() {
    const hq = $('hsearch').value.trim().toLowerCase(), dq = $('dsearch').value.trim().toLowerCase(), f = $('filter').value;
    const changed = new Set(changes().map((c) => c.d));
    vRows = rows.filter((r) => !hq || `${r.item.Name} ${holidayDate(r.item)}`.toLowerCase().includes(hq));
    vDepts = depts.filter((d) => (!dq || d.name.toLowerCase().includes(dq)) && (f === 'sel' ? targets.has(String(d.id)) : f === 'changed' ? changed.has(d) : true));
    const html = ['<div class="mh corner">Holiday \\ Department</div>'];
    for (const d of vDepts) {
      const id = String(d.id), n = sel[d.id].size;
      const a = [...sel[d.id]].filter((k) => !orig[d.id].has(k)).length, r = [...orig[d.id]].filter((k) => !sel[d.id].has(k)).length;
      html.push(`<div class="mh ${targets.has(id) ? 'tgt' : ''}" title="${esc(d.name)}">
        <label><input type="checkbox" data-tgt="${esc(id)}" ${targets.has(id) ? 'checked' : ''}><span class="n">${esc(d.name)}</span></label>
        <small>${plural(n, 'holiday')}${a || r ? ` · +${a}/−${r}` : ''}</small></div>`);
    }
    for (const row of vRows) {
      const h = row.item;
      html.push(`<div class="ml" title="${esc(h.Name)}">
        <div class="t"><div class="nm">${esc(h.Name || '(no name)')}${h.IsRecurrent ? ' <span title="Recurring every year">↻</span>' : ''}</div>
        <div class="dt">${esc(holidayDate(h))}${row.global ? '' : ' · department only'}</div></div>
        <button class="tx-b" data-radd="${esc(row.key)}" title="Add to ticked departments">+</button>
        <button class="tx-b" data-rdel="${esc(row.key)}" title="Remove from ticked departments">−</button></div>`);
      for (const d of vDepts) {
        const s = sel[d.id].has(row.key), o = orig[d.id].has(row.key);
        const cls = s && !o ? 'add' : !s && o ? 'del' : s ? 'on' : '';
        html.push(`<div class="mc ${cls} ${targets.has(String(d.id)) ? 'tgtcol' : ''}" data-d="${esc(d.id)}" data-k="${esc(row.key)}">${s ? '✓' : o ? '✕' : ''}</div>`);
      }
    }
    if (!vRows.length) html.push('<div class="tx-empty" style="grid-column:1/-1">No holidays found.</div>');
    $('list').innerHTML = `<div class="tx-matrix">${html.join('')}</div>`;
    $('list').firstChild.style.setProperty('--cols', `minmax(240px,300px) repeat(${vDepts.length}, minmax(110px,140px))`);
    kit.sync();
  }

  const findDept = (id) => depts.find((d) => String(d.id) === String(id));
  const targetDepts = () => depts.filter((d) => targets.has(String(d.id)));

  $('list').addEventListener('click', (e) => {
    if (kit.busy) return;
    const tgt = e.target.closest('[data-tgt]');
    if (tgt) { const id = tgt.dataset.tgt; tgt.checked ? targets.add(id) : targets.delete(id); return render(); }
    const add = e.target.closest('[data-radd]'), del = e.target.closest('[data-rdel]');
    if (add || del) {
      const list = targetDepts();
      if (!list.length) return tell('No departments ticked', 'Tick one or more departments in the header first.');
      const k = (add || del).dataset[add ? 'radd' : 'rdel'];
      list.forEach((d) => (add ? sel[d.id].add(k) : sel[d.id].delete(k)));
      return render();
    }
    const cell = e.target.closest('.mc');
    if (cell) {
      const set = sel[cell.dataset.d], k = cell.dataset.k;
      if (!set.delete(k)) set.add(k);
      render();
    }
  });

  $('copy').onclick = () => {
    const src = findDept($('src').value), list = targetDepts().filter((d) => d !== src);
    if (!src || !list.length) return tell('No departments ticked', 'Tick the target departments in the header first.');
    const replace = $('mode').value === 'replace';
    list.forEach((d) => {
      if (replace) sel[d.id] = new Set(sel[src.id]);
      else sel[src.id].forEach((k) => sel[d.id].add(k));
    });
    render();
    status(`${replace ? 'Replaced' : 'Merged'} holidays of ${src.name} into ${plural(list.length, 'department')}. Check them and click Save.`);
  };
  $('tickall').onclick = () => { vDepts.forEach((d) => targets.add(String(d.id))); render(); };
  $('ticknone').onclick = () => { targets.clear(); render(); };
  $('revert').onclick = () => { depts.forEach((d) => { sel[d.id] = new Set(orig[d.id]); }); render(); };
  $('csv').onclick = () => downloadCsv(`3cx-holidays-${today()}.csv`, [['Holiday', 'Date', ...vDepts.map((d) => d.name)],
    ...vRows.map((r) => [r.item.Name, holidayDate(r.item), ...vDepts.map((d) => (sel[d.id].has(r.key) ? 'yes' : ''))])]);

  $('save').onclick = async () => {
    const todo = changes();
    if (!todo.length || kit.busy) return;
    const line = (h) => `${h.Name || '(no name)'} (${holidayDate(h)})`, of = (k) => rowsMap.get(k).item;
    if (!(await preview({
      title: `Change the holidays of ${plural(todo.length, 'department')}`, head: ['Department', 'Holiday', 'Date', 'Now', 'New'], action: 'Save', file: 'holidays',
      rows: todo.flatMap((c) => [...c.add.map((k) => [c.d.name, of(k).Name, holidayDate(of(k)), '', 'added']), ...c.del.map((k) => [c.d.name, of(k).Name, holidayDate(of(k)), 'has it', 'removed'])]),
    }))) return;
    await kit.batch({
      title: 'Department holidays', items: todo, noun: 'department', done: 'saved', rest: 'What was not saved is still marked.', label: (c) => c.d.name,
      fn: async (c, undo) => {
        const r = await changeHolidays(c.d.id, c.add.map(of), c.del);
        undo.add({
          label: c.d.name, rows: [...r.added.map((h) => [line(h), 'added', 'removed']), ...r.removed.map((h) => [line(h), 'removed', 'added'])],
          fn: async () => { const b = await changeHolidays(c.d.id, r.removed, r.added.map(holidayKey)); if (b.wrong.length) throw new Error(`3CX did not put back: ${b.wrong.join(', ')}`); },
        });
        return r.wrong.length ? { state: 'warn', text: `3CX did not take over: ${r.wrong.join(', ')}` } : { text: [r.added.length && `+${r.added.length}`, r.removed.length && `−${r.removed.length}`].filter(Boolean).join(' / ') };
      },
    });
  };

  load();
  return kit.handle();
}
