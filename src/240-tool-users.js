// =====================================================================
// Tool: Users (names, email, mobile, caller ID and department in one sheet; renumber and delete)
// =====================================================================
// Cells are edited in place; a block of cells copied from Excel can be pasted into a cell, and a list with a header row
// is matched by extension number. Saving sends only the changed fields (PATCH Users) and reads them again. A new
// department keeps the user's role (see moveUserDept); a user with a role in several departments is changed in 3CX.
const phoneCheck = (v) => (!v || /^\+?[0-9][0-9 ()-]*$/.test(v) ? '' : 'only digits, spaces, + ( ) and -');
const SHEET_FIELDS = [
  { key: 'FirstName', label: 'First name', w: 'minmax(110px,1fr)', check: (v) => (v ? '' : 'a first name is needed') },
  { key: 'LastName', label: 'Last name', w: 'minmax(110px,1fr)' },
  { key: 'EmailAddress', label: 'E-mail', w: 'minmax(190px,1.5fr)', check: (v) => (!v || /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v) ? '' : 'not an e-mail address') },
  { key: 'Mobile', label: 'Mobile', w: 'minmax(120px,1fr)', check: phoneCheck },
  { key: 'OutboundCallerID', label: 'Outbound caller ID', w: 'minmax(130px,1fr)', check: phoneCheck },
  { key: 'dept', label: 'Department', w: 'minmax(140px,1fr)' },
];
const SHEET_FIELD = Object.fromEntries(SHEET_FIELDS.map((f) => [f.key, f]));
// Column titles of a pasted list, in English and Dutch
const SHEET_HEADERS = {
  Number: ['number', 'extension', 'ext', 'extension number', 'nummer', 'extensie', 'toestel', 'toestelnummer', 'intern nummer'],
  FirstName: ['first name', 'firstname', 'given name', 'voornaam'],
  LastName: ['last name', 'lastname', 'surname', 'family name', 'achternaam'],
  EmailAddress: ['email', 'e-mail', 'mail', 'email address', 'e-mail address', 'e-mailadres', 'emailadres'],
  Mobile: ['mobile', 'mobile number', 'cell', 'cell phone', 'mobiel', 'mobiel nummer', 'mobiele nummer', 'gsm'],
  OutboundCallerID: ['caller id', 'outbound caller id', 'callerid', 'nummerweergave', 'uitgaand nummer', 'uitgaande nummerweergave'],
  dept: ['department', 'group', 'afdeling'],
};
const USERS_SHEET = userQueries('Id,EmailAddress,Mobile', 'OutboundCallerID');
const userFields = (id) => entityFields(`/Users(${id})`, id, '?$select=Id,FirstName,LastName,EmailAddress,Mobile,OutboundCallerID');

// A table of text: from Excel (tabs), or CSV with semicolons or commas; quotes as Excel writes them
function parseTable(text) {
  const s = String(text ?? '').replace(/^\ufeff/, '').replace(/\r\n?/g, '\n').replace(/\n+$/, '');
  const first = s.split('\n')[0] || '';
  const sep = first.includes('\t') ? '\t' : first.includes(';') ? ';' : ',';
  const rows = [[]];
  let cell = '', quoted = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quoted) {
      if (c !== '"') cell += c;
      else if (s[i + 1] === '"') { cell += '"'; i++; } else quoted = false;
    } else if (c === '"' && !cell.trim()) { quoted = true; cell = ''; }
    else if (c === sep) { rows[rows.length - 1].push(cell); cell = ''; }
    else if (c === '\n') { rows[rows.length - 1].push(cell); cell = ''; rows.push([]); }
    else cell += c;
  }
  rows[rows.length - 1].push(cell);
  return { rows: s ? rows.map((r) => r.map((x) => x.trim())) : [], sep };
}

function mountUserSheet(root, ctx) {
  const kit = toolKit(root, ctx, {
    ticks: true, filters: ['search', 'dept', 'missing', 'filter'],
    top: `${SEARCH_FILTER('number, name, e-mail')}${DEPT_FILTER}
      <label>Empty<select data-r="missing"><option value="">Any</option><option value="email">No e-mail</option><option value="mobile">No mobile</option><option value="cid">No caller ID</option></select></label>
      ${SHOW_FILTER(['changed', 'Changes only'])}`,
    tools: `<button data-r="set">Set a value</button><button data-r="paste">Paste a list</button><button data-r="revert">Discard changes</button>
      <span class="tx-sep"></span><button data-r="renumber">Renumber</button><button data-r="delete" class="tx-danger">Delete unused</button>
      <span class="tx-muted">Click a cell to change it. Paste cells from Excel into a cell.</span>`,
    foot: '<button data-r="save" class="tx-primary">Save</button>',
    render: () => render(), load: (fresh) => load(fresh), dirty: () => pending.size > 0,
    buttons: () => {
      $('set').disabled = $('delete').disabled = !selected.size;
      $('revert').disabled = !pending.size;
      $('save').disabled = !pending.size;
      $('save').textContent = pending.size ? `Save ${plural(pending.size, 'user')}` : 'Save';
    },
  });
  const { $, status } = kit;
  let users = [], depts = [];   // users from loadUserList, key: their id as text
  let pending = new Map();      // user key -> { field: new value }; a department as its id
  let selected = new Set();
  let cur = null;               // { k, f }: the cell with the focus; edit: typing in it

  const person = (u) => `${u.Number} ${u.name}`.trim();
  const orig = (u, f) => (f === 'dept' ? u.depts[0]?.id ?? '' : String(u.raw[f] ?? ''));
  const value = (u, f) => { const p = pending.get(u.key); return p && f in p ? p[f] : orig(u, f); };
  const deptName = (id) => depts.find((d) => d.id === String(id))?.name || '';
  const text = (u, f) => (f === 'dept' ? deptName(value(u, f)) : value(u, f));
  const lock = (u, f) => (f !== 'dept' ? '' : u.ownDepts > 1 ? 'A role in several departments: change this in 3CX' : !u.depts.length ? 'No department role could be read' : '');
  const problem = (u, f) => SHEET_FIELD[f].check?.(value(u, f)) || '';
  const changed = (u, f) => f in (pending.get(u.key) || {});

  // Mark a change; the value 3CX has removes the mark. Returns '' or why it can't
  function stage(u, f, v) {
    v = String(v ?? '').trim();
    if (lock(u, f)) return lock(u, f);
    if (f === 'dept') {
      const d = depts.find((x) => x.id === v || x.name.toLowerCase() === v.toLowerCase());
      if (!d) return `no department "${v}"`;
      v = d.id;
    }
    const p = { ...pending.get(u.key) };
    if (v === orig(u, f)) delete p[f]; else p[f] = v;
    if (Object.keys(p).length) pending.set(u.key, p); else pending.delete(u.key);
    return '';
  }
  // [field, now, new] of the changes of a user
  const changeRows = (u) => Object.keys(pending.get(u.key) || {}).map((f) => [SHEET_FIELD[f].label, (f === 'dept' ? deptName(orig(u, f)) : orig(u, f)) || 'empty', text(u, f) || 'empty']);

  const cell = (u, f) => {
    if (cur?.edit && cur.k === u.key && cur.f === f) {
      return f === 'dept' ? `<select class="tx-in" data-in="${f}">${options(depts.map((d) => [d.id, d.name]))}</select>` : `<input class="tx-in" data-in="${f}" value="${esc(value(u, f))}">`;
    }
    const why = lock(u, f), bad = problem(u, f);
    return `<span class="tx-cell${bad ? ' tx-no' : ''}${cur?.k === u.key && cur.f === f ? ' tx-cur' : ''}" data-f="${f}" tabindex="-1"${why || bad ? ` title="${esc(why || bad)}"` : ''}>${esc(text(u, f)) || '&nbsp;'}</span>`;
  };
  const L = kit.list({
    selected: () => selected, key: (u) => u.key, csv: 'users', extra: () => (pending.size ? ` · ${pending.size} changed` : ''),
    empty: () => (users.length ? 'No users match the filters.' : 'No users found.'),
    cols: [
      { id: 'Number', label: 'Number', w: '80px', val: (u) => u.Number, html: (u) => `<b>${esc(u.Number)}</b>` },
      ...SHEET_FIELDS.map((f) => ({
        id: f.key, label: f.label, w: f.w, val: (u) => text(u, f.key), html: (u) => cell(u, f.key), title: () => '',
        cls: (u) => `tx-ed${changed(u, f.key) ? ' tx-chg' : ''}${lock(u, f.key) ? ' tx-faint' : ''}`,
      })),
    ],
    onClick: (e, u) => {
      const c = e.target.closest('[data-f], [data-in]');
      if (c?.dataset.f) go(u.key, c.dataset.f, !lock(u, c.dataset.f));
      return !!c;
    },
  });

  async function load(fresh = false) {
    status('Loading users...');
    try {
      const list = await loadUserList(USERS_SHEET);
      if (kit.closed) return '';
      users = list.users.map((u) => ({ ...u, key: String(u.id) }));
      depts = list.depts;
      const keep = fresh ? [] : [...pending];
      pending = new Map();
      for (const [k, ch] of keep) { const u = users.find((x) => x.key === k); if (u) Object.entries(ch).forEach(([f, v]) => stage(u, f, v)); }
      selected = new Set([...selected].filter((k) => users.some((u) => u.key === k)));
      kit.fill('dept', options(depts.map((d) => [d.id, d.name]), 'All departments'));
      kit.note(users.length && !users.some((u) => 'Mobile' in u.raw) ? 'This 3CX version did not return the mobile numbers.' : '');
      render();
      status(`${plural(users.length, 'user')}. Click a cell to change it, or paste a list.`);
      return '';
    } catch (e) {
      status('Error: ' + errorText(e));
      return errorText(e);
    }
  }

  function render() {
    const match = kit.matcher($('search').value), dept = $('dept').value, missing = $('missing').value, f = $('filter').value;
    L.draw(users.filter((u) => {
      if (!match(u.Number, () => `${u.Number} ${value(u, 'FirstName')} ${value(u, 'LastName')} ${value(u, 'EmailAddress')}`)) return false;
      if (dept && !u.depts.some((d) => d.id === dept)) return false;
      if (missing && value(u, { email: 'EmailAddress', mobile: 'Mobile', cid: 'OutboundCallerID' }[missing])) return false;
      return f === 'sel' ? selected.has(u.key) : f === 'changed' ? pending.has(u.key) : true;
    }), users.length);
    focusCur();
  }

  // --- The cell with the focus, and typing in it ---
  const cellEl = () => cur && $('list').querySelector(`.tx-r[data-k="${cur.k}"] [data-${cur.edit ? 'in' : 'f'}="${cur.f}"]`);
  // force: also when the focus is somewhere else. Without it, a list drawn again by a filter (typing in Search) leaves the focus there
  function focusCur(force = false) {
    const el = cellEl(), at = document.activeElement;
    if (!el || (!force && at && at !== document.body && !$('list').contains(at))) return;
    el.focus();
    if (el.tagName === 'SELECT') el.value = value(users.find((u) => u.key === cur.k), cur.f);
    if (el.tagName === 'INPUT' && cur.typed != null) { el.value = cur.typed; cur.typed = null; }
  }
  function go(k, f, edit = false, typed = null) {
    // What was typed in the cell before stays
    const el = cur?.edit && cellEl(), u = el && users.find((x) => x.key === cur.k);
    if (u) { const why = stage(u, cur.f, el.value); if (why) status(`${person(u)}: ${why}`); kit.sync(); }
    const was = cur?.k;
    cur = { k, f, edit, typed };
    L.refresh([...new Set([was, k].filter(Boolean))]);
    focusCur(true);
  }
  // Keep what was typed in the cell, and go to another cell (dr rows, dc columns further)
  function commit(dr = 0, dc = 0) {
    const el = cellEl(), u = users.find((x) => x.key === cur?.k);
    if (!u || !cur.edit || !el) return;
    const why = stage(u, cur.f, el.value);
    if (why) status(`${person(u)}: ${why}`);
    move(dr, dc);
    kit.sync();
  }
  function move(dr, dc) {
    const rows = L.shown, fields = SHEET_FIELDS.map((x) => x.key);
    const r = Math.max(0, Math.min(rows.length - 1, rows.findIndex((u) => u.key === cur.k) + dr)), c = Math.max(0, Math.min(fields.length - 1, fields.indexOf(cur.f) + dc));
    const k = cur.k;
    cur = { k: rows[r]?.key ?? k, f: fields[c], edit: false };
    L.refresh([...new Set([k, cur.k])]);
    focusCur(true);
  }
  $('list').addEventListener('keydown', (e) => {
    if (!cur || kit.busy) return;
    const u = users.find((x) => x.key === cur.k);
    if (cur.edit) {
      if (e.key === 'Enter') { e.preventDefault(); commit(e.shiftKey ? -1 : 1, 0); }
      else if (e.key === 'Tab') { e.preventDefault(); commit(0, e.shiftKey ? -1 : 1); }
      else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); cur.edit = false; L.refresh([cur.k]); focusCur(true); }
      return;
    }
    const arrows = { ArrowUp: [-1, 0], ArrowDown: [1, 0], ArrowLeft: [0, -1], ArrowRight: [0, 1], Tab: [0, e.shiftKey ? -1 : 1] };
    if (arrows[e.key]) { e.preventDefault(); move(...arrows[e.key]); }
    else if ((e.key === 'Enter' || e.key === 'F2') && !lock(u, cur.f)) { e.preventDefault(); go(cur.k, cur.f, true); }
    else if ((e.key === 'Delete' || e.key === 'Backspace') && cur.f !== 'dept') { e.preventDefault(); stage(u, cur.f, ''); L.refresh([cur.k]); focusCur(true); kit.sync(); }
    else if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !lock(u, cur.f) && cur.f !== 'dept') { e.preventDefault(); go(cur.k, cur.f, true, e.key); }
  });
  // Leaving a cell keeps what was typed, and leaves the focus where it went (such as Search)
  $('list').addEventListener('focusout', (e) => {
    if (!cur?.edit || !e.target.matches('[data-in]') || $('list').contains(e.relatedTarget)) return;
    setTimeout(() => {
      const el = cellEl(), u = users.find((x) => x.key === cur?.k);
      if (!cur?.edit || !el || document.activeElement === el) return;
      if (u) { const why = stage(u, cur.f, el.value); if (why) status(`${person(u)}: ${why}`); }
      cur.edit = false;
      L.refresh([cur.k]);
      kit.sync();
    }, 0);
  });
  $('list').addEventListener('change', (e) => { if (e.target.matches('select[data-in]')) commit(); });
  // A block of cells from Excel, from the cell with the focus to the right and down
  $('list').addEventListener('paste', (e) => {
    const text = e.clipboardData?.getData('text/plain') ?? '';
    if (!cur || kit.busy || (cur.edit && !/[\t\n]/.test(text.replace(/\n$/, '')))) return;
    e.preventDefault();
    const fields = SHEET_FIELDS.map((x) => x.key), r0 = L.shown.findIndex((u) => u.key === cur.k), c0 = fields.indexOf(cur.f), why = [];
    const block = text.includes('\t') ? text.replace(/\r\n?/g, '\n').replace(/\n$/, '').split('\n').map((l) => l.split('\t')) : parseTable(text).rows;
    block.forEach((cells, i) => {
      const u = L.shown[r0 + i];
      if (!u) return why.push(`row ${i + 1}: no user below`);
      cells.forEach((v, j) => { const f = fields[c0 + j]; if (f) { const w = stage(u, f, v.trim()); if (w) why.push(`${u.Number} ${SHEET_FIELD[f].label}: ${w}`); } });
    });
    cur.edit = false;
    render();
    status(`Pasted ${plural(block.length, 'row')}. Check the changes and click Save.${why.length ? `\nNot taken over: ${why.slice(0, 8).join('; ')}${why.length > 8 ? '; …' : ''}` : ''}`);
  });

  // --- Set one value for the ticked users ---
  $('set').onclick = () => {
    const sel = users.filter((u) => selected.has(u.key));
    if (!sel.length) return;
    const P = kit.panel(`
      <div class="tx-panel-h">Set a value for ${plural(sel.length, 'user')}</div>
      <div class="tx-prow"><label>Field<select data-p="f">${options(SHEET_FIELDS.map((f) => [f.key, f.label]))}</select></label>
        <label>New value<span data-p="slot"></span></label></div>
      <div class="tx-prow" style="margin:0"><button data-p="go" class="tx-primary">Mark changes</button><button data-p="cancel">Cancel</button><span class="tx-muted">Nothing is saved until you click Save.</span></div>`);
    const slot = () => { P('slot').innerHTML = P('f').value === 'dept' ? `<select data-p="v">${options(depts.map((d) => [d.id, d.name]))}</select>` : '<input data-p="v" style="width:220px">'; };
    P('f').onchange = slot;
    P('cancel').onclick = kit.hidePanel;
    P('go').onclick = () => {
      const f = P('f').value, why = sel.map((u) => [u, stage(u, f, P('v').value)]).filter(([, w]) => w);
      kit.hidePanel();
      render();
      status(`${SHEET_FIELD[f].label} set for ${plural(sel.length - why.length, 'user')}. Check the changes and click Save.${why.length ? `\nNot for: ${why.map(([u, w]) => `${u.Number} (${w})`).join(', ')}` : ''}`);
    };
    slot();
  };

  // --- Paste a list with a header row: matched by extension number ---
  $('paste').onclick = () => {
    const P = kit.panel(`
      <div class="tx-panel-h">Paste a list</div>
      <div class="tx-muted" style="margin-bottom:6px">Copy the columns from Excel, with their titles, or paste a CSV. One column is the extension number; the others can be
        ${SHEET_FIELDS.map((f) => f.label.toLowerCase()).join(', ')}. Dutch titles work too (voornaam, afdeling, mobiel, ...).</div>
      <textarea data-p="text" rows="6" placeholder="Number&#9;First name&#9;E-mail&#10;101&#9;Ann&#9;ann@example.com"></textarea>
      <div class="tx-muted" data-p="info" style="margin:6px 0 10px"></div>
      <div class="tx-prow" style="margin:0"><button data-p="go" class="tx-primary" disabled>Mark changes</button><button data-p="cancel">Cancel</button></div>`);
    const read = () => {
      const { rows } = parseTable(P('text').value);
      if (rows.length < 2) return { error: rows.length ? 'Only a title row: add the users below it.' : '' };
      const cols = rows[0].map((h) => Object.keys(SHEET_HEADERS).find((k) => SHEET_HEADERS[k].includes(h.toLowerCase().replace(/[_.]/g, ' ').replace(/\s+/g, ' ').trim())));
      const num = cols.indexOf('Number');
      if (num < 0) return { error: `No column with the extension number. The titles are: ${rows[0].join(', ')}` };
      const unknown = rows[0].filter((_, i) => !cols[i]), lines = rows.slice(1).filter((r) => r.some(Boolean));
      const found = lines.map((r) => [r, users.find((u) => u.Number === r[num])]);
      return { cols, num, unknown, found, missing: found.filter(([, u]) => !u).map(([r]) => r[num]) };
    };
    P('text').oninput = () => {
      const x = read();
      P('go').disabled = !!x.error || !x.found?.some(([, u]) => u);
      P('info').className = x.error ? 'tx-no' : 'tx-muted';
      P('info').textContent = x.error ?? `${plural(x.found.filter(([, u]) => u).length, 'user')} found. Columns: ${x.cols.filter((c) => c && c !== 'Number').map((c) => SHEET_FIELD[c].label).join(', ') || 'none'}.` +
        (x.unknown.length ? ` Not used: ${x.unknown.join(', ')}.` : '') + (x.missing.length ? ` Not found: ${x.missing.slice(0, 10).join(', ')}${x.missing.length > 10 ? ', …' : ''}.` : '');
    };
    P('cancel').onclick = kit.hidePanel;
    P('go').onclick = () => {
      const x = read(), why = [];
      for (const [r, u] of x.found) if (u) x.cols.forEach((c, i) => { if (c && c !== 'Number') { const w = stage(u, c, r[i] ?? ''); if (w) why.push(`${u.Number} ${SHEET_FIELD[c].label}: ${w}`); } });
      kit.hidePanel();
      render();
      status(`${plural(pending.size, 'user')} with changes. Check them and click Save.${why.length ? `\nNot taken over: ${why.slice(0, 8).join('; ')}${why.length > 8 ? '; …' : ''}` : ''}` +
        (x.missing.length ? `\nNot found: ${x.missing.join(', ')}` : ''));
    };
  };
  $('revert').onclick = () => { pending = new Map(); cur = null; render(); };

  // --- Renumber and delete (see renumberPanel and deleteUnused) ---
  const entry = (u) => ({ id: u.id, number: u.Number, name: u.name, key: u.key });
  const unsaved = () => {
    if (!pending.size) return false;
    tell('Save or discard your changes first', 'Renumber and Delete unused read the users from 3CX again.');
    return true;
  };
  $('renumber').onclick = () => { if (!unsaved()) renumberPanel(kit, 'user', users.filter((u) => selected.has(u.key)).map(entry), users.map(entry)); };
  $('delete').onclick = () => { if (!unsaved()) deleteUnused(kit, 'user', users.filter((u) => selected.has(u.key)).map(entry)); };

  $('save').onclick = async () => {
    if (cur?.edit) commit();
    const todo = users.filter((u) => pending.has(u.key));
    if (!todo.length || kit.busy) return;
    const bad = todo.flatMap((u) => Object.keys(pending.get(u.key)).filter((f) => problem(u, f)).map((f) => `${person(u)}, ${SHEET_FIELD[f].label}: ${problem(u, f)}`));
    if (bad.length) return tell('Check the red cells', bad.join('\n'));
    if (!(await preview({
      title: `Change ${plural(todo.length, 'user')}`, head: ['Number', 'Name', 'Field', 'Now', 'New'], action: 'Save', file: 'users',
      warn: [todo.some((u) => 'dept' in pending.get(u.key)) && 'A new department keeps the role of the user. Office hours, holidays and what the user can see may change with it.'],
      rows: todo.flatMap((u) => changeRows(u).map((r) => [u.Number, u.name, ...r])),
    }))) return;
    cur = null;
    await kit.batch({
      title: 'Edit users', items: todo, noun: 'user', done: 'saved', rest: 'What was not saved is still marked in green.', label: person, key: (u) => u.key,
      fn: async (u, undo) => {
        const { dept, ...fields } = pending.get(u.key), rows = changeRows(u).map(([w, was, now]) => [w, now, was]);
        let r = {};
        if (Object.keys(fields).length) r = await writeFields({ undo, key: u.key, label: person(u), rows: rows.filter(([w]) => w !== 'Department'), target: userFields(u.id), sent: fields, name: (f) => SHEET_FIELD[f].label.toLowerCase() });
        if (dept !== undefined) {
          const m = await moveUserDept(u.Number, Number(dept));
          undo.add({ key: u.key, label: person(u), rows: [['Department', deptName(dept), m.from.name]], fn: undoMoveDept(u.Number, m.from.id, Number(dept)) });
          if (m.problem) r = { state: 'warn', text: [r.text, m.problem].filter(Boolean).join('; ') };
        }
        return r;
      },
      after: (results) => results.forEach((r) => { if (r.state === 'ok') pending.delete(r.key); }),
    });
  };

  load();
  return kit.handle();
}
