// =====================================================================
// What every tool has: layout, status bar, panel, filters, list, runs, results
// =====================================================================
// toolKit(root, ctx, options) draws the frame of a tool in root:
//   top, tools, foot  HTML of the filters, of the buttons above the list and of those at the bottom
//   ticks     the rows can be ticked: adds Check visible and Uncheck all
//   filters   names (data-r) of the search box and the selects in top that filter the list. The kit remembers them while the
//             browser tab is open, sets them for a link from another tool, and shows Clear filters
//   render    draws the list, called when a filter changes
//   buttons   sets the text of the tool's buttons, and disables those that can't be used now. The kit calls it after every
//             change; during a run it disables them all but Stop
//   load      reads the tool's data and draws it; resolves '' or what went wrong
//   dirty     true when there are changes that are not saved
const RESULT_MARK = { ok: ['✓', 'tx-ok', 'done'], fail: ['✕', 'tx-no', 'failed'], warn: ['⚠', 'tx-warn', 'to check'], skip: ['–', 'tx-muted', 'not done'] };
const RESULT_ORDER = ['fail', 'warn', 'skip', 'ok'];
const SHOW_FILTER = (...more) => `<label>Show<select data-r="filter"><option value="all">All</option>${options([...more, ['sel', 'Selected only']])}</select></label>`;
const DEPT_FILTER = '<label>Department<select data-r="dept"><option value="">All departments</option></select></label>';
const SEARCH_FILTER = (hint) => `<label>Search<input data-r="search" placeholder="${esc(hint)}" style="width:230px"></label>`;

function toolKit(root, ctx, { top = '', tools = '', foot = '', ticks = false, filters = [], render = () => {}, buttons = () => {}, load = async () => '', dirty = () => false }) {
  root.innerHTML = `
    <div class="tx-top">${top}</div>
    <div class="tx-tools">
      ${ticks ? '<button data-r="selall">Check visible</button><button data-r="selnone">Uncheck all</button>' : ''}${ticks && tools ? '<span class="tx-sep"></span>' : ''}${tools}
      <span class="sp"></span>${ticks ? '<span class="tx-muted">Shift-click selects a range</span>' : ''}
      <button data-r="clear">Clear filters</button><span data-r="counts" class="tx-muted"></span>
    </div>
    <div class="tx-note" data-r="note" style="display:none"></div>
    <div class="tx-panel" data-r="panel" style="display:none"></div>
    <div class="tx-scroll tx-list" data-r="list"></div>
    <div class="tx-results" data-r="results" role="region" aria-label="Results" style="display:none"></div>
    <div class="tx-foot">
      <span data-r="status" class="tx-status" role="status"></span><span class="sp"></span>
      <button data-r="stop" style="display:none">Stop</button>
      <button data-r="undo" style="display:none">Undo last change</button>
      <button data-r="csv">Export CSV</button>
      <button data-r="reload">Reload</button>
      ${foot}
    </div>`;
  const $ = refs(root);
  const storeKey = 'tx-f-' + ctx.id;
  const kit = { $, busy: false, stopping: false, closed: false, L: null, dirty };
  const status = kit.status = (m) => { $('status').textContent = m; };

  const allButtons = () => [...root.querySelectorAll('.tx-top button, .tx-tools button, .tx-foot button')];
  const syncRun = () => {
    const run = lastRuns.get(ctx.id);
    $('undo').style.display = run && !kit.busy ? '' : 'none';
    if (run) $('undo').title = `${run.title}, ${clock(run.at)}`;
    $('stop').style.display = kit.busy ? '' : 'none';
  };
  const off = new Set(); // filters this 3CX version has no data for
  kit.sync = () => {
    const all = allButtons();
    all.forEach((b) => { b.disabled = false; });
    // During a run the choices above the list can't change what it works on
    root.querySelectorAll('.tx-top select, .tx-top input').forEach((el) => { el.disabled = kit.busy || off.has(el.dataset.r); });
    syncRun();
    if (kit.L) $('counts').textContent = kit.L.counts();
    buttons();
    if (kit.busy) all.forEach((b) => { b.disabled = b !== $('stop') || kit.stopping; });
  };
  // Unsaved changes: true when there are none, or when they may go
  kit.discardOk = async () => !kit.dirty() || ask('Discard the changes?', 'The changes you have not saved yet are lost.', 'Discard');

  // --- Panel: a form above the list ---
  kit.panel = (html) => {
    const p = $('panel');
    p.innerHTML = html;
    p.style.display = 'block';
    p.scrollTop = 0;
    return (name) => p.querySelector(`[data-p="${name}"]`);
  };
  kit.hidePanel = () => { $('panel').style.display = 'none'; $('panel').innerHTML = ''; };
  kit.note = (text) => { $('note').textContent = text; $('note').style.display = text ? 'block' : 'none'; };

  // --- Filters ---
  const def = Object.fromEntries(filters.map((n) => [n, $(n).value]));
  const value = (n) => $(n).dataset.want ?? $(n).value;
  const put = (n, v) => {
    const el = $(n);
    delete el.dataset.want;
    el.value = v;
    // An option that is not there yet (departments and models come with the data): fill() picks it later
    if (el.tagName === 'SELECT' && el.value !== v) { el.value = def[n]; if (el.selectedIndex < 0) el.selectedIndex = 0; el.dataset.want = v; }
  };
  const store = kit.store = (o) => ssSet(storeKey, { ...ssGet(storeKey), ...o });
  kit.stored = (k) => ssGet(storeKey)[k];
  // "Selected only" and "Changes only" are not remembered: nothing is selected or changed when the tool opens
  const saveFilters = () => store({ filters: Object.fromEntries(filters.filter((n) => value(n) !== def[n] && !['sel', 'changed'].includes(value(n))).map((n) => [n, value(n)])) });
  const syncClear = () => { $('clear').style.display = filters.some((n) => value(n) !== def[n]) ? '' : 'none'; };
  kit.fill = (n, html) => {
    const el = $(n), v = value(n);
    el.innerHTML = html;
    el.value = v;
    if (el.selectedIndex < 0) el.selectedIndex = 0;
    delete el.dataset.want;
    syncClear();
  };
  // A filter this 3CX version has no data for
  kit.able = (n, ok) => { if (ok) off.delete(n); else off.add(n); $(n).disabled = !ok || kit.busy; $(n).title = ok ? '' : 'Not available on this 3CX version'; };
  // Show exactly these filters, the others at their default
  kit.setFilters = (values, keep = true) => {
    for (const n of filters) put(n, values?.[n] ?? def[n]);
    if (keep) saveFilters();
    syncClear();
  };
  kit.clearFilters = () => { kit.setFilters({}); render(); };
  for (const n of filters) {
    $(n).addEventListener($(n).tagName === 'SELECT' ? 'change' : 'input', () => { delete $(n).dataset.want; saveFilters(); syncClear(); render(); });
  }
  // Opened by a link: its filters, without forgetting the user's own
  kit.setFilters(ctx.params?.filters || kit.stored('filters'), false);

  // The search box: every word must be in the text; "1xx" is a number that starts with 1
  kit.matcher = (q) => {
    const text = String(q).trim().toLowerCase(), prefix = /^\d+x+$/.test(text) ? text.replace(/x/g, '') : null, words = text.split(/\s+/).filter(Boolean);
    return (number, hay) => (prefix !== null ? String(number).startsWith(prefix) : !words.length || words.every((w) => hay().toLowerCase().includes(w)));
  };

  // --- List: columns to sort by, rows to tick (shift-click for a range), CSV of what is shown ---
  // cols: [{ id, label, long, w, val, text, html, title, cls, wrap, sort, csv }]. val(row) is what the column sorts by,
  // text(row) what it says (default: val), html(row) the cell when it is more than that text; sort and csv: false to leave
  // it out of those. selected() returns the Set of ticked keys (strings); without it the rows can't be ticked. can(row):
  // may be ticked; why(row): the title when it may not.
  // onTick(keys) runs after ticking; onClick(event, row) may handle a click itself (return true); extra() adds to the
  // counts, or counts() makes them; csvCols: columns that only the CSV has; rowAttr(row): more HTML attributes.
  kit.list = ({ cols, key, selected, can = () => true, why = () => '', rowClass = () => '', rowAttr = () => '', onTick = () => {}, onClick = () => false,
    empty = 'Nothing matches the filters.', extra = () => '', counts, minWidth = 0, csv = ctx.id, csvCols = [] }) => {
    const el = $('list');
    let [, by, dir] = /^(.+):(-?1)$/.exec(kit.stored('sort') || '') || [null, null, 1];
    dir = Number(dir);
    let anchor = null, byKey = null; // the key of the last clicked row; row elements by key
    let total = 0, groups = null, all = []; // rows without filters; the groups, when there are any; all rows the filters leave
    const folded = new Set(); // keys of the groups that are closed
    const text = (c, r) => { const v = c.text ? c.text(r) : c.val(r); return v == null || v === Infinity || v === -Infinity ? '' : String(v); };
    const order = (d, x, y) => {
      const e = (x == null || x === '') - (y == null || y === ''); // empty values last, whichever way it is sorted
      return e || (x === y ? 0 : d * (typeof x === 'number' && typeof y === 'number' ? x - y : cmp(x ?? '', y ?? '')));
    };
    const rowHtml = (r) => {
      const k = String(key(r)), ok = !!selected && can(r), on = ok && selected().has(k), off = selected && !ok ? why(r) : '';
      const tick = selected ? `<div>${ok ? `<input type="checkbox" tabindex="-1" ${on ? 'checked' : ''}>` : ''}</div>` : '';
      return `<div class="tx-r ${!selected ? '' : ok ? 'tx-row' : 'tx-off'} ${on ? 'sel' : ''} ${rowClass(r)}" data-k="${esc(k)}"${off ? ` title="${esc(off)}"` : ''} ${rowAttr(r)}>${tick}` +
        L.cols.map((c) => {
          const t = text(c, r);
          return `<div class="${c.wrap ? 'tx-wrap ' : ''}${c.cls ? c.cls(r) : ''}"${off ? '' : ` title="${esc(c.title ? c.title(r) : t)}"`}>${c.html ? c.html(r) : esc(t)}</div>`;
        }).join('') + '</div>';
    };
    const rowEl = (k) => {
      if (!byKey) byKey = new Map([...el.children].filter((x) => x.dataset.k != null).map((x) => [x.dataset.k, x]));
      return byKey.get(k);
    };
    const groupHtml = (g) => {
      const open = !folded.has(g.key), ticks = selected ? g.rows.filter(can) : [], on = ticks.filter((r) => selected().has(String(key(r)))).length;
      const box = ticks.length ? `<input type="checkbox" data-gsel title="Tick all shown rows below" ${on === ticks.length ? 'checked' : ''}${on && on < ticks.length ? ' data-some' : ''}>` : '';
      // The grid line where the column of g.cell starts: the header text ends there, and the cell runs to the end of the row
      const line = g.cell ? L.cols.findIndex((c) => c.id === g.cell.id) + (selected ? 2 : 1) : 0;
      return `<div class="tx-r tx-grp" data-g="${esc(g.key)}"><div${line ? ` style="grid-column:1/${line}"` : ''}><span class="tx-tw">${open ? '▾' : '▸'}</span>${box}${g.html}</div>` +
        `${line ? `<div style="grid-column:${line}/-1" title="${esc(g.cell.title || '')}">${g.cell.html}</div>` : ''}</div>` +
        (open ? g.rows.map(rowHtml).join('') || `<div class="tx-empty tx-in">${esc(g.empty || 'Nothing here.')}</div>` : '');
    };
    const L = kit.L = {
      cols, minWidth, shown: [], // shown: the rows on screen, in order
      // rows: those the filters leave; count: how many there are without filters. inGroups: [{ key, html, rows, empty, cell }],
      // to show the rows under a header that folds; cell: { id, html, title } is what the header has in the column with that id
      draw(rows, count = rows.length, inGroups = null) {
        const first = L.cols[0], col = L.cols.find((c) => c.id === by && c.sort !== false) || first, d = col.id === by ? dir : 1;
        const at = new Map(rows.map((r) => [r, [col.val(r), first.val(r)]]));
        const sorted = (list) => [...list].sort((a, b) => { const x = at.get(a), y = at.get(b); return order(d, x[0], y[0]) || order(1, x[1], y[1]); });
        groups = inGroups?.map((g) => ({ ...g, rows: sorted(g.rows) })) || null;
        all = groups ? groups.flatMap((g) => g.rows) : sorted(rows);
        L.shown = groups ? groups.filter((g) => !folded.has(g.key)).flatMap((g) => g.rows) : all;
        total = count;
        byKey = null;
        el.classList.toggle('tx-mw', !!L.minWidth);
        el.style.setProperty('--minw', `${L.minWidth}px`);
        el.style.setProperty('--cols', (selected ? '38px ' : '') + L.cols.map((c) => c.w).join(' '));
        el.innerHTML = `<div class="tx-r tx-h">${selected ? '<div></div>' : ''}${L.cols.map((c) => (c.sort === false ? `<div title="${esc(c.long || '')}">${esc(c.label)}</div>`
          : `<div data-sort="${esc(c.id)}" title="${esc(`${c.long ? c.long + '. ' : ''}Click to sort`)}">${esc(c.label)}${c === col ? (d > 0 ? ' ▲' : ' ▼') : ''}</div>`)).join('')}</div>` +
          ((groups ? groups.map(groupHtml) : all.map(rowHtml)).join('') || `<div class="tx-empty">${esc(typeof empty === 'function' ? empty() : empty)}</div>`);
        el.querySelectorAll('[data-some]').forEach((x) => { x.indeterminate = true; });
        kit.sync();
      },
      fold(on) { folded.clear(); if (on) groups?.forEach((g) => folded.add(g.key)); render(); },
      unfold(k) { if (folded.delete(k)) render(); },
      // Draw some rows again, without the whole list
      refresh(keys) {
        const rows = new Map(L.shown.map((r) => [String(key(r)), r]));
        for (const k of keys) {
          const old = rowEl(k);
          if (!old || !rows.has(k)) continue;
          old.insertAdjacentHTML('afterend', rowHtml(rows.get(k)));
          byKey.set(k, old.nextElementSibling);
          old.remove();
        }
      },
      counts: counts || (() => `${L.shown.length}${total !== L.shown.length ? ` of ${total}` : ''} visible${selected ? ` · ${selected().size} selected` : ''}${extra()}`),
      csv: () => {
        const out = [...csvCols, ...L.cols.filter((c) => c.csv !== false)];
        downloadCsv(`3cx-${csv}-${today()}.csv`, [out.map((c) => c.long || c.label), ...all.map((r) => out.map((c) => text(c, r)))]);
      },
      // Show the row with this key; false when it is not in the list now
      go(k) {
        const g = groups?.find((x) => folded.has(x.key) && x.rows.some((r) => String(key(r)) === String(k)));
        if (g) { folded.delete(g.key); render(); }
        const row = rowEl(String(k));
        if (!row) return false;
        row.scrollIntoView?.({ block: 'center' });
        row.classList.add('tx-flash');
        setTimeout(() => row.classList.remove('tx-flash'), 2500);
        return true;
      },
    };
    const tick = (rows, on) => {
      const keys = rows.filter(can).map((r) => String(key(r)));
      keys.forEach((k) => (on ? selected().add(k) : selected().delete(k)));
      onTick(keys);
      if (groups || (filters.includes('filter') && value('filter') !== def.filter)) return render(); // such as Selected only
      L.refresh(keys);
      kit.sync();
    };
    el.addEventListener('click', (e) => {
      const th = e.target.closest('[data-sort]');
      if (th) {
        const at = L.cols.some((c) => c.id === by) ? by : L.cols[0].id;
        dir = at === th.dataset.sort ? -dir : 1;
        by = th.dataset.sort;
        store({ sort: `${by}:${dir}` });
        return render();
      }
      const head = e.target.closest('.tx-grp');
      if (head) {
        const g = groups.find((x) => String(x.key) === head.dataset.g);
        if (e.target.closest('[data-gsel]')) { if (!kit.busy) tick(g.rows, !g.rows.filter(can).every((r) => selected().has(String(key(r))))); return; }
        if (e.target.closest('a, button')) return;
        if (!folded.delete(g.key)) folded.add(g.key);
        return render();
      }
      const at = e.target.closest('.tx-r[data-k]'), i = at ? L.shown.findIndex((r) => String(key(r)) === at.dataset.k) : -1;
      if (i < 0 || kit.busy || onClick(e, L.shown[i]) || !selected || !can(L.shown[i])) return;
      const k = at.dataset.k, from = e.shiftKey && anchor !== null ? L.shown.findIndex((r) => String(key(r)) === anchor) : -1;
      anchor = k;
      tick(from < 0 ? [L.shown[i]] : L.shown.slice(Math.min(i, from), Math.max(i, from) + 1), !selected().has(k));
    });
    if (ticks) {
      $('selall').onclick = () => tick(L.shown, true);
      $('selnone').onclick = () => { selected().clear(); onTick([]); render(); };
    }
    $('csv').onclick = L.csv;
    return L;
  };
  // Go to an item from a link or a result: without the filters if they hide it
  kit.go = (k) => { if (!kit.L?.go(k)) { kit.clearFilters(); kit.L?.go(k); } };

  // --- Runs: one write per item, with progress, a reason per item that fails, and Stop ---
  kit.begin = () => { kit.busy = true; kit.stopping = false; kit.hidePanel(); kit.hideResults(); kit.sync(); };
  kit.end = () => { kit.busy = false; kit.stopping = false; kit.sync(); };
  // fn(item, i) writes one item; it may return { state, text } for the results. Resolves [{ item, key, label, state, text }]
  kit.run = async (items, { verb, label, key, fn }) => {
    const out = [];
    for (let i = 0; i < items.length; i++) {
      const k = key?.(items[i]), r = { item: items[i], key: k == null ? null : String(k), label: label(items[i]), state: 'ok', text: '' };
      if (kit.stopping) Object.assign(r, { state: 'skip', text: 'stopped before this one' });
      else {
        status(`${verb} ${i + 1}/${items.length}: ${r.label}`);
        try { Object.assign(r, await fn(items[i], i)); } catch (e) { Object.assign(r, { state: 'fail', text: errorText(e) }); }
      }
      out.push(r);
    }
    return out;
  };
  // A whole run: write each item with fn(item, undo, i), read the tool's data again and show what happened. title: what
  // Undo calls it, undoNote: what to know before undoing; after(results) runs before the data is read again; rest: said
  // when not everything went through; more(results): said at the end.
  kit.record = (title, note = '') => ({ title, note, at: new Date(), items: [], add(x) { this.items.push(x); } });
  kit.keep = (record) => { if (record.items.length) lastRuns.set(ctx.id, record); };
  kit.batch = async ({ title, undoNote = '', items, noun = 'item', verb = 'Saving', done = 'saved', rest = '', label, key, fn, after = () => {}, more = () => '' }) => {
    const undo = kit.record(title, undoNote);
    kit.begin();
    const results = await kit.run(items, { verb, label, key, fn: (x, i) => fn(x, undo, i) });
    const stopped = kit.stopping;
    kit.keep(undo);
    if (kit.closed) return results;
    after(results);
    status('Checking...');
    const problem = await load();
    if (kit.closed) return results;
    kit.end();
    const ok = results.filter((r) => r.state === 'ok').length;
    status(`${stopped ? 'Stopped. ' : ''}${ok} of ${plural(items.length, noun)} ${done}.${ok < items.length && rest ? ' ' + rest : ''}${more(results) ? ' ' + more(results) : ''}` +
      (problem ? `\nThe list could not be read again (${problem}). Click Reload.` : ''));
    kit.showResults(results);
    return results;
  };

  // --- Results: what happened to each item, to copy or to click ---
  kit.hideResults = () => { $('results').style.display = 'none'; $('results').innerHTML = ''; };
  kit.showResults = (items, title = 'Results') => {
    const el = $('results'), count = (s) => items.filter((r) => r.state === s).length;
    const sorted = [...items].sort((a, b) => RESULT_ORDER.indexOf(a.state) - RESULT_ORDER.indexOf(b.state));
    const trouble = sorted.filter((r) => r.state !== 'ok');
    let all = false;
    const line = (r) => `<div class="tx-rl ${r.key != null ? 'go' : ''}"${r.key != null ? ` data-go="${esc(r.key)}" title="Show it in the list"` : ''}>` +
      `<span class="${RESULT_MARK[r.state][1]}">${RESULT_MARK[r.state][0]}</span><b>${esc(r.label)}</b><span>${esc(r.text)}</span></div>`;
    const draw = () => {
      const list = all ? sorted : trouble;
      el.innerHTML = `<div class="tx-rh"><b>${esc(title)}</b>` +
        RESULT_ORDER.filter(count).map((s) => `<span class="tx-badge ${{ ok: 'new', fail: 'rem' }[s] || 'off'}">${count(s)} ${RESULT_MARK[s][2]}</span>`).join('') +
        (trouble.length < items.length ? `<button data-x="all">${all ? (trouble.length ? 'Show less' : 'Hide the list') : (trouble.length ? 'Show all' : 'Show the list')}</button>` : '') +
        '<span class="sp"></span><button data-x="copy">Copy</button><button data-x="csv">Export CSV</button><button data-x="close" title="Close the results" aria-label="Close the results">×</button></div>' +
        (list.length ? `<div class="tx-rb">${list.map(line).join('')}</div>` : '');
    };
    el.onclick = async (e) => {
      const x = e.target.closest('[data-x]')?.dataset.x, go = e.target.closest('[data-go]');
      if (x === 'close') kit.hideResults();
      else if (x === 'all') { all = !all; draw(); }
      else if (x === 'csv') downloadCsv(`3cx-results-${today()}.csv`, [['Result', 'Item', 'Details'], ...sorted.map((r) => [RESULT_MARK[r.state][2], r.label, r.text])]);
      else if (x === 'copy') {
        const ok = await copyText([`${title} (${location.host}, ${today()} ${clock(new Date())})`, $('status').textContent,
          ...sorted.map((r) => `${RESULT_MARK[r.state][0]} ${r.label}${r.text ? ': ' + r.text : ''}`)].join('\n'));
        const b = el.querySelector('[data-x="copy"]');
        if (b) b.textContent = ok ? 'Copied' : 'Copying failed';
      } else if (go) kit.go(go.dataset.go);
    };
    draw();
    el.style.display = '';
  };

  // --- The buttons every tool has ---
  $('clear').onclick = kit.clearFilters;
  $('stop').onclick = () => { kit.stopping = true; kit.sync(); status('Stopping after this one...'); };
  $('reload').onclick = async () => { if (await kit.discardOk()) { kit.hideResults(); kit.hidePanel(); load(true); } };
  $('undo').onclick = async () => {
    const run = lastRuns.get(ctx.id);
    if (!run || kit.busy || !(await kit.discardOk())) return;
    if (!(await preview({
      title: `Undo: ${run.title} (${clock(run.at)})`, note: `Puts back what 3CX had before. What was changed in 3CX after that run stays as it is.${run.note ? ' ' + run.note : ''}`,
      head: ['Item', 'What', 'Now', 'New'], rows: run.items.flatMap((x) => x.rows.map((r) => [x.label, ...r])), action: `Undo ${plural(run.items.length, 'change')}`, file: 'undo',
    }))) return;
    lastRuns.delete(ctx.id);
    kit.begin();
    const results = await kit.run([...run.items].reverse(), {
      verb: 'Undoing', label: (x) => x.label, key: (x) => x.key, fn: async (x) => { const text = await x.fn(); return text ? { state: 'warn', text } : {}; },
    });
    // What was not undone because of Stop can be undone later
    const left = results.filter((r) => r.state === 'skip').map((r) => r.item).reverse();
    if (left.length) lastRuns.set(ctx.id, { ...run, items: left });
    if (kit.closed) return;
    const problem = await load(true);
    if (kit.closed) return;
    kit.end();
    status(`${results.filter((r) => r.state === 'ok').length} of ${plural(results.length, 'change')} undone.${problem ? `\nThe list could not be read again (${problem}). Click Reload.` : ''}`);
    kit.showResults(results, 'Undo');
  };
  syncClear();
  syncRun();
  allButtons().forEach((b) => { b.disabled = b !== $('reload'); }); // until the data is in

  // What a tool returns to the window. Leaving during a run stops it after the current item
  kit.handle = ({ destroy = () => {}, ...more } = {}) => ({
    isDirty: () => (kit.busy ? 'A change is still running. It stops after the current item if you leave.' : kit.dirty() ? 'The changes you have not saved yet are lost.' : ''),
    destroy: () => { kit.closed = true; kit.stopping = true; destroy(); },
    ...more,
  });
  return kit;
}
