// =====================================================================
// Tool: Where is it used (every place that points to an extension, and replace it)
// =====================================================================
const USAGE_TYPES = [['Extension', 'Users'], ['Queue', 'Queues'], ['RingGroup', 'Ring groups'], ['IVR', 'Digital receptionists'], ['RoutePoint', 'Call flow apps'], ['Fax', 'Fax'], ['other', 'Other']];

function mountUsage(root, ctx) {
  const kit = toolKit(root, ctx, {
    ticks: true, filters: ['search', 'type', 'used', 'filter'],
    top: `${SEARCH_FILTER('number or name, 1xx')}
      <label>Type<select data-r="type"><option value="">All types</option>${options(USAGE_TYPES)}<option value="missing">Does not exist</option></select></label>
      <label>Used<select data-r="used"><option value="">Used or not</option><option value="yes">Used</option><option value="no">Not used</option></select></label>
      ${SHOW_FILTER()}`,
    tools: '<button data-r="replace">Replace with another extension</button><span class="tx-muted">Click a place to open it</span>',
    render: () => render(), load,
    buttons: () => { $('replace').disabled = !selected.size; },
  });
  const { $, status } = kit;
  let refs = { places: [], cx: { peers: new Map(), users: new Map() }, failed: [] };
  let rows = [];            // { key: number, number, name, type, uses, covers, info }
  let selected = new Set(); // numbers

  const typeText = (r) => (r.type === 'missing' ? 'Does not exist' : PEER_LABEL[r.type] || r.type);
  const placeText = (p) => `${p.owner} · ${p.what}`;
  const tag = (p, faint = false) => `<span class="tx-tag${faint ? ' tx-faint' : ''}"${p.link ? ` data-link="${esc(JSON.stringify(p.link))}"` : ''} title="${esc(p.why || (p.link ? 'Click to open it' : ''))}">${esc(placeText(p))}</span>`;
  const L = kit.list({
    selected: () => selected, key: (r) => r.number, csv: 'where-used',
    empty: () => (rows.length ? 'Nothing matches the filters.' : 'No extensions found.'),
    cols: [
      { id: 'Number', label: 'Number', w: '90px', val: (r) => r.number, html: (r) => `<b>${esc(r.number)}</b>` },
      { id: 'Name', label: 'Name', w: 'minmax(140px,1fr)', val: (r) => r.name },
      { id: 'Type', label: 'Type', w: '150px', val: typeText, cls: (r) => (r.type === 'missing' ? 'tx-no' : '') },
      { id: 'Used', label: 'Used', long: 'Places that point to it', w: '70px', val: (r) => r.uses.length, cls: (r) => (r.uses.length ? '' : 'tx-faint') },
      { id: 'Where', label: 'Where', w: 'minmax(320px,3fr)', wrap: true, sort: false, title: () => '',
        val: (r) => [...r.uses, ...r.info].map(placeText).join('; '),
        html: (r) => [...r.uses.map((p) => tag(p)), ...r.info.map((p) => tag(p, true)), ...r.covers.map((p) => tag({ ...p, why: 'This rule covers the number with a range' }, true))].join('')
          || '<span class="tx-faint">Not used</span>' },
    ],
    onClick: (e, r) => {
      const t = e.target.closest('[data-link]');
      if (t) { const l = JSON.parse(t.dataset.link); ctx.openTool(l.tool, l.params); }
      return !!t;
    },
  });

  async function load() {
    status('Reading queues, ring groups, digital receptionists, departments, rules, forwarding and BLF keys...');
    try {
      refs = await loadRefs();
      const { peers } = refs.cx, by = new Map();
      const row = (n, p) => {
        if (!by.has(n)) by.set(n, { key: n, number: n, name: p?.name || '', type: p ? (USAGE_TYPES.some(([t]) => t === p.type) ? p.type : p.type || 'other') : 'missing', uses: [], covers: [], info: [] });
        return by.get(n);
      };
      for (const p of peers.values()) row(p.number, p);
      for (const p of refs.places) if (p.number) (p.kind === 'info' ? row(p.number, peers.get(p.number)).info : row(p.number, peers.get(p.number)).uses).push(p);
      for (const p of refs.places.filter((x) => x.kind === 'cover')) for (const r of by.values()) if (rangeHas(p.range, r.number)) r.covers.push(p);
      rows = [...by.values()];
      selected = new Set([...selected].filter((n) => by.has(n)));
      kit.note(refs.failed.length ? `Could not read: ${refs.failed.join('; ')}. Places there are not shown.` : '');
      render();
      const used = rows.filter((r) => r.type !== 'missing' && r.uses.length).length, missing = rows.filter((r) => r.type === 'missing').length;
      status(`${plural(peers.size, 'extension')}: ${used} used, ${peers.size - used} not used.${missing ? ` ${plural(missing, 'number')} that ${missing === 1 ? 'does' : 'do'} not exist ${missing === 1 ? 'is' : 'are'} still used.` : ''}\n` +
        'Checked: queues, ring groups, digital receptionists, departments, inbound and outbound rules, the forwarding and BLF keys of users, and system settings. Call flow apps and phone templates are not checked.');
      return '';
    } catch (e) {
      status('Error: ' + errorText(e));
      return errorText(e);
    }
  }

  function render() {
    const match = kit.matcher($('search').value), type = $('type').value, used = $('used').value, f = $('filter').value;
    L.draw(rows.filter((r) => {
      if (!match(r.number, () => `${r.number} ${r.name} ${typeText(r)}`)) return false;
      if (type === 'other' ? USAGE_TYPES.some(([t]) => t === r.type) || r.type === 'missing' : type && r.type !== type) return false;
      if (used && !!r.uses.length !== (used === 'yes')) return false;
      return f !== 'sel' || selected.has(r.number);
    }), rows.length);
  }

  // --- Replace: point the places of the ticked numbers to another extension ---
  $('replace').onclick = () => {
    const from = rows.filter((r) => selected.has(r.number));
    const places = from.flatMap((r) => [...r.uses.map((p) => ({ p, from: r.number, on: true })), ...r.covers.map((p) => ({ p, from: r.number, on: false, cover: true }))]);
    if (!places.length) return tell('Nothing to replace', `${from.length === 1 ? 'This extension is' : 'These extensions are'} not used anywhere that this tool can change.`);
    const info = from.flatMap((r) => r.info);
    const P = kit.panel(`
      <div class="tx-panel-h">Replace ${from.map((r) => r.number).join(', ')} with another extension</div>
      <div class="tx-prow"><label>New extension<input data-p="to" list="tx-usage-peers" placeholder="number" style="width:160px" autocomplete="off"></label>
        <span class="tx-muted" data-p="who"></span></div>
      <datalist id="tx-usage-peers">${[...refs.cx.peers.values()].filter((p) => !selected.has(p.number)).map((p) => `<option value="${esc(p.number)}">${esc(peerText(p))}</option>`).join('')}</datalist>
      <div class="tx-muted" style="margin-bottom:6px">Untick the places that should stay as they are. A range of an outbound rule stays; tick it to also add the new number to that rule.</div>
      <div class="tx-chips tx-places">${places.map((x, i) => `<label><input type="checkbox" data-i="${i}" ${x.on ? 'checked' : ''}><span>${esc(x.from)} → <b data-p="t${i}">?</b>: ${esc(placeText(x.p))}${x.cover ? ' (add the new number)' : ''}</span></label>`).join('')}</div>
      ${info.length ? `<div class="tx-muted" style="margin:6px 0">Not changed here: ${info.map((p) => `${esc(placeText(p))} (${esc(p.why)})`).join('; ')}</div>` : ''}
      <div class="tx-prow" style="margin:10px 0 0"><button data-p="go" class="tx-primary">Replace</button><button data-p="cancel">Cancel</button></div>`);
    const peerTo = () => refs.cx.peers.get(P('to').value.trim());
    const sync = () => {
      const p = peerTo();
      P('who').textContent = p ? peerText(p) : P('to').value.trim() ? 'No such extension' : '';
      places.forEach((_, i) => { P('t' + i).textContent = p ? p.number : '?'; });
    };
    P('to').oninput = sync;
    P('cancel').onclick = kit.hidePanel;
    P('go').onclick = async () => {
      const to = peerTo();
      if (!to) return tell('Pick an extension', 'Enter the number of an extension that exists in 3CX.');
      if (selected.has(to.number)) return tell('Pick another extension', `${to.number} is one of the extensions to replace.`);
      const picked = places.filter((_, i) => $('panel').querySelector(`[data-i="${i}"]`).checked);
      if (!picked.length) return tell('Nothing ticked', 'Tick at least one place.');
      // Try each change on a copy first, so the preview says what cannot be done
      const changes = [], cannot = [];
      for (const x of picked) {
        const p = x.cover ? { ...x.p } : x.p, c = { place: p, from: x.from, to: to.number };
        const s = REF_SOURCE[p.src], entity = (refs.data[s.key] || []).find((e) => (s.single ? true : (e.Id ?? e.MacAddress ?? e.Link) === p.id));
        const why = entity ? REF_KINDS[p.kind].set(clone(entity), p, c, refs.cx) : '';
        if (why) cannot.push(`${placeText(p)}: ${why}`); else changes.push(c);
      }
      if (!changes.length) return tell('Nothing can be replaced', cannot.join('\n'));
      if (!(await preview({
        title: `Replace with ${peerText(to)}`, warn: cannot.length ? [`Left as they are: ${cannot.join('; ')}`] : [],
        head: ['Place', 'What', 'Now', 'New'], rows: changes.map((c) => [c.place.owner, c.place.what, c.place.kind === 'cover' ? `range ${c.place.range.From}-${c.place.range.To}` : c.from, c.place.kind === 'cover' ? `also ${c.to}` : c.to]),
        action: `Replace ${plural(changes.length, 'place')}`, file: 'replace',
      }))) return;
      await kit.batch({
        title: `Replace with ${to.number}`, items: refItems(changes), noun: 'item', done: 'changed', label: (it) => it.label, key: (it) => it.changes[0].from,
        fn: (it, undo) => refRun(it, undo, refs.cx),
      });
    };
    sync();
    P('to').focus();
  };

  load();
  return kit.handle();
}
