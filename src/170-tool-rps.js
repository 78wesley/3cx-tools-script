// =====================================================================
// Tool: Phone RPS (register phones again with the RPS server of their maker)
// =====================================================================
// With RPS, 3CX registers a phone's MAC address with the redirection server of its maker (such as Yealink RPS),
// so a phone that starts without a configuration, new or after a factory reset, is sent to this PBX for its
// provisioning link. That entry expires (Registrar.RpsExpirationUTC). POST Users(<id>)/Pbx.ResendRps {mac}
// registers the phone again, as the 3CX console does. SipDevices has a row per phone and extension, and
// RpsCapable says whether 3CX can use RPS for the phone. <id> is the extension's DN.Id, which is the user's Id.
// The RPS server refuses requests that come too fast ("too many requests"), so the tool waits between requests.
const SIP_DEVICES = ((base, dept) => [
  `${base}&$select=Id,Online,Registrar&$expand=DN($select=Id,Number,Name;$expand=${dept})`,
  `${base}&$select=Id,Online,Registrar&$expand=DN($expand=${dept})`,
  `${base}&$expand=DN($expand=${dept})`, // what the 3CX console asks for
  `${base}&$expand=DN`,
])("/SipDevices?$filter=DN/Type eq 'Extension'&$orderby=DN/Number", 'MemberOf($filter=IsPrimary eq true)');
const RPS_SOON = 7; // days: an entry that expires sooner is marked
const DAY = 864e5;
const RPS_WAITS = [[0, 'None'], [1, '1 s'], [2, '2 s'], [5, '5 s'], [10, '10 s'], [15, '15 s'], [30, '30 s'], [60, '1 min'], [120, '2 min']];
const RPS_WAIT_KEY = 'tx-rps-wait'; // the last choice, per PBX like the theme
const RPS_WAIT_DEFAULT = '5';
// Only the reply after " -> " counts: the path holds ids that could look like 429
const tooManyRequests = (error) => /\b429\b|too many requests|rate.?limit/i.test(String(error).split(' -> ').slice(1).join(' -> '));

// The address of a phone on its own network. 3CX gives IpAddress, and InterfaceLink to the web page of the phone. For a
// phone that 3CX sees from outside, IpAddress may be a public address: then a private one in the link is the better answer.
const isPrivateIp = (ip) => /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.|f[cd][0-9a-f]{2}:|fe80:)/i.test(ip);
function phoneIp(r) {
  const found = [r.IpAddress, r.InterfaceLink].map((v) => /\b\d{1,3}(?:\.\d{1,3}){3}\b/.exec(v || '')?.[0]).filter((ip) => ip && !/^(127\.|0\.)/.test(ip));
  const v6 = String(r.IpAddress || '').trim();
  return found.find(isPrivateIp) || found[0] || (/^[0-9a-f]*:[0-9a-f:]*:[0-9a-f:.]*$/i.test(v6) && !/^::1?$/.test(v6) ? v6 : '');
}
function sipDevice(x, i) {
  const r = x.Registrar || {}, dn = x.DN || {};
  const sbc = r.SbcDisplayName || r.SbcName;
  const t = Date.parse(r.RpsExpirationUTC || '');
  return {
    key: String(x.Id ?? r.Id ?? 'i' + i),
    userId: dn.Id,
    number: String(dn.Number ?? ''),
    name: dn.Name || '',
    depts: (dn.MemberOf || []).filter((g) => g.IsPrimary !== false && g.Name && !isHiddenDept(g.Name))
      .map((g) => ({ id: String(g.GroupID ?? g.Name), name: g.Name })),
    model: [r.Vendor, r.Model].filter(Boolean).join(' ') || r.UserAgent || 'Phone',
    agent: r.UserAgent || '',
    mac: String(r.MAC || ''),
    ip: phoneIp(r),
    online: x.Online,
    prov: r.ProvType === 'SBC' && sbc ? `SBC: ${sbc}` : r.ProvType || '',
    provType: r.ProvType || '',
    sbcName: r.SbcName || '',
    sbcLabel: sbc || '',
    router: r.IsRouter === true,
    capable: r.RpsCapable === true,
    expires: t > Date.UTC(2000, 0, 1) ? t : null, // earlier is an empty date (.NET writes 0001-01-01)
    sipId: x.Id,
    fwVersion: r.FirmwareVersion || '',
    fwOutdated: r.FirmwareOutdated === true,
    fwLatest: r.FirmwareLatestId == null ? '' : String(r.FirmwareLatestId),
    dect: r.IsDectDevice === true,
  };
}
const rpsSendable = (d) => d.capable && !!d.mac && d.userId != null;

// The wait between phones of a tool (a select in its foot), kept per PBX. pause(label) counts down; the choice is read
// at the start of each wait, so a change during a run counts from the next one.
const WAIT_FIELD = (title) => `<label class="tx-wait" title="${title} You can change this while it runs.">Wait between phones
        <select data-r="wait">${RPS_WAITS.map(([s, t]) => `<option value="${s}">${t}</option>`).join('')}</select>
      </label>`;
function phoneWait(kit, storageKey, standard) {
  const el = kit.$('wait');
  el.value = lsGet(storageKey, standard);
  if (el.selectedIndex < 0) el.value = standard;
  el.onchange = () => lsSet(storageKey, el.value);
  const seconds = () => Number(el.value) || 0;
  const duration = (s) => (s < 90 ? `${s} seconds` : `${Math.round(s / 60)} minutes`);
  return {
    note: (phones) => (seconds() && phones > 1 ? ` With ${el.selectedOptions[0].textContent} between phones this takes at least ${duration((phones - 1) * seconds())}. You can stop it at any time.` : ''),
    async pause(label) {
      for (let left = seconds(); left > 0 && !kit.stopping; left--) {
        kit.status(label(left));
        await new Promise((r) => setTimeout(r, 1000));
      }
    },
  };
}
const isoDay = (t) => { const d = new Date(t); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };

function mountRps(root, ctx) {
  const kit = toolKit(root, ctx, {
    ticks: true, filters: ['search', 'dept', 'model', 'online', 'rps', 'filter'],
    top: `${SEARCH_FILTER('number, name, model, MAC')}${DEPT_FILTER}
      <label>Model<select data-r="model" style="max-width:220px"><option value="">All models</option></select></label>
      <label>Online
        <select data-r="online"><option value="">Any</option><option value="on">Online</option><option value="off">Offline</option></select>
      </label>
      <label>RPS
        <select data-r="rps">
          <option value="">All phones</option>
          <option value="capable" selected>RPS capable</option>
          <option value="expired">Expired or no date</option>
          <option value="soon">Expired or within ${RPS_SOON} days</option>
          <option value="no">Not RPS capable</option>
        </select>
      </label>${SHOW_FILTER()}`,
    foot: `${WAIT_FIELD('The RPS server refuses requests that come too fast.')}<button data-r="send" class="tx-primary">Resend RPS</button>`,
    render: () => render(), load, buttons: () => {
      const n = selPhones().length;
      $('send').textContent = n ? `Resend RPS for ${plural(n, 'phone')}` : 'Resend RPS';
      $('send').disabled = !n;
    },
  });
  const { $, status } = kit;
  const wait = phoneWait(kit, RPS_WAIT_KEY, RPS_WAIT_DEFAULT);
  let devices = [];         // one row per phone and extension, from sipDevice
  let selected = new Set(); // device keys
  let results = new Map();  // MAC -> '' when 3CX accepted the last Resend RPS, else the error

  const phoneCount = (list) => new Set(list.map((d) => d.mac || d.key)).size;
  // The selected phones, one per MAC. A phone with lines for several extensions has a row for each; ids lists those
  // extensions, so when 3CX refuses the request for one of them, Resend RPS tries the next.
  const selPhones = () => {
    const rows = new Map(); // MAC -> rows of that phone
    for (const d of devices) if (rpsSendable(d)) rows.set(d.mac, [...(rows.get(d.mac) || []), d]);
    return [...new Set(devices.filter((d) => selected.has(d.key) && rpsSendable(d)).map((d) => d.mac))]
      .map((mac) => ({ ...rows.get(mac)[0], ids: [...new Set(rows.get(mac).map((d) => d.userId))] }));
  };

  const left = (d) => (d.expires - Date.now()) / DAY;
  const expiry = (d) => (!d.capable ? 'Not RPS capable' : d.expires == null ? 'No date'
    : `${isoDay(d.expires)} (${left(d) < 0 ? 'expired' : left(d) < 1 ? '< 1 day' : plural(Math.floor(left(d)), 'day')})`);
  const result = (d) => { const r = rpsSendable(d) ? results.get(d.mac) : undefined; return r === undefined ? '' : r ? 'failed' : 'sent'; };
  const L = kit.list({
    selected: () => selected, key: (d) => d.key, can: rpsSendable,
    why: (d) => (!d.capable ? '3CX cannot use RPS for this phone' : !d.mac ? 'No MAC address in 3CX' : 'No extension'),
    empty: () => (devices.length ? 'No phones match the filters.' : 'No phones found.'),
    cols: [
      { id: 'Number', label: 'Number', w: '80px', val: (d) => d.number, html: (d) => `${onlineDot(d.online)}<b>${esc(d.number)}</b>` },
      { id: 'Name', label: 'Name', w: 'minmax(130px,1fr)', val: (d) => d.name },
      { id: 'Dept', label: 'Department', w: 'minmax(110px,.8fr)', val: deptNames },
      { id: 'Model', label: 'Phone', w: 'minmax(120px,.8fr)', val: (d) => d.model, title: (d) => d.agent || d.model },
      { id: 'MAC', label: 'MAC address', w: '125px', val: (d) => d.mac },
      { id: 'Prov', label: 'Provisioning', w: 'minmax(90px,.7fr)', val: (d) => d.prov },
      // No date first, phones without RPS last
      { id: 'Expiry', label: 'RPS expires', w: '170px', val: (d) => (d.capable ? d.expires ?? -Infinity : null), text: expiry,
        cls: (d) => (!d.capable ? 'tx-faint' : d.expires == null ? 'tx-warn' : left(d) < 0 ? 'tx-no' : left(d) < RPS_SOON ? 'tx-warn' : ''),
        title: (d) => (!d.capable ? '' : d.expires == null ? '3CX has no RPS expiry date for this phone' : `${left(d) < 0 ? 'Expired' : 'Expires'} ${new Date(d.expires).toLocaleString()}`) },
      { id: 'Result', label: 'Result', w: '76px', val: result, title: (d) => (result(d) === 'failed' ? results.get(d.mac) : result(d) ? '3CX accepted the RPS request' : ''),
        html: (d) => (result(d) ? `<span class="tx-badge ${result(d) === 'sent' ? 'new' : 'rem'}">${result(d)}</span>` : '') },
    ],
  });

  // Read the phones from 3CX and show them; throws when 3CX can't be read
  async function refresh() {
    const data = await firstWorking(SIP_DEVICES);
    devices = data.map(sipDevice);
    const feats = { registrar: data.some((x) => x.Registrar), depts: data.some((x) => Array.isArray(x.DN?.MemberOf)), online: data.some((x) => typeof x.Online === 'boolean') };
    selected = new Set([...selected].filter((k) => devices.some((d) => d.key === k && rpsSendable(d))));
    kit.fill('dept', deptOptions(devices));
    kit.fill('model', options([...new Set(devices.map((d) => d.model))].sort(cmp).map((m) => [m, m]), 'All models'));
    kit.able('dept', feats.depts);
    kit.able('online', feats.online);
    kit.note(data.length && !feats.registrar ? 'This 3CX version did not return the details of the phones (Registrar), so RPS cannot be used from here.' : '');
    render();
  }

  async function load(fresh = false) {
    if (fresh) results = new Map();
    status('Loading phones...');
    try {
      await refresh();
      status(`${plural(phoneCount(devices), 'phone')}, ${phoneCount(devices.filter(rpsSendable))} with RPS. Tick phones and click Resend RPS.`);
      return '';
    } catch (e) {
      status('Error: ' + errorText(e));
      return errorText(e);
    }
  }

  function render() {
    const match = kit.matcher($('search').value), now = Date.now();
    const dept = $('dept').value, model = $('model').value, online = $('online').value, rps = $('rps').value, f = $('filter').value;
    const due = (d, days) => d.capable && (d.expires == null || d.expires < now + days * DAY);
    L.draw(devices.filter((d) => {
      if (!match(d.number, () => [d.number, d.name, deptNames(d), d.model, d.agent, d.mac, d.prov].join(' '))) return false;
      if (dept && !d.depts.some((g) => g.id === dept)) return false;
      if (model && d.model !== model) return false;
      if (online && d.online !== (online === 'on')) return false;
      if (rps === 'capable' && !d.capable) return false;
      if (rps === 'no' && d.capable) return false;
      if (rps === 'expired' && !due(d, 0)) return false;
      if (rps === 'soon' && !due(d, RPS_SOON)) return false;
      return f !== 'sel' || selected.has(d.key);
    }), devices.length);
  }

  // --- Resend RPS: one request per phone with a wait in between, then read the list again and report what 3CX shows ---
  $('send').onclick = async () => {
    const todo = selPhones();
    if (!todo.length || kit.busy) return;
    if (!(await preview({
      title: `Resend RPS for ${plural(todo.length, 'phone')}`,
      note: '3CX registers each phone again with the RPS server of its maker, so the phone finds this PBX when it starts without a configuration (new, or after a factory reset).' + wait.note(todo.length),
      head: ['Number', 'Name', 'Phone', 'MAC address', 'RPS expires'], rows: todo.map((d) => [d.number, d.name, d.model, d.mac, expiry(d)]), action: 'Resend RPS', file: 'rps',
    }))) return;
    const before = new Map(todo.map((d) => [d.mac, d.expires ?? -Infinity]));
    results = new Map();
    kit.begin();
    let requests = 0, failed = 0, limited = 0;
    for (let i = 0; i < todo.length && !kit.stopping; i++) {
      const d = todo[i], what = `phone ${i + 1}/${todo.length}: ${d.number} ${d.model} (${d.mac})`;
      const tally = failed ? ` · ${failed} failed${limited ? `, ${limited} with too many requests` : ''}` : '';
      let error = null; // null: not sent
      for (const id of d.ids) {
        // A wait before every request but the first, also before trying the phone's next extension
        if (requests++) await wait.pause((s) => `Waiting ${s} s before ${what}${tally}`);
        if (kit.stopping) break;
        status(`Sending ${what}${tally}`);
        try { await api(`/Users(${id})/Pbx.ResendRps`, { method: 'POST', body: JSON.stringify({ mac: d.mac }) }); error = ''; break; }
        catch (e) { error = e.message; if (tooManyRequests(error)) break; } // another extension won't help against that
      }
      if (error === null) break; // stopped before this phone
      results.set(d.mac, error && errorText(error));
      if (error) { failed++; if (tooManyRequests(error)) limited++; }
      render(); // the Result column follows the run
    }
    const stopped = kit.stopping;
    if (kit.closed) return;
    // The phones 3CX did not accept, or that were not sent, stay selected, so Resend RPS goes on with those
    selected = new Set([...selected].filter((k) => results.get(devices.find((d) => d.key === k)?.mac) !== ''));
    status('Checking...');
    let readError = '';
    try { await refresh(); } catch (e) { readError = errorText(e); }
    kit.end();
    const ok = todo.filter((d) => results.get(d.mac) === '');
    const bad = todo.filter((d) => results.get(d.mac));
    const notSent = todo.length - ok.length - bad.length;
    // Report what 3CX now returns, not what was sent
    const expires = (d) => devices.find((x) => x.mac === d.mac)?.expires ?? null;
    const isLater = (d) => (expires(d) ?? -Infinity) > before.get(d.mac);
    const later = ok.filter(isLater).length;
    status((stopped ? 'Stopped. ' : '') + `3CX accepted the RPS request for ${ok.length} of ${plural(todo.length, 'phone')}.` +
      (readError ? `\nThe list could not be read again (${readError}): Reload to see the new expiry dates.`
        : ok.length ? ` ${later} of them now ${later === 1 ? 'has' : 'have'} a later expiry date in 3CX${later < ok.length ? ', the others show no change' : ''}.` : '') +
      (bad.length || notSent ? `\n${[bad.length && `${bad.length} failed`, notSent && `${notSent} not sent`].filter(Boolean).join(' and ')}: ` +
        `${bad.length + notSent === 1 ? 'it stays' : 'they stay'} selected, so Resend RPS tries again.` : '') +
      (limited ? `\n"Too many requests" for ${plural(limited, 'phone')}: choose a longer wait between phones.` : ''));
    kit.showResults(todo.map((d) => ({
      key: d.key, label: `${d.number} ${d.name}, ${d.model} (${d.mac})`, state: results.get(d.mac) === undefined ? 'skip' : results.get(d.mac) ? 'fail' : 'ok',
      text: results.get(d.mac) === undefined ? 'not sent' : results.get(d.mac) || (readError ? 'accepted' : isLater(d) ? `RPS entry now until ${isoDay(expires(d))}` : 'accepted, the expiry date did not change'),
    })));
  };

  load();
  return kit.handle();
}
