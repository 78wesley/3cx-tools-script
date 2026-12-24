// =====================================================================
// Tool: BLF keys (editor + copier)
// =====================================================================
// 3CX keeps a user's whole key layout as one XML text in Users.Blfs, for example:
//   <PhoneDevice><BLFS><BLF ID="32" BLFNo="3" BLFType="BLF" BLFTypeID="0">101</BLF>...</BLFS></PhoneDevice>
// BLFNo is the button, from 1, with gaps: a button left at its default is not written. ID is what the key points
// at: the user Id for BLF and speed dial keys, the parking spot for shared parking, LOGGEDINQUEUE or
// LOGGEDOUTQUEUE for queue login, -1 for nothing. A custom speed dial holds the number and the name, one per line.
// 3CX does not document this; it follows layouts read from real systems. A layout with anything else in it is
// not changed by this tool, so nothing in it can get lost.
const BLF_KINDS = [
  { kind: 'BLF', id: 0, label: 'BLF' },
  { kind: 'SpeedDial', id: 1, label: 'Speed dial' },
  { kind: 'CustomSpeedDial', id: 2, label: 'Custom speed dial' },
  { kind: 'SharedParking', id: 3, label: 'Shared parking' },
  { kind: 'QueueLogin', id: 4, label: 'Queue login' },
  { kind: 'ProfileStatus', id: 5, label: 'Status profile' },
  { kind: 'Line', id: 6, label: 'Line' },
];
const blfKind = (kind) => BLF_KINDS.find((x) => x.kind === kind);
const QUEUE_KEYS = { LOGGEDINQUEUE: 'Log in to queues', LOGGEDOUTQUEUE: 'Log out of queues' };
const BLF_ATTRS = ['ID', 'BLFNo', 'BLFType', 'BLFTypeID'];

// [{ no, kind, typeId, id, value }] sorted by button; [] for no keys; null if the text is not a layout as above
function parseBlfs(text) {
  if (text == null || !String(text).trim()) return [];
  const doc = new DOMParser().parseFromString(String(text), 'application/xml');
  const root = doc.documentElement;
  if (!root || root.nodeName !== 'PhoneDevice' || doc.getElementsByTagName('parsererror').length || root.attributes.length) return null;
  const parts = [...root.children];
  if (parts.length > 1 || parts.some((e) => e.nodeName !== 'BLFS' || e.attributes.length)) return null;
  const keys = [];
  for (const el of parts.length ? [...parts[0].children] : []) {
    if (el.nodeName !== 'BLF' || el.children.length || [...el.attributes].some((a) => !BLF_ATTRS.includes(a.name))) return null;
    const no = Number(el.getAttribute('BLFNo')), typeId = Number(el.getAttribute('BLFTypeID'));
    if (!Number.isInteger(no) || no < 0 || !Number.isInteger(typeId) || keys.some((k) => k.no === no)) return null;
    keys.push({ no, kind: el.getAttribute('BLFType') || '', typeId, id: el.getAttribute('ID') ?? '-1', value: el.textContent });
  }
  return keys.sort((a, b) => a.no - b.no);
}

// Written the way 3CX writes it: attributes in this order, <BLF ... /> for a key without a value, newlines as they are
// (quotes only in attributes, as .NET writes XML)
const xmlText = (s) => String(s).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
const xmlAttr = (s) => xmlText(s).replace(/"/g, '&quot;');
function renderBlfs(keys) {
  if (!keys.length) return '<PhoneDevice><BLFS /></PhoneDevice>';
  return '<PhoneDevice><BLFS>' + [...keys].sort((a, b) => a.no - b.no).map((k) => {
    const head = `<BLF ID="${xmlAttr(k.id || '-1')}" BLFNo="${k.no}" BLFType="${xmlAttr(k.kind)}" BLFTypeID="${blfKind(k.kind)?.id ?? k.typeId}"`;
    return k.value ? `${head}>${xmlText(k.value)}</BLF>` : `${head} />`;
  }).join('') + '</BLFS></PhoneDevice>';
}
const blfSig = (keys) => JSON.stringify([...keys].sort((a, b) => a.no - b.no).map((k) => [k.no, k.kind, String(k.id), k.value]));
const sameKeys = (a, b) => blfSig(a) === blfSig(b);

function blfText(k) {
  const v = String(k.value || '');
  if (k.kind === 'BLF') return `BLF ${v}`;
  if (k.kind === 'SpeedDial') return `Speed dial ${v}`;
  if (k.kind === 'CustomSpeedDial') {
    const [num, ...name] = v.split('\n');
    return `Speed dial ${num}${name.filter(Boolean).length ? ` (${name.filter(Boolean).join(' ')})` : ''}`;
  }
  if (k.kind === 'SharedParking') return `Parking ${v}`;
  if (k.kind === 'QueueLogin') return QUEUE_KEYS[k.id] || 'Queue login';
  if (k.kind === 'ProfileStatus') return `Status profile ${v}`;
  if (k.kind === 'Line') return 'Line';
  return `${k.kind} ${v}`.trim();
}

// A key that watches or dials the user's own extension
const ownKey = (k, u) => (k.kind === 'BLF' || k.kind === 'SpeedDial') && (String(k.value).trim() === u.Number || String(k.id) === String(u.id));
// mode: 'shift' = remove and move the next keys up one button, 'gap' = remove and leave the button at its default, 'keep'
function dropOwnKeys(keys, u, mode) {
  const own = keys.filter((k) => ownKey(k, u));
  if (mode === 'keep' || !own.length) return { keys, count: 0 };
  const out = keys.filter((k) => !ownKey(k, u)).map((k) => ({ ...k }));
  if (mode === 'shift') own.map((k) => k.no).sort((a, b) => b - a).forEach((no) => out.forEach((k) => { if (k.no > no) k.no -= 1; }));
  return { keys: out, count: own.length };
}

// What is different between two layouts, per button: [[button, before, after]]
function blfChanges(was, now) {
  const at = (keys, no) => { const k = keys.find((x) => x.no === no); return k ? blfText(k) : ''; };
  return [...new Set([...was, ...now].map((k) => k.no))].sort((a, b) => a - b).map((no) => [`Button ${no}`, at(was, no) || 'default', at(now, no) || 'default'])
    .filter(([, x, y]) => x !== y);
}
// A user's keys, for writeFields. Always in the form renderBlfs gives, because 3CX may write the same keys differently
const blfFields = (id) => ({
  read: async () => {
    const keys = parseBlfs((await api(`/Users(${id})?$select=Id,Blfs`))?.Blfs);
    if (!keys) throw new Error('the keys could not be read');
    return { Blfs: renderBlfs(keys) };
  },
  write: (fields) => api(`/Users(${id})`, patchOf(id, fields)),
});

function mountBlf(root, ctx) {
  const kit = toolKit(root, ctx, {
    ticks: true, filters: ['search', 'dept', 'filter'],
    top: `${SEARCH_FILTER('number, name, key')}${DEPT_FILTER}${SHOW_FILTER(['changed', 'Changes only'])}`,
    tools: `<button data-r="copy">Copy keys to selected</button><button data-r="revert">Discard changes</button>
      <span class="tx-muted">The pencil opens one user's keys</span>`,
    foot: '<button data-r="save" class="tx-primary">Save</button>',
    render: () => render(), load, dirty: () => pending.size > 0 || editorDirty(),
    buttons: () => { $('copy').disabled = !selected.size; $('revert').disabled = $('save').disabled = !pending.size; },
  });
  const { $, status } = kit;
  let users = [];           // from loadUserList, plus key: its id as text, and keys: the layout in 3CX, or null if it could not be read
  let pending = new Map();  // user key -> keys to save
  let selected = new Set(); // user keys
  let parking = new Map();  // shared parking spot -> its ID, from the layouts of all users
  let editor = null;        // { u, draft } while one user's keys are open

  const now = (u) => pending.get(u.key) ?? u.keys;
  const byNumber = (n) => users.find((u) => u.Number === String(n).trim());
  const person = (u) => `${u.Number} ${u.name}`.trim();
  const stage = (u, keys) => (sameKeys(keys, u.keys) ? pending.delete(u.key) : pending.set(u.key, keys));
  const keyList = (keys) => keys.map((k) => `${k.no} ${blfText(k)}`).join(', ');

  const L = kit.list({
    selected: () => selected, key: (u) => u.key, csv: 'blf-keys', extra: () => ` · ${pending.size} changed`,
    empty: () => (users.length ? 'No users match the filters.' : 'No users found.'),
    rowClass: (u) => (pending.has(u.key) ? 'add' : ''),
    cols: [
      { id: 'Number', label: 'Number', w: '80px', val: (u) => u.Number, html: (u) => `<b>${esc(u.Number)}</b>` },
      { id: 'Name', label: 'Name', w: 'minmax(140px,1fr)', val: (u) => u.name },
      { id: 'Dept', label: 'Department', w: 'minmax(110px,.8fr)', val: deptNames },
      { id: 'Keys', label: 'Keys (button and what it does)', long: 'Keys', w: 'minmax(300px,3fr)', wrap: true, val: (u) => now(u)?.length ?? null, text: (u) => (now(u) ? keyList(now(u)) : 'could not be read'),
        title: (u) => (pending.has(u.key) ? `Not saved yet. In 3CX now: ${keyList(u.keys) || 'no keys'}` : ''),
        html: (u) => (!now(u) ? '<span class="tx-no">Could not be read. Change these keys in 3CX.</span>'
          : now(u).map((k) => `<span class="tx-tag"><b>${k.no}</b> ${esc(blfText(k))}</span>`).join('') || '<span class="tx-faint">No keys</span>') },
      { id: 'edit', label: '', w: '48px', sort: false, csv: false, val: () => '',
        html: (u) => (u.keys ? `<button class="tx-iconbtn" data-edit title="Edit the keys of ${esc(u.Number)}" aria-label="Edit keys">${icon('pencil', 15)}</button>` : '') },
    ],
    onClick: (e, u) => { const pencil = e.target.closest('[data-edit]'); if (pencil) openEditor(u); return !!pencil; },
  });

  // The marked changes stay, for the users where 3CX does not have them yet; fresh: drop them
  async function load(fresh = false) {
    status('Loading users and their keys...');
    try {
      const list = await loadUserList(USERS_BLF);
      users = list.users.map((u) => ({ ...u, key: String(u.id), keys: parseBlfs(u.blfs) }));
      parking = new Map();
      users.forEach((u) => (u.keys || []).forEach((k) => { if (k.kind === 'SharedParking' && k.value) parking.set(k.value, k.id); }));
      const keep = fresh ? [] : [...pending];
      pending = new Map();
      for (const [key, keys] of keep) {
        const u = users.find((x) => x.key === key);
        if (u?.keys) stage(u, keys);
      }
      selected = new Set([...selected].filter((k) => users.some((u) => u.key === k)));
      kit.fill('dept', options(list.depts.map((d) => [d.id, d.name]), 'All departments'));
      const unreadable = users.filter((u) => !u.keys).length;
      kit.note(!list.feats.blfs ? 'This 3CX version did not return the BLF keys of the users, so there is nothing to show.'
        : unreadable ? `The keys of ${plural(unreadable, 'user')} could not be read. This tool leaves those users alone; change their keys in 3CX.` : '');
      closePanel();
      render();
      status(`${plural(users.length, 'user')}, ${plural(users.filter((u) => u.keys?.length).length, 'user')} with keys. Tick users and use Copy keys, or click the pencil to edit one user.`);
      return '';
    } catch (e) {
      status('Error: ' + errorText(e));
      return errorText(e);
    }
  }

  function render() {
    const match = kit.matcher($('search').value), dept = $('dept').value, f = $('filter').value;
    L.draw(users.filter((u) => {
      if (!match(u.Number, () => [u.Number, u.name, deptNames(u), ...(now(u) || []).map(blfText)].join(' '))) return false;
      if (dept && !u.depts.some((d) => d.id === dept)) return false;
      return f === 'sel' ? selected.has(u.key) : f === 'changed' ? pending.has(u.key) : true;
    }), users.length);
  }

  // --- Panel (editor or copier) ---
  const closePanel = () => { editor = null; kit.hidePanel(); };
  const editorDirty = () => !!editor && !sameKeys(editor.draft, now(editor.u));
  const panelOk = async () => !editorDirty() || ask('Discard the changes?', `The changes to the keys of ${person(editor.u)} are not marked yet.`, 'Discard');

  // --- Editor: one user's keys ---
  async function openEditor(u) {
    if (!u?.keys || kit.busy || !(await panelOk())) return;
    editor = { u, draft: now(u).map((k) => ({ ...k })) };
    drawEditor();
  }

  function valueControl(k, i) {
    const at = `data-i="${i}"`;
    if (k.kind === 'BLF' || k.kind === 'SpeedDial') {
      return `<input ${at} data-f="num" list="tx-blf-users" value="${esc(k.value)}" placeholder="Extension of a user" aria-label="Extension">`;
    }
    if (k.kind === 'CustomSpeedDial') {
      const [num = '', first = '', last = ''] = String(k.value).split('\n');
      return `<div class="tx-cs"><input ${at} data-f="c0" value="${esc(num)}" placeholder="Number" aria-label="Number">` +
        `<input ${at} data-f="c1" value="${esc(first)}" placeholder="First name" aria-label="First name">` +
        `<input ${at} data-f="c2" value="${esc(last)}" placeholder="Last name" aria-label="Last name"></div>`;
    }
    if (k.kind === 'SharedParking') {
      const spots = [...parking.keys()].sort(cmp);
      if (!spots.length) return '<span class="tx-faint">No parking spots found on other phones</span>';
      return `<select ${at} data-f="park" aria-label="Parking spot">${spots.includes(k.value) ? '' : '<option value="">Pick a parking spot</option>'}` +
        spots.map((s) => `<option value="${esc(s)}" ${s === k.value ? 'selected' : ''}>${esc(s)}</option>`).join('') + '</select>';
    }
    if (k.kind === 'QueueLogin') {
      return `<select ${at} data-f="queue" aria-label="Queue key">${Object.entries(QUEUE_KEYS).map(([id, t]) =>
        `<option value="${id}" ${id === k.id ? 'selected' : ''}>${t}</option>`).join('')}</select>`;
    }
    if (k.kind === 'ProfileStatus') {
      const vals = [...new Set(['0', '1', '2', '3', '4', String(k.value)])];
      return `<select ${at} data-f="profile" aria-label="Status profile">${vals.map((v) =>
        `<option value="${esc(v)}" ${v === String(k.value) ? 'selected' : ''}>Status profile ${esc(v)}</option>`).join('')}</select>`;
    }
    if (k.kind === 'Line') return '<span class="tx-faint">–</span>';
    return `<span class="tx-faint" title="This type is kept as it is">${esc(k.value)}</span>`;
  }

  function drawEditor() {
    const { u, draft } = editor;
    const kinds = (k, i) => `<select data-i="${i}" data-f="kind" aria-label="Type">` +
      (blfKind(k.kind) ? '' : `<option selected>${esc(k.kind)}</option>`) +
      BLF_KINDS.map((x) => `<option value="${x.kind}" ${x.kind === k.kind ? 'selected' : ''}>${x.label}</option>`).join('') + '</select>';
    const P = kit.panel(`
      <div class="tx-panel-h">Keys of ${esc(u.Number)} ${esc(u.name)}</div>
      <div class="tx-blf">
        <span class="tx-muted">Button</span><span class="tx-muted">Type</span><span class="tx-muted">What it does</span><span></span>
        ${draft.map((k, i) => `<b>${k.no}</b>${kinds(k, i)}<div>${valueControl(k, i)}</div>
          <div class="tx-blfmove"><button data-i="${i}" data-a="up" title="One button up" aria-label="Up" ${k.no <= 1 ? 'disabled' : ''}>↑</button><button data-i="${i}" data-a="down" title="One button down" aria-label="Down">↓</button><button data-i="${i}" data-a="del" class="tx-danger" title="Remove this key: the button goes back to its default" aria-label="Remove">✕</button></div>`).join('')}
      </div>
      ${draft.length ? '' : '<div class="tx-faint" style="margin:6px 0">No keys. Buttons without a key keep their default.</div>'}
      <datalist id="tx-blf-users">${users.map((x) => `<option value="${esc(x.Number)}">${esc(x.name)}</option>`).join('')}</datalist>
      <div class="tx-prow" style="margin:12px 0 0">
        <button data-p="add">Add key</button><span class="sp"></span>
        <span class="tx-no" data-p="msg"></span>
        <button data-p="done" class="tx-primary">Mark changes</button><button data-p="cancel">Cancel</button>
      </div>`);
    P('add').onclick = () => {
      draft.push({ no: Math.max(0, ...draft.map((k) => k.no)) + 1, kind: 'BLF', typeId: 0, id: '-1', value: '' });
      drawEditor();
    };
    P('cancel').onclick = async () => { if (await panelOk()) closePanel(); };
    P('done').onclick = () => {
      const errors = finishDraft();
      if (errors.length) { P('msg').textContent = errors.join(' '); return; }
      stage(u, editor.draft);
      closePanel();
      render();
      status(pending.has(u.key) ? `Keys of ${u.Number} marked, shown in green. Click Save to write them to 3CX.` : `The keys of ${u.Number} are the same as in 3CX.`);
    };
  }

  // Edits in the editor, applied to the draft straight away
  $('panel').addEventListener('change', (e) => {
    if (!editor || e.target.dataset.i == null) return;
    const k = editor.draft[Number(e.target.dataset.i)], v = e.target.value, f = e.target.dataset.f;
    if (f === 'kind') {
      const was = k.kind;
      Object.assign(k, { kind: v, typeId: blfKind(v)?.id ?? k.typeId, id: '-1' });
      if (!((was === 'BLF' || was === 'SpeedDial') && (v === 'BLF' || v === 'SpeedDial'))) k.value = '';
      if (v === 'QueueLogin') Object.assign(k, { id: 'LOGGEDINQUEUE', value: 'DEFINED BY ID' });
      if (v === 'ProfileStatus') k.value = '0';
      if (v === 'SharedParking' && parking.size) { const s = [...parking.keys()].sort(cmp)[0]; Object.assign(k, { value: s, id: parking.get(s) }); }
      return drawEditor();
    }
    if (f === 'num') k.value = v.trim();
    if (f === 'queue') k.id = v;
    if (f === 'profile') k.value = v;
    if (f === 'park') Object.assign(k, { value: v, id: parking.get(v) ?? '-1' });
    if (/^c\d$/.test(f)) {
      const parts = String(k.value).split('\n');
      while (parts.length < 3) parts.push('');
      parts[Number(f[1])] = f === 'c0' ? v.trim() : v;
      while (parts.length > 1 && parts[parts.length - 1] === '') parts.pop();
      k.value = parts.join('\n');
    }
  });
  $('panel').addEventListener('click', (e) => {
    const b = e.target.closest('[data-a]');
    if (!editor || !b) return;
    const draft = editor.draft, k = draft[Number(b.dataset.i)];
    if (b.dataset.a === 'del') draft.splice(draft.indexOf(k), 1);
    else {
      // Move one button; a key that is already there takes this key's place
      const to = k.no + (b.dataset.a === 'up' ? -1 : 1);
      if (to < 1) return;
      const other = draft.find((x) => x.no === to);
      if (other) other.no = k.no;
      k.no = to;
      draft.sort((a, c) => a.no - c.no);
    }
    drawEditor();
  });

  // Check the draft and point BLF and speed dial keys at the user they name. Returns the problems.
  function finishDraft() {
    const { u, draft } = editor;
    const errors = [];
    for (const k of draft) {
      if (k.kind === 'BLF' || k.kind === 'SpeedDial') {
        const target = byNumber(k.value);
        const old = (u.keys || []).find((x) => x.kind === k.kind && x.value === k.value);
        if (target) k.id = String(target.id);
        else if (old) k.id = old.id; // unchanged key that points at something else than a user: keep it
        else errors.push(`Button ${k.no}: ${k.value ? `no user has extension ${k.value}.` : 'enter an extension.'}`);
      }
      if (k.kind === 'CustomSpeedDial' && !String(k.value).split('\n')[0]) errors.push(`Button ${k.no}: enter a number.`);
      if (k.kind === 'SharedParking' && (!k.value || k.id === '-1')) errors.push(`Button ${k.no}: pick a parking spot.`);
    }
    return errors;
  }

  // --- Copier ---
  $('copy').onclick = async () => {
    if (kit.busy || !selected.size || !(await panelOk())) return;
    editor = null;
    const sources = users.filter((u) => now(u)?.length);
    if (!sources.length) return tell('Nothing to copy', 'None of the users has keys.');
    const P = kit.panel(`
      <div class="tx-panel-h">Copy keys to ${plural(selected.size, 'selected user')}</div>
      <div class="tx-muted" style="margin-bottom:8px">Each selected user gets these keys on the same buttons. Their own keys are replaced.</div>
      <div class="tx-prow">
        <label>Copy the keys of<select data-p="src" style="min-width:240px"><option value="">Pick a user</option>${sources.map((u) =>
          `<option value="${u.key}">${esc(person(u))} (${plural(now(u).length, 'key')})</option>`).join('')}</select></label>
        <label>A key for the user's own extension<select data-p="own">
          <option value="shift">Remove it and move the next keys up</option>
          <option value="gap">Remove it and leave the button empty</option>
          <option value="keep">Keep it</option></select></label>
      </div>
      <div data-p="preview" style="margin-bottom:10px"></div>
      <div class="tx-prow" style="margin:0"><button data-p="go" class="tx-primary" disabled>Mark changes</button><button data-p="cancel">Cancel</button></div>`);
    const src = () => users.find((u) => u.key === P('src').value);
    P('src').onchange = () => {
      const s = src();
      P('go').disabled = !s;
      P('preview').innerHTML = s ? now(s).map((k) => `<span class="tx-tag"><b>${k.no}</b> ${esc(blfText(k))}</span>`).join('') : '';
    };
    P('cancel').onclick = closePanel;
    P('go').onclick = () => {
      const s = src(), mode = P('own').value;
      if (!s) return;
      const targets = users.filter((u) => selected.has(u.key) && u !== s);
      const unreadable = targets.filter((u) => !u.keys);
      let own = 0;
      for (const t of targets.filter((u) => u.keys)) {
        const r = dropOwnKeys(now(s).map((k) => ({ ...k })), t, mode);
        own += r.count;
        stage(t, r.keys);
      }
      closePanel();
      render();
      const changed = targets.filter((u) => pending.has(u.key)).length;
      status(`Keys of ${s.Number} copied to ${plural(changed, 'user')}, shown in green. Check them and click Save.` +
        (own ? ` ${plural(own, 'key')} for the user's own extension ${mode === 'shift' ? 'removed, the next keys moved up' : mode === 'gap' ? 'removed, the button left empty' : 'kept'}.` : '') +
        (selected.has(s.key) ? ` ${s.Number} itself was skipped.` : '') +
        (unreadable.length ? `\nSkipped, because their keys could not be read: ${unreadable.map((u) => u.Number).join(', ')}` : ''));
    };
  };
  $('revert').onclick = async () => { if (await panelOk()) { closePanel(); pending = new Map(); render(); } };

  // --- Save: per user, read the keys again, and write the whole layout only if nobody changed it in the meantime ---
  $('save').onclick = async () => {
    if (!pending.size || kit.busy || !(await panelOk())) return;
    const todo = users.filter((u) => pending.has(u.key));
    if (!(await preview({
      title: `Change the keys of ${plural(todo.length, 'user')}`, head: ['Number', 'Name', 'Key', 'Now', 'New'], action: 'Save', file: 'blf-keys',
      rows: todo.flatMap((u) => blfChanges(u.keys, pending.get(u.key)).map((c) => [u.Number, u.name, ...c])),
    }))) return;
    closePanel();
    await kit.batch({
      title: 'BLF keys', undoNote: 'A phone shows its keys after it is provisioned again.', items: todo, noun: 'user', done: 'saved in 3CX', rest: 'What was not saved is still marked in green.',
      label: person, key: (u) => u.key,
      fn: async (u, undo) => {
        const target = blfFields(u.id), was = await target.read();
        if (was.Blfs !== renderBlfs(u.keys)) throw new Error('the keys were changed in 3CX in the meantime: click Reload and try again');
        return writeFields({ undo, key: u.key, label: person(u), rows: blfChanges(pending.get(u.key), u.keys), target, was, sent: { Blfs: renderBlfs(pending.get(u.key)) }, name: () => 'the keys' });
      },
      more: (results) => (results.some((r) => r.state === 'ok') ? 'A phone shows new keys after it is provisioned again: use Reprovision in Phone settings if it does not.' : ''),
    });
  };

  load();
  return kit.handle();
}
