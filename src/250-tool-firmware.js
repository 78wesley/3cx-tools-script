// =====================================================================
// Tool: Phone firmware (see which phones have a firmware update, and upgrade many at once)
// =====================================================================
// SipDevices.Registrar has FirmwareVersion, FirmwareOutdated and FirmwareLatestId (an Id in Firmwares).
// Upgrading is POST SipDevices/Pbx.BulkUpdateFirmware { ids: [SipDevice Id] }, the console's Upgrade firmware.
// The tool sends one phone per request with a wait in between: each phone downloads the firmware from the PBX
// and restarts, and many at once load the PBX and its connection.
const FW_DEVICES = [
  "/SipDevices?$filter=DN/Type eq 'Extension'&$orderby=DN/Number&$select=Id,Online,AssignedFirmware,Registrar&$expand=DN($select=Id,Number,Name;$expand=MemberOf($filter=IsPrimary eq true))",
  ...SIP_DEVICES,
];
const FW_WAIT_KEY = 'tx-fw-wait';
const FW_WAIT_DEFAULT = '10';
const fwSendable = (d) => d.fwOutdated && d.sipId != null && !d.dect;

function mountFirmware(root, ctx) {
  const kit = toolKit(root, ctx, {
    ticks: true, filters: ['search', 'dept', 'model', 'online', 'fw', 'filter'],
    top: `${SEARCH_FILTER('number, name, model, MAC, version')}${DEPT_FILTER}
      <label>Model<select data-r="model" style="max-width:220px"><option value="">All models</option></select></label>
      <label>Online
        <select data-r="online"><option value="">Any</option><option value="on">Online</option><option value="off">Offline</option></select>
      </label>
      <label>Firmware
        <select data-r="fw"><option value="update" selected>Update available</option><option value="current">Up to date</option><option value="">All phones</option></select>
      </label>${SHOW_FILTER()}`,
    foot: `${WAIT_FIELD('Each phone downloads the firmware from the PBX and restarts.')}<button data-r="send" class="tx-primary">Upgrade firmware</button>`,
    render: () => render(), load: (fresh) => load(fresh),
    buttons: () => {
      const n = selPhones().length;
      $('send').textContent = n ? `Upgrade firmware of ${plural(n, 'phone')}` : 'Upgrade firmware';
      $('send').disabled = !n;
    },
  });
  const { $, status } = kit;
  const wait = phoneWait(kit, FW_WAIT_KEY, FW_WAIT_DEFAULT);
  let devices = [];
  let firmwares = new Map(); // Firmwares Id -> { Version, ... }
  let selected = new Set();  // device keys
  let results = new Map();   // MAC -> '' when 3CX accepted the upgrade, else the error

  const latest = (d) => firmwares.get(d.fwLatest)?.Version || '';
  // One entry per phone (MAC): a phone with lines for several extensions has a row for each
  const selPhones = () => [...new Map(devices.filter((d) => selected.has(d.key) && fwSendable(d)).map((d) => [d.mac || d.key, d])).values()];
  const result = (d) => { const r = results.get(d.mac); return r === undefined ? '' : r ? 'failed' : 'sent'; };
  const phoneText = (d) => `${d.number} ${d.name}, ${d.model} (${d.mac})`;

  const L = kit.list({
    selected: () => selected, key: (d) => d.key, can: fwSendable, csv: 'firmware',
    why: (d) => (d.dect ? '3CX does not upgrade DECT devices' : d.fwOutdated ? 'No SIP device id' : 'No firmware update for this phone'),
    empty: () => (devices.length ? 'No phones match the filters.' : 'No phones found.'),
    cols: [
      { id: 'Number', label: 'Number', w: '80px', val: (d) => d.number, html: (d) => `${onlineDot(d.online)}<b>${esc(d.number)}</b>` },
      { id: 'Name', label: 'Name', w: 'minmax(130px,1fr)', val: (d) => d.name },
      { id: 'Dept', label: 'Department', w: 'minmax(110px,.8fr)', val: deptNames },
      { id: 'Model', label: 'Phone', w: 'minmax(120px,.8fr)', val: (d) => d.model, title: (d) => d.agent || d.model },
      { id: 'MAC', label: 'MAC address', w: '125px', val: (d) => d.mac },
      { id: 'Version', label: 'Firmware', w: 'minmax(110px,.8fr)', val: (d) => d.fwVersion },
      { id: 'Update', label: 'Update', w: 'minmax(120px,.8fr)', val: (d) => (d.fwOutdated ? latest(d) || 'newer available' : d.fwVersion ? 'up to date' : ''),
        cls: (d) => (d.fwOutdated ? 'tx-warn' : d.fwVersion ? 'tx-ok' : '') },
      { id: 'Result', label: 'Result', w: '76px', val: result, title: (d) => (result(d) === 'failed' ? results.get(d.mac) : result(d) ? '3CX accepted the upgrade' : ''),
        html: (d) => (result(d) ? `<span class="tx-badge ${result(d) === 'sent' ? 'new' : 'rem'}">${result(d)}</span>` : '') },
    ],
  });

  async function load(fresh = false) {
    if (fresh) results = new Map();
    status('Loading phones...');
    try {
      const [data, fws] = await Promise.all([firstWorking(FW_DEVICES), getAll('/Firmwares?$select=Id,Vendor,Model,Version,Default').catch(() => [])]);
      devices = data.map(sipDevice);
      firmwares = new Map(fws.map((f) => [String(f.Id), f]));
      selected = new Set([...selected].filter((k) => devices.some((d) => d.key === k && fwSendable(d))));
      kit.fill('dept', deptOptions(devices));
      kit.fill('model', options([...new Set(devices.map((d) => d.model))].sort(cmp).map((m) => [m, m]), 'All models'));
      kit.note(data.length && !data.some((x) => x.Registrar && 'FirmwareOutdated' in x.Registrar) ? 'This 3CX version did not return the firmware of the phones.' : '');
      render();
      const n = new Set(devices.filter(fwSendable).map((d) => d.mac || d.key)).size;
      status(`${plural(new Set(devices.map((d) => d.mac || d.key)).size, 'phone')}, ${n} with a firmware update. Tick phones and click Upgrade firmware.`);
      return '';
    } catch (e) {
      status('Error: ' + errorText(e));
      return errorText(e);
    }
  }

  function render() {
    const match = kit.matcher($('search').value);
    const dept = $('dept').value, model = $('model').value, online = $('online').value, fw = $('fw').value, f = $('filter').value;
    L.draw(devices.filter((d) => {
      if (!match(d.number, () => [d.number, d.name, deptNames(d), d.model, d.agent, d.mac, d.fwVersion, latest(d)].join(' '))) return false;
      if (dept && !d.depts.some((g) => g.id === dept)) return false;
      if (model && d.model !== model) return false;
      if (online && d.online !== (online === 'on')) return false;
      if (fw === 'update' && !d.fwOutdated) return false;
      if (fw === 'current' && (d.fwOutdated || !d.fwVersion)) return false;
      return f !== 'sel' || selected.has(d.key);
    }), devices.length);
  }

  $('send').onclick = async () => {
    const todo = selPhones();
    if (!todo.length || kit.busy) return;
    if (!(await preview({
      title: `Upgrade the firmware of ${plural(todo.length, 'phone')}`,
      note: 'Each phone downloads the firmware from the PBX and restarts to install it. An upgrade cannot be undone from here.' + wait.note(todo.length),
      warn: ['A restart ends calls in progress and takes a few minutes. Best done outside office hours.'],
      head: ['Number', 'Name', 'Phone', 'MAC address', 'Now', 'New'], rows: todo.map((d) => [d.number, d.name, d.model, d.mac, d.fwVersion || '?', latest(d) || 'newer']),
      action: 'Upgrade', file: 'firmware',
    }))) return;
    const before = new Map(todo.map((d) => [d.mac, d.fwVersion]));
    results = new Map();
    kit.begin();
    for (let i = 0; i < todo.length && !kit.stopping; i++) {
      const d = todo[i], what = `phone ${i + 1}/${todo.length}: ${d.number} ${d.model} (${d.mac})`, failed = [...results.values()].filter(Boolean).length;
      if (i) await wait.pause((s) => `Waiting ${s} s before ${what}${failed ? ` · ${failed} failed` : ''}`);
      if (kit.stopping) break;
      status(`Upgrading ${what}`);
      try { await api('/SipDevices/Pbx.BulkUpdateFirmware', { method: 'POST', body: JSON.stringify({ ids: [d.sipId] }) }); results.set(d.mac, ''); }
      catch (e) { results.set(d.mac, errorText(e)); }
      render();
    }
    const stopped = kit.stopping;
    if (kit.closed) return;
    // The phones that were not upgraded stay selected
    selected = new Set([...selected].filter((k) => results.get(devices.find((d) => d.key === k)?.mac) !== ''));
    status('Checking...');
    const problem = await load();
    kit.end();
    const ok = todo.filter((d) => results.get(d.mac) === '');
    const newer = (d) => { const x = devices.find((y) => y.mac === d.mac); return !!x?.fwVersion && x.fwVersion !== before.get(d.mac); };
    status((stopped ? 'Stopped. ' : '') + `3CX accepted the firmware upgrade for ${ok.length} of ${plural(todo.length, 'phone')}.` +
      (ok.length ? ` The phones download it and restart, which takes a few minutes${problem ? '' : `: ${ok.filter(newer).length} already ${ok.filter(newer).length === 1 ? 'shows' : 'show'} a new version`}. Reload later to see the rest.` : '') +
      (problem ? `\nThe list could not be read again (${problem}).` : '') + (ok.length < todo.length ? '\nThe others stay selected.' : ''));
    kit.showResults(todo.map((d) => ({
      key: d.key, label: phoneText(d), state: results.get(d.mac) === undefined ? 'skip' : results.get(d.mac) ? 'fail' : 'ok',
      text: results.get(d.mac) === undefined ? 'not sent' : results.get(d.mac) || (newer(d) ? `now ${devices.find((y) => y.mac === d.mac).fwVersion}` : 'accepted, the phone installs it'),
    })));
  };

  load();
  return kit.handle();
}
