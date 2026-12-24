// =====================================================================
// Tool: Router phones (which phones are behind which router phone or SBC; move phones to another router)
// =====================================================================
// From SipDevices, like Phone RPS. A phone behind a router phone or an SBC has ProvType SBC, and the SbcName and
// SbcDisplayName of that router; for a router phone the display name reads "<model> (<extension>)". The router
// phone itself has IsRouter. It goes to the group with its own SbcName, else to the group whose display name ends in
// its extension, else to the group of another row of the same phone. A group without a router phone is an SBC that
// is not a phone, or a router phone that could not be matched. Sbcs, if this 3CX has it, adds the routers that no phone
// is behind yet, matches a router phone by its MAC address (PhoneMAC), and gives each router's connection: Connection is
// its live state (up, latency, uptime, CPU, memory, disk, registered phones, calls), next to PublicIP, LocalIPv4 and
// Version. Connection information reads the router again, with its provisioning link and authentication key (Password),
// which the tool only shows when asked and never puts in a file.
// Moving a phone sets Settings.SbcName of the phone in Users.Phones to the SbcName of the new router, and
// Settings.ProvisionType to SBC when the phone was not behind a router yet (LocalLan, for example). A phone whose
// Settings.IsSBC is set is a router itself and is left alone. As in Phone settings, the user's whole phone list goes
// back; then the tool reads it again to check that 3CX kept the change.
const SBC_QUERIES = ['Name,DisplayName,PhoneMAC,HasConnection,Connection,PublicIP,LocalIPv4,Version', 'Name,DisplayName,PhoneMAC', 'Name,DisplayName']
  .map((x) => '/Sbcs?$select=' + x);
const sbcPath = (name) => `/Sbcs('${encodeURIComponent(String(name).replace(/'/g, "''"))}')`;
// Connected: true or false, or null when 3CX did not say
const sbcUp = (s) => (typeof s?.Connection?.Up === 'boolean' ? s.Connection.Up : typeof s?.HasConnection === 'boolean' ? s.HasConnection : null);
// An ISO 8601 duration such as P1DT2H5M3.2S, as its two largest parts: "1 d 2 h"
function durationText(iso) {
  const m = /^-?P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?)?$/.exec(String(iso ?? ''));
  if (!m) return iso ? String(iso) : '';
  const parts = [[m[1], 'd'], [m[2], 'h'], [m[3], 'min'], [Math.floor(Number(m[4] || 0)), 's']].filter(([v]) => Number(v) > 0).map(([v, u]) => `${Number(v)} ${u}`);
  return parts.slice(0, 2).join(' ') || 'less than a second';
}
// One line about a router's connection, for the title of its badge
function sbcSummary(s) {
  const c = s?.Connection || {};
  return [c.ElapsedTime && `connected for ${durationText(c.ElapsedTime)}`, c.Latency != null && `latency ${c.Latency} ms`,
    c.RegisteredPhones != null && `${plural(Number(c.RegisteredPhones), 'phone')} registered`, c.Calls != null && plural(Number(c.Calls), 'call'),
    s?.PublicIP && `public IP ${s.PublicIP}`, s?.Version && `version ${s.Version}`].filter(Boolean).join(', ');
}
const isSbcProv = (v) => String(v ?? '').toUpperCase() === 'SBC';
// Only phones that 3CX provisions (they have a MAC address) can get a router; a router phone can't go behind another
const canMove = (d) => !d.router && !!macKey(d.mac) && d.userId != null;
const PROV_LABELS = { LOCALLAN: 'Local LAN', REMOTEEXT: 'Remote (STUN)', REMOTESTUN: 'Remote (STUN)', SBC: 'Router / SBC' };
const provLabel = (v) => PROV_LABELS[String(v || '').toUpperCase()] || v || '';

// --- Local addresses ---
// Registrar has IpAddress and InterfaceLink, but for a phone behind an SBC both are 127.0.0.1: the end of the tunnel. What
// 3CX saw when it detected the phone (DeviceInfos, one or more per MAC address) has its own address then: NetworkPath is
// "10.0.0.95:5059 via SBC <name>", and Parameters has "contact=sip:...@10.0.0.95:5059; fw_ver=...; sbc_ip=10.0.0.37:5060",
// where sbc_ip is the router on that network. Only those two parts of Parameters are read: a firmware version such as
// 124.87.0.20 looks like an address too.
const DEVICE_INFOS = ['$select=MAC,SbcName,NetworkAddress,NetworkPath,InterfaceLink,Parameters,DetectedAt&', ''].map((x) => `/DeviceInfos?${x}$orderby=DetectedAt desc`);
const IPV4 = '\\d{1,3}(?:\\.\\d{1,3}){3}';
const isPrivateIp = (ip) => /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.|f[cd][0-9a-f]{2}:|fe80:)/i.test(ip);
const PUBLIC_IP = 'Not a private address, so probably the public address 3CX sees';
// The first address in a text, unless it is this computer itself (127.x) or empty (0.0.0.0)
const ipIn = (text, re = new RegExp(`\\b(${IPV4})\\b`)) => { const ip = re.exec(String(text ?? ''))?.[1] || ''; return /^(127|0)\./.test(ip) ? '' : ip; };
const contactIp = (x) => ipIn(x.Parameters, new RegExp(`\\bcontact="?<?sips?:(?:[^;@]*@)?(${IPV4})`, 'i'));
const sbcIp = (x) => ipIn(x.Parameters, new RegExp(`\\bsbc_ip=(${IPV4})`, 'i'));
const seenIps = (x) => [contactIp(x), ipIn(String(x.NetworkPath ?? '').split(/\svia\s/i)[0]), ipIn(x.NetworkAddress), ipIn(x.InterfaceLink)].filter(Boolean);
// The newest of DeviceInfos that has an address: phones by MAC address, and routers (sbc_ip) by SbcName
function seenDevices(infos) {
  const phones = new Map(), routers = new Map();
  for (const x of [...infos].sort((a, b) => (Date.parse(b.DetectedAt) || 0) - (Date.parse(a.DetectedAt) || 0))) {
    const mac = macKey(x.MAC), router = sbcIp(x);
    if (mac && !phones.has(mac) && seenIps(x).length) phones.set(mac, x);
    if (router && x.SbcName && !routers.has(x.SbcName)) routers.set(x.SbcName, router);
  }
  return { phones, routers };
}
// The address of a phone on its own network, and when 3CX saw it if it does not come from the registration. A private
// address goes first: for a phone that 3CX sees from outside, the others may be its public one.
function phoneIp(r, seen) {
  const now = [ipIn(r.IpAddress), ipIn(r.InterfaceLink)].filter(Boolean), then = seen ? seenIps(seen) : [];
  const ip = now.find(isPrivateIp) || then.find(isPrivateIp) || now[0] || then[0];
  if (ip) return { ip, ipSeen: now.includes(ip) ? null : seen.DetectedAt || null };
  const v6 = String(r.IpAddress || '').trim();
  return { ip: /^[0-9a-f]*:[0-9a-f:]*:[0-9a-f:.]*$/i.test(v6) && !/^::1?$/.test(v6) ? v6 : '', ipSeen: null };
}
// The local address of a router: what its SBC reports, else what its phones connect to, else that of the router phone
const routerIp = (g) => ipIn(g.info?.LocalIPv4) || g.sbcIp || [...new Set(g.routers.map((r) => r.ip).filter(Boolean))].join(', ');

function routerGroups(devices, sbcs = []) {
  const groups = new Map(); // key -> { key, label, sbc: its SbcName or '', routers, phones }
  const group = (key, label, sbc) => {
    if (!groups.has(key)) groups.set(key, { key, label, sbc: '', routers: [], phones: [] });
    const g = groups.get(key);
    g.sbc = g.sbc || sbc || '';
    return g;
  };
  for (const s of sbcs) if (s.Name) group(s.Name, s.DisplayName || s.Name, s.Name).info = s;
  for (const d of devices) if (d.provType === 'SBC' && !d.router) group(d.sbcName || d.sbcLabel || '?', d.sbcLabel || 'Unknown router', d.sbcName).phones.push(d);
  for (const d of devices.filter((x) => x.router)) {
    const all = [...groups.values()];
    (all.find((g) => g.info?.PhoneMAC && d.mac && macKey(g.info.PhoneMAC) === macKey(d.mac))
      || all.find((g) => d.sbcName && g.key === d.sbcName)
      || all.find((g) => /\((\d+)\)\s*$/.exec(g.label)?.[1] === d.number)
      || all.find((g) => d.mac && g.routers.some((r) => r.mac === d.mac))
      || group(d.sbcName || 'router:' + d.key, `${d.model} (${d.number})`, d.sbcName)).routers.push(d);
  }
  const inGroup = new Set([...groups.values()].flatMap((g) => [...g.routers, ...g.phones]));
  return { groups: [...groups.values()].sort((a, b) => cmp(a.label, b.label)), rest: devices.filter((d) => !inGroup.has(d)) };
}

function mountRouters(root, ctx) {
  const kit = toolKit(root, ctx, {
    filters: ['search', 'dept', 'online', 'show', 'filter'],
    top: `${SEARCH_FILTER('router, number, name, model, MAC, IP')}${DEPT_FILTER}
      <label>Online
        <select data-r="online"><option value="">Any</option><option value="on">Online</option><option value="off">Offline</option></select>
      </label>
      <label>Phones
        <select data-r="show"><option value="routers">Routers and their phones</option><option value="all">Also phones not behind a router</option></select>
      </label>${SHOW_FILTER()}`,
    tools: `<button data-r="expand">Expand all</button><button data-r="collapse">Collapse all</button><span class="tx-sep"></span>
      <button data-r="none">Uncheck all</button><button data-r="move">Move to router</button>
      <span class="tx-muted">Click a router to fold it, tick phones to move them, Connection information for the details of a router</span>`,
    render: () => render(), load,
    buttons: () => {
      const n = selPhones().length;
      $('move').textContent = n ? `Move ${plural(n, 'phone')} to router` : 'Move to router';
      $('move').disabled = !n;
    },
  });
  const { $, status } = kit;
  let devices = [];
  let data = { groups: [], rest: [] };
  let feats = {};
  let selected = new Set();   // device keys of phones to move (canMove)
  let shownRouters = 0;

  const text = (d) => [d.number, d.name, deptNames(d), d.model, d.agent, d.mac, d.ip, provLabel(d.provType)].join(' ');
  const isPublic = (ip) => !!ip && !ip.split(', ').some(isPrivateIp);
  const ipTitle = (ip, seen) => (!ip ? '' : [ip, isPublic(ip) && PUBLIC_IP, seen && `Seen by 3CX on ${new Date(seen).toLocaleString()}`].filter(Boolean).join('. '));
  const ipHtml = (ip) => (isPublic(ip) ? `<span class="tx-faint">${esc(ip)} (public)</span>` : esc(ip));
  // Phones not behind a router can be moved too, but only while they are shown
  const movable = () => [...data.groups.flatMap((g) => g.phones), ...($('show').value === 'all' ? data.rest : [])].filter(canMove);
  const selPhones = () => movable().filter((d) => selected.has(d.key));
  const behindRouter = (d) => isSbcProv(d.provType) && !d.router;
  const whereNow = (d) => (behindRouter(d) ? d.sbcLabel || d.sbcName || 'unknown router' : `not behind a router${d.provType ? ', ' + provLabel(d.provType) : ''}`);
  const phoneText = (d) => `${d.number} ${d.name}, ${d.model} (${d.mac})`;

  const L = kit.list({
    selected: () => selected, key: (d) => d.key, can: canMove, onTick: kit.hidePanel, // an open form belongs to the previous selection
    why: (d) => (d.router ? 'A router phone' : 'No MAC address: 3CX does not provision this phone, so it cannot get a router'),
    empty: () => (data.groups.length ? 'No routers match the filters.' : 'No router phones, and no phones behind a router or SBC.'),
    counts: () => `${plural(shownRouters, 'router')} · ${plural(L.shown.length, 'phone')} shown · ${selPhones().length} selected`,
    csvCols: [{ label: 'Router', text: (d) => (behindRouter(d) ? d.sbcLabel || d.sbcName : d.router ? 'is a router' : '') },
      { label: 'Router local IP', text: (d) => { const g = data.groups.find((x) => x.phones.includes(d)); return g ? routerIp(g) : ''; } }],
    cols: [
      { id: 'Number', label: 'Number', w: '80px', val: (d) => d.number, html: (d) => `${onlineDot(d.online)}<b>${esc(d.number)}</b>` },
      { id: 'Name', label: 'Name', w: 'minmax(150px,1.2fr)', val: (d) => d.name },
      { id: 'Dept', label: 'Department', w: 'minmax(110px,.8fr)', val: deptNames },
      { id: 'Model', label: 'Phone', w: 'minmax(130px,1fr)', val: (d) => d.model, title: (d) => d.agent || d.model },
      // From here on, the line of a router has its address, the number of phones and Connection information (see render)
      { id: 'Ip', label: 'Local IP', w: 'minmax(130px,.7fr)', val: (d) => d.ip, html: (d) => ipHtml(d.ip), title: (d) => ipTitle(d.ip, d.ipSeen) },
      { id: 'Prov', label: 'Provisioning', w: '120px', val: (d) => provLabel(d.provType), title: (d) => d.provType },
      { id: 'MAC', label: 'MAC address', w: '140px', val: (d) => d.mac },
    ],
  });

  async function load() {
    status('Loading phones...');
    try {
      const [rows, sbcs, infos] = await Promise.all([firstWorking(SIP_DEVICES), firstWorking(SBC_QUERIES).catch(() => []), firstWorking(DEVICE_INFOS).catch(() => null)]);
      const seen = seenDevices(infos || []);
      devices = rows.map((x, i) => { const d = sipDevice(x, i); return { ...d, ...phoneIp(x.Registrar || {}, seen.phones.get(macKey(d.mac))) }; });
      data = routerGroups(devices, sbcs);
      for (const g of data.groups) g.sbcIp = seen.routers.get(g.sbc) || '';
      feats = { registrar: rows.some((x) => x.Registrar), depts: rows.some((x) => Array.isArray(x.DN?.MemberOf)), online: rows.some((x) => typeof x.Online === 'boolean') };
      selected = new Set([...selected].filter((k) => movable().some((d) => d.key === k)));
      kit.fill('dept', deptOptions(devices));
      kit.able('dept', feats.depts);
      kit.able('online', feats.online);
      kit.note(rows.length && !feats.registrar ? 'This 3CX version did not return the details of the phones (Registrar), so it is not known which phones are behind a router.'
        : !infos && devices.some((d) => !d.ip) ? '3CX did not give the detected phones (DeviceInfos), so the local IP of phones behind a router may be missing.' : '');
      render();
      const behind = data.groups.reduce((n, g) => n + g.phones.length, 0), known = data.groups.filter((g) => sbcUp(g.info) !== null);
      const down = known.filter((g) => !sbcUp(g.info)).length;
      status(`${plural(data.groups.length, 'router')}${known.length ? ` (${down ? `${down} not connected` : 'all connected'})` : ''} with ${plural(behind, 'phone')} behind them. ` +
        `${plural(data.rest.length, 'phone')} not behind a router.`);
      return '';
    } catch (e) {
      status('Error: ' + errorText(e));
      return errorText(e);
    }
  }

  function render() {
    const match = kit.matcher($('search').value), q = $('search').value.trim();
    const dept = $('dept').value, online = $('online').value, onlySel = $('filter').value === 'sel';
    // Hidden phones can't stay ticked: phones not behind a router are only shown with "Also phones not behind a router"
    if ($('show').value !== 'all') data.rest.forEach((d) => selected.delete(d.key));
    const hit = (d) => match(d.number, () => text(d));
    const keep = (d) => (!dept || d.depts.some((g) => g.id === dept)) && (!online || d.online === (online === 'on')) && (!onlySel || selected.has(d.key));
    const list = [...data.groups];
    if ($('show').value === 'all' && data.rest.length) list.push({ key: '', label: 'Not behind a router', routers: [], phones: data.rest, rest: true });
    const groups = [];
    shownRouters = 0;
    for (const g of list) {
      // Searching for a router shows all its phones; otherwise only the phones that match
      const groupHit = !q || (!g.rest && (g.routers.some(hit) || match('', () => `${g.label} ${routerIp(g)}`)));
      const rows = g.phones.filter((d) => keep(d) && (groupHit || hit(d)));
      if (!rows.length && !(groupHit && !dept && !online && !onlySel)) continue;
      if (!g.rest) shownRouters++;
      const router = g.routers.map((r) => `${onlineDot(r.online)}<b>${esc(r.number)}</b> ${esc(r.name)} · ${esc(r.model)} · ${esc(r.mac)}`).join('; ');
      const about = g.rest ? '' : router ? `Router phone: ${router}`
        : '<span class="tx-faint">No phone in the list is this router: an SBC, or a router phone that could not be matched</span>';
      const on = g.phones.filter((d) => d.online === true).length, up = sbcUp(g.info), ip = g.rest ? '' : routerIp(g);
      const state = up === null ? '' : `<span class="tx-badge ${up ? 'new' : 'rem'}" title="${esc(sbcSummary(g.info))}">${up ? 'connected' : 'not connected'}</span>`;
      groups.push({ key: g.key, rows, empty: g.phones.length ? 'No phones match the filters.' : 'No phones behind this router.',
        html: `<b>${esc(g.label)}</b>${state}<span class="tx-gr">${about}</span>`,
        cell: { id: 'Ip', html: `<span${ip ? ` title="${esc(`Router: ${ipTitle(ip)}`)}"` : ''}>${ipHtml(ip)}</span><span class="sp"></span>
          <span class="tx-gn tx-fit">${plural(g.phones.length, 'phone')}${feats.online ? `, ${on} online` : ''}${rows.length < g.phones.length ? ` · ${rows.length} shown` : ''}</span>
          ${g.info ? `<button class="tx-b" data-conn="${esc(g.key)}">Connection information</button>` : ''}` } });
    }
    L.draw(groups.flatMap((g) => g.rows), devices.length, groups);
  }

  // --- Connection information of a router: read again, so it is the state now ---
  $('list').addEventListener('click', (e) => {
    const b = e.target.closest('[data-conn]');
    if (b && !kit.busy) showConnection(data.groups.find((g) => g.key === b.dataset.conn));
  });
  async function showConnection(g) {
    if (!g?.info) return;
    status(`Reading ${g.label}...`);
    let s = g.info, problem = '';
    try { s = { ...g.info, ...stripOdata(await api(sbcPath(g.info.Name))) }; } catch (e) { problem = errorText(e); }
    status('');
    const c = s.Connection || {}, up = sbcUp(s), has = (v) => v != null && v !== '';
    const rows = [
      ['Status', up === true ? 'Connected' : up === false ? 'Not connected' : 'Not known'],
      ['Connected for', up ? durationText(c.ElapsedTime) : ''],
      ['Latency', has(c.Latency) ? `${c.Latency} ms` : ''],
      ['Registered phones', c.RegisteredPhones],
      ['Calls now', c.Calls],
      ['CPU', c.Cpu], ['Memory', c.Memory], ['Disk', c.Disk],
      ['UDP', typeof c.UdpActive === 'boolean' ? (c.UdpActive ? 'Active' : 'Not active') : ''],
      ['Public IP', s.PublicIP], ['Local IP', routerIp({ ...g, info: s })], ['Version', s.Version],
      ['Router phone', g.routers.map((r) => `${r.number} ${r.name} · ${r.model} · ${r.mac}`).join('\n')],
      ['Name in 3CX', s.Name],
      ['Provisioning link', s.ProvisionLink, 'copy'],
      ['Authentication key', s.Password, 'secret'],
    ].filter(([, v]) => has(v));
    const plain = rows.filter(([, , how]) => how !== 'secret');
    const html = (problem ? `<div class="tx-dnote tx-warn">⚠ 3CX did not answer just now (${esc(problem)}), so these are the values from when the list was loaded.</div>` : '') +
      `<dl class="tx-kv">${rows.map(([k, v, how], i) => `<dt>${esc(k)}</dt><dd data-v="${i}">${how === 'secret' ? '••••••••' : esc(v)}</dd>` +
        `<div>${how === 'secret' ? `<button class="tx-b" data-show="${i}">Show</button>` : ''}${how ? `<button class="tx-b" data-copy="${i}">Copy</button>` : ''}</div>`).join('')}</dl>` +
      (rows.some(([, , how]) => how === 'secret') ? '<div class="tx-dnote tx-muted">The authentication key and the provisioning link connect a router to this PBX: share them only with whoever sets up the router.</div>' : '');
    await openDialog({
      title: `Connection information: ${g.label}`, html,
      buttons: [{ label: 'Copy all', run: async (b) => { b.textContent = (await copyText(plain.map(([k, v]) => `${k}: ${v}`).join('\n'))) ? 'Copied (without the key)' : 'Copying failed'; } },
        { gap: true }, { label: 'Close', value: true, cls: 'tx-primary', focus: true }],
      wire: (el) => el.addEventListener('click', async (e) => {
        const show = e.target.closest('[data-show]'), copy = e.target.closest('[data-copy]');
        if (show) {
          const dd = el.querySelector(`[data-v="${show.dataset.show}"]`), hidden = show.textContent === 'Show';
          dd.textContent = hidden ? rows[show.dataset.show][1] : '••••••••';
          show.textContent = hidden ? 'Hide' : 'Show';
        } else if (copy) copy.textContent = (await copyText(String(rows[copy.dataset.copy][1]))) ? 'Copied' : 'Copying failed';
      }),
    });
  }

  // --- Move phones to another router ---
  $('move').onclick = () => {
    const sel = selPhones();
    if (!sel.length || kit.busy) return;
    const targets = data.groups.filter((g) => g.sbc); // routers whose SbcName is known
    const behind = (g) => sel.filter((d) => behindRouter(d) && d.sbcName === g.sbc).length;
    const none = sel.filter((d) => !behindRouter(d)).length;
    const P = kit.panel(`
      <div class="tx-panel-h">Move ${plural(sel.length, 'phone')} to ${none === sel.length ? 'a' : 'another'} router</div>
      <div class="tx-prow"><label>New router
        <select data-p="target" class="tx-wide">${targets.map((g) => `<option value="${esc(g.sbc)}">${esc(g.label)}${g.routers[0] ? ` – ${esc(g.routers[0].name)}` : ''}${!behind(g) ? '' : behind(g) === sel.length ? (sel.length === 1 ? ' (its router now)' : ' (their router now)') : ' (router of some of them now)'}</option>`).join('')
          || '<option value="">No router with a known name</option>'}</select></label></div>
      ${none ? `<div class="tx-muted" style="margin-bottom:8px">${none === sel.length ? (none === 1 ? 'This phone is' : 'These phones are') : `${plural(none, 'phone')} of them ${none === 1 ? 'is' : 'are'}`} not behind a router now: ${none === 1 ? 'its' : 'their'} provisioning method changes to 3CX SBC (the router).</div>` : ''}
      <label class="tx-inline"><input type="checkbox" data-p="reprov"> Reprovision the phones afterwards, so they use the new router right away. Phones may restart, which ends calls in progress.</label>
      <div class="tx-muted" style="margin-top:8px">A phone reaches 3CX through the router phone on its own network, so move phones only to the router of the network they are on.</div>
      <div class="tx-prow" style="margin:12px 0 0"><button data-p="go" class="tx-primary" ${targets.length ? '' : 'disabled'}>Move</button><button data-p="cancel">Cancel</button></div>`);
    const other = targets.find((g) => !behind(g));
    if (other) P('target').value = other.sbc;
    P('cancel').onclick = kit.hidePanel;
    P('go').onclick = () => move(sel, targets.find((g) => g.sbc === P('target').value), P('reprov').checked);
  };

  async function move(sel, tg, reprov) {
    if (!tg) return;
    // One entry per phone; ids: the extensions it has a row for, the selected one first
    const todo = [...new Map(sel.map((d) => [macKey(d.mac) || d.key, d])).values()].map((d) => ({
      ...d, ids: [...new Set([d.userId, ...devices.filter((x) => macKey(x.mac) && macKey(x.mac) === macKey(d.mac)).map((x) => x.userId)])].filter((x) => x != null),
    }));
    const already = todo.filter((d) => behindRouter(d) && d.sbcName === tg.sbc), go = todo.filter((d) => !already.includes(d));
    const unrouted = go.filter((d) => !behindRouter(d)).length; // not behind a router yet
    if (!go.length) return tell('Nothing to do', `${already.length === 1 ? 'This phone is' : 'These phones are'} already behind ${tg.label}.`);
    if (!(await preview({
      title: `Move ${plural(go.length, 'phone')} to ${tg.label}`,
      note: already.length ? `${plural(already.length, 'phone')} already behind it ${already.length === 1 ? 'is' : 'are'} left as ${already.length === 1 ? 'it is' : 'they are'}.` : '',
      warn: [
        unrouted && `${unrouted === go.length ? (unrouted === 1 ? 'This phone is' : 'These phones are') : `${plural(unrouted, 'phone')} ${unrouted === 1 ? 'is' : 'are'}`} not behind a router now: the provisioning method changes to 3CX SBC. ${unrouted === 1 ? 'It' : 'They'} must be on the network of ${tg.label}.`,
        reprov && 'Afterwards the phones are reprovisioned. Some restart, which ends calls in progress.',
      ],
      head: ['Number', 'Name', 'Phone', 'MAC address', 'Now', 'New'], rows: go.map((d) => [d.number, d.name, d.model, d.mac, whereNow(d), tg.label]), action: 'Move', file: 'router-phones',
    }))) return;
    // Writes the new router into the phone settings of the user it belongs to
    const moveOne = async (d, undo) => {
      let target, set;
      for (const id of d.ids) { // a phone with lines for several extensions is in the phone list of one of them
        target = phoneSettings(id, { MacAddress: d.mac });
        try { set = await target.read(); break; } catch (e) { if (/ -> /.test(e.message)) throw e; }
      }
      if (!set) throw new Error(`not found among the phones of ${d.ids.length > 1 ? 'its extensions' : 'extension ' + d.number} in 3CX`);
      if (!Object.keys(set).length) throw new Error('3CX did not return the settings of this phone, so it was left alone');
      if (set.IsSBC === true) throw new Error('this phone is a router phone itself (Settings.IsSBC), so it was left alone');
      // A phone that was not behind a router (LocalLan, for example) is provisioned through the router from now on.
      // 3CX may leave out an empty SbcName or ProvisionType: then the Registrar of SipDevices tells what the phone is.
      const prov = 'ProvisionType' in set ? set.ProvisionType : d.provType || null;
      const sent = { SbcName: tg.sbc, ...(isSbcProv(prov) ? {} : { ProvisionType: 'SBC' }) };
      const r = await writeFields({
        undo, key: d.key, label: phoneText(d), rows: [['Router', tg.label, whereNow(d)]], target, sent, was: { ...set, SbcName: set.SbcName ?? '', ProvisionType: prov },
        name: (k) => (k === 'SbcName' ? 'the new router' : `the provisioning method (still "${provLabel(prov) || 'empty'}", so the phone does not use the router)`),
      });
      if (r.state) return r;
      if (!reprov) return { text: 'the phone uses it after it is provisioned again' };
      try { await api('/Users/Pbx.ReprovisionPhone', { method: 'POST', body: JSON.stringify({ mac: target.mac() || d.mac }) }); } catch (e) { return { state: 'warn', text: `moved, but the reprovision failed: ${errorText(e)}` }; }
      return { text: 'moved and reprovisioned' };
    };
    await kit.batch({
      title: `Move to ${tg.label}`, undoNote: 'The phones use their old router after they are provisioned again: use Reprovision in Phone settings.',
      items: go, noun: 'phone', verb: 'Moving', done: `now ${go.length === 1 ? 'has' : 'have'} ${tg.label} as ${go.length === 1 ? 'its' : 'their'} router in 3CX`, rest: 'The others stay selected.',
      label: phoneText, key: (d) => d.key, fn: moveOne,
      // The phones that moved are done, on every row they have; the others stay selected
      after: (results) => {
        const done = new Set(results.filter((r) => r.state === 'ok').map((r) => macKey(r.item.mac)));
        selected = new Set([...selected].filter((k) => !done.has(macKey(devices.find((d) => d.key === k)?.mac))));
      },
      more: (results) => {
        const ok = results.filter((r) => r.state === 'ok'), late = ok.filter((r) => !devices.some((d) => macKey(d.mac) === macKey(r.item.mac) && d.sbcName === tg.sbc)).length;
        const switched = ok.filter((r) => !behindRouter(r.item)).length;
        return [switched && `For ${plural(switched, 'phone')} that ${switched === 1 ? 'was' : 'were'} not behind a router, the provisioning method is now 3CX SBC.`,
          ok.length && !reprov && 'The phones use it after they are provisioned again: use Reprovision in Phone settings to do that now.',
          late && `${plural(late, 'phone')} still ${late === 1 ? 'shows' : 'show'} in the old place in the list. Reload later.`].filter(Boolean).join('\n');
      },
    });
  }

  $('none').onclick = () => { selected.clear(); kit.hidePanel(); render(); };
  $('expand').onclick = () => L.fold(false);
  $('collapse').onclick = () => L.fold(true);
  load();
  return kit.handle();
}
