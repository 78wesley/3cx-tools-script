// =====================================================================
// Tool: Outbound rules manager
// =====================================================================
const RULE_LABEL = { Name: 'Name', Prefix: 'Prefix', NumberLengthRanges: 'Number length', DNRanges: 'Extensions', GroupIds: 'Departments', Routes: 'Routes' };
const RULE_KEYS = Object.keys(RULE_LABEL);
// The same value of a rule? 3CX may write ranges, department lists and empty routes in another way than they were sent
const sameRule = (a, b, k) => {
  if (k === 'DNRanges' || k === 'NumberLengthRanges') return rangesToText(a) === rangesToText(b);
  if (k === 'GroupIds') return [...(a || [])].sort().join() === [...(b || [])].sort().join();
  const sent = (list) => JSON.stringify((list || []).filter(routeSet).map((x) => [x.TrunkId, Number(x.StripDigits) || 0, x.Prepend || '', x.Append || '', x.CallerID || '']));
  return k === 'Routes' ? sent(a) === sent(b) : (a ?? '') === (b ?? '');
};
const ruleFields = (id) => entityFields(`/OutboundRules(${id})`, id, `?$select=Id,${RULE_KEYS.join(',')}`);

// The outbound rules in their order. Emergency rules are left out, in case a 3CX version lists them here too
const rulePriorities = async () => (await getAll('/OutboundRules?$select=Id,Priority,EmergencyRule&$orderby=Priority')).filter((r) => !r.EmergencyRule).sort(byPrio);
// Create a rule at the bottom of the list (of the emergency numbers, for one with EmergencyRule); resolves its Id
async function createRule(rule, priority) {
  const { Id, GroupNames, ...rest } = rule;
  const made = await api('/OutboundRules', { method: 'POST', body: JSON.stringify({ ...rest, Priority: priority }) });
  if (made?.Id != null) return made.Id;
  // Priorities are unique, so a new emergency rule is the one with this priority
  return rule.EmergencyRule ? (await loadEmergency()).find((r) => Number(r.Priority) === priority)?.Id : (await rulePriorities()).pop()?.Id;
}
// Priorities in use: those of the outbound rules and of the emergency rules, as 3CX has them now
const takenPriorities = async () => new Set([...(await getAll('/OutboundRules?$select=Id,Priority')), ...(await loadEmergency().catch(() => []))]
  .map((r) => Number(r.Priority)).filter(Number.isFinite));
// The rules of one list in their order, as 3CX has them now: the emergency numbers or the outbound rules
const orderOf = (emergency) => (emergency ? loadEmergency : rulePriorities);
// Put the rules of a list in this order, one move at a time; progress(i, count, id, up) before each move. The console
// moves emergency numbers with the same call as outbound rules (Pbx.MoveUpDown), each within its own list.
async function applyOrder(want, progress = () => {}, current = rulePriorities) {
  const now = (await current()).map((r) => r.Id);
  if (now.length !== want.length || now.some((id) => !want.includes(id))) throw new Error('rules were added or deleted in 3CX in the meantime, so nothing was moved');
  const steps = moveSteps(now, want);
  for (let i = 0; i < steps.length; i++) {
    progress(i, steps.length, steps[i].id, steps[i].up);
    await api('/OutboundRules/Pbx.MoveUpDown', { method: 'POST', body: JSON.stringify({ up: steps[i].up, id: steps[i].id }) });
  }
  if ((await current()).map((r) => r.Id).join() !== want.join()) throw new Error('3CX did not keep the new order');
}
// Undo of creating a rule: delete it, unless it was changed after that
const undoCreate = (id, rule) => async () => {
  const now = await ruleFields(id).read();
  if (RULE_KEYS.some((k) => !sameRule(rule[k], now[k], k))) throw new Error('changed in 3CX after this run, so it is left as it is');
  await api(`/OutboundRules(${id})`, { method: 'DELETE' });
};
// Undo of deleting a rule: create it again at the bottom of its list (with a priority no rule has), then move it right
// below the nearest rule that was above it. above: ids of its list, from the top
const undoDelete = (rule, above) => async () => {
  const current = orderOf(rule.EmergencyRule), list = await current();
  const id = await createRule(rule, Math.max(0, ...(await takenPriorities())) + 1);
  const ids = list.map((r) => r.Id), under = above.filter((x) => ids.includes(x)).pop();
  ids.splice(under == null ? 0 : ids.indexOf(under) + 1, 0, id);
  await applyOrder(ids, undefined, current);
};

function mountOutbound(root, ctx) {
  root.innerHTML = '<div class="tx-view" data-r="listview"></div><div class="tx-view" data-r="editview" style="display:none"></div>';
  const listView = refs(root)('listview'), editView = refs(root)('editview');
  const kit = toolKit(listView, ctx, {
    ticks: true, filters: ['search', 'filter'],
    top: `<label>Rules<select data-r="kind"><option value="out">Outbound rules</option><option value="sos">Emergency numbers</option></select></label>
      ${SEARCH_FILTER('name, number, trunk, department')}${SHOW_FILTER()}`,
    tools: `<button data-r="new">New</button><button data-r="multi">Edit</button><button data-r="dup">Duplicate</button><button data-r="del" class="tx-danger">Delete</button>
      <span class="tx-sep"></span>
      <button data-r="up" title="Move selected up" aria-label="Move selected up">↑</button><button data-r="down" title="Move selected down" aria-label="Move selected down">↓</button>
      <span class="tx-sep"></span>
      <button data-r="export" title="To a file that you can import here or in another 3CX">Export</button><button data-r="import">Import</button><button data-r="test">Test</button>`,
    foot: '<button data-r="resetorder" style="display:none">Reset order</button><button data-r="saveorder" class="tx-primary" style="display:none">Save order</button>',
    render: () => render(), load, dirty: () => orderDirty() || (editing && editDirty),
    buttons: () => {
      const n = selected.size;
      $('multi').textContent = n > 1 ? `Edit ${n} ${sos() ? 'numbers' : 'rules'}` : 'Edit';
      $('export').textContent = n ? 'Export selected' : 'Export all';
      for (const r of ['multi', 'dup', 'del']) $(r).disabled = !n;
      for (const r of ['up', 'down']) $(r).disabled = !n || !canMove();
      for (const r of ['resetorder', 'saveorder']) $(r).style.display = orderDirty() ? '' : 'none';
    },
  });
  const { $, status } = kit;
  let rules = [], depts = [], trunks = [];
  let lists = { out: [], sos: null }; // outbound rules and emergency rules; sos is null when 3CX did not give them
  let kind = kit.stored('kind') === 'sos' ? 'sos' : 'out'; // the rules the list shows now
  const sos = () => kind === 'sos';
  let order = [];            // rule ids in displayed order
  let savedOrder = [];       // rule ids in the order stored in 3CX
  let selected = new Set();  // rule ids as text
  let editing = false;
  let editDirty = false;
  let dragId = null;

  const byId = (id) => rules.find((r) => r.Id === id);
  const isSel = (id) => selected.has(String(id));
  const selRules = () => order.filter(isSel).map(byId);
  const orderDirty = () => order.join() !== savedOrder.join();
  // Only the whole list can be put in order
  const canMove = () => !$('search').value.trim() && $('filter').value === 'all' && !kit.busy;
  const label = (n) => plural(n, sos() ? 'emergency number' : 'rule');
  // An emergency rule 3CX never gets to: one above it has the same number and is for everyone. In the order shown, so a
  // move that is not saved yet shows its effect
  const shadowedBy = (r) => {
    if (!r.EmergencyRule) return null;
    const list = sos() ? order.map(byId) : lists.sos || [];
    return list.slice(0, list.findIndex((x) => x?.Id === r.Id)).find((x) => x && sameNumber(x, r) && forEveryone(x)) || null;
  };
  const shadowText = (x) => `"${x.Name}" above it has the same number and is for everyone, so 3CX never gets to this one. Move this one above it, or that one to the bottom.`;
  // What to know before creating emergency rules (plan: the new rules, which come at the bottom)
  const sosWarnings = (plan) => {
    const list = plan.filter((c) => c.EmergencyRule), out = [];
    const below = list.filter((c) => (lists.sos || []).some((x) => sameNumber(x, c) && forEveryone(x)));
    if (below.length) out.push(`${plural(below.length, 'new emergency number')} (${few(below.map((c) => c.Name), 5)}) ${below.length === 1 ? 'comes' : 'come'} below one for everyone with the same number, so 3CX would never use ${below.length === 1 ? 'it' : 'them'}. Drag that one to the bottom afterwards and click Save order.`);
    // Extensions that two emergency rules share (3CX refuses a new one whose extensions overlap those of another, per the forum)
    const spans = (r) => (r.DNRanges || []).map((x) => [Number(x.From), Number(x.To || x.From)]).filter(([f, t]) => Number.isFinite(f) && Number.isFinite(t));
    const overlap = (a, b) => spans(a).some(([f1, t1]) => spans(b).some(([f2, t2]) => f1 <= t2 && f2 <= t1));
    const clash = list.map((c, i) => [c, [...(lists.sos || []), ...list.slice(0, i)].find((x) => overlap(c, x))]).filter(([, x]) => x);
    if (clash.length) out.push(`The extensions of ${few(clash.map(([c, x]) => `${c.Name} (with ${x.Name})`), 5)} overlap those of another emergency number; 3CX may refuse ${clash.length === 1 ? 'it' : 'them'}.`);
    if (list.some((c) => !isEmergencyNumber(c.Prefix))) out.push(`Without a number: ${few(list.filter((c) => !isEmergencyNumber(c.Prefix)).map((c) => c.Name), 5)}. 3CX will refuse ${list.length === 1 ? 'it' : 'those'}.`);
    return out;
  };
  // An emergency number is its length too (NumberLengthRanges), in the form the rule had
  const withLength = (r, number) => ({ ...r, Prefix: number, ...(r.EmergencyRule ? { NumberLengthRanges: textToLength(String(String(number).length), r.NumberLengthRanges) } : {}) });
  const routesOf = (r) => (r.Routes || []).map((x, i) => (routeSet(x) ? `${i + 1}. ${routeText(x, trunks)}` : '')).filter(Boolean);
  const fieldText = (r, k) => (k === 'GroupIds' ? ruleDepts({ GroupIds: r.GroupIds }, depts).join(', ') : k === 'Routes' ? routesOf(r).join('; ')
    : k === 'DNRanges' || k === 'NumberLengthRanges' ? rangesToText(r[k]) : String(r[k] ?? ''));
  // [field, before, after] of a change
  const patchRows = (r, patch) => Object.keys(patch).filter((k) => k !== 'Id').map((k) => [RULE_LABEL[k], fieldText(r, k) || '–', fieldText({ ...r, ...patch }, k) || '–']);

  // Not sorted by column: the order of the rules is what counts. Emergency numbers have no number length column
  const cols = () => [
    { id: 'pos', label: '#', w: '48px', val: (r) => order.indexOf(r.Id), text: (r) => order.indexOf(r.Id) + 1,
      cls: (r) => (order.indexOf(r.Id) !== savedOrder.indexOf(r.Id) ? 'tx-moved' : 'tx-faint'),
      title: (r) => (order.indexOf(r.Id) !== savedOrder.indexOf(r.Id) ? `Was ${savedOrder.indexOf(r.Id) + 1}` : '') },
    { id: 'Name', label: 'Name', w: 'minmax(150px,1.3fr)', val: (r) => r.Name, title: (r) => (shadowedBy(r) ? shadowText(shadowedBy(r)) : r.Name),
      html: (r) => `<b>${esc(r.Name)}</b>${shadowedBy(r) ? ' <span class="tx-badge rem">never used</span>' : ''}` },
    { id: 'Prefix', label: sos() ? 'Number' : 'Prefix', w: '100px', val: (r) => r.Prefix },
    ...(sos() ? [] : [{ id: 'Length', label: 'Length', w: '70px', val: (r) => rangesToText(r.NumberLengthRanges) }]),
    { id: 'Ext', label: 'Extensions', w: 'minmax(90px,.7fr)', val: (r) => rangesToText(r.DNRanges), text: (r) => rangesToText(r.DNRanges) || (sos() && forEveryone(r) ? 'everyone' : '') },
    { id: 'Depts', label: 'Departments', w: 'minmax(110px,.9fr)', wrap: true, val: (r) => ruleDepts(r, depts).join(', ') },
    { id: 'Routes', label: 'Routes', w: 'minmax(210px,1.7fr)', wrap: true, val: (r) => routesOf(r).join('; '),
      html: (r) => routesOf(r).map(esc).join('<br>') || '<span class="tx-faint">No trunk</span>' },
    { id: 'edit', label: '', w: '48px', csv: false, val: () => '', html: () => `<button class="tx-iconbtn" data-edit title="Edit" aria-label="Edit">${icon('pencil', 15)}</button>` },
  ].map((c) => ({ ...c, sort: false }));

  const L = kit.list({
    selected: () => selected, key: (r) => r.Id, csv: 'outbound-rules', onTick: kit.hidePanel, // an open form belongs to the previous selection
    empty: () => (rules.length ? `No ${sos() ? 'emergency numbers' : 'rules'} match the filters.` : !sos() ? 'No outbound rules found.'
      : lists.sos ? 'No emergency numbers are set in 3CX. Use New to add one, such as 112.' : 'This 3CX version did not give the emergency numbers.'),
    rowAttr: () => (canMove() ? 'draggable="true"' : ''),
    cols: cols(),
    onClick: (e, r) => {
      const pencil = e.target.closest('[data-edit]');
      if (pencil) openEditor(r);
      return !!pencil || e.detail > 1; // the second click of a double-click
    },
  });

  async function load() {
    try {
      status('Loading outbound rules...');
      const [data, em] = await Promise.all([loadOutbound(), loadEmergency().catch(() => null)]);
      ({ depts, trunks } = data);
      // Some 3CX versions may also list the emergency rules with the outbound rules
      const mixed = data.rules.filter((r) => r.EmergencyRule);
      lists = { out: data.rules.filter((r) => !r.EmergencyRule), sos: em || mixed.length ? [...(em || []), ...mixed.filter((r) => !em?.some((e) => e.Id === r.Id))].sort(byPrio) : null };
      $('kind').querySelector('option[value="sos"]').disabled = !lists.sos;
      if (sos() && !lists.sos) kind = 'out';
      useKind();
      render();
      loaded();
      return '';
    } catch (e) {
      status('Error: ' + errorText(e));
      return errorText(e);
    }
  }

  // Writes read the list again, which would drop an order that is not saved
  const orderOk = () => {
    if (!orderDirty()) return true;
    tell('The order is not saved', 'Save or reset the changed order first.');
    return false;
  };

  function render() {
    const match = kit.matcher($('search').value), f = $('filter').value;
    L.cols = cols();
    L.draw(order.map(byId).filter((r) => (f !== 'sel' || isSel(r.Id)) && match('', () => RULE_KEYS.map((k) => fieldText(r, k)).join(' '))), rules.length);
  }

  // --- Outbound rules or emergency numbers ---
  function useKind() {
    rules = (sos() ? lists.sos : lists.out) || [];
    savedOrder = rules.map((r) => r.Id);
    order = [...savedOrder];
    selected = new Set([...selected].filter((id) => rules.some((r) => String(r.Id) === id)));
    $('kind').value = kind;
    kit.note(sos() ? 'Emergency numbers are the System › Emergency page of 3CX. 3CX checks them before the outbound rules, from the top: the first one with the ' +
      'number that is for the caller (extension or department; neither means everyone) is used, so put one for everyone at the bottom. ' +
      'After a change, check that emergency calls still go out; ask your provider how to test.' : '');
  }
  function loaded() {
    const hidden = sos() ? rules.filter(shadowedBy).length : 0;
    status(sos() ? `${label(rules.length)}${hidden ? `, ${hidden} never used` : ''}, ${plural(trunks.filter((t) => !t.ruleOnly).length, 'trunk')}. Drag a row to change the order, double-click to edit.`
      : `${label(rules.length)}, ${plural(trunks.filter((t) => !t.ruleOnly).length, 'trunk')}. Drag a row to change the order, double-click to edit.`);
  }
  $('kind').onchange = () => {
    if (!orderOk()) { $('kind').value = kind; return; }
    kind = $('kind').value === 'sos' ? 'sos' : 'out';
    kit.store({ kind });
    kit.hidePanel();
    selected = new Set();
    useKind();
    render();
    loaded();
  };

  // --- Order ---
  function shift(dir) {
    const o = order;
    const swap = (i, j) => { [o[i], o[j]] = [o[j], o[i]]; };
    if (dir < 0) { for (let i = 1; i < o.length; i++) if (isSel(o[i]) && !isSel(o[i - 1])) swap(i, i - 1); }
    else for (let i = o.length - 2; i >= 0; i--) if (isSel(o[i]) && !isSel(o[i + 1])) swap(i, i + 1);
    render();
  }
  $('up').onclick = () => shift(-1);
  $('down').onclick = () => shift(1);
  $('resetorder').onclick = () => { order = [...savedOrder]; render(); };
  $('saveorder').onclick = async () => {
    const want = [...order], old = [...savedOrder], names = new Map(rules.map((r) => [r.Id, r.Name]));
    // The list this order is of, also for an undo when the other list is shown
    const em = sos(), current = orderOf(em), what = em ? 'Order of the emergency numbers' : 'Order of the rules';
    const steps = moveSteps(old, want);
    if (!(await preview({
      title: `Save the new order${em ? ' of the emergency numbers' : ''}`, note: `3CX moves ${em ? 'them' : 'rules'} one place at a time, as in its own console: ${plural(steps.length, 'move')} of ${label(new Set(steps.map((x) => x.id)).size)}.`,
      warn: [em && 'Emergency calls use the first emergency number in this order that is for the caller: check that the order is right.'],
      head: ['Rule', 'Now', 'New'], rows: want.filter((id, i) => old[i] !== id).map((id) => [names.get(id), `${old.indexOf(id) + 1}`, `${want.indexOf(id) + 1}`]), action: 'Save order', file: 'rule-order',
    }))) return;
    const progress = (i, n, id, up) => status(`Saving order, move ${i + 1}/${n}: ${names.get(id)} ${up ? 'up' : 'down'}`);
    await kit.batch({
      title: what, items: [want], noun: 'order', label: () => em ? 'Order of the emergency numbers' : 'Order of the outbound rules',
      fn: async (_, undo) => {
        undo.add({ label: what, rows: old.filter((id, i) => want[i] !== id).map((id) => [names.get(id), `${want.indexOf(id) + 1}`, `${old.indexOf(id) + 1}`]), fn: async () => {
          if ((await current()).map((r) => r.Id).join() !== want.join()) throw new Error('the order was changed in 3CX after this run, so it is left as it is');
          await applyOrder(old, undefined, current);
        } });
        await applyOrder(want, progress, current);
      },
    });
  };

  const dropMark = () => $('list').querySelectorAll('.dropb,.dropa').forEach((x) => x.classList.remove('dropb', 'dropa'));
  const dropAfter = (e, row) => { const b = row.getBoundingClientRect(); return e.clientY > b.top + b.height / 2; };
  $('list').addEventListener('dragstart', (e) => {
    const row = e.target.closest?.('.tx-row');
    if (!row) return;
    dragId = Number(row.dataset.k);
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', row.dataset.k);
  });
  $('list').addEventListener('dragover', (e) => {
    const row = e.target.closest('.tx-row');
    if (dragId === null || !row) return;
    e.preventDefault();
    dropMark();
    row.classList.add(dropAfter(e, row) ? 'dropa' : 'dropb');
  });
  $('list').addEventListener('dragend', () => { dragId = null; dropMark(); });
  $('list').addEventListener('drop', (e) => {
    const row = e.target.closest('.tx-row');
    if (dragId === null || !row) return;
    e.preventDefault();
    const target = Number(row.dataset.k);
    // Dragging a selected row moves the whole selection
    const moving = isSel(dragId) ? order.filter(isSel) : [dragId];
    dragId = null;
    if (moving.includes(target)) return dropMark();
    const rest = order.filter((id) => !moving.includes(id));
    rest.splice(rest.indexOf(target) + (dropAfter(e, row) ? 1 : 0), 0, ...moving);
    order = rest;
    render();
  });

  // --- Form parts ---
  const deptChips = (ids = []) => depts.map((d) =>
    `<label><input type="checkbox" value="${esc(d.id)}" ${ids.includes(d.id) ? 'checked' : ''}> ${esc(d.name)}</label>`).join('');
  const checkedDepts = (el) => [...el.querySelectorAll('input:checked')].map((i) => depts.find((d) => String(d.id) === i.value));
  const trunkOptions = (cur) => {
    const known = trunks.some((t) => t.id === cur);
    return '<option value="-1">No trunk</option>' +
      (cur > 0 && !known ? `<option value="${cur}" selected>#${cur}</option>` : '') +
      trunks.filter((t) => !t.ruleOnly || t.id === cur).map((t) => `<option value="${t.id}" ${t.id === cur ? 'selected' : ''}>${esc(t.name)}</option>`).join('');
  };
  const newRuleRows = (list) => list.map((r) => [r.Name, ...['Prefix', 'NumberLengthRanges', 'DNRanges', 'GroupIds', 'Routes'].map((k) => fieldText(r, k))]);
  const NEW_RULE_HEAD = ['Rule', 'Prefix', 'Length', 'Extensions', 'Departments', 'Routes'];

  // 3CX wants a priority no other rule has (outbound or emergency), and puts the new rule at the bottom of its list
  const nextPrio = () => Math.max(0, ...[...lists.out, ...(lists.sos || [])].map((r) => Number(r.Priority) || 0)) + 1;
  async function makeRule(rule, priority, undo) {
    const id = await createRule(rule, priority);
    undo.add({ key: id, label: rule.Name, rows: [['Rule', 'created', 'deleted']], fn: undoCreate(id, rule) });
    return id;
  }
  function createRules(list, title) {
    const start = nextPrio();
    return kit.batch({
      title, items: list, noun: 'rule', verb: 'Creating', done: 'created, at the bottom of their list', label: (r) => `${r.EmergencyRule ? 'Emergency number ' : ''}${r.Name}`,
      fn: async (r, undo, i) => ({ key: String(await makeRule(r, start + i, undo)) }),
    });
  }
  const saveRule = (r, patch, undo) => {
    const { Id, ...sent } = patch;
    return writeFields({
      undo, key: r.Id, label: r.Name, rows: patchRows(r, sent).map(([what, was, now]) => [what, now, was]), target: ruleFields(r.Id), sent, name: (k) => RULE_LABEL[k], same: sameRule,
    });
  };

  // --- Single rule editor (new + edit) ---
  function openEditor(rule) {
    if (kit.busy || !orderOk()) return;
    kit.hidePanel();
    const em = rule ? !!rule.EmergencyRule : sos(); // an emergency number: Prefix is the number, and its length is set with it
    const base = rule ? clone(rule) : { Name: '', Prefix: '', NumberLengthRanges: '', DNRanges: [], GroupIds: [], Routes: [], ...(em ? { EmergencyRule: true } : {}) };
    const routes = clone(base.Routes || []);
    while (routes.length < ROUTE_SLOTS) routes.push(emptyRoute());
    const v = editView;
    v.innerHTML = `
      <div class="tx-scroll tx-edit">
        <div class="tx-form">
          <label>Name<input data-e="name" value="${esc(base.Name)}"></label>
          <label>${em ? 'Emergency number' : 'Number starts with (prefix)'}<input data-e="prefix" value="${esc(base.Prefix)}" placeholder="${em ? 'such as 112' : 'any'}"></label>
          <label${em ? ' style="display:none"' : ''}>Number length<input data-e="len" value="${esc(rangesToText(base.NumberLengthRanges))}" placeholder="any, e.g. 10"></label>
          <label>From extensions<input data-e="dn" value="${esc(rangesToText(base.DNRanges))}" placeholder="any, e.g. 100-199, 205"></label>
        </div>
        ${em ? '<div class="tx-muted">Without extensions and departments it is for everyone. 3CX checks emergency numbers from the top, so one for everyone belongs at the bottom.</div>' : ''}
        <h3>From departments</h3>
        <div class="tx-chips" data-e="depts">${deptChips(base.GroupIds || []) || '<span class="tx-faint">No departments found</span>'}</div>
        <h3>Routes</h3>
        <div class="tx-routes">
          <span></span><span>Trunk</span><span>Strip digits</span><span>Prepend</span><span>Caller ID</span>
          ${routes.map((x, i) => `<span>${i + 1}</span>
            <select data-rt="${i}" data-f="trunk" aria-label="Route ${i + 1} trunk">${trunkOptions(Number(x.TrunkId))}</select>
            <input type="number" min="0" data-rt="${i}" data-f="StripDigits" aria-label="Route ${i + 1} strip digits" value="${esc(x.StripDigits || 0)}">
            <input data-rt="${i}" data-f="Prepend" aria-label="Route ${i + 1} prepend" value="${esc(x.Prepend)}">
            <input data-rt="${i}" data-f="CallerID" aria-label="Route ${i + 1} caller ID" value="${esc(x.CallerID)}">`).join('')}
        </div>
      </div>
      <div class="tx-foot">
        <span class="tx-status" data-e="msg"></span><span class="sp"></span>
        <button data-e="cancel">Cancel</button>
        <button data-e="save" class="tx-primary">${rule ? 'Save' : em ? 'Create emergency number' : 'Create rule'}</button>
      </div>`;
    const E = (n) => v.querySelector(`[data-e="${n}"]`);
    const close = () => {
      editing = editDirty = false;
      v.style.display = 'none';
      v.innerHTML = '';
      listView.style.display = '';
      ctx.setTitle('Outbound rules');
    };
    editing = true;
    editDirty = false;
    listView.style.display = 'none';
    v.style.display = '';
    ctx.setTitle(rule ? `Edit ${em ? 'emergency number' : 'rule'}: ${rule.Name}` : em ? 'New emergency number' : 'New outbound rule');
    v.querySelector('.tx-edit').oninput = () => { editDirty = true; };
    E('name').focus();

    E('cancel').onclick = async () => { if (!editDirty || await ask('Discard your changes?', 'The changes to this rule are not saved.', 'Discard')) close(); };
    E('save').onclick = async () => {
      const msg = (m) => { E('msg').textContent = m; };
      if (!E('name').value.trim()) return msg('Enter a name.');
      if (em && !isEmergencyNumber(E('prefix').value)) return msg('Enter the emergency number, such as 112.');
      if (!rangesValid(E('dn').value)) return msg('Extensions must look like 100-199, 205.');
      if (!rangesValid(E('len').value)) return msg('Number length must look like 10 or 9-11.');
      const r = clone(base);
      r.Name = E('name').value.trim();
      r.Prefix = E('prefix').value.trim();
      r.NumberLengthRanges = em ? textToLength(String(r.Prefix.length), base.NumberLengthRanges) : textToLength(E('len').value, base.NumberLengthRanges);
      r.DNRanges = textToDnRanges(E('dn').value, base.DNRanges);
      // Keep department ids that are not shown here (hidden or unknown)
      const hidden = (base.GroupIds || []).filter((id) => !depts.some((d) => d.id === id));
      const picked = checkedDepts(E('depts')).map((d) => d.id);
      const ids = [...(base.GroupIds || []).filter((id) => picked.includes(id) || hidden.includes(id)),
        ...picked.filter((id) => !(base.GroupIds || []).includes(id))];
      r.GroupIds = ids;
      let touched = false;
      const newRoutes = routes.map((x, i) => {
        const y = clone(x);
        const f = (n) => v.querySelector(`[data-rt="${i}"][data-f="${n}"]`).value.trim();
        if (Number(f('trunk')) !== Number(x.TrunkId)) { setRouteTrunk(y, Number(f('trunk')), trunks); touched = true; }
        if ((Number(f('StripDigits')) || 0) !== (Number(x.StripDigits) || 0)) { y.StripDigits = Number(f('StripDigits')) || 0; touched = true; }
        for (const k of ['Prepend', 'CallerID']) if (f(k) !== (x[k] || '')) { y[k] = f(k); touched = true; }
        return y;
      });
      if (touched || !rule) r.Routes = newRoutes;

      const undo = kit.record(rule ? `Edit ${rule.Name}` : `New rule ${r.Name}`);
      let result = {};
      E('save').disabled = true;
      msg('Saving...');
      try {
        if (rule) {
          const patch = { Id: rule.Id };
          for (const k of RULE_KEYS) if (JSON.stringify(r[k] ?? '') !== JSON.stringify(rule[k] ?? '')) patch[k] = r[k];
          if (Object.keys(patch).length === 1) { close(); return status('Nothing changed.'); }
          result = await saveRule(rule, patch, undo);
        } else await makeRule(r, nextPrio(), undo);
      } catch (e) {
        kit.keep(undo);
        E('save').disabled = false;
        return msg('Error: ' + errorText(e));
      }
      kit.keep(undo);
      close();
      const problem = await load();
      const made = !rule && em ? lists.sos?.find((x) => x.Name === r.Name && sameNumber(x, r)) : null, above = made && shadowedBy(made);
      status((rule ? `Saved ${r.Name}.` : `Created ${r.Name} at the bottom of the ${em ? 'emergency numbers' : 'list'}.`) + (result.state ? ` ${result.text}.` : '') +
        (above ? ` ${shadowText(above)}` : '') + (problem ? ` The list could not be read again (${problem}).` : ''));
    };
  }

  // --- Multi edit ---
  function openMulti(src) {
    if (!orderOk()) return;
    const cb = (k, label) => `<label class="tx-inline"><input type="checkbox" data-p="c-${k}"> ${label}</label>`;
    const P = kit.panel(`
      <div class="tx-panel-h">Edit ${label(src.length)}</div>
      <div class="tx-muted" style="margin-bottom:8px">Only ticked fields change. A ticked empty field is cleared.</div>
      <div class="tx-mecols"><div class="tx-me">
        ${cb('prefix', sos() ? 'Number' : 'Prefix')}<input data-p="prefix" data-for="prefix"${sos() ? ' placeholder="such as 112"' : ''}>
        ${sos() ? '' : `${cb('len', 'Number length')}<input data-p="len" data-for="len" placeholder="e.g. 10">`}
        ${cb('dn', 'Extensions')}<input data-p="dn" data-for="dn" placeholder="e.g. 100-199, 205">
        ${cb('depts', 'Departments')}<div data-for="depts">
          <select data-p="dmode" style="margin-bottom:6px"><option value="add">Add</option><option value="remove">Remove</option><option value="set">Replace with</option></select>
          <div class="tx-chips" data-p="depts" style="margin:0">${deptChips()}</div></div>
      </div><div class="tx-me">
        <span class="tx-muted">Route</span><select data-p="slot">${Array.from({ length: ROUTE_SLOTS }, (_, i) => `<option value="${i}">Route ${i + 1}</option>`).join('')}</select>
        ${cb('trunk', 'Trunk')}<select data-p="trunk" data-for="trunk">${trunkOptions(-1)}</select>
        ${cb('strip', 'Strip digits')}<input type="number" min="0" value="0" data-p="strip" data-for="strip">
        ${cb('prepend', 'Prepend')}<input data-p="prepend" data-for="prepend">
        ${cb('cid', 'Caller ID')}<input data-p="cid" data-for="cid">
      </div></div>
      <div class="tx-prow" style="margin:12px 0 0"><button data-p="go" class="tx-primary">Apply to ${label(src.length)}</button><button data-p="cancel">Cancel</button></div>`);
    // Typing in a field ticks it
    $('panel').querySelectorAll('[data-for]').forEach((el) => {
      el.addEventListener('input', () => { P('c-' + el.dataset.for).checked = true; });
    });
    P('cancel').onclick = kit.hidePanel;
    P('go').onclick = async () => {
      const on = (k) => !!P('c-' + k)?.checked;
      const val = (k) => P(k).value.trim();
      if (sos() && on('prefix') && !isEmergencyNumber(val('prefix'))) return tell('Check the number', 'An emergency number has only digits, * and #, such as 112.');
      if (on('dn') && !rangesValid(val('dn'))) return tell('Check the extensions', 'They must look like 100-199, 205.');
      if (on('len') && !rangesValid(val('len'))) return tell('Check the number length', 'It must look like 10 or 9-11.');
      const picked = checkedDepts(P('depts')).map((d) => d.id);
      const mode = P('dmode').value;
      if (on('depts') && !picked.length && mode !== 'set') return tell('Tick at least one department');
      const slot = Number(P('slot').value);
      const items = [];
      const opened = []; // rules that lose their department limit
      for (const r of src) {
        const patch = { Id: r.Id };
        const put = (k, v) => { if (JSON.stringify(v ?? '') !== JSON.stringify(r[k] ?? '')) patch[k] = v; };
        if (on('prefix')) { put('Prefix', val('prefix')); if (r.EmergencyRule) put('NumberLengthRanges', withLength(r, val('prefix')).NumberLengthRanges); }
        if (on('len')) put('NumberLengthRanges', textToLength(val('len'), r.NumberLengthRanges));
        if (on('dn')) put('DNRanges', textToDnRanges(val('dn'), r.DNRanges));
        if (on('depts')) {
          const cur = r.GroupIds || [];
          const hidden = cur.filter((id) => !depts.some((d) => d.id === id));
          const next = mode === 'add' ? [...new Set([...cur, ...picked])]
            : mode === 'remove' ? cur.filter((id) => !picked.includes(id)) : [...hidden, ...picked];
          put('GroupIds', next);
        }
        const limited = (x) => !!(x.GroupIds?.length || x.DNRanges?.length);
        if (limited(r) && !limited({ ...r, ...patch }) && !r.EmergencyRule) opened.push(r.Name);
        if (['trunk', 'strip', 'prepend', 'cid'].some(on)) {
          const rt = clone(r.Routes || []);
          while (rt.length < ROUTE_SLOTS) rt.push(emptyRoute());
          const x = rt[slot];
          const before = JSON.stringify(x);
          if (on('trunk') && Number(P('trunk').value) !== Number(x.TrunkId)) setRouteTrunk(x, Number(P('trunk').value), trunks);
          if (on('strip')) x.StripDigits = Number(val('strip')) || 0;
          if (on('prepend')) x.Prepend = val('prepend');
          if (on('cid')) x.CallerID = val('cid');
          if (JSON.stringify(x) !== before) patch.Routes = rt;
        }
        if (Object.keys(patch).length > 1) items.push({ r, patch });
      }
      if (!items.length) return tell('Nothing to change', 'These settings do not change any of the selected rules.');
      if (!(await preview({
        title: `Change ${label(items.length)}`, warn: [opened.length && `These rules will have no department or extension left, so they apply to everyone: ${opened.join(', ')}`,
          sos() && items.some(({ patch }) => patch.Routes) && 'Emergency calls go out through these routes: check that each trunk can call emergency numbers.'],
        head: ['Rule', 'Field', 'Now', 'New'], rows: items.flatMap(({ r, patch }) => patchRows(r, patch).map((x) => [r.Name, ...x])), action: 'Save', file: 'outbound-rules',
      }))) return;
      await kit.batch({
        title: 'Edit rules', items, noun: 'rule', label: ({ r }) => r.Name, key: ({ r }) => r.Id, fn: ({ r, patch }, undo) => saveRule(r, patch, undo),
        rest: 'The others stay as they were.',
      });
    };
  }

  // --- Duplicate ---
  function makeCopy(r, { name, prefix, groupIds }) {
    const c = clone(r);
    delete c.Id;
    delete c.GroupNames;
    c.Name = name;
    if (prefix) Object.assign(c, withLength(c, prefix));
    if (groupIds) c.GroupIds = groupIds;
    return c;
  }
  $('dup').onclick = () => {
    const src = selRules();
    if (!src.length || !orderOk()) return;
    const one = src.length === 1;
    const P = kit.panel(`
      <div class="tx-panel-h">Duplicate ${one ? esc(src[0].Name) : label(src.length)}</div>
      <div class="tx-prow">
        ${one ? `<label>New name<input data-p="name" value="${esc(src[0].Name)}"></label>` : '<label>Add to names (optional)<input data-p="suffix"></label>'}
        <label>${sos() ? 'Number' : 'Prefix'}<input data-p="prefix" placeholder="same as original"></label>
      </div>
      <div class="tx-prow">
        <label class="tx-inline"><input type="radio" name="tx-dm" value="keep" checked> Same departments</label>
        <label class="tx-inline"><input type="radio" name="tx-dm" value="set"> Other departments</label>
        <label class="tx-inline"><input type="radio" name="tx-dm" value="each"> One copy per department</label>
      </div>
      <div class="tx-chips" data-p="depts" style="display:none">${deptChips()}</div>
      <div class="tx-prow" style="margin:0"><button data-p="go" class="tx-primary">Duplicate</button><button data-p="cancel">Cancel</button></div>`);
    const mode = () => $('panel').querySelector('input[name="tx-dm"]:checked').value;
    $('panel').querySelectorAll('input[name="tx-dm"]').forEach((i) => { i.onchange = () => { P('depts').style.display = mode() === 'keep' ? 'none' : ''; }; });
    P('cancel').onclick = kit.hidePanel;
    P('go').onclick = async () => {
      const chosen = checkedDepts(P('depts'));
      const prefix = P('prefix').value.trim();
      if (mode() !== 'keep' && !chosen.length) return tell('Tick at least one department');
      if (sos() && prefix && !isEmergencyNumber(prefix)) return tell('Check the number', 'An emergency number has only digits, * and #, such as 112.');
      const plan = src.flatMap((r) => {
        const name = one ? P('name').value.trim() || r.Name : r.Name + P('suffix').value;
        return mode() === 'each'
          ? chosen.map((d) => makeCopy(r, { name: `${name} - ${d.name}`, prefix, groupIds: [d.id] }))
          : [makeCopy(r, { name, prefix, groupIds: mode() === 'set' ? chosen.map((d) => d.id) : null })];
      });
      if (!(await preview({ title: `Create ${label(plan.length)} at the bottom of the list`, warn: sosWarnings(plan), head: NEW_RULE_HEAD, rows: newRuleRows(plan), action: 'Create', file: 'new-rules' }))) return;
      await createRules(plan, sos() ? 'Duplicate emergency numbers' : 'Duplicate rules');
    };
  };

  // --- Export / import (departments and trunks are matched by name) ---
  $('export').onclick = () => {
    const src = selected.size ? selRules() : rules;
    saveJson(`${sos() ? 'emergency-numbers' : 'outbound-rules'}-${location.hostname}-${today()}.json`, {
      format: '3cx-tools/outbound-rules', version: 1, source: location.host, exported: new Date().toISOString(),
      rules: src.map((r) => {
        const c = clone(r);
        delete c.Id;
        c._departments = (r.GroupIds || []).map((id, i) => depts.find((d) => d.id === id)?.name || r.GroupNames?.[i] || '#' + id);
        c.Routes = (c.Routes || []).map((x) => (routeSet(x) ? { ...x, _trunk: trunkName(x, trunks) } : x));
        return c;
      }),
    });
    status(`Exported ${label(src.length)}.`);
  };

  $('import').onclick = () => {
    if (!orderOk()) return;
    let plan = [];
    let opened = 0;
    const P = kit.panel(`
      <div class="tx-panel-h">Import outbound rules or emergency numbers</div>
      <div class="tx-prow tx-muted">Choose an export file or paste its contents. Departments and trunks are matched by name. Emergency numbers in the file become emergency numbers here.</div>
      <div class="tx-prow"><input type="file" accept=".json,application/json" data-p="file"></div>
      <textarea data-p="json" rows="4"></textarea>
      <div class="tx-prow" style="margin-top:8px"><button data-p="check">Check</button><button data-p="go" class="tx-primary" disabled>Import</button><button data-p="cancel">Cancel</button></div>
      <pre data-p="report" class="tx-report"></pre>`);
    P('cancel').onclick = kit.hidePanel;
    P('file').onchange = async () => {
      const f = P('file').files[0];
      if (f) { P('json').value = await f.text(); P('check').click(); }
    };
    P('json').oninput = () => { P('go').disabled = true; };
    P('check').onclick = () => {
      plan = [];
      opened = 0;
      P('go').disabled = true;
      let list;
      try { const j = JSON.parse(P('json').value); list = Array.isArray(j) ? j : j.rules; }
      catch (e) { P('report').textContent = 'This is not valid JSON: ' + e.message; return; }
      if (!Array.isArray(list) || !list.length) { P('report').textContent = 'No rules found.'; return; }
      const lines = list.map((src) => {
        const c = stripOdata(clone(src));
        const warn = [];
        const names = c._departments?.length ? c._departments : c.GroupNames || [];
        const limited = names.length || c.GroupIds?.length;
        for (const k of ['Id', 'GroupNames', '_departments']) delete c[k];
        c.GroupIds = [];
        names.forEach((n) => {
          const d = depts.find((x) => x.name.toLowerCase() === String(n).toLowerCase());
          d ? c.GroupIds.push(d.id) : warn.push(`department "${n}" not found`);
        });
        if (limited && !c.GroupIds.length && !c.DNRanges?.length) { opened++; warn.push(`no department matched, so this ${c.EmergencyRule ? 'emergency number' : 'rule'} would apply to EVERYONE`); }
        if (c.EmergencyRule && !isEmergencyNumber(c.Prefix)) warn.push('an emergency number without a number: 3CX will refuse it');
        if (c.EmergencyRule && !lists.sos) warn.push('this 3CX version did not give its emergency numbers, so it may refuse this one');
        c.Routes = (c.Routes || []).map((x, i) => {
          const y = { ...x };
          const want = y._trunk || y.TrunkName;
          delete y._trunk;
          if (!routeSet(x)) return y;
          const same = trunks.filter((k) => !k.ruleOnly && k.name.toLowerCase() === String(want || '').toLowerCase());
          const t = same[0];
          if (same.length > 1) warn.push(`route ${i + 1}: ${same.length} trunks are named "${want}", the first one is used`);
          if (!t) warn.push(`route ${i + 1}: trunk "${want || x.TrunkId}" not found, route left empty`);
          setRouteTrunk(y, t ? t.id : -1, trunks);
          return y;
        });
        if ((c.EmergencyRule ? lists.sos || [] : lists.out).some((r) => r.Name === c.Name)) warn.push(`${c.EmergencyRule ? 'an emergency number' : 'a rule'} with this name already exists`);
        plan.push(c);
        return `${warn.length ? '⚠' : '✓'} ${c.EmergencyRule ? 'Emergency number ' : ''}${c.Name}` + warn.map((w) => `\n    ${w}`).join('');
      });
      P('report').textContent = lines.join('\n');
      P('go').disabled = false;
    };
    P('go').onclick = async () => {
      if (!(await preview({
        title: `Import ${plural(plan.length, 'rule')} at the bottom of the list`, warn: [opened && `${plural(opened, 'rule')} will apply to everyone, because no department matched.`, ...sosWarnings(plan)],
        head: NEW_RULE_HEAD, rows: newRuleRows(plan), action: 'Import', file: 'new-rules',
      }))) return;
      await createRules(plan, 'Import rules');
    };
  };

  // --- Delete ---
  $('del').onclick = async () => {
    const src = selRules();
    if (!src.length || !orderOk()) return;
    // Numbers that would have no emergency rule left: calls to them are then no longer emergency calls
    const left = sos() ? [...new Set(src.map((r) => String(r.Prefix ?? '').trim()))].filter((n) => !rules.some((x) => !isSel(x.Id) && String(x.Prefix ?? '').trim() === n)) : [];
    if (!(await preview({
      title: `Delete ${label(src.length)}`, note: 'Undo last change can create them again, until you reload the page.', head: NEW_RULE_HEAD, rows: newRuleRows(src), action: 'Delete', danger: true, file: 'deleted-rules',
      warn: [left.length && `No emergency number is left for ${left.join(', ')}: calls to ${left.length === 1 ? 'it' : 'them'} are then no longer handled as emergency calls.`],
    }))) return;
    const ids = [...savedOrder];
    await kit.batch({
      title: sos() ? 'Delete emergency numbers' : 'Delete rules', items: src, noun: sos() ? 'emergency number' : 'rule', verb: 'Deleting', done: 'deleted', rest: 'The others stay selected.', label: (r) => r.Name,
      fn: async (r, undo) => {
        await api(`/OutboundRules(${r.Id})`, { method: 'DELETE' });
        undo.add({ label: r.Name, rows: [[r.EmergencyRule ? 'Emergency number' : 'Rule', 'deleted', 'created again, in its old place']],
          fn: undoDelete(r, ids.slice(0, ids.indexOf(r.Id))) });
      },
    });
  };

  $('list').addEventListener('dblclick', (e) => {
    const row = e.target.closest('.tx-row');
    if (row && !e.target.closest('[data-edit]')) openEditor(byId(Number(row.dataset.k)));
  });
  $('new').onclick = () => openEditor(null);
  $('multi').onclick = () => { const s = selRules(); s.length > 1 ? openMulti(s) : openEditor(s[0]); };
  $('test').onclick = () => ctx.openTool('tester');

  load();
  return kit.handle();
}
