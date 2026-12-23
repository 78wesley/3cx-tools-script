// ==UserScript==
// @name         3CX Tools
// @namespace    https://github.com/78wesley/3cx-tools-script
// @version      3.12.1
// @description  Adds missing admin features to the 3CX V20 console: bulk queue/ring group members, user memberships with login status per queue, copy settings from a template user, BLF key editor and copier, phone settings, bulk firmware upgrade and RPS resend, phones per router phone, queue and ring group settings side by side, DID ranges and routing, office hours and holidays per department, outbound rules manager and tester, health check, audio file usage
// @author       @78wesley
// @license      MIT
// @homepageURL  https://github.com/78wesley/3cx-tools-script
// @supportURL   https://github.com/78wesley/3cx-tools-script/issues
// @updateURL    https://raw.githubusercontent.com/78wesley/3cx-tools-script/master/3cx-tools.user.js
// @downloadURL  https://raw.githubusercontent.com/78wesley/3cx-tools-script/master/3cx-tools.user.js
// @match        https://*/*
// @grant        none
// @run-at       document-idle
// ==/UserScript==

// 3CX Tools
//  - Uses the XAPI (/xapi/v1) with a token from your existing admin console session.
//  - Only activates on the 3CX V20 admin console (#/office/...).
//  - Updates come from GitHub (@updateURL). An update replaces this file, so don't
//    edit "@match" here: limit the hosts in Tampermonkey instead (script → Settings →
//    User matches, e.g. https://pbx.example.com/*, and untick "Original matches").

(function () {
  'use strict';
  if (window.top !== window.self) return; // never inside iframes

  const VERSION = '3.12.1';
  const API = '/xapi/v1';

  // =====================================================================
  // API
  // =====================================================================

  // Token cache: reuse the access token until shortly before it expires.
  // Concurrent callers share one in-flight refresh.
  let tokenCache = { value: null, expires: 0 };
  let tokenPromise = null;

  async function fetchToken() {
    const r = await fetch('/connect/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'client_id=Webclient&grant_type=refresh_token',
      credentials: 'include',
    });
    if (!r.ok) throw new Error('Failed to get token (' + r.status + '). Are you logged in?');
    const j = await r.json();
    const ttl = Number(j.expires_in) || 60; // seconds
    tokenCache = { value: j.access_token, expires: Date.now() + Math.max(ttl - 15, 5) * 1000 };
    return tokenCache.value;
  }

  async function getToken() {
    if (tokenCache.value && Date.now() < tokenCache.expires) return tokenCache.value;
    if (!tokenPromise) tokenPromise = fetchToken().finally(() => { tokenPromise = null; });
    return tokenPromise;
  }

  async function api(path, opts = {}, retried = false) {
    const token = await getToken();
    const r = await fetch(API + path, {
      ...opts,
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json; charset=utf-8', ...(opts.headers || {}) },
    });
    if (r.status === 401 && !retried) { // token rejected: refresh once and retry
      tokenCache = { value: null, expires: 0 };
      return api(path, opts, true);
    }
    const text = await r.text();
    if (!r.ok) throw new Error(`${opts.method || 'GET'} ${path} -> ${r.status}: ${text}`);
    if (!text) return null;
    try { return JSON.parse(text); } catch { return text; }
  }

  // XAPI allows max $top=100 -> page with $skip
  async function getAll(path, pageSize = 100) {
    const sep = path.includes('?') ? '&' : '?';
    const all = [];
    for (let skip = 0; ; skip += pageSize) {
      const j = await api(`${path}${sep}$top=${pageSize}&$skip=${skip}`);
      const page = (j && j.value) || [];
      all.push(...page);
      if (page.length < pageSize) break;
    }
    return all;
  }

  // Try queries in order; fall through on 400/404/501 (unknown field on this 3CX version).
  // The query that worked is remembered, so a rejected one is not sent again until the page is reloaded.
  const workingQuery = new Map();
  async function firstWorking(paths) {
    let last;
    for (let i = workingQuery.get(paths[0]) || 0; i < paths.length; i++) {
      try {
        const data = await getAll(paths[i]);
        workingQuery.set(paths[0], i);
        return data;
      } catch (e) { last = e; if (!/-> (400|404|501)/.test(e.message)) throw e; }
    }
    throw last;
  }

  // Remove OData annotations (@odata.*) recursively
  function stripOdata(o) {
    if (Array.isArray(o)) return o.map(stripOdata);
    if (o && typeof o === 'object') {
      const r = {};
      for (const [k, v] of Object.entries(o)) if (!k.includes('@odata')) r[k] = stripOdata(v);
      return r;
    }
    return o;
  }

  // Internal departments 3CX creates for favorites: filtered out by the server, never useful here
  const NO_FAVORITES = "not startsWith(Name,'___FAVORITES___')";
  const isHiddenDept = (name) => String(name || '').startsWith('___FAVORITES___');

  let deptCache = null;
  async function getDepartments() {
    if (deptCache) return deptCache;
    const data = await getAll(`/Groups?$select=Id,Name&$filter=${NO_FAVORITES}&$orderby=Name`);
    deptCache = data.map((g) => ({ id: g.Id, name: g.Name || '#' + g.Id })).sort((a, b) => cmp(a.name, b.name));
    return deptCache;
  }

  // =====================================================================
  // Web client connection: login status per queue (undocumented)
  // =====================================================================
  // The XAPI only has a user's overall QueueStatus. The 3CX web client gets the status per queue over its own
  // connection: a session from /webclient/api/MyPhone/session, requests as protobuf POSTs to
  // /MyPhone/MPWebService.asmx, and messages as protobuf frames on /ws/webclient. Every message is
  // {1: message id, <message id>: content}. After request 102 the server sends message 211 with all queues the
  // user is an agent or manager of, and then a 211 for every change:
  //   211 {1: 1 = full list / 3 = change, 2: queue*}
  //   queue {2: queue Id, 4: number, 5: {1: 1 = full list / 3 = change, 2: agent*}}
  //   agent {2: user Id, 3: extension, 8: 1 = logged in to this queue, 0 = logged out}
  // Request 132 {1: queue Id, 2: user Id, 3: 1 = log in, 0 = log out} changes one user in one queue, as a queue
  // manager does in the web client Panel; the change comes back as a 211.
  // The ids are the XAPI ids. Found by watching the web client (V20 Update 10); a 3CX update can change it,
  // and then the tool goes on without the status per queue.

  // Minimal protobuf reader: [[field, value]], value is a number (varint) or a Uint8Array (length-delimited)
  function pbFields(b) {
    const out = [];
    let p = 0;
    const varint = () => {
      let r = 0, m = 1, x;
      do { if (p >= b.length) throw new Error('truncated'); x = b[p++]; r += (x & 127) * m; m *= 128; } while (x & 128);
      return r;
    };
    while (p < b.length) {
      const tag = varint(), f = Math.floor(tag / 8), wt = tag % 8;
      if (wt === 0) out.push([f, varint()]);
      else if (wt === 2) { const n = varint(); if (p + n > b.length) throw new Error('truncated'); out.push([f, b.subarray(p, p + n)]); p += n; }
      else if (wt === 1) p += 8;
      else if (wt === 5) p += 4;
      else throw new Error('wire type ' + wt);
    }
    return out;
  }
  const pbGet = (fields, f) => fields.find(([k]) => k === f)?.[1];
  const pbAll = (fields, f) => fields.filter(([k]) => k === f).map(([, v]) => v);
  const pbVarint = (n) => { const o = []; while (n > 127) { o.push((n % 128) | 128); n = Math.floor(n / 128); } o.push(n); return o; };
  const pbRequest = (id, content = []) => new Uint8Array([8, ...pbVarint(id), ...pbVarint(id * 8 + 2), ...pbVarint(content.length), ...content]);

  // Apply a 211 message to state: Map(queue Id -> Map(user Id -> logged in))
  function applyQueueAgents(state, msg) {
    if (pbGet(msg, 1) === 1) state.clear();
    for (const qb of pbAll(msg, 2)) {
      const q = pbFields(qb), qid = pbGet(q, 2);
      if (typeof qid !== 'number') continue;
      if (!state.has(qid)) state.set(qid, new Map());
      const list = pbGet(q, 5);
      if (!(list instanceof Uint8Array)) continue;
      const l = pbFields(list), agents = state.get(qid);
      if (pbGet(l, 1) === 1) agents.clear();
      for (const ab of pbAll(l, 2)) {
        const a = pbFields(ab), uid = pbGet(a, 2), on = pbGet(a, 8);
        if (typeof uid === 'number' && typeof on === 'number') agents.set(uid, on === 1);
      }
    }
  }

  // Opens a web client session for the logged-in user and resolves once the full queue list is in.
  // feed.state stays up to date until feed.close(); onChange runs after each change, onClose if the connection drops.
  // feed.send(bytes) sends a request; feed.waitFor(test, ms) resolves true once test() holds, false after ms.
  async function openQueueFeed({ onChange, onClose }) {
    const token = await getToken();
    const r = await fetch('/webclient/api/MyPhone/session', {
      method: 'POST', credentials: 'include',
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Webclient', version: '3cx-tools', isHuman: true }),
    });
    if (!r.ok) throw new Error(`web client session -> ${r.status}`);
    const { sessionKey, pass } = await r.json();
    if (!sessionKey || !pass) throw new Error('web client session: unexpected reply');

    const feed = { state: new Map(), ready: false, closed: false };
    const ws = new WebSocket(`wss://${location.host}/ws/webclient?sessionId=${encodeURIComponent(sessionKey)}&pass=${encodeURIComponent(pass)}`);
    ws.binaryType = 'arraybuffer';
    const waiters = new Set();
    const settle = (all) => {
      for (const w of [...waiters]) if (all || w.test()) { waiters.delete(w); clearTimeout(w.timer); w.resolve(!all); }
    };
    feed.close = () => { feed.closed = true; settle(true); ws.close(); };
    feed.waitFor = (test, ms) => new Promise((resolve) => {
      if (test()) return resolve(true);
      if (feed.closed) return resolve(false);
      const w = { test, resolve, timer: setTimeout(() => { waiters.delete(w); resolve(false); }, ms) };
      waiters.add(w);
    });
    const post = async (bytes) => {
      const res = await fetch('/MyPhone/MPWebService.asmx', {
        method: 'POST', credentials: 'include', body: bytes,
        headers: { 'Content-Type': 'application/octet-stream', myphonesession: sessionKey, Authorization: 'Bearer ' + (await getToken()) },
      });
      if (!res.ok) throw new Error(`web client request -> ${res.status}`);
    };
    feed.send = post;

    await new Promise((resolve, reject) => {
      const fail = (e) => { clearTimeout(timer); if (!feed.closed) feed.close(); reject(e); };
      const timer = setTimeout(() => fail(new Error('no queue list from the web client connection')), 10000);
      ws.onmessage = (e) => {
        if (typeof e.data === 'string') { if (e.data === 'START') post(pbRequest(102)).catch(fail); return; }
        let msg;
        try {
          const top = pbFields(new Uint8Array(e.data));
          if (pbGet(top, 1) !== 211 || !(pbGet(top, 211) instanceof Uint8Array)) return;
          msg = pbFields(pbGet(top, 211));
          if (!feed.ready && pbGet(msg, 1) !== 1) return; // wait for the full list
          applyQueueAgents(feed.state, msg);
        } catch { return; } // a frame this code can't read: skip it
        if (!feed.ready) { feed.ready = true; clearTimeout(timer); resolve(); } else { settle(false); onChange?.(); }
      };
      ws.onerror = () => fail(new Error('web client connection failed'));
      ws.onclose = () => {
        const unexpected = !feed.closed;
        feed.closed = true;
        settle(true);
        if (!feed.ready) fail(new Error('web client connection closed'));
        else if (unexpected) onClose?.();
      };
    });
    return feed;
  }

  // =====================================================================
  // Helpers
  // =====================================================================
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const pad = (n) => String(n).padStart(2, '0');
  const cmp = (a, b) => String(a).localeCompare(String(b), undefined, { numeric: true });
  const refs = (root) => (name) => root.querySelector(`[data-r="${name}"]`);

  function download(filename, text, type = 'application/json') {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([text], { type }));
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
  }

  // =====================================================================
  // Styles
  // =====================================================================
  // Icons: Feather (MIT)
  const ICONS = {
    pencil: '<path d="M17 3a2.828 2.828 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5L17 3z"/>',
    users: '<path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M23 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/>',
    list: '<line x1="8" y1="6" x2="21" y2="6"/><line x1="8" y1="12" x2="21" y2="12"/><line x1="8" y1="18" x2="21" y2="18"/><line x1="3" y1="6" x2="3.01" y2="6"/><line x1="3" y1="12" x2="3.01" y2="12"/><line x1="3" y1="18" x2="3.01" y2="18"/>',
    out: '<line x1="7" y1="17" x2="17" y2="7"/><polyline points="7 7 17 7 17 17"/>',
    check: '<path d="M22 11.08V12a10 10 0 1 1-5.93-9.14"/><polyline points="22 4 12 14.01 9 11.01"/>',
    calendar: '<rect x="3" y="4" width="18" height="18" rx="2" ry="2"/><line x1="16" y1="2" x2="16" y2="6"/><line x1="8" y1="2" x2="8" y2="6"/><line x1="3" y1="10" x2="21" y2="10"/>',
    grid: '<rect x="3" y="3" width="7" height="7"/><rect x="14" y="3" width="7" height="7"/><rect x="14" y="14" width="7" height="7"/><rect x="3" y="14" width="7" height="7"/>',
    phone: '<path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72 12.84 12.84 0 0 0 .7 2.81 2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45 12.84 12.84 0 0 0 2.81.7A2 2 0 0 1 22 16.92z"/>',
    share: '<circle cx="18" cy="5" r="3"/><circle cx="6" cy="12" r="3"/><circle cx="18" cy="19" r="3"/><line x1="8.59" y1="13.51" x2="15.42" y2="17.49"/><line x1="15.41" y1="6.51" x2="8.59" y2="10.49"/>',
    activity: '<polyline points="22 12 18 12 15 21 9 3 6 12 2 12"/>',
    copy: '<rect x="9" y="9" width="13" height="13" rx="2" ry="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>',
    download: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/>',
    hash: '<line x1="4" y1="9" x2="20" y2="9"/><line x1="4" y1="15" x2="20" y2="15"/><line x1="10" y1="3" x2="8" y2="21"/><line x1="16" y1="3" x2="14" y2="21"/>',
    sliders: '<line x1="4" y1="21" x2="4" y2="14"/><line x1="4" y1="10" x2="4" y2="3"/><line x1="12" y1="21" x2="12" y2="12"/><line x1="12" y1="8" x2="12" y2="3"/><line x1="20" y1="21" x2="20" y2="16"/><line x1="20" y1="12" x2="20" y2="3"/><line x1="1" y1="14" x2="7" y2="14"/><line x1="9" y1="8" x2="15" y2="8"/><line x1="17" y1="16" x2="23" y2="16"/>',
    clock: '<circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/>',
    music: '<path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/>',
    refresh: '<polyline points="23 4 23 10 17 10"/><polyline points="1 20 1 14 7 14"/><path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15"/>',
  };
  const icon = (name, size = 20) => `<svg viewBox="0 0 24 24" width="${size}" height="${size}" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[name]}</svg>`;

  const css = `
    #tx-btn{position:fixed;bottom:14px;right:14px;z-index:99998;width:42px;height:42px;padding:0;border:0;border-radius:50%;
      background:transparent;color:#0596d4;opacity:.3;cursor:pointer;display:flex;align-items:center;justify-content:center;
      transition:opacity .15s,background .15s,box-shadow .15s}
    #tx-btn:hover,#tx-btn:focus-visible{opacity:1;background:rgba(5,150,212,.14);box-shadow:0 2px 10px rgba(0,0,0,.18);outline:none}

    #tx-overlay{
      --tx-accent:#0596d4; --tx-accent-fg:#fff;
      --tx-bg:#fff; --tx-bg-alt:#fafafa; --tx-fg:#222; --tx-muted:#666; --tx-faint:#888;
      --tx-border:#e5e5e5; --tx-border-row:#f0f0f0; --tx-input-bg:#fff; --tx-input-border:#ccc;
      --tx-btn-bg:#f7f7f7; --tx-btn-hover:#eee; --tx-hover:#f3f9fd;
      --tx-add:#e9f7ee; --tx-del:#fdecec; --tx-on:#e3f1fb;
      --tx-member-bg:#e3f1fb; --tx-member-fg:#0577a8; --tx-new-bg:#c9ecd5; --tx-new-fg:#1d7a3d; --tx-rem-bg:#f6caca; --tx-rem-fg:#a32020;
      --tx-warn:#9a6700; --tx-danger:#c62828;
      --tx-shadow:0 10px 40px rgba(0,0,0,.35); --tx-backdrop:rgba(0,0,0,.45);
      color-scheme:light;
    }
    #tx-overlay[data-theme="dark"]{
      --tx-accent:#1a9fdb; --tx-accent-fg:#fff;
      --tx-bg:#1e2227; --tx-bg-alt:#252a30; --tx-fg:#e4e6e9; --tx-muted:#a3a9b1; --tx-faint:#7d848d;
      --tx-border:#353b43; --tx-border-row:#2b3036; --tx-input-bg:#15181c; --tx-input-border:#414852;
      --tx-btn-bg:#2c323a; --tx-btn-hover:#363d46; --tx-hover:#263240;
      --tx-add:#1d3326; --tx-del:#3a2224; --tx-on:#1b2f3d;
      --tx-member-bg:#173547; --tx-member-fg:#6cc4f0; --tx-new-bg:#1f4a2e; --tx-new-fg:#7fdc9c; --tx-rem-bg:#552a2c; --tx-rem-fg:#ff9a9a;
      --tx-warn:#e3b341; --tx-danger:#ff7b72;
      --tx-shadow:0 10px 40px rgba(0,0,0,.7); --tx-backdrop:rgba(0,0,0,.6);
      color-scheme:dark;
    }
    #tx-overlay{position:fixed;inset:0;background:var(--tx-backdrop);z-index:99999;display:none;align-items:center;justify-content:center;font:13px/1.4 system-ui,-apple-system,Segoe UI,Roboto,sans-serif;color:var(--tx-fg)}
    #tx-overlay *{box-sizing:border-box}
    #tx-modal{background:var(--tx-bg);color:var(--tx-fg);width:min(1480px,96vw);height:min(920px,92vh);border-radius:10px;box-shadow:var(--tx-shadow);display:flex;flex-direction:column;overflow:hidden}
    #tx-modal header{display:flex;align-items:center;gap:10px;padding:12px 18px;background:var(--tx-accent);color:var(--tx-accent-fg);flex:none}
    #tx-modal header h2{margin:0;font-size:16px;font-weight:600;flex:1;color:inherit}
    #tx-modal header button{background:rgba(255,255,255,.18);border:1px solid rgba(255,255,255,.35);color:#fff;border-radius:5px;padding:4px 10px;cursor:pointer;font-size:12px}
    #tx-modal header button:hover{background:rgba(255,255,255,.3)}
    #tx-modal header #tx-close{background:none;border:0;font-size:22px;line-height:1;padding:0 4px}
    #tx-body{flex:1;display:flex;flex-direction:column;min-height:0}

    /* Home */
    #tx-modal.home{width:min(820px,94vw);height:auto;max-height:92vh}
    .tx-home{padding:6px 10px 12px;overflow:auto;display:grid;grid-template-columns:repeat(auto-fit,minmax(330px,1fr));gap:0 18px;align-items:start}
    #tx-overlay .tx-home h4{margin:12px 12px 2px;font-size:11px;font-weight:700;letter-spacing:.06em;text-transform:uppercase;color:var(--tx-muted)}
    #tx-overlay .tx-item{display:flex;width:100%;gap:14px;align-items:center;text-align:left;padding:12px;border:0;border-radius:6px;background:none;color:var(--tx-fg);cursor:pointer;font:14px system-ui,sans-serif;margin:0}
    #tx-overlay .tx-item:hover,#tx-overlay .tx-item:focus-visible{background:var(--tx-hover);outline:none}
    .tx-item svg{color:var(--tx-accent);flex:none}

    /* Tool layout */
    .tx-top{display:flex;gap:12px;padding:12px 18px;border-bottom:1px solid var(--tx-border);flex-wrap:wrap;align-items:flex-end;flex:none}
    .tx-top label,.tx-panel label{display:flex;flex-direction:column;gap:4px;font-weight:600;font-size:12px;color:var(--tx-muted)}
    #tx-overlay select,#tx-overlay input[type=text],#tx-overlay input:not([type]),#tx-overlay input[type=number],#tx-overlay textarea{padding:7px 8px;border:1px solid var(--tx-input-border);border-radius:5px;font:13px system-ui,sans-serif;background:var(--tx-input-bg);color:var(--tx-fg);height:auto}
    #tx-overlay select,#tx-overlay input:not([type]),#tx-overlay input[type=number]{height:34px;margin:0}
    #tx-overlay input::placeholder,#tx-overlay textarea::placeholder{color:var(--tx-faint)}
    #tx-overlay select:focus,#tx-overlay input:focus,#tx-overlay textarea:focus{outline:2px solid var(--tx-accent);outline-offset:-1px}
    #tx-overlay select:disabled{opacity:.5}
    .tx-wide{min-width:300px}
    .tx-tools{display:flex;gap:8px;padding:8px 18px;border-bottom:1px solid var(--tx-border);align-items:center;flex-wrap:wrap;flex:none}
    #tx-overlay .tx-top button.tx-b{height:34px}
    #tx-overlay button.tx-b,.tx-tools button,.tx-foot button,.tx-panel button{padding:6px 12px;border:1px solid var(--tx-input-border);background:var(--tx-btn-bg);color:var(--tx-fg);border-radius:5px;cursor:pointer;font:13px system-ui,sans-serif}
    .tx-tools button:hover,.tx-foot button:hover,.tx-panel button:hover{background:var(--tx-btn-hover)}
    #tx-overlay button:disabled{opacity:.5;cursor:default}
    #tx-overlay .tx-primary{background:var(--tx-accent);color:var(--tx-accent-fg);border-color:var(--tx-accent);font-weight:600}
    #tx-overlay .tx-primary:hover{filter:brightness(1.08);background:var(--tx-accent)}
    #tx-overlay .tx-danger{color:var(--tx-danger)}
    #tx-overlay .sp{flex:1}
    #tx-overlay .tx-sep{width:1px;height:20px;background:var(--tx-border)}
    .tx-view{display:flex;flex-direction:column;flex:1;min-height:0}
    .tx-muted{color:var(--tx-muted)}
    .tx-scroll{flex:1;overflow:auto;min-height:0;background:var(--tx-bg)}
    .tx-foot{display:flex;gap:10px;align-items:center;padding:10px 18px;border-top:1px solid var(--tx-border);background:var(--tx-bg-alt);flex:none}
    .tx-status{color:var(--tx-muted);white-space:pre-wrap;max-height:90px;overflow:auto;overflow-wrap:anywhere}
    .tx-note{padding:8px 18px;border-bottom:1px solid var(--tx-border);color:var(--tx-warn);flex:none}

    /* Panel (forms above the list) */
    .tx-panel{padding:12px 18px;border-bottom:1px solid var(--tx-border);background:var(--tx-bg-alt);flex:none;max-height:65%;overflow:auto}
    .tx-panel-h{font-weight:600;margin-bottom:8px}
    .tx-prow{display:flex;gap:12px;flex-wrap:wrap;align-items:flex-end;margin-bottom:10px}
    .tx-panel label.tx-inline{flex-direction:row;align-items:center;gap:6px;font-weight:400;color:var(--tx-fg)}
    .tx-chips{display:flex;flex-wrap:wrap;gap:6px 14px;margin-bottom:10px}
    .tx-chips label{flex-direction:row!important;align-items:center;gap:6px;font-weight:400!important;color:var(--tx-fg)!important}
    .tx-panel textarea{width:100%;font-family:ui-monospace,Consolas,monospace!important;font-size:12px!important}
    .tx-report{white-space:pre-wrap;font:12px ui-monospace,Consolas,monospace;margin:0;color:var(--tx-fg)}
    .tx-report .w{color:var(--tx-warn)}

    /* List grid (CSS grid instead of <table>: the console's own table styles break table layout) */
    .tx-list .tx-r{display:grid!important;grid-template-columns:var(--cols)!important;align-items:center;border-bottom:1px solid var(--tx-border-row);margin:0;float:none;color:var(--tx-fg)}
    .tx-list .tx-r > div{display:block!important;padding:6px 10px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0;float:none;width:auto}
    .tx-list .tx-r > div.tx-wrap{white-space:normal}
    .tx-list .tx-h{position:sticky;top:0;z-index:2;background:var(--tx-bg-alt);border-bottom:1px solid var(--tx-border);font-size:12px;font-weight:600;color:var(--tx-muted)}
    .tx-list [data-sort]{cursor:pointer;user-select:none}
    .tx-list .tx-row{cursor:pointer;user-select:none}
    .tx-list .tx-row:hover{background:var(--tx-hover)}
    .tx-list .tx-row.add{background:var(--tx-add)}
    .tx-list .tx-row.del{background:var(--tx-del)}
    .tx-list .tx-row.sel{background:var(--tx-on)}
    .tx-faint{color:var(--tx-faint)}
    #tx-overlay input[type=checkbox]{margin:0;width:16px;height:16px;position:static;opacity:1;appearance:auto;-webkit-appearance:checkbox;accent-color:var(--tx-accent);vertical-align:middle}
    .tx-list .tx-row input[type=checkbox]{pointer-events:none}
    .tx-empty{padding:20px;color:var(--tx-faint)}
    .tx-badge{display:inline-block;padding:1px 7px;border-radius:10px;font-size:11px;font-weight:600;background:var(--tx-member-bg);color:var(--tx-member-fg)}
    .tx-badge.new{background:var(--tx-new-bg);color:var(--tx-new-fg)}
    .tx-badge.rem{background:var(--tx-rem-bg);color:var(--tx-rem-fg)}
    .tx-dot{display:inline-block;width:8px;height:8px;border-radius:50%;background:var(--tx-faint);opacity:.5;margin-right:7px;vertical-align:middle}
    .tx-dot.on{background:#2ea043;opacity:1}
    .tx-badge.off{background:var(--tx-btn-hover);color:var(--tx-muted)}
    .tx-tag{display:inline-block;padding:1px 7px;margin:1px 4px 1px 0;border-radius:4px;background:var(--tx-btn-hover);font-size:12px}
    .tx-tag .tx-dot{margin-right:5px}
    .tx-list .tx-tag[data-q]{cursor:pointer}
    .tx-list .tx-tag[data-q]:hover{box-shadow:inset 0 0 0 1px var(--tx-accent)}
    #tx-overlay .tx-iconbtn{background:none;border:0;padding:4px;color:var(--tx-muted);cursor:pointer;display:block;border-radius:4px}
    #tx-overlay .tx-iconbtn:hover{color:var(--tx-accent);background:var(--tx-btn-hover)}

    /* Outbound rules */
    .tx-moved{color:var(--tx-accent);font-weight:700}
    .tx-list .tx-row.dropb{box-shadow:inset 0 2px 0 var(--tx-accent)}
    .tx-list .tx-row.dropa{box-shadow:inset 0 -2px 0 var(--tx-accent)}
    .tx-edit{padding:18px}
    #tx-overlay h3{margin:20px 0 8px;font-size:13px;font-weight:600;color:var(--tx-fg)}
    .tx-form{display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:12px}
    .tx-form label{display:flex;flex-direction:column;gap:4px;font-weight:600;font-size:12px;color:var(--tx-muted)}
    .tx-routes{display:grid;grid-template-columns:20px minmax(180px,2fr) 100px minmax(100px,1fr) minmax(130px,1.2fr);gap:8px;align-items:center;color:var(--tx-muted);font-size:12px}
    .tx-routes > *{min-width:0}
    .tx-mecols{display:grid;grid-template-columns:repeat(auto-fit,minmax(380px,1fr));gap:8px 32px;align-items:start}
    .tx-me{display:grid;grid-template-columns:120px minmax(0,1fr);gap:8px 12px;align-items:center}

    /* Tester */
    .tx-res{padding:0 18px 22px}
    .tx-res h3 span{font-weight:400}
    .tx-hit{font-size:16px;font-weight:600;color:var(--tx-new-fg);margin-bottom:8px}
    .tx-miss{font-size:15px;font-weight:600;color:var(--tx-danger);margin-bottom:8px}
    .tx-now{margin:-2px 0 6px;color:var(--tx-muted)}
    .tx-cid{margin-bottom:14px}
    .tx-cid code{font:600 13px ui-monospace,Consolas,monospace;color:var(--tx-fg);background:none;padding:0}
    .tx-ok{color:var(--tx-new-fg)}
    .tx-no{color:var(--tx-danger)}
    .tx-list .tx-r.tx-hitrow{background:var(--tx-add)}

    /* Phone settings (wider than the window: the list scrolls sideways) */
    .tx-list.tx-hs .tx-r{min-width:1560px}
    .tx-list .tx-r > div.tx-chg{background:var(--tx-add);color:var(--tx-new-fg);font-weight:600}

    /* Phone RPS */
    .tx-list .tx-r.tx-off{color:var(--tx-faint)}
    .tx-warn{color:var(--tx-warn)}
    .tx-foot .tx-wait{display:flex;align-items:center;gap:6px;margin:0;font-weight:400;font-size:13px;color:var(--tx-muted);white-space:nowrap}
    #tx-overlay .tx-wait select{height:30px;padding:4px 6px}

    /* Router phones (a header row per router, its phones below) */
    .tx-list .tx-r.tx-grp{background:var(--tx-bg-alt);cursor:pointer;user-select:none;border-top:1px solid var(--tx-border)}
    .tx-list .tx-r.tx-grp:hover{background:var(--tx-hover)}
    .tx-list .tx-r.tx-grp > div{grid-column:1/-1;display:flex!important;gap:10px;align-items:center}
    .tx-grp .tx-tw{width:12px;color:var(--tx-muted);flex:none}
    .tx-grp .tx-gr{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0;color:var(--tx-muted)}
    .tx-grp .tx-gn{flex:none;color:var(--tx-muted)}

    /* BLF keys */
    .tx-blf{display:grid;grid-template-columns:56px 170px minmax(260px,1fr) 104px;gap:6px 10px;align-items:center}
    #tx-overlay .tx-blf select,#tx-overlay .tx-blf input{width:100%}
    .tx-blf .tx-cs{display:grid;grid-template-columns:1.2fr 1fr 1fr;gap:6px}
    .tx-blfmove{display:flex;gap:4px}
    #tx-overlay .tx-blfmove button{padding:3px 9px}

    /* Matrix (holidays) */
    .tx-matrix{display:grid!important;grid-template-columns:var(--cols)!important;width:max-content;min-width:100%}
    .tx-matrix > div{display:block!important;border-bottom:1px solid var(--tx-border-row);border-right:1px solid var(--tx-border-row);padding:6px 8px;background:var(--tx-bg);min-width:0}
    .tx-matrix .mh{position:sticky;top:0;z-index:2;background:var(--tx-bg-alt);font-size:12px;font-weight:600;color:var(--tx-muted);border-bottom:1px solid var(--tx-border)}
    .tx-matrix .mh label{display:flex;gap:6px;align-items:center;cursor:pointer;color:var(--tx-fg)}
    .tx-matrix .mh span.n{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
    .tx-matrix .mh small{display:block;font-weight:400;color:var(--tx-faint);margin-top:2px}
    .tx-matrix .mh.tgt{background:var(--tx-on);box-shadow:inset 0 -3px 0 var(--tx-accent)}
    .tx-matrix .corner{left:0;z-index:3}
    .tx-matrix .ml{position:sticky;left:0;z-index:1;background:var(--tx-bg-alt);display:flex!important;gap:8px;align-items:center}
    .tx-matrix .ml .t{flex:1;min-width:0}
    .tx-matrix .ml .nm{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:600}
    .tx-matrix .ml .dt{color:var(--tx-faint);font-size:12px}
    .tx-matrix .ml button{padding:1px 8px!important;font-weight:700}
    .tx-matrix .mc{text-align:center;cursor:pointer;user-select:none;font-weight:700;color:var(--tx-accent)}
    .tx-matrix .mc:hover{background:var(--tx-hover)}
    .tx-matrix .mc.on{background:var(--tx-on)}
    .tx-matrix .mc.add{background:var(--tx-add);color:var(--tx-new-fg)}
    .tx-matrix .mc.del{background:var(--tx-del);color:var(--tx-rem-fg)}
    .tx-matrix .mc.tgtcol{box-shadow:inset 2px 0 0 var(--tx-accent),inset -2px 0 0 var(--tx-accent)}

    /* Health check, template user, DIDs, queue settings, office hours, audio */
    .tx-list.tx-mw .tx-r{min-width:var(--minw)}
    .tx-dest{display:flex;gap:6px;align-items:center}
    .tx-hours{display:grid;grid-template-columns:repeat(auto-fill,minmax(170px,1fr));gap:8px 12px}
    #tx-overlay .tx-hours input{width:100%}
    .tx-panel code{font:12px ui-monospace,Consolas,monospace;background:var(--tx-btn-hover);padding:0 4px;border-radius:3px}
    .tx-list .tx-r a{color:var(--tx-accent)}
  `;

  // =====================================================================
  // Theme (auto / light / dark, stored per PBX in localStorage)
  // =====================================================================
  const THEME_KEY = 'tx-theme';
  const THEME_MODES = ['auto', 'light', 'dark'];
  const THEME_LABEL = { auto: '◐ Auto', light: '☀ Light', dark: '☾ Dark' };
  const lsGet = (k, d) => { try { return localStorage.getItem(k) ?? d; } catch { return d; } };
  const lsSet = (k, v) => { try { localStorage.setItem(k, v); } catch { /* ignore */ } };

  function pageIsDark() {
    for (const el of [document.querySelector('app-root'), document.body, document.documentElement]) {
      if (!el) continue;
      const m = getComputedStyle(el).backgroundColor.match(/rgba?\(([\d.]+),\s*([\d.]+),\s*([\d.]+)(?:,\s*([\d.]+))?/);
      if (!m || (m[4] !== undefined && Number(m[4]) === 0)) continue;
      const [r, g, b] = [m[1], m[2], m[3]].map(Number);
      return 0.2126 * r + 0.7152 * g + 0.0722 * b < 128;
    }
    return window.matchMedia?.('(prefers-color-scheme: dark)').matches ?? false;
  }

  // =====================================================================
  // Tool: Queue & ring group members
  // =====================================================================
  const MEMBER_TYPES = {
    queue: {
      label: 'Queue', plural: 'queues', entity: 'Queues', field: 'Agents', fields: 'Number,SkillGroup',
      clean: (a) => ({ Number: a.Number, SkillGroup: a.SkillGroup || '1' }),
      make: (n) => ({ Number: n, SkillGroup: '1' }),
    },
    ringgroup: {
      label: 'Ring group', plural: 'ring groups', entity: 'RingGroups', field: 'Members', fields: 'Number',
      clean: (m) => ({ Number: m.Number }),
      make: (n) => ({ Number: n }),
    },
  };

  // Each tool asks only for the fields it shows. Later queries are fallbacks for other 3CX versions.
  // phones: how to expand Phones, or '' for no phones
  const userQueries = (fields, extra, phones = '') => {
    const base = 'Number,FirstName,LastName' + (fields ? ',' + fields : '');
    const full = base + (extra ? ',' + extra : '');
    const q = (select, expand) => `/Users?$select=${select}${expand ? `&$expand=${expand}` : ''}&$orderby=Number`;
    const role = '$expand=Rights($select=RoleName)'; // needed to recognise the user's own department
    const ph = phones ? ',' + phones : '';
    return [
      q(`${full},PrimaryGroupId`, `Groups($select=GroupId,Name;$filter=${NO_FAVORITES};${role})${ph}`),
      q(`${full},PrimaryGroupId`, `Groups($select=GroupId,Name;${role})${ph}`),
      q(full, `Groups($select=GroupId,Name;${role})${ph}`),
      q(full, `Groups($select=GroupId,Name)${ph}`),
      q(base, 'Groups($select=GroupId,Name)'),
      q(base),
    ];
  };
  const USERS_MEMBERS = userQueries('EmailAddress', 'IsRegistered', 'Phones($select=Name,TemplateName,MacAddress)');
  const USERS_MEMBERSHIPS = userQueries('Id', 'QueueStatus');
  const USERS_TESTER = userQueries('', 'OutboundCallerID');
  const USERS_PHONES = userQueries('Id', '', 'Phones'); // whole phone objects, with all their settings
  const USERS_BLF = userQueries('Id', 'Blfs');

  // Groups also lists departments the user can only look into: for a system owner or admin that is
  // every other department, with the role 'observers'. Those are not departments the user belongs to.
  // If more than one real department is left, the main one (PrimaryGroupId) counts.
  function mainDept(u, groups) {
    const own = groups.filter((d) => d.role !== 'observers');
    const main = own.find((d) => d.id === String(u.PrimaryGroupId));
    return main ? [main] : own;
  }

  // Users with departments, phones, registration and queue status, as far as this 3CX build returns them
  async function loadUserList(queries) {
    const depts = await getDepartments().catch(() => []);
    const data = await firstWorking(queries);
    const users = data.map((u) => ({
      id: u.Id,
      Number: String(u.Number),
      name: `${u.FirstName || ''} ${u.LastName || ''}`.trim(),
      email: u.EmailAddress || '',
      depts: mainDept(u, (u.Groups || []).map((g) => {
        const id = g.GroupId ?? g.Id;
        return { id: String(id), name: g.Name || depts.find((d) => d.id === id)?.name || '', role: g.Rights?.RoleName };
      }).filter((d) => d.name && !isHiddenDept(d.name))),
      phones: (u.Phones || []).map((p) => p.Name || p.TemplateName || p.MacAddress || 'Phone'),
      rawPhones: stripOdata(u.Phones || []),
      reg: u.IsRegistered,
      queueStatus: u.QueueStatus,
      callerId: u.OutboundCallerID, // undefined = not returned by this 3CX version
      blfs: u.Blfs,
    }));
    return {
      users,
      depts: depts.length ? depts.map((d) => ({ id: String(d.id), name: d.name }))
        : [...new Map(users.flatMap((u) => u.depts).map((d) => [d.id, d])).values()].sort((a, b) => cmp(a.name, b.name)),
      feats: {
        depts: data.some((u) => Array.isArray(u.Groups)),
        phones: data.some((u) => Array.isArray(u.Phones)),
        reg: data.some((u) => typeof u.IsRegistered === 'boolean'),
        blfs: data.some((u) => 'Blfs' in u),
      },
    };
  }

  const groupQueries = (entity, field, select) => [`${field}($select=${select})`, field]
    .map((x) => `/${entity}?$select=Id,Name,Number&$expand=${x}&$orderby=Number`);

  function mountMembers(root) {
    root.innerHTML = `
      <div class="tx-top">
        <label>Type
          <select data-r="type"><option value="queue">Queue</option><option value="ringgroup">Ring group</option></select>
        </label>
        <label><span data-r="grouplabel">Queue</span>
          <select data-r="group" class="tx-wide"><option>Loading...</option></select>
        </label>
        <label>Search (number, name, e-mail)
          <input data-r="search" placeholder="e.g. 1xx, john, support" style="min-width:220px">
        </label>
        <label>Department
          <select data-r="dept"><option value="">All departments</option></select>
        </label>
        <label>Phone
          <select data-r="phone"><option value="">Any</option><option value="yes">Has phone</option><option value="no">No phone</option></select>
        </label>
        <label>Registered
          <select data-r="reg"><option value="">Any</option><option value="yes">Registered</option><option value="no">Not registered</option></select>
        </label>
        <label>Show
          <select data-r="filter">
            <option value="all">All users</option>
            <option value="members">Selected only</option>
            <option value="nonmembers">Not selected only</option>
            <option value="changed">Changes only</option>
          </select>
        </label>
      </div>
      <div class="tx-tools">
        <button data-r="selall">Check visible</button>
        <button data-r="selnone">Uncheck visible</button>
        <button data-r="revert">Undo changes</button>
        <span class="tx-muted" style="margin-left:6px">Tip: shift-click selects a range</span>
        <span class="sp"></span>
        <span data-r="counts" class="tx-muted"></span>
      </div>
      <div class="tx-scroll tx-list" data-r="list"></div>
      <div class="tx-foot">
        <span data-r="status" class="tx-status"></span>
        <span class="sp"></span>
        <button data-r="reload">Reload</button>
        <button data-r="save" class="tx-primary" disabled>Save</button>
      </div>`;

    const $ = refs(root);
    const status = (m) => { $('status').textContent = m; };
    const T = () => MEMBER_TYPES[$('type').value];

    let users = [];
    let groups = [];
    let feats = {};
    let original = new Set();
    let selected = new Set();
    let shownGroup = '';
    let shownType = 'queue';
    let sortKey = 'Number';
    let shown = [];
    let lastIdx = null;

    const curGroup = () => groups.find((g) => String(g.Id) === $('group').value);
    const diff = () => ({
      add: [...selected].filter((n) => !original.has(n)),
      del: [...original].filter((n) => !selected.has(n)),
    });

    async function loadUsers() {
      status('Loading users...');
      const res = await loadUserList(USERS_MEMBERS);
      ({ users, feats } = res);
      const deptOpts = res.depts;
      $('dept').innerHTML = '<option value="">All departments</option>' +
        deptOpts.map((d) => `<option value="${esc(d.id)}">${esc(d.name)}</option>`).join('');
      for (const [k, el] of [['depts', 'dept'], ['phones', 'phone'], ['reg', 'reg']]) {
        $(el).disabled = !feats[k];
        $(el).title = feats[k] ? '' : 'Not available on this 3CX version';
      }
    }

    async function loadGroups(keepId) {
      const t = T();
      $('grouplabel').textContent = t.label;
      status(`Loading ${t.plural}...`);
      const list = await firstWorking(groupQueries(t.entity, t.field, t.fields));
      if (T() !== t) return; // type was switched again while loading
      groups = list;
      $('group').innerHTML = groups
        .map((g) => `<option value="${g.Id}">${esc(g.Number)} – ${esc(g.Name)} (${(g[t.field] || []).length})</option>`)
        .join('') || `<option value="">No ${t.plural} found</option>`;
      if (keepId && groups.some((g) => String(g.Id) === String(keepId))) $('group').value = String(keepId);
      setGroup();
      status(`Loaded ${groups.length} ${groups.length === 1 ? t.label.toLowerCase() : t.plural}, ${users.length} user${users.length === 1 ? '' : 's'}.`);
    }

    function setGroup() {
      const g = curGroup();
      original = new Set((g?.[T().field] || []).map((m) => String(m.Number)));
      selected = new Set(original);
      lastIdx = null;
      shownGroup = $('group').value;
      shownType = $('type').value;
      render();
    }

    async function loadAll(keepId) {
      try {
        await loadUsers();
        await loadGroups(keepId);
      } catch (e) {
        status('Error: ' + e.message);
      }
    }

    function visibleUsers() {
      const q = $('search').value.trim().toLowerCase();
      const prefix = /^\d+x+$/i.test(q) ? q.replace(/x/gi, '') : null; // "1xx" => number prefix
      const f = $('filter').value;
      const dept = $('dept').value;
      const phone = $('phone').value;
      const reg = $('reg').value;
      return users
        .filter((u) => {
          if (q) {
            if (prefix !== null) { if (!u.Number.startsWith(prefix)) return false; }
            else {
              const hay = `${u.Number} ${u.name} ${u.email} ${u.depts.map((d) => d.name).join(' ')}`.toLowerCase();
              if (!q.split(/\s+/).every((w) => hay.includes(w))) return false;
            }
          }
          if (dept && !u.depts.some((d) => d.id === dept)) return false;
          if (phone === 'yes' && !u.phones.length) return false;
          if (phone === 'no' && u.phones.length) return false;
          if (reg === 'yes' && u.reg !== true) return false;
          if (reg === 'no' && u.reg !== false) return false;
          const s = selected.has(u.Number), o = original.has(u.Number);
          if (f === 'members' && !s) return false;
          if (f === 'nonmembers' && s) return false;
          if (f === 'changed' && s === o) return false;
          return true;
        })
        .sort((a, b) => {
          if (sortKey === 'Name') return cmp(a.name, b.name);
          if (sortKey === 'Dept') return cmp(a.depts[0]?.name || '~', b.depts[0]?.name || '~');
          return cmp(a.Number, b.Number);
        });
    }

    function render() {
      shown = visibleUsers();
      const arrow = (k) => (sortKey === k ? ' ▲' : '');
      const rows = shown.map((u) => {
        const s = selected.has(u.Number), o = original.has(u.Number);
        const cls = s && !o ? 'add' : !s && o ? 'del' : '';
        const badge = s && !o ? '<span class="tx-badge new">+ add</span>'
          : !s && o ? '<span class="tx-badge rem">− remove</span>'
          : o ? '<span class="tx-badge">member</span>' : '';
        const dot = feats.reg ? `<span class="tx-dot ${u.reg ? 'on' : ''}" title="${u.reg ? 'Registered' : 'Not registered'}"></span>` : '';
        const deptTxt = u.depts.map((d) => d.name).join(', ');
        const phoneTxt = feats.phones ? (u.phones.join(', ') || '—') : '';
        return `<div class="tx-r tx-row ${cls}" data-n="${esc(u.Number)}">
          <div><input type="checkbox" tabindex="-1" ${s ? 'checked' : ''}></div>
          <div>${dot}<b>${esc(u.Number)}</b></div>
          <div title="${esc(u.name)}">${esc(u.name)}</div>
          <div title="${esc(deptTxt)}">${esc(deptTxt)}</div>
          <div class="tx-faint" title="${esc(phoneTxt)}">${esc(phoneTxt)}</div>
          <div class="tx-faint" title="${esc(u.email)}">${esc(u.email)}</div>
          <div>${badge}</div>
        </div>`;
      }).join('');
      const list = $('list');
      list.style.setProperty('--cols', '38px 100px minmax(150px,1.2fr) minmax(130px,1fr) minmax(110px,.9fr) minmax(160px,1.2fr) 110px');
      list.innerHTML = `
        <div class="tx-r tx-h">
          <div></div>
          <div data-sort="Number">Number${arrow('Number')}</div>
          <div data-sort="Name">Name${arrow('Name')}</div>
          <div data-sort="Dept">Department${arrow('Dept')}</div>
          <div>Phone</div>
          <div>E-mail</div>
          <div>Status</div>
        </div>
        ${rows || '<div class="tx-empty">No users match the filters.</div>'}`;
      const { add, del } = diff();
      $('counts').textContent = `${shown.length} visible · ${selected.size} selected · +${add.length} / −${del.length}`;
      $('save').disabled = !(add.length || del.length);
    }

    $('list').addEventListener('click', (e) => {
      const th = e.target.closest('[data-sort]');
      if (th) { sortKey = th.dataset.sort; return render(); }
      const row = e.target.closest('.tx-row');
      if (!row) return;
      const n = row.dataset.n;
      const idx = shown.findIndex((u) => u.Number === n);
      const turnOn = !selected.has(n);
      if (e.shiftKey && lastIdx !== null && lastIdx < shown.length) {
        const [a, b] = [Math.min(lastIdx, idx), Math.max(lastIdx, idx)];
        for (let i = a; i <= b; i++) turnOn ? selected.add(shown[i].Number) : selected.delete(shown[i].Number);
      } else {
        turnOn ? selected.add(n) : selected.delete(n);
      }
      lastIdx = idx;
      render();
    });

    $('selall').onclick = () => { shown.forEach((u) => selected.add(u.Number)); render(); };
    $('selnone').onclick = () => { shown.forEach((u) => selected.delete(u.Number)); render(); };
    $('revert').onclick = () => { selected = new Set(original); render(); };
    for (const r of ['search']) $(r).oninput = () => { lastIdx = null; render(); };
    for (const r of ['filter', 'dept', 'phone', 'reg']) $(r).onchange = () => { lastIdx = null; render(); };
    // On cancel the dropdown goes back, so Save can never apply these changes to another group
    const discardOk = () => {
      const { add, del } = diff();
      return !(add.length || del.length) || confirm('Unsaved changes will be lost. Continue?');
    };
    $('group').onchange = () => {
      if (!discardOk()) { $('group').value = shownGroup; return; }
      setGroup();
    };
    $('type').onchange = () => {
      if (!discardOk()) { $('type').value = shownType; return; }
      groups = []; // nothing can be saved until the new list is in
      setGroup();
      loadGroups().catch((e) => status('Error: ' + e.message));
    };
    $('reload').onclick = () => { if (discardOk()) loadAll($('group').value); };

    $('save').onclick = async () => {
      const t = T();
      const g = curGroup();
      const { add, del } = diff();
      if (!g || !(add.length || del.length)) return;
      const msg = `${t.label} ${g.Number} – ${g.Name}\n\n` +
        (add.length ? `Add (${add.length}): ${add.join(', ')}\n` : '') +
        (del.length ? `Remove (${del.length}): ${del.join(', ')}\n` : '') + '\nSave?';
      if (!confirm(msg)) return;

      // Existing members keep their settings; new ones get defaults
      const delSet = new Set(del);
      const newList = (g[t.field] || [])
        .filter((m) => !delSet.has(String(m.Number)))
        .map(t.clean)
        .concat(add.map(t.make));

      status('Saving...');
      $('save').disabled = true;
      try {
        await api(`/${t.entity}(${g.Id})`, { method: 'PATCH', body: JSON.stringify({ Id: g.Id, [t.field]: newList }) });
        await loadGroups(g.Id);
        status(`Saved: +${add.length} / −${del.length}`);
      } catch (e) {
        status('Error: ' + e.message);
        render();
      }
    };

    loadAll();
    return { isDirty: () => { const { add, del } = diff(); return !!(add.length || del.length); } };
  }

  // =====================================================================
  // Outbound rules: shared helpers
  // =====================================================================
  const ROUTE_SLOTS = 5;
  const clone = (o) => (o == null ? o : JSON.parse(JSON.stringify(o)));
  const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
  const routeSet = (x) => !!x && Number(x.TrunkId) > 0; // 3CX uses TrunkId -1 for an unconfigured route
  const byPrio = (a, b) => (Number(a.Priority) || 0) - (Number(b.Priority) || 0);

  // 3CX changes the order the way its console does: one rule one place up or down (Pbx.MoveUpDown).
  // The moves that turn order `from` into order `to`: of the two plans with the fewest moves (moving rules up from
  // the top, or down from the bottom), the one that moves the fewest different rules, so dragging one rule moves
  // only that rule.
  function moveSteps(from, to) {
    const plan = (up) => {
      const cur = [...from], steps = [];
      const ids = up ? to : [...to].reverse();
      ids.forEach((id, n) => {
        const target = up ? n : to.length - 1 - n;
        for (let j = cur.indexOf(id); up ? j > target : j < target; j += up ? -1 : 1) {
          const k = up ? j - 1 : j + 1;
          [cur[j], cur[k]] = [cur[k], cur[j]];
          steps.push({ id, up });
        }
      });
      return steps;
    };
    const [a, b] = [plan(true), plan(false)];
    return new Set(b.map((x) => x.id)).size < new Set(a.map((x) => x.id)).size ? b : a;
  }

  // "100-199, 205" <-> [{From,To}] (extensions) or plain string (number length)
  const rangesToText = (v) => {
    if (v == null) return '';
    if (!Array.isArray(v)) return String(v);
    return v.map((x) => (x && typeof x === 'object'
      ? (!x.To || x.From === x.To ? x.From : `${x.From}-${x.To}`) : x)).filter((x) => x != null && x !== '').join(', ');
  };
  const parseRanges = (text) => String(text).split(/[,;\s]+/).filter(Boolean).map((t) => {
    const [a, b] = t.split('-');
    return [a, b || a];
  });
  const rangesValid = (text) => String(text).split(/[,;\s]+/).filter(Boolean).every((t) => /^\d+(-\d+)?$/.test(t));
  // Returns the original value when the text was not changed, so untouched fields are never rewritten
  const textToDnRanges = (text, old) => (rangesToText(old) === text.trim() ? old
    : parseRanges(text).map(([From, To]) => ({ From, To })));
  const textToLength = (text, old) => {
    if (rangesToText(old) === text.trim()) return old;
    return Array.isArray(old) ? text.split(/[,;\s]+/).filter(Boolean) : text.trim();
  };

  // First query: the same request the 3CX console sends for the trunk list of an outbound rule
  // (no messaging-only trunks such as WhatsApp and Facebook). Second: fallback for other 3CX versions.
  const TRUNK_QUERIES = [
    '/Trunks?$filter=(' + ['Provider', 'Analog', 'BridgeMaster', 'BridgeSlave', 'BridgeSlaveOverTunnel']
      .map((t) => `Gateway/Type eq '${t}'`).join(' or ') +
      ") and not (Messaging/Provider eq 'facebook' or Messaging/Provider eq 'whatsapp' or Tags/any(t: t eq 'WM'))" +
      '&$select=Id,Gateway($select=Name),Groups&$expand=Groups($select=GroupId,Name)',
    '/Trunks?$select=Id,Number,Gateway',
  ];

  // The tester looks up trunks that rules already use, so it needs all of them, with their caller ID settings
  const TRUNKS_TESTER = ['Id,ExternalNumber,OutboundCallerID,OutCIDFormatting,Gateway($select=Name)',
    'Id,Number,ExternalNumber,OutboundCallerID,OutCIDFormatting,Gateway'].map((x) => '/Trunks?$select=' + x);

  async function loadOutbound(trunkQueries = TRUNK_QUERIES) {
    const depts = await getDepartments().catch(() => []);
    // EmergencyRule is not shown, but duplicate and export have to keep it
    const data = await getAll('/OutboundRules?$select=Id,Name,Prefix,Priority,NumberLengthRanges,DNRanges,GroupIds,GroupNames,Routes,EmergencyRule&$orderby=Priority');
    const rules = data.map(stripOdata).sort(byPrio);
    let trunks = [];
    let loaded = true;
    try {
      trunks = (await firstWorking(trunkQueries)).map((t) => ({
        id: t.Id, name: t.Gateway?.Name || t.Number || '#' + t.Id,
        mainNumber: t.ExternalNumber, callerId: t.OutboundCallerID, reformats: !!t.OutCIDFormatting?.length,
      }));
    } catch { loaded = false; }
    // Trunks that only appear in existing rules: keep their name, but do not offer them for other rules.
    // If the trunk list could not be loaded, they are all there is to choose from.
    rules.forEach((r) => (r.Routes || []).forEach((x) => {
      if (routeSet(x) && x.TrunkName && !trunks.some((t) => t.id === x.TrunkId)) trunks.push({ id: x.TrunkId, name: x.TrunkName, ruleOnly: loaded });
    }));
    trunks.sort((a, b) => cmp(a.name, b.name));
    return { depts, rules, trunks };
  }

  const trunkName = (x, trunks) => x.TrunkName || trunks.find((t) => t.id === x.TrunkId)?.name || '#' + x.TrunkId;
  const ruleDepts = (r, depts) => {
    const ids = r.GroupIds || [];
    // An id that is not in the department list is a hidden department; '#id' only if the list could not be loaded
    const names = ids.map((id, i) => depts.find((d) => d.id === id)?.name || r.GroupNames?.[i] || (depts.length ? '' : '#' + id))
      .filter((n) => n && !isHiddenDept(n));
    return ids.length && !names.length ? ['hidden department'] : names;
  };
  const routeText = (x, trunks) => {
    const extra = [Number(x.StripDigits) ? `strip ${x.StripDigits}` : '', x.Prepend ? `prepend ${x.Prepend}` : '',
      x.Append ? `append ${x.Append}` : '', x.CallerID ? `CID ${x.CallerID}` : ''].filter(Boolean).join(', ');
    return trunkName(x, trunks) + (extra ? ` (${extra})` : '');
  };
  const emptyRoute = () => ({ TrunkId: -1, TrunkName: '', StripDigits: 0, Prepend: '', CallerID: '' });
  function setRouteTrunk(route, id, trunks) {
    route.TrunkId = id;
    if (id > 0) route.TrunkName = trunks.find((t) => t.id === id)?.name || route.TrunkName;
    else if ('TrunkName' in route) route.TrunkName = '';
  }

  // =====================================================================
  // Tool: Outbound rules manager
  // =====================================================================
  function mountOutbound(root, ctx) {
    root.innerHTML = `
      <div class="tx-view" data-r="listview">
        <div class="tx-tools">
          <input data-r="search" placeholder="Search name, prefix, trunk, department" style="width:270px">
          <button data-r="new">New</button>
          <button data-r="multi">Edit</button>
          <button data-r="dup">Duplicate</button>
          <button data-r="del" class="tx-danger">Delete</button>
          <span class="tx-sep"></span>
          <button data-r="up" title="Move selected up">↑</button>
          <button data-r="down" title="Move selected down">↓</button>
          <span class="tx-sep"></span>
          <button data-r="export">Export</button>
          <button data-r="import">Import</button>
          <button data-r="test">Test</button>
          <span class="sp"></span>
          <span data-r="counts" class="tx-muted"></span>
        </div>
        <div class="tx-panel" data-r="panel" style="display:none"></div>
        <div class="tx-scroll tx-list" data-r="list"></div>
        <div class="tx-foot">
          <span data-r="status" class="tx-status"></span>
          <span class="sp"></span>
          <button data-r="resetorder" style="display:none">Reset order</button>
          <button data-r="saveorder" class="tx-primary" style="display:none">Save order</button>
          <button data-r="reload">Reload</button>
        </div>
      </div>
      <div class="tx-view" data-r="editview" style="display:none"></div>`;

    const $ = refs(root);
    const status = (m) => { $('status').textContent = m; };
    let rules = [], depts = [], trunks = [];
    let order = [];            // rule ids in displayed order
    let savedOrder = [];       // rule ids in the order stored in 3CX
    let selected = new Set();
    let shown = [];
    let lastIdx = null;
    let busy = false;
    let editing = false;
    let editDirty = false;
    let dragId = null;

    const byId = (id) => rules.find((r) => r.Id === id);
    const selRules = () => order.filter((id) => selected.has(id)).map(byId);
    const orderDirty = () => order.join() !== savedOrder.join();
    const nameList = (l) => l.map((r) => r.Name).join('\n');

    async function load(message) {
      try {
        status('Loading outbound rules...');
        ({ rules, depts, trunks } = await loadOutbound());
        savedOrder = rules.map((r) => r.Id);
        order = [...savedOrder];
        selected = new Set([...selected].filter((id) => byId(id)));
        lastIdx = null;
        render();
        status(message || `${plural(rules.length, 'rule')}, ${plural(trunks.filter((t) => !t.ruleOnly).length, 'trunk')}. Drag a row to change the order, double-click to edit.`);
        return true;
      } catch (e) {
        status('Error: ' + e.message);
        return false;
      }
    }

    // Run a write for each item, collect errors, reload and report
    async function runAll(items, verb, fn) {
      busy = true;
      render();
      const errors = [];
      for (let i = 0; i < items.length; i++) {
        status(`${verb} ${i + 1}/${items.length}: ${items[i].Name}`);
        try { await fn(items[i], i); } catch (e) { errors.push(`${items[i].Name}: ${e.message}`); }
      }
      busy = false;
      const done = `${verb}: ${items.length - errors.length} of ${items.length} done.`;
      await load(errors.length ? `${done} Errors:\n${errors.join('\n')}` : done);
    }

    // Writes reload the list, which would silently drop an unsaved order
    const orderOk = () => {
      if (!orderDirty()) return true;
      alert('Save or reset the changed order first.');
      return false;
    };

    // --- List ---
    function render() {
      const q = $('search').value.trim().toLowerCase();
      shown = order.map(byId).filter((r) => {
        if (!q) return true;
        const hay = [r.Name, r.Prefix, rangesToText(r.DNRanges), ruleDepts(r, depts).join(' '),
          (r.Routes || []).filter(routeSet).map((x) => routeText(x, trunks)).join(' ')].join(' ').toLowerCase();
        return q.split(/\s+/).every((w) => hay.includes(w));
      });
      const canMove = !q && !busy;
      const rows = shown.map((r) => {
        const s = selected.has(r.Id);
        const pos = order.indexOf(r.Id);
        const was = savedOrder.indexOf(r.Id);
        const d = ruleDepts(r, depts).join(', ');
        const routes = (r.Routes || []).map((x, i) => (routeSet(x) ? `${i + 1}. ${esc(routeText(x, trunks))}` : '')).filter(Boolean);
        return `<div class="tx-r tx-row ${s ? 'sel' : ''}" data-id="${r.Id}" ${canMove ? 'draggable="true"' : ''}>
          <div><input type="checkbox" tabindex="-1" ${s ? 'checked' : ''}></div>
          <div class="${pos !== was ? 'tx-moved' : 'tx-faint'}" title="${pos !== was ? `Was ${was + 1}` : ''}">${pos + 1}</div>
          <div title="${esc(r.Name)}"><b>${esc(r.Name)}</b></div>
          <div title="${esc(r.Prefix)}">${esc(r.Prefix)}</div>
          <div>${esc(rangesToText(r.NumberLengthRanges))}</div>
          <div title="${esc(rangesToText(r.DNRanges))}">${esc(rangesToText(r.DNRanges))}</div>
          <div class="tx-wrap">${esc(d)}</div>
          <div class="tx-wrap">${routes.join('<br>') || '<span class="tx-faint">No trunk</span>'}</div>
          <div><button class="tx-iconbtn" data-edit="${r.Id}" title="Edit rule" aria-label="Edit rule">${icon('pencil', 15)}</button></div>
        </div>`;
      }).join('');
      const list = $('list');
      list.style.setProperty('--cols', '38px 42px minmax(150px,1.3fr) 100px 70px minmax(90px,.7fr) minmax(110px,.9fr) minmax(210px,1.7fr) 48px');
      list.innerHTML = `
        <div class="tx-r tx-h"><div></div><div>#</div><div>Name</div><div>Prefix</div><div>Length</div>
          <div>Extensions</div><div>Departments</div><div>Routes</div><div></div></div>
        ${rows || '<div class="tx-empty">No outbound rules found.</div>'}`;
      const n = selected.size;
      $('counts').textContent = `${shown.length} visible · ${n} selected`;
      $('multi').textContent = n > 1 ? `Edit ${n} rules` : 'Edit';
      $('export').textContent = n ? 'Export selected' : 'Export all';
      for (const r of ['multi', 'dup', 'del']) $(r).disabled = !n || busy;
      for (const r of ['up', 'down']) $(r).disabled = !n || !canMove;
      for (const r of ['new', 'import', 'reload', 'export']) $(r).disabled = busy;
      for (const r of ['resetorder', 'saveorder']) { $(r).style.display = orderDirty() ? '' : 'none'; $(r).disabled = busy; }
    }

    // --- Order ---
    function shift(dir) {
      const o = order;
      const swap = (i, j) => { [o[i], o[j]] = [o[j], o[i]]; };
      if (dir < 0) { for (let i = 1; i < o.length; i++) if (selected.has(o[i]) && !selected.has(o[i - 1])) swap(i, i - 1); }
      else for (let i = o.length - 2; i >= 0; i--) if (selected.has(o[i]) && !selected.has(o[i + 1])) swap(i, i + 1);
      lastIdx = null;
      render();
    }
    $('up').onclick = () => shift(-1);
    $('down').onclick = () => shift(1);
    $('resetorder').onclick = () => { order = [...savedOrder]; render(); };
    $('saveorder').onclick = async () => {
      const want = [...order];
      busy = true;
      render();
      let error = '';
      try {
        // Start from the order 3CX has now, not the one loaded earlier
        status('Reading the order in 3CX...');
        const now = (await getAll('/OutboundRules?$select=Id,Priority&$orderby=Priority')).sort(byPrio).map((r) => r.Id);
        if (now.length !== want.length || now.some((id) => !want.includes(id))) {
          busy = false;
          await load('Rules were added or deleted in 3CX in the meantime. The list now shows what 3CX has; change the order again.');
          return;
        }
        const steps = moveSteps(now, want);
        const moved = new Set(steps.map((x) => x.id)).size;
        if (steps.length && !confirm(`Save the new order? 3CX moves rules one place at a time, as in its own console: ${plural(steps.length, 'move')} of ${plural(moved, 'rule')}.`)) {
          busy = false;
          render();
          status('Order not saved.');
          return;
        }
        for (let i = 0; i < steps.length; i++) {
          const { id, up } = steps[i];
          status(`Saving order, move ${i + 1}/${steps.length}: ${byId(id)?.Name} ${up ? 'up' : 'down'}`);
          try { await api('/OutboundRules/Pbx.MoveUpDown', { method: 'POST', body: JSON.stringify({ up, id }) }); }
          catch (e) { error = `${byId(id)?.Name}: ${e.message}`; break; }
        }
      } catch (e) { error = e.message; }
      busy = false;
      if (!(await load())) return;
      // Check against what 3CX actually stored
      if (error) status(`Saving the order stopped at an error. The list shows the order now in 3CX.\n${error}`);
      else if (want.join() !== savedOrder.join()) status('3CX did not keep the new order. The list shows the order now in 3CX.');
      else status('Order saved.');
    };

    const dropMark = () => $('list').querySelectorAll('.dropb,.dropa').forEach((x) => x.classList.remove('dropb', 'dropa'));
    const dropAfter = (e, row) => { const b = row.getBoundingClientRect(); return e.clientY > b.top + b.height / 2; };
    $('list').addEventListener('dragstart', (e) => {
      const row = e.target.closest?.('.tx-row');
      if (!row) return;
      dragId = Number(row.dataset.id);
      e.dataTransfer.effectAllowed = 'move';
      e.dataTransfer.setData('text/plain', row.dataset.id);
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
      const target = Number(row.dataset.id);
      // Dragging a selected row moves the whole selection
      const moving = selected.has(dragId) ? order.filter((id) => selected.has(id)) : [dragId];
      dragId = null;
      if (moving.includes(target)) return dropMark();
      const rest = order.filter((id) => !moving.includes(id));
      rest.splice(rest.indexOf(target) + (dropAfter(e, row) ? 1 : 0), 0, ...moving);
      order = rest;
      lastIdx = null;
      render();
    });

    // --- Panel ---
    function showPanel(html) {
      const p = $('panel');
      p.innerHTML = html;
      p.style.display = 'block';
      p.scrollTop = 0;
      return (name) => p.querySelector(`[data-p="${name}"]`);
    }
    const hidePanel = () => { $('panel').style.display = 'none'; $('panel').innerHTML = ''; };
    const deptChips = (ids = []) => depts.map((d) =>
      `<label><input type="checkbox" value="${esc(d.id)}" ${ids.includes(d.id) ? 'checked' : ''}> ${esc(d.name)}</label>`).join('');
    const checkedDepts = (el) => [...el.querySelectorAll('input:checked')].map((i) => depts.find((d) => String(d.id) === i.value));
    const trunkOptions = (cur) => {
      const known = trunks.some((t) => t.id === cur);
      return '<option value="-1">No trunk</option>' +
        (cur > 0 && !known ? `<option value="${cur}" selected>#${cur}</option>` : '') +
        trunks.filter((t) => !t.ruleOnly || t.id === cur).map((t) => `<option value="${t.id}" ${t.id === cur ? 'selected' : ''}>${esc(t.name)}</option>`).join('');
    };

    const nextPrio = () => Math.max(0, ...rules.map((r) => Number(r.Priority) || 0)) + 1;
    function createRules(list) {
      const start = nextPrio();
      return runAll(list, 'Creating', (c, i) => api('/OutboundRules', { method: 'POST', body: JSON.stringify({ ...c, Priority: start + i }) }));
    }

    // --- Single rule editor (new + edit) ---
    function openEditor(rule) {
      if (!orderOk()) return;
      hidePanel();
      const base = rule ? clone(rule) : { Name: '', Prefix: '', NumberLengthRanges: '', DNRanges: [], GroupIds: [], Routes: [] };
      const routes = clone(base.Routes || []);
      while (routes.length < ROUTE_SLOTS) routes.push(emptyRoute());
      const v = $('editview');
      v.innerHTML = `
        <div class="tx-scroll tx-edit">
          <div class="tx-form">
            <label>Name<input data-e="name" value="${esc(base.Name)}"></label>
            <label>Number starts with (prefix)<input data-e="prefix" value="${esc(base.Prefix)}" placeholder="any"></label>
            <label>Number length<input data-e="len" value="${esc(rangesToText(base.NumberLengthRanges))}" placeholder="any, e.g. 10"></label>
            <label>From extensions<input data-e="dn" value="${esc(rangesToText(base.DNRanges))}" placeholder="any, e.g. 100-199, 205"></label>
          </div>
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
          <button data-e="save" class="tx-primary">${rule ? 'Save rule' : 'Create rule'}</button>
        </div>`;
      const E = (n) => v.querySelector(`[data-e="${n}"]`);
      const close = () => {
        editing = editDirty = false;
        v.style.display = 'none';
        v.innerHTML = '';
        $('listview').style.display = '';
        ctx.setTitle('Outbound rules');
      };
      editing = true;
      editDirty = false;
      $('listview').style.display = 'none';
      v.style.display = '';
      ctx.setTitle(rule ? `Edit rule: ${rule.Name}` : 'New outbound rule');
      v.querySelector('.tx-edit').oninput = () => { editDirty = true; };
      E('name').focus();

      E('cancel').onclick = () => { if (!editDirty || confirm('Discard your changes to this rule?')) close(); };
      E('save').onclick = async () => {
        const msg = (m) => { E('msg').textContent = m; };
        if (!E('name').value.trim()) return msg('Enter a name.');
        if (!rangesValid(E('dn').value)) return msg('Extensions must look like 100-199, 205.');
        if (!rangesValid(E('len').value)) return msg('Number length must look like 10 or 9-11.');
        const r = clone(base);
        r.Name = E('name').value.trim();
        r.Prefix = E('prefix').value.trim();
        r.NumberLengthRanges = textToLength(E('len').value, base.NumberLengthRanges);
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

        const dirty = editDirty;
        E('save').disabled = true;
        msg('Saving...');
        try {
          if (rule) {
            const patch = { Id: rule.Id };
            for (const k of ['Name', 'Prefix', 'NumberLengthRanges', 'DNRanges', 'GroupIds', 'Routes']) {
              if (JSON.stringify(r[k] ?? '') !== JSON.stringify(rule[k] ?? '')) patch[k] = r[k];
            }
            if (Object.keys(patch).length === 1) { close(); return status('Nothing changed.'); }
            await api(`/OutboundRules(${rule.Id})`, { method: 'PATCH', body: JSON.stringify(patch) });
          } else {
            await api('/OutboundRules', { method: 'POST', body: JSON.stringify({ ...r, Priority: nextPrio() }) });
          }
        } catch (e) {
          editDirty = dirty;
          E('save').disabled = false;
          return msg('Error: ' + e.message);
        }
        close();
        await load(rule ? `Saved ${r.Name}.` : `Created ${r.Name} at the bottom of the list.`);
      };
    }

    // --- Multi edit ---
    function openMulti(src) {
      if (!orderOk()) return;
      const cb = (k, label) => `<label class="tx-inline"><input type="checkbox" data-p="c-${k}"> ${label}</label>`;
      const P = showPanel(`
        <div class="tx-panel-h">Edit ${src.length} rules</div>
        <div class="tx-muted" style="margin-bottom:8px">Only ticked fields change. A ticked empty field is cleared.</div>
        <div class="tx-mecols"><div class="tx-me">
          ${cb('prefix', 'Prefix')}<input data-p="prefix" data-for="prefix">
          ${cb('len', 'Number length')}<input data-p="len" data-for="len" placeholder="e.g. 10">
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
        <div class="tx-prow" style="margin:12px 0 0"><button data-p="go" class="tx-primary">Apply to ${src.length} rules</button><button data-p="cancel">Cancel</button></div>`);
      // Typing in a field ticks it
      $('panel').querySelectorAll('[data-for]').forEach((el) => {
        el.addEventListener('input', () => { P('c-' + el.dataset.for).checked = true; });
      });
      P('cancel').onclick = hidePanel;
      P('go').onclick = () => {
        const on = (k) => P('c-' + k).checked;
        const val = (k) => P(k).value.trim();
        if (on('dn') && !rangesValid(val('dn'))) return alert('Extensions must look like 100-199, 205.');
        if (on('len') && !rangesValid(val('len'))) return alert('Number length must look like 10 or 9-11.');
        const picked = checkedDepts(P('depts')).map((d) => d.id);
        const mode = P('dmode').value;
        if (on('depts') && !picked.length && mode !== 'set') return alert('Tick at least one department.');
        const slot = Number(P('slot').value);
        const items = [];
        const opened = []; // rules that lose their department limit
        for (const r of src) {
          const patch = { Id: r.Id };
          const put = (k, v) => { if (JSON.stringify(v ?? '') !== JSON.stringify(r[k] ?? '')) patch[k] = v; };
          if (on('prefix')) put('Prefix', val('prefix'));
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
          if (limited(r) && !limited({ ...r, ...patch })) opened.push(r.Name);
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
          if (Object.keys(patch).length > 1) items.push({ Name: r.Name, patch });
        }
        if (!items.length) return alert('These settings do not change any of the selected rules.');
        if (!confirm(`Change ${plural(items.length, 'rule')}?\n\n${nameList(items)}` +
          (opened.length ? `\n\nNote: these rules will have no department or extension left, so they apply to everyone:\n${opened.join('\n')}` : ''))) return;
        hidePanel();
        runAll(items, 'Editing', (it) => api(`/OutboundRules(${it.patch.Id})`, { method: 'PATCH', body: JSON.stringify(it.patch) }));
      };
    }

    // --- Duplicate ---
    function makeCopy(r, { name, prefix, groupIds }) {
      const c = clone(r);
      delete c.Id;
      delete c.GroupNames;
      c.Name = name;
      if (prefix) c.Prefix = prefix;
      if (groupIds) c.GroupIds = groupIds;
      return c;
    }
    $('dup').onclick = () => {
      const src = selRules();
      if (!src.length || !orderOk()) return;
      const one = src.length === 1;
      const P = showPanel(`
        <div class="tx-panel-h">Duplicate ${one ? esc(src[0].Name) : `${src.length} rules`}</div>
        <div class="tx-prow">
          ${one ? `<label>New name<input data-p="name" value="${esc(src[0].Name)}"></label>` : '<label>Add to names (optional)<input data-p="suffix"></label>'}
          <label>Prefix<input data-p="prefix" placeholder="same as original"></label>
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
      P('cancel').onclick = hidePanel;
      P('go').onclick = () => {
        const chosen = checkedDepts(P('depts'));
        const prefix = P('prefix').value.trim();
        if (mode() !== 'keep' && !chosen.length) return alert('Tick at least one department.');
        const plan = src.flatMap((r) => {
          const name = one ? P('name').value.trim() || r.Name : r.Name + P('suffix').value;
          return mode() === 'each'
            ? chosen.map((d) => makeCopy(r, { name: `${name} - ${d.name}`, prefix, groupIds: [d.id] }))
            : [makeCopy(r, { name, prefix, groupIds: mode() === 'set' ? chosen.map((d) => d.id) : null })];
        });
        if (!confirm(`Create ${plural(plan.length, 'rule')} at the bottom of the list?\n\n${nameList(plan)}`)) return;
        hidePanel();
        createRules(plan);
      };
    };

    // --- Export / import (departments and trunks are matched by name) ---
    $('export').onclick = async () => {
      const src = selected.size ? selRules() : rules;
      const json = JSON.stringify({
        format: '3cx-tools/outbound-rules', version: 1, source: location.host, exported: new Date().toISOString(),
        rules: src.map((r) => {
          const c = clone(r);
          delete c.Id;
          c._departments = (r.GroupIds || []).map((id, i) => depts.find((d) => d.id === id)?.name || r.GroupNames?.[i] || '#' + id);
          c.Routes = (c.Routes || []).map((x) => (routeSet(x) ? { ...x, _trunk: trunkName(x, trunks) } : x));
          return c;
        }),
      }, null, 2);
      download(`outbound-rules-${location.hostname}-${new Date().toISOString().slice(0, 10)}.json`, json);
      status(`Exported ${plural(src.length, 'rule')}.`);
    };

    $('import').onclick = () => {
      if (!orderOk()) return;
      let plan = [];
      let opened = 0;
      const P = showPanel(`
        <div class="tx-panel-h">Import outbound rules</div>
        <div class="tx-prow tx-muted">Choose an export file or paste its contents. Departments and trunks are matched by name.</div>
        <div class="tx-prow"><input type="file" accept=".json,application/json" data-p="file"></div>
        <textarea data-p="json" rows="4"></textarea>
        <div class="tx-prow" style="margin-top:8px"><button data-p="check">Check</button><button data-p="go" class="tx-primary" disabled>Import</button><button data-p="cancel">Cancel</button></div>
        <pre data-p="report" class="tx-report"></pre>`);
      P('cancel').onclick = hidePanel;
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
          if (limited && !c.GroupIds.length && !c.DNRanges?.length) { opened++; warn.push('no department matched, so this rule would apply to EVERYONE'); }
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
          if (rules.some((r) => r.Name === c.Name)) warn.push('a rule with this name already exists');
          plan.push(c);
          return `${warn.length ? '⚠' : '✓'} ${c.Name}` + warn.map((w) => `\n    ${w}`).join('');
        });
        P('report').textContent = lines.join('\n');
        P('go').disabled = false;
      };
      P('go').onclick = () => {
        if (!confirm(`Import ${plural(plan.length, 'rule')} at the bottom of the list?` +
          (opened ? `\n\nNote: ${plural(opened, 'rule')} will apply to everyone, because no department matched.` : ''))) return;
        hidePanel();
        createRules(plan);
      };
    };

    // --- Delete ---
    $('del').onclick = () => {
      const src = selRules();
      if (!src.length || !orderOk()) return;
      if (!confirm(`Delete ${plural(src.length, 'rule')}? This cannot be undone.\n\n${nameList(src)}`)) return;
      hidePanel();
      runAll(src, 'Deleting', (r) => api(`/OutboundRules(${r.Id})`, { method: 'DELETE' }));
    };

    // --- Interaction ---
    $('list').addEventListener('click', (e) => {
      if (busy) return;
      const ed = e.target.closest('[data-edit]');
      if (ed) return openEditor(byId(Number(ed.dataset.edit)));
      const row = e.target.closest('.tx-row');
      if (!row || e.detail > 1) return; // second click of a double-click
      const id = Number(row.dataset.id);
      const idx = shown.findIndex((r) => r.Id === id);
      const on = !selected.has(id);
      const [a, b] = e.shiftKey && lastIdx !== null ? [Math.min(lastIdx, idx), Math.max(lastIdx, idx)] : [idx, idx];
      for (let i = a; i <= b; i++) on ? selected.add(shown[i].Id) : selected.delete(shown[i].Id);
      lastIdx = idx;
      hidePanel(); // an open form belongs to the previous selection
      render();
    });
    $('list').addEventListener('dblclick', (e) => {
      const row = e.target.closest('.tx-row');
      if (row && !busy && !e.target.closest('[data-edit]')) openEditor(byId(Number(row.dataset.id)));
    });
    $('new').onclick = () => openEditor(null);
    $('multi').onclick = () => { const s = selRules(); s.length > 1 ? openMulti(s) : openEditor(s[0]); };
    $('test').onclick = () => ctx.openTool('tester');
    $('search').oninput = () => { lastIdx = null; render(); };
    $('reload').onclick = () => { if (!orderDirty() || confirm('Discard the changed order?')) load(); };

    load();
    return { isDirty: () => busy || orderDirty() || (editing && editDirty) };
  }

  // =====================================================================
  // Tool: Outbound rule tester (simulation only, never places a call)
  // =====================================================================
  const inRanges = (value, ranges) => ranges.some(([a, b]) => Number(value) >= Number(a) && Number(value) <= Number(b));

  const RULE_FIELDS = 'Id,Name,Prefix,Priority,NumberLengthRanges,DNRanges,GroupIds,GroupNames,Routes';
  const EMERGENCY_QUERIES = [`?$select=${RULE_FIELDS}&$orderby=Priority`, '']
    .map((x) => '/OutboundRules/Pbx.GetEmergencyOutboundRules()' + x);

  // Extensions that are not users. Call flow apps (RoutePoint) are system-wide: never in a department.
  const SYSTEM_KINDS = { RoutePoint: 'call flow app', Queue: 'queue', RingGroup: 'ring group', IVR: 'digital receptionist' };
  const SYSTEM_QUERIES = [
    `/Peers?$select=Number,Name,Type&$expand=MemberOf($select=GroupID,Name,IsPrimary)&$filter=${Object.keys(SYSTEM_KINDS).map((k) => `Type eq '${k}'`).join(' or ')}&$orderby=Number`,
    '/CallFlowApps?$select=Number,Name&$orderby=Number',
  ];
  async function loadSystemExtensions() {
    return (await firstWorking(SYSTEM_QUERIES)).map((p) => {
      const type = p.Type || 'RoutePoint';
      return {
        Number: String(p.Number), name: p.Name || '', kind: SYSTEM_KINDS[type], callerId: '',
        depts: type === 'RoutePoint' ? [] : (p.MemberOf || []).filter((g, _, all) => g.IsPrimary || !all.some((x) => x.IsPrimary)).map((g) => ({ id: String(g.GroupID), name: g.Name || '' }))
          .filter((d) => d.name && !isHiddenDept(d.name)),
      };
    }).filter((p) => p.kind);
  }

  const ruleNumbers = (r) => String(r.Prefix || '').split(/[,;\s]+/).filter(Boolean);

  function testRule(r, num, ext, deptIds, depts, emergency = false) {
    const any = { ok: true, any: true, text: 'any' };
    const prefixes = ruleNumbers(r);
    const len = rangesToText(r.NumberLengthRanges);
    const dn = rangesToText(r.DNRanges);
    const checks = {
      prefix: prefixes.length ? { ok: prefixes.some((p) => (emergency ? num === p : num.startsWith(p))), text: prefixes.join(', ') } : emergency ? { ok: false, text: 'no number set' } : any,
      len: len ? { ok: inRanges(num.length, parseRanges(len)), text: len } : any,
      dn: dn ? { ok: /^\d+$/.test(ext) && inRanges(ext, parseRanges(dn)), text: dn } : any,
      dept: r.GroupIds?.length ? { ok: r.GroupIds.some((id) => deptIds.includes(id)), text: ruleDepts(r, depts).join(', ') } : any,
    };
    // Extensions and departments are alternatives in 3CX: when a rule has both, one match is enough
    if (dn && r.GroupIds?.length) {
      if (checks.dn.ok) checks.dept.soft = !checks.dept.ok;
      else if (checks.dept.ok) checks.dn.soft = true;
    }
    return { r, emergency, checks, match: Object.values(checks).every((c) => c.ok || c.soft) };
  }

  // Caller ID in the order 3CX documents: outbound rule, user, default of the trunk, main trunk number.
  // value null = not known, '' = empty in 3CX
  function callerIdOf(route, ext, user, trunk) {
    const known = (v, has, why) => (has && v !== undefined ? { value: String(v || '').trim() } : { value: null, why });
    const sources = [
      { value: String(route.CallerID || '').trim(), from: 'outbound rule' },
      { ...known(user?.callerId, user, !ext ? 'no extension' : user ? 'not available' : 'unknown user'), from: 'user' },
      { ...known(trunk?.callerId, trunk, 'not available'), from: 'trunk default' },
      { ...known(trunk?.mainNumber, trunk, 'not available'), from: 'main trunk number' },
    ];
    // An unknown source stops the search: anything after it would be a guess
    const used = sources.find((x) => x.value !== '');
    return { sources, used };
  }

  function mountTester(root) {
    root.innerHTML = `
      <div class="tx-top">
        <label>Dialed number<input data-r="num" placeholder="0612345678, 0031201234567" style="width:320px"></label>
        <label>From extension<input data-r="ext" list="tx-ext-list" placeholder="e.g. 101" style="width:190px" autocomplete="off"><datalist id="tx-ext-list" data-r="extlist"></datalist></label>
        <label>Department<select data-r="dept"><option value="">From extension</option></select></label>
        <button data-r="move" class="tx-b" style="display:none"></button>
      </div>
      <div class="tx-scroll tx-out" data-r="out"></div>
      <div class="tx-foot"><span data-r="status" class="tx-status"></span><span class="sp"></span><button data-r="reload">Reload</button></div>`;
    const $ = refs(root);
    let data = { rules: [], depts: [], trunks: [] };
    let users = [];     // everything that can call out: users and system extensions
    let emergency = [];
    let emergencyLoaded = false;
    let ready = false;
    let moving = false;

    async function load() {
      ready = false;
      $('status').textContent = 'Loading rules and users...';
      try {
        data = await loadOutbound(TRUNKS_TESTER);
        const notes = [];
        const part = (p, what) => p.catch(() => { notes.push(`${what} could not be loaded.`); return null; });
        const [list, system, sos] = await Promise.all([
          part(loadUserList(USERS_TESTER), 'Users'),
          part(loadSystemExtensions(), 'Call flow apps and other system extensions'),
          part(firstWorking(EMERGENCY_QUERIES), 'Emergency numbers'),
        ]);
        const known = list?.users || [];
        users = [...known, ...(system || []).filter((p) => !known.some((u) => u.Number === p.Number))].sort((a, b) => cmp(a.Number, b.Number));
        // Emergency rules go first; some 3CX versions may also return them in the normal list
        const sosRules = [...(sos || []).map(stripOdata), ...data.rules.filter((r) => r.EmergencyRule)];
        emergency = sosRules.filter((r, k) => sosRules.findIndex((x) => x.Id === r.Id) === k).sort(byPrio);
        data.rules = data.rules.filter((r) => !emergency.some((e) => e.Id === r.Id));
        emergencyLoaded = !!sos || emergency.length > 0;
        const note = notes.map((n) => ' ' + n).join('');
        $('extlist').innerHTML = users.map((u) => `<option value="${esc(u.Number)}">${esc(u.name)}${u.kind ? ` (${u.kind})` : ''}</option>`).join('');
        const keep = $('dept').value;
        $('dept').innerHTML = '<option value="">From extension</option>' + data.depts.map((d) => `<option value="${esc(d.id)}">${esc(d.name)}</option>`).join('');
        $('dept').value = keep;
        if ($('dept').selectedIndex < 0) $('dept').value = '';
        ready = true;
        $('status').textContent = 'Simulation, no call is placed. The trunk template or provider can still change the caller ID.' + note;
        run();
      } catch (e) { $('status').textContent = 'Error: ' + e.message; }
    }

    // What one route does with a number: digits sent, caller ID and where that comes from
    function routeInfo(x, num, ext, user) {
      const trunk = data.trunks.find((t) => t.id === x.TrunkId && !t.ruleOnly);
      const { sources, used } = callerIdOf(x, ext, user, trunk);
      const callerId = !used ? '<span class="tx-no">none set</span>'
        : used.value === null ? `<span class="tx-muted">depends on ${used.from}</span>`
        : `<b>${esc(used.value)}</b> <span class="tx-muted">from ${used.from}</span>`;
      return { trunk, sources, used, callerId, name: esc(trunkName(x, data.trunks)),
        dials: esc((x.Prepend || '') + num.slice(Number(x.StripDigits) || 0) + (x.Append || '')) };
    }

    // All rules in the order 3CX checks them: emergency rules are forced, so they are always on top.
    // Fields that nothing was entered for are listed, but not judged.
    function ruleList(all, hit, num, ext, user) {
      const from = !!(num || ext || $('dept').value);
      const cell = (c, judge = true) => {
        const plain = !judge || c.any || c.soft;
        return `<div class="tx-wrap ${plain ? 'tx-faint' : c.ok ? 'tx-ok' : 'tx-no'}"${c.soft ? ' title="No match, but the extension or the department is enough"' : ''}>${plain ? '' : c.ok ? '✓ ' : '✕ '}${esc(c.text)}</div>`;
      };
      const routes = (r) => (r.Routes || []).filter(routeSet).map((x) => {
        const { name, used } = routeInfo(x, num, ext, user);
        const cid = !used ? 'no caller ID' : used.value === null ? `depends on ${used.from}` : used.value;
        return `<div>${name} <span class="tx-faint">${esc(cid)}</span></div>`;
      }).join('') || '<span class="tx-faint">No trunk</span>';
      const none = emergency.length ? '' : `<div class="tx-r" style="--cols:1fr"><div class="tx-no">${emergencyLoaded
        ? 'No emergency numbers are set in 3CX.' : 'Emergency numbers could not be loaded.'}</div></div>`;
      return `<div class="tx-list" style="--cols:36px minmax(150px,1.3fr) minmax(80px,.8fr) 70px minmax(90px,.8fr) minmax(110px,1fr) minmax(190px,1.5fr) 96px">
        <div class="tx-r tx-h" style="position:static"><div>#</div><div>Rule</div><div>Prefix</div><div>Length</div><div>Extension</div><div>Department</div><div>Trunk and caller ID</div><div>Result</div></div>
        ${none}${all.map((t) => `<div class="tx-r ${t === hit ? 'tx-hitrow' : ''}"><div class="tx-faint">${t.emergency ? '' : data.rules.indexOf(t.r) + 1}</div>
          <div class="tx-wrap">${t.emergency ? '<span class="tx-badge rem">emergency</span> ' : ''}${esc(t.r.Name)}</div>
          ${cell(t.checks.prefix, !!num)}${cell(t.checks.len, !!num)}${cell(t.checks.dn, from)}${cell(t.checks.dept, from)}<div class="tx-wrap">${routes(t.r)}</div>
          <div>${t === hit ? '<span class="tx-badge new">used</span>' : num && t.match ? '<span class="tx-badge" title="Also matches, but a rule above it is used first">later match</span>' : ''}</div></div>`).join('')}
      </div>`;
    }

    function routeTable(routes, num, ext, user) {
      const notes = [];
      const rows = routes.map((x, i) => {
        const { trunk, sources, used, callerId, name, dials } = routeInfo(x, num, ext, user);
        if (trunk?.reformats) notes.push(`${trunk.name} has caller ID reformatting rules, so the number it sends can look different.`);
        if (user?.kind && used?.from !== 'outbound rule') notes.push(`If this ${user.kind} forwards an incoming call, the original caller's number may be sent instead, depending on the trunk settings.`);
        return `<div class="tx-r"><div class="tx-faint">${i ? 'then' : 'first'}</div><div class="tx-wrap"><b>${name}</b></div>
          <div class="tx-wrap"><code>${dials}</code></div><div class="tx-wrap">${callerId}</div>
          ${sources.map((c) => `<div class="tx-wrap ${c === used && c.value ? 'tx-ok' : 'tx-faint'}">${esc(c.value === null ? c.why : c.value || '–')}</div>`).join('')}</div>`;
      }).join('');
      return `<div class="tx-list tx-cid" style="--cols:50px minmax(110px,1fr) minmax(120px,1fr) minmax(170px,1.5fr) repeat(4,minmax(95px,.9fr))">
        <div class="tx-r tx-h" style="position:static"><div></div><div>Trunk</div><div>Dials</div><div>Caller ID</div><div>Outbound rule</div><div>User</div><div>Trunk default</div><div>Main number</div></div>
        ${rows}</div>${[...new Set(notes)].map((n) => `<div class="tx-muted" style="margin:-4px 0 12px">${esc(n)}</div>`).join('')}`;
    }

    function run() {
      if (!ready) return;
      const nums = $('num').value.split(/[,;\n]+/).map((n) => n.replace(/[^\d+*#]/g, '')).filter(Boolean);
      const ext = $('ext').value.trim();
      const user = users.find((u) => u.Number === ext);
      // First option = the departments the user is in now; any other option is a what-if and changes nothing in 3CX
      const currentIds = (user?.depts || []).map((d) => Number(d.id));
      const currentNames = (user?.depts || []).map((d) => d.name).join(', ') || 'no department (system-wide)';
      $('dept').options[0].text = user ? `Current: ${currentNames}` : 'From extension';
      const picked = Number($('dept').value) || null;
      const pickedName = picked && data.depts.find((d) => d.id === picked)?.name;
      const deptIds = picked ? [picked] : currentIds;
      const canMove = picked && user && !user.kind && !currentIds.includes(picked);
      $('move').style.display = canMove ? '' : 'none';
      $('move').textContent = `Move user to ${pickedName}`;
      $('move').disabled = moving;
      const who = ext && (user ? `${ext} ${user.name}${user.kind ? ` (${user.kind})` : ''}` : `${ext} (unknown extension, tested without department)`);
      const from = [who, picked ? `tested in ${pickedName}` : user && currentNames].filter(Boolean).join(', ');
      const ruleLabel = (t) => (!t ? 'no matching rule' : t.emergency ? `emergency rule: ${t.r.Name || t.r.Prefix}` : `rule ${data.rules.indexOf(t.r) + 1}: ${t.r.Name}`);

      const testAll = (num, ids) => [
        ...emergency.map((r) => testRule(r, num, ext, ids, data.depts, true)),
        ...data.rules.map((r) => testRule(r, num, ext, ids, data.depts))];

      if (!nums.length) {
        $('out').innerHTML = `<section class="tx-res"><h3>Enter a number to see which rule 3CX would use.</h3>${ruleList(testAll('', deptIds), null, '', ext, user)}</section>`;
        return;
      }
      $('out').innerHTML = nums.map((num) => {
        const all = testAll(num, deptIds);
        const hit = all.find((t) => t.match);
        const routes = (hit?.r.Routes || []).filter(routeSet);
        let compare = '';
        if (picked && user) {
          const now = testAll(num, currentIds).find((t) => t.match);
          compare = `<div class="tx-now">Current department (${esc(currentNames)}): ` + (now?.r === hit?.r
            ? 'same result' : `<b>${esc(ruleLabel(now))}</b>`) + '</div>';
        }
        const head = hit
          ? `<div class="tx-hit">Uses ${esc(ruleLabel(hit))}</div>` + (routes.length
            ? routeTable(routes, num, ext, user)
            : '<div class="tx-miss">This rule has no trunk, so the call has no route out.</div>')
          : '<div class="tx-miss">No rule matches this number.</div>';
        return `<section class="tx-res"><h3>${esc(num)} <span class="tx-muted">${from ? 'from ' + esc(from) : 'no extension given'}</span></h3>${compare}${head}
          ${ruleList(all, hit, num, ext, user)}</section>`;
      }).join('');
    }

    // Move the user to the picked department, keeping the role. Reads the user again before and after,
    // because the API does not document what happens to the other entries in Groups.
    async function readUser(ext) {
      const [u] = (await firstWorking(['Id,PrimaryGroupId', 'Id'].map((f) =>
        `/Users?$filter=Number eq '${ext}'&$select=${f}&$expand=Groups($select=GroupId,Name;$expand=Rights($select=RoleName))`))).map(stripOdata);
      if (!u) throw new Error('user not found');
      return { ...u, shown: u.Groups.filter((g) => !isHiddenDept(g.Name)), hidden: u.Groups.filter((g) => isHiddenDept(g.Name)) };
    }
    async function moveUser() {
      const user = users.find((u) => u.Number === $('ext').value.trim());
      const target = data.depts.find((d) => d.id === Number($('dept').value));
      if (!user || user.kind || !target || moving) return;
      const say = (m) => { $('status').textContent = m; };
      const who = `${user.Number} ${user.name}`;
      const names = (u) => u.shown.map((g) => g.Name).join(', ') || 'none';
      moving = true;
      run();
      let sent = false;
      let done = '';
      try {
        say('Reading the user...');
        const u = await readUser(user.Number);
        const role = u.shown[0]?.Rights?.RoleName;
        if (u.shown.length > 1) return say(`${who} has a role in several departments. Change this in 3CX itself. Nothing was changed.`);
        if (!role) return say(`The role of ${who} could not be read. Nothing was changed.`);
        if (!confirm(`Move ${who} to ${target.name}?\n\nFrom: ${names(u)}\nTo: ${target.name}\nRole: ${role} (stays the same)\n\n` +
          'This changes the user in 3CX. Office hours, holidays and what the user can see may change with it.')) return say('Not moved.');
        say(`Moving ${who}...`);
        const entry = (g) => (g.Rights?.RoleName ? { GroupId: g.GroupId, Rights: { RoleName: g.Rights.RoleName } } : { GroupId: g.GroupId });
        sent = true;
        await api(`/Users(${u.Id})`, { method: 'PATCH', body: JSON.stringify({
          Id: u.Id, ...(u.PrimaryGroupId == null ? {} : { PrimaryGroupId: target.id }), Groups: [{ GroupId: target.id, Rights: { RoleName: role } }, ...u.hidden.map(entry)],
        }) });
        const after = await readUser(user.Number);
        const ok = (after.PrimaryGroupId == null || after.PrimaryGroupId === target.id) && after.shown.length === 1 && after.shown[0].GroupId === target.id && after.shown[0].Rights?.RoleName === role;
        done = ok ? `${who} is now in ${target.name}, role ${role}.`
          : `Check ${who} in 3CX: the result is not as expected. Main department now: ${data.depts.find((d) => d.id === after.PrimaryGroupId)?.name || 'unknown'}. Role in: ${names(after)}. Role: ${after.shown[0]?.Rights?.RoleName || 'unknown'}.`;
        $('dept').value = '';
      } catch (e) {
        done = `Error: ${e.message}` + (sent ? `\nCheck the department of ${who} in 3CX.` : '\nNothing was changed.');
      } finally {
        moving = false;
        if (sent) await load();
        else run();
        if (done) say(done);
      }
    }

    for (const r of ['num', 'ext']) $(r).oninput = run;
    $('dept').onchange = run;
    $('move').onclick = moveUser;
    $('reload').onclick = load;
    load();
    return { isDirty: () => moving };
  }

  // =====================================================================
  // Tool: User memberships (which queues / ring groups is a user in) + queue login/logout
  // =====================================================================
  function mountMemberships(root) {
    root.innerHTML = `
      <div class="tx-top">
        <label>Search<input data-r="search" placeholder="number, name, group" style="width:220px"></label>
        <label>Department<select data-r="dept"><option value="">All departments</option></select></label>
        <label>Member of<select data-r="group" style="max-width:260px"></select></label>
        <label>Queue status<select data-r="qs"><option value="">Any</option><option value="LoggedIn">Logged in</option><option value="LoggedOut">Logged out</option></select></label>
      </div>
      <div class="tx-tools">
        <button data-r="selall">Check visible</button>
        <button data-r="selnone">Uncheck all</button>
        <span class="tx-sep"></span>
        <button data-r="login">Log in to all queues</button>
        <button data-r="logout">Log out of all queues</button>
        <span class="tx-sep"></span>
        <button data-r="qin">Log in to queue</button>
        <button data-r="qout">Log out of queue</button>
        <span class="sp"></span><span data-r="counts" class="tx-muted"></span>
      </div>
      <div class="tx-scroll tx-list" data-r="list"></div>
      <div class="tx-foot"><span data-r="status" class="tx-status"></span><span class="sp"></span><button data-r="reload">Reload</button></div>`;
    const $ = refs(root);
    const status = (m) => { $('status').textContent = m; };
    let users = [], queueList = [], shown = [], selected = new Set(), hasStatus = false, busy = false, lastIdx = null;
    // Login status per queue, from the web client connection (see openQueueFeed)
    let feed = null, feedPromise = null, feedError = '', destroyed = false, renderTimer = null;

    // One connection at a time; kept open while the tool is open, so the status stays live
    function connectFeed() {
      if (feed && !feed.closed) return Promise.resolve();
      feedPromise ||= openQueueFeed({
        onChange: () => { if (!renderTimer) renderTimer = setTimeout(() => { renderTimer = null; render(); }, 150); },
        onClose: () => { feedError = 'The live status per queue stopped. Click Reload to reconnect.'; render(); status(feedError); },
      }).then((f) => {
        if (destroyed) return f.close();
        feed = f;
        feedError = '';
      }, (e) => { feed = null; feedError = 'Status per queue not available: ' + e.message; })
        .finally(() => { feedPromise = null; });
      return feedPromise;
    }

    // true = logged in to this queue, false = logged out, null = unknown. A user who is logged out of all queues
    // (QueueStatus) takes no calls from any queue, whatever the queue itself says.
    function inQueue(u, g) {
      const on = feed?.state.get(g.id)?.get(u.id);
      if (on === undefined) return null;
      return on && u.queueStatus !== 'LoggedOut';
    }

    function feedSummary() {
      if (!feed) return feedError || 'Loading the status per queue...';
      const known = queueList.filter((g) => feed.state.has(g.Id)).length;
      return `Status per queue (live) for ${known} of ${plural(queueList.length, 'queue')}` +
        (known < queueList.length ? '. You only see the status of queues you are an agent or manager of.' : '.');
    }

    async function load(message) {
      status('Loading users, queues and ring groups...');
      const feedReady = connectFeed(); // never rejects; the list does not wait for it
      try {
        const [list, queues, rings] = await Promise.all([
          loadUserList(USERS_MEMBERSHIPS),
          firstWorking(groupQueries('Queues', 'Agents', 'Number')),
          firstWorking(groupQueries('RingGroups', 'Members', 'Number')),
        ]);
        if (destroyed) return;
        const index = (groups, field) => {
          const m = new Map();
          groups.forEach((g) => (g[field] || []).forEach((x) => {
            const n = String(x.Number);
            if (!m.has(n)) m.set(n, []);
            m.get(n).push({ id: g.Id, num: String(g.Number), name: g.Name });
          }));
          return m;
        };
        const q = index(queues, 'Agents'), r = index(rings, 'Members');
        queueList = queues;
        users = list.users.map((u) => ({ ...u, queues: q.get(u.Number) || [], rings: r.get(u.Number) || [] }));
        hasStatus = users.some((u) => u.queueStatus);
        const fill = (el, html) => { const v = $(el).value; $(el).innerHTML = html; $(el).value = v; if ($(el).selectedIndex < 0) $(el).selectedIndex = 0; };
        const opts = (gs) => gs.map((g) => `<option value="${esc(g.Number)}">${esc(g.Number)} ${esc(g.Name)}</option>`).join('');
        fill('dept', '<option value="">All departments</option>' + list.depts.map((d) => `<option value="${esc(d.id)}">${esc(d.name)}</option>`).join(''));
        fill('group', `<option value="">Anything</option><option value="none">No queue or ring group</option>
          <optgroup label="Queues">${opts(queues)}</optgroup><optgroup label="Ring groups">${opts(rings)}</optgroup>`);
        selected = new Set([...selected].filter((n) => users.some((u) => u.Number === n)));
        lastIdx = null; // the list may have changed, so the shift-click anchor is no longer valid
        const summary = () => `${plural(users.length, 'user')}, ${plural(queues.length, 'queue')}, ${plural(rings.length, 'ring group')}.` +
          (hasStatus ? '' : ' This 3CX version does not return a queue status, so login and logout are off.') + '\n' + feedSummary();
        $('qs').disabled = !hasStatus && !feed;
        render();
        status(message || summary());
        await feedReady;
        if (destroyed) return;
        $('qs').disabled = !hasStatus && !feed;
        render();
        if (!message) status(summary());
      } catch (e) { status('Error: ' + e.message); }
    }

    function render() {
      const q = $('search').value.trim().toLowerCase(), dept = $('dept').value, group = $('group').value, qs = $('qs').value;
      // With a queue picked under "Member of", the queue status filter looks at that queue only
      const fq = feed && queueList.find((g) => String(g.Number) === group);
      const byQueue = fq && feed.state.has(fq.Id) ? { id: fq.Id } : null;
      shown = users.filter((u) => {
        const all = [...u.queues, ...u.rings];
        if (q && !q.split(/\s+/).every((w) => `${u.Number} ${u.name} ${all.map((g) => `${g.num} ${g.name}`).join(' ')}`.toLowerCase().includes(w))) return false;
        if (dept && !u.depts.some((d) => d.id === dept)) return false;
        if (group === 'none' ? all.length : group && !all.some((g) => g.num === group)) return false;
        if (!qs) return true;
        if (byQueue) { const on = inQueue(u, byQueue); return on !== null && on === (qs === 'LoggedIn'); }
        return u.queueStatus === qs;
      });
      const tags = (gs) => gs.map((g) => `<span class="tx-tag">${esc(g.num)} ${esc(g.name)}</span>`).join('') || '<span class="tx-faint">–</span>';
      // A queue with a live status can be clicked: it logs the user in to or out of that queue only
      const queueTags = (u) => u.queues.map((g) => {
        const on = inQueue(u, g);
        if (on === null) return `<span class="tx-tag" title="No live status: you are not an agent or manager of this queue">${esc(g.num)} ${esc(g.name)}</span>`;
        const set = feed.state.get(g.id).get(u.id); // the queue's own setting, without the overall status
        const why = on ? 'Logged in to this queue' : !set ? 'Logged out of this queue' : 'Logged out of all queues (this queue itself is on)';
        const click = feed.closed || busy ? '' : set ? ' Click to log out of this queue.' : ' Click to log in to this queue.';
        return `<span class="tx-tag" ${click ? `data-q="${esc(g.id)}"` : ''} title="${why}.${click}"><span class="tx-dot ${on ? 'on' : ''}"></span>${esc(g.num)} ${esc(g.name)}</span>`;
      }).join('') || '<span class="tx-faint">–</span>';
      const list = $('list');
      list.style.setProperty('--cols', '38px 70px minmax(140px,1fr) minmax(110px,.8fr) minmax(200px,1.8fr) minmax(180px,1.4fr) 110px');
      list.innerHTML = `<div class="tx-r tx-h"><div></div><div>Number</div><div>Name</div><div>Department</div><div>Queues</div><div>Ring groups</div><div>Queue status</div></div>` +
        (shown.map((u) => {
          const s = selected.has(u.Number), d = u.depts.map((x) => x.name).join(', ');
          const st = u.queueStatus === 'LoggedIn' ? '<span class="tx-badge new">logged in</span>' : u.queueStatus === 'LoggedOut' ? '<span class="tx-badge off">logged out</span>' : '';
          return `<div class="tx-r tx-row ${s ? 'sel' : ''}" data-n="${esc(u.Number)}">
            <div><input type="checkbox" tabindex="-1" ${s ? 'checked' : ''}></div><div><b>${esc(u.Number)}</b></div>
            <div title="${esc(u.name)}">${esc(u.name)}</div><div title="${esc(d)}">${esc(d)}</div>
            <div class="tx-wrap">${queueTags(u)}</div><div class="tx-wrap">${tags(u.rings)}</div><div>${st}</div></div>`;
        }).join('') || '<div class="tx-empty">No users match the filters.</div>');
      $('counts').textContent = `${shown.length} visible · ${selected.size} selected`;
      for (const r of ['login', 'logout']) $(r).disabled = !selected.size || !hasStatus || busy;
      // Log in to / out of one queue: the queue picked under "Member of", only with its live status
      const pq = queueList.find((g) => String(g.Number) === group);
      const why = !pq ? 'Pick a queue under Member of first, or click a queue in the list.'
        : !feed || feed.closed ? feedError || 'Waiting for the live status per queue...'
        : !byQueue ? `There is no live status for queue ${pq.Number}: you are not an agent or manager of it.` : '';
      $('qin').textContent = pq ? `Log in to ${pq.Number}` : 'Log in to queue';
      $('qout').textContent = pq ? `Log out of ${pq.Number}` : 'Log out of queue';
      $('qin').title = why || `Log the selected users in to queue ${pq.Number} ${pq.Name || ''}; their other queues stay as they are`;
      $('qout').title = why || `Log the selected users out of queue ${pq.Number} ${pq.Name || ''}; their other queues stay as they are`;
      for (const r of ['qin', 'qout']) $(r).disabled = !!why || !selected.size || busy;
      $('reload').disabled = busy;
    }

    // Log users in to or out of one queue, over the web client connection. Each change counts as done once the
    // live status shows it. picked: the users to change (the selection, or the user whose queue was clicked).
    async function setQueueLogin(g, picked, on) {
      if (!g || !feed || feed.closed || !feed.state.has(g.Id) || busy) return;
      const word = on ? 'in to' : 'out of';
      const name = `${g.Number} ${g.Name || ''}`.trim();
      const agents = () => feed?.state.get(g.Id);
      const members = picked.filter((u) => u.queues.some((x) => x.id === g.Id));
      const todo = members.filter((u) => agents()?.get(u.id) !== on);
      const skipped = picked.length - members.length;
      if (!todo.length) return alert(`Nothing to do: the selected users are already logged ${word} queue ${name}` + (skipped ? ' or are not in it.' : '.'));
      const ask = picked.length === 1
        ? `Log ${todo[0].Number} ${todo[0].name} ${word} queue ${name}? Their other queues stay as they are.`
        : `Log ${plural(todo.length, 'user')} ${word} queue ${name}? Their other queues stay as they are.` +
          (skipped ? `\n${plural(skipped, 'selected user')} not in this queue will be skipped.` : '') +
          `\n\n${todo.map((u) => `${u.Number} ${u.name}`).join('\n')}`;
      if (!confirm(ask)) return;
      busy = true;
      render();
      const errors = [];
      for (let i = 0; i < todo.length; i++) {
        const u = todo[i];
        status(`Logging ${word} ${g.Number} ${i + 1}/${todo.length}: ${u.Number} ${u.name}`);
        try {
          await feed.send(pbRequest(132, [8, ...pbVarint(g.Id), 16, ...pbVarint(u.id), 24, on ? 1 : 0]));
          if (!(await feed.waitFor(() => agents()?.get(u.id) === on, 5000))) errors.push(`${u.Number}: 3CX did not confirm the change.`);
        } catch (e) { errors.push(`${u.Number}: ${e.message}`); }
      }
      busy = false;
      await load('Checking...'); // the overall queue status (XAPI) can change with it
      if ($('status').textContent.startsWith('Error')) return;
      // Report what 3CX now shows, not what was sent
      const done = todo.filter((t) => agents()?.get(t.id) === on);
      const allOut = done.filter((t) => users.find((u) => u.Number === t.Number)?.queueStatus === 'LoggedOut').length;
      status(`${done.length} of ${plural(todo.length, 'user')} now logged ${word} queue ${name}.` +
        (on && allOut ? ` ${allOut} of them still ${allOut === 1 ? 'shows' : 'show'} as logged out of all queues in the Queue status column.` : '') +
        (errors.length ? `\n${errors.join('\n')}` : ''));
    }

    async function setStatus(value) {
      const word = value === 'LoggedIn' ? 'in' : 'out';
      const todo = users.filter((u) => selected.has(u.Number) && u.queues.length && u.queueStatus !== value);
      if (!todo.length) return alert(`Nothing to do: the selected users are already logged ${word} or are not in a queue.`);
      if (!confirm(`Log ${word} ${plural(todo.length, 'user')}? This applies to all queues of each user.\n\n${todo.map((u) => `${u.Number} ${u.name}`).join('\n')}`)) return;
      busy = true;
      render();
      const errors = [];
      for (let i = 0; i < todo.length; i++) {
        const u = todo[i];
        status(`Logging ${word} ${i + 1}/${todo.length}: ${u.Number} ${u.name}`);
        try { await api(`/Users(${u.id})`, { method: 'PATCH', body: JSON.stringify({ Id: u.id, QueueStatus: value }) }); }
        catch (e) { errors.push(`${u.Number}: ${e.message}`); }
      }
      busy = false;
      await load('Checking...');
      // Report what 3CX now returns, not what was sent
      const ok = todo.filter((t) => users.find((u) => u.Number === t.Number)?.queueStatus === value).length;
      if ($('status').textContent.startsWith('Error')) return;
      status(`${ok} of ${plural(todo.length, 'user')} now logged ${word}.` + (errors.length ? `\n${errors.join('\n')}` : ''));
    }

    $('list').addEventListener('click', (e) => {
      const row = e.target.closest('.tx-row');
      if (!row || busy) return;
      const tag = e.target.closest('[data-q]');
      if (tag) { // a queue of this user: log in to or out of that queue only
        const u = users.find((x) => x.Number === row.dataset.n), g = queueList.find((x) => String(x.Id) === tag.dataset.q);
        if (u && g) setQueueLogin(g, [u], !feed?.state.get(g.Id)?.get(u.id));
        return;
      }
      const idx = shown.findIndex((u) => u.Number === row.dataset.n);
      const on = !selected.has(row.dataset.n);
      const [a, b] = e.shiftKey && lastIdx !== null ? [Math.min(lastIdx, idx), Math.max(lastIdx, idx)] : [idx, idx];
      for (let i = a; i <= b; i++) on ? selected.add(shown[i].Number) : selected.delete(shown[i].Number);
      lastIdx = idx;
      render();
    });
    $('search').oninput = () => { lastIdx = null; render(); };
    for (const r of ['dept', 'group', 'qs']) $(r).onchange = () => { lastIdx = null; render(); };
    $('selall').onclick = () => { shown.forEach((u) => selected.add(u.Number)); render(); };
    $('selnone').onclick = () => { selected.clear(); render(); };
    $('login').onclick = () => setStatus('LoggedIn');
    $('logout').onclick = () => setStatus('LoggedOut');
    const pickedQueue = () => queueList.find((x) => String(x.Number) === $('group').value);
    const selectedUsers = () => users.filter((u) => selected.has(u.Number));
    $('qin').onclick = () => setQueueLogin(pickedQueue(), selectedUsers(), true);
    $('qout').onclick = () => setQueueLogin(pickedQueue(), selectedUsers(), false);
    $('reload').onclick = () => load();
    load();
    return {
      isDirty: () => busy,
      destroy: () => { destroyed = true; clearTimeout(renderTimer); feed?.close(); },
    };
  }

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

  function mountHolidays(root) {
    root.innerHTML = `
      <div class="tx-top">
        <label>Search holidays
          <input data-r="hsearch" placeholder="name or date" style="min-width:200px">
        </label>
        <label>Filter departments
          <input data-r="dsearch" placeholder="department name" style="min-width:200px">
        </label>
      </div>
      <div class="tx-tools">
        <span class="tx-muted">Copy holidays from</span>
        <select data-r="src" style="min-width:180px"></select>
        <span class="tx-muted">to ticked departments:</span>
        <select data-r="mode"><option value="merge">Merge (add missing)</option><option value="replace">Replace</option></select>
        <button data-r="copy">Apply</button>
        <span style="width:12px"></span>
        <button data-r="tickall">Tick visible departments</button>
        <button data-r="ticknone">Untick all</button>
        <button data-r="revert">Undo changes</button>
        <span class="sp"></span>
        <span data-r="counts" class="tx-muted"></span>
      </div>
      <div class="tx-note" data-r="note" style="display:none"></div>
      <div class="tx-scroll" data-r="matrix"></div>
      <div class="tx-foot">
        <span data-r="status" class="tx-status"></span>
        <span class="sp"></span>
        <span class="tx-muted">Click a cell to toggle · <b>+</b>/<b>−</b> on a row applies to ticked departments</span>
        <button data-r="reload">Reload</button>
        <button data-r="save" class="tx-primary" disabled>Save</button>
      </div>`;

    const $ = refs(root);
    const status = (m) => { $('status').textContent = m; };
    let depts = []; // { id, name, items: [], byKey: Map }
    let rowsMap = new Map(); // key -> { key, item, global }
    let rows = [];
    let orig = {};
    let sel = {};
    let targets = new Set();
    let vDepts = [];

    const changes = () => depts
      .map((d) => ({ d, add: [...sel[d.id]].filter((k) => !orig[d.id].has(k)), del: [...orig[d.id]].filter((k) => !sel[d.id].has(k)) }))
      .filter((c) => c.add.length || c.del.length);

    async function load() {
      try {
        status('Loading departments and holidays...');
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

        rowsMap = new Map();
        stripOdata(globals).forEach((h) => { const k = holidayKey(h); if (!rowsMap.has(k)) rowsMap.set(k, { key: k, item: h, global: true }); });
        depts.forEach((d) => d.items.forEach((h) => { const k = holidayKey(h); if (!rowsMap.has(k)) rowsMap.set(k, { key: k, item: h, global: false }); }));
        rows = [...rowsMap.values()].sort((a, b) => cmp(holidaySort(a.item), holidaySort(b.item)) || cmp(a.item.Name, b.item.Name));

        orig = {}; sel = {};
        depts.forEach((d) => { orig[d.id] = new Set(d.byKey.keys()); sel[d.id] = new Set(orig[d.id]); });
        targets = new Set([...targets].filter((id) => depts.some((d) => String(d.id) === id)));

        const keepSrc = $('src').value;
        $('src').innerHTML = depts.map((d) => `<option value="${esc(d.id)}">${esc(d.name)} (${d.items.length})</option>`).join('');
        if (keepSrc && depts.some((d) => String(d.id) === keepSrc)) $('src').value = keepSrc;

        const note = $('note');
        if (!globals.length) {
          note.style.display = 'block';
          note.textContent = 'No global holiday list could be read; only holidays already used by a department are shown.';
        } else note.style.display = 'none';

        render();
        status(`Loaded ${depts.length} departments, ${rows.length} holidays.`);
      } catch (e) {
        status('Error: ' + e.message);
      }
    }

    function render() {
      const hq = $('hsearch').value.trim().toLowerCase();
      const dq = $('dsearch').value.trim().toLowerCase();
      const vRows = rows.filter((r) => !hq || `${r.item.Name} ${holidayDate(r.item)}`.toLowerCase().includes(hq));
      vDepts = depts.filter((d) => !dq || d.name.toLowerCase().includes(dq));

      const m = $('matrix');
      const html = [];
      html.push('<div class="mh corner">Holiday \\ Department</div>');
      for (const d of vDepts) {
        const id = String(d.id);
        const a = [...sel[d.id]].filter((k) => !orig[d.id].has(k)).length;
        const r = [...orig[d.id]].filter((k) => !sel[d.id].has(k)).length;
        html.push(`<div class="mh ${targets.has(id) ? 'tgt' : ''}" title="${esc(d.name)}">
          <label><input type="checkbox" data-tgt="${esc(id)}" ${targets.has(id) ? 'checked' : ''}><span class="n">${esc(d.name)}</span></label>
          <small>${sel[d.id].size} holiday${sel[d.id].size === 1 ? '' : 's'}${a || r ? ` · +${a}/−${r}` : ''}</small></div>`);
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
      if (!vRows.length) html.push(`<div class="tx-empty" style="grid-column:1/-1">No holidays found.</div>`);
      m.innerHTML = `<div class="tx-matrix">${html.join('')}</div>`;
      m.firstChild.style.setProperty('--cols', `minmax(240px,300px) repeat(${vDepts.length}, minmax(110px,140px))`);

      const ch = changes();
      $('counts').textContent = `${vRows.length} holidays · ${vDepts.length} departments · ${targets.size} ticked · ${ch.length} department(s) changed`;
      $('save').disabled = !ch.length;
    }

    const findDept = (id) => depts.find((d) => String(d.id) === String(id));
    const targetDepts = () => depts.filter((d) => targets.has(String(d.id)));

    $('matrix').addEventListener('click', (e) => {
      const tgt = e.target.closest('[data-tgt]');
      if (tgt) { const id = tgt.dataset.tgt; tgt.checked ? targets.add(id) : targets.delete(id); return render(); }
      const add = e.target.closest('[data-radd]');
      const del = e.target.closest('[data-rdel]');
      if (add || del) {
        const list = targetDepts();
        if (!list.length) return alert('Tick one or more departments in the header first.');
        const k = (add || del).dataset[add ? 'radd' : 'rdel'];
        list.forEach((d) => (add ? sel[d.id].add(k) : sel[d.id].delete(k)));
        return render();
      }
      const cell = e.target.closest('.mc');
      if (cell) {
        const d = findDept(cell.dataset.d);
        const k = cell.dataset.k;
        sel[d.id].has(k) ? sel[d.id].delete(k) : sel[d.id].add(k);
        render();
      }
    });

    $('copy').onclick = () => {
      const src = findDept($('src').value);
      const list = targetDepts().filter((d) => d !== src);
      if (!src) return;
      if (!list.length) return alert('Tick the target departments in the header first.');
      const replace = $('mode').value === 'replace';
      list.forEach((d) => {
        if (replace) sel[d.id] = new Set(sel[src.id]);
        else sel[src.id].forEach((k) => sel[d.id].add(k));
      });
      render();
      status(`${replace ? 'Replaced' : 'Merged'} holidays of ${src.name} into ${list.length} department(s). Review and click Save.`);
    };
    $('tickall').onclick = () => { vDepts.forEach((d) => targets.add(String(d.id))); render(); };
    $('ticknone').onclick = () => { targets.clear(); render(); };
    $('revert').onclick = () => { depts.forEach((d) => { sel[d.id] = new Set(orig[d.id]); }); render(); };
    $('hsearch').oninput = render;
    $('dsearch').oninput = render;
    $('reload').onclick = () => {
      if (changes().length && !confirm('Unsaved changes will be lost. Reload?')) return;
      load();
    };

    $('save').onclick = async () => {
      const ch = changes();
      if (!ch.length) return;
      const name = (k) => rowsMap.get(k)?.item.Name || k;
      const msg = ch.map((c) => `${c.d.name}: ${c.add.length ? '+' + c.add.map(name).join(', +') : ''}${c.add.length && c.del.length ? '  ' : ''}${c.del.length ? '−' + c.del.map(name).join(', −') : ''}`).join('\n');
      if (!confirm(`Save holiday changes for ${ch.length} department(s)?\n\n${msg}`)) return;
      $('save').disabled = true;
      const errors = [];
      for (let i = 0; i < ch.length; i++) {
        const d = ch[i].d;
        status(`Saving ${i + 1}/${ch.length}: ${d.name}`);
        const items = [...sel[d.id]].map((k) => {
          if (d.byKey.has(k)) return d.byKey.get(k); // keep this department's own entry as-is
          const row = rowsMap.get(k);
          const c = stripOdata(JSON.parse(JSON.stringify(row.item)));
          delete c.Id; // new entry for this department
          delete c.Group;
          return c;
        });
        try { await api(`/Groups(${d.id})`, { method: 'PATCH', body: JSON.stringify({ Id: d.id, OfficeHolidays: items }) }); }
        catch (e) { errors.push(`${d.name}: ${e.message}`); }
      }
      await load();
      status(errors.length ? `Saved ${ch.length - errors.length}/${ch.length}. Errors:\n${errors.join('\n')}` : `Saved holidays for ${ch.length} department(s).`);
    };

    load();
    return { isDirty: () => changes().length > 0 };
  }

  // =====================================================================
  // Tool: Phone settings (provisioning settings of the users' IP phones)
  // =====================================================================
  // Fields of Phone.Settings. A phone's template lists the values it accepts (list); only those are offered.
  const XFER = { BXfer: 'Blind', AttXfer: 'Attended' };
  const PHONE_SETTINGS = [
    { key: 'XferType', label: 'Transfer', long: 'Transfer type', w: '90px' },
    { key: 'ScreenSaver', label: 'Screensaver', long: 'Screensaver timeout', list: 'ScreenSaverTimeouts', w: 'minmax(105px,.8fr)' },
    { key: 'Backlight', label: 'Backlight', long: 'Backlight timeout', list: 'BacklightTimeouts', w: 'minmax(105px,.8fr)' },
    { key: 'PowerLed', label: 'Power LED', list: 'PowerLedSettings', w: 'minmax(110px,.9fr)' },
    { key: 'PhoneLanguage', label: 'Language', list: 'Languages', w: 'minmax(95px,.8fr)' },
    { key: 'TimeZone', label: 'Time zone', list: 'TimeZones', w: 'minmax(130px,1fr)' },
    { key: 'DateFormat', label: 'Date format', list: 'DateFormats', w: 'minmax(100px,.8fr)' },
    { key: 'TimeFormat', label: 'Time format', list: 'TimeFormats', w: 'minmax(110px,.8fr)' },
    { key: 'RingTone', label: 'Ring tone', list: 'RingTones', w: 'minmax(95px,.8fr)' },
    { key: 'QueueRingTone', label: 'Queue ring tone', list: 'QueueRingTones', w: 'minmax(110px,.8fr)' },
  ];
  const settingDef = (key) => PHONE_SETTINGS.find((s) => s.key === key);
  const settingText = (s, v) => (v == null || v === '' ? '' : s.key === 'XferType' ? XFER[v] || String(v) : String(v));
  // Phone.TemplateName is a file name (yealinkT4x.ph.xml): match template ids with or without the extension
  const tplKey = (name) => String(name || '').toLowerCase().replace(/(\.ph)?\.xml$/, '');
  const TEMPLATE_QUERY = '/PhoneTemplates?$select=Id,XferTypeEnabled,' + PHONE_SETTINGS.filter((s) => s.list).map((s) => s.list).join(',');

  function mountPhones(root) {
    root.innerHTML = `
      <div class="tx-top">
        <label>Search<input data-r="search" placeholder="number, name, model, MAC, value" style="width:250px"></label>
        <label>Department<select data-r="dept"><option value="">All departments</option></select></label>
        <label>Model<select data-r="model" style="max-width:240px"><option value="">All models</option></select></label>
        <label>Show
          <select data-r="filter"><option value="all">All phones</option><option value="sel">Selected only</option><option value="changed">Changes only</option></select>
        </label>
      </div>
      <div class="tx-tools">
        <button data-r="selall">Check visible</button>
        <button data-r="selnone">Uncheck all</button>
        <span class="tx-sep"></span>
        <button data-r="edit">Change settings</button>
        <button data-r="revert">Undo changes</button>
        <span class="tx-sep"></span>
        <button data-r="reprov">Reprovision</button>
        <span class="sp"></span><span data-r="counts" class="tx-muted"></span>
      </div>
      <div class="tx-note" data-r="note" style="display:none"></div>
      <div class="tx-panel" data-r="panel" style="display:none"></div>
      <div class="tx-scroll tx-list tx-hs" data-r="list"></div>
      <div class="tx-foot">
        <span data-r="status" class="tx-status"></span><span class="sp"></span>
        <button data-r="reload">Reload</button>
        <button data-r="save" class="tx-primary" disabled>Save</button>
      </div>`;
    const $ = refs(root);
    const status = (m) => { $('status').textContent = m; };
    let phones = [];          // one row per phone: { key, user, raw, set, model, tpl }
    let seen = new Map();     // template -> setting -> values phones use now (when the template's own list is missing)
    let pending = new Map();  // phone key -> { setting: new value }
    let selected = new Set();
    let shown = [];
    let lastIdx = null;
    let sortKey = 'Number';
    let busy = false;

    const orig = (ph, k) => ph.set[k] ?? null;
    const now = (ph, k) => { const p = pending.get(ph.key); return p && k in p ? p[k] : orig(ph, k); };
    const deptName = (u) => u.depts.map((d) => d.name).join(', ');
    const selPhones = () => phones.filter((ph) => selected.has(ph.key));
    const lines = (items, line, max = 15) => items.slice(0, max).map(line).join('\n') + (items.length > max ? `\n…and ${items.length - max} more` : '');

    // The values a phone accepts: the list of its template, or else the values phones with the same template use now
    function allowed(ph, s) {
      if (s.key === 'XferType') return ph.tpl?.XferTypeEnabled === false ? [] : Object.keys(XFER);
      const list = ph.tpl?.[s.list];
      return Array.isArray(list) ? list : [...(seen.get(tplKey(ph.raw.TemplateName))?.get(s.key) || [])];
    }

    // Mark a change; setting a phone back to its value in 3CX removes the mark
    function stage(ph, k, v) {
      const p = { ...pending.get(ph.key) };
      if (v === orig(ph, k)) delete p[k]; else p[k] = v;
      if (Object.keys(p).length) pending.set(ph.key, p); else pending.delete(ph.key);
    }

    // keep: changes to mark again after loading, for the phones where 3CX does not have them yet
    async function load(message, keep) {
      status('Loading users, phones and phone templates...');
      try {
        const [list, tpls] = await Promise.all([loadUserList(USERS_PHONES), getAll(TEMPLATE_QUERY).catch(() => null)]);
        const byTpl = new Map((tpls || []).map((t) => [tplKey(t.Id), t]));
        phones = list.users.flatMap((u) => u.rawPhones.map((p, i) => ({
          key: `${u.id}:${p.Id ?? 'i' + i}`, user: u, raw: p, set: p.Settings || {},
          model: p.Name || p.TemplateName || 'Phone', tpl: byTpl.get(tplKey(p.TemplateName)) || null,
        })));
        seen = new Map();
        for (const ph of phones) {
          const t = tplKey(ph.raw.TemplateName);
          if (!seen.has(t)) seen.set(t, new Map());
          for (const s of PHONE_SETTINGS) {
            const v = orig(ph, s.key);
            if (v == null || v === '') continue;
            if (!seen.get(t).has(s.key)) seen.get(t).set(s.key, new Set());
            seen.get(t).get(s.key).add(v);
          }
        }
        pending = new Map();
        for (const [k, ch] of keep || []) {
          const ph = phones.find((x) => x.key === k);
          if (ph) Object.entries(ch).forEach(([s, v]) => stage(ph, s, v));
        }
        selected = new Set([...selected].filter((k) => phones.some((ph) => ph.key === k)));
        lastIdx = null; // the list may have changed, so the shift-click anchor is no longer valid
        const fill = (el, html) => { const v = $(el).value; $(el).innerHTML = html; $(el).value = v; if ($(el).selectedIndex < 0) $(el).selectedIndex = 0; };
        fill('dept', '<option value="">All departments</option>' + list.depts.map((d) => `<option value="${esc(d.id)}">${esc(d.name)}</option>`).join(''));
        fill('model', '<option value="">All models</option>' + [...new Set(phones.map((ph) => ph.model))].sort(cmp)
          .map((m) => `<option value="${esc(m)}">${esc(m)}</option>`).join(''));
        const lost = phones.filter((ph) => !ph.tpl).length;
        const note = !list.feats.phones ? 'This 3CX version did not return the phones of the users.'
          : !tpls ? 'The phone templates could not be loaded. Only values that phones with the same template use now are offered.'
          : lost ? `${plural(lost, 'phone')} use a template that was not found. For those, only values that phones with the same template use now are offered.` : '';
        $('note').textContent = note;
        $('note').style.display = note ? 'block' : 'none';
        hidePanel();
        render();
        status(message || `${plural(phones.length, 'phone')} of ${plural(new Set(phones.map((ph) => ph.user.id)).size, 'user')}. Tick phones and click Change settings.`);
        return true;
      } catch (e) {
        status('Error: ' + e.message);
        return false;
      }
    }

    function visible() {
      const q = $('search').value.trim().toLowerCase();
      const prefix = /^\d+x+$/i.test(q) ? q.replace(/x/gi, '') : null; // "1xx" => number prefix
      const dept = $('dept').value, model = $('model').value, f = $('filter').value;
      const sortVal = (ph) => (sortKey === 'Number' ? ph.user.Number : sortKey === 'Name' ? ph.user.name : sortKey === 'Dept' ? deptName(ph.user)
        : sortKey === 'Model' ? ph.model : settingText(settingDef(sortKey), now(ph, sortKey)));
      return phones.filter((ph) => {
        if (q) {
          if (prefix !== null) { if (!ph.user.Number.startsWith(prefix)) return false; }
          else {
            const hay = [ph.user.Number, ph.user.name, deptName(ph.user), ph.model, ph.raw.TemplateName, ph.raw.MacAddress,
              ...PHONE_SETTINGS.map((s) => settingText(s, now(ph, s.key)))].join(' ').toLowerCase();
            if (!q.split(/\s+/).every((w) => hay.includes(w))) return false;
          }
        }
        if (dept && !ph.user.depts.some((d) => d.id === dept)) return false;
        if (model && ph.model !== model) return false;
        if (f === 'sel' && !selected.has(ph.key)) return false;
        return f !== 'changed' || pending.has(ph.key);
      }).sort((a, b) => {
        const x = sortVal(a), y = sortVal(b);
        return (!x - !y) || cmp(x, y) || cmp(a.user.Number, b.user.Number); // empty values last
      });
    }

    function render() {
      shown = visible();
      const arrow = (k) => (sortKey === k ? ' ▲' : '');
      const head = (k, label, title) => `<div data-sort="${k}"${title ? ` title="${esc(title)}"` : ''}>${esc(label)}${arrow(k)}</div>`;
      const rows = shown.map((ph) => {
        const u = ph.user, p = pending.get(ph.key) || {}, s = selected.has(ph.key), d = deptName(u);
        const cells = PHONE_SETTINGS.map((st) => {
          const was = settingText(st, orig(ph, st.key));
          if (st.key in p) {
            const v = settingText(st, p[st.key]);
            return `<div class="tx-chg" title="${esc(`${v} (was: ${was || 'not set'})`)}">${esc(v)}</div>`;
          }
          return was ? `<div title="${esc(was)}">${esc(was)}</div>` : '<div class="tx-faint" title="Not set in 3CX">–</div>';
        }).join('');
        const info = [ph.raw.TemplateName, ph.raw.MacAddress].filter(Boolean).join(' · ');
        return `<div class="tx-r tx-row ${s ? 'sel' : ''}" data-k="${esc(ph.key)}">
          <div><input type="checkbox" tabindex="-1" ${s ? 'checked' : ''}></div><div><b>${esc(u.Number)}</b></div>
          <div title="${esc(u.name)}">${esc(u.name)}</div><div title="${esc(d)}">${esc(d)}</div>
          <div title="${esc(info)}">${esc(ph.model)}</div>${cells}</div>`;
      }).join('');
      const list = $('list');
      list.style.setProperty('--cols', '38px 80px minmax(130px,1fr) minmax(110px,.8fr) minmax(130px,1fr) ' + PHONE_SETTINGS.map((s) => s.w).join(' '));
      list.innerHTML = `<div class="tx-r tx-h"><div></div>${head('Number', 'Number')}${head('Name', 'User')}${head('Dept', 'Department')}${head('Model', 'Phone')}` +
        PHONE_SETTINGS.map((s) => head(s.key, s.label, s.long)).join('') + '</div>' +
        (rows || `<div class="tx-empty">${phones.length ? 'No phones match the filters.' : 'No phones found.'}</div>`);
      const n = selected.size;
      $('counts').textContent = `${shown.length} visible · ${n} selected · ${pending.size} changed`;
      $('edit').textContent = n > 1 ? `Change ${n} phones` : 'Change settings';
      $('edit').disabled = !n || busy;
      $('reprov').disabled = !n || busy || pending.size > 0;
      $('reprov').title = pending.size ? 'Save or undo your changes first' : 'Send the selected phones their configuration again';
      for (const r of ['revert', 'save']) $(r).disabled = !pending.size || busy;
      for (const r of ['reload', 'selall', 'selnone']) $(r).disabled = busy;
    }

    // --- Change settings (only ticked settings change) ---
    function showPanel(html) {
      const p = $('panel');
      p.innerHTML = html;
      p.style.display = 'block';
      p.scrollTop = 0;
      return (name) => p.querySelector(`[data-p="${name}"]`);
    }
    const hidePanel = () => { $('panel').style.display = 'none'; $('panel').innerHTML = ''; };

    function openEdit() {
      const sel = selPhones();
      if (!sel.length || busy) return;
      const field = (s) => {
        const lists = sel.map((ph) => allowed(ph, s));
        const values = [...new Set(lists.flat())];
        // What the selected phones have in 3CX now, most common first; that value is preselected
        const count = new Map();
        sel.forEach((ph) => { const v = orig(ph, s.key); count.set(v, (count.get(v) || 0) + 1); });
        const common = [...count].sort((a, b) => b[1] - a[1]);
        const inUse = common.slice(0, 4).map(([v, n]) => `${settingText(s, v) || 'not set'} (${n})`).join(', ') + (common.length > 4 ? ', …' : '');
        const pick = common.find(([v]) => values.includes(v))?.[0];
        const control = values.length
          ? `<select data-p="${s.key}" data-for="${s.key}" style="width:100%">${values.map((v) => `<option value="${esc(v)}" ${v === pick ? 'selected' : ''}>${esc(settingText(s, v))}${lists.every((l) => l.includes(v)) ? '' : ' (not on all models)'}</option>`).join('')}</select>`
          : '<span class="tx-faint">Not available for these phones</span>';
        return `<label class="tx-inline"><input type="checkbox" data-p="c-${s.key}" ${values.length ? '' : 'disabled'}> ${esc(s.long || s.label)}</label>
          <div>${control}<div class="tx-faint" style="font-size:12px;margin-top:2px">Now: ${esc(inUse)}</div></div>`;
      };
      const half = Math.ceil(PHONE_SETTINGS.length / 2);
      const models = new Set(sel.map((ph) => ph.model)).size;
      const P = showPanel(`
        <div class="tx-panel-h">Change ${plural(sel.length, 'phone')}${models > 1 ? ` (${models} models)` : ''}</div>
        <div class="tx-muted" style="margin-bottom:8px">Only ticked settings change. The lists show the values the templates of these phones allow.</div>
        <div class="tx-mecols"><div class="tx-me">${PHONE_SETTINGS.slice(0, half).map(field).join('')}</div>
          <div class="tx-me">${PHONE_SETTINGS.slice(half).map(field).join('')}</div></div>
        <div class="tx-prow" style="margin:12px 0 0"><button data-p="go" class="tx-primary">Mark changes</button><button data-p="cancel">Cancel</button></div>`);
      // Picking a value ticks the setting
      $('panel').querySelectorAll('[data-for]').forEach((el) => {
        el.addEventListener('change', () => { P('c-' + el.dataset.for).checked = true; });
      });
      P('cancel').onclick = hidePanel;
      P('go').onclick = () => {
        const on = PHONE_SETTINGS.filter((s) => P('c-' + s.key).checked);
        if (!on.length) return alert('Tick at least one setting.');
        const skipped = new Map();
        for (const ph of sel) {
          for (const s of on) {
            const v = P(s.key).value;
            if (allowed(ph, s).includes(v)) { stage(ph, s.key, v); continue; }
            const why = `${ph.model}: ${s.long || s.label} "${settingText(s, v)}"`;
            skipped.set(why, (skipped.get(why) || 0) + 1);
          }
        }
        hidePanel();
        render();
        const marked = sel.filter((ph) => pending.has(ph.key)).length;
        status(`${plural(marked, 'phone')} with changes, shown in green. Check them and click Save.` +
          (skipped.size ? `\nNot available on these phones, left as they are:\n${[...skipped].map(([w, n]) => `${w} (${plural(n, 'phone')})`).join('\n')}` : ''));
      };
    }

    // --- Save: per user, read the phones again, change only the marked settings and send the whole list back ---
    $('save').onclick = async () => {
      if (!pending.size || busy) return;
      const todo = phones.filter((ph) => pending.has(ph.key));
      const users = [...new Set(todo.map((ph) => ph.user))];
      const line = (ph) => `${ph.user.Number} ${ph.user.name}, ${ph.model}: ` + Object.entries(pending.get(ph.key))
        .map(([k, v]) => `${settingDef(k).label} → ${settingText(settingDef(k), v)}`).join(', ');
      if (!confirm(`Save the settings of ${plural(todo.length, 'phone')} (${plural(users.length, 'user')})?\n\n${lines(todo, line)}`)) return;
      const want = new Map(pending);
      busy = true;
      hidePanel();
      render();
      const errors = [];
      for (let i = 0; i < users.length; i++) {
        const u = users[i];
        status(`Saving ${i + 1}/${users.length}: ${u.Number} ${u.name}`);
        try {
          // Read again, so changes made elsewhere in the meantime are kept
          const fresh = stripOdata(await api(`/Users(${u.id})?$select=Id&$expand=Phones`));
          if (!Array.isArray(fresh?.Phones)) throw new Error('the phones of this user could not be read');
          let changed = 0;
          for (const ph of todo.filter((x) => x.user === u)) {
            const same = (x) => (ph.raw.Id != null ? x.Id === ph.raw.Id : !!ph.raw.MacAddress && x.MacAddress === ph.raw.MacAddress);
            const p = fresh.Phones.find(same);
            if (!p || (ph.raw.MacAddress && p.MacAddress !== ph.raw.MacAddress)) {
              errors.push(`${u.Number} ${ph.model}: this phone has changed in 3CX. Reload and try again.`);
              continue;
            }
            p.Settings = p.Settings || {};
            for (const [k, v] of Object.entries(want.get(ph.key))) if (p.Settings[k] !== v) { p.Settings[k] = v; changed++; }
          }
          // The user's whole phone list goes back: a phone left out could be removed from the user
          if (changed) await api(`/Users(${u.id})`, { method: 'PATCH', body: JSON.stringify({ Id: u.id, Phones: fresh.Phones }) });
        } catch (e) { errors.push(`${u.Number} ${u.name}: ${e.message}`); }
      }
      busy = false;
      if (!(await load('Checking...', want))) return;
      // Report what 3CX now returns, not what was sent
      const ok = [...want].filter(([k, ch]) => {
        const ph = phones.find((x) => x.key === k);
        return ph && Object.entries(ch).every(([s, v]) => orig(ph, s) === v);
      }).length;
      status(`${ok} of ${plural(want.size, 'phone')} now have the new settings in 3CX.` +
        (pending.size ? ` ${plural(pending.size, 'phone')} still marked: Save tries again, Undo changes drops them.` : '') +
        (ok ? ' If a phone does not show the change, reprovision it.' : '') +
        (errors.length ? `\n${errors.join('\n')}` : ''));
    };

    // --- Reprovision: 3CX sends the phone its configuration again ---
    $('reprov').onclick = async () => {
      const sel = selPhones();
      const todo = sel.filter((ph) => ph.raw.MacAddress);
      if (!todo.length) return alert('The selected phones have no MAC address in 3CX, so they cannot be reprovisioned from here.');
      if (!confirm(`Reprovision ${plural(todo.length, 'phone')}?\n\n3CX sends each phone its configuration again. Some phones restart to apply it, which ends calls in progress.\n\n` +
        lines(todo, (ph) => `${ph.user.Number} ${ph.user.name}, ${ph.model}`))) return;
      busy = true;
      hidePanel();
      render();
      const errors = [];
      for (let i = 0; i < todo.length; i++) {
        const ph = todo[i];
        status(`Reprovisioning ${i + 1}/${todo.length}: ${ph.user.Number} ${ph.model}`);
        try { await api('/Users/Pbx.ReprovisionPhone', { method: 'POST', body: JSON.stringify({ mac: ph.raw.MacAddress }) }); }
        catch (e) { errors.push(`${ph.user.Number} ${ph.model}: ${e.message}`); }
      }
      busy = false;
      render();
      status(`3CX accepted the reprovision of ${todo.length - errors.length} of ${plural(todo.length, 'phone')}.` +
        (sel.length > todo.length ? ` Skipped ${plural(sel.length - todo.length, 'phone')} without a MAC address.` : '') +
        (errors.length ? `\n${errors.join('\n')}` : ''));
    };

    // --- Interaction ---
    $('list').addEventListener('click', (e) => {
      const th = e.target.closest('[data-sort]');
      if (th) { sortKey = th.dataset.sort; lastIdx = null; return render(); }
      const row = e.target.closest('.tx-row');
      if (!row || busy) return;
      const idx = shown.findIndex((ph) => ph.key === row.dataset.k);
      const on = !selected.has(row.dataset.k);
      const [a, b] = e.shiftKey && lastIdx !== null && lastIdx < shown.length ? [Math.min(lastIdx, idx), Math.max(lastIdx, idx)] : [idx, idx];
      for (let i = a; i <= b; i++) on ? selected.add(shown[i].key) : selected.delete(shown[i].key);
      lastIdx = idx;
      hidePanel(); // an open form belongs to the previous selection
      render();
    });
    $('search').oninput = () => { lastIdx = null; render(); };
    for (const r of ['dept', 'model', 'filter']) $(r).onchange = () => { lastIdx = null; render(); };
    $('selall').onclick = () => { shown.forEach((ph) => selected.add(ph.key)); hidePanel(); render(); };
    $('selnone').onclick = () => { selected.clear(); hidePanel(); render(); };
    $('edit').onclick = openEdit;
    $('revert').onclick = () => { pending = new Map(); render(); };
    $('reload').onclick = () => { if (!pending.size || confirm('Unsaved changes will be lost. Reload?')) load(); };

    load();
    return { isDirty: () => busy || pending.size > 0 };
  }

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

  function mountRps(root) {
    root.innerHTML = `
      <div class="tx-top">
        <label>Search<input data-r="search" placeholder="number, name, model, MAC" style="width:220px"></label>
        <label>Department<select data-r="dept"><option value="">All departments</option></select></label>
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
        </label>
        <label>Show
          <select data-r="filter"><option value="all">All</option><option value="sel">Selected only</option></select>
        </label>
      </div>
      <div class="tx-tools">
        <button data-r="selall">Check visible</button>
        <button data-r="selnone">Uncheck all</button>
        <span class="tx-muted" style="margin-left:6px">Tip: shift-click selects a range</span>
        <span class="sp"></span><span data-r="counts" class="tx-muted"></span>
      </div>
      <div class="tx-note" data-r="note" style="display:none"></div>
      <div class="tx-scroll tx-list" data-r="list"></div>
      <div class="tx-foot">
        <span data-r="status" class="tx-status"></span><span class="sp"></span>
        <label class="tx-wait" title="The RPS server refuses requests that come too fast. You can change this while Resend RPS runs.">Wait between phones
          <select data-r="wait">${RPS_WAITS.map(([s, t]) => `<option value="${s}">${t}</option>`).join('')}</select>
        </label>
        <button data-r="reload">Reload</button>
        <button data-r="stop" style="display:none">Stop</button>
        <button data-r="send" class="tx-primary" disabled>Resend RPS</button>
      </div>`;
    const $ = refs(root);
    const status = (m) => { $('status').textContent = m; };
    let devices = [];         // one row per phone and extension, from sipDevice
    let selected = new Set(); // device keys
    let results = new Map();  // MAC -> '' when 3CX accepted the last Resend RPS, else the error
    let shown = [];
    let lastIdx = null;
    let sortKey = 'Number';
    let busy = false;
    let stopping = false;     // Stop was clicked: Resend RPS ends after the current request
    let closed = false;       // the tool was closed: a run stops and shows nothing more

    $('wait').value = lsGet(RPS_WAIT_KEY, RPS_WAIT_DEFAULT);
    if ($('wait').selectedIndex < 0) $('wait').value = RPS_WAIT_DEFAULT;
    $('wait').onchange = () => lsSet(RPS_WAIT_KEY, $('wait').value);
    const waitTime = (s) => RPS_WAITS.find(([x]) => x === s)?.[1] || `${s} s`;
    const duration = (s) => (s < 90 ? `${s} seconds` : `${Math.round(s / 60)} minutes`);
    // Wait with a countdown; read the choice at the start of each wait, so a change during a run counts from the next one
    async function pause(label) {
      for (let left = Number($('wait').value) || 0; left > 0 && !stopping; left--) {
        status(label(left));
        await new Promise((r) => setTimeout(r, 1000));
      }
    }

    const deptName = (d) => d.depts.map((g) => g.name).join(', ');
    const lines = (items, line, max = 15) => items.slice(0, max).map(line).join('\n') + (items.length > max ? `\n…and ${items.length - max} more` : '');
    const phoneCount = (list) => new Set(list.map((d) => d.mac || d.key)).size;
    // The selected phones, one per MAC. A phone with lines for several extensions has a row for each; ids lists those
    // extensions, so when 3CX refuses the request for one of them, Resend RPS tries the next.
    const selPhones = () => {
      const rows = new Map(); // MAC -> rows of that phone
      for (const d of devices) if (rpsSendable(d)) rows.set(d.mac, [...(rows.get(d.mac) || []), d]);
      return [...new Set(devices.filter((d) => selected.has(d.key) && rpsSendable(d)).map((d) => d.mac))]
        .map((mac) => ({ ...rows.get(mac)[0], ids: [...new Set(rows.get(mac).map((d) => d.userId))] }));
    };

    // Read the phones from 3CX and show them; throws when 3CX can't be read
    async function refresh() {
      const data = await firstWorking(SIP_DEVICES);
      devices = data.map(sipDevice);
      const feats = {
        registrar: data.some((x) => x.Registrar),
        depts: data.some((x) => Array.isArray(x.DN?.MemberOf)),
        online: data.some((x) => typeof x.Online === 'boolean'),
      };
      selected = new Set([...selected].filter((k) => devices.some((d) => d.key === k && rpsSendable(d))));
      lastIdx = null; // the list may have changed, so the shift-click anchor is no longer valid
      const fill = (el, opts, all) => {
        const v = $(el).value;
        $(el).innerHTML = `<option value="">${all}</option>` + opts.map(([id, name]) => `<option value="${esc(id)}">${esc(name)}</option>`).join('');
        $(el).value = v;
        if ($(el).selectedIndex < 0) $(el).selectedIndex = 0;
      };
      fill('dept', [...new Map(devices.flatMap((d) => d.depts).map((g) => [g.id, g.name]))].sort((a, b) => cmp(a[1], b[1])), 'All departments');
      fill('model', [...new Set(devices.map((d) => d.model))].sort(cmp).map((m) => [m, m]), 'All models');
      for (const [k, el] of [['depts', 'dept'], ['online', 'online']]) {
        $(el).disabled = !feats[k];
        $(el).title = feats[k] ? '' : 'Not available on this 3CX version';
      }
      const note = data.length && !feats.registrar ? 'This 3CX version did not return the details of the phones (Registrar), so RPS cannot be used from here.' : '';
      $('note').textContent = note;
      $('note').style.display = note ? 'block' : 'none';
      render();
    }

    async function load() {
      status('Loading phones...');
      try {
        await refresh();
        const ok = devices.filter(rpsSendable);
        status(`${plural(phoneCount(devices), 'phone')}, ${phoneCount(ok)} with RPS. Tick phones and click Resend RPS.`);
      } catch (e) {
        status('Error: ' + e.message);
      }
    }

    function visible() {
      const q = $('search').value.trim().toLowerCase();
      const prefix = /^\d+x+$/i.test(q) ? q.replace(/x/gi, '') : null; // "1xx" => number prefix
      const dept = $('dept').value, model = $('model').value, online = $('online').value, rps = $('rps').value, f = $('filter').value;
      const now = Date.now();
      const due = (d, days) => d.capable && (d.expires == null || d.expires < now + days * DAY);
      const val = (d) => (sortKey === 'Name' ? d.name : sortKey === 'Dept' ? deptName(d) : sortKey === 'Model' ? d.model
        : sortKey === 'MAC' ? d.mac : sortKey === 'Prov' ? d.prov : d.number);
      const exp = (d) => (!d.capable ? Infinity : d.expires ?? -Infinity); // no date first, phones without RPS last
      return devices.filter((d) => {
        if (q) {
          if (prefix !== null) { if (!d.number.startsWith(prefix)) return false; }
          else {
            const hay = [d.number, d.name, deptName(d), d.model, d.agent, d.mac, d.prov].join(' ').toLowerCase();
            if (!q.split(/\s+/).every((w) => hay.includes(w))) return false;
          }
        }
        if (dept && !d.depts.some((g) => g.id === dept)) return false;
        if (model && d.model !== model) return false;
        if (online && d.online !== (online === 'on')) return false;
        if (rps === 'capable' && !d.capable) return false;
        if (rps === 'no' && d.capable) return false;
        if (rps === 'expired' && !due(d, 0)) return false;
        if (rps === 'soon' && !due(d, RPS_SOON)) return false;
        return f !== 'sel' || selected.has(d.key);
      }).sort((a, b) => {
        if (sortKey === 'Expiry') return (exp(a) - exp(b)) || cmp(a.number, b.number); // NaN (both the same end) -> by number
        const x = val(a), y = val(b);
        return (!x - !y) || cmp(x, y) || cmp(a.number, b.number); // empty values last
      });
    }

    function expiryCell(d) {
      if (!d.capable) return '<div class="tx-faint">Not RPS capable</div>';
      if (d.expires == null) return '<div class="tx-warn" title="3CX has no RPS expiry date for this phone">No date</div>';
      const left = (d.expires - Date.now()) / DAY, t = new Date(d.expires);
      const date = `${t.getFullYear()}-${pad(t.getMonth() + 1)}-${pad(t.getDate())}`;
      const rel = left < 0 ? 'expired' : left < 1 ? '< 1 day' : plural(Math.floor(left), 'day');
      return `<div class="${left < 0 ? 'tx-no' : left < RPS_SOON ? 'tx-warn' : ''}" title="${esc(`${left < 0 ? 'Expired' : 'Expires'} ${t.toLocaleString()}`)}">${date} (${rel})</div>`;
    }

    function render() {
      shown = visible();
      const arrow = (k) => (sortKey === k ? ' ▲' : '');
      const head = (k, label) => `<div data-sort="${k}">${label}${arrow(k)}</div>`;
      const rows = shown.map((d) => {
        const ok = rpsSendable(d), s = selected.has(d.key), dept = deptName(d), res = results.get(d.mac);
        const why = ok ? '' : ` title="${!d.capable ? '3CX cannot use RPS for this phone' : !d.mac ? 'No MAC address in 3CX' : 'No extension'}"`;
        const dot = typeof d.online === 'boolean' ? `<span class="tx-dot ${d.online ? 'on' : ''}" title="${d.online ? 'Online' : 'Offline'}"></span>` : '';
        const badge = !ok || res === undefined ? '' : res === '' ? '<span class="tx-badge new" title="3CX accepted the RPS request">sent</span>'
          : `<span class="tx-badge rem" title="${esc(res)}">failed</span>`;
        return `<div class="tx-r ${ok ? 'tx-row' : 'tx-off'} ${s ? 'sel' : ''}" data-k="${esc(d.key)}"${why}>
          <div>${ok ? `<input type="checkbox" tabindex="-1" ${s ? 'checked' : ''}>` : ''}</div><div>${dot}<b>${esc(d.number)}</b></div>
          <div title="${esc(d.name)}">${esc(d.name)}</div><div title="${esc(dept)}">${esc(dept)}</div>
          <div title="${esc(d.agent || d.model)}">${esc(d.model)}</div><div>${esc(d.mac)}</div>
          <div title="${esc(d.prov)}">${esc(d.prov)}</div>${expiryCell(d)}<div>${badge}</div></div>`;
      }).join('');
      const list = $('list');
      list.style.setProperty('--cols', '38px 80px minmax(130px,1fr) minmax(110px,.8fr) minmax(120px,.8fr) 125px minmax(90px,.7fr) 170px 76px');
      list.innerHTML = `<div class="tx-r tx-h"><div></div>${head('Number', 'Number')}${head('Name', 'Name')}${head('Dept', 'Department')}${head('Model', 'Phone')}` +
        `${head('MAC', 'MAC address')}${head('Prov', 'Provisioning')}${head('Expiry', 'RPS expires')}<div>Result</div></div>` +
        (rows || `<div class="tx-empty">${devices.length ? 'No phones match the filters.' : 'No phones found.'}</div>`);
      const n = selPhones().length;
      $('counts').textContent = `${shown.length} visible · ${selected.size} selected`;
      $('send').textContent = n ? `Resend RPS for ${plural(n, 'phone')}` : 'Resend RPS';
      $('send').disabled = !n || busy;
      $('stop').style.display = busy ? '' : 'none';
      $('stop').disabled = stopping;
      for (const r of ['reload', 'selall', 'selnone']) $(r).disabled = busy;
    }

    // --- Resend RPS: one request per phone with a wait in between, then read the list again and report what 3CX shows ---
    $('send').onclick = async () => {
      const todo = selPhones();
      if (!todo.length || busy) return;
      const wait = Number($('wait').value) || 0;
      if (!confirm(`Resend RPS for ${plural(todo.length, 'phone')}?\n\n3CX registers each phone again with the RPS server of its maker, so the phone finds this PBX ` +
        'when it starts without a configuration (new, or after a factory reset).' +
        (wait && todo.length > 1 ? `\n\nWith ${waitTime(wait)} between phones this takes at least ${duration((todo.length - 1) * wait)}. You can stop it at any time.` : '') +
        `\n\n${lines(todo, (d) => `${d.number} ${d.name}, ${d.model}, ${d.mac}`)}`)) return;
      const before = new Map(todo.map((d) => [d.mac, d.expires ?? -Infinity]));
      busy = true;
      stopping = false;
      results = new Map();
      render();
      let requests = 0, failed = 0, limited = 0;
      for (let i = 0; i < todo.length && !stopping; i++) {
        const d = todo[i], what = `phone ${i + 1}/${todo.length}: ${d.number} ${d.model} (${d.mac})`;
        const tally = failed ? ` · ${failed} failed${limited ? `, ${limited} with too many requests` : ''}` : '';
        let error = null; // null: not sent
        for (const id of d.ids) {
          // A wait before every request but the first, also before trying the phone's next extension
          if (requests++) await pause((s) => `Waiting ${s} s before ${what}${tally}`);
          if (stopping) break;
          status(`Sending ${what}${tally}`);
          try { await api(`/Users(${id})/Pbx.ResendRps`, { method: 'POST', body: JSON.stringify({ mac: d.mac }) }); error = ''; break; }
          catch (e) { error = e.message; if (tooManyRequests(error)) break; } // another extension won't help against that
        }
        if (error === null) break; // stopped before this phone
        results.set(d.mac, error);
        if (error) { failed++; if (tooManyRequests(error)) limited++; }
        render(); // the Result column follows the run
      }
      const stopped = stopping;
      busy = false;
      stopping = false;
      if (closed) return;
      // The phones 3CX did not accept, or that were not sent, stay selected, so Resend RPS goes on with those
      selected = new Set([...selected].filter((k) => results.get(devices.find((d) => d.key === k)?.mac) !== ''));
      status('Checking...');
      let readError = '';
      try { await refresh(); } catch (e) { readError = e.message; render(); }
      const ok = todo.filter((d) => results.get(d.mac) === '');
      const bad = todo.filter((d) => results.get(d.mac));
      const notSent = todo.length - ok.length - bad.length;
      // Report what 3CX now returns, not what was sent
      const later = ok.filter((d) => (devices.find((x) => x.mac === d.mac)?.expires ?? -Infinity) > before.get(d.mac)).length;
      status((stopped ? 'Stopped. ' : '') + `3CX accepted the RPS request for ${ok.length} of ${plural(todo.length, 'phone')}.` +
        (readError ? `\nThe list could not be read again (${readError}): Reload to see the new expiry dates.`
          : ok.length ? ` ${later} of them now ${later === 1 ? 'has' : 'have'} a later expiry date in 3CX${later < ok.length ? ', the others show no change' : ''}.` : '') +
        (bad.length || notSent ? `\n${[bad.length && `${bad.length} failed`, notSent && `${notSent} not sent`].filter(Boolean).join(' and ')}: ` +
          `${bad.length + notSent === 1 ? 'it stays' : 'they stay'} selected, so Resend RPS tries again.` : '') +
        (limited ? `\n"Too many requests" for ${plural(limited, 'phone')}: choose a longer wait between phones.` : '') +
        (bad.length ? '\n' + lines(bad, (d) => `${d.number} ${d.model} (${d.mac}): ${results.get(d.mac)}`) : ''));
    };
    $('stop').onclick = () => { stopping = true; render(); status('Stopping...'); };

    // --- Interaction ---
    $('list').addEventListener('click', (e) => {
      const th = e.target.closest('[data-sort]');
      if (th) { sortKey = th.dataset.sort; lastIdx = null; return render(); }
      const row = e.target.closest('.tx-row');
      if (!row || busy) return;
      const idx = shown.findIndex((d) => d.key === row.dataset.k);
      const on = !selected.has(row.dataset.k);
      const [a, b] = e.shiftKey && lastIdx !== null && lastIdx < shown.length ? [Math.min(lastIdx, idx), Math.max(lastIdx, idx)] : [idx, idx];
      for (let i = a; i <= b; i++) if (rpsSendable(shown[i])) on ? selected.add(shown[i].key) : selected.delete(shown[i].key);
      lastIdx = idx;
      render();
    });
    $('search').oninput = () => { lastIdx = null; render(); };
    for (const r of ['dept', 'model', 'online', 'rps', 'filter']) $(r).onchange = () => { lastIdx = null; render(); };
    $('selall').onclick = () => { shown.filter(rpsSendable).forEach((d) => selected.add(d.key)); render(); };
    $('selnone').onclick = () => { selected.clear(); render(); };
    $('reload').onclick = () => { results = new Map(); load(); };

    load();
    // Closing the tool stops a run, so no requests go on without a window
    return { isDirty: () => busy, destroy: () => { closed = true; stopping = true; } };
  }

  // =====================================================================
  // Tool: Router phones (which phones are behind which router phone or SBC; move phones to another router)
  // =====================================================================
  // From SipDevices, like Phone RPS. A phone behind a router phone or an SBC has ProvType SBC, and the SbcName and
  // SbcDisplayName of that router; for a router phone the display name reads "<model> (<extension>)". The router
  // phone itself has IsRouter. It goes to the group with its own SbcName, else to the group whose display name ends in
  // its extension, else to the group of another row of the same phone. A group without a router phone is an SBC that
  // is not a phone, or a router phone that could not be matched. Sbcs (only Name and DisplayName), if this 3CX has
  // it, adds the routers that no phone is behind yet.
  // Moving a phone sets Settings.SbcName of the phone in Users.Phones to the SbcName of the new router, and
  // Settings.ProvisionType to SBC when the phone was not behind a router yet (LocalLan, for example). A phone whose
  // Settings.IsSBC is set is a router itself and is left alone. As in Phone settings, the user's whole phone list goes
  // back; then the tool reads it again to check that 3CX kept the change.
  const SBC_QUERY = '/Sbcs?$select=Name,DisplayName';
  const macKey = (m) => String(m || '').replace(/[^0-9a-f]/gi, '').toUpperCase();
  const isSbcProv = (v) => String(v ?? '').toUpperCase() === 'SBC';
  // Only phones that 3CX provisions (they have a MAC address) can get a router; a router phone can't go behind another
  const canMove = (d) => !d.router && !!macKey(d.mac) && d.userId != null;
  const PROV_LABELS = { LOCALLAN: 'Local LAN', REMOTEEXT: 'Remote (STUN)', REMOTESTUN: 'Remote (STUN)', SBC: 'Router / SBC' };
  const provLabel = (v) => PROV_LABELS[String(v || '').toUpperCase()] || v || '';

  function routerGroups(devices, sbcs = []) {
    const groups = new Map(); // key -> { key, label, sbc: its SbcName or '', routers, phones }
    const group = (key, label, sbc) => {
      if (!groups.has(key)) groups.set(key, { key, label, sbc: '', routers: [], phones: [] });
      const g = groups.get(key);
      g.sbc = g.sbc || sbc || '';
      return g;
    };
    for (const s of sbcs) if (s.Name) group(s.Name, s.DisplayName || s.Name, s.Name);
    for (const d of devices) if (d.provType === 'SBC' && !d.router) group(d.sbcName || d.sbcLabel || '?', d.sbcLabel || 'Unknown router', d.sbcName).phones.push(d);
    for (const d of devices.filter((x) => x.router)) {
      const all = [...groups.values()];
      (all.find((g) => d.sbcName && g.key === d.sbcName)
        || all.find((g) => /\((\d+)\)\s*$/.exec(g.label)?.[1] === d.number)
        || all.find((g) => d.mac && g.routers.some((r) => r.mac === d.mac))
        || group(d.sbcName || 'router:' + d.key, `${d.model} (${d.number})`, d.sbcName)).routers.push(d);
    }
    const inGroup = new Set([...groups.values()].flatMap((g) => [...g.routers, ...g.phones]));
    return { groups: [...groups.values()].sort((a, b) => cmp(a.label, b.label)), rest: devices.filter((d) => !inGroup.has(d)) };
  }

  function mountRouters(root) {
    root.innerHTML = `
      <div class="tx-top">
        <label>Search<input data-r="search" placeholder="router, number, name, model, MAC" style="width:250px"></label>
        <label>Department<select data-r="dept"><option value="">All departments</option></select></label>
        <label>Online
          <select data-r="online"><option value="">Any</option><option value="on">Online</option><option value="off">Offline</option></select>
        </label>
        <label>Show
          <select data-r="show"><option value="routers">Routers and their phones</option><option value="all">Also phones not behind a router</option></select>
        </label>
      </div>
      <div class="tx-tools">
        <button data-r="expand">Expand all</button>
        <button data-r="collapse">Collapse all</button>
        <span class="tx-sep"></span>
        <button data-r="move">Move to router</button>
        <button data-r="selnone">Uncheck all</button>
        <span class="tx-muted" style="margin-left:6px">Click a router to fold it, tick phones to move them</span>
        <span class="sp"></span><span data-r="counts" class="tx-muted"></span>
      </div>
      <div class="tx-note" data-r="note" style="display:none"></div>
      <div class="tx-panel" data-r="panel" style="display:none"></div>
      <div class="tx-scroll tx-list" data-r="list"></div>
      <div class="tx-foot">
        <span data-r="status" class="tx-status"></span><span class="sp"></span>
        <button data-r="reload">Reload</button>
      </div>`;
    const $ = refs(root);
    const status = (m) => { $('status').textContent = m; };
    let devices = [];
    let data = { groups: [], rest: [] };
    let feats = {};
    let collapsed = new Set();  // group keys; '' is the group of phones not behind a router
    let selected = new Set();   // device keys of phones to move (canMove)
    let shownPhones = [];       // phones with a checkbox, in screen order (for shift-click)
    let shownByGroup = new Map();
    let lastIdx = null;
    let busy = false;
    let closed = false;

    const deptName = (d) => d.depts.map((g) => g.name).join(', ');
    const text = (d) => [d.number, d.name, deptName(d), d.model, d.agent, d.mac, provLabel(d.provType)].join(' ').toLowerCase();
    const dot = (d) => (typeof d.online === 'boolean' ? `<span class="tx-dot ${d.online ? 'on' : ''}" title="${d.online ? 'Online' : 'Offline'}"></span>` : '');
    const lines = (items, line, max = 15) => items.slice(0, max).map(line).join('\n') + (items.length > max ? `\n…and ${items.length - max} more` : '');
    // Phones not behind a router can be moved too, but only while they are shown
    const movable = () => [...data.groups.flatMap((g) => g.phones), ...($('show').value === 'all' ? data.rest : [])].filter(canMove);
    const selPhones = () => movable().filter((d) => selected.has(d.key));
    const behindRouter = (d) => isSbcProv(d.provType) && !d.router;
    const whereNow = (d) => (behindRouter(d) ? d.sbcLabel || d.sbcName || 'unknown router' : `not behind a router${d.provType ? ', ' + provLabel(d.provType) : ''}`);

    // Read the phones from 3CX and show them; throws when 3CX can't be read
    async function refresh() {
      const [rows, sbcs] = await Promise.all([firstWorking(SIP_DEVICES), getAll(SBC_QUERY).catch(() => [])]);
      devices = rows.map(sipDevice);
      data = routerGroups(devices, sbcs);
      feats = {
        registrar: rows.some((x) => x.Registrar),
        depts: rows.some((x) => Array.isArray(x.DN?.MemberOf)),
        online: rows.some((x) => typeof x.Online === 'boolean'),
      };
      selected = new Set([...selected].filter((k) => movable().some((d) => d.key === k)));
      lastIdx = null;
      const keep = $('dept').value;
      $('dept').innerHTML = '<option value="">All departments</option>' + [...new Map(devices.flatMap((d) => d.depts).map((g) => [g.id, g.name]))]
        .sort((a, b) => cmp(a[1], b[1])).map(([id, name]) => `<option value="${esc(id)}">${esc(name)}</option>`).join('');
      $('dept').value = keep;
      if ($('dept').selectedIndex < 0) $('dept').selectedIndex = 0;
      for (const [k, el] of [['depts', 'dept'], ['online', 'online']]) {
        $(el).disabled = !feats[k];
        $(el).title = feats[k] ? '' : 'Not available on this 3CX version';
      }
      const note = rows.length && !feats.registrar ? 'This 3CX version did not return the details of the phones (Registrar), so it is not known which phones are behind a router.' : '';
      $('note').textContent = note;
      $('note').style.display = note ? 'block' : 'none';
      render();
    }

    async function load() {
      status('Loading phones...');
      try {
        await refresh();
        const behind = data.groups.reduce((n, g) => n + g.phones.length, 0);
        status(`${plural(data.groups.length, 'router')} with ${plural(behind, 'phone')} behind them. ${plural(data.rest.length, 'phone')} not behind a router.`);
      } catch (e) {
        status('Error: ' + e.message);
      }
    }

    function render() {
      const q = $('search').value.trim().toLowerCase();
      const prefix = /^\d+x+$/i.test(q) ? q.replace(/x/gi, '') : null; // "1xx" => number prefix
      const dept = $('dept').value, online = $('online').value;
      const hit = (d) => (prefix !== null ? d.number.startsWith(prefix) : q.split(/\s+/).every((w) => text(d).includes(w)));
      const keep = (d) => (!dept || d.depts.some((g) => g.id === dept)) && (!online || d.online === (online === 'on'));
      const list = [...data.groups];
      if ($('show').value === 'all' && data.rest.length) list.push({ key: '', label: 'Not behind a router', routers: [], phones: data.rest, rest: true });
      let html = '', groupsShown = 0, phonesShown = 0;
      shownPhones = [];
      shownByGroup = new Map();
      for (const g of list) {
        // Searching for a router shows all its phones; otherwise only the phones that match
        const groupHit = !q || (!g.rest && (g.routers.some(hit) || (prefix === null && q.split(/\s+/).every((w) => g.label.toLowerCase().includes(w)))));
        const phones = g.phones.filter((d) => keep(d) && (groupHit || hit(d))).sort((a, b) => cmp(a.number, b.number));
        if (!phones.length && !(groupHit && !dept && !online)) continue;
        groupsShown += g.rest ? 0 : 1;
        phonesShown += phones.length;
        const ticks = phones.filter(canMove);
        shownByGroup.set(g.key, ticks);
        const open = !collapsed.has(g.key);
        const on = g.phones.filter((d) => d.online === true).length;
        const nsel = ticks.filter((d) => selected.has(d.key)).length;
        const box = ticks.length ? `<input type="checkbox" data-gsel="${esc(g.key)}" title="Tick all shown phones ${g.rest ? 'that are not behind a router' : 'of this router'}" ${nsel === ticks.length ? 'checked' : ''}${nsel && nsel < ticks.length ? ' data-some' : ''}>` : '';
        const router = g.routers.map((r) => `${dot(r)}<b>${esc(r.number)}</b> ${esc(r.name)} · ${esc(r.model)} · ${esc(r.mac)}`).join('; ');
        const about = g.rest ? '' : router ? `Router phone: ${router}`
          : '<span class="tx-faint">No phone in the list is this router: an SBC, or a router phone that could not be matched</span>';
        html += `<div class="tx-r tx-grp" data-g="${esc(g.key)}"><div>
            <span class="tx-tw">${open ? '▾' : '▸'}</span>${box}<b>${esc(g.label)}</b><span class="tx-gr">${about}</span><span class="sp"></span>
            <span class="tx-gn">${plural(g.phones.length, 'phone')}${feats.online ? `, ${on} online` : ''}${phones.length < g.phones.length ? ` · ${phones.length} shown` : ''}</span></div></div>`;
        if (!open) continue;
        shownPhones.push(...ticks);
        html += phones.map((d) => {
          const ok = canMove(d), s = ok && selected.has(d.key);
          const why = ok ? '' : ` title="${d.router ? 'A router phone' : 'No MAC address: 3CX does not provision this phone, so it cannot get a router'}"`;
          return `<div class="tx-r ${ok ? 'tx-row' : 'tx-off'} ${s ? 'sel' : ''}" data-k="${esc(d.key)}"${why}><div>${ok ? `<input type="checkbox" tabindex="-1" ${s ? 'checked' : ''}>` : ''}</div>
            <div>${dot(d)}<b>${esc(d.number)}</b></div><div title="${esc(d.name)}">${esc(d.name)}</div>
            <div title="${esc(deptName(d))}">${esc(deptName(d))}</div><div title="${esc(d.agent || d.model)}">${esc(d.model)}</div><div>${esc(d.mac)}</div>
            <div title="${esc(d.provType)}">${esc(provLabel(d.provType))}</div></div>`;
        }).join('') || `<div class="tx-empty" style="padding:6px 10px 6px 38px">${g.phones.length ? 'No phones match the filters.' : 'No phones behind this router.'}</div>`;
      }
      const el = $('list');
      el.style.setProperty('--cols', '38px 80px minmax(150px,1.2fr) minmax(110px,.8fr) minmax(130px,1fr) 125px 110px');
      el.innerHTML = '<div class="tx-r tx-h"><div></div><div>Number</div><div>Name</div><div>Department</div><div>Phone</div><div>MAC address</div><div>Provisioning</div></div>' +
        (html || `<div class="tx-empty">${data.groups.length ? 'No routers match the filters.' : 'No router phones, and no phones behind a router or SBC.'}</div>`);
      el.querySelectorAll('[data-some]').forEach((x) => { x.indeterminate = true; });
      const n = selPhones().length;
      $('counts').textContent = `${plural(groupsShown, 'router')} · ${plural(phonesShown, 'phone')} shown · ${n} selected`;
      $('move').textContent = n ? `Move ${plural(n, 'phone')} to router` : 'Move to router';
      $('move').disabled = !n || busy;
      for (const r of ['selnone', 'reload', 'expand', 'collapse']) $(r).disabled = busy;
    }

    // --- Move phones to another router ---
    function showPanel(html) {
      const p = $('panel');
      p.innerHTML = html;
      p.style.display = 'block';
      return (name) => p.querySelector(`[data-p="${name}"]`);
    }
    const hidePanel = () => { $('panel').style.display = 'none'; $('panel').innerHTML = ''; };

    function openMove() {
      const sel = selPhones();
      if (!sel.length || busy) return;
      const targets = data.groups.filter((g) => g.sbc); // routers whose SbcName is known
      const behind = (g) => sel.filter((d) => behindRouter(d) && d.sbcName === g.sbc).length;
      const none = sel.filter((d) => !behindRouter(d)).length;
      const P = showPanel(`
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
      P('cancel').onclick = hidePanel;
      P('go').onclick = () => move(sel, targets.find((g) => g.sbc === P('target').value), P('reprov').checked);
    }

    async function move(sel, tg, reprov) {
      if (!tg) return;
      // One entry per phone; ids: the extensions it has a row for, the selected one first
      const todo = [...new Map(sel.map((d) => [macKey(d.mac) || d.key, d])).values()].map((d) => ({
        ...d, ids: [...new Set([d.userId, ...devices.filter((x) => macKey(x.mac) && macKey(x.mac) === macKey(d.mac)).map((x) => x.userId)])].filter((x) => x != null),
      }));
      const already = todo.filter((d) => behindRouter(d) && d.sbcName === tg.sbc);
      const go = todo.filter((d) => !already.includes(d));
      const unrouted = go.filter((d) => !behindRouter(d)).length; // not behind a router yet
      if (!go.length) return alert(`${already.length === 1 ? 'This phone is' : 'These phones are'} already behind ${tg.label}.`);
      if (!confirm(`Move ${plural(go.length, 'phone')} to ${tg.label}?\n\n` + lines(go, (d) => `${d.number} ${d.name}, ${d.model}, ${d.mac} (now: ${whereNow(d)})`) +
        (unrouted ? `\n\n${unrouted === go.length ? (unrouted === 1 ? 'This phone is' : 'These phones are') : `${plural(unrouted, 'phone')} ${unrouted === 1 ? 'is' : 'are'}`} not behind a router now: the provisioning method changes to 3CX SBC. ${unrouted === 1 ? 'It' : 'They'} must be on the network of ${tg.label}.` : '') +
        (already.length ? `\n\n${plural(already.length, 'phone')} already behind it ${already.length === 1 ? 'is' : 'are'} left as ${already.length === 1 ? 'it is' : 'they are'}.` : '') +
        (reprov ? '\n\nAfterwards the phones are reprovisioned. Some restart, which ends calls in progress.' : ''))) return;
      busy = true;
      hidePanel();
      render();
      const moved = [], errors = [];
      for (let i = 0; i < go.length && !closed; i++) {
        const d = go[i];
        status(`Moving ${i + 1}/${go.length}: ${d.number} ${d.model} (${d.mac})`);
        let error = `not found among the phones of ${d.ids.length > 1 ? 'its extensions' : 'extension ' + d.number} in 3CX`;
        for (const id of d.ids) {
          try {
            // Read again, so changes made elsewhere in the meantime are kept
            const fresh = stripOdata(await api(`/Users(${id})?$select=Id&$expand=Phones`));
            const p = (fresh?.Phones || []).find((x) => macKey(x.MacAddress) === macKey(d.mac));
            if (!p) continue;
            const s = p.Settings;
            if (!s) error = '3CX did not return the settings of this phone, so it was left alone';
            else if (s.IsSBC === true) error = 'this phone is a router phone itself (Settings.IsSBC), so it was left alone';
            else {
              // A phone that was not behind a router (LocalLan, for example) is provisioned through the router from now on.
              // 3CX may leave out an empty SbcName or ProvisionType: then the Registrar of SipDevices tells what the phone is.
              const was = 'ProvisionType' in s ? s.ProvisionType : d.provType;
              if (!isSbcProv(was)) s.ProvisionType = 'SBC';
              s.SbcName = tg.sbc;
              // The user's whole phone list goes back: a phone left out could be removed from the user
              await api(`/Users(${id})`, { method: 'PATCH', body: JSON.stringify({ Id: id, Phones: fresh.Phones }) });
              moved.push({ d, id, mac: p.MacAddress || d.mac, was: isSbcProv(was) ? '' : String(was || '') });
              error = '';
            }
          } catch (e) { error = e.message; }
          break;
        }
        if (error) errors.push(`${d.number} ${d.model} (${d.mac}): ${error}`);
      }
      // Check what 3CX has now, not what was sent
      const kept = [];
      for (const m of moved) {
        if (closed) break;
        status(`Checking ${m.d.number} ${m.d.model}...`);
        try {
          const fresh = stripOdata(await api(`/Users(${m.id})?$select=Id&$expand=Phones`));
          const s = (fresh?.Phones || []).find((x) => macKey(x.MacAddress) === macKey(m.d.mac))?.Settings || {};
          if (s.SbcName !== tg.sbc) errors.push(`${m.d.number} ${m.d.model} (${m.d.mac}): 3CX did not keep the new router`);
          else if (m.was && !isSbcProv(s.ProvisionType)) errors.push(`${m.d.number} ${m.d.model} (${m.d.mac}): 3CX kept the new router, but the provisioning method is still "${s.ProvisionType ?? m.was}", so the phone does not use the router`);
          else kept.push(m);
        } catch (e) { errors.push(`${m.d.number} ${m.d.model} (${m.d.mac}): ${e.message}`); }
      }
      let reprovOk = 0;
      if (reprov) {
        for (const m of kept) {
          if (closed) break;
          status(`Reprovisioning ${m.d.number} ${m.d.model}...`);
          try { await api('/Users/Pbx.ReprovisionPhone', { method: 'POST', body: JSON.stringify({ mac: m.mac }) }); reprovOk++; }
          catch (e) { errors.push(`${m.d.number} ${m.d.model}: reprovision failed: ${e.message}`); }
        }
      }
      busy = false;
      if (closed) return;
      // The phones that moved are done; the others stay selected
      const done = new Set(kept.map((m) => macKey(m.d.mac)));
      selected = new Set([...selected].filter((k) => !done.has(macKey(devices.find((d) => d.key === k)?.mac))));
      status('Loading phones...');
      let readError = '';
      try { await refresh(); } catch (e) { readError = e.message; render(); }
      const listed = kept.filter((m) => devices.some((d) => macKey(d.mac) === macKey(m.d.mac) && d.sbcName === tg.sbc)).length;
      const switched = kept.filter((m) => m.was).length;
      status(`${kept.length} of ${plural(go.length, 'phone')} now have ${tg.label} as their router in 3CX.` +
        (switched ? ` For ${plural(switched, 'phone')} that ${switched === 1 ? 'was' : 'were'} not behind a router, the provisioning method is now 3CX SBC.` : '') +
        (already.length ? ` ${plural(already.length, 'phone')} already had it.` : '') +
        (!kept.length ? '' : reprov ? ` Reprovisioned ${reprovOk} of them.` : ' The phones use it after they are provisioned again: use Reprovision in Phone settings to do that now.') +
        (readError ? `\nThe list could not be read again (${readError}): Reload to see the phones under their new router.`
          : listed < kept.length ? `\n${plural(kept.length - listed, 'phone')} still ${kept.length - listed === 1 ? 'shows' : 'show'} in ${kept.length - listed === 1 ? 'its' : 'their'} old place in the list. Reload later.` : '') +
        (errors.length ? '\n' + errors.join('\n') : ''));
    }

    // --- Interaction ---
    $('list').addEventListener('click', (e) => {
      if (busy) return;
      const gs = e.target.closest('[data-gsel]');
      if (gs) {
        const list = shownByGroup.get(gs.dataset.gsel) || [];
        const on = !list.every((d) => selected.has(d.key));
        list.forEach((d) => (on ? selected.add(d.key) : selected.delete(d.key)));
        lastIdx = null;
        hidePanel(); // an open form belongs to the previous selection
        return render();
      }
      const g = e.target.closest('.tx-grp');
      if (g) {
        collapsed.has(g.dataset.g) ? collapsed.delete(g.dataset.g) : collapsed.add(g.dataset.g);
        lastIdx = null;
        return render();
      }
      const row = e.target.closest('.tx-row');
      if (!row) return;
      const idx = shownPhones.findIndex((d) => d.key === row.dataset.k);
      const on = !selected.has(row.dataset.k);
      const [a, b] = e.shiftKey && lastIdx !== null && lastIdx < shownPhones.length ? [Math.min(lastIdx, idx), Math.max(lastIdx, idx)] : [idx, idx];
      for (let i = a; i <= b; i++) on ? selected.add(shownPhones[i].key) : selected.delete(shownPhones[i].key);
      lastIdx = idx;
      hidePanel();
      render();
    });
    $('search').oninput = () => { lastIdx = null; render(); };
    for (const r of ['dept', 'online']) $(r).onchange = () => { lastIdx = null; render(); };
    // Hidden phones can't stay ticked: phones not behind a router are only shown with "Also phones not behind a router"
    $('show').onchange = () => { selected = new Set(selPhones().map((d) => d.key)); lastIdx = null; hidePanel(); render(); };
    $('expand').onclick = () => { collapsed.clear(); lastIdx = null; render(); };
    $('collapse').onclick = () => { collapsed = new Set(['', ...data.groups.map((g) => g.key)]); lastIdx = null; render(); };
    $('move').onclick = openMove;
    $('selnone').onclick = () => { selected.clear(); hidePanel(); render(); };
    $('reload').onclick = () => { hidePanel(); load(); };

    load();
    return { isDirty: () => busy, destroy: () => { closed = true; } };
  }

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

  function mountBlf(root) {
    root.innerHTML = `
      <div class="tx-top">
        <label>Search<input data-r="search" placeholder="number, name, key" style="width:230px"></label>
        <label>Department<select data-r="dept"><option value="">All departments</option></select></label>
        <label>Show
          <select data-r="filter"><option value="all">All users</option><option value="sel">Selected only</option><option value="changed">Changes only</option></select>
        </label>
      </div>
      <div class="tx-tools">
        <button data-r="selall">Check visible</button>
        <button data-r="selnone">Uncheck all</button>
        <span class="tx-sep"></span>
        <button data-r="copy">Copy keys to selected</button>
        <button data-r="revert">Undo changes</button>
        <span class="tx-muted" style="margin-left:6px">The pencil opens one user's keys</span>
        <span class="sp"></span><span data-r="counts" class="tx-muted"></span>
      </div>
      <div class="tx-note" data-r="note" style="display:none"></div>
      <div class="tx-panel" data-r="panel" style="display:none"></div>
      <div class="tx-scroll tx-list" data-r="list"></div>
      <div class="tx-foot">
        <span data-r="status" class="tx-status"></span><span class="sp"></span>
        <button data-r="reload">Reload</button>
        <button data-r="save" class="tx-primary" disabled>Save</button>
      </div>`;
    const $ = refs(root);
    const status = (m) => { $('status').textContent = m; };
    let users = [];           // from loadUserList, plus keys: the layout in 3CX, or null if it could not be read
    let pending = new Map();  // user id -> keys to save
    let selected = new Set(); // user ids
    let parking = new Map();  // shared parking spot -> its ID, from the layouts of all users
    let shown = [];
    let lastIdx = null;
    let busy = false;
    let editor = null;        // { u, draft } while one user's keys are open

    const now = (u) => pending.get(u.id) ?? u.keys;
    const byNumber = (n) => users.find((u) => u.Number === String(n).trim());
    const deptName = (u) => u.depts.map((d) => d.name).join(', ');
    const lines = (items, line, max = 15) => items.slice(0, max).map(line).join('\n') + (items.length > max ? `\n…and ${items.length - max} more` : '');

    function stage(u, keys) {
      if (sameKeys(keys, u.keys)) pending.delete(u.id); else pending.set(u.id, keys);
    }

    // keep: changes to mark again after loading, for the users where 3CX does not have them yet
    async function load(message, keep) {
      status('Loading users and their keys...');
      try {
        const list = await loadUserList(USERS_BLF);
        users = list.users.map((u) => ({ ...u, keys: parseBlfs(u.blfs) }));
        parking = new Map();
        users.forEach((u) => (u.keys || []).forEach((k) => { if (k.kind === 'SharedParking' && k.value) parking.set(k.value, k.id); }));
        pending = new Map();
        for (const [id, keys] of keep || []) {
          const u = users.find((x) => x.id === id);
          if (u?.keys) stage(u, keys);
        }
        selected = new Set([...selected].filter((id) => users.some((u) => u.id === id)));
        lastIdx = null;
        const keepDept = $('dept').value;
        $('dept').innerHTML = '<option value="">All departments</option>' + list.depts.map((d) => `<option value="${esc(d.id)}">${esc(d.name)}</option>`).join('');
        $('dept').value = keepDept;
        if ($('dept').selectedIndex < 0) $('dept').selectedIndex = 0;
        const unreadable = users.filter((u) => !u.keys).length;
        const note = !list.feats.blfs ? 'This 3CX version did not return the BLF keys of the users, so there is nothing to show.'
          : unreadable ? `The keys of ${plural(unreadable, 'user')} could not be read. This tool leaves those users alone; change their keys in 3CX.` : '';
        $('note').textContent = note;
        $('note').style.display = note ? 'block' : 'none';
        closePanel();
        render();
        status(message || `${plural(users.length, 'user')}, ${plural(users.filter((u) => u.keys?.length).length, 'user')} with keys. Tick users and use Copy keys, or click the pencil to edit one user.`);
        return true;
      } catch (e) {
        status('Error: ' + e.message);
        return false;
      }
    }

    function visible() {
      const q = $('search').value.trim().toLowerCase();
      const prefix = /^\d+x+$/i.test(q) ? q.replace(/x/gi, '') : null; // "1xx" => number prefix
      const dept = $('dept').value, f = $('filter').value;
      return users.filter((u) => {
        if (q) {
          if (prefix !== null) { if (!u.Number.startsWith(prefix)) return false; }
          else {
            const hay = [u.Number, u.name, deptName(u), ...(now(u) || []).map(blfText)].join(' ').toLowerCase();
            if (!q.split(/\s+/).every((w) => hay.includes(w))) return false;
          }
        }
        if (dept && !u.depts.some((d) => d.id === dept)) return false;
        if (f === 'sel' && !selected.has(u.id)) return false;
        return f !== 'changed' || pending.has(u.id);
      }).sort((a, b) => cmp(a.Number, b.Number));
    }

    function keyTags(u) {
      const keys = now(u);
      if (!keys) return '<span class="tx-no">Could not be read. Change these keys in 3CX.</span>';
      return keys.map((k) => `<span class="tx-tag" title="Button ${k.no}: ${esc(blfText(k))}"><b>${k.no}</b> ${esc(blfText(k))}</span>`).join('') ||
        '<span class="tx-faint">No keys</span>';
    }

    function render() {
      shown = visible();
      const rows = shown.map((u) => {
        const s = selected.has(u.id), ch = pending.has(u.id), d = deptName(u);
        const was = ch ? ` title="${esc('Not saved yet. In 3CX now: ' + ((u.keys || []).map((k) => `${k.no} ${blfText(k)}`).join(', ') || 'no keys'))}"` : '';
        return `<div class="tx-r tx-row ${ch ? 'add' : s ? 'sel' : ''}" data-k="${u.id}">
          <div><input type="checkbox" tabindex="-1" ${s ? 'checked' : ''}></div><div><b>${esc(u.Number)}</b></div>
          <div title="${esc(u.name)}">${esc(u.name)}</div><div title="${esc(d)}">${esc(d)}</div>
          <div class="tx-wrap"${was}>${keyTags(u)}</div>
          <div>${u.keys ? `<button class="tx-iconbtn" data-edit="${u.id}" title="Edit the keys of ${esc(u.Number)}" aria-label="Edit keys">${icon('pencil', 15)}</button>` : ''}</div></div>`;
      }).join('');
      const list = $('list');
      list.style.setProperty('--cols', '38px 70px minmax(140px,1fr) minmax(110px,.8fr) minmax(300px,3fr) 48px');
      list.innerHTML = '<div class="tx-r tx-h"><div></div><div>Number</div><div>Name</div><div>Department</div><div>Keys (button and what it does)</div><div></div></div>' +
        (rows || `<div class="tx-empty">${users.length ? 'No users match the filters.' : 'No users found.'}</div>`);
      $('counts').textContent = `${shown.length} visible · ${selected.size} selected · ${pending.size} changed`;
      $('copy').disabled = !selected.size || busy;
      for (const r of ['revert', 'save']) $(r).disabled = !pending.size || busy;
      for (const r of ['reload', 'selall', 'selnone']) $(r).disabled = busy;
    }

    // --- Panel (editor or copier) ---
    function showPanel(html) {
      const p = $('panel');
      p.innerHTML = html;
      p.style.display = 'block';
      p.scrollTop = 0;
      return (name) => p.querySelector(`[data-p="${name}"]`);
    }
    function closePanel() {
      editor = null;
      $('panel').style.display = 'none';
      $('panel').innerHTML = '';
    }
    const editorDirty = () => !!editor && !sameKeys(editor.draft, now(editor.u));
    const panelOk = () => !editorDirty() || confirm('Discard the changes to the keys you are editing?');

    // --- Editor: one user's keys ---
    function openEditor(u) {
      if (!u?.keys || busy || !panelOk()) return;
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
      const P = showPanel(`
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
      P('cancel').onclick = () => { if (panelOk()) closePanel(); };
      P('done').onclick = () => {
        const errors = finishDraft();
        if (errors.length) { P('msg').textContent = errors.join(' '); return; }
        stage(u, editor.draft);
        closePanel();
        render();
        status(pending.has(u.id) ? `Keys of ${u.Number} marked, shown in green. Click Save to write them to 3CX.` : `The keys of ${u.Number} are the same as in 3CX.`);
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
    $('copy').onclick = () => {
      if (busy || !selected.size || !panelOk()) return;
      editor = null;
      const sources = users.filter((u) => now(u)?.length);
      if (!sources.length) return alert('None of the users has keys to copy.');
      const P = showPanel(`
        <div class="tx-panel-h">Copy keys to ${plural(selected.size, 'selected user')}</div>
        <div class="tx-muted" style="margin-bottom:8px">Each selected user gets these keys on the same buttons. Their own keys are replaced.</div>
        <div class="tx-prow">
          <label>Copy the keys of<select data-p="src" style="min-width:240px"><option value="">Pick a user</option>${sources.map((u) =>
            `<option value="${u.id}">${esc(u.Number)} ${esc(u.name)} (${plural(now(u).length, 'key')})</option>`).join('')}</select></label>
          <label>A key for the user's own extension<select data-p="own">
            <option value="shift">Remove it and move the next keys up</option>
            <option value="gap">Remove it and leave the button empty</option>
            <option value="keep">Keep it</option></select></label>
        </div>
        <div data-p="preview" style="margin-bottom:10px"></div>
        <div class="tx-prow" style="margin:0"><button data-p="go" class="tx-primary" disabled>Mark changes</button><button data-p="cancel">Cancel</button></div>`);
      const src = () => users.find((u) => String(u.id) === P('src').value);
      P('src').onchange = () => {
        const s = src();
        P('go').disabled = !s;
        P('preview').innerHTML = s ? now(s).map((k) => `<span class="tx-tag"><b>${k.no}</b> ${esc(blfText(k))}</span>`).join('') : '';
      };
      P('cancel').onclick = closePanel;
      P('go').onclick = () => {
        const s = src(), mode = P('own').value;
        if (!s) return;
        const targets = users.filter((u) => selected.has(u.id) && u !== s);
        const unreadable = targets.filter((u) => !u.keys);
        let own = 0;
        for (const t of targets.filter((u) => u.keys)) {
          const r = dropOwnKeys(now(s).map((k) => ({ ...k })), t, mode);
          own += r.count;
          stage(t, r.keys);
        }
        closePanel();
        render();
        const changed = targets.filter((u) => pending.has(u.id)).length;
        status(`Keys of ${s.Number} copied to ${plural(changed, 'user')}, shown in green. Check them and click Save.` +
          (own ? ` ${plural(own, 'key')} for the user's own extension ${mode === 'shift' ? 'removed, the next keys moved up' : mode === 'gap' ? 'removed, the button left empty' : 'kept'}.` : '') +
          (selected.has(s.id) ? ` ${s.Number} itself was skipped.` : '') +
          (unreadable.length ? `\nSkipped, because their keys could not be read: ${unreadable.map((u) => u.Number).join(', ')}` : ''));
      };
    };

    // --- Save: per user, read the keys again, and write the whole layout only if nobody changed it in the meantime ---
    $('save').onclick = async () => {
      if (!pending.size || busy || !panelOk()) return;
      const todo = users.filter((u) => pending.has(u.id));
      if (!confirm(`Save the keys of ${plural(todo.length, 'user')}?\n\n${lines(todo, (u) => `${u.Number} ${u.name}: ${plural(pending.get(u.id).length, 'key')}`)}`)) return;
      const want = new Map(pending);
      busy = true;
      closePanel();
      render();
      const errors = [];
      for (let i = 0; i < todo.length; i++) {
        const u = todo[i];
        status(`Saving ${i + 1}/${todo.length}: ${u.Number} ${u.name}`);
        try {
          const fresh = await api(`/Users(${u.id})?$select=Id,Blfs`);
          const cur = parseBlfs(fresh?.Blfs);
          if (!cur || !sameKeys(cur, u.keys)) { errors.push(`${u.Number}: the keys were changed in 3CX in the meantime. Reload and try again.`); continue; }
          await api(`/Users(${u.id})`, { method: 'PATCH', body: JSON.stringify({ Id: u.id, Blfs: renderBlfs(want.get(u.id)) }) });
        } catch (e) { errors.push(`${u.Number} ${u.name}: ${e.message}`); }
      }
      busy = false;
      if (!(await load('Checking...', want))) return;
      // Report what 3CX now returns, not what was sent
      const ok = [...want].filter(([id, keys]) => { const u = users.find((x) => x.id === id); return u?.keys && sameKeys(u.keys, keys); }).length;
      status(`${ok} of ${plural(want.size, 'user')} now have the new keys in 3CX.` +
        (pending.size ? ` ${plural(pending.size, 'user')} still marked: Save tries again, Undo changes drops them.` : '') +
        (ok ? ' A phone shows new keys after it is provisioned again: use Reprovision in Phone settings if it does not.' : '') +
        (errors.length ? `\n${errors.join('\n')}` : ''));
    };

    // --- Interaction ---
    $('list').addEventListener('click', (e) => {
      if (busy) return;
      const ed = e.target.closest('[data-edit]');
      if (ed) return openEditor(users.find((u) => String(u.id) === ed.dataset.edit));
      const row = e.target.closest('.tx-row');
      if (!row) return;
      const id = Number(row.dataset.k);
      const idx = shown.findIndex((u) => u.id === id);
      const on = !selected.has(id);
      const [a, b] = e.shiftKey && lastIdx !== null && lastIdx < shown.length ? [Math.min(lastIdx, idx), Math.max(lastIdx, idx)] : [idx, idx];
      for (let i = a; i <= b; i++) on ? selected.add(shown[i].id) : selected.delete(shown[i].id);
      lastIdx = idx;
      render();
    });
    $('search').oninput = () => { lastIdx = null; render(); };
    for (const r of ['dept', 'filter']) $(r).onchange = () => { lastIdx = null; render(); };
    $('selall').onclick = () => { shown.forEach((u) => selected.add(u.id)); render(); };
    $('selnone').onclick = () => { selected.clear(); render(); };
    $('revert').onclick = () => { if (panelOk()) { closePanel(); pending = new Map(); render(); } };
    $('reload').onclick = () => { if ((!pending.size && !editorDirty()) || confirm('Unsaved changes will be lost. Reload?')) load(); };

    load();
    return { isDirty: () => busy || pending.size > 0 || editorDirty() };
  }

  // =====================================================================
  // Shared by the tools below: fields per 3CX build, destinations, schedules, CSV
  // =====================================================================
  // Field names and enum values come from the XAPI spec (swagger.yaml of 3CX 20.0.10.1821).

  // GET with $select of the fields this 3CX build has: on a 400 that names one of the fields, leave it out and try again.
  // make(select) builds the path. Resolves { data, fields }; data is a list (all pages) or, with one, a single entity.
  // key: what the fields are remembered under (default: the path), so a rejected field is not asked again
  const fieldsKnown = new Map();
  async function getFields(make, fields, one = false, key = make(fields.join(','))) {
    let f = fieldsKnown.get(key) || [...fields];
    for (let i = 0; i <= fields.length; i++) {
      try {
        const path = make(f.join(','));
        const data = one ? stripOdata(await api(path)) : await getAll(path);
        fieldsKnown.set(key, f);
        return { data, fields: f };
      } catch (e) {
        const reply = String(e.message).split(' -> ').slice(1).join(' -> ');
        if (!/^400/.test(reply)) throw e;
        const quoted = [...reply.matchAll(/'([A-Za-z0-9_]+)'/g)].map((m) => m[1]);
        const bad = f.find((x) => quoted.includes(x)) || f.find((x) => new RegExp(`\\b${x}\\b`).test(reply));
        if (!bad) throw e;
        f = f.filter((x) => x !== bad);
      }
    }
    throw new Error('3CX refused the fields: ' + fields.join(', '));
  }

  const csvCell = (v) => (/[",;\r\n]/.test(String(v ?? '')) ? `"${String(v).replace(/"/g, '""')}"` : String(v ?? ''));
  // With a byte order mark, so Excel reads the accents right
  const downloadCsv = (filename, rows) => download(filename, '\ufeff' + rows.map((r) => r.map(csvCell).join(',')).join('\r\n'), 'text/csv');
  const today = () => { const t = new Date(); return `${t.getFullYear()}-${pad(t.getMonth() + 1)}-${pad(t.getDate())}`; };
  const linesOf = (items, line, max = 15) => items.slice(0, max).map(line).join('\n') + (items.length > max ? `\n…and ${items.length - max} more` : '');

  // True when every value in sent is in got too. Names and tags of destinations are left out: 3CX fills them in.
  function covers(sent, got) {
    if (Array.isArray(sent)) return Array.isArray(got) && got.length === sent.length && sent.every((x, i) => covers(x, got[i]));
    if (sent && typeof sent === 'object') return Object.keys(sent).every((k) => k === 'Name' || k === 'Tags' || covers(sent[k], got?.[k]));
    return (sent ?? null) === (got ?? null) || (sent === '' && got == null) || (sent == null && got === '');
  }

  // --- Extensions and destinations ---
  // Every number in the PBX (users, queues, ring groups, digital receptionists, call flow apps, ...): Map number -> peer
  async function loadPeers() {
    const data = await firstWorking(['/Peers?$select=Id,Number,Name,Type&$orderby=Number', '/Peers?$orderby=Number']);
    return new Map(data.filter((p) => p.Number != null && p.Number !== '')
      .map((p) => [String(p.Number), { id: p.Id, number: String(p.Number), name: p.Name || '', type: p.Type || '' }]));
  }
  const PEER_LABEL = { Extension: 'User', Queue: 'Queue', RingGroup: 'Ring group', IVR: 'Digital receptionist', RoutePoint: 'Call flow app',
    Fax: 'Fax', Conference: 'Conference', Parking: 'Park', ExternalLine: 'Trunk', Group: 'Department', SpecialMenu: 'Special menu' };
  const peerText = (p) => (p ? `${p.type && p.type !== 'Extension' ? (PEER_LABEL[p.type] || p.type) + ' ' : ''}${p.number}${p.name ? ' ' + p.name : ''}` : '');

  // Pbx.DestinationType
  const DEST_LABEL = { None: 'End call', VoiceMail: 'Voicemail', Extension: 'Extension', Queue: 'Queue', RingGroup: 'Ring group',
    IVR: 'Digital receptionist', External: 'External number', Fax: 'Fax', Boomerang: 'Back to the caller', Deflect: 'Deflect',
    VoiceMailOfDestination: 'Voicemail of the destination', Callback: 'Callback', RoutePoint: 'Call flow app', ProceedWithNoExceptions: 'Go on as usual' };
  // Destinations that name an extension of this PBX in Number; External has its number in External
  const DEST_NUMBERED = new Set(['VoiceMail', 'Extension', 'Queue', 'RingGroup', 'IVR', 'Fax', 'RoutePoint']);
  const isDest = (o) => !!o && typeof o === 'object' && 'To' in o;
  function destText(d, peers) {
    if (!d || !d.To) return '';
    if (d.To === 'External') return `External ${d.External || d.Number || ''}`.trim();
    if (!DEST_NUMBERED.has(d.To)) return DEST_LABEL[d.To] || d.To;
    const n = String(d.Number ?? ''), name = peers?.get(n)?.name || d.Name || '';
    const kind = d.To === 'Extension' ? '' : d.To === 'VoiceMail' ? 'Voicemail ' : (DEST_LABEL[d.To] || d.To) + ' ';
    return `${kind}${n}${name ? ' ' + name : ''}`;
  }
  const destKey = (d) => (!d || !d.To ? '' : d.To === 'External' ? 'External|' + (d.External || '') : DEST_NUMBERED.has(d.To) ? `${d.To}|${d.Number ?? ''}` : d.To);
  // Options of a <select> for a destination, values as destKey; "External|" needs the number from a separate input
  function destOptions(peers, { none = true, extras = [] } = {}) {
    const all = [...peers.values()].sort((a, b) => cmp(a.number, b.number));
    const opt = (v, t) => `<option value="${esc(v)}">${esc(t)}</option>`;
    const group = (label, type, to) => {
      const list = all.filter((p) => p.type === type);
      return list.length ? `<optgroup label="${esc(label)}">${list.map((p) => opt(`${to}|${p.number}`, `${p.number} ${p.name}`)).join('')}</optgroup>` : '';
    };
    return (none ? opt('None', 'End call') : '') + extras.map(([v, t]) => opt(v, t)).join('') + opt('External|', 'External number…') +
      group('Users', 'Extension', 'Extension') + group('Voicemail of', 'Extension', 'VoiceMail') + group('Queues', 'Queue', 'Queue') +
      group('Ring groups', 'RingGroup', 'RingGroup') + group('Digital receptionists', 'IVR', 'IVR') + group('Call flow apps', 'RoutePoint', 'RoutePoint');
  }
  function makeDest(value, external, peers) {
    const [to, number] = String(value).split('|');
    if (to === 'External') return { To: 'External', External: String(external || '').trim() };
    if (!number) return { To: to };
    const p = peers.get(number);
    return { To: to, Number: number, ...(p?.name ? { Name: p.name } : {}), ...(p?.type ? { Type: p.type } : {}) };
  }
  // A destination field: a select plus an input for an external number, shown only when needed
  const destField = (name, peers, opts) => `<span class="tx-dest"><select data-p="${name}" class="tx-wide">${destOptions(peers, opts)}</select>` +
    `<input data-p="${name}-ext" placeholder="external number" style="display:none;width:160px"></span>`;
  function wireDest(P, name) {
    const sync = () => { P(name + '-ext').style.display = P(name).value === 'External|' ? '' : 'none'; };
    P(name).addEventListener('change', sync);
    sync();
    return {
      set: (d) => { P(name).value = destKey(d); if (P(name).selectedIndex < 0) P(name).selectedIndex = 0; P(name + '-ext').value = d?.External || ''; sync(); },
      get: (peers) => makeDest(P(name).value, P(name + '-ext').value, peers),
      valid: () => P(name).value !== 'External|' || /\d/.test(P(name + '-ext').value),
    };
  }

  // Call each destination in o with (destination, path); path names the field, such as "ForwardNoAnswer"
  function eachDest(o, fn, path = '') {
    if (Array.isArray(o)) o.forEach((x, i) => eachDest(x, fn, path));
    else if (o && typeof o === 'object') {
      if (isDest(o)) fn(o, path);
      for (const [k, v] of Object.entries(o)) if (v && typeof v === 'object') eachDest(v, fn, path ? `${path}.${k}` : k);
    }
  }
  const ROUTE_LABEL = {
    ForwardNoAnswer: 'If no answer', 'BreakRoute.Route': 'During breaks', 'HolidaysRoute.Route': 'On holidays',
    'OutOfOfficeRoute.Route': 'Out of office hours', 'OfficeRoute.Route': 'During office hours',
    OfficeHoursDestination: 'During office hours', OutOfOfficeHoursDestination: 'Out of office hours', HolidaysDestination: 'On holidays',
    CustomOperator: 'Custom operator',
  };
  const FWD_LABEL = {
    NoAnswerInternal: 'no answer, internal calls', NoAnswerExternal: 'no answer, external calls', BusyInternal: 'busy, internal calls',
    BusyExternal: 'busy, external calls', NotRegisteredInternal: 'not registered, internal calls', NotRegisteredExternal: 'not registered, external calls',
    Internal: 'internal calls', External: 'external calls',
  };
  const profileName = (p) => p.CustomName || p.Name || 'Status';
  const fwdLabel = (p, path) => `${profileName(p)}: ${FWD_LABEL[path.split('.').pop()] || path}`;

  // --- Schedules (Pbx.Schedule: Type, IgnoreHolidays, Periods of { DayOfWeek, Start, Stop } with times as HH:MM:SS) ---
  const WEEK = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
  const hm = (t) => String(t || '').slice(0, 5);
  function dayRanges(s) {
    const by = Object.fromEntries(WEEK.map((d) => [d, []]));
    for (const p of s?.Periods || []) if (by[p.DayOfWeek]) by[p.DayOfWeek].push([p.Start, p.Stop]);
    for (const d of WEEK) by[d].sort((a, b) => cmp(a[0], b[0]));
    return by;
  }
  const rangesText = (list) => list.map(([a, b]) => `${hm(a)}-${hm(b)}`).join(', ');
  // "9-12:30, 13:00-17" -> [['09:00:00', '12:30:00'], ['13:00:00', '17:00:00']]; 24:00 is the end of the day
  function parseTimeRanges(text) {
    const out = [];
    for (const part of String(text || '').split(/[,;]+/).map((x) => x.trim()).filter(Boolean)) {
      const m = /^(\d{1,2})(?:[:.](\d{2}))?\s*(?:-|–|to)\s*(\d{1,2})(?:[:.](\d{2}))?$/i.exec(part);
      if (!m) throw new Error(`"${part}" is not a time range such as 09:00-17:00`);
      const time = (h, mi, end) => {
        h = Number(h); mi = Number(mi || 0);
        if (end && h === 24 && mi === 0) return '23:59:59';
        if (h > 23 || mi > 59) throw new Error(`"${part}": no such time`);
        return `${pad(h)}:${pad(mi)}:00`;
      };
      const a = time(m[1], m[2]), b = time(m[3], m[4], true);
      if (b <= a) throw new Error(`"${part}": the end must be after the start`);
      out.push([a, b]);
    }
    out.sort((x, y) => cmp(x[0], y[0]));
    for (let i = 1; i < out.length; i++) if (out[i][0] < out[i - 1][1]) throw new Error(`${rangesText([out[i - 1]])} and ${rangesText([out[i]])} overlap`);
    return out;
  }
  const periodsOf = (by) => WEEK.flatMap((d) => (by[d] || []).map(([Start, Stop]) => ({ DayOfWeek: d, Start, Stop })));
  const sameRanges = (a, b) => WEEK.every((d) => rangesText(a[d] || []) === rangesText(b[d] || []));

  // =====================================================================
  // Tool: Health check (reads only)
  // =====================================================================
  // Reads phones, users, queues, ring groups, digital receptionists, inbound rules and DID numbers, and lists what
  // looks wrong or is worth a look. Each source is optional: what can't be read is named, the other checks still run.
  const HEALTH_SOURCES = {
    devices: ['phones', () => firstWorking(SIP_DEVICES)],
    users: ['users', () => firstWorking([
      '/Users?$select=Id,Number,FirstName,LastName,EmailAddress,Enabled,IsRegistered&$expand=Phones($select=MacAddress),ForwardingProfiles&$orderby=Number',
      '/Users?$select=Id,Number,FirstName,LastName,EmailAddress,IsRegistered&$expand=Phones($select=MacAddress)&$orderby=Number',
      '/Users?$select=Id,Number,FirstName,LastName,EmailAddress&$orderby=Number',
    ])],
    queues: ['queues', () => firstWorking([
      '/Queues?$select=Id,Number,Name,ForwardNoAnswer,BreakRoute,HolidaysRoute,OutOfOfficeRoute&$expand=Agents($select=Number)&$orderby=Number',
      '/Queues?$select=Id,Number,Name&$expand=Agents&$orderby=Number',
    ])],
    ringGroups: ['ring groups', () => firstWorking([
      '/RingGroups?$select=Id,Number,Name,ForwardNoAnswer,BreakRoute,HolidaysRoute,OutOfOfficeRoute&$expand=Members($select=Number)&$orderby=Number',
      '/RingGroups?$select=Id,Number,Name&$expand=Members&$orderby=Number',
    ])],
    ivrs: ['digital receptionists', () => firstWorking([
      '/Receptionists?$select=Id,Number,Name,TimeoutForwardDN,TimeoutForwardType,InvalidKeyForwardDN,BreakRoute,HolidaysRoute,OutOfOfficeRoute&$expand=Forwards&$orderby=Number',
      '/Receptionists?$orderby=Number',
    ])],
    rules: ['inbound rules', () => firstWorking(['/InboundRules?$select=Id,RuleName,Data,OfficeHoursDestination,OutOfOfficeHoursDestination,HolidaysDestination', '/InboundRules'])],
    dids: ['DID numbers', () => firstWorking(['/DidNumbers?$expand=RoutingRule($select=Id)', '/DidNumbers'])],
    trunks: ['trunks', () => firstWorking(TRUNK_DIDS)],
    peers: ['extensions', () => loadPeers()],
  };
  // Forwarding of a digital receptionist key: only these types name an extension in ForwardDN
  const IVR_FORWARD_DN = new Set(['Extension', 'RingGroup', 'Queue', 'IVR', 'VoiceMail']);

  // The checks, from what could be read; a check whose source is missing is left out
  function healthChecks(s) {
    const out = [];
    const add = (id, level, title, hint, items, needs) => { if (needs.every((k) => s[k])) out.push({ id, level, title, hint, items }); };
    const now = Date.now();
    const uname = (u) => `${u.FirstName || ''} ${u.LastName || ''}`.trim();
    const who = (u) => `${u.Number} ${uname(u)}`.trim();
    // One row per phone: a phone with lines for several extensions has a row for each in SipDevices
    const phones = s.devices ? [...new Map(s.devices.map(sipDevice).filter((d) => d.mac).map((d) => [d.mac, d])).values()] : [];
    const phoneItem = (d, extra) => ({ a: `${d.number} ${d.name}`.trim(), b: `${d.model} · ${d.mac}`, c: extra });

    add('offline', 'warn', 'Phones offline', '3CX has these IP phones, but they are not registered now.',
      phones.filter((d) => d.online === false).map((d) => phoneItem(d, d.prov)), ['devices']);
    add('firmware', 'info', 'Phones with a firmware update', 'Use Phone firmware to upgrade them.',
      phones.filter((d) => d.fwOutdated).map((d) => phoneItem(d, d.fwVersion ? 'now ' + d.fwVersion : '')), ['devices']);
    add('rps', 'info', 'Phones with an expired RPS entry', 'Only matters for a phone that is reset or replaced. Use Phone RPS to renew.',
      phones.filter((d) => d.capable && (d.expires == null || d.expires < now)).map((d) => phoneItem(d, d.expires == null ? 'no date' : 'expired ' + new Date(d.expires).toLocaleDateString())), ['devices']);

    const users = s.users || [];
    add('email', 'info', 'Users without an email address', 'They get no welcome email, voicemail or missed call emails.',
      users.filter((u) => !u.EmailAddress).map((u) => ({ a: who(u), b: '', c: '' })), ['users']);
    if (users.some((u) => 'IsRegistered' in u) && users.some((u) => Array.isArray(u.Phones))) {
      add('nophone', 'info', 'Users without a phone or app', 'No IP phone in 3CX and not registered with an app now.',
        users.filter((u) => !(u.Phones || []).length && u.IsRegistered === false).map((u) => ({ a: who(u), b: '', c: '' })), ['users']);
    }

    const memberOf = new Map(); // number -> ['Queue 800 Sales', ...]
    const note = (n, where) => memberOf.set(String(n), [...(memberOf.get(String(n)) || []), where]);
    for (const q of s.queues || []) for (const a of q.Agents || []) note(a.Number, `Queue ${q.Number} ${q.Name || ''}`.trim());
    for (const g of s.ringGroups || []) for (const m of g.Members || []) note(m.Number, `Ring group ${g.Number} ${g.Name || ''}`.trim());
    add('emptyq', 'warn', 'Queues without agents', 'Calls to these queues reach nobody.',
      (s.queues || []).filter((q) => !(q.Agents || []).length).map((q) => ({ a: `${q.Number} ${q.Name || ''}`.trim(), b: '', c: '' })), ['queues']);
    add('emptyrg', 'warn', 'Ring groups without members', 'Calls to these ring groups reach nobody.',
      (s.ringGroups || []).filter((g) => !(g.Members || []).length).map((g) => ({ a: `${g.Number} ${g.Name || ''}`.trim(), b: '', c: '' })), ['ringGroups']);
    if (users.some((u) => 'Enabled' in u)) {
      add('disabled', 'warn', 'Disabled users in queues or ring groups', 'They are still agents or members, but cannot take calls.',
        users.filter((u) => u.Enabled === false && memberOf.has(String(u.Number))).map((u) => ({ a: who(u), b: memberOf.get(String(u.Number)).join(', '), c: '' })), ['users']);
    }

    // Forwarding to external numbers: calls that leave the PBX at the company's cost (and a known abuse route)
    if (users.some((u) => Array.isArray(u.ForwardingProfiles))) {
      const items = [];
      for (const u of users) for (const p of u.ForwardingProfiles || []) {
        eachDest(p, (d, path) => { if (d.To === 'External' && (d.External || d.Number)) items.push({ a: who(u), b: fwdLabel(p, path), c: d.External || d.Number }); });
      }
      add('external', 'info', 'Forwarding to external numbers', 'Check that each number is meant: these calls go out over your trunks.', items, ['users']);
    }

    // Destinations that name an extension that does not exist (deleted, or renumbered)
    if (s.peers) {
      const items = [];
      const check = (where, what, d) => {
        if (d && DEST_NUMBERED.has(d.To) && d.Number && !s.peers.has(String(d.Number))) items.push({ a: where, b: what, c: `${DEST_LABEL[d.To] || d.To} ${d.Number}` });
      };
      const walk = (where, o) => eachDest(o, (d, path) => check(where, ROUTE_LABEL[path] || path, d));
      for (const q of s.queues || []) walk(`Queue ${q.Number} ${q.Name || ''}`.trim(), q);
      for (const g of s.ringGroups || []) walk(`Ring group ${g.Number} ${g.Name || ''}`.trim(), g);
      for (const r of s.ivrs || []) {
        const where = `Digital receptionist ${r.Number} ${r.Name || ''}`.trim();
        walk(where, { BreakRoute: r.BreakRoute, HolidaysRoute: r.HolidaysRoute, OutOfOfficeRoute: r.OutOfOfficeRoute });
        for (const f of r.Forwards || []) {
          if (IVR_FORWARD_DN.has(f.ForwardType) && f.ForwardDN && !s.peers.has(String(f.ForwardDN))) items.push({ a: where, b: `Key ${f.Input}`, c: f.ForwardDN });
        }
        if (IVR_FORWARD_DN.has(r.TimeoutForwardType) && r.TimeoutForwardDN && !s.peers.has(String(r.TimeoutForwardDN))) items.push({ a: where, b: 'No input', c: r.TimeoutForwardDN });
      }
      for (const r of s.rules || []) walk(`Inbound rule ${r.RuleName || r.Data || r.Id}`, r);
      for (const u of users) for (const p of u.ForwardingProfiles || []) eachDest(p, (d, path) => check(who(u), fwdLabel(p, path), d));
      add('broken', 'warn', 'Destinations that do not exist', 'These point to an extension, queue or other number that 3CX does not have.', items, ['peers']);
    }

    if (s.dids) {
      const ruled = new Set((s.rules || []).map((r) => String(r.Data || '')));
      const bridge = new Set((s.trunks || []).filter(isWebMeetingTrunk).map((t) => t.Id)); // dial-in numbers of web meetings
      add('dids', 'info', 'DID numbers without a route', 'Calls to these numbers have no destination. Use DID numbers to assign them.',
        s.dids.filter((x) => !x.RoutingRule && !ruled.has(String(x.Number)) && !bridge.has(x.TrunkId)).map((x) => ({ a: x.Number, b: '', c: '' })), ['dids']);
    }
    return out;
  }

  function mountHealth(root) {
    root.innerHTML = `
      <div class="tx-top">
        <label>Search<input data-r="search" placeholder="number, name, text" style="width:240px"></label>
        <label>Show
          <select data-r="show"><option value="found">Checks that found something</option><option value="">All checks</option></select>
        </label>
      </div>
      <div class="tx-tools">
        <button data-r="expand">Expand all</button>
        <button data-r="collapse">Collapse all</button>
        <span class="tx-muted" style="margin-left:6px">Reads only: nothing is changed</span>
        <span class="sp"></span><span data-r="counts" class="tx-muted"></span>
      </div>
      <div class="tx-note" data-r="note" style="display:none"></div>
      <div class="tx-scroll tx-list" data-r="list"></div>
      <div class="tx-foot">
        <span data-r="status" class="tx-status"></span><span class="sp"></span>
        <button data-r="csv" disabled>Export CSV</button>
        <button data-r="reload">Reload</button>
      </div>`;
    const $ = refs(root);
    const status = (m) => { $('status').textContent = m; };
    let checks = [];
    let open = new Set(); // ids of expanded checks
    let closed = false;

    async function load() {
      status('Checking...');
      $('reload').disabled = true;
      const keys = Object.keys(HEALTH_SOURCES);
      const got = await Promise.allSettled(keys.map((k) => HEALTH_SOURCES[k][1]()));
      if (closed) return;
      const s = {}, failed = [];
      got.forEach((r, i) => { if (r.status === 'fulfilled') s[keys[i]] = r.value; else failed.push(`${HEALTH_SOURCES[keys[i]][0]} (${r.reason?.message || r.reason})`); });
      checks = healthChecks(s);
      open = new Set(checks.filter((c) => c.items.length && c.items.length <= 20).map((c) => c.id));
      $('note').textContent = failed.length ? `Could not read: ${failed.join('; ')}. The checks that need them are left out.` : '';
      $('note').style.display = failed.length ? 'block' : 'none';
      const found = checks.filter((c) => c.items.length);
      status(`${plural(checks.length, 'check')}: ${found.length ? `${found.length} found something (${plural(found.reduce((n, c) => n + c.items.length, 0), 'item')})` : 'nothing found'}.`);
      $('reload').disabled = false;
      $('csv').disabled = !found.length;
      render();
    }

    function render() {
      const q = $('search').value.trim().toLowerCase();
      const words = q.split(/\s+/).filter(Boolean);
      const hit = (it) => words.every((w) => `${it.a} ${it.b} ${it.c}`.toLowerCase().includes(w));
      let html = '', shown = 0;
      for (const c of checks) {
        const items = c.items.filter(hit);
        if ($('show').value === 'found' && !items.length) continue;
        if (q && !items.length) continue;
        shown += items.length;
        const isOpen = open.has(c.id) || (q && items.length);
        const mark = !c.items.length ? '<span class="tx-ok">✓</span>' : c.level === 'warn' ? '<span class="tx-warn">⚠</span>' : '<span class="tx-muted">ℹ</span>';
        html += `<div class="tx-r tx-grp" data-g="${esc(c.id)}"><div><span class="tx-tw">${c.items.length ? (isOpen ? '▾' : '▸') : ''}</span>${mark}
          <b>${esc(c.title)}</b><span class="tx-gr">${esc(c.hint)}</span><span class="sp"></span>
          <span class="tx-gn">${c.items.length}${items.length < c.items.length ? ` · ${items.length} shown` : ''}</span></div></div>`;
        if (!isOpen) continue;
        html += items.map((it) => `<div class="tx-r"><div></div><div title="${esc(it.a)}">${esc(it.a)}</div><div title="${esc(it.b)}">${esc(it.b)}</div><div title="${esc(it.c)}">${esc(it.c)}</div></div>`).join('');
      }
      const el = $('list');
      el.style.setProperty('--cols', '38px minmax(180px,1fr) minmax(200px,1.3fr) minmax(140px,1fr)');
      el.innerHTML = html || `<div class="tx-empty">${checks.length ? 'Nothing to show.' : ''}</div>`;
      $('counts').textContent = `${plural(shown, 'item')} shown`;
    }

    $('list').addEventListener('click', (e) => {
      const g = e.target.closest('.tx-grp');
      if (!g) return;
      open.has(g.dataset.g) ? open.delete(g.dataset.g) : open.add(g.dataset.g);
      render();
    });
    $('search').oninput = render;
    $('show').onchange = render;
    $('expand').onclick = () => { open = new Set(checks.map((c) => c.id)); render(); };
    $('collapse').onclick = () => { open.clear(); render(); };
    $('reload').onclick = load;
    $('csv').onclick = () => downloadCsv(`3cx-health-${today()}.csv`,
      [['Check', 'Item', 'Detail', 'More'], ...checks.flatMap((c) => c.items.map((it) => [c.title, it.a, it.b, it.c]))]);

    load();
    return { isDirty: () => false, destroy: () => { closed = true; } };
  }

  // =====================================================================
  // Tool: Copy from a template user
  // =====================================================================
  // Copies chosen parts of one user's settings to many users: per user the tool reads the fields again, sends only
  // the chosen fields (PATCH Users), and reads them once more to report what 3CX kept. Forwarding goes per status
  // (by name) into each user's own forwarding profiles; a destination that is the template user's own extension
  // or voicemail becomes the user's own. Only the fields this 3CX build has are read and copied.
  const TEMPLATE_SECTIONS = [
    { id: 'fwd', label: 'Forwarding rules', fields: ['ForwardingProfiles'], on: true,
      about: "Every status (Available, Away, Out of office, custom statuses). A destination that is the template user's own extension or voicemail becomes each user's own." },
    { id: 'hours', label: 'Office hours and breaks', fields: ['Hours', 'BreakTime', 'OfficeHoursProps'], on: true },
    { id: 'vm', label: 'Voicemail', fields: ['VMEnabled', 'VMEmailOptions', 'VMPlayCallerID', 'VMPlayMsgDateTime', 'VMDisablePinAuth'], on: true },
    { id: 'opts', label: 'Options', fields: ['SendEmailMissedCalls', 'CallScreening', 'HideInPhonebook', 'AllowLanOnly', 'PinProtected', 'PinProtectTimeout'], on: false },
    { id: 'app', label: 'App permissions', fields: ['MyPhoneShowRecordings', 'MyPhoneAllowDeleteRecordings', 'MyPhoneHideForwardings', 'MyPhonePush'], on: false },
    { id: 'lang', label: 'Language and prompts', fields: ['Language', 'PromptSet'], on: false },
    { id: 'rec', label: 'Call recording', fields: ['RecordCalls', 'RecordExternalCallsOnly', 'RecordEmailNotify', 'AllowOwnRecordings', 'ForbidRecording'], on: false,
      about: 'Recording calls has legal requirements (consent, GDPR): check them before copying this.' },
  ];
  const TEMPLATE_LABEL = {
    Hours: 'Office hours', BreakTime: 'Breaks', OfficeHoursProps: 'Office hours options',
    VMEnabled: 'Voicemail on', VMEmailOptions: 'Voicemail by email', VMPlayCallerID: 'Play caller ID', VMPlayMsgDateTime: 'Play date and time',
    VMDisablePinAuth: 'No PIN to listen to voicemail', SendEmailMissedCalls: 'Email missed calls', CallScreening: 'Call screening',
    HideInPhonebook: 'Hidden in the phonebook', AllowLanOnly: 'Only on the local network', PinProtected: 'Phone locked with PIN',
    PinProtectTimeout: 'Lock after (min)', MyPhoneShowRecordings: 'App shows recordings', MyPhoneAllowDeleteRecordings: 'App may delete recordings',
    MyPhoneHideForwardings: 'App hides forwarding', MyPhonePush: 'Push notifications', Language: 'Language', PromptSet: 'Prompt set',
    RecordCalls: 'Record calls', RecordExternalCallsOnly: 'External calls only', RecordEmailNotify: 'Email about recordings',
    AllowOwnRecordings: 'May access own recordings', ForbidRecording: 'Recording not allowed',
  };

  // The template's forwarding profiles for one user: matched by name, with the template's own number made the user's
  function profilesFor(tplProfiles, tpl, user, userProfiles) {
    return userProfiles.map((own) => {
      const src = tplProfiles.find((p) => p.Name === own.Name);
      if (!src) return own;
      const p = clone(src);
      p.Id = own.Id;
      eachDest(p, (d) => {
        if ((d.To === 'Extension' || d.To === 'VoiceMail') && String(d.Number) === String(tpl.Number)) { d.Number = user.Number; d.Name = user.name; }
      });
      return p;
    });
  }

  function templateValue(f, v, peers) {
    if (v === undefined) return '–';
    if (typeof v === 'boolean') return v ? 'yes' : 'no';
    if (f === 'Hours' || f === 'BreakTime') {
      const by = dayRanges(v);
      const days = WEEK.filter((d) => by[d].length).map((d) => `${d.slice(0, 3)} ${rangesText(by[d])}`).join('; ');
      return `${v?.Type || ''}${days ? ': ' + days : ''}` || 'none';
    }
    if (Array.isArray(v)) return v.join(', ') || 'none';
    return v === null || v === '' ? 'none' : String(v);
  }
  function profileSummary(p, peers) {
    const parts = [];
    eachDest(p, (d, path) => { if (d.To) parts.push(`${FWD_LABEL[path.split('.').pop()] || path} → ${destText(d, peers)}`); });
    return parts.join('; ') || 'no forwarding set';
  }

  function mountTemplate(root) {
    root.innerHTML = `
      <div class="tx-top">
        <label>Template user<select data-r="tpl" class="tx-wide"><option value="">Loading...</option></select></label>
        <label>Search<input data-r="search" placeholder="number, name, 1xx" style="width:200px"></label>
        <label>Department<select data-r="dept"><option value="">All departments</option></select></label>
        <label>Show
          <select data-r="filter"><option value="all">All users</option><option value="sel">Selected only</option></select>
        </label>
      </div>
      <div class="tx-panel" style="display:block">
        <div class="tx-panel-h">Copy</div>
        <div class="tx-chips" data-r="sections">${TEMPLATE_SECTIONS.map((s) =>
          `<label title="${esc(s.about || '')}"><input type="checkbox" data-sec="${s.id}" ${s.on ? 'checked' : ''}> ${esc(s.label)}</label>`).join('')}</div>
        <pre class="tx-report" data-r="preview"></pre>
      </div>
      <div class="tx-tools">
        <button data-r="selall">Check visible</button>
        <button data-r="selnone">Uncheck all</button>
        <span class="tx-muted" style="margin-left:6px">Tip: shift-click selects a range</span>
        <span class="sp"></span><span data-r="counts" class="tx-muted"></span>
      </div>
      <div class="tx-scroll tx-list" data-r="list"></div>
      <div class="tx-foot">
        <span data-r="status" class="tx-status"></span><span class="sp"></span>
        <button data-r="reload">Reload</button>
        <button data-r="apply" class="tx-primary" disabled>Copy</button>
      </div>`;
    const $ = refs(root);
    const status = (m) => { $('status').textContent = m; };
    let data = { users: [], depts: [] };
    let peers = new Map();
    let tpl = null;           // { user, values } of the template user, as 3CX returns it now
    let selected = new Set(); // user ids
    let results = new Map();  // user id -> '' when copied, else the error
    let shown = [], lastIdx = null, busy = false, closed = false;
    const lines = linesOf;

    const sections = () => TEMPLATE_SECTIONS.filter((s) => root.querySelector(`[data-sec="${s.id}"]`).checked);
    const allFields = (secs) => secs.flatMap((s) => s.fields);
    // Read one user's fields (only those this 3CX has), with the forwarding profiles if they are asked for
    async function readUser(id, fields) {
      const plain = fields.filter((f) => f !== 'ForwardingProfiles');
      const fwd = fields.includes('ForwardingProfiles');
      const { data: u } = await getFields((sel) => `/Users(${id})?$select=Id,Number${sel ? ',' + sel : ''}${fwd ? '&$expand=ForwardingProfiles' : ''}`, plain, true, 'user:' + plain.join(','));
      return u;
    }

    async function load() {
      status('Loading users...');
      try {
        [data, peers] = await Promise.all([loadUserList(userQueries('Id')), loadPeers().catch(() => new Map())]);
        if (closed) return;
        const keep = $('tpl').value;
        $('tpl').innerHTML = '<option value="">Choose a user</option>' + data.users.map((u) => `<option value="${u.id}">${esc(u.Number)} ${esc(u.name)}</option>`).join('');
        $('tpl').value = keep;
        if ($('tpl').selectedIndex < 0) $('tpl').value = '';
        const keepD = $('dept').value;
        $('dept').innerHTML = '<option value="">All departments</option>' + data.depts.map((d) => `<option value="${esc(d.id)}">${esc(d.name)}</option>`).join('');
        $('dept').value = keepD;
        if ($('dept').selectedIndex < 0) $('dept').selectedIndex = 0;
        selected = new Set([...selected].filter((id) => data.users.some((u) => String(u.id) === id)));
        status(`${plural(data.users.length, 'user')}. Choose the template user, what to copy, and tick the users to copy it to.`);
        await loadTemplate();
      } catch (e) { status('Error: ' + e.message); }
    }

    async function loadTemplate() {
      const id = $('tpl').value;
      tpl = null;
      if (!id) { $('preview').textContent = 'Choose the template user to see what is copied.'; return render(); }
      const user = data.users.find((u) => String(u.id) === id);
      $('preview').textContent = `Reading ${user.Number} ${user.name}...`;
      render();
      try {
        const values = await readUser(id, allFields(TEMPLATE_SECTIONS));
        if (closed || $('tpl').value !== id) return;
        tpl = { user, values };
        selected.delete(id);
      } catch (e) { $('preview').textContent = 'Could not read the template user: ' + e.message; }
      preview();
      render();
    }

    function preview() {
      if (!tpl) return;
      const v = tpl.values, out = [];
      for (const s of sections()) {
        const have = s.fields.filter((f) => f in v);
        if (!have.length) { out.push(`${s.label}: not available on this 3CX version`); continue; }
        if (s.id === 'fwd') {
          out.push(`${s.label}:`);
          for (const p of v.ForwardingProfiles || []) out.push(`  ${profileName(p)}: ${profileSummary(p, peers)}`);
          continue;
        }
        out.push(`${s.label}: ` + have.map((f) => `${TEMPLATE_LABEL[f] || f} ${templateValue(f, v[f], peers)}`).join(' · '));
        if (s.about) out.push('  ' + s.about);
      }
      $('preview').textContent = out.join('\n') || 'Tick what to copy.';
    }

    function visible() {
      const q = $('search').value.trim().toLowerCase();
      const prefix = /^\d+x+$/i.test(q) ? q.replace(/x/gi, '') : null;
      const dept = $('dept').value, f = $('filter').value;
      return data.users.filter((u) => {
        if (String(u.id) === $('tpl').value) return false;
        if (q) {
          if (prefix !== null) { if (!u.Number.startsWith(prefix)) return false; }
          else if (!q.split(/\s+/).every((w) => `${u.Number} ${u.name} ${u.email}`.toLowerCase().includes(w))) return false;
        }
        if (dept && !u.depts.some((d) => d.id === dept)) return false;
        return f !== 'sel' || selected.has(String(u.id));
      });
    }

    function render() {
      shown = visible();
      const rows = shown.map((u) => {
        const s = selected.has(String(u.id)), res = results.get(String(u.id));
        const badge = res === undefined ? '' : res === '' ? '<span class="tx-badge new">copied</span>' : `<span class="tx-badge rem" title="${esc(res)}">failed</span>`;
        return `<div class="tx-r tx-row ${s ? 'sel' : ''}" data-k="${u.id}"><div><input type="checkbox" tabindex="-1" ${s ? 'checked' : ''}></div>
          <div><b>${esc(u.Number)}</b></div><div title="${esc(u.name)}">${esc(u.name)}</div>
          <div>${esc(u.depts.map((d) => d.name).join(', '))}</div><div title="${esc(res || '')}">${badge}</div></div>`;
      }).join('');
      const el = $('list');
      el.style.setProperty('--cols', '38px 80px minmax(180px,1.4fr) minmax(140px,1fr) 90px');
      el.innerHTML = '<div class="tx-r tx-h"><div></div><div>Number</div><div>Name</div><div>Department</div><div>Result</div></div>' +
        (rows || `<div class="tx-empty">${data.users.length ? 'No users match the filters.' : ''}</div>`);
      const n = selected.size;
      $('counts').textContent = `${shown.length} visible · ${n} selected`;
      $('apply').textContent = n ? `Copy to ${plural(n, 'user')}` : 'Copy';
      $('apply').disabled = !n || !tpl || !sections().length || busy;
      for (const r of ['reload', 'selall', 'selnone', 'tpl']) $(r).disabled = busy;
    }

    async function apply() {
      const secs = sections();
      const fields = allFields(secs).filter((f) => f in tpl.values);
      const users = data.users.filter((u) => selected.has(String(u.id)));
      if (!fields.length || !users.length || busy) return;
      if (!confirm(`Copy from ${tpl.user.Number} ${tpl.user.name} to ${plural(users.length, 'user')}?\n\n${secs.map((s) => '• ' + s.label).join('\n')}\n\n` +
        'This replaces these settings of each user.' + (secs.some((s) => s.id === 'rec') ? '\n\nCall recording is included: check the legal requirements first.' : '') +
        `\n\n${lines(users, (u) => `${u.Number} ${u.name}`)}`)) return;
      busy = true;
      results = new Map();
      render();
      const t = tpl.values;
      for (let i = 0; i < users.length && !closed; i++) {
        const u = users[i];
        status(`Copying ${i + 1}/${users.length}: ${u.Number} ${u.name}`);
        try {
          const cur = await readUser(u.id, fields);
          const patch = { Id: u.id };
          for (const f of fields) {
            if (f === 'ForwardingProfiles') {
              if (!Array.isArray(cur.ForwardingProfiles)) throw new Error('3CX did not return the forwarding profiles of this user');
              patch.ForwardingProfiles = profilesFor(t.ForwardingProfiles || [], tpl.user, u, cur.ForwardingProfiles);
            } else patch[f] = clone(t[f]);
          }
          await api(`/Users(${u.id})`, { method: 'PATCH', body: JSON.stringify(patch) });
          // Check what 3CX has now
          const after = await readUser(u.id, fields);
          const lost = fields.filter((f) => !covers(patch[f], after[f]));
          results.set(String(u.id), lost.length ? `3CX did not keep: ${lost.map((f) => TEMPLATE_LABEL[f] || (f === 'ForwardingProfiles' ? 'forwarding rules' : f)).join(', ')}` : '');
        } catch (e) { results.set(String(u.id), e.message); }
        render();
      }
      busy = false;
      if (closed) return;
      const ok = users.filter((u) => results.get(String(u.id)) === '');
      const bad = users.filter((u) => results.get(String(u.id)));
      selected = new Set([...selected].filter((id) => results.get(id) !== ''));
      render();
      status(`Copied to ${ok.length} of ${plural(users.length, 'user')}.` +
        (bad.length ? `\n${bad.length} not (fully): ${bad.length === 1 ? 'it stays' : 'they stay'} selected.\n` + lines(bad, (u) => `${u.Number} ${u.name}: ${results.get(String(u.id))}`) : ''));
    }

    $('list').addEventListener('click', (e) => {
      const row = e.target.closest('.tx-row');
      if (!row || busy) return;
      const idx = shown.findIndex((u) => String(u.id) === row.dataset.k);
      const on = !selected.has(row.dataset.k);
      const [a, b] = e.shiftKey && lastIdx !== null && lastIdx < shown.length ? [Math.min(lastIdx, idx), Math.max(lastIdx, idx)] : [idx, idx];
      for (let i = a; i <= b; i++) on ? selected.add(String(shown[i].id)) : selected.delete(String(shown[i].id));
      lastIdx = idx;
      render();
    });
    $('sections').addEventListener('change', () => { preview(); render(); });
    $('tpl').onchange = () => { results = new Map(); loadTemplate(); };
    $('search').oninput = () => { lastIdx = null; render(); };
    for (const r of ['dept', 'filter']) $(r).onchange = () => { lastIdx = null; render(); };
    $('selall').onclick = () => { shown.forEach((u) => selected.add(String(u.id))); render(); };
    $('selnone').onclick = () => { selected.clear(); render(); };
    $('reload').onclick = () => { results = new Map(); load(); };
    $('apply').onclick = apply;

    load();
    return { isDirty: () => busy, destroy: () => { closed = true; } };
  }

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

  function mountFirmware(root) {
    root.innerHTML = `
      <div class="tx-top">
        <label>Search<input data-r="search" placeholder="number, name, model, MAC, version" style="width:240px"></label>
        <label>Department<select data-r="dept"><option value="">All departments</option></select></label>
        <label>Model<select data-r="model" style="max-width:220px"><option value="">All models</option></select></label>
        <label>Online
          <select data-r="online"><option value="">Any</option><option value="on">Online</option><option value="off">Offline</option></select>
        </label>
        <label>Firmware
          <select data-r="fw"><option value="update" selected>Update available</option><option value="current">Up to date</option><option value="">All phones</option></select>
        </label>
        <label>Show
          <select data-r="filter"><option value="all">All</option><option value="sel">Selected only</option></select>
        </label>
      </div>
      <div class="tx-tools">
        <button data-r="selall">Check visible</button>
        <button data-r="selnone">Uncheck all</button>
        <span class="tx-muted" style="margin-left:6px">Tip: shift-click selects a range</span>
        <span class="sp"></span><span data-r="counts" class="tx-muted"></span>
      </div>
      <div class="tx-note" data-r="note" style="display:none"></div>
      <div class="tx-scroll tx-list" data-r="list"></div>
      <div class="tx-foot">
        <span data-r="status" class="tx-status"></span><span class="sp"></span>
        <label class="tx-wait" title="Each phone downloads the firmware from the PBX and restarts. You can change this while the upgrade runs.">Wait between phones
          <select data-r="wait">${RPS_WAITS.map(([s, t]) => `<option value="${s}">${t}</option>`).join('')}</select>
        </label>
        <button data-r="reload">Reload</button>
        <button data-r="stop" style="display:none">Stop</button>
        <button data-r="send" class="tx-primary" disabled>Upgrade firmware</button>
      </div>`;
    const $ = refs(root);
    const status = (m) => { $('status').textContent = m; };
    let devices = [];
    let firmwares = new Map(); // Firmwares Id -> { Version, ... }
    let selected = new Set();  // device keys
    let results = new Map();   // MAC -> '' when 3CX accepted the upgrade, else the error
    let shown = [], lastIdx = null, sortKey = 'Number', busy = false, stopping = false, closed = false;
    const lines = linesOf;

    $('wait').value = lsGet(FW_WAIT_KEY, FW_WAIT_DEFAULT);
    if ($('wait').selectedIndex < 0) $('wait').value = FW_WAIT_DEFAULT;
    $('wait').onchange = () => lsSet(FW_WAIT_KEY, $('wait').value);
    async function pause(label) {
      for (let left = Number($('wait').value) || 0; left > 0 && !stopping; left--) {
        status(label(left));
        await new Promise((r) => setTimeout(r, 1000));
      }
    }
    const deptName = (d) => d.depts.map((g) => g.name).join(', ');
    const latest = (d) => firmwares.get(d.fwLatest)?.Version || '';
    // One entry per phone (MAC): a phone with lines for several extensions has a row for each
    const selPhones = () => [...new Map(devices.filter((d) => selected.has(d.key) && fwSendable(d)).map((d) => [d.mac || d.key, d])).values()];

    async function refresh() {
      const [data, fws] = await Promise.all([firstWorking(FW_DEVICES), getAll('/Firmwares?$select=Id,Vendor,Model,Version,Default').catch(() => [])]);
      devices = data.map(sipDevice);
      firmwares = new Map(fws.map((f) => [String(f.Id), f]));
      selected = new Set([...selected].filter((k) => devices.some((d) => d.key === k && fwSendable(d))));
      lastIdx = null;
      const fill = (el, opts, all) => {
        const v = $(el).value;
        $(el).innerHTML = `<option value="">${all}</option>` + opts.map(([id, name]) => `<option value="${esc(id)}">${esc(name)}</option>`).join('');
        $(el).value = v;
        if ($(el).selectedIndex < 0) $(el).selectedIndex = 0;
      };
      fill('dept', [...new Map(devices.flatMap((d) => d.depts).map((g) => [g.id, g.name]))].sort((a, b) => cmp(a[1], b[1])), 'All departments');
      fill('model', [...new Set(devices.map((d) => d.model))].sort(cmp).map((m) => [m, m]), 'All models');
      const noFw = data.length && !data.some((x) => x.Registrar && 'FirmwareOutdated' in x.Registrar);
      $('note').textContent = noFw ? 'This 3CX version did not return the firmware of the phones.' : '';
      $('note').style.display = noFw ? 'block' : 'none';
      render();
    }

    async function load() {
      status('Loading phones...');
      try {
        await refresh();
        const n = new Set(devices.filter(fwSendable).map((d) => d.mac || d.key)).size;
        status(`${plural(new Set(devices.map((d) => d.mac || d.key)).size, 'phone')}, ${n} with a firmware update. Tick phones and click Upgrade firmware.`);
      } catch (e) { status('Error: ' + e.message); }
    }

    function visible() {
      const q = $('search').value.trim().toLowerCase();
      const prefix = /^\d+x+$/i.test(q) ? q.replace(/x/gi, '') : null;
      const dept = $('dept').value, model = $('model').value, online = $('online').value, fw = $('fw').value, f = $('filter').value;
      const val = (d) => (sortKey === 'Name' ? d.name : sortKey === 'Dept' ? deptName(d) : sortKey === 'Model' ? d.model
        : sortKey === 'MAC' ? d.mac : sortKey === 'Version' ? d.fwVersion : d.number);
      return devices.filter((d) => {
        if (q) {
          if (prefix !== null) { if (!d.number.startsWith(prefix)) return false; }
          else if (!q.split(/\s+/).every((w) => [d.number, d.name, deptName(d), d.model, d.agent, d.mac, d.fwVersion, latest(d)].join(' ').toLowerCase().includes(w))) return false;
        }
        if (dept && !d.depts.some((g) => g.id === dept)) return false;
        if (model && d.model !== model) return false;
        if (online && d.online !== (online === 'on')) return false;
        if (fw === 'update' && !d.fwOutdated) return false;
        if (fw === 'current' && (d.fwOutdated || !d.fwVersion)) return false;
        return f !== 'sel' || selected.has(d.key);
      }).sort((a, b) => { const x = val(a), y = val(b); return (!x - !y) || cmp(x, y) || cmp(a.number, b.number); });
    }

    function render() {
      shown = visible();
      const head = (k, label) => `<div data-sort="${k}">${label}${sortKey === k ? ' ▲' : ''}</div>`;
      const rows = shown.map((d) => {
        const ok = fwSendable(d), s = selected.has(d.key), res = results.get(d.mac);
        const why = ok ? '' : ` title="${d.dect ? '3CX does not upgrade DECT devices' : d.fwOutdated ? 'No SIP device id' : 'No firmware update for this phone'}"`;
        const dot = typeof d.online === 'boolean' ? `<span class="tx-dot ${d.online ? 'on' : ''}" title="${d.online ? 'Online' : 'Offline'}"></span>` : '';
        const upd = d.fwOutdated ? `<span class="tx-warn">${esc(latest(d) || 'Newer available')}</span>` : d.fwVersion ? '<span class="tx-ok">Up to date</span>' : '';
        const badge = res === undefined ? '' : res === '' ? '<span class="tx-badge new" title="3CX accepted the upgrade">sent</span>' : `<span class="tx-badge rem" title="${esc(res)}">failed</span>`;
        return `<div class="tx-r ${ok ? 'tx-row' : 'tx-off'} ${s ? 'sel' : ''}" data-k="${esc(d.key)}"${why}>
          <div>${ok ? `<input type="checkbox" tabindex="-1" ${s ? 'checked' : ''}>` : ''}</div><div>${dot}<b>${esc(d.number)}</b></div>
          <div title="${esc(d.name)}">${esc(d.name)}</div><div title="${esc(deptName(d))}">${esc(deptName(d))}</div>
          <div title="${esc(d.agent || d.model)}">${esc(d.model)}</div><div>${esc(d.mac)}</div>
          <div title="${esc(d.fwVersion)}">${esc(d.fwVersion)}</div><div>${upd}</div><div>${badge}</div></div>`;
      }).join('');
      const el = $('list');
      el.style.setProperty('--cols', '38px 80px minmax(130px,1fr) minmax(110px,.8fr) minmax(120px,.8fr) 125px minmax(110px,.8fr) minmax(120px,.8fr) 76px');
      el.innerHTML = `<div class="tx-r tx-h"><div></div>${head('Number', 'Number')}${head('Name', 'Name')}${head('Dept', 'Department')}${head('Model', 'Phone')}` +
        `${head('MAC', 'MAC address')}${head('Version', 'Firmware')}<div>Update</div><div>Result</div></div>` +
        (rows || `<div class="tx-empty">${devices.length ? 'No phones match the filters.' : 'No phones found.'}</div>`);
      const n = selPhones().length;
      $('counts').textContent = `${shown.length} visible · ${selected.size} selected`;
      $('send').textContent = n ? `Upgrade firmware of ${plural(n, 'phone')}` : 'Upgrade firmware';
      $('send').disabled = !n || busy;
      $('stop').style.display = busy ? '' : 'none';
      $('stop').disabled = stopping;
      for (const r of ['reload', 'selall', 'selnone']) $(r).disabled = busy;
    }

    $('send').onclick = async () => {
      const todo = selPhones();
      if (!todo.length || busy) return;
      const wait = Number($('wait').value) || 0;
      if (!confirm(`Upgrade the firmware of ${plural(todo.length, 'phone')}?\n\nEach phone downloads the firmware from the PBX and restarts to install it, ` +
        'which ends calls in progress and takes a few minutes. Best done outside office hours.' +
        (wait && todo.length > 1 ? `\n\nWith ${wait} s between phones this takes at least ${Math.ceil(((todo.length - 1) * wait) / 60)} minutes. You can stop it at any time.` : '') +
        `\n\n${lines(todo, (d) => `${d.number} ${d.name}, ${d.model}, ${d.fwVersion || '?'} → ${latest(d) || 'newer'}`)}`)) return;
      const before = new Map(todo.map((d) => [d.mac, d.fwVersion]));
      busy = true;
      stopping = false;
      results = new Map();
      render();
      let failed = 0;
      for (let i = 0; i < todo.length && !stopping; i++) {
        const d = todo[i], what = `phone ${i + 1}/${todo.length}: ${d.number} ${d.model} (${d.mac})`;
        if (i) await pause((s) => `Waiting ${s} s before ${what}${failed ? ` · ${failed} failed` : ''}`);
        if (stopping) break;
        status(`Upgrading ${what}`);
        try { await api('/SipDevices/Pbx.BulkUpdateFirmware', { method: 'POST', body: JSON.stringify({ ids: [d.sipId] }) }); results.set(d.mac, ''); }
        catch (e) { results.set(d.mac, e.message); failed++; }
        render();
      }
      const stopped = stopping;
      busy = false;
      stopping = false;
      if (closed) return;
      selected = new Set([...selected].filter((k) => results.get(devices.find((d) => d.key === k)?.mac) !== ''));
      status('Checking...');
      let readError = '';
      try { await refresh(); } catch (e) { readError = e.message; render(); }
      const ok = todo.filter((d) => results.get(d.mac) === '');
      const bad = todo.filter((d) => results.get(d.mac));
      const notSent = todo.length - ok.length - bad.length;
      const newer = ok.filter((d) => { const x = devices.find((y) => y.mac === d.mac); return x && x.fwVersion && x.fwVersion !== before.get(d.mac); }).length;
      status((stopped ? 'Stopped. ' : '') + `3CX accepted the firmware upgrade for ${ok.length} of ${plural(todo.length, 'phone')}.` +
        (ok.length ? ` The phones download it and restart, which takes a few minutes${readError ? '' : `: ${newer} already ${newer === 1 ? 'shows' : 'show'} a new version`}. Reload later to see the rest.` : '') +
        (readError ? `\nThe list could not be read again (${readError}).` : '') +
        (bad.length || notSent ? `\n${[bad.length && `${bad.length} failed`, notSent && `${notSent} not sent`].filter(Boolean).join(' and ')}: ${bad.length + notSent === 1 ? 'it stays' : 'they stay'} selected.` : '') +
        (bad.length ? '\n' + lines(bad, (d) => `${d.number} ${d.model} (${d.mac}): ${results.get(d.mac)}`) : ''));
    };
    $('stop').onclick = () => { stopping = true; render(); status('Stopping...'); };

    $('list').addEventListener('click', (e) => {
      const th = e.target.closest('[data-sort]');
      if (th) { sortKey = th.dataset.sort; lastIdx = null; return render(); }
      const row = e.target.closest('.tx-row');
      if (!row || busy) return;
      const idx = shown.findIndex((d) => d.key === row.dataset.k);
      const on = !selected.has(row.dataset.k);
      const [a, b] = e.shiftKey && lastIdx !== null && lastIdx < shown.length ? [Math.min(lastIdx, idx), Math.max(lastIdx, idx)] : [idx, idx];
      for (let i = a; i <= b; i++) if (fwSendable(shown[i])) on ? selected.add(shown[i].key) : selected.delete(shown[i].key);
      lastIdx = idx;
      render();
    });
    $('search').oninput = () => { lastIdx = null; render(); };
    for (const r of ['dept', 'model', 'online', 'fw', 'filter']) $(r).onchange = () => { lastIdx = null; render(); };
    $('selall').onclick = () => { shown.filter(fwSendable).forEach((d) => selected.add(d.key)); render(); };
    $('selnone').onclick = () => { selected.clear(); render(); };
    $('reload').onclick = () => { results = new Map(); load(); };

    load();
    return { isDirty: () => busy, destroy: () => { closed = true; stopping = true; } };
  }

  // =====================================================================
  // Tool: DID numbers (add many numbers to a trunk, route many numbers at once)
  // =====================================================================
  // A trunk lists its numbers in Trunks.DidNumbers; adding numbers sends the trunk's whole list back with the new ones
  // (PATCH Trunks). Each number is routed by an inbound rule (InboundRules: Data = the number, a destination for
  // office hours, out of office hours and holidays); DidNumbers lists every number with its rule (RoutingRule).
  // The web meeting bridge trunk is left out (see isWebMeetingTrunk).
  // Routing a number changes its rule (PATCH) or creates one (POST), shaped like the PBX's other DID rules.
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

  function mountDids(root) {
    root.innerHTML = `
      <div class="tx-top">
        <label>Search<input data-r="search" placeholder="number, destination" style="width:220px"></label>
        <label>Trunk<select data-r="trunk"><option value="">All trunks</option></select></label>
        <label>Show
          <select data-r="filter"><option value="">All numbers</option><option value="free">Without a route</option><option value="routed">With a route</option><option value="sel">Selected only</option></select>
        </label>
      </div>
      <div class="tx-tools">
        <button data-r="add">Add numbers</button>
        <span class="tx-sep"></span>
        <button data-r="assign" disabled>Route</button>
        <button data-r="unroute" disabled>Remove route</button>
        <span class="tx-sep"></span>
        <button data-r="selall">Check visible</button>
        <button data-r="selnone">Uncheck all</button>
        <span class="sp"></span><span data-r="counts" class="tx-muted"></span>
      </div>
      <div class="tx-note" data-r="note" style="display:none"></div>
      <div class="tx-panel" data-r="panel" style="display:none"></div>
      <div class="tx-scroll tx-list" data-r="list"></div>
      <div class="tx-foot">
        <span data-r="status" class="tx-status"></span><span class="sp"></span>
        <button data-r="csv">Export CSV</button>
        <button data-r="reload">Reload</button>
      </div>`;
    const $ = refs(root);
    const status = (m) => { $('status').textContent = m; };
    let trunks = [];   // { id, number, name, dids: [] }
    let rows = [];     // { key, number, trunk, rule }
    let rules = [];
    let peers = new Map();
    let selected = new Set(); // row keys
    let shown = [], lastIdx = null, busy = false, closed = false;
    const lines = linesOf;

    async function refresh() {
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
      const note = bridgeNumbers.size ? `${plural(bridgeNumbers.size, 'number')} of the web meeting bridge (${bridges.map((x) => x.Gateway?.Name || x.Number).join(', ')}) ` +
        `${bridgeNumbers.size === 1 ? 'is' : 'are'} not shown: those are dial-in numbers for web meetings.` : '';
      $('note').textContent = note;
      $('note').style.display = note ? 'block' : 'none';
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
      rows = [...byKey.values()].sort((a, b) => cmp(a.number, b.number));
      selected = new Set([...selected].filter((k) => byKey.has(k)));
      lastIdx = null;
      const keep = $('trunk').value;
      $('trunk').innerHTML = '<option value="">All trunks</option>' + trunks.map((x) => `<option value="${x.id}">${esc(x.name)} (${x.dids.length})</option>`).join('');
      $('trunk').value = keep;
      if ($('trunk').selectedIndex < 0) $('trunk').selectedIndex = 0;
      render();
    }

    async function load() {
      status('Loading numbers...');
      try {
        await refresh();
        status(`${plural(rows.length, 'number')} on ${plural(trunks.length, 'trunk')}, ${rows.filter((x) => !x.rule).length} without a route.`);
      } catch (e) { status('Error: ' + e.message); }
    }

    const dest = (row) => destText(row.rule?.OfficeHoursDestination, peers);
    const ooo = (row) => {
      const r = row.rule;
      if (!r || !r.OutOfOfficeHoursDestination || destKey(r.OutOfOfficeHoursDestination) === destKey(r.OfficeHoursDestination)) return '';
      return destText(r.OutOfOfficeHoursDestination, peers);
    };
    function visible() {
      const q = $('search').value.trim().toLowerCase(), tr = $('trunk').value, f = $('filter').value;
      return rows.filter((x) => {
        if (tr && String(x.trunk?.id) !== tr) return false;
        if (f === 'free' && x.rule) return false;
        if (f === 'routed' && !x.rule) return false;
        if (f === 'sel' && !selected.has(x.key)) return false;
        return !q || q.split(/\s+/).every((w) => `${x.number} ${dest(x)} ${ooo(x)} ${x.rule?.RuleName || ''}`.toLowerCase().includes(w));
      });
    }

    function render() {
      shown = visible();
      const html = shown.map((x) => {
        const s = selected.has(x.key);
        return `<div class="tx-r tx-row ${s ? 'sel' : ''}" data-k="${esc(x.key)}"><div><input type="checkbox" tabindex="-1" ${s ? 'checked' : ''}></div>
          <div><b>${esc(x.number)}</b></div><div>${esc(x.trunk?.name || '')}</div>
          <div title="${esc(dest(x))}">${x.rule ? esc(dest(x)) : '<span class="tx-faint">No route</span>'}</div>
          <div title="${esc(ooo(x))}">${esc(ooo(x))}</div><div title="${esc(x.rule?.RuleName || '')}">${esc(x.rule?.RuleName || '')}</div></div>`;
      }).join('');
      const el = $('list');
      el.style.setProperty('--cols', '38px minmax(130px,.8fr) minmax(120px,.8fr) minmax(180px,1.3fr) minmax(150px,1fr) minmax(120px,.8fr)');
      el.innerHTML = '<div class="tx-r tx-h"><div></div><div>Number</div><div>Trunk</div><div>Goes to</div><div>Out of office hours</div><div>Rule</div></div>' +
        (html || `<div class="tx-empty">${rows.length ? 'No numbers match the filters.' : 'No DID numbers. Use Add numbers to add them to a trunk.'}</div>`);
      const n = selected.size, routed = rows.filter((x) => selected.has(x.key) && x.rule?.Id != null).length;
      $('counts').textContent = `${shown.length} visible · ${n} selected`;
      $('assign').textContent = n ? `Route ${plural(n, 'number')}` : 'Route';
      $('assign').disabled = !n || busy;
      $('unroute').disabled = !routed || busy;
      for (const r of ['add', 'reload', 'selall', 'selnone']) $(r).disabled = busy;
    }

    function showPanel(html) {
      const p = $('panel');
      p.innerHTML = html;
      p.style.display = 'block';
      return (name) => p.querySelector(`[data-p="${name}"]`);
    }
    const hidePanel = () => { $('panel').style.display = 'none'; $('panel').innerHTML = ''; };

    // --- Add numbers to a trunk ---
    function openAdd() {
      if (!trunks.length) return status('No trunk that can have DID numbers.');
      const P = showPanel(`
        <div class="tx-panel-h">Add numbers to a trunk</div>
        <div class="tx-prow"><label>Trunk<select data-p="trunk" class="tx-wide">${trunks.map((x) => `<option value="${x.id}">${esc(x.name)} (${x.dids.length} numbers)</option>`).join('')}</select></label></div>
        <label>Numbers: one per line, or separated by commas. A range: <code>3100001000-999</code> or <code>3100001000-3100001999</code>
          <textarea data-p="text" rows="4" placeholder="3100001000-999"></textarea></label>
        <div class="tx-muted" data-p="info" style="margin:6px 0 10px"></div>
        <div class="tx-prow" style="margin:0"><button data-p="go" class="tx-primary" disabled>Add</button><button data-p="cancel">Cancel</button></div>`);
      if ($('trunk').value) P('trunk').value = $('trunk').value;
      const parsed = () => {
        const { numbers, errors } = parseDids(P('text').value);
        const tr = trunks.find((x) => String(x.id) === P('trunk').value);
        const have = new Set(tr?.dids.map(String));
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
      P('cancel').onclick = hidePanel;
      P('go').onclick = async () => {
        const { tr, add, errors } = parsed();
        if (errors.length || !add.length || busy) return;
        if (!confirm(`Add ${plural(add.length, 'number')} to trunk ${tr.name}?\n\n${lines(add, (n) => n, 10)}`)) return;
        busy = true;
        hidePanel();
        render();
        try {
          status(`Adding ${plural(add.length, 'number')} to ${tr.name}...`);
          // The trunk's list as 3CX has it now, so numbers added elsewhere in the meantime are kept
          const cur = stripOdata(await api(`/Trunks(${tr.id})?$select=Id,DidNumbers`));
          const list = [...new Set([...(cur.DidNumbers || []).map(String), ...add])];
          await api(`/Trunks(${tr.id})`, { method: 'PATCH', body: JSON.stringify({ Id: tr.id, DidNumbers: list }) });
          const after = new Set((stripOdata(await api(`/Trunks(${tr.id})?$select=Id,DidNumbers`)).DidNumbers || []).map(String));
          const kept = add.filter((n) => after.has(n));
          busy = false;
          await refresh();
          status(`${tr.name} now has ${kept.length} of the ${plural(add.length, 'new number')}.` +
            (kept.length < add.length ? `\n3CX did not keep ${add.length - kept.length}: ${add.filter((n) => !after.has(n)).slice(0, 10).join(', ')}` : '') +
            (kept.length ? '\nTick them and use Route to send them to a user, queue or other destination.' : ''));
          $('filter').value = 'free';
          render();
        } catch (e) { busy = false; status('Error: ' + e.message); render(); }
      };
      info();
    }

    // --- Route numbers ---
    function openAssign() {
      const sel = rows.filter((x) => selected.has(x.key));
      if (!sel.length || busy) return;
      // Default: the most common length of user extension numbers
      const lens = new Map();
      for (const p of peers.values()) if (p.type === 'Extension') lens.set(p.number.length, (lens.get(p.number.length) || 0) + 1);
      const common = [...lens].sort((a, b) => b[1] - a[1])[0]?.[0] || 3;
      const P = showPanel(`
        <div class="tx-panel-h">Route ${plural(sel.length, 'number')}</div>
        <div class="tx-prow">
          <label>How<select data-p="mode"><option value="one">All to one destination</option><option value="tail">Each to the extension in its last digits</option></select></label>
          <label data-p="one-w">Destination${destField('dest', peers, { none: false })}</label>
          <label data-p="tail-w" style="display:none">Last digits<input data-p="digits" type="number" min="1" max="8" value="${common}" style="width:80px"></label>
        </div>
        <label class="tx-inline"><input type="checkbox" data-p="all" checked> Also out of office hours and on holidays (the destination's own office hours then apply)</label>
        <label class="tx-inline"><input type="checkbox" data-p="cid"> Make the number the outbound caller ID of the user it goes to</label>
        <pre class="tx-report" data-p="prev" style="margin-top:10px;max-height:160px;overflow:auto"></pre>
        <div class="tx-prow" style="margin:10px 0 0"><button data-p="go" class="tx-primary">Route</button><button data-p="cancel">Cancel</button></div>`);
      const D = wireDest(P, 'dest');
      // The destination for each number, or why it has none
      const plan = () => sel.map((x) => {
        if (P('mode').value === 'one') return { x, d: D.valid() ? D.get(peers) : null, why: 'enter the external number' };
        const n = Number(P('digits').value) || 0, tail = x.number.slice(-n), p = peers.get(tail);
        if (!n || !p || !DID_TARGET[p.type]) return { x, d: null, why: `no extension ${tail}` };
        return { x, d: { To: DID_TARGET[p.type], Number: p.number, Name: p.name, Type: p.type } };
      });
      const prev = () => {
        P('one-w').style.display = P('mode').value === 'one' ? '' : 'none';
        P('tail-w').style.display = P('mode').value === 'tail' ? '' : 'none';
        const pl = plan(), ok = pl.filter((p) => p.d);
        P('prev').textContent = lines(pl, (p) => `${p.x.number} → ${p.d ? destText(p.d, peers) : 'skipped: ' + p.why}${p.x.rule ? `   (now: ${dest(p.x)})` : ''}`, 200);
        P('go').disabled = !ok.length;
        P('go').textContent = ok.length ? `Route ${plural(ok.length, 'number')}` : 'Route';
      };
      for (const n of ['mode', 'dest', 'dest-ext', 'digits']) { P(n).addEventListener('input', prev); P(n).addEventListener('change', prev); }
      P('cancel').onclick = hidePanel;
      P('go').onclick = () => route(plan().filter((p) => p.d), P('all').checked, P('cid').checked);
      prev();
    }

    async function route(todo, all, cid) {
      if (!todo.length || busy) return;
      const moving = todo.filter((p) => p.x.rule);
      if (!confirm(`Route ${plural(todo.length, 'number')}?\n\n` + lines(todo, (p) => `${p.x.number} → ${destText(p.d, peers)}`) +
        (moving.length ? `\n\n${plural(moving.length, 'number')} ${moving.length === 1 ? 'has' : 'have'} a route now, which changes.` : '') +
        (cid ? '\n\nThe number becomes the outbound caller ID of the user it goes to.' : ''))) return;
      busy = true;
      hidePanel();
      render();
      // A new rule looks like the PBX's other DID rules; without one, like the console's defaults
      const like = rules.find((r) => r.Condition === 'BasedOnDID') || {};
      const base = {
        Condition: 'BasedOnDID', CallType: like.CallType || 'AllCalls',
        AlterDestinationDuringOutOfOfficeHours: like.AlterDestinationDuringOutOfOfficeHours ?? false,
        AlterDestinationDuringHolidays: like.AlterDestinationDuringHolidays ?? false,
        ...(like.Hours ? { Hours: clone(like.Hours) } : {}),
      };
      const errors = [], done = [];
      for (let i = 0; i < todo.length && !closed; i++) {
        const { x, d } = todo[i];
        status(`Routing ${i + 1}/${todo.length}: ${x.number}`);
        const dests = { OfficeHoursDestination: d, ...(all || !x.rule ? { OutOfOfficeHoursDestination: d, HolidaysDestination: d } : {}) };
        try {
          if (x.rule?.Id != null) await api(`/InboundRules(${x.rule.Id})`, { method: 'PATCH', body: JSON.stringify({ Id: x.rule.Id, ...dests }) });
          else {
            await api('/InboundRules', { method: 'POST', body: JSON.stringify({ ...base, RuleName: x.number, Data: x.number,
              TrunkDN: { Id: x.trunk.id, Number: x.trunk.number }, ...dests }) });
          }
          done.push(todo[i]);
        } catch (e) { errors.push(`${x.number}: ${e.message}`); }
      }
      // Outbound caller ID: per user the last number routed to that user
      let cids = 0;
      if (cid && !closed) {
        const byUser = new Map(done.filter((p) => p.d.Type === 'Extension' || p.d.To === 'Extension').map((p) => [p.d.Number, p.x.number]));
        for (const [ext, number] of byUser) {
          const u = peers.get(ext);
          status(`Caller ID of ${ext}...`);
          try { await api(`/Users(${u.id})`, { method: 'PATCH', body: JSON.stringify({ Id: u.id, OutboundCallerID: number }) }); cids++; }
          catch (e) { errors.push(`caller ID of ${ext}: ${e.message}`); }
        }
      }
      busy = false;
      if (closed) return;
      status('Checking...');
      let readError = '';
      try { await refresh(); } catch (e) { readError = e.message; render(); }
      const now = (p) => rows.find((r) => r.key === p.x.key);
      const kept = done.filter((p) => destKey(now(p)?.rule?.OfficeHoursDestination) === destKey(p.d));
      selected = new Set([...selected].filter((k) => !kept.some((p) => p.x.key === k)));
      render();
      status(`${kept.length} of ${plural(todo.length, 'number')} now go to their new destination in 3CX.` +
        (cid ? ` Caller ID set for ${plural(cids, 'user')}.` : '') +
        (readError ? `\nThe list could not be read again (${readError}).` : done.length > kept.length ? `\n${done.length - kept.length} accepted, but 3CX shows another destination: Reload later.` : '') +
        (errors.length ? '\n' + errors.slice(0, 15).join('\n') : ''));
    }

    async function unroute() {
      const sel = rows.filter((x) => selected.has(x.key) && x.rule?.Id != null);
      if (!sel.length || busy) return;
      if (!confirm(`Remove the route of ${plural(sel.length, 'number')}?\n\nCalls to them then have no destination. The numbers stay on their trunk.\n\n` +
        lines(sel, (x) => `${x.number} (now: ${dest(x)})`))) return;
      busy = true;
      render();
      const errors = [];
      for (let i = 0; i < sel.length && !closed; i++) {
        status(`Removing ${i + 1}/${sel.length}: ${sel[i].number}`);
        try { await api(`/InboundRules(${sel[i].rule.Id})`, { method: 'DELETE' }); } catch (e) { errors.push(`${sel[i].number}: ${e.message}`); }
      }
      busy = false;
      if (closed) return;
      try { await refresh(); } catch (e) { errors.push('reading again: ' + e.message); }
      const left = sel.filter((x) => rows.find((r) => r.key === x.key)?.rule).length;
      status(`${sel.length - left} of ${plural(sel.length, 'number')} have no route now.` + (errors.length ? '\n' + errors.join('\n') : ''));
    }

    $('list').addEventListener('click', (e) => {
      const row = e.target.closest('.tx-row');
      if (!row || busy) return;
      const idx = shown.findIndex((x) => x.key === row.dataset.k);
      const on = !selected.has(row.dataset.k);
      const [a, b] = e.shiftKey && lastIdx !== null && lastIdx < shown.length ? [Math.min(lastIdx, idx), Math.max(lastIdx, idx)] : [idx, idx];
      for (let i = a; i <= b; i++) on ? selected.add(shown[i].key) : selected.delete(shown[i].key);
      lastIdx = idx;
      hidePanel();
      render();
    });
    $('search').oninput = () => { lastIdx = null; render(); };
    for (const r of ['trunk', 'filter']) $(r).onchange = () => { lastIdx = null; render(); };
    $('selall').onclick = () => { shown.forEach((x) => selected.add(x.key)); hidePanel(); render(); };
    $('selnone').onclick = () => { selected.clear(); hidePanel(); render(); };
    $('add').onclick = openAdd;
    $('assign').onclick = openAssign;
    $('unroute').onclick = unroute;
    $('reload').onclick = () => { hidePanel(); load(); };
    $('csv').onclick = () => downloadCsv(`3cx-dids-${today()}.csv`,
      [['Number', 'Trunk', 'Goes to', 'Out of office hours', 'Rule'], ...rows.map((x) => [x.number, x.trunk?.name || '', x.rule ? dest(x) : '', ooo(x), x.rule?.RuleName || ''])]);

    load();
    return { isDirty: () => busy, destroy: () => { closed = true; } };
  }

  // =====================================================================
  // Tool: Queue & ring group settings (side by side, change many at once)
  // =====================================================================
  // Reads the settings of all queues or ring groups (only the fields this 3CX build has), lets you change one setting
  // for many at once, and saves with PATCH Queues / RingGroups, sending only the changed fields. Then it reads them
  // again and reports what 3CX did not keep.
  const POLLING_LABEL = {
    Hunt: 'Hunt (in order)', RingAll: 'Ring all', HuntRandomStart: 'Hunt, random start', NextAgent: 'Round robin (next agent)',
    LongestWaiting: 'Longest waiting', LeastTalkTime: 'Least talk time', FewestAnswered: 'Fewest answered', HuntBy3s: 'Hunt by threes',
    First3Available: 'First 3 available', SkillBasedRouting_RingAll: 'Skills: ring all', SkillBasedRouting_HuntRandomStart: 'Skills: hunt, random start',
    SkillBasedRouting_RoundRobin: 'Skills: round robin', SkillBasedRouting_FewestAnswered: 'Skills: fewest answered',
  };
  const RING_LABEL = { Hunt: 'Hunt (in order)', RingAll: 'Ring all', Paging: 'Paging' };
  const QREC_LABEL = { Disabled: 'Off', AllowToOptOut: 'On, caller can opt out', AskToOptIn: 'Caller must opt in' };
  const QS_TYPES = {
    queue: { label: 'Queues', one: 'queue', entity: 'Queues', members: 'Agents', width: 1700, fields: [
      { key: 'PollingStrategy', label: 'Ring strategy', type: 'enum', values: POLLING_LABEL, w: 'minmax(150px,1fr)' },
      { key: 'RingTimeout', label: 'Ring (s)', long: 'Ring time per agent (seconds)', type: 'int', w: '72px' },
      { key: 'MasterTimeout', label: 'Max wait (s)', long: 'Maximum wait in the queue (seconds)', type: 'int', w: '90px' },
      { key: 'MaxCallersInQueue', label: 'Max callers', long: 'Maximum callers in the queue', type: 'int', w: '86px' },
      { key: 'WrapUpTime', label: 'Wrap-up (s)', long: 'Wrap-up time (seconds)', type: 'int', w: '86px' },
      { key: 'SLATime', label: 'SLA (s)', long: 'SLA time (seconds)', type: 'int', w: '68px' },
      { key: 'AnnounceQueuePosition', label: 'Position', long: 'Announce the queue position', type: 'bool', w: '70px' },
      { key: 'AnnouncementInterval', label: 'Every (s)', long: 'Announce every (seconds)', type: 'int', w: '72px' },
      { key: 'CallbackEnableTime', label: 'Callback (s)', long: 'Offer a callback after (seconds)', type: 'int', w: '88px' },
      { key: 'PriorityQueue', label: 'Priority', long: 'Priority queue', type: 'bool', w: '66px' },
      { key: 'Recording', label: 'Recording', type: 'enum', values: QREC_LABEL, w: 'minmax(100px,.7fr)' },
      { key: 'ForwardNoAnswer', label: 'If no answer', long: 'Destination if no answer', type: 'dest', w: 'minmax(160px,1.1fr)' },
      { key: 'IntroFile', label: 'Intro', long: 'Intro prompt', type: 'file', w: 'minmax(110px,.8fr)' },
      { key: 'OnHoldFile', label: 'Music on hold', type: 'file', w: 'minmax(110px,.8fr)' },
    ] },
    ringgroup: { label: 'Ring groups', one: 'ring group', entity: 'RingGroups', members: 'Members', width: 0, fields: [
      { key: 'RingStrategy', label: 'Ring strategy', type: 'enum', values: RING_LABEL, w: 'minmax(140px,1fr)' },
      { key: 'RingTime', label: 'Ring (s)', long: 'Ring time (seconds)', type: 'int', w: '80px' },
      { key: 'ForwardNoAnswer', label: 'If no answer', long: 'Destination if no answer', type: 'dest', w: 'minmax(180px,1.3fr)' },
      { key: 'GreetingFile', label: 'Greeting', type: 'file', w: 'minmax(130px,1fr)' },
    ] },
  };

  function mountQueueSettings(root) {
    root.innerHTML = `
      <div class="tx-top">
        <label>Show<select data-r="type"><option value="queue">Queues</option><option value="ringgroup">Ring groups</option></select></label>
        <label>Search<input data-r="search" placeholder="number, name" style="width:200px"></label>
      </div>
      <div class="tx-tools">
        <button data-r="change" disabled>Change setting</button>
        <button data-r="revert" disabled>Undo changes</button>
        <span class="tx-sep"></span>
        <button data-r="selall">Check visible</button>
        <button data-r="selnone">Uncheck all</button>
        <span class="sp"></span><span data-r="counts" class="tx-muted"></span>
      </div>
      <div class="tx-note" data-r="note" style="display:none"></div>
      <div class="tx-panel" data-r="panel" style="display:none"></div>
      <div class="tx-scroll tx-list" data-r="list"></div>
      <div class="tx-foot">
        <span data-r="status" class="tx-status"></span><span class="sp"></span>
        <button data-r="reload">Reload</button>
        <button data-r="save" class="tx-primary" disabled>Save</button>
      </div>`;
    const $ = refs(root);
    const status = (m) => { $('status').textContent = m; };
    let type = 'queue';
    let items = [];          // { id, number, name, members, raw }
    let fields = [];         // the fields of this type that this 3CX returned
    let pending = new Map(); // id -> { field: new value }
    let selected = new Set();
    let peers = new Map(), prompts = [];
    let shown = [], lastIdx = null, busy = false, closed = false;
    const T = () => QS_TYPES[type];
    const lines = linesOf;

    async function load() {
      status(`Loading ${T().label.toLowerCase()}...`);
      try {
        const t = T();
        const [res, p, cp] = await Promise.all([
          getFields((sel) => `/${t.entity}?$select=Id,Number,Name${sel ? ',' + sel : ''}&$expand=${t.members}($select=Number)&$orderby=Number`, t.fields.map((f) => f.key)),
          loadPeers().catch(() => new Map()),
          getAll('/CustomPrompts?$select=Filename,DisplayName').catch(() => []),
        ]);
        if (closed) return;
        peers = p;
        prompts = cp.map((x) => ({ file: x.Filename, name: x.DisplayName || x.Filename })).sort((a, b) => cmp(a.name, b.name));
        fields = t.fields.filter((f) => res.fields.includes(f.key));
        items = res.data.map((x) => ({ id: x.Id, number: String(x.Number ?? ''), name: x.Name || '', members: (x[t.members] || []).length, raw: stripOdata(x) }));
        pending = new Map();
        selected = new Set([...selected].filter((id) => items.some((x) => String(x.id) === id)));
        const missing = t.fields.filter((f) => !res.fields.includes(f.key)).map((f) => f.long || f.label);
        $('note').textContent = missing.length ? `Not available on this 3CX version: ${missing.join(', ')}.` : '';
        $('note').style.display = missing.length ? 'block' : 'none';
        status(`${plural(items.length, t.one)}. Tick some, then Change setting.`);
        render();
      } catch (e) { status('Error: ' + e.message); }
    }

    const value = (x, f) => (pending.get(x.id) && f.key in pending.get(x.id) ? pending.get(x.id)[f.key] : x.raw[f.key]);
    const fileName = (v) => prompts.find((p) => p.file === v)?.name || v || '';
    function show(f, v) {
      if (f.type === 'enum') return f.values[v] || v || '';
      if (f.type === 'bool') return v === true ? 'yes' : v === false ? 'no' : '';
      if (f.type === 'dest') return destText(v, peers);
      if (f.type === 'file') return fileName(v);
      return v ?? '';
    }

    function render() {
      const q = $('search').value.trim().toLowerCase();
      shown = items.filter((x) => !q || q.split(/\s+/).every((w) => `${x.number} ${x.name}`.toLowerCase().includes(w)));
      const el = $('list');
      el.classList.toggle('tx-mw', !!T().width);
      el.style.setProperty('--minw', T().width ? T().width + 'px' : 'auto');
      el.style.setProperty('--cols', `38px 70px minmax(140px,1fr) 70px ${fields.map((f) => f.w).join(' ')}`);
      const rows = shown.map((x) => {
        const s = selected.has(String(x.id)), ch = pending.get(x.id) || {};
        return `<div class="tx-r tx-row ${s ? 'sel' : ''}" data-k="${x.id}"><div><input type="checkbox" tabindex="-1" ${s ? 'checked' : ''}></div>
          <div><b>${esc(x.number)}</b></div><div title="${esc(x.name)}">${esc(x.name)}</div><div>${x.members}</div>` +
          fields.map((f) => { const t = String(show(f, value(x, f))); return `<div class="${f.key in ch ? 'tx-chg' : ''}" title="${esc(t)}">${esc(t)}</div>`; }).join('') + '</div>';
      }).join('');
      el.innerHTML = `<div class="tx-r tx-h"><div></div><div>Number</div><div>Name</div><div>${T().members === 'Agents' ? 'Agents' : 'Members'}</div>` +
        fields.map((f) => `<div title="${esc(f.long || f.label)}">${esc(f.label)}</div>`).join('') + '</div>' +
        (rows || `<div class="tx-empty">${items.length ? 'Nothing matches the search.' : `No ${T().label.toLowerCase()}.`}</div>`);
      const n = selected.size, changed = pending.size;
      $('counts').textContent = `${shown.length} visible · ${n} selected${changed ? ` · ${changed} changed` : ''}`;
      $('change').disabled = !n || busy || !fields.length;
      $('change').textContent = n ? `Change setting of ${n}` : 'Change setting';
      $('revert').disabled = !changed || busy;
      $('save').disabled = !changed || busy;
      $('save').textContent = changed ? `Save ${plural(changed, T().one)}` : 'Save';
      for (const r of ['reload', 'selall', 'selnone', 'type']) $(r).disabled = busy;
    }

    function showPanel(html) {
      const p = $('panel');
      p.innerHTML = html;
      p.style.display = 'block';
      return (name) => p.querySelector(`[data-p="${name}"]`);
    }
    const hidePanel = () => { $('panel').style.display = 'none'; $('panel').innerHTML = ''; };

    function openChange() {
      const sel = items.filter((x) => selected.has(String(x.id)));
      if (!sel.length) return;
      const P = showPanel(`
        <div class="tx-panel-h">Change a setting of ${plural(sel.length, T().one)}</div>
        <div class="tx-prow">
          <label>Setting<select data-p="field">${fields.map((f) => `<option value="${f.key}">${esc(f.long || f.label)}</option>`).join('')}</select></label>
          <label>New value<span data-p="slot"></span></label>
        </div>
        <div class="tx-muted" data-p="now" style="margin-bottom:10px"></div>
        <div class="tx-prow" style="margin:0"><button data-p="go" class="tx-primary">Apply to ${plural(sel.length, T().one)}</button><button data-p="cancel">Cancel</button>
          <span class="tx-muted">Nothing is saved until you click Save.</span></div>`);
      let get = () => undefined;
      const slot = () => {
        const f = fields.find((x) => x.key === P('field').value);
        const vals = [...new Set(sel.map((x) => JSON.stringify(value(x, f))))];
        P('now').textContent = `Now: ${vals.map((v) => show(f, v === undefined ? undefined : JSON.parse(v)) || 'empty').slice(0, 6).join(' · ')}${vals.length > 6 ? ' …' : ''}`;
        const first = sel.length ? value(sel[0], f) : undefined;
        if (f.type === 'enum') {
          P('slot').innerHTML = `<select data-p="v">${Object.entries(f.values).map(([k, t]) => `<option value="${k}">${esc(t)}</option>`).join('')}</select>`;
          if (first) P('v').value = first;
          get = () => P('v').value;
        } else if (f.type === 'bool') {
          P('slot').innerHTML = '<select data-p="v"><option value="1">yes</option><option value="0">no</option></select>';
          P('v').value = first ? '1' : '0';
          get = () => P('v').value === '1';
        } else if (f.type === 'int') {
          P('slot').innerHTML = `<input data-p="v" type="number" min="0" step="1" style="width:120px" value="${esc(first ?? '')}">`;
          get = () => { const n = Number(P('v').value); return P('v').value !== '' && Number.isInteger(n) && n >= 0 ? n : undefined; };
        } else if (f.type === 'file') {
          P('slot').innerHTML = `<select data-p="v" class="tx-wide"><option value="">(none)</option>${prompts.map((p) => `<option value="${esc(p.file)}">${esc(p.name)}</option>`).join('')}</select>`;
          P('v').value = first || '';
          if (P('v').selectedIndex < 0) P('v').value = '';
          get = () => P('v').value;
        } else if (f.type === 'dest') {
          P('slot').innerHTML = destField('v', peers, { extras: [['VoiceMailOfDestination', 'Voicemail of the ' + T().one]] });
          const D = wireDest(P, 'v');
          D.set(first);
          get = () => (D.valid() ? D.get(peers) : undefined);
        }
      };
      P('field').onchange = slot;
      P('cancel').onclick = hidePanel;
      P('go').onclick = () => {
        const f = fields.find((x) => x.key === P('field').value), v = get();
        if (v === undefined) return alert('Enter a valid value.');
        for (const x of sel) {
          const ch = { ...(pending.get(x.id) || {}) };
          if (JSON.stringify(x.raw[f.key] ?? null) === JSON.stringify(v ?? null) || (f.type === 'dest' && destKey(x.raw[f.key]) === destKey(v))) delete ch[f.key];
          else ch[f.key] = clone(v);
          Object.keys(ch).length ? pending.set(x.id, ch) : pending.delete(x.id);
        }
        hidePanel();
        render();
      };
      slot();
    }

    async function save() {
      const todo = items.filter((x) => pending.has(x.id));
      if (!todo.length || busy) return;
      const label = (k) => fields.find((f) => f.key === k)?.long || fields.find((f) => f.key === k)?.label || k;
      if (!confirm(`Save ${plural(todo.length, T().one)}?\n\n` + lines(todo, (x) => `${x.number} ${x.name}: ` +
        Object.entries(pending.get(x.id)).map(([k, v]) => `${label(k)} → ${show(fields.find((f) => f.key === k), v) || 'empty'}`).join(', ')))) return;
      busy = true;
      hidePanel();
      render();
      const sent = new Map(), errors = [];
      for (let i = 0; i < todo.length && !closed; i++) {
        const x = todo[i], ch = pending.get(x.id);
        status(`Saving ${i + 1}/${todo.length}: ${x.number} ${x.name}`);
        try { await api(`/${T().entity}(${x.id})`, { method: 'PATCH', body: JSON.stringify({ Id: x.id, ...ch }) }); sent.set(x.id, ch); }
        catch (e) { errors.push(`${x.number} ${x.name}: ${e.message}`); }
      }
      busy = false;
      if (closed) return;
      const failed = new Map(todo.filter((x) => !sent.has(x.id)).map((x) => [x.id, pending.get(x.id)]));
      await load();
      // Check what 3CX has now; what failed to save stays as a change
      const lost = [];
      for (const [id, ch] of sent) {
        const x = items.find((y) => y.id === id);
        const bad = Object.keys(ch).filter((k) => !(x && (covers(ch[k], x.raw[k]) || (isDest(ch[k]) && destKey(ch[k]) === destKey(x.raw[k])))));
        if (bad.length) lost.push(`${x?.number || id} ${x?.name || ''}: 3CX did not keep ${bad.map(label).join(', ')}`);
      }
      pending = new Map([...failed].filter(([id]) => items.some((y) => y.id === id)));
      render();
      status(`Saved ${sent.size - lost.length} of ${plural(todo.length, T().one)}.` + (lost.length || errors.length ? '\n' + [...lost, ...errors].join('\n') : '') +
        (failed.size ? `\n${plural(failed.size, 'change')} not saved stay as changes: Save tries again.` : ''));
    }

    $('list').addEventListener('click', (e) => {
      const row = e.target.closest('.tx-row');
      if (!row || busy) return;
      const idx = shown.findIndex((x) => String(x.id) === row.dataset.k);
      const on = !selected.has(row.dataset.k);
      const [a, b] = e.shiftKey && lastIdx !== null && lastIdx < shown.length ? [Math.min(lastIdx, idx), Math.max(lastIdx, idx)] : [idx, idx];
      for (let i = a; i <= b; i++) on ? selected.add(String(shown[i].id)) : selected.delete(String(shown[i].id));
      lastIdx = idx;
      hidePanel();
      render();
    });
    $('type').onchange = () => {
      if (pending.size && !confirm('Unsaved changes will be lost. Continue?')) { $('type').value = type; return; }
      type = $('type').value;
      selected.clear();
      lastIdx = null;
      hidePanel();
      load();
    };
    $('search').oninput = () => { lastIdx = null; render(); };
    $('selall').onclick = () => { shown.forEach((x) => selected.add(String(x.id))); hidePanel(); render(); };
    $('selnone').onclick = () => { selected.clear(); hidePanel(); render(); };
    $('change').onclick = openChange;
    $('revert').onclick = () => { pending = new Map(); render(); };
    $('save').onclick = save;
    $('reload').onclick = () => { if (pending.size && !confirm('Unsaved changes will be lost. Reload?')) return; hidePanel(); load(); };

    load();
    return { isDirty: () => busy || pending.size > 0, destroy: () => { closed = true; } };
  }

  // =====================================================================
  // Tool: Office hours per department
  // =====================================================================
  // Groups.Hours and Groups.BreakTime are schedules: Type, IgnoreHolidays and Periods of { DayOfWeek, Start, Stop }
  // (times as HH:MM:SS). The tool shows every department's week side by side, lets you set or copy a week for many
  // departments, and saves with PATCH Groups, keeping each department's own Type and IgnoreHolidays.
  const HOURS_KIND = { Hours: 'Office hours', BreakTime: 'Break times' };

  function mountOfficeHours(root) {
    root.innerHTML = `
      <div class="tx-top">
        <label>Show<select data-r="kind"><option value="Hours">Office hours</option><option value="BreakTime">Break times</option></select></label>
        <label>Search<input data-r="search" placeholder="department" style="width:200px"></label>
      </div>
      <div class="tx-tools">
        <button data-r="edit" disabled>Set hours</button>
        <button data-r="revert" disabled>Undo changes</button>
        <span class="tx-sep"></span>
        <button data-r="selall">Check visible</button>
        <button data-r="selnone">Uncheck all</button>
        <span class="sp"></span><span data-r="counts" class="tx-muted"></span>
      </div>
      <div class="tx-note" data-r="note" style="display:none"></div>
      <div class="tx-panel" data-r="panel" style="display:none"></div>
      <div class="tx-scroll tx-list" data-r="list"></div>
      <div class="tx-foot">
        <span data-r="status" class="tx-status"></span><span class="sp"></span>
        <button data-r="reload">Reload</button>
        <button data-r="save" class="tx-primary" disabled>Save</button>
      </div>`;
    const $ = refs(root);
    const status = (m) => { $('status').textContent = m; };
    let depts = [];          // { id, name, raw: { Hours, BreakTime, TimeZoneId } }
    let pending = new Map(); // `${id}|${kind}` -> day ranges
    let selected = new Set();
    let shown = [], lastIdx = null, busy = false, closed = false;
    const kind = () => $('kind').value;
    const lines = linesOf;
    const ranges = (d, k = kind()) => pending.get(`${d.id}|${k}`) || dayRanges(d.raw[k]);

    async function load() {
      status('Loading departments...');
      try {
        const { data, fields } = await getFields((sel) => `/Groups?$select=Id,Name${sel ? ',' + sel : ''}&$filter=${NO_FAVORITES}&$orderby=Name`, ['Hours', 'BreakTime', 'TimeZoneId']);
        if (closed) return;
        depts = data.map((g) => ({ id: g.Id, name: g.Name || '#' + g.Id, raw: stripOdata(g) })).sort((a, b) => cmp(a.name, b.name));
        pending = new Map();
        selected = new Set([...selected].filter((id) => depts.some((d) => String(d.id) === id)));
        const missing = ['Hours', 'BreakTime'].filter((f) => !fields.includes(f));
        $('note').textContent = missing.length ? `Not available on this 3CX version: ${missing.map((f) => HOURS_KIND[f]).join(', ')}.` : '';
        $('note').style.display = missing.length ? 'block' : 'none';
        status(`${plural(depts.length, 'department')}. Tick departments, then Set hours.`);
        render();
      } catch (e) { status('Error: ' + e.message); }
    }

    function render() {
      const q = $('search').value.trim().toLowerCase(), k = kind();
      shown = depts.filter((d) => !q || d.name.toLowerCase().includes(q));
      const el = $('list');
      el.style.setProperty('--cols', `38px minmax(150px,1.2fr) repeat(7,minmax(95px,1fr)) minmax(110px,.8fr)`);
      const rows = shown.map((d) => {
        const s = selected.has(String(d.id)), by = ranges(d), ch = pending.has(`${d.id}|${k}`);
        const sched = d.raw[k];
        return `<div class="tx-r tx-row ${s ? 'sel' : ''}" data-k="${d.id}"><div><input type="checkbox" tabindex="-1" ${s ? 'checked' : ''}></div>
          <div title="${esc(d.name)}"><b>${esc(d.name)}</b></div>` +
          WEEK.map((day) => { const t = rangesText(by[day]); return `<div class="tx-wrap ${ch && t !== rangesText(dayRanges(sched)[day]) ? 'tx-chg' : ''}" title="${esc(day + ': ' + (t || 'closed'))}">${t ? esc(t.replace(/, /g, ' ')) : '<span class="tx-faint">–</span>'}</div>`; }).join('') +
          `<div class="tx-muted" title="${esc(`Type: ${sched?.Type || '?'}${sched?.IgnoreHolidays ? ', ignores holidays' : ''}`)}">${esc(sched?.Type || '')}</div></div>`;
      }).join('');
      el.innerHTML = `<div class="tx-r tx-h"><div></div><div>Department</div>${WEEK.map((d) => `<div>${d}</div>`).join('')}<div>Type</div></div>` +
        (rows || `<div class="tx-empty">${depts.length ? 'No departments match the search.' : 'No departments.'}</div>`);
      const n = selected.size, ch = new Set([...pending.keys()].map((x) => x.split('|')[0])).size;
      $('counts').textContent = `${shown.length} visible · ${n} selected${ch ? ` · ${plural(ch, 'department')} changed` : ''}`;
      $('edit').disabled = !n || busy;
      $('edit').textContent = n ? `Set ${HOURS_KIND[k].toLowerCase()} of ${plural(n, 'department')}` : 'Set hours';
      $('revert').disabled = !pending.size || busy;
      $('save').disabled = !pending.size || busy;
      for (const r of ['reload', 'selall', 'selnone']) $(r).disabled = busy;
    }

    function showPanel(html) {
      const p = $('panel');
      p.innerHTML = html;
      p.style.display = 'block';
      return (name) => p.querySelector(`[data-p="${name}"]`);
    }
    const hidePanel = () => { $('panel').style.display = 'none'; $('panel').innerHTML = ''; };

    function openEdit() {
      const sel = depts.filter((d) => selected.has(String(d.id)));
      if (!sel.length) return;
      const k = kind();
      const P = showPanel(`
        <div class="tx-panel-h">${HOURS_KIND[k]} for ${plural(sel.length, 'department')}</div>
        <div class="tx-prow">
          <label>Start from<select data-p="from"><option value="">Empty week</option>${depts.map((d) => `<option value="${d.id}">${esc(d.name)}</option>`).join('')}</select></label>
          <button data-p="weekdays" type="button">Monday to all weekdays</button>
        </div>
        <div class="tx-hours">${WEEK.map((day) => `<label>${day}<input data-p="d-${day}" placeholder="closed"></label>`).join('')}</div>
        <div class="tx-muted" style="margin:8px 0">Per day one or more ranges, such as <code>09:00-12:30, 13:00-17:30</code>. Empty is closed. 24:00 is the end of the day.</div>
        ${sel.some((d) => ['AllHours', 'Never'].includes(d.raw[k]?.Type)) ? `<div class="tx-warn" style="margin-bottom:8px">Set to ${esc([...new Set(sel.map((d) => d.raw[k]?.Type).filter((t) => ['AllHours', 'Never'].includes(t)))].join(' / '))} in 3CX: ${esc(sel.filter((d) => ['AllHours', 'Never'].includes(d.raw[k]?.Type)).map((d) => d.name).join(', '))}. Their periods have no effect until that is changed in the department.</div>` : ''}
        <div class="tx-no" data-p="err" style="margin-bottom:8px"></div>
        <div class="tx-prow" style="margin:0"><button data-p="go" class="tx-primary">Apply to ${plural(sel.length, 'department')}</button><button data-p="cancel">Cancel</button>
          <span class="tx-muted">Nothing is saved until you click Save.</span></div>`);
      const fill = (by) => WEEK.forEach((day) => { P('d-' + day).value = rangesText(by[day] || []); });
      P('from').value = String(sel[0].id);
      fill(ranges(sel[0], k));
      P('from').onchange = () => { const d = depts.find((x) => String(x.id) === P('from').value); fill(d ? ranges(d, k) : {}); };
      P('weekdays').onclick = () => WEEK.slice(1, 5).forEach((day) => { P('d-' + day).value = P('d-Monday').value; });
      P('cancel').onclick = hidePanel;
      P('go').onclick = () => {
        const by = {};
        try { for (const day of WEEK) by[day] = parseTimeRanges(P('d-' + day).value).map(([a, b]) => [a, b]); }
        catch (e) { P('err').textContent = e.message; return; }
        for (const d of sel) {
          const key = `${d.id}|${k}`;
          sameRanges(by, dayRanges(d.raw[k])) ? pending.delete(key) : pending.set(key, by);
        }
        hidePanel();
        render();
      };
    }

    async function save() {
      const keys = [...pending.keys()];
      if (!keys.length || busy) return;
      const byDept = new Map();
      for (const key of keys) { const [id, k] = key.split('|'); byDept.set(id, [...(byDept.get(id) || []), k]); }
      const todo = depts.filter((d) => byDept.has(String(d.id)));
      if (!confirm(`Save the hours of ${plural(todo.length, 'department')}?\n\n` + lines(todo, (d) => `${d.name}: ` + byDept.get(String(d.id)).map((k) => {
        const by = pending.get(`${d.id}|${k}`);
        return `${HOURS_KIND[k]} ` + (WEEK.filter((day) => by[day].length).map((day) => `${day.slice(0, 3)} ${rangesText(by[day])}`).join('; ') || 'closed all week');
      }).join(' · ')))) return;
      busy = true;
      hidePanel();
      render();
      const errors = [], saved = [];
      for (let i = 0; i < todo.length && !closed; i++) {
        const d = todo[i], patch = { Id: d.id };
        status(`Saving ${i + 1}/${todo.length}: ${d.name}`);
        for (const k of byDept.get(String(d.id))) {
          // The department's own Type and IgnoreHolidays stay; only the periods change
          const own = d.raw[k] || {};
          patch[k] = { ...(own.Type ? { Type: own.Type } : { Type: 'SpecificHours' }), IgnoreHolidays: own.IgnoreHolidays ?? false, Periods: periodsOf(pending.get(`${d.id}|${k}`)) };
        }
        try { await api(`/Groups(${d.id})`, { method: 'PATCH', body: JSON.stringify(patch) }); saved.push([d, patch]); }
        catch (e) { errors.push(`${d.name}: ${e.message}`); }
      }
      busy = false;
      if (closed) return;
      const keep = new Map([...pending].filter(([key]) => !saved.some(([d]) => key.startsWith(d.id + '|'))));
      await load();
      const lost = [];
      for (const [d, patch] of saved) {
        const now = depts.find((x) => x.id === d.id);
        const bad = Object.keys(patch).filter((k) => k !== 'Id' && !sameRanges(dayRanges(patch[k]), dayRanges(now?.raw[k])));
        if (bad.length) lost.push(`${d.name}: 3CX shows other ${bad.map((k) => HOURS_KIND[k].toLowerCase()).join(' and ')}`);
      }
      pending = keep;
      render();
      status(`Saved ${saved.length - lost.length} of ${plural(todo.length, 'department')}.` + (lost.length || errors.length ? '\n' + [...lost, ...errors].join('\n') : '') +
        (keep.size ? '\nWhat was not saved stays as a change: Save tries again.' : ''));
    }

    $('list').addEventListener('click', (e) => {
      const row = e.target.closest('.tx-row');
      if (!row || busy) return;
      const idx = shown.findIndex((d) => String(d.id) === row.dataset.k);
      const on = !selected.has(row.dataset.k);
      const [a, b] = e.shiftKey && lastIdx !== null && lastIdx < shown.length ? [Math.min(lastIdx, idx), Math.max(lastIdx, idx)] : [idx, idx];
      for (let i = a; i <= b; i++) on ? selected.add(String(shown[i].id)) : selected.delete(String(shown[i].id));
      lastIdx = idx;
      hidePanel();
      render();
    });
    $('kind').onchange = () => { hidePanel(); render(); };
    $('search').oninput = () => { lastIdx = null; render(); };
    $('selall').onclick = () => { shown.forEach((d) => selected.add(String(d.id))); hidePanel(); render(); };
    $('selnone').onclick = () => { selected.clear(); hidePanel(); render(); };
    $('edit').onclick = openEdit;
    $('revert').onclick = () => { pending = new Map(); render(); };
    $('save').onclick = save;
    $('reload').onclick = () => { if (pending.size && !confirm('Unsaved changes will be lost. Reload?')) return; hidePanel(); load(); };

    load();
    return { isDirty: () => busy || pending.size > 0, destroy: () => { closed = true; } };
  }

  // =====================================================================
  // Tool: Audio files (which prompt files are used, and where)
  // =====================================================================
  // CustomPrompts lists the uploaded audio files. The tool reads the places that name an audio file, finds every
  // file name in them, and shows per file where it is used. Reads only.
  const AUDIO_SOURCES = [
    { key: 'queues', label: 'queues', kind: 'Queue', make: (s) => `/Queues?$select=Id,Number,Name${s ? ',' + s : ''}&$orderby=Number`,
      fields: ['IntroFile', 'OnHoldFile', 'GreetingFile', 'CallbackOfferPrompt', 'DestinationNoAnswerPrompt', 'ComfortPrompts', 'BreakRoute', 'HolidaysRoute', 'OutOfOfficeRoute'] },
    { key: 'ringGroups', label: 'ring groups', kind: 'Ring group', make: (s) => `/RingGroups?$select=Id,Number,Name${s ? ',' + s : ''}&$orderby=Number`,
      fields: ['GreetingFile', 'BreakRoute', 'HolidaysRoute', 'OutOfOfficeRoute'] },
    { key: 'ivrs', label: 'digital receptionists', kind: 'Digital receptionist', make: (s) => `/Receptionists?$select=Id,Number,Name${s ? ',' + s : ''}&$orderby=Number`,
      fields: ['PromptFilename', 'BreakRoute', 'HolidaysRoute', 'OutOfOfficeRoute'] },
    { key: 'groups', label: 'departments', kind: 'Department', make: (s) => `/Groups?$select=Id,Name${s ? ',' + s : ''}&$expand=OfficeHolidays($select=Name,HolidayPrompt)&$filter=${NO_FAVORITES}&$orderby=Name`,
      fields: ['CustomPrompt', 'MusicOnHold', 'OfficeRoute', 'OutOfOfficeRoute', 'BreakRoute', 'HolidaysRoute'] },
    { key: 'holidays', label: 'holidays', kind: 'Holiday', make: (s) => `/Holidays?$select=Id,Name${s ? ',' + s : ''}`, fields: ['HolidayPrompt'] },
    { key: 'moh', label: 'music on hold settings', kind: 'Music on hold', one: true, make: (s) => `/MusicOnHoldSettings?$select=${s}`,
      fields: ['MusicOnHold', ...[1, 2, 3, 4, 5, 6, 7, 8, 9].map((n) => 'MusicOnHold' + n)] },
    { key: 'conference', label: 'conference settings', kind: 'Conference', one: true, make: (s) => `/ConferenceSettings?$select=${s}`, fields: ['MusicOnHold'] },
    { key: 'playlists', label: 'playlists', kind: 'Playlist', make: () => '/Playlists?$select=Name,PromptName,Files', fields: [] },
  ];
  const AUDIO_FIELD = {
    IntroFile: 'Intro', OnHoldFile: 'Music on hold', GreetingFile: 'Greeting', CallbackOfferPrompt: 'Callback offer',
    DestinationNoAnswerPrompt: 'No answer prompt', ComfortPrompts: 'Comfort message', PromptFilename: 'Menu prompt', CustomPrompt: 'Custom prompt',
    MusicOnHold: 'Music on hold', HolidayPrompt: 'Holiday prompt', 'BreakRoute.Prompt': 'Break prompt', 'HolidaysRoute.Prompt': 'Holiday prompt',
    'OutOfOfficeRoute.Prompt': 'Out of office prompt', 'OfficeRoute.Prompt': 'Office hours prompt', Files: 'In the playlist',
  };
  const isAudio = (v) => typeof v === 'string' && /\.(wav|mp3)$/i.test(v.trim());
  // Every string in o that is an audio file name, or a known file name, with the path of its field
  function audioRefs(o, known, path = '') {
    const out = [];
    if (Array.isArray(o)) o.forEach((x) => out.push(...audioRefs(x, known, path)));
    else if (o && typeof o === 'object') for (const [k, v] of Object.entries(o)) out.push(...audioRefs(v, known, path ? `${path}.${k}` : k));
    else if (typeof o === 'string' && o && (isAudio(o) || known.has(o.toLowerCase()))) out.push({ file: o, path });
    return out;
  }

  function mountAudio(root) {
    root.innerHTML = `
      <div class="tx-top">
        <label>Search<input data-r="search" placeholder="file, queue, department" style="width:240px"></label>
        <label>Show
          <select data-r="show"><option value="">All files</option><option value="used">Used</option><option value="unused">Not used</option><option value="missing">Used but not in the list</option></select>
        </label>
      </div>
      <div class="tx-note" data-r="note" style="display:none"></div>
      <div class="tx-scroll tx-list" data-r="list"></div>
      <div class="tx-foot">
        <span data-r="status" class="tx-status"></span><span class="sp"></span>
        <button data-r="csv" disabled>Export CSV</button>
        <button data-r="reload">Reload</button>
      </div>`;
    const $ = refs(root);
    const status = (m) => { $('status').textContent = m; };
    let files = [];   // { file, name, type, link, listed, uses: [{ where, what }] }
    let closed = false;

    async function load() {
      status('Loading audio files and where they are used...');
      $('reload').disabled = true;
      const [prompts, ...got] = await Promise.allSettled([
        getAll('/CustomPrompts?$select=Filename,DisplayName,PromptType,FileLink'),
        ...AUDIO_SOURCES.map((s) => (s.fields.length ? getFields(s.make, s.fields, s.one).then((r) => r.data) : getAll(s.make()))),
      ]);
      if (closed) return;
      $('reload').disabled = false;
      const failed = [];
      const map = new Map(); // lower-case file name -> entry
      const entry = (file) => {
        const k = file.toLowerCase();
        if (!map.has(k)) map.set(k, { file, name: file, type: '', link: '', listed: false, uses: [] });
        return map.get(k);
      };
      if (prompts.status === 'fulfilled') {
        for (const p of prompts.value) {
          if (!p.Filename) continue;
          Object.assign(entry(p.Filename), { name: p.DisplayName || p.Filename, type: p.PromptType || '', link: p.FileLink || '', listed: true });
        }
      } else failed.push(`audio file list (${prompts.reason?.message || prompts.reason})`);
      const known = new Set(map.keys());
      got.forEach((r, i) => {
        const s = AUDIO_SOURCES[i];
        if (r.status !== 'fulfilled') { failed.push(`${s.label} (${r.reason?.message || r.reason})`); return; }
        const list = s.one ? [r.value] : r.value;
        for (const o of list) {
          const raw = stripOdata(o);
          const where = s.one ? s.kind : s.key === 'playlists' ? `Playlist ${raw.Name || raw.PromptName || ''}`.trim()
            : `${s.kind} ${raw.Number ?? ''} ${raw.Name || ''}`.replace(/\s+/g, ' ').trim();
          for (const ref of audioRefs({ ...raw, Id: undefined, Number: undefined, Name: undefined }, known)) {
            let what = AUDIO_FIELD[ref.path] || AUDIO_FIELD[ref.path.split('.').pop()] || ref.path;
            if (ref.path.startsWith('OfficeHolidays')) { const h = (raw.OfficeHolidays || []).find((x) => x.HolidayPrompt === ref.file); what = `Holiday prompt${h?.Name ? ' (' + h.Name + ')' : ''}`; }
            if (s.key === 'moh' && /\d$/.test(ref.path)) what = `Music on hold ${ref.path.slice(-1)}`;
            if (s.key === 'playlists' && ref.path === 'PromptName') continue; // the playlist's own name
            entry(ref.file).uses.push({ where, what });
          }
        }
      });
      files = [...map.values()].sort((a, b) => cmp(a.name, b.name));
      $('note').textContent = failed.length ? `Could not read: ${failed.join('; ')}. Files used there show as not used.` : '';
      $('note').style.display = failed.length ? 'block' : 'none';
      const used = files.filter((f) => f.listed && f.uses.length).length, missing = files.filter((f) => !f.listed).length;
      status(`${plural(files.filter((f) => f.listed).length, 'audio file')}: ${used} used, ${files.filter((f) => f.listed && !f.uses.length).length} not used` +
        (missing ? `, ${missing} used but not in the audio file list (a system prompt, or deleted)` : '') +
        '.\nChecked: queues, ring groups, digital receptionists, departments (prompts, music on hold, holidays), holidays, music on hold, conference and playlists. Call flow apps and voicemail greetings are not checked.');
      $('csv').disabled = !files.length;
      render();
    }

    function render() {
      const q = $('search').value.trim().toLowerCase(), show = $('show').value;
      const list = files.filter((f) => {
        if (show === 'used' && !f.uses.length) return false;
        if (show === 'unused' && (f.uses.length || !f.listed)) return false;
        if (show === 'missing' && f.listed) return false;
        return !q || q.split(/\s+/).every((w) => `${f.name} ${f.file} ${f.uses.map((u) => u.where + ' ' + u.what).join(' ')}`.toLowerCase().includes(w));
      });
      const el = $('list');
      el.style.setProperty('--cols', 'minmax(200px,1fr) 90px 60px minmax(300px,2.2fr)');
      el.innerHTML = '<div class="tx-r tx-h"><div>File</div><div>Type</div><div>Used</div><div>Where</div></div>' + (list.map((f) => {
        const name = f.link ? `<a href="${esc(f.link)}" target="_blank" rel="noopener" title="Open ${esc(f.file)}">${esc(f.name)}</a>` : esc(f.name);
        const where = f.uses.map((u) => `<span class="tx-tag" title="${esc(u.what)}">${esc(u.where)} · ${esc(u.what)}</span>`).join('');
        return `<div class="tx-r"><div title="${esc(f.file)}">${name}${f.name !== f.file ? ` <span class="tx-faint">${esc(f.file)}</span>` : ''}</div>
          <div>${f.listed ? esc(f.type) : '<span class="tx-warn" title="Used, but not in the audio file list">not listed</span>'}</div>
          <div>${f.uses.length || '<span class="tx-faint">0</span>'}</div><div class="tx-wrap">${where || '<span class="tx-faint">Not used</span>'}</div></div>`;
      }).join('') || `<div class="tx-empty">${files.length ? 'No files match.' : 'No audio files.'}</div>`);
    }

    $('search').oninput = render;
    $('show').onchange = render;
    $('reload').onclick = load;
    $('csv').onclick = () => downloadCsv(`3cx-audio-${today()}.csv`, [['File', 'Name', 'Type', 'In the list', 'Used by', 'As'],
      ...files.flatMap((f) => (f.uses.length ? f.uses : [{ where: '', what: '' }]).map((u) => [f.file, f.name, f.type, f.listed ? 'yes' : 'no', u.where, u.what]))]);

    load();
    return { isDirty: () => false, destroy: () => { closed = true; } };
  }

  // =====================================================================
  // Tool registry (add new tools here)
  // =====================================================================
  // The menu shows the tools per group, in this order
  const TOOL_GROUPS = ['Users', 'Phones', 'Call routing', 'Overview'];
  const TOOLS = [
    { id: 'members', group: 'Users', icon: 'users', title: 'Queue & ring group members', mount: mountMembers },
    { id: 'memberships', group: 'Users', icon: 'list', title: 'User memberships', mount: mountMemberships },
    { id: 'template', group: 'Users', icon: 'copy', title: 'Copy from a template user', mount: mountTemplate },
    { id: 'blf', group: 'Users', icon: 'grid', title: 'BLF keys', mount: mountBlf },
    { id: 'phones', group: 'Phones', icon: 'phone', title: 'Phone settings', mount: mountPhones },
    { id: 'firmware', group: 'Phones', icon: 'download', title: 'Phone firmware', mount: mountFirmware },
    { id: 'rps', group: 'Phones', icon: 'refresh', title: 'Phone RPS', mount: mountRps },
    { id: 'routers', group: 'Phones', icon: 'share', title: 'Router phones', mount: mountRouters },
    { id: 'queuesettings', group: 'Call routing', icon: 'sliders', title: 'Queue & ring group settings', mount: mountQueueSettings },
    { id: 'dids', group: 'Call routing', icon: 'hash', title: 'DID numbers', mount: mountDids },
    { id: 'officehours', group: 'Call routing', icon: 'clock', title: 'Office hours', mount: mountOfficeHours },
    { id: 'holidays', group: 'Call routing', icon: 'calendar', title: 'Department holidays', mount: mountHolidays },
    { id: 'outbound', group: 'Call routing', icon: 'out', title: 'Outbound rules', mount: mountOutbound },
    { id: 'tester', group: 'Call routing', icon: 'check', title: 'Outbound rule tester', mount: mountTester },
    { id: 'health', group: 'Overview', icon: 'activity', title: 'Health check', mount: mountHealth },
    { id: 'audio', group: 'Overview', icon: 'music', title: 'Audio files', mount: mountAudio },
  ];

  // =====================================================================
  // Shell
  // =====================================================================
  function buildUI() {
    if (document.getElementById('tx-btn')) return;

    const style = document.createElement('style');
    style.id = 'tx-style';
    style.textContent = css;
    document.head.appendChild(style);

    const btn = document.createElement('button');
    btn.id = 'tx-btn';
    btn.title = '3CX Tools';
    btn.setAttribute('aria-label', '3CX Tools');
    btn.innerHTML = icon('pencil');

    const overlay = document.createElement('div');
    overlay.id = 'tx-overlay';
    overlay.innerHTML = `
      <div id="tx-modal" role="dialog" aria-label="3CX Tools ${VERSION}">
        <header>
          <button id="tx-back" title="Back to the menu" style="display:none">‹ Menu</button>
          <h2 id="tx-title">3CX Tools</h2>
          <button id="tx-theme" title="Theme: auto, light or dark"></button>
          <button id="tx-close" title="Close">×</button>
        </header>
        <div id="tx-body"></div>
      </div>`;
    document.body.append(btn, overlay);

    const q = (id) => overlay.querySelector('#' + id);
    let current = null; // { tool, handle }

    // Theme
    let themeMode = THEME_MODES.includes(lsGet(THEME_KEY)) ? lsGet(THEME_KEY) : 'auto';
    const applyTheme = () => {
      overlay.dataset.theme = themeMode === 'auto' ? (pageIsDark() ? 'dark' : 'light') : themeMode;
      q('tx-theme').textContent = THEME_LABEL[themeMode];
    };
    q('tx-theme').onclick = () => {
      themeMode = THEME_MODES[(THEME_MODES.indexOf(themeMode) + 1) % THEME_MODES.length];
      lsSet(THEME_KEY, themeMode);
      applyTheme();
    };
    window.matchMedia?.('(prefers-color-scheme: dark)').addEventListener?.('change', () => { if (themeMode === 'auto') applyTheme(); });
    applyTheme();

    const leaveOk = () => !(current?.handle?.isDirty?.()) || confirm('Unsaved changes will be lost. Continue?');
    // Let the open tool stop what it keeps running (such as a live connection)
    const leaveTool = () => {
      try { current?.handle?.destroy?.(); } catch { /* the tool is closed anyway */ }
      current = null;
    };

    function showHome() {
      leaveTool();
      q('tx-back').style.display = 'none';
      q('tx-title').textContent = '3CX Tools';
      q('tx-modal').classList.add('home');
      q('tx-body').innerHTML = `<div class="tx-home">${TOOL_GROUPS.map((g) => `<div><h4>${esc(g)}</h4>${TOOLS.filter((t) => t.group === g).map((t) =>
        `<button class="tx-item" data-tool="${t.id}">${icon(t.icon)}${esc(t.title)}</button>`).join('')}</div>`).join('')}</div>`;
    }

    function openTool(id) {
      const tool = TOOLS.find((t) => t.id === id);
      if (!tool || !leaveOk()) return;
      leaveTool();
      q('tx-modal').classList.remove('home');
      q('tx-back').style.display = '';
      const setTitle = (t) => { q('tx-title').textContent = t; };
      setTitle(tool.title);
      // Fresh container per tool: late responses of a closed tool cannot touch the new one
      const view = document.createElement('div');
      view.className = 'tx-view';
      q('tx-body').replaceChildren(view);
      current = { tool, handle: tool.mount(view, { openTool, setTitle }) };
    }

    q('tx-body').addEventListener('click', (e) => {
      const c = e.target.closest('.tx-item[data-tool]');
      if (c) openTool(c.dataset.tool);
    });
    q('tx-back').onclick = () => { if (leaveOk()) showHome(); };

    const open = () => {
      applyTheme();
      overlay.style.display = 'flex';
      if (!q('tx-body').childElementCount) showHome();
    };
    const close = () => {
      if (!leaveOk()) return;
      overlay.style.display = 'none';
      showHome(); // start fresh next time, so data is reloaded
    };
    btn.onclick = open;
    q('tx-close').onclick = close;
    overlay.addEventListener('mousedown', (e) => { if (e.target === overlay) close(); });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && overlay.style.display === 'flex') close();
    });
  }

  // Only inside the 3CX V20 admin console (#/office/...), not on the login page or other sites
  const tick = () => { if (location.hash.startsWith('#/office')) buildUI(); };
  window.addEventListener('hashchange', tick);
  tick();
})();