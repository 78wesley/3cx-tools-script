// ==UserScript==
// @name         3CX Tools
// @namespace    https://github.com/78wesley/3cx-tools-script
// @version      4.10.2
// @description  Adds missing admin features to the 3CX V20 console: bulk queue/ring group members, user memberships with login status per queue, edit users in a sheet, copy settings from a template user, BLF keys, renumber and duplicate extensions, phone settings, firmware and RPS, phones per router phone, queue and ring group settings side by side, DID ranges, routing and names, office hours and holidays, outbound rules and emergency numbers manager, outbound rule tester, health check, where an extension is used, delete unused users, queues, ring groups and receptionists, audio files (usage, bulk upload, download, rename, delete unused), snapshot and compare. A preview before every bulk change, results, and undo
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
//  - Built by build.js from the files in src/ (see Development in README.md): change
//    those, not this file.

(function () {
  'use strict';
  if (window.top !== window.self) return; // never inside iframes

  const VERSION = '4.10.2';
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

  // Upload a file as the 3CX console does (POST customPrompts, multipart field "file"). The browser sets the content
  // type with its boundary, so it is not set here.
  async function upload(path, blob, filename, retried = false) {
    const body = new FormData();
    body.append('file', blob, filename);
    const r = await fetch(API + path, { method: 'POST', body, headers: { Authorization: 'Bearer ' + (await getToken()) } });
    if (r.status === 401 && !retried) { tokenCache = { value: null, expires: 0 }; return upload(path, blob, filename, true); }
    const text = await r.text();
    if (!r.ok) throw new Error(`POST ${path} -> ${r.status}: ${text}`);
    try { return text ? JSON.parse(text) : null; } catch { return text; }
  }
  // A file of 3CX (such as the FileLink of an audio file), with the token of the session
  async function fetchFile(link) {
    const r = await fetch(link, { credentials: 'include', headers: { Authorization: 'Bearer ' + (await getToken()) } });
    if (!r.ok) throw new Error(`GET ${link} -> ${r.status}: ${(await r.text()).slice(0, 200)}`);
    return r.blob();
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
  const collator = new Intl.Collator(undefined, { numeric: true });
  const cmp = (a, b) => collator.compare(String(a), String(b));
  const clone = (o) => (o == null ? o : JSON.parse(JSON.stringify(o)));
  const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
  // The first items of a list, for a line of text
  const few = (list, n = 10) => list.slice(0, n).join(', ') + (list.length > n ? ', …' : '');
  const refs = (root) => (name) => root.querySelector(`[data-r="${name}"]`);
  // <option>s from [value, text] pairs, with an optional first one that has no value
  const options = (pairs, first) => (first == null ? '' : `<option value="">${esc(first)}</option>`) +
    pairs.map(([v, t]) => `<option value="${esc(v)}">${esc(t)}</option>`).join('');
  const deptNames = (x) => x.depts.map((d) => d.name).join(', ');
  const deptOptions = (list) => options([...new Map(list.flatMap((x) => x.depts).map((d) => [d.id, d.name]))].sort((a, b) => cmp(a[1], b[1])), 'All departments');
  const onlineDot = (online) => (typeof online === 'boolean' ? `<span class="tx-dot ${online ? 'on' : ''}" title="${online ? 'Online' : 'Offline'}"></span>` : '');

  function download(filename, text, type = 'application/json') {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([text], { type }));
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
  }

  const csvCell = (v) => (/[",;\r\n]/.test(String(v ?? '')) ? `"${String(v).replace(/"/g, '""')}"` : String(v ?? ''));
  // With a byte order mark, so Excel reads the accents right
  const downloadCsv = (filename, rows) => download(filename, '\ufeff' + rows.map((r) => r.map(csvCell).join(',')).join('\r\n'), 'text/csv');
  const today = () => { const t = new Date(); return `${t.getFullYear()}-${pad(t.getMonth() + 1)}-${pad(t.getDate())}`; };
  const clock = (t) => `${pad(t.getHours())}:${pad(t.getMinutes())}`;
  const saveJson = (filename, o) => download(filename, JSON.stringify(o, null, 2));

  async function copyText(text) {
    try { await navigator.clipboard.writeText(text); return true; } catch { /* no permission, or an old browser */ }
    const el = document.createElement('textarea');
    el.value = text;
    document.getElementById('tx-modal').append(el);
    el.select();
    let ok = false;
    try { ok = document.execCommand('copy'); } catch { /* not supported */ }
    el.remove();
    return ok;
  }

  // The errors of api() read "PATCH /Users(5) -> 400: {...}". This makes a sentence of one, with 3CX's own reason
  const STATUS_TEXT = { 400: '3CX refused it', 401: 'you are no longer logged in', 403: 'you have no permission for this', 404: 'not found in 3CX',
    409: '3CX reports a conflict', 429: 'too many requests', 500: '3CX had an internal error' };
  function errorText(e) {
    const raw = String(e?.message ?? e), m = / -> (\d{3})(?:: ?([\s\S]*))?$/.exec(raw);
    if (!m) return raw;
    let why = '';
    try {
      const j = JSON.parse(m[2]), err = j.error ?? j;
      why = typeof err === 'string' ? err : [err.message, ...(err.details || []).map((d) => [d.target, d.message].filter(Boolean).join(': '))].filter(Boolean).join(' · ');
    } catch { why = String(m[2] || '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 300); }
    return `${STATUS_TEXT[m[1]] || (Number(m[1]) >= 500 ? '3CX did not answer' : '3CX refused it')} (${m[1]})${why ? ': ' + why : ''}`;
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
    table: '<rect x="3" y="3" width="18" height="18" rx="2" ry="2"/><line x1="3" y1="9" x2="21" y2="9"/><line x1="3" y1="15" x2="21" y2="15"/><line x1="9" y1="9" x2="9" y2="21"/>',
    shuffle: '<polyline points="16 3 21 3 21 8"/><line x1="4" y1="20" x2="21" y2="3"/><polyline points="21 16 21 21 16 21"/><line x1="15" y1="15" x2="21" y2="21"/><line x1="4" y1="4" x2="9" y2="9"/>',
    target: '<circle cx="12" cy="12" r="10"/><circle cx="12" cy="12" r="6"/><circle cx="12" cy="12" r="2"/>',
    layers: '<polygon points="12 2 2 7 12 12 22 7 12 2"/><polyline points="2 17 12 22 22 17"/><polyline points="2 12 12 17 22 12"/>',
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
    #tx-modal{position:relative;background:var(--tx-bg);color:var(--tx-fg);width:min(1480px,96vw);height:min(920px,92vh);border-radius:10px;box-shadow:var(--tx-shadow);display:flex;flex-direction:column;overflow:hidden}
    #tx-modal header{display:flex;align-items:center;gap:10px;padding:12px 18px;background:var(--tx-accent);color:var(--tx-accent-fg);flex:none}
    #tx-modal header h2{margin:0;font-size:16px;font-weight:600;flex:1;color:inherit}
    #tx-modal header button{background:rgba(255,255,255,.18);border:1px solid rgba(255,255,255,.35);color:#fff;border-radius:5px;padding:4px 10px;cursor:pointer;font-size:12px}
    #tx-modal header button:hover{background:rgba(255,255,255,.3)}
    #tx-modal header #tx-close{background:none;border:0;font-size:22px;line-height:1;padding:0 4px}
    #tx-body{flex:1;display:flex;flex-direction:column;min-height:0}

    /* Home */
    #tx-modal.home{width:min(1000px,94vw);height:auto;max-height:92vh}
    .tx-find{padding:14px 22px 4px;flex:none}
    #tx-overlay .tx-find input{width:100%;height:38px;font-size:14px;padding:8px 12px}
    .tx-home{padding:0 10px 14px;overflow:auto;display:grid;grid-template-columns:repeat(auto-fit,minmax(380px,1fr));gap:0 18px;align-items:start}
    .tx-home > .tx-empty{grid-column:1/-1}
    #tx-overlay .tx-home h4{margin:12px 12px 2px;font-size:11px;font-weight:700;letter-spacing:.06em;text-transform:uppercase;color:var(--tx-muted)}
    #tx-overlay .tx-item{display:flex;width:100%;gap:14px;align-items:center;text-align:left;padding:8px 12px;border:0;border-radius:6px;background:none;color:var(--tx-fg);cursor:pointer;font:14px/1.35 system-ui,sans-serif;margin:0}
    .tx-item > span{min-width:0}
    .tx-item small{display:block;font-size:12px;color:var(--tx-muted)}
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
    .tx-foot button{flex:none}
    #tx-overlay .tx-primary.tx-red{background:var(--tx-danger);border-color:var(--tx-danger)}
    #tx-overlay .tx-primary.tx-red:hover{background:var(--tx-danger)}

    /* Dialogs, and the preview of a change */
    .tx-layer{position:absolute;inset:0;z-index:20;background:var(--tx-backdrop);display:flex;align-items:center;justify-content:center;padding:24px}
    .tx-dialog{display:flex;flex-direction:column;width:min(520px,100%);max-height:100%;overflow:hidden;background:var(--tx-bg);border-radius:8px;box-shadow:var(--tx-shadow)}
    .tx-dialog.wide{width:min(1120px,100%)}
    #tx-overlay .tx-dialog h3{margin:0;padding:14px 18px;font-size:15px;border-bottom:1px solid var(--tx-border);flex:none}
    .tx-dbody{overflow:auto;min-height:0;padding:6px 0}
    .tx-dnote{padding:6px 18px;white-space:pre-line;overflow-wrap:anywhere}
    .tx-kv{display:grid;grid-template-columns:max-content minmax(0,1fr) max-content;gap:6px 14px;align-items:center;margin:0;padding:6px 18px}
    .tx-kv dt{color:var(--tx-muted)}
    .tx-kv dd{margin:0;white-space:pre-line;overflow-wrap:anywhere;user-select:text}
    .tx-kv > div{display:flex;gap:6px}
    #tx-overlay .tx-kv button.tx-b{padding:2px 10px;font-size:12px}
    .tx-preview{margin-top:6px;border-top:1px solid var(--tx-border)}
    .tx-list.tx-preview .tx-r > div{white-space:normal;overflow-wrap:anywhere}
    .tx-list.tx-preview .tx-r > div:first-child{padding-left:18px}
    .tx-list .tx-r:not(.tx-h) > div.tx-was{color:var(--tx-faint)}
    .tx-list .tx-r:not(.tx-h) > div.tx-new{color:var(--tx-new-fg);font-weight:600}

    /* Results of a run */
    .tx-results{flex:none;display:flex;flex-direction:column;max-height:38%;border-top:2px solid var(--tx-accent);background:var(--tx-bg)}
    .tx-rh{display:flex;gap:8px;align-items:center;flex-wrap:wrap;padding:8px 18px;flex:none}
    #tx-overlay .tx-rh button{padding:4px 10px;border:1px solid var(--tx-input-border);background:var(--tx-btn-bg);color:var(--tx-fg);border-radius:5px;cursor:pointer;font:12px system-ui,sans-serif}
    #tx-overlay .tx-rh button:hover{background:var(--tx-btn-hover)}
    .tx-rb{overflow:auto;min-height:0;padding:0 8px 8px}
    .tx-rl{display:grid;grid-template-columns:16px minmax(160px,1fr) minmax(200px,3fr);gap:10px;padding:4px 10px;border-radius:4px;overflow-wrap:anywhere}
    .tx-rl b{font-weight:600}
    .tx-rl.go{cursor:pointer}
    .tx-rl.go:hover{background:var(--tx-hover)}
    @keyframes tx-flash{0%,60%{box-shadow:inset 0 0 0 2px var(--tx-accent)}100%{box-shadow:inset 0 0 0 2px transparent}}
    .tx-list .tx-r.tx-flash{animation:tx-flash 2.5s}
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
    .tx-list .tx-go .tx-b{padding:2px 10px!important;font-size:12px!important}
    .tx-grp .tx-b{padding:2px 10px!important;font-size:12px!important;flex:none}
    .tx-list .tx-row.sel{background:var(--tx-on)}
    .tx-list .tx-row.add{background:var(--tx-add)}
    .tx-list .tx-row.del{background:var(--tx-del)}
    .tx-faint{color:var(--tx-faint)}
    #tx-overlay input[type=checkbox]{margin:0;width:16px;height:16px;position:static;opacity:1;appearance:auto;-webkit-appearance:checkbox;accent-color:var(--tx-accent);vertical-align:middle}
    .tx-list .tx-row input[type=checkbox]{pointer-events:none}
    .tx-empty{padding:20px;color:var(--tx-faint)}
    .tx-empty.tx-in{padding:6px 10px 6px 38px}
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

    /* Renumber: the steps of the import */
    .tx-steps{margin:0 0 8px 18px;padding:0}
    .tx-steps li{margin:6px 0}
    /* Edit users: cells to type in */
    .tx-list .tx-r > div.tx-ed{padding:2px 4px}
    .tx-cell{display:block;min-height:26px;padding:4px 6px;border-radius:3px;cursor:text;outline:none;overflow:hidden;text-overflow:ellipsis}
    .tx-cell.tx-cur,.tx-cell:focus{box-shadow:inset 0 0 0 2px var(--tx-accent)}
    #tx-overlay .tx-in{width:100%;height:28px!important;padding:2px 6px!important}
    /* A cell with a change that is not saved yet */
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
    .tx-grp .tx-gn.tx-fit{flex:0 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis}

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

    /* Lists wider than the window scroll sideways */
    .tx-list.tx-mw .tx-r{min-width:var(--minw)}
    .tx-dest{display:flex;gap:6px;align-items:center}
    .tx-places{flex-direction:column;flex-wrap:nowrap;gap:3px;max-height:220px;overflow:auto;padding:6px 8px;border:1px solid var(--tx-border);border-radius:5px;background:var(--tx-bg)}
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
  const ssGet = (k) => { try { return JSON.parse(sessionStorage.getItem(k)) || {}; } catch { return {}; } };
  const ssSet = (k, v) => { try { sessionStorage.setItem(k, JSON.stringify(v)); } catch { /* ignore */ } };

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
  // Dialogs: questions, and the preview of a change
  // =====================================================================
  // They open inside the window, over the tool. The tool can't be used until the dialog is closed, so what the
  // preview shows is what the run does.
  const dialogs = []; // the open dialogs, the last one on top: Escape closes only that one

  // buttons: [{ value, label, cls, focus }], or { gap } for space, or { run } to do something without closing. Resolves with
  // the value of the button that was clicked, null for Escape. wire(el, close) adds behaviour to what is in html.
  function openDialog({ title, html, buttons, cls = '', wire }) {
    return new Promise((resolve) => {
      const host = document.getElementById('tx-modal'), behind = [...host.children].filter((x) => !x.matches('.tx-layer')), focus = document.activeElement;
      const el = document.createElement('div');
      el.className = 'tx-layer';
      el.innerHTML = `<div class="tx-dialog ${cls}" role="dialog" aria-modal="true" aria-label="${esc(title)}"><h3>${esc(title)}</h3>
        <div class="tx-dbody">${html}</div>
        <div class="tx-foot">${buttons.map((b, i) => (b.gap ? '<span class="sp"></span>' : `<button data-b="${i}" class="${b.cls || ''}"${b.focus ? ' autofocus' : ''}>${esc(b.label)}</button>`)).join('')}</div></div>`;
      const entry = { cancel: () => close(null) };
      function close(value) {
        const i = dialogs.indexOf(entry);
        if (i < 0) return;
        dialogs.splice(i, 1);
        el.remove();
        if (!dialogs.length) behind.forEach((x) => x.removeAttribute('inert'));
        focus?.focus?.();
        resolve(value);
      }
      el.addEventListener('click', (e) => {
        const b = buttons[e.target.closest('[data-b]')?.dataset.b];
        if (!b) return;
        if (b.run) b.run(e.target.closest('[data-b]')); else close(b.value);
      });
      dialogs.push(entry);
      behind.forEach((x) => x.setAttribute('inert', ''));
      host.append(el);
      wire?.(el, close);
      (el.querySelector('[autofocus]') || el.querySelector('.tx-foot .tx-primary') || el.querySelector('.tx-foot button'))?.focus();
    });
  }
  const paragraphs = (text) => `<div class="tx-dnote">${esc(text)}</div>`;
  // A question with two answers: true or false
  const ask = async (title, text, yes = 'Continue', no = 'Cancel') =>
    (await openDialog({ title, html: paragraphs(text), buttons: [{ gap: true }, { label: no, value: false }, { label: yes, value: true, cls: 'tx-primary' }] })) === true;
  const tell = (title, text = '') => openDialog({ title, html: text ? paragraphs(text) : '', buttons: [{ gap: true }, { label: 'OK', value: true, cls: 'tx-primary' }] });

  // The preview of a bulk change, before anything is written: every change on its own line, not cut off, and to save
  // as CSV. head: column titles ("Now" and "New" get their own colours); rows: the cells of each line; warn: things to
  // know before going on. Resolves true when the user goes on.
  const PREVIEW_MAX = 2000; // more lines than this only slow the browser down; the CSV has them all
  async function preview({ title, note = '', warn = [], head, rows, action, danger = false, file = 'changes', widths }) {
    const cls = head.map((h) => (h === 'Now' ? 'tx-was' : h === 'New' ? 'tx-new' : ''));
    const line = (r) => `<div class="tx-r">${r.map((c, i) => `<div class="${cls[i]}" title="${esc(c)}">${esc(c)}</div>`).join('')}</div>`;
    const html = (note ? paragraphs(note) : '') + warn.filter(Boolean).map((w) => `<div class="tx-dnote tx-warn">⚠ ${esc(w)}</div>`).join('') +
      `<div class="tx-list tx-preview" style="--cols:${widths || `repeat(${head.length},minmax(110px,1fr))`}"><div class="tx-r tx-h">${head.map((h) => `<div>${esc(h)}</div>`).join('')}</div>
        ${rows.slice(0, PREVIEW_MAX).map(line).join('')}${rows.length > PREVIEW_MAX ? `<div class="tx-empty">…and ${rows.length - PREVIEW_MAX} more. Export CSV has them all.</div>` : ''}</div>`;
    return (await openDialog({
      title, html, cls: 'wide',
      buttons: [{ label: 'Export CSV', run: () => downloadCsv(`3cx-${file}-${today()}.csv`, [head, ...rows]) }, { gap: true },
        { label: 'Cancel', value: false, focus: danger }, { label: action, value: true, cls: danger ? 'tx-primary tx-red' : 'tx-primary' }],
    })) === true;
  }

  // =====================================================================
  // Undo: the last run of each tool
  // =====================================================================
  // A run keeps, per item it changed, what 3CX had before and how to put that back. It is kept in memory only, until
  // the page is reloaded or the tool makes its next change: the old values can hold personal data.
  const lastRuns = new Map(); // tool id -> { title, at, items: [{ key, label, rows: [[what, now, back to]], fn }] }

  const patchOf = (id, fields) => ({ method: 'PATCH', body: JSON.stringify({ ...(id == null ? {} : { Id: id }), ...fields }) });

  // Something of which fields are written: read() returns them as 3CX has them now, write(fields) writes some of them, always
  // right after a read. This one is an entity; query holds the $select and $expand of the fields.
  const entityFields = (path, id, query) => ({ read: async () => stripOdata(await api(path + query)), write: (fields) => api(path, patchOf(id, fields)) });

  // Write fields: read what 3CX has, write, read again and compare. The old values go into undo, a record from kit.batch.
  // rows: the lines of the undo preview; name(field): what to call it; same(a, b, field): compares values; was: the old
  // values, if the caller just read them. Returns the result for the item.
  async function writeFields({ undo, key, label, rows, target, sent, was, name = (k) => k, same = covers }) {
    const missing = (got) => Object.keys(sent).filter((k) => !same(sent[k], got[k], k));
    const before = was || await target.read();
    if (!missing(before).length) return { text: '3CX already had this' };
    await target.write(sent);
    undo.add({ key, label, rows, fn: putBack(target, before, sent, name, same) });
    const lost = missing(await target.read());
    return lost.length ? { state: 'warn', text: `3CX did not take over: ${lost.map(name).join(', ')}` } : {};
  }

  // Undo of that: only the fields that still have what the run wrote. What was changed in 3CX after the run stays.
  const putBack = (target, before, sent, name = (k) => k, same = covers) => async () => {
    const now = await target.read(), all = Object.keys(sent), ours = all.filter((k) => same(sent[k], now[k], k));
    if (!ours.length) throw new Error('changed in 3CX after this run, so it is left as it is');
    const back = Object.fromEntries(ours.map((k) => [k, before[k] ?? null]));
    await target.write(back);
    const after = await target.read(), lost = ours.filter((k) => !same(back[k], after[k], k));
    if (lost.length) throw new Error(`3CX did not put back: ${lost.map(name).join(', ')}`);
    return ours.length < all.length ? `left as it is, because it was changed in 3CX after this run: ${all.filter((k) => !ours.includes(k)).map(name).join(', ')}` : '';
  };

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
          `${line ? `<div style="grid-column:${line}/-1">${g.cell.html}</div>` : ''}</div>` +
          (open ? g.rows.map(rowHtml).join('') || `<div class="tx-empty tx-in">${esc(g.empty || 'Nothing here.')}</div>` : '');
      };
      const L = kit.L = {
        cols, minWidth, shown: [], // shown: the rows on screen, in order
        // rows: those the filters leave; count: how many there are without filters. inGroups: [{ key, html, rows, empty, cell }],
        // to show the rows under a header that folds; cell: { id, html } is what the header has from the column with that id on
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
      raw: stripOdata(u),
      // Departments the user has a role in (not those an admin only looks into)
      ownDepts: (u.Groups || []).filter((g) => g.Rights?.RoleName !== 'observers' && !isHiddenDept(g.Name)).length,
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

  function mountMembers(root, ctx) {
    const kit = toolKit(root, ctx, {
      ticks: true, filters: ['search', 'dept', 'phone', 'reg', 'filter'],
      top: `<label>Type
          <select data-r="type"><option value="queue">Queue</option><option value="ringgroup">Ring group</option></select>
        </label>
        <label><span data-r="grouplabel">Queue</span><select data-r="group" class="tx-wide"><option value="">Loading...</option></select></label>
        ${SEARCH_FILTER('1xx, john, support')}${DEPT_FILTER}
        <label>Phone
          <select data-r="phone"><option value="">Any</option><option value="yes">Has phone</option><option value="no">No phone</option></select>
        </label>
        <label>Registered
          <select data-r="reg"><option value="">Any</option><option value="yes">Registered</option><option value="no">Not registered</option></select>
        </label>
        ${SHOW_FILTER(['nonmembers', 'Not selected only'], ['changed', 'Changes only'])}`,
      tools: '<button data-r="revert" title="Back to the members 3CX has now">Discard changes</button>',
      foot: '<button data-r="save" class="tx-primary">Save</button>',
      render: () => render(), load, dirty: () => changes() > 0,
      buttons: () => { $('save').disabled = $('revert').disabled = !changes(); },
    });
    const { $, status } = kit;
    const T = () => MEMBER_TYPES[$('type').value];

    let users = [], groups = [], feats = {};
    let original = new Set(), selected = new Set(); // numbers: the members 3CX has, and those that are ticked
    let shownGroup = '', shownType = 'queue';

    const curGroup = () => groups.find((g) => String(g.Id) === $('group').value);
    const diff = () => ({ add: [...selected].filter((n) => !original.has(n)), del: [...original].filter((n) => !selected.has(n)) });
    const changes = () => { const { add, del } = diff(); return add.length + del.length; };
    const mark = (u) => { const s = selected.has(u.Number), o = original.has(u.Number); return s && !o ? 'add' : !s && o ? 'remove' : o ? 'member' : ''; };

    const L = kit.list({
      selected: () => selected, key: (u) => u.Number, empty: 'No users match the filters.', csv: 'members',
      rowClass: (u) => ({ add: 'add', remove: 'del' }[mark(u)] || ''),
      extra: () => { const { add, del } = diff(); return ` · +${add.length} / −${del.length}`; },
      cols: [
        { id: 'Number', label: 'Number', w: '100px', val: (u) => u.Number,
          html: (u) => `${feats.reg ? `<span class="tx-dot ${u.reg ? 'on' : ''}" title="${u.reg ? 'Registered' : 'Not registered'}"></span>` : ''}<b>${esc(u.Number)}</b>` },
        { id: 'Name', label: 'Name', w: 'minmax(150px,1.2fr)', val: (u) => u.name },
        { id: 'Dept', label: 'Department', w: 'minmax(130px,1fr)', val: deptNames },
        { id: 'Phone', label: 'Phone', w: 'minmax(110px,.9fr)', val: (u) => u.phones.join(', '), cls: () => 'tx-faint' },
        { id: 'Email', label: 'E-mail', w: 'minmax(160px,1.2fr)', val: (u) => u.email, cls: () => 'tx-faint' },
        { id: 'Status', label: 'Status', w: '110px', val: mark,
          html: (u) => ({ add: '<span class="tx-badge new">+ add</span>', remove: '<span class="tx-badge rem">− remove</span>', member: '<span class="tx-badge">member</span>' }[mark(u)] || '') },
      ],
    });

    async function loadUsers() {
      status('Loading users...');
      const res = await loadUserList(USERS_MEMBERS);
      ({ users, feats } = res);
      kit.fill('dept', options(res.depts.map((d) => [d.id, d.name]), 'All departments'));
      kit.able('dept', feats.depts);
      kit.able('phone', feats.phones);
      kit.able('reg', feats.reg);
    }

    // pick(group): the one to show; keep: the changes to mark again, where 3CX does not have them yet
    async function loadGroups(pick = () => false, keep = null) {
      const t = T();
      $('grouplabel').textContent = t.label;
      status(`Loading ${t.plural}...`);
      const list = await firstWorking(groupQueries(t.entity, t.field, t.fields));
      if (T() !== t) return; // type was switched again while loading
      groups = list;
      $('group').innerHTML = options(groups.map((g) => [g.Id, `${g.Number} – ${g.Name} (${(g[t.field] || []).length})`])) || `<option value="">No ${t.plural} found</option>`;
      const g = groups.find(pick);
      if (g) $('group').value = String(g.Id);
      setGroup();
      if (keep && String(curGroup()?.Id) === keep.id) {
        keep.add.forEach((n) => selected.add(n));
        keep.del.forEach((n) => selected.delete(n));
        render();
      }
      status(`${plural(groups.length, t.label.toLowerCase())}, ${plural(users.length, 'user')}. Tick the users that should be in it.`);
    }

    function setGroup() {
      original = new Set((curGroup()?.[T().field] || []).map((m) => String(m.Number)));
      selected = new Set(original);
      shownGroup = $('group').value;
      shownType = $('type').value;
      if (shownGroup) kit.store({ group: { type: shownType, id: shownGroup } });
      render();
    }

    // The changes that are not saved stay (when a save failed); fresh: drop them
    async function load(fresh = false) {
      const was = $('group').value, keep = fresh ? null : { id: was, ...diff() };
      try {
        await loadUsers();
        await loadGroups((g) => String(g.Id) === was, keep);
        return '';
      } catch (e) {
        status('Error: ' + errorText(e));
        return errorText(e);
      }
    }

    function render() {
      const match = kit.matcher($('search').value);
      const f = $('filter').value, dept = $('dept').value, phone = $('phone').value, reg = $('reg').value;
      L.draw(users.filter((u) => {
        if (!match(u.Number, () => [u.Number, u.name, u.email, deptNames(u)].join(' '))) return false;
        if (dept && !u.depts.some((d) => d.id === dept)) return false;
        if (phone && !!u.phones.length !== (phone === 'yes')) return false;
        if (reg && u.reg !== (reg === 'yes')) return false;
        const s = selected.has(u.Number);
        return f === 'sel' ? s : f === 'nonmembers' ? !s : f === 'changed' ? s !== original.has(u.Number) : true;
      }), users.length);
    }

    $('revert').onclick = () => { selected = new Set(original); render(); };
    // On cancel the dropdown goes back, so Save can never apply these changes to another group
    $('group').onchange = async () => {
      if (!(await kit.discardOk())) { $('group').value = shownGroup; return; }
      kit.hideResults();
      setGroup();
    };
    const switchType = async (pick) => {
      groups = []; // nothing can be saved until the new list is in
      $('group').innerHTML = '<option value="">Loading...</option>';
      setGroup();
      try { await loadGroups(pick); } catch (e) { status('Error: ' + errorText(e)); }
    };
    $('type').onchange = async () => {
      if (!(await kit.discardOk())) { $('type').value = shownType; return; }
      kit.hideResults();
      switchType();
    };

    $('save').onclick = async () => {
      const t = T(), g = curGroup(), { add, del } = diff();
      if (!g || !changes()) return;
      const name = (n) => users.find((u) => u.Number === n)?.name || '';
      const by = (list) => list.sort(cmp);
      const lines = [...by(add).map((n) => [n, name(n), '', 'member']), ...by(del).map((n) => [n, name(n), 'member', 'removed'])];
      if (!(await preview({
        title: `${t.label} ${g.Number} – ${g.Name}`, note: `${plural(add.length, 'user')} to add, ${del.length} to remove.`,
        head: ['Number', 'Name', 'Now', 'New'], rows: lines, action: 'Save', file: 'members',
      }))) return;
      await kit.batch({
        title: `Members of ${t.label.toLowerCase()} ${g.Number}`, items: [g], noun: t.label.toLowerCase(), label: (x) => `${t.label} ${x.Number} ${x.Name}: +${add.length} / −${del.length}`,
        fn: async (x, undo) => {
          const before = await readMembers(t, x.Id);
          await writeMembers(t, x.Id, membersWith(t, before, add, del));
          undo.add({ label: `${t.label} ${x.Number} ${x.Name}`, rows: lines.map(([n, who, was, now]) => [`${n} ${who}`, now, was || 'removed']), fn: undoMembers(t, x.Id, before, add, del) });
          const now = new Set((await readMembers(t, x.Id)).map((m) => String(m.Number)));
          const wrong = [...add.filter((n) => !now.has(n)).map((n) => `${n} is not in it`), ...del.filter((n) => now.has(n)).map((n) => `${n} is still in it`)];
          return wrong.length ? { state: 'warn', text: wrong.join(', ') } : {};
        },
      });
    };

    // The group from a link, or the last one of this browser tab
    const start = ctx.params?.group || kit.stored('group');
    if (start?.type === 'ringgroup') $('type').value = 'ringgroup';
    (async () => {
      try {
        await loadUsers();
        await loadGroups((g) => (start?.number ? String(g.Number) === start.number : String(g.Id) === start?.id));
      } catch (e) { status('Error: ' + errorText(e)); }
    })();
    return kit.handle();
  }

  // --- The members of one queue or ring group (t: a MEMBER_TYPES entry) ---
  const readMembers = async (t, id) => stripOdata(await api(`/${t.entity}(${id})?$select=Id&$expand=${t.field}`))[t.field] || [];
  const writeMembers = (t, id, list) => api(`/${t.entity}(${id})`, patchOf(id, { [t.field]: list }));
  // Existing members keep their place and settings, new ones come last with the defaults
  const membersWith = (t, list, add, del) => {
    const out = new Set(del), have = new Set(list.map((m) => String(m.Number)));
    return list.filter((m) => !out.has(String(m.Number))).map(t.clean).concat(add.filter((n) => !have.has(n)).map(t.make));
  };
  // Back to the list as it was, in its order; when the members were changed after that, only add and del are turned around
  const undoMembers = (t, id, before, add, del) => async () => {
    const numbers = (list) => list.map((m) => String(m.Number)), had = numbers(before);
    const now = await readMembers(t, id), untouched = numbers(now).join() === numbers(membersWith(t, before, add, del)).join();
    const lost = before.filter((m) => del.includes(String(m.Number)) && !numbers(now).includes(String(m.Number)));
    await writeMembers(t, id, untouched ? before.map(t.clean) : [...membersWith(t, now, [], add.filter((n) => !had.includes(n))), ...lost.map(t.clean)]);
    return untouched ? '' : 'the members were changed again in 3CX after this run; only this run was turned back';
  };

  // =====================================================================
  // Outbound rules: shared helpers
  // =====================================================================
  const ROUTE_SLOTS = 5;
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

  // Emergency numbers (System › Emergency in the console) are outbound rules too, with EmergencyRule set; Prefix is the
  // number, such as 112. 3CX checks them before the outbound rules, from the top: the first one with the number that is
  // for the caller (its extension or department; neither = everyone) is used, so a rule for everyone belongs at the bottom.
  // How to write them comes from a customer's working XAPI calls (3CX forum, thread 135770, January 2026): POST
  // OutboundRules with EmergencyRule true and NumberLengthRanges the length of the number; Priority must be unique (else
  // 400), and the extensions may not overlap those of another emergency rule.
  const RULE_FIELDS = 'Id,Name,Prefix,Priority,NumberLengthRanges,DNRanges,GroupIds,GroupNames,Routes';
  const EMERGENCY_QUERIES = [`?$select=${RULE_FIELDS}&$orderby=Priority`, '']
    .map((x) => '/OutboundRules/Pbx.GetEmergencyOutboundRules()' + x);
  const loadEmergency = async () => (await firstWorking(EMERGENCY_QUERIES)).map((r) => ({ ...stripOdata(r), EmergencyRule: true })).sort(byPrio);
  const forEveryone = (r) => !r.DNRanges?.length && !r.GroupIds?.length;
  const sameNumber = (a, b) => String(a.Prefix ?? '').trim() === String(b.Prefix ?? '').trim();
  const isEmergencyNumber = (v) => /^[0-9*#]+$/.test(String(v ?? '').trim());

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

  // =====================================================================
  // Tool: Outbound rule tester (simulation only, never places a call)
  // =====================================================================
  const inRanges = (value, ranges) => ranges.some(([a, b]) => Number(value) >= Number(a) && Number(value) <= Number(b));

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

  function mountTester(root, ctx) {
    const kit = toolKit(root, ctx, {
      filters: ['num', 'ext', 'dept'],
      top: `<label>Dialed number<input data-r="num" placeholder="0612345678, 0031201234567" style="width:320px"></label>
        <label>From extension<input data-r="ext" list="tx-ext-list" placeholder="e.g. 101" style="width:190px" autocomplete="off"><datalist id="tx-ext-list" data-r="extlist"></datalist></label>
        <label>Department<select data-r="dept"><option value="">From extension</option></select></label>
        <button data-r="move" class="tx-b" style="display:none"></button>`,
      render: () => run(), load, buttons: () => { $('csv').disabled = !tested.length; $('csv').title = tested.length ? '' : 'Enter a number first'; },
    });
    const { $, status } = kit;
    let data = { rules: [], depts: [], trunks: [] };
    let users = [];     // everything that can call out: users and system extensions
    let emergency = [];
    let emergencyLoaded = false;
    let ready = false;
    let tested = [];    // the rows of the CSV: one per number and route

    async function load() {
      ready = false;
      status('Loading rules and users...');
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
        $('extlist').innerHTML = users.map((u) => `<option value="${esc(u.Number)}">${esc(u.name)}${u.kind ? ` (${u.kind})` : ''}</option>`).join('');
        kit.fill('dept', options(data.depts.map((d) => [d.id, d.name]), 'From extension'));
        ready = true;
        status('Simulation, no call is placed. The trunk template or provider can still change the caller ID.' + notes.map((n) => ' ' + n).join(''));
        run();
        return '';
      } catch (e) {
        status('Error: ' + errorText(e));
        return errorText(e);
      }
    }

    // What one route does with a number: digits sent, caller ID and where that comes from
    function routeInfo(x, num, ext, user) {
      const trunk = data.trunks.find((t) => t.id === x.TrunkId && !t.ruleOnly);
      const { sources, used } = callerIdOf(x, ext, user, trunk);
      const callerId = !used ? '<span class="tx-no">none set</span>'
        : used.value === null ? `<span class="tx-muted">depends on ${used.from}</span>`
        : `<b>${esc(used.value)}</b> <span class="tx-muted">from ${used.from}</span>`;
      return { trunk, sources, used, callerId, name: esc(trunkName(x, data.trunks)),
        dials: (x.Prepend || '') + num.slice(Number(x.StripDigits) || 0) + (x.Append || '') };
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
          <div class="tx-wrap"><code>${esc(dials)}</code></div><div class="tx-wrap">${callerId}</div>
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
      const who = ext && (user ? `${ext} ${user.name}${user.kind ? ` (${user.kind})` : ''}` : `${ext} (unknown extension, tested without department)`);
      const from = [who, picked ? `tested in ${pickedName}` : user && currentNames].filter(Boolean).join(', ');
      const ruleLabel = (t) => (!t ? 'no matching rule' : t.emergency ? `emergency rule: ${t.r.Name || t.r.Prefix}` : `rule ${data.rules.indexOf(t.r) + 1}: ${t.r.Name}`);

      const testAll = (num, ids) => [
        ...emergency.map((r) => testRule(r, num, ext, ids, data.depts, true)),
        ...data.rules.map((r) => testRule(r, num, ext, ids, data.depts))];

      tested = [];
      if (!nums.length) {
        kit.sync();
        $('list').innerHTML = `<section class="tx-res"><h3>Enter a number to see which rule 3CX would use.</h3>${ruleList(testAll('', deptIds), null, '', ext, user)}</section>`;
        return;
      }
      $('list').innerHTML = nums.map((num) => {
        const all = testAll(num, deptIds);
        const hit = all.find((t) => t.match);
        const routes = (hit?.r.Routes || []).filter(routeSet);
        for (const x of routes.length ? routes : [null]) {
          const { used, dials } = x ? routeInfo(x, num, ext, user) : {};
          tested.push([num, ext, picked ? pickedName : user ? currentNames : '', hit ? hit.r.Name : 'no matching rule', x ? trunkName(x, data.trunks) : '', dials ?? '', used?.value ?? '', used?.from ?? '']);
        }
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
      kit.sync();
    }

    // --- Move the user to the picked department, keeping the role ---
    $('move').onclick = async () => {
      const user = users.find((u) => u.Number === $('ext').value.trim()), target = data.depts.find((d) => d.id === Number($('dept').value));
      if (!user || user.kind || !target || kit.busy) return;
      const who = `${user.Number} ${user.name}`;
      let now;
      try { now = await readUserDept(user.Number); } catch (e) { return status(`Error: ${errorText(e)}\nNothing was changed.`); }
      if (now.shown.length > 1) return status(`${who} has a role in several departments. Change this in 3CX itself. Nothing was changed.`);
      if (!now.role) return status(`The role of ${who} could not be read. Nothing was changed.`);
      if (!(await preview({
        title: `Move ${who} to ${target.name}`, note: 'This changes the user in 3CX. Office hours, holidays and what the user can see may change with it.',
        head: ['User', 'What', 'Now', 'New'], rows: [[who, 'Department', now.shown[0].Name, target.name], [who, 'Role', now.role, `${now.role} (stays the same)`]], action: 'Move', file: 'move-user',
      }))) return;
      const typed = { num: $('num').value, ext: $('ext').value };
      await kit.batch({
        title: `Move ${who}`, items: [user], noun: 'user', verb: 'Moving', done: `now in ${target.name}`, label: () => who,
        fn: async (u, undo) => {
          const { from, role, problem } = await moveUserDept(u.Number, target.id);
          undo.add({ label: who, rows: [['Department', target.name, from.name]], fn: undoMoveDept(u.Number, from.id, target.id) });
          return problem ? { state: 'warn', text: problem } : { text: `role ${role}` };
        },
        after: ([r]) => { if (r.state === 'ok') kit.setFilters(typed); },
      });
    };
    $('csv').onclick = () => downloadCsv(`3cx-rule-test-${today()}.csv`, [['Number', 'From', 'Department', 'Rule', 'Trunk', 'Dials', 'Caller ID', 'Caller ID from'], ...tested]);

    load();
    return kit.handle();
  }

  // =====================================================================
  // Tool: User memberships (which queues / ring groups is a user in) + queue login/logout
  // =====================================================================
  let queueFeed = null; // the connection of the open tool (see openQueueFeed); Undo uses it too

  // Log a user in to or out of one queue, and wait until the live status shows it
  async function switchQueue(queueId, userId, on) {
    if (!queueFeed || queueFeed.closed) throw new Error('no live connection to the queue: click Reload first');
    const done = () => queueFeed?.state.get(queueId)?.get(userId) === on;
    await queueFeed.send(pbRequest(132, [8, ...pbVarint(queueId), 16, ...pbVarint(userId), 24, on ? 1 : 0]));
    if (!(await queueFeed.waitFor(done, 5000))) throw new Error('3CX did not confirm the change');
  }
  const queueStatusOf = (id) => entityFields(`/Users(${id})`, id, '?$select=Id,QueueStatus');

  function mountMemberships(root, ctx) {
    const kit = toolKit(root, ctx, {
      ticks: true, filters: ['search', 'dept', 'group', 'qs', 'filter'],
      top: `${SEARCH_FILTER('number, name, group')}${DEPT_FILTER}
        <label>Member of<select data-r="group" style="max-width:260px"><option value="">Anything</option></select></label>
        <label>Queue status<select data-r="qs"><option value="">Any</option><option value="LoggedIn">Logged in</option><option value="LoggedOut">Logged out</option></select></label>
        ${SHOW_FILTER()}`,
      tools: `<button data-r="login">Log in to all queues</button><button data-r="logout">Log out of all queues</button>
        <span class="tx-sep"></span><button data-r="qin">Log in to queue</button><button data-r="qout">Log out of queue</button>`,
      render: () => render(), load, buttons: () => buttons(),
    });
    const { $, status } = kit;
    let users = [], queueList = [], hasStatus = false;
    const selected = new Set();
    // Login status per queue, from the web client connection
    let connecting = null, feedError = '', renderTimer = null;
    const live = () => (queueFeed && !queueFeed.closed ? queueFeed : null);

    // One connection at a time; kept open while the tool is open, so the status stays live
    function connectFeed() {
      if (live()) return Promise.resolve();
      connecting ||= openQueueFeed({
        onChange: () => { if (!renderTimer) renderTimer = setTimeout(() => { renderTimer = null; render(); }, 150); },
        onClose: () => { feedError = 'The live status per queue stopped. Click Reload to reconnect.'; render(); if (!kit.busy) status(feedError); },
      }).then((f) => {
        if (kit.closed) return f.close();
        queueFeed = f;
        feedError = '';
      }, (e) => { queueFeed = null; feedError = 'Status per queue not available: ' + e.message; })
        .finally(() => { connecting = null; });
      return connecting;
    }

    // true = logged in to this queue, false = logged out, null = unknown. A user who is logged out of all queues
    // (QueueStatus) takes no calls from any queue, whatever the queue itself says.
    function inQueue(u, id) {
      const on = queueFeed?.state.get(id)?.get(u.id);
      return on === undefined ? null : on && u.queueStatus !== 'LoggedOut';
    }

    function feedSummary() {
      if (!queueFeed) return feedError || 'Loading the status per queue...';
      const known = queueList.filter((g) => queueFeed.state.has(g.Id)).length;
      return `Status per queue (live) for ${known} of ${plural(queueList.length, 'queue')}` +
        (known < queueList.length ? '. You only see the status of queues you are an agent or manager of.' : '.');
    }

    // A queue with a live status can be clicked: it logs the user in to or out of that queue only
    const queueTag = (u, g) => {
      const on = inQueue(u, g.id), name = `${esc(g.num)} ${esc(g.name)}`;
      if (on === null) return `<span class="tx-tag" title="No live status: you are not an agent or manager of this queue">${name}</span>`;
      const set = queueFeed.state.get(g.id).get(u.id); // the queue's own setting, without the overall status
      const why = on ? 'Logged in to this queue' : !set ? 'Logged out of this queue' : 'Logged out of all queues (this queue itself is on)';
      const click = !live() || kit.busy ? '' : set ? ' Click to log out of this queue.' : ' Click to log in to this queue.';
      return `<span class="tx-tag" ${click ? `data-q="${esc(g.id)}"` : ''} title="${why}.${click}"><span class="tx-dot ${on ? 'on' : ''}"></span>${name}</span>`;
    };
    const names = (list) => list.map((g) => `${g.num} ${g.name}`).join(', ');
    const none = '<span class="tx-faint">–</span>';
    const L = kit.list({
      selected: () => selected, key: (u) => u.Number, empty: 'No users match the filters.',
      cols: [
        { id: 'Number', label: 'Number', w: '80px', val: (u) => u.Number, html: (u) => `<b>${esc(u.Number)}</b>` },
        { id: 'Name', label: 'Name', w: 'minmax(140px,1fr)', val: (u) => u.name },
        { id: 'Dept', label: 'Department', w: 'minmax(110px,.8fr)', val: deptNames },
        { id: 'Queues', label: 'Queues', w: 'minmax(200px,1.8fr)', wrap: true, val: (u) => names(u.queues), title: () => '', html: (u) => u.queues.map((g) => queueTag(u, g)).join('') || none },
        { id: 'Rings', label: 'Ring groups', w: 'minmax(180px,1.4fr)', wrap: true, val: (u) => names(u.rings), html: (u) => u.rings.map((g) => `<span class="tx-tag">${esc(g.num)} ${esc(g.name)}</span>`).join('') || none },
        { id: 'Status', label: 'Queue status', w: '115px', val: (u) => ({ LoggedIn: 'logged in', LoggedOut: 'logged out' }[u.queueStatus] || ''),
          html: (u) => ({ LoggedIn: '<span class="tx-badge new">logged in</span>', LoggedOut: '<span class="tx-badge off">logged out</span>' }[u.queueStatus] || '') },
      ],
      onClick: (e, u) => {
        const tag = e.target.closest('[data-q]'), g = tag && queueList.find((x) => String(x.Id) === tag.dataset.q);
        if (g) setQueueLogin(g, [u], !queueFeed?.state.get(g.Id)?.get(u.id));
        return !!g;
      },
    });

    async function load() {
      status('Loading users, queues and ring groups...');
      const feedReady = connectFeed(); // never rejects; the list does not wait for it
      try {
        const [list, queues, rings] = await Promise.all([
          loadUserList(USERS_MEMBERSHIPS),
          firstWorking(groupQueries('Queues', 'Agents', 'Number')),
          firstWorking(groupQueries('RingGroups', 'Members', 'Number')),
        ]);
        if (kit.closed) return '';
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
        const opts = (gs) => options(gs.map((g) => [g.Number, `${g.Number} ${g.Name}`]));
        kit.fill('dept', options(list.depts.map((d) => [d.id, d.name]), 'All departments'));
        kit.fill('group', `<option value="">Anything</option><option value="none">No queue or ring group</option>
          <optgroup label="Queues">${opts(queues)}</optgroup><optgroup label="Ring groups">${opts(rings)}</optgroup>`);
        for (const n of selected) if (!users.some((u) => u.Number === n)) selected.delete(n);
        const summary = () => `${plural(users.length, 'user')}, ${plural(queues.length, 'queue')}, ${plural(rings.length, 'ring group')}.` +
          (hasStatus ? '' : ' This 3CX version does not return a queue status, so login and logout are off.') + '\n' + feedSummary();
        const first = summary();
        render();
        status(first);
        feedReady.then(() => {
          if (kit.closed) return;
          render();
          if ($('status').textContent === first) status(summary());
        });
        return '';
      } catch (e) {
        status('Error: ' + errorText(e));
        return errorText(e);
      }
    }

    function render() {
      if (kit.closed) return;
      const match = kit.matcher($('search').value), dept = $('dept').value, group = $('group').value, qs = $('qs').value, f = $('filter').value;
      kit.able('qs', hasStatus || !!queueFeed);
      // With a queue picked under "Member of", the queue status filter looks at that queue only
      const q = queueFeed && queueList.find((g) => String(g.Number) === group), byQueue = q && queueFeed.state.has(q.Id) ? q.Id : null;
      L.draw(users.filter((u) => {
        const all = [...u.queues, ...u.rings];
        if (!match(u.Number, () => `${u.Number} ${u.name} ${names(all)}`)) return false;
        if (dept && !u.depts.some((d) => d.id === dept)) return false;
        if (group === 'none' ? all.length : group && !all.some((g) => g.num === group)) return false;
        if (f === 'sel' && !selected.has(u.Number)) return false;
        if (!qs) return true;
        return byQueue === null ? u.queueStatus === qs : inQueue(u, byQueue) === (qs === 'LoggedIn');
      }), users.length);
    }

    const pickedQueue = () => queueList.find((g) => String(g.Number) === $('group').value);
    function buttons() {
      for (const r of ['login', 'logout']) $(r).disabled = !selected.size || !hasStatus;
      // Log in to / out of one queue: the queue picked under "Member of", only with its live status
      const g = pickedQueue(), name = g ? `${g.Number} ${g.Name || ''}`.trim() : '';
      const why = !g ? 'Pick a queue under Member of first, or click a queue in the list.'
        : !live() ? feedError || 'Waiting for the live status per queue...'
        : !queueFeed.state.has(g.Id) ? `There is no live status for queue ${g.Number}: you are not an agent or manager of it.` : '';
      for (const [r, word] of [['qin', 'in to'], ['qout', 'out of']]) {
        $(r).textContent = g ? `Log ${word} ${g.Number}` : `Log ${word} queue`;
        $(r).title = why || `Log the selected users ${word} queue ${name}; their other queues stay as they are`;
        $(r).disabled = !!why || !selected.size;
      }
    }

    const person = (u) => `${u.Number} ${u.name}`.trim();
    // Log users in to or out of one queue, over the web client connection. picked: the users to change (the selection,
    // or the user whose queue was clicked).
    async function setQueueLogin(g, picked, on) {
      if (!g || !live() || !queueFeed.state.has(g.Id) || kit.busy) return;
      const word = on ? 'in to' : 'out of', name = `${g.Number} ${g.Name || ''}`.trim();
      const members = picked.filter((u) => u.queues.some((x) => x.id === g.Id));
      const todo = members.filter((u) => queueFeed.state.get(g.Id).get(u.id) !== on), skipped = picked.length - members.length;
      if (!todo.length) return tell('Nothing to do', `The selected users are already logged ${word} queue ${name}${skipped ? ' or are not in it.' : '.'}`);
      const stay = 'Their other queues stay as they are.';
      if (picked.length === 1) { if (!(await ask(`Log ${word} queue ${name}`, `Log ${person(todo[0])} ${word} queue ${name}? ${stay}`, `Log ${on ? 'in' : 'out'}`))) return; }
      else if (!(await preview({
        title: `Log ${plural(todo.length, 'user')} ${word} queue ${name}`, note: stay, warn: [skipped && `${plural(skipped, 'selected user')} not in this queue will be skipped.`],
        head: ['Number', 'Name', 'Now', 'New'], rows: todo.map((u) => [u.Number, u.name, `logged ${on ? 'out' : 'in'}`, `logged ${on ? 'in' : 'out'}`]), action: `Log ${on ? 'in' : 'out'}`, file: 'queue-login',
      }))) return;
      await kit.batch({
        title: `Log ${word} queue ${name}`, items: todo, noun: 'user', verb: `Logging ${word} ${g.Number}`, done: `now logged ${word} queue ${name}`, label: person, key: (u) => u.Number,
        fn: async (u, undo) => {
          await switchQueue(g.Id, u.id, on);
          undo.add({ key: u.Number, label: person(u), rows: [[`Queue ${name}`, `logged ${on ? 'in' : 'out'}`, `logged ${on ? 'out' : 'in'}`]], fn: async () => {
            if (queueFeed?.state.get(g.Id)?.get(u.id) === !on) throw new Error('changed after this run, so it is left as it is');
            await switchQueue(g.Id, u.id, !on);
          } });
          // The overall queue status can change with it
          return on && u.queueStatus === 'LoggedOut' && (await queueStatusOf(u.id).read()).QueueStatus === 'LoggedOut'
            ? { state: 'warn', text: 'logged in to this queue, but still logged out of all queues in the Queue status column, so without calls' } : {};
        },
      });
    }

    async function setStatus(value) {
      const word = value === 'LoggedIn' ? 'in' : 'out', other = value === 'LoggedIn' ? 'out' : 'in';
      const todo = users.filter((u) => selected.has(u.Number) && u.queues.length && u.queueStatus !== value);
      if (!todo.length) return tell('Nothing to do', `The selected users are already logged ${word} or are not in a queue.`);
      if (!(await preview({
        title: `Log ${word} ${plural(todo.length, 'user')}`, note: 'This applies to all queues of each user.',
        head: ['Number', 'Name', 'Queues', 'Now', 'New'], rows: todo.map((u) => [u.Number, u.name, names(u.queues), `logged ${other}`, `logged ${word}`]), action: `Log ${word}`, file: 'queue-login',
      }))) return;
      await kit.batch({
        title: `Log ${word}, all queues`, items: todo, noun: 'user', verb: `Logging ${word}`, done: `now logged ${word}`, label: person, key: (u) => u.Number,
        fn: (u, undo) => writeFields({
          undo, key: u.Number, label: person(u), rows: [['All queues', `logged ${word}`, `logged ${other}`]],
          target: queueStatusOf(u.id), sent: { QueueStatus: value }, name: () => 'the queue status',
        }),
      });
    }

    $('login').onclick = () => setStatus('LoggedIn');
    $('logout').onclick = () => setStatus('LoggedOut');
    const selectedUsers = () => users.filter((u) => selected.has(u.Number));
    $('qin').onclick = () => setQueueLogin(pickedQueue(), selectedUsers(), true);
    $('qout').onclick = () => setQueueLogin(pickedQueue(), selectedUsers(), false);
    load();
    return kit.handle({ destroy: () => { clearTimeout(renderTimer); queueFeed?.close(); queueFeed = null; } });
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

  const macKey = (m) => String(m || '').replace(/[^0-9a-f]/gi, '').toUpperCase();
  // The settings of one phone of a user, for writeFields. raw: the phone as it was loaded, or only its MacAddress. The
  // user's whole phone list goes back: a phone left out could be removed from the user.
  function phoneSettings(userId, raw) {
    let list = [];
    const find = () => list.find((x) => (raw.Id != null ? x.Id === raw.Id : !!raw.MacAddress) && (!raw.MacAddress || macKey(x.MacAddress) === macKey(raw.MacAddress)));
    return {
      async read() {
        list = stripOdata(await api(`/Users(${userId})?$select=Id&$expand=Phones`))?.Phones;
        if (!Array.isArray(list)) throw new Error('the phones of this user could not be read');
        if (!find()) throw new Error('this phone is no longer in the phone list of the user in 3CX: reload and try again');
        return find().Settings || {};
      },
      mac: () => find()?.MacAddress,
      write: (fields) => {
        const p = find();
        p.Settings = { ...p.Settings, ...fields };
        return api(`/Users(${userId})`, patchOf(userId, { Phones: list }));
      },
    };
  }

  function mountPhones(root, ctx) {
    const kit = toolKit(root, ctx, {
      ticks: true, filters: ['search', 'dept', 'model', 'filter'],
      top: `${SEARCH_FILTER('number, name, model, MAC, value')}${DEPT_FILTER}
        <label>Model<select data-r="model" style="max-width:240px"><option value="">All models</option></select></label>
        ${SHOW_FILTER(['changed', 'Changes only'])}`,
      tools: `<button data-r="edit">Change settings</button><button data-r="revert">Discard changes</button>
        <span class="tx-sep"></span><button data-r="reprov">Reprovision</button>`,
      foot: '<button data-r="save" class="tx-primary">Save</button>',
      render: () => render(), load, dirty: () => pending.size > 0,
      buttons: () => {
        const n = selected.size;
        $('edit').textContent = n > 1 ? `Change ${n} phones` : 'Change settings';
        $('edit').disabled = !n;
        $('reprov').disabled = !n || pending.size > 0;
        $('reprov').title = pending.size ? 'Save or discard your changes first' : 'Send the selected phones their configuration again';
        $('revert').disabled = $('save').disabled = !pending.size;
      },
    });
    const { $, status } = kit;
    let phones = [];          // one row per phone: { key, user, raw, set, model, tpl }
    let seen = new Map();     // template -> setting -> values phones use now (when the template's own list is missing)
    let pending = new Map();  // phone key -> { setting: new value }
    let selected = new Set();

    const orig = (ph, k) => ph.set[k] ?? null;
    const now = (ph, k) => { const p = pending.get(ph.key); return p && k in p ? p[k] : orig(ph, k); };
    const phoneText = (ph) => `${ph.user.Number} ${ph.user.name}, ${ph.model}`;
    // [setting, now, new] of each marked change
    const changesOf = (ph) => Object.entries(pending.get(ph.key) || {}).map(([k, v]) => {
      const s = settingDef(k);
      return [s.long || s.label, settingText(s, orig(ph, k)) || 'not set', settingText(s, v)];
    });

    const L = kit.list({
      selected: () => selected, key: (ph) => ph.key, minWidth: 1560, csv: 'phone-settings',
      onTick: kit.hidePanel, // an open form belongs to the previous selection
      extra: () => ` · ${pending.size} changed`, empty: () => (phones.length ? 'No phones match the filters.' : 'No phones found.'),
      cols: [
        { id: 'Number', label: 'Number', w: '80px', val: (ph) => ph.user.Number, html: (ph) => `<b>${esc(ph.user.Number)}</b>` },
        { id: 'Name', label: 'User', w: 'minmax(130px,1fr)', val: (ph) => ph.user.name },
        { id: 'Dept', label: 'Department', w: 'minmax(110px,.8fr)', val: (ph) => deptNames(ph.user) },
        { id: 'Model', label: 'Phone', w: 'minmax(130px,1fr)', val: (ph) => ph.model, title: (ph) => [ph.raw.TemplateName, ph.raw.MacAddress].filter(Boolean).join(' · ') },
        ...PHONE_SETTINGS.map((s) => {
          const changed = (ph) => s.key in (pending.get(ph.key) || {}), was = (ph) => settingText(s, orig(ph, s.key)) || 'not set';
          return {
            id: s.key, label: s.label, long: s.long, w: s.w, val: (ph) => settingText(s, now(ph, s.key)),
            cls: (ph) => (changed(ph) ? 'tx-chg' : now(ph, s.key) == null ? 'tx-faint' : ''),
            html: (ph) => esc(settingText(s, now(ph, s.key)) || '–'),
            title: (ph) => (changed(ph) ? `${settingText(s, now(ph, s.key))} (was: ${was(ph)})` : was(ph)),
          };
        }),
      ],
    });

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

    // The marked changes stay, for the phones where 3CX does not have them yet; fresh: drop them
    async function load(fresh = false) {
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
        const keep = fresh ? [] : [...pending];
        pending = new Map();
        for (const [k, ch] of keep) {
          const ph = phones.find((x) => x.key === k);
          if (ph) Object.entries(ch).forEach(([s, v]) => stage(ph, s, v));
        }
        selected = new Set([...selected].filter((k) => phones.some((ph) => ph.key === k)));
        kit.fill('dept', options(list.depts.map((d) => [d.id, d.name]), 'All departments'));
        kit.fill('model', options([...new Set(phones.map((ph) => ph.model))].sort(cmp).map((m) => [m, m]), 'All models'));
        const lost = phones.filter((ph) => !ph.tpl).length;
        kit.note(!list.feats.phones ? 'This 3CX version did not return the phones of the users.'
          : !tpls ? 'The phone templates could not be loaded. Only values that phones with the same template use now are offered.'
          : lost ? `${plural(lost, 'phone')} use a template that was not found. For those, only values that phones with the same template use now are offered.` : '');
        render();
        status(`${plural(phones.length, 'phone')} of ${plural(new Set(phones.map((ph) => ph.user.id)).size, 'user')}. Tick phones and click Change settings.`);
        return '';
      } catch (e) {
        status('Error: ' + errorText(e));
        return errorText(e);
      }
    }

    function render() {
      const match = kit.matcher($('search').value), dept = $('dept').value, model = $('model').value, f = $('filter').value;
      L.draw(phones.filter((ph) => {
        if (!match(ph.user.Number, () => [ph.user.Number, ph.user.name, deptNames(ph.user), ph.model, ph.raw.TemplateName, ph.raw.MacAddress,
          ...PHONE_SETTINGS.map((s) => settingText(s, now(ph, s.key)))].join(' '))) return false;
        if (dept && !ph.user.depts.some((d) => d.id === dept)) return false;
        if (model && ph.model !== model) return false;
        return f === 'sel' ? selected.has(ph.key) : f === 'changed' ? pending.has(ph.key) : true;
      }), phones.length);
    }

    // --- Change settings (only ticked settings change) ---
    $('edit').onclick = () => {
      const sel = phones.filter((ph) => selected.has(ph.key));
      if (!sel.length || kit.busy) return;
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
      const P = kit.panel(`
        <div class="tx-panel-h">Change ${plural(sel.length, 'phone')}${models > 1 ? ` (${models} models)` : ''}</div>
        <div class="tx-muted" style="margin-bottom:8px">Only ticked settings change. The lists show the values the templates of these phones allow.</div>
        <div class="tx-mecols"><div class="tx-me">${PHONE_SETTINGS.slice(0, half).map(field).join('')}</div>
          <div class="tx-me">${PHONE_SETTINGS.slice(half).map(field).join('')}</div></div>
        <div class="tx-prow" style="margin:12px 0 0"><button data-p="go" class="tx-primary">Mark changes</button><button data-p="cancel">Cancel</button></div>`);
      // Picking a value ticks the setting
      $('panel').querySelectorAll('[data-for]').forEach((el) => {
        el.addEventListener('change', () => { P('c-' + el.dataset.for).checked = true; });
      });
      P('cancel').onclick = kit.hidePanel;
      P('go').onclick = () => {
        const on = PHONE_SETTINGS.filter((s) => P('c-' + s.key).checked);
        if (!on.length) return tell('Tick at least one setting');
        const skipped = new Map();
        for (const ph of sel) {
          for (const s of on) {
            const v = P(s.key).value;
            if (allowed(ph, s).includes(v)) { stage(ph, s.key, v); continue; }
            const why = `${ph.model}: ${s.long || s.label} "${settingText(s, v)}"`;
            skipped.set(why, (skipped.get(why) || 0) + 1);
          }
        }
        kit.hidePanel();
        render();
        const marked = sel.filter((ph) => pending.has(ph.key)).length;
        status(`${plural(marked, 'phone')} with changes, shown in green. Check them and click Save.` +
          (skipped.size ? `\nNot available on these phones, left as they are:\n${[...skipped].map(([w, n]) => `${w} (${plural(n, 'phone')})`).join('\n')}` : ''));
      };
    };
    $('revert').onclick = () => { pending = new Map(); render(); };

    $('save').onclick = async () => {
      const todo = phones.filter((ph) => pending.has(ph.key));
      if (!todo.length || kit.busy) return;
      if (!(await preview({
        title: `Change the settings of ${plural(todo.length, 'phone')}`, head: ['Number', 'Name', 'Phone', 'Setting', 'Now', 'New'], action: 'Save', file: 'phone-settings',
        rows: todo.flatMap((ph) => changesOf(ph).map((c) => [ph.user.Number, ph.user.name, ph.model, ...c])),
      }))) return;
      await kit.batch({
        title: 'Phone settings', items: todo, noun: 'phone', done: 'saved in 3CX. If a phone does not show the change, reprovision it', rest: 'What was not saved is still marked in green.',
        label: phoneText, key: (ph) => ph.key,
        fn: (ph, undo) => writeFields({
          undo, key: ph.key, label: phoneText(ph), rows: changesOf(ph).map(([what, was, now]) => [what, now, was]),
          target: phoneSettings(ph.user.id, ph.raw), sent: { ...pending.get(ph.key) }, name: (k) => settingDef(k).label,
        }),
      });
    };

    // --- Reprovision: 3CX sends the phone its configuration again ---
    $('reprov').onclick = async () => {
      const sel = phones.filter((ph) => selected.has(ph.key)), todo = sel.filter((ph) => ph.raw.MacAddress);
      if (!todo.length) return tell('Not possible', 'The selected phones have no MAC address in 3CX, so they cannot be reprovisioned from here.');
      if (!(await preview({
        title: `Reprovision ${plural(todo.length, 'phone')}`, note: '3CX sends each phone its configuration again.', warn: ['Some phones restart to apply it, which ends calls in progress.',
          sel.length > todo.length && `${plural(sel.length - todo.length, 'phone')} without a MAC address will be skipped.`],
        head: ['Number', 'Name', 'Phone', 'MAC address'], rows: todo.map((ph) => [ph.user.Number, ph.user.name, ph.model, ph.raw.MacAddress]), action: 'Reprovision', file: 'reprovision',
      }))) return;
      kit.begin();
      const results = await kit.run(todo, {
        verb: 'Reprovisioning', label: phoneText, key: (ph) => ph.key,
        fn: async (ph) => { await api('/Users/Pbx.ReprovisionPhone', { method: 'POST', body: JSON.stringify({ mac: ph.raw.MacAddress }) }); },
      });
      kit.end();
      status(`3CX accepted the reprovision of ${results.filter((r) => r.state === 'ok').length} of ${plural(todo.length, 'phone')}.`);
      kit.showResults(results);
    };

    load();
    return kit.handle();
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

  // =====================================================================
  // Shared by the tools: fields per 3CX build, destinations, schedules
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

  // --- The department of a user ---
  // 3CX gives a user a role per department. A user in one department can be moved to another one, with the same role.
  // The user is read again before and after, because the API does not document what happens to the other entries in Groups.
  async function readUserDept(number) {
    const [u] = (await firstWorking(['Id,PrimaryGroupId', 'Id'].map((f) =>
      `/Users?$filter=Number eq '${number}'&$select=${f}&$expand=Groups($select=GroupId,Name;$expand=Rights($select=RoleName))`))).map(stripOdata);
    if (!u) throw new Error('user not found');
    const groups = u.Groups || [], shown = groups.filter((g) => !isHiddenDept(g.Name));
    return { ...u, shown, hidden: groups.filter((g) => isHiddenDept(g.Name)), role: shown[0]?.Rights?.RoleName };
  }
  // Resolves { from: the department before, problem: '' or what is not as expected afterwards }
  async function moveUserDept(number, deptId) {
    const u = await readUserDept(number), role = u.role;
    if (u.shown.length > 1) throw new Error('has a role in several departments: change this in 3CX itself. Nothing was changed');
    if (!role) throw new Error('the role could not be read. Nothing was changed');
    const entry = (g) => (g.Rights?.RoleName ? { GroupId: g.GroupId, Rights: { RoleName: g.Rights.RoleName } } : { GroupId: g.GroupId });
    await api(`/Users(${u.Id})`, patchOf(u.Id, {
      ...(u.PrimaryGroupId == null ? {} : { PrimaryGroupId: deptId }), Groups: [{ GroupId: deptId, Rights: { RoleName: role } }, ...u.hidden.map(entry)],
    }));
    const now = await readUserDept(number);
    const ok = (now.PrimaryGroupId == null || now.PrimaryGroupId === deptId) && now.shown.length === 1 && now.shown[0].GroupId === deptId && now.role === role;
    return { from: { id: u.shown[0].GroupId, name: u.shown[0].Name }, role,
      problem: ok ? '' : `not as expected, check this user in 3CX. Role in: ${now.shown.map((g) => g.Name).join(', ') || 'no department'}. Role: ${now.role || 'unknown'}` };
  }
  // Undo of that, unless the user was moved again
  const undoMoveDept = (number, from, to) => async () => {
    if ((await readUserDept(number)).shown[0]?.GroupId !== to) throw new Error('moved again after this run, so it is left as it is');
    const { problem } = await moveUserDept(number, from);
    if (problem) throw new Error(problem);
  };

  // =====================================================================
  // References: every place that points to an extension
  // =====================================================================
  // Used by Where is it used, the health check and Renumber extensions. A place is one field that names an extension
  // number. Its kind says how it is changed:
  //   list   a member of a list: queue agents and managers, ring group members (users only)
  //   dest   a destination (Pbx.Destination): forwarding of users, routes of queues, ring groups, digital receptionists,
  //          departments and inbound rules
  //   ivr    a key of a digital receptionist, with its ForwardType and PeerType
  //   dn     a number in a text field, with the fields that say what type of extension it is
  //   blf    a BLF or speed dial key of a user, in the XML of Blfs (see parseBlfs)
  //   range  an outbound rule that names the extension on its own; cover: a rule with a range that holds it, which is
  //          shown but is not a use
  //   info   shown, but not changed here (FXS lines, the emergency notification, website links)
  // A place in the extension's own settings (forwarding to its own voicemail) is not a use, so it is left out.
  const DEST_OF_PEER = { Extension: 'Extension', Queue: 'Queue', RingGroup: 'RingGroup', IVR: 'IVR', Fax: 'Fax', RoutePoint: 'RoutePoint' };
  const IVR_OF_PEER = { Extension: 'Extension', Queue: 'Queue', RingGroup: 'RingGroup', IVR: 'IVR' };
  const IVR_NUMBERED = new Set(['Extension', 'RingGroup', 'Queue', 'IVR', 'VoiceMail']); // key types with a number in ForwardDN
  const kindOf = (p) => (PEER_LABEL[p?.type] || p?.type || 'extension').toLowerCase();

  // A path into an object: field names, and { by, v } for the element of a list whose field by has the value v
  const getAt = (o, path) => path.reduce((x, s) => (x == null ? x : typeof s === 'object' ? (Array.isArray(x) ? x.find((e) => e?.[s.by] === s.v) : undefined) : x[s]), o);
  // Every destination in o: [path, destination]. List elements are found again by Name (forwarding profiles) or Id
  function destsIn(o, path = []) {
    if (Array.isArray(o)) return o.flatMap((x, i) => destsIn(x, [...path, x?.Name != null ? { by: 'Name', v: x.Name } : x?.Id != null ? { by: 'Id', v: x.Id } : i]));
    if (!o || typeof o !== 'object') return [];
    return [...(isDest(o) ? [[path, o]] : []), ...Object.entries(o).flatMap(([k, v]) => (v && typeof v === 'object' ? destsIn(v, [...path, k]) : []))];
  }
  const pathText = (path) => path.filter((s) => typeof s === 'string').join('.');

  // --- Extension ranges of outbound rules ---
  const isNum = (v) => /^\d+$/.test(String(v ?? ''));
  const rangeHas = (e, n) => isNum(n) && isNum(e.From) && Number(e.From) <= Number(n) && Number(n) <= Number(isNum(e.To) ? e.To : e.From);
  const single = (e, n) => String(e.From) === String(n) && (!e.To || String(e.To) === String(n));
  // Add a number to a list of ranges, and join ranges that touch (only numbers of the same length)
  function addToRanges(list, n) {
    if (list.some((e) => rangeHas(e, n))) return list.map((e) => ({ ...e }));
    const all = [...list.map((e) => ({ ...e })), { From: String(n), To: String(n) }];
    const nums = all.filter((e) => isNum(e.From) && isNum(e.To || e.From)).sort((a, b) => Number(a.From) - Number(b.From));
    const out = all.filter((e) => !nums.includes(e)), merged = [];
    for (const e of nums) {
      const last = merged[merged.length - 1], to = e.To || e.From;
      if (last && last.From.length === e.From.length && Number(e.From) <= Number(last.To) + 1) last.To = String(Math.max(Number(last.To), Number(to))).padStart(last.To.length, '0');
      else merged.push({ From: String(e.From), To: String(to) });
    }
    return [...merged, ...out];
  }
  const rangesKey = (list) => (list || []).map((e) => `${e.From}-${e.To || e.From}`).sort().join();

  // How each kind is read and changed. now(x, place, change): the number the place has now in x, so the change can tell
  // whether it is still to do (from), done already (to), or changed by someone else; '' or undefined when it is empty or
  // gone. set(x, place, change, cx) changes x and returns '' or why it can't. cx: { peers, users } (users: number -> { Id }).
  // With change.restore, set also fills a place that is empty: Renumber puts back what 3CX cleared when it deleted the
  // old user. A place is plain data (it goes into the plan file of Renumber); what it needs more is in PLACE_RULES.
  const typeOf = (cx, n) => cx.peers.get(String(n))?.type;
  const memberOf = (n) => ({ Number: n.Number });
  const ivrCheck = (type, peer) => (type === 'VoiceMail' ? (peer.type === 'Extension' ? '' : 'only a user has voicemail') : IVR_OF_PEER[peer.type] ? '' : `calls cannot be sent to a ${kindOf(peer)}`);
  const PLACE_RULES = {
    'queues.Agents': { clean: (m) => ({ Number: m.Number, SkillGroup: m.SkillGroup || '1' }) },
    'queues.Managers': { clean: memberOf },
    'ringGroups.Members': { clean: memberOf },
    'ivrs.TimeoutForwardDN': {
      also: ['TimeoutForwardType', 'TimeoutForwardPeerType'], numbered: (o) => IVR_NUMBERED.has(o.TimeoutForwardType),
      restore: (o, p) => { if (!IVR_NUMBERED.has(o.TimeoutForwardType)) o.TimeoutForwardType = p.type; },
      check: (o, peer) => ivrCheck(o.TimeoutForwardType, peer),
      retype: (o, peer) => { if (o.TimeoutForwardType !== 'VoiceMail') o.TimeoutForwardType = IVR_OF_PEER[peer.type]; o.TimeoutForwardPeerType = peer.type; },
    },
    // This field has no type of its own: the new extension must be of the same type as the old one
    'ivrs.InvalidKeyForwardDN': { check: (o, peer, was) => (!was || was === peer.type ? '' : `the old one is a ${kindOf({ type: was })}, and ${peer.number} is not`) },
    'parking.AutoPickupForwardDN': {
      also: ['AutoPickupForwardType'], restore: (o, p) => { o.AutoPickupForwardType = p.type; },
      check: (o, peer) => (o.AutoPickupForwardType === 'ExtensionVoiceMail' ? (peer.type === 'Extension' ? '' : 'only a user has voicemail')
        : o.AutoPickupForwardType === 'RoutePoint' ? (peer.type === 'RoutePoint' ? '' : 'it must be a call flow app') : peer.type === 'RoutePoint' ? 'a call flow app is set in another way here' : ''),
    },
  };
  const ruleOf = (p) => PLACE_RULES[`${p.src}.${p.field}`] || {};
  const REF_KINDS = {
    list: {
      now: (x, p, c) => { const ns = (x[p.field] || []).map((m) => String(m.Number)); return ns.includes(c.from) ? c.from : ns.includes(c.to) ? c.to : undefined; },
      set(x, p, c, cx) {
        if (typeOf(cx, c.to) !== 'Extension') return `${c.to} is not a user, and only users can be ${p.what.toLowerCase()}s`;
        const list = x[p.field] || [], has = list.some((m) => String(m.Number) === c.to), was = list.some((m) => String(m.Number) === c.from);
        x[p.field] = (has ? list.filter((m) => String(m.Number) !== c.from) : was ? list.map((m) => (String(m.Number) === c.from ? { ...m, Number: c.to } : m))
          : [...list, { Number: c.to, ...(p.skill ? { SkillGroup: p.skill } : {}) }]).map(ruleOf(p).clean || memberOf);
        return '';
      },
    },
    dest: {
      now: (x, p) => { const d = getAt(x[p.field], p.path); return d && DEST_NUMBERED.has(d.To) ? String(d.Number ?? '') : d ? '' : undefined; },
      set(x, p, c, cx) {
        const d = getAt(x[p.field], p.path), peer = cx.peers.get(c.to);
        if (!d) return 'this setting is gone';
        const vm = d.To === 'VoiceMail' || (!DEST_NUMBERED.has(d.To) && p.to === 'VoiceMail'); // a cleared one becomes what it was
        if (vm && peer.type !== 'Extension') return `${c.to} is not a user, so it has no voicemail`;
        if (!vm && !DEST_OF_PEER[peer.type]) return `calls cannot be sent to a ${kindOf(peer)}`;
        Object.assign(d, { To: vm ? 'VoiceMail' : DEST_OF_PEER[peer.type], Number: c.to, Name: peer.name, Type: peer.type });
        return '';
      },
    },
    ivr: {
      now: (x, p) => { const f = (x.Forwards || []).find((k) => k.Input === p.input); return f && IVR_NUMBERED.has(f.ForwardType) ? String(f.ForwardDN ?? '') : f?.ForwardType === 'EndCall' ? '' : f ? `(${f.ForwardType})` : undefined; },
      set(x, p, c, cx) {
        let f = (x.Forwards || []).find((k) => k.Input === p.input);
        if (!f) { f = { Input: p.input, ForwardType: p.type, ForwardDN: '' }; x.Forwards = [...(x.Forwards || []), f]; }
        const type = IVR_NUMBERED.has(f.ForwardType) ? f.ForwardType : p.type, peer = cx.peers.get(c.to), why = ivrCheck(type, peer);
        if (why) return why;
        Object.assign(f, { ForwardDN: c.to, ForwardType: type === 'VoiceMail' ? 'VoiceMail' : IVR_OF_PEER[peer.type], PeerType: peer.type });
        return '';
      },
    },
    dn: {
      now: (x, p) => (ruleOf(p).numbered && !ruleOf(p).numbered(x) ? '' : String(x[p.field] ?? '')),
      set(x, p, c, cx) {
        const r = ruleOf(p), peer = cx.peers.get(c.to);
        if (c.restore && !REF_KINDS.dn.now(x, p)) r.restore?.(x, p);
        const why = r.check?.(x, peer, typeOf(cx, c.from));
        if (why) return why;
        x[p.field] = c.to;
        r.retype?.(x, peer);
        return '';
      },
    },
    blf: {
      // Another kind of key on that button now is not this key: it is left alone
      now: (x, p) => { const k = (parseBlfs(x.Blfs) || []).find((b) => b.no === p.no); return !k ? '' : k.kind !== p.blf ? `(${blfText(k)})` : String(k.value || '').split('\n')[0].trim(); },
      set(x, p, c, cx) {
        const keys = parseBlfs(x.Blfs);
        if (!keys) return 'the keys of this user could not be read';
        let k = keys.find((b) => b.no === p.no);
        if (!k) { k = { no: p.no, kind: p.blf, typeId: blfKind(p.blf)?.id ?? 0, id: '-1', value: p.blf === 'CustomSpeedDial' ? [c.to, ...(p.rest || [])].join('\n') : '' }; keys.push(k); }
        if (k.kind === 'CustomSpeedDial') k.value = [c.to, ...String(k.value).split('\n').slice(1)].join('\n');
        else {
          const u = cx.users.get(c.to);
          if (!u) return `${c.to} is not a user, and this key needs one`;
          Object.assign(k, { value: c.to, id: String(u.Id) });
        }
        x.Blfs = renderBlfs(keys);
        return '';
      },
    },
    range: {
      now: (x, p, c) => { const l = x.DNRanges || []; return l.some((e) => single(e, c.from)) ? c.from : l.some((e) => rangeHas(e, c.to) || single(e, c.to)) ? c.to : ''; },
      set(x, p, c) { x.DNRanges = addToRanges((x.DNRanges || []).filter((e) => !single(e, c.from)), c.to); return ''; },
    },
    cover: {
      now: (x, p, c) => { const l = x.DNRanges || []; return l.some((e) => rangeHas(e, c.to)) ? c.to : l.some((e) => rangeHas(e, c.from)) ? c.from : undefined; },
      set(x, p, c) { x.DNRanges = addToRanges(x.DNRanges || [], c.to); return ''; },
    },
    info: { now: () => undefined, set: () => 'this tool does not change it' },
  };

  // --- Where to look ---
  // queries: [$select, $expand] per 3CX version, tried in order. A source with single is one settings object.
  // scan(x, put) calls put(kind, field, number, what, more) for each place; what names the place for people.
  const ROUTES = ['ForwardNoAnswer', 'BreakRoute', 'HolidaysRoute', 'OutOfOfficeRoute'];
  const scanDests = (x, put, fields, label = (path) => ROUTE_LABEL[path] || path) => {
    for (const f of fields) for (const [path, d] of destsIn(x[f])) if (DEST_NUMBERED.has(d.To) && d.Number) put('dest', f, d.Number, label(pathText([f, ...path]), x, f, path), { path, to: d.To });
  };
  const REF_SOURCES = [
    { key: 'users', label: 'users', entity: 'Users', order: 'Number', name: (x) => `User ${x.Number} ${`${x.FirstName || ''} ${x.LastName || ''}`.trim()}`.trim(),
      queries: [['Id,Number,FirstName,LastName,Blfs', 'ForwardingProfiles,ForwardingExceptions'], ['Id,Number,FirstName,LastName,Blfs', 'ForwardingProfiles'], ['Id,Number,FirstName,LastName,Blfs', '']],
      // The keys in the form renderBlfs writes, so what was sent can be compared with what 3CX has
      fix: (x) => { const keys = parseBlfs(x.Blfs); return keys ? { ...x, Blfs: renderBlfs(keys) } : x; },
      link: (x) => ({ tool: 'template', params: { filters: { search: x.Number } } }),
      scan(x, put) {
        scanDests(x, put, ['ForwardingProfiles'], (_, o, f, path) => fwdLabel(getAt(o[f], path.slice(0, 1)) || {}, pathText(path)));
        for (const [path, d] of destsIn(x.ForwardingExceptions)) {
          const e = getAt(x.ForwardingExceptions, path.slice(0, 1)) || {};
          if (DEST_NUMBERED.has(d.To) && d.Number) put('dest', 'ForwardingExceptions', d.Number, `Forwarding exception${e.Data ? ' for ' + e.Data : ''}`, { path, to: d.To });
        }
        for (const k of parseBlfs(x.Blfs) || []) {
          const n = String(k.value || '').split('\n')[0].trim();
          if (['BLF', 'SpeedDial', 'CustomSpeedDial'].includes(k.kind) && n) {
            put('blf', 'Blfs', n, `${k.kind === 'BLF' ? 'BLF' : 'Speed dial'} key ${k.no}`, { no: k.no, blf: k.kind, rest: k.kind === 'CustomSpeedDial' ? String(k.value).split('\n').slice(1) : undefined,
              link: { tool: 'blf', params: { filters: { search: x.Number } } } });
          }
        }
      } },
    { key: 'queues', label: 'queues', entity: 'Queues', order: 'Number', name: (x) => `Queue ${x.Number} ${x.Name || ''}`.trim(),
      queries: [[`Id,Number,Name,${ROUTES}`, 'Agents($select=Number,SkillGroup),Managers($select=Number)'], [`Id,Number,Name,${ROUTES}`, 'Agents,Managers'], ['Id,Number,Name', 'Agents']],
      link: (x) => ({ tool: 'callhandling', params: { type: 'queue', filters: { search: x.Number } } }),
      scan(x, put) {
        const group = { link: { tool: 'members', params: { group: { type: 'queue', number: String(x.Number) } } } };
        (x.Agents || []).forEach((a) => put('list', 'Agents', a.Number, 'Agent', { skill: a.SkillGroup || '1', ...group }));
        (x.Managers || []).forEach((a) => put('list', 'Managers', a.Number, 'Manager'));
        scanDests(x, put, ROUTES);
      } },
    { key: 'ringGroups', label: 'ring groups', entity: 'RingGroups', order: 'Number', name: (x) => `Ring group ${x.Number} ${x.Name || ''}`.trim(),
      queries: [[`Id,Number,Name,${ROUTES}`, 'Members($select=Number)'], [`Id,Number,Name,${ROUTES}`, 'Members'], ['Id,Number,Name', 'Members']],
      link: (x) => ({ tool: 'callhandling', params: { type: 'ringgroup', filters: { search: x.Number } } }),
      scan(x, put) {
        (x.Members || []).forEach((a) => put('list', 'Members', a.Number, 'Member', { link: { tool: 'members', params: { group: { type: 'ringgroup', number: String(x.Number) } } } }));
        scanDests(x, put, ROUTES);
      } },
    { key: 'ivrs', label: 'digital receptionists', entity: 'Receptionists', order: 'Number', name: (x) => `Digital receptionist ${x.Number} ${x.Name || ''}`.trim(),
      queries: [['Id,Number,Name,TimeoutForwardDN,TimeoutForwardType,TimeoutForwardPeerType,InvalidKeyForwardDN,BreakRoute,HolidaysRoute,OutOfOfficeRoute', 'Forwards'], ['', 'Forwards']],
      link: (x) => ({ tool: 'callhandling', params: { type: 'ivr', filters: { search: x.Number } } }),
      scan(x, put) {
        for (const f of x.Forwards || []) if (IVR_NUMBERED.has(f.ForwardType) && f.ForwardDN) put('ivr', 'Forwards', f.ForwardDN, `Key ${f.Input}${f.ForwardType === 'VoiceMail' ? ' (voicemail)' : ''}`, { input: f.Input, type: f.ForwardType });
        if (x.TimeoutForwardDN && IVR_NUMBERED.has(x.TimeoutForwardType)) put('dn', 'TimeoutForwardDN', x.TimeoutForwardDN, 'No input', { type: x.TimeoutForwardType });
        if (x.InvalidKeyForwardDN) put('dn', 'InvalidKeyForwardDN', x.InvalidKeyForwardDN, 'Invalid key');
        scanDests(x, put, ['BreakRoute', 'HolidaysRoute', 'OutOfOfficeRoute']);
      } },
    { key: 'groups', label: 'departments', entity: 'Groups', order: 'Name', filter: NO_FAVORITES, name: (x) => `Department ${x.Name || ''}`.trim(),
      queries: [['Id,Name,OfficeRoute,OutOfOfficeRoute,BreakRoute,HolidaysRoute,CustomOperator', ''], ['Id,Name,OfficeRoute,OutOfOfficeRoute,BreakRoute,HolidaysRoute', '']],
      link: (x) => ({ tool: 'officehours', params: { filters: { search: x.Name } } }),
      scan: (x, put) => scanDests(x, put, ['OfficeRoute', 'OutOfOfficeRoute', 'BreakRoute', 'HolidaysRoute', 'CustomOperator']) },
    { key: 'rules', label: 'inbound rules', entity: 'InboundRules', name: (x) => `Inbound rule ${x.RuleName || x.Data || x.Id}${x.RuleName && x.Data ? ` (${x.Data})` : ''}`,
      queries: [['Id,RuleName,Data,OfficeHoursDestination,OutOfOfficeHoursDestination,HolidaysDestination', ''], ['', '']],
      link: (x) => ({ tool: 'dids', params: { filters: { search: x.Data || x.RuleName } } }),
      scan: (x, put) => scanDests(x, put, ['OfficeHoursDestination', 'OutOfOfficeHoursDestination', 'HolidaysDestination']) },
    { key: 'outbound', label: 'outbound rules', entity: 'OutboundRules', order: 'Priority', name: (x) => `Outbound rule ${x.Name || x.Id}`,
      queries: [['Id,Name,DNRanges', '']], same: (a, b) => rangesKey(a) === rangesKey(b),
      link: (x) => ({ tool: 'outbound', params: { filters: { search: x.Name } } }),
      scan(x, put) {
        for (const e of x.DNRanges || []) {
          if (single(e, e.From)) put('range', 'DNRanges', e.From, 'From extensions');
          else put('cover', 'DNRanges', null, `From extensions ${e.From}-${e.To}`, { range: e });
        }
      } },
    { key: 'general', label: 'operator', single: '/GeneralSettingsForPbx', name: () => 'System settings', queries: [['OperatorExtension', '']],
      scan: (x, put) => { if (x.OperatorExtension) put('dn', 'OperatorExtension', x.OperatorExtension, 'Operator'); } },
    { key: 'parking', label: 'call parking', single: '/CallParkingSettings', name: () => 'Call parking', queries: [['AutoPickupForwardDN,AutoPickupForwardType', '']],
      scan(x, put) {
        if (!x.AutoPickupForwardDN || !['DN', 'ExtensionVoiceMail', 'RoutePoint'].includes(x.AutoPickupForwardType)) return;
        put('dn', 'AutoPickupForwardDN', x.AutoPickupForwardDN, 'Not picked up', { type: x.AutoPickupForwardType });
      } },
    { key: 'hotel', label: 'hotel services', single: '/HotelServices', name: () => 'Hotel services', queries: [['NoAnswerDestination', '']],
      scan: (x, put) => scanDests(x, put, ['NoAnswerDestination'], () => 'If no answer') },
    { key: 'fxs', label: 'FXS gateways', entity: 'Fxs', name: (x) => `FXS ${x.Name || x.Model || x.MacAddress}`, queries: [['MacAddress,Name,Model,FxsLines', '']],
      scan: (x, put) => (x.FxsLines || []).forEach((l) => l.Number && put('info', 'FxsLines', l.Number, `Line ${l.Key ?? ''}`.trim(), { why: 'the line of an FXS gateway: change it in 3CX' })) },
    { key: 'emergency', label: 'emergency notification', single: '/EmergencyNotificationsSettings', name: () => 'Emergency notification', queries: [['', 'EmergencyDNPrompt'], ['', '']],
      scan: (x, put) => { const n = x.EmergencyDNPrompt?.Number; if (n) put('info', 'EmergencyDNPrompt', n, 'Is told about emergency calls', { why: 'change it in the 3CX emergency settings' }); } },
    { key: 'weblinks', label: 'website links', entity: 'WebsiteLinks', name: (x) => `Website link ${x.Name || x.Link}`, queries: [['Id,Link,Name', 'DN($select=Number,Name)'], ['', 'DN']],
      scan: (x, put) => { const n = x.DN?.Number; if (n) put('info', 'DN', n, 'Calls and chats go to', { why: 'change it in the 3CX website link' }); } },
  ];
  const REF_SOURCE = Object.fromEntries(REF_SOURCES.map((s) => [s.key, s]));

  const refQuery = (s, [select, expand], id) => (s.single || `/${s.entity}${id == null ? '' : `(${id})`}`) + '?' +
    [select && `$select=${select}`, expand && `$expand=${expand}`, id == null && s.filter && `$filter=${s.filter}`, id == null && s.order && `$orderby=${s.order}`].filter(Boolean).join('&');
  async function readSource(s) {
    if (s.single) {
      for (const q of s.queries) {
        try { return [(s.fix || ((x) => x))(stripOdata(await api(refQuery(s, q))))]; } catch (e) { if (q === s.queries[s.queries.length - 1] || !/-> (400|404|501)/.test(e.message)) throw e; }
      }
    }
    return (await firstWorking(s.queries.map((q) => refQuery(s, q)))).map((x) => (s.fix || ((y) => y))(stripOdata(x)));
  }
  // Read and write the fields of one entity of a source, as the list was read (for writeFields)
  function refTarget(s, id) {
    const at = workingQuery.get(refQuery(s, s.queries[0])) || 0;
    return {
      read: async () => (s.fix || ((x) => x))(stripOdata(await api(refQuery(s, s.queries[at], s.single ? null : id)))),
      write: (fields) => api(s.single || `/${s.entity}(${id})`, patchOf(s.single ? null : id, fields)),
    };
  }

  // The places in one entity
  function placesOf(s, x) {
    const out = [], owner = s.name(x), own = String(x.Number ?? '');
    s.scan(x, (kind, field, number, what, more = {}) => {
      if (number != null && String(number) === own && kind !== 'cover') return; // its own voicemail and the like
      out.push({ src: s.key, id: s.single ? null : x.Id ?? x.MacAddress ?? x.Link, owner, kind, field, number: number == null ? null : String(number).trim(), what, link: s.link?.(x), ...more });
    });
    return out;
  }

  // Read every source. Resolves { places, cx, failed, data }: cx is what changes need, failed names what could not be read.
  async function loadRefs() {
    const [peers, ...got] = await Promise.allSettled([loadPeers(), ...REF_SOURCES.map(readSource)]);
    if (peers.status !== 'fulfilled') throw peers.reason;
    const failed = [], places = [], data = {};
    got.forEach((r, i) => {
      const s = REF_SOURCES[i];
      // Settings that this 3CX version or this user's rights do not have are not worth a note
      if (r.status !== 'fulfilled') { if (!s.single && !['fxs', 'weblinks'].includes(s.key)) failed.push(`${s.label} (${errorText(r.reason)})`); return; }
      data[s.key] = r.value;
      for (const x of r.value) places.push(...placesOf(s, x));
    });
    const users = new Map((data.users || []).map((u) => [String(u.Number), u]));
    return { places, data, failed, cx: { peers: peers.value, users } };
  }
  // The places that point to a number; covering ranges only with cover
  const placesFor = (places, n, cover = false) => places.filter((p) => (p.kind === 'cover' ? cover && rangeHas(p.range, n) : p.number === String(n)));

  // --- Changes: point places to another number ---
  // changes: [{ place, from, to }]. One item per entity, so all its places are written at once.
  function refItems(changes) {
    const by = new Map();
    for (const c of changes) {
      const k = `${c.place.src}:${c.place.id}`;
      if (!by.has(k)) by.set(k, { key: k, label: c.place.owner, src: c.place.src, id: c.place.id, changes: [] });
      by.get(k).changes.push(c);
    }
    return [...by.values()];
  }
  // Write one item: read the entity again, change each place that still has the old number, write and check
  async function refRun(item, undo, cx, key = item.changes[0].from) {
    const s = REF_SOURCE[item.src], target = refTarget(s, item.id), fresh = await target.read(), work = clone(fresh);
    const fields = new Set(), notes = [];
    let already = 0;
    for (const c of item.changes) {
      const h = REF_KINDS[c.place.kind], now = h.now(work, c.place, c), empty = now == null || now === '';
      if (now === c.to) { already++; continue; }
      if (now !== c.from && !(c.restore && empty)) { notes.push(`${c.place.what}: ${empty ? 'no longer there' : `${/^\(/.test(now) ? 'has another key' : `points to ${now}`} now`}, so it is left as it is`); continue; }
      if (!cx.peers.get(c.to)) { notes.push(`${c.place.what}: ${c.to} does not exist in 3CX (yet)`); continue; }
      const why = h.set(work, c.place, c, cx);
      if (why) { notes.push(`${c.place.what}: ${why}`); continue; }
      fields.add(c.place.field);
      (ruleOf(c.place).also || []).forEach((f) => fields.add(f));
    }
    if (!fields.size) return notes.length ? { state: already ? 'warn' : 'skip', text: notes.join('; '), key } : { text: 'already done', key };
    const sent = Object.fromEntries([...fields].map((f) => [f, work[f]]));
    const r = await writeFields({
      undo, key, label: item.label, rows: item.changes.map((c) => [c.place.what, c.to, c.from]), target, sent, was: fresh, same: s.same ? (a, b, k) => (k === 'DNRanges' ? s.same(a, b) : covers(a, b)) : covers,
      name: (f) => item.changes.find((c) => c.place.field === f)?.place.what || f,
    });
    const text = [r.text, ...notes].filter(Boolean).join('; ');
    return { state: r.state || (notes.length ? 'warn' : 'ok'), text, key };
  }

  // =====================================================================
  // Tool: Health check (reads only)
  // =====================================================================
  // Reads phones, users, DID numbers and every place that points to an extension (see loadRefs), and lists what looks
  // wrong or is worth a look, each with a link to the tool where it is fixed. Each source is optional: what can't be read
  // is named, the other checks still run.
  const HEALTH_SOURCES = {
    devices: ['phones', () => firstWorking(SIP_DEVICES)],
    users: ['users', () => firstWorking([
      '/Users?$select=Id,Number,FirstName,LastName,EmailAddress,Enabled,IsRegistered&$expand=Phones($select=MacAddress)&$orderby=Number',
      '/Users?$select=Id,Number,FirstName,LastName,EmailAddress,IsRegistered&$expand=Phones($select=MacAddress)&$orderby=Number',
      '/Users?$select=Id,Number,FirstName,LastName,EmailAddress&$orderby=Number',
    ])],
    dids: ['DID numbers', () => firstWorking(['/DidNumbers?$expand=RoutingRule($select=Id)', '/DidNumbers'])],
    trunks: ['trunks', () => firstWorking(TRUNK_DIDS)],
    refs: ['queues, ring groups, rules and forwarding', () => loadRefs()],
  };

  // The checks, from what could be read; a check whose source is missing is left out. An item: { a, b, c, link }; link opens
  // the tool to fix it, as { tool, params }. A check's own link opens that tool for all its items.
  function healthChecks(s) {
    const out = [];
    const add = (id, level, title, hint, items, needs, link = null) => { if (needs.every((k) => s[k])) out.push({ id, level, title, hint, items, link }); };
    const now = Date.now();
    const who = (u) => `${u.Number} ${`${u.FirstName || ''} ${u.LastName || ''}`.trim()}`.trim();
    const to = (tool, filters, more = {}) => ({ tool, params: { filters, ...more } });
    // One row per phone: a phone with lines for several extensions has a row for each in SipDevices
    const phones = s.devices ? [...new Map(s.devices.map(sipDevice).filter((d) => d.mac).map((d) => [d.mac, d])).values()] : [];
    const phoneItem = (d, extra, link) => ({ a: `${d.number} ${d.name}`.trim(), b: `${d.model} · ${d.mac}`, c: extra, link });

    add('offline', 'warn', 'Phones offline', '3CX has these IP phones, but they are not registered now.',
      phones.filter((d) => d.online === false).map((d) => phoneItem(d, d.prov, to('routers', { search: d.mac, show: 'all' }))), ['devices'], to('routers', { online: 'off', show: 'all' }));
    add('firmware', 'info', 'Phones with a firmware update', 'Upgrade them in Phone firmware.',
      phones.filter((d) => d.fwOutdated).map((d) => phoneItem(d, d.fwVersion ? 'now ' + d.fwVersion : '', to('firmware', { search: d.mac, fw: 'update' }))), ['devices'], to('firmware', { fw: 'update' }));
    add('rps', 'info', 'Phones with an expired RPS entry', 'Only matters for a phone that is reset or replaced. Renew it in Phone RPS.',
      phones.filter((d) => d.capable && (d.expires == null || d.expires < now)).map((d) => phoneItem(d, d.expires == null ? 'no date' : 'expired ' + new Date(d.expires).toLocaleDateString(), to('rps', { search: d.mac, rps: 'expired' }))),
      ['devices'], to('rps', { rps: 'expired' }));

    const users = s.users || [];
    add('email', 'info', 'Users without an email address', 'They get no welcome email, voicemail or missed call emails. Fill them in with Edit users.',
      users.filter((u) => !u.EmailAddress).map((u) => ({ a: who(u), b: '', c: '', link: to('usersheet', { search: String(u.Number), missing: 'email' }) })), ['users'], to('usersheet', { missing: 'email' }));
    if (users.some((u) => 'IsRegistered' in u) && users.some((u) => Array.isArray(u.Phones))) {
      add('nophone', 'info', 'Users without a phone or app', 'No IP phone in 3CX and not registered with an app now. The link shows where the extension is used, before you remove it.',
        users.filter((u) => !(u.Phones || []).length && u.IsRegistered === false).map((u) => ({ a: who(u), b: '', c: '', link: to('usage', { search: String(u.Number) }) })), ['users']);
    }

    const r = s.refs, data = r?.data || {};
    const memberOf = new Map(); // number -> ['Queue 800 Sales', ...]
    for (const p of r?.places || []) if (p.kind === 'list' && p.field !== 'Managers') memberOf.set(p.number, [...(memberOf.get(p.number) || []), p.owner]);
    const group = (x, type) => ({ a: `${x.Number} ${x.Name || ''}`.trim(), b: '', c: '', link: { tool: 'members', params: { group: { type, number: String(x.Number) } } } });
    if (data.queues) add('emptyq', 'warn', 'Queues without agents', 'Calls to these queues reach nobody.', data.queues.filter((q) => !(q.Agents || []).length).map((q) => group(q, 'queue')), ['refs']);
    if (data.ringGroups) add('emptyrg', 'warn', 'Ring groups without members', 'Calls to these ring groups reach nobody.', data.ringGroups.filter((g) => !(g.Members || []).length).map((g) => group(g, 'ringgroup')), ['refs']);
    if (users.some((u) => 'Enabled' in u)) {
      add('disabled', 'warn', 'Disabled users in queues or ring groups', 'They are still agents or members, but cannot take calls.',
        users.filter((u) => u.Enabled === false && memberOf.has(String(u.Number))).map((u) => ({ a: who(u), b: memberOf.get(String(u.Number)).join(', '), c: '', link: to('memberships', { search: String(u.Number) }) })), ['users', 'refs']);
    }

    // Forwarding to external numbers: calls that leave the PBX at the company's cost (and a known abuse route)
    if (data.users?.some((u) => Array.isArray(u.ForwardingProfiles))) {
      const items = [];
      for (const u of data.users) for (const p of u.ForwardingProfiles || []) {
        eachDest(p, (d, path) => { if (d.To === 'External' && (d.External || d.Number)) items.push({ a: who(u), b: fwdLabel(p, path), c: d.External || d.Number }); });
      }
      add('external', 'info', 'Forwarding to external numbers', 'Check that each number is meant: these calls go out over your trunks. Change them in the forwarding of the user in 3CX.', items, ['refs']);
    }

    // Places that point to an extension that does not exist (deleted, or renumbered)
    if (r) {
      add('broken', 'warn', 'Destinations that do not exist', 'These point to an extension, queue or other number that 3CX does not have. The link lets you point them to another one.',
        r.places.filter((p) => p.number && p.kind !== 'info' && !r.cx.peers.has(p.number)).map((p) => ({ a: p.owner, b: p.what, c: p.number, link: to('usage', { search: p.number, type: 'missing' }) })),
        ['refs'], to('usage', { type: 'missing' }));
    }

    if (s.dids) {
      const ruled = new Set((data.rules || []).map((x) => String(x.Data || '')));
      const bridge = new Set((s.trunks || []).filter(isWebMeetingTrunk).map((t) => t.Id)); // dial-in numbers of web meetings
      add('dids', 'info', 'DID numbers without a route', 'Calls to these numbers have no destination. Route them in DID numbers.',
        s.dids.filter((x) => !x.RoutingRule && !ruled.has(String(x.Number)) && !bridge.has(x.TrunkId)).map((x) => ({ a: x.Number, b: '', c: '', link: to('dids', { search: String(x.Number) }) })),
        ['dids'], to('dids', { filter: 'free' }));
    }
    return out;
  }

  function mountHealth(root, ctx) {
    const kit = toolKit(root, ctx, {
      filters: ['search', 'show'],
      top: `${SEARCH_FILTER('number, name, text')}
        <label>Show<select data-r="show"><option value="found">Checks that found something</option><option value="">All checks</option></select></label>`,
      tools: '<button data-r="expand">Expand all</button><button data-r="collapse">Collapse all</button><span class="tx-muted">Reads only: nothing is changed. Click an item to fix it.</span>',
      render: () => render(), load,
    });
    const { $, status } = kit;
    let checks = [], first = true;
    const tools = new Map(TOOLS.map((t) => [t.id, t.title]));
    const open = (link) => ctx.openTool(link.tool, link.params);

    const L = kit.list({
      key: (it) => it.key, csv: 'health', counts: () => `${plural(L.shown.length, 'item')} shown`,
      empty: () => (checks.length ? 'Nothing found.' : ''),
      csvCols: [{ label: 'Check', text: (it) => it.check.title }],
      cols: [
        { id: 'a', label: 'Item', w: 'minmax(180px,1fr)', val: (it) => it.a },
        { id: 'b', label: 'Detail', w: 'minmax(200px,1.3fr)', val: (it) => it.b },
        { id: 'c', label: 'More', w: 'minmax(140px,1fr)', val: (it) => it.c },
        { id: 'fix', label: '', w: '150px', sort: false, csv: false, val: () => '', html: (it) => (it.link ? `<button class="tx-b" data-open>${esc(tools.get(it.link.tool) ? 'Open in ' + tools.get(it.link.tool) : 'Open')}</button>` : '') },
      ],
      rowClass: (it) => (it.link ? 'tx-row tx-go' : ''),
      onClick: (e, it) => { if (it.link) open(it.link); return true; },
    });

    async function load() {
      status('Checking...');
      const keys = Object.keys(HEALTH_SOURCES);
      const got = await Promise.allSettled(keys.map((k) => HEALTH_SOURCES[k][1]()));
      if (kit.closed) return '';
      const s = {}, failed = [];
      got.forEach((r, i) => { if (r.status === 'fulfilled') s[keys[i]] = r.value; else failed.push(`${HEALTH_SOURCES[keys[i]][0]} (${errorText(r.reason)})`); });
      if (s.refs?.failed.length) failed.push(...s.refs.failed);
      checks = healthChecks(s).map((c) => ({ ...c, items: c.items.map((it, i) => ({ ...it, key: `${c.id}:${i}`, check: c })) }));
      kit.note(failed.length ? `Could not read: ${failed.join('; ')}. The checks that need them are left out.` : '');
      render();
      // The first time, the checks with few items start open
      if (first) {
        first = false;
        L.fold(true);
        checks.filter((c) => c.items.length && c.items.length <= 20).forEach((c) => L.unfold(c.id));
      }
      const found = checks.filter((c) => c.items.length);
      status(`${plural(checks.length, 'check')}: ${found.length ? `${found.length} found something (${plural(found.reduce((n, c) => n + c.items.length, 0), 'item')})` : 'nothing found'}.`);
      return '';
    }

    function render() {
      const match = kit.matcher($('search').value), q = $('search').value.trim();
      const groups = [];
      for (const c of checks) {
        const items = c.items.filter((it) => match(it.a, () => `${it.a} ${it.b} ${it.c}`));
        if (($('show').value === 'found' || q) && !items.length) continue;
        const mark = !c.items.length ? '<span class="tx-ok">✓</span>' : c.level === 'warn' ? '<span class="tx-warn">⚠</span>' : '<span class="tx-muted">ℹ</span>';
        groups.push({ key: c.id, rows: items, empty: 'Nothing found.',
          html: `${mark}<b>${esc(c.title)}</b><span class="tx-gr">${esc(c.hint)}</span><span class="sp"></span>
            ${c.link && c.items.length ? `<button class="tx-b" data-check="${esc(c.id)}">Open in ${esc(tools.get(c.link.tool) || c.link.tool)}</button>` : ''}
            <span class="tx-gn">${c.items.length}${items.length < c.items.length ? ` · ${items.length} shown` : ''}</span>` });
      }
      L.draw(groups.flatMap((g) => g.rows), checks.reduce((n, c) => n + c.items.length, 0), groups);
    }

    $('list').addEventListener('click', (e) => {
      const b = e.target.closest('[data-check]');
      if (b) open(checks.find((c) => c.id === b.dataset.check).link);
    });
    $('expand').onclick = () => L.fold(false);
    $('collapse').onclick = () => L.fold(true);
    load();
    return kit.handle({ resume: () => load() });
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

  const templateName = (f) => TEMPLATE_LABEL[f] || (f === 'ForwardingProfiles' ? 'Forwarding rules' : f);
  // Read one user's fields (only those this 3CX has), with the forwarding profiles if they are asked for
  async function readTemplateFields(id, fields) {
    const plain = fields.filter((f) => f !== 'ForwardingProfiles'), fwd = fields.includes('ForwardingProfiles');
    const { data: u } = await getFields((sel) => `/Users(${id})?$select=Id,Number${sel ? ',' + sel : ''}${fwd ? '&$expand=ForwardingProfiles' : ''}`, plain, true, 'user:' + plain.join(','));
    return u;
  }
  // What the template sets for one user: the fields that differ from what the user has now
  function templatePatch(t, tplUser, user, cur, fields) {
    const patch = {};
    for (const f of fields) {
      if (f === 'ForwardingProfiles') {
        if (!Array.isArray(cur.ForwardingProfiles)) throw new Error('3CX did not return the forwarding profiles of this user');
        const next = profilesFor(t.ForwardingProfiles || [], tplUser, user, cur.ForwardingProfiles);
        if (!covers(next, cur.ForwardingProfiles)) patch.ForwardingProfiles = next;
      } else if (!covers(t[f], cur[f])) patch[f] = clone(t[f]);
    }
    return patch;
  }
  // [setting, now, new] for each change of a patch
  function templateRows(cur, patch, peers) {
    return Object.keys(patch).flatMap((f) => (f !== 'ForwardingProfiles' ? [[templateName(f), templateValue(f, cur[f], peers), templateValue(f, patch[f], peers)]]
      : patch[f].map((p) => [p, cur[f].find((x) => x.Id === p.Id)]).filter(([p, was]) => !covers(p, was))
        .map(([p, was]) => [`Forwarding: ${profileName(p)}`, profileSummary(was || {}, peers), profileSummary(p, peers)])));
  }

  function mountTemplate(root, ctx) {
    const kit = toolKit(root, ctx, {
      ticks: true, filters: ['search', 'dept', 'filter'],
      top: `<label>Template user<select data-r="tpl" class="tx-wide"><option value="">Loading...</option></select></label>
        ${SEARCH_FILTER('number, name, 1xx')}${DEPT_FILTER}${SHOW_FILTER()}
        <div style="flex-basis:100%">
          <div class="tx-chips" data-r="sections" style="margin:4px 0">${TEMPLATE_SECTIONS.map((s) =>
            `<label title="${esc(s.about || '')}"><input type="checkbox" data-sec="${s.id}" ${s.on ? 'checked' : ''}> ${esc(s.label)}</label>`).join('')}</div>
          <pre class="tx-report" data-r="preview" style="max-height:140px;overflow:auto"></pre>
        </div>`,
      foot: '<button data-r="apply" class="tx-primary">Copy</button>',
      render: () => render(), load: (fresh) => load(fresh),
      buttons: () => {
        const n = selected.size;
        $('apply').textContent = n ? `Copy to ${plural(n, 'user')}` : 'Copy';
        $('apply').disabled = !n || !tpl || !sections().length;
      },
    });
    const { $, status } = kit;
    let data = { users: [], depts: [] };
    let peers = new Map();
    let tpl = null;           // { user, values } of the template user, as 3CX returns it now
    let selected = new Set(); // user ids as text

    const sections = () => TEMPLATE_SECTIONS.filter((s) => root.querySelector(`[data-sec="${s.id}"]`).checked);
    const person = (u) => `${u.Number} ${u.name}`.trim();
    const L = kit.list({
      selected: () => selected, key: (u) => u.id, csv: 'template-users', empty: () => (data.users.length ? 'No users match the filters.' : ''),
      cols: [
        { id: 'Number', label: 'Number', w: '80px', val: (u) => u.Number, html: (u) => `<b>${esc(u.Number)}</b>` },
        { id: 'Name', label: 'Name', w: 'minmax(180px,1.4fr)', val: (u) => u.name },
        { id: 'Dept', label: 'Department', w: 'minmax(140px,1fr)', val: deptNames },
        { id: 'Email', label: 'E-mail', w: 'minmax(160px,1fr)', val: (u) => u.email, cls: () => 'tx-faint' },
      ],
    });

    async function load() {
      status('Loading users...');
      try {
        [data, peers] = await Promise.all([loadUserList(userQueries('Id,EmailAddress')), loadPeers().catch(() => new Map())]);
        if (kit.closed) return '';
        const keep = $('tpl').value || kit.stored('tpl') || '';
        $('tpl').innerHTML = options(data.users.map((u) => [u.id, person(u)]), 'Choose a user');
        $('tpl').value = keep;
        if ($('tpl').selectedIndex < 0) $('tpl').value = '';
        kit.fill('dept', options(data.depts.map((d) => [d.id, d.name]), 'All departments'));
        selected = new Set([...selected].filter((id) => data.users.some((u) => String(u.id) === id)));
        status(`${plural(data.users.length, 'user')}. Choose the template user, what to copy, and tick the users to copy it to.`);
        await loadTemplate();
        return '';
      } catch (e) {
        status('Error: ' + errorText(e));
        return errorText(e);
      }
    }

    async function loadTemplate() {
      const id = $('tpl').value;
      tpl = null;
      kit.store({ tpl: id });
      if (!id) { $('preview').textContent = 'Choose the template user to see what is copied.'; return render(); }
      const user = data.users.find((u) => String(u.id) === id);
      $('preview').textContent = `Reading ${person(user)}...`;
      render();
      try {
        const values = await readTemplateFields(id, TEMPLATE_SECTIONS.flatMap((s) => s.fields));
        if (kit.closed || $('tpl').value !== id) return;
        tpl = { user, values };
        selected.delete(id);
      } catch (e) { $('preview').textContent = 'Could not read the template user: ' + errorText(e); }
      showTemplate();
      render();
    }

    function showTemplate() {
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
        out.push(`${s.label}: ` + have.map((f) => `${templateName(f)} ${templateValue(f, v[f], peers)}`).join(' · '));
        if (s.about) out.push('  ' + s.about);
      }
      $('preview').textContent = out.join('\n') || 'Tick what to copy.';
    }

    function render() {
      const match = kit.matcher($('search').value), dept = $('dept').value, f = $('filter').value;
      L.draw(data.users.filter((u) => {
        if (String(u.id) === $('tpl').value) return false;
        if (!match(u.Number, () => `${u.Number} ${u.name} ${u.email}`)) return false;
        if (dept && !u.depts.some((d) => d.id === dept)) return false;
        return f !== 'sel' || selected.has(String(u.id));
      }), data.users.length);
    }

    $('apply').onclick = async () => {
      const secs = sections(), fields = secs.flatMap((s) => s.fields).filter((f) => f in (tpl?.values || {}));
      const users = data.users.filter((u) => selected.has(String(u.id)));
      if (!fields.length || !users.length || kit.busy) return;
      // Read every user first, so the preview shows what changes for each of them
      kit.begin();
      const plans = await kit.run(users, {
        verb: 'Reading', label: person, key: (u) => u.id,
        fn: async (u) => { const cur = await readTemplateFields(u.id, fields); return { cur, patch: templatePatch(tpl.values, tpl.user, u, cur, fields) }; },
      });
      kit.end();
      if (kit.closed) return;
      const unread = plans.filter((r) => r.state !== 'ok'), same = plans.filter((r) => r.state === 'ok' && !Object.keys(r.patch).length);
      const todo = plans.filter((r) => r.state === 'ok' && Object.keys(r.patch).length);
      status('');
      if (!todo.length) {
        if (unread.length) kit.showResults(plans.map((r) => (r.state === 'ok' ? { ...r, text: 'already the same' } : r)), 'Reading');
        return tell('Nothing to copy', `${same.length ? `${plural(same.length, 'user')} already ${same.length === 1 ? 'has' : 'have'} these settings.` : ''}${unread.length ? ` ${plural(unread.length, 'user')} could not be read.` : ''}`);
      }
      if (!(await preview({
        title: `Copy from ${person(tpl.user)} to ${plural(todo.length, 'user')}`, note: `This replaces these settings of each user: ${secs.map((s) => s.label.toLowerCase()).join(', ')}.`,
        warn: [secs.some((s) => s.id === 'rec') && 'Call recording is included: check the legal requirements (consent, GDPR) first.',
          same.length && `${plural(same.length, 'user')} already ${same.length === 1 ? 'has' : 'have'} these settings and ${same.length === 1 ? 'is' : 'are'} left out.`,
          unread.length && `${plural(unread.length, 'user')} could not be read and ${unread.length === 1 ? 'is' : 'are'} left out: ${unread.map((r) => r.label).join(', ')}.`],
        head: ['User', 'Setting', 'Now', 'New'], rows: todo.flatMap((r) => templateRows(r.cur, r.patch, peers).map((x) => [r.label, ...x])), action: 'Copy', file: 'template',
      }))) return;
      await kit.batch({
        title: `Copy from ${tpl.user.Number}`, items: todo.map((r) => r.item), noun: 'user', done: 'have the settings of the template', rest: 'The others stay selected.',
        label: person, key: (u) => u.id,
        fn: async (u, undo) => {
          const target = { read: () => readTemplateFields(u.id, fields), write: (f) => api(`/Users(${u.id})`, patchOf(u.id, f)) };
          const cur = await target.read(), patch = templatePatch(tpl.values, tpl.user, u, cur, fields);
          if (!Object.keys(patch).length) return { text: 'already the same' };
          return writeFields({ undo, key: String(u.id), label: person(u), rows: templateRows(cur, patch, peers).map(([w, was, now]) => [w, now, was]), target, was: cur, sent: patch, name: templateName });
        },
        after: (results) => results.forEach((r) => { if (r.state === 'ok') selected.delete(String(r.item.id)); }),
      });
    };

    $('sections').addEventListener('change', () => { showTemplate(); kit.sync(); });
    $('tpl').onchange = () => { kit.hideResults(); loadTemplate(); };
    load();
    return kit.handle();
  }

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

  // =====================================================================
  // Tool: DID numbers (add many numbers to a trunk, route and name many numbers at once)
  // =====================================================================
  // A trunk lists its numbers in Trunks.DidNumbers; adding numbers sends the trunk's whole list back with the new ones
  // (PATCH Trunks). Each number is routed by an inbound rule (InboundRules: Data = the number, a destination for
  // office hours, out of office hours and holidays); DidNumbers lists every number with its rule (RoutingRule).
  // The web meeting bridge trunk is left out (see isWebMeetingTrunk).
  // Routing a number changes its rule (PATCH) or creates one (POST), shaped like the PBX's other DID rules.
  // The name of a number is the name of its rule (RuleName). The 3CX console sets it with the pencil at the number on its
  // destination (Pbx.SetRoutes sends it as DisplayName), and RuleName is the only field 3CX has for it, so the tool writes
  // that (PATCH InboundRules). A number without a route has no rule, so it can only get a name once it is routed.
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

  const RULE_DESTS = ['OfficeHoursDestination', 'OutOfOfficeHoursDestination', 'HolidaysDestination'];
  const inboundDests = (id) => entityFields(`/InboundRules(${id})`, id, `?$select=Id,${RULE_DESTS}`);
  const trunkDids = async (id) => (stripOdata(await api(`/Trunks(${id})?$select=Id,DidNumbers`)).DidNumbers || []).map(String);
  const setTrunkDids = (id, list) => api(`/Trunks(${id})`, patchOf(id, { DidNumbers: list }));
  // The rules that route a number, as 3CX has them now
  const rulesFor = async (number) => (await getAll(`/InboundRules?$select=Id,Data&$filter=Data eq '${String(number).replace(/'/g, "''")}'`)).map(stripOdata);
  const ruleName = (id) => entityFields(`/InboundRules(${id})`, id, '?$select=Id,RuleName');
  // A pasted number is found by its digits: Excel drops the leading 0 of 0201234567 and the + of +31201234567
  const didDigits = (s) => String(s ?? '').replace(/\D/g, '').replace(/^0+/, '');
  // Column titles of a pasted list of names, in English and Dutch (Export CSV has Number and Name)
  const DID_HEADERS = {
    number: ['number', 'did', 'did number', 'ddi', 'ddi number', 'phone number', 'nummer', 'did nummer', 'telefoonnummer', 'number of the did'],
    name: ['name', 'display name', 'description', 'label', 'rule', 'rule name', 'naam', 'weergavenaam', 'omschrijving', 'beschrijving'],
  };

  function mountDids(root, ctx) {
    const kit = toolKit(root, ctx, {
      ticks: true, filters: ['search', 'trunk', 'filter'],
      top: `${SEARCH_FILTER('number, name, destination')}
        <label>Trunk<select data-r="trunk"><option value="">All trunks</option></select></label>
        <label>Show
          <select data-r="filter"><option value="">All numbers</option><option value="free">Without a route</option><option value="routed">With a route</option><option value="changed">Changed names</option><option value="sel">Selected only</option></select>
        </label>`,
      tools: `<button data-r="add">Add numbers</button><span class="tx-sep"></span><button data-r="assign">Route</button><button data-r="unroute">Remove route</button>
        <span class="tx-sep"></span><button data-r="name">Set name</button><button data-r="paste">Paste names</button><button data-r="revert">Discard changes</button>`,
      foot: '<button data-r="save" class="tx-primary">Save names</button>',
      render: () => render(), load: (fresh) => load(fresh), dirty: () => pending.size > 0,
      buttons: () => {
        const n = selected.size, routed = rows.filter((x) => selected.has(x.key) && x.rule?.Id != null).length;
        $('assign').textContent = n ? `Route ${plural(n, 'number')}` : 'Route';
        $('assign').disabled = !n;
        $('unroute').disabled = !routed;
        $('name').disabled = !routed;
        $('name').textContent = routed ? `Name ${plural(routed, 'number')}` : 'Set name';
        $('add').disabled = !trunks.length;
        $('revert').disabled = $('save').disabled = !pending.size;
        $('save').textContent = pending.size ? `Save ${plural(pending.size, 'name')}` : 'Save names';
      },
    });
    const { $, status } = kit;
    let trunks = [];   // { id, number, name, dids: [] }
    let rows = [];     // { key, number, trunk, rule }
    let rules = [];
    let peers = new Map();
    let selected = new Set(); // row keys
    let pending = new Map();  // row key -> the new name, not saved yet
    let cur = null;           // { k, edit, typed }: the row whose name has the focus; edit: typing in it

    const dest = (row) => destText(row.rule?.OfficeHoursDestination, peers);
    const ooo = (row) => {
      const r = row.rule;
      if (!r || !r.OutOfOfficeHoursDestination || destKey(r.OutOfOfficeHoursDestination) === destKey(r.OfficeHoursDestination)) return '';
      return destText(r.OutOfOfficeHoursDestination, peers);
    };

    // --- Names ---
    const origName = (x) => String(x.rule?.RuleName ?? '');
    const nameOf = (x) => (pending.has(x.key) ? pending.get(x.key) : origName(x));
    const nameLock = (x) => (x.rule?.Id == null ? 'no route yet: route it first, then it can get a name' : '');
    const nameBad = (x) => (pending.has(x.key) && !pending.get(x.key) ? 'a name is needed' : '');
    // Mark a new name; the name 3CX has removes the mark. Returns '' or why it can't
    function stage(x, v) {
      v = String(v ?? '').replace(/\s+/g, ' ').trim();
      if (nameLock(x)) return nameLock(x);
      if (v === origName(x)) pending.delete(x.key); else pending.set(x.key, v);
      return '';
    }
    // What the destination of a number is called, for {dest}: the name of the user, queue, ..., or the external number
    function destName(d) {
      if (!d?.To) return '';
      if (d.To === 'External') return String(d.External || d.Number || '');
      if (!DEST_NUMBERED.has(d.To)) return DEST_LABEL[d.To] || d.To;
      const n = String(d.Number ?? '');
      return peers.get(n)?.name || d.Name || n;
    }
    // A name from a pattern: {dest} the name of where the number goes, {ext} its extension number, {number} the number
    const fillName = (pattern, x) => {
      const d = x.rule?.OfficeHoursDestination;
      const part = { dest: destName(d), ext: DEST_NUMBERED.has(d?.To) ? String(d.Number ?? '') : '', number: x.number };
      return String(pattern).replace(/\{(dest|ext|number)\}/gi, (_, t) => part[t.toLowerCase()]).replace(/\s+/g, ' ').trim();
    };
    const nameCell = (x) => {
      if (cur?.edit && cur.k === x.key) return `<input class="tx-in" data-in="name" value="${esc(nameOf(x))}" aria-label="Name of ${esc(x.number)}">`;
      const why = nameLock(x) || nameBad(x);
      return `<span class="tx-cell${nameBad(x) ? ' tx-no' : ''}${cur?.k === x.key ? ' tx-cur' : ''}" data-f="name" tabindex="-1"${why ? ` title="${esc(why)}"` : ''}>${esc(nameOf(x)) || '&nbsp;'}</span>`;
    };

    const L = kit.list({
      selected: () => selected, key: (x) => x.key, csv: 'dids', onTick: kit.hidePanel, extra: () => (pending.size ? ` · ${pending.size} changed` : ''),
      empty: () => (rows.length ? 'No numbers match the filters.' : 'No DID numbers. Use Add numbers to add them to a trunk.'),
      cols: [
        { id: 'Number', label: 'Number', w: 'minmax(130px,.8fr)', val: (x) => x.number, html: (x) => `<b>${esc(x.number)}</b>` },
        { id: 'Name', label: 'Name', w: 'minmax(150px,1fr)', val: nameOf, html: (x) => nameCell(x), title: () => '',
          cls: (x) => `tx-ed${pending.has(x.key) ? ' tx-chg' : ''}${nameLock(x) ? ' tx-faint' : ''}` },
        { id: 'Trunk', label: 'Trunk', w: 'minmax(120px,.8fr)', val: (x) => x.trunk?.name || '' },
        { id: 'Dest', label: 'Goes to', w: 'minmax(180px,1.3fr)', val: (x) => (x.rule ? dest(x) : ''), html: (x) => (x.rule ? esc(dest(x)) : '<span class="tx-faint">No route</span>') },
        { id: 'Ooo', label: 'Out of office hours', w: 'minmax(150px,1fr)', val: ooo },
      ],
      onClick: (e, x) => {
        const c = e.target.closest('[data-f], [data-in]');
        if (!c || (c.dataset.f && nameLock(x))) return false; // a number without a route: the click ticks it
        if (c.dataset.f) go(x.key, true);
        return true;
      },
    });

    async function load(fresh = false) {
      status('Loading numbers...');
      try {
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
        kit.note(bridgeNumbers.size ? `${plural(bridgeNumbers.size, 'number')} of the web meeting bridge (${bridges.map((x) => x.Gateway?.Name || x.Number).join(', ')}) ` +
          `${bridgeNumbers.size === 1 ? 'is' : 'are'} not shown: those are dial-in numbers for web meetings.` : '');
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
        rows = [...byKey.values()];
        selected = new Set([...selected].filter((k) => byKey.has(k)));
        // Names not saved yet stay marked, unless 3CX has them by now (Reload starts afresh)
        const keep = fresh ? [] : [...pending];
        pending = new Map();
        for (const [k, v] of keep) if (byKey.has(k)) stage(byKey.get(k), v);
        if (cur && !byKey.has(cur.k)) cur = null;
        kit.fill('trunk', options(trunks.map((x) => [x.id, `${x.name} (${x.dids.length})`]), 'All trunks'));
        render();
        status(`${plural(rows.length, 'number')} on ${plural(trunks.length, 'trunk')}, ${rows.filter((x) => !x.rule).length} without a route. Click a name to change it.`);
        return '';
      } catch (e) {
        status('Error: ' + errorText(e));
        return errorText(e);
      }
    }

    function render() {
      const match = kit.matcher($('search').value), tr = $('trunk').value, f = $('filter').value;
      L.draw(rows.filter((x) => {
        if (tr && String(x.trunk?.id) !== tr) return false;
        if (f === 'free' && x.rule) return false;
        if (f === 'routed' && !x.rule) return false;
        if (f === 'changed' && !pending.has(x.key)) return false;
        if (f === 'sel' && !selected.has(x.key)) return false;
        return match(x.number, () => `${x.number} ${nameOf(x)} ${dest(x)} ${ooo(x)}`);
      }), rows.length);
      focusCur();
    }

    // --- The name with the focus, and typing in it (like the Users sheet, with one column) ---
    const cellEl = () => cur && $('list').querySelector(`.tx-r[data-k="${cur.k}"] [data-${cur.edit ? 'in' : 'f'}="name"]`);
    // force: also when the focus is somewhere else, such as in Search (a filter draws the list again while typing there)
    function focusCur(force = false) {
      const el = cellEl(), at = document.activeElement;
      if (!el || (!force && at && at !== document.body && !$('list').contains(at))) return;
      el.focus();
      if (el.tagName === 'INPUT' && cur.typed != null) { el.value = cur.typed; cur.typed = null; }
    }
    // What was typed in the name being edited is marked
    function keepTyped() {
      const el = cur?.edit && cellEl(), x = el && rows.find((r) => r.key === cur.k);
      if (!x) return;
      const why = stage(x, el.value);
      if (why) status(`${x.number}: ${why}`);
      kit.sync();
    }
    function go(k, edit = false, typed = null) {
      keepTyped();
      const was = cur?.k;
      cur = { k, edit, typed };
      L.refresh([...new Set([was, k].filter(Boolean))]);
      focusCur(true);
    }
    // To the name dr rows further, without typing in it
    function move(dr) {
      const list = L.shown, i = list.findIndex((r) => r.key === cur.k), was = cur.k;
      cur = { k: list[Math.max(0, Math.min(list.length - 1, i + dr))]?.key ?? was, edit: false };
      L.refresh([...new Set([was, cur.k])]);
      focusCur(true);
    }
    $('list').addEventListener('keydown', (e) => {
      if (!cur || kit.busy || !e.target.closest('[data-f], [data-in]')) return;
      const x = rows.find((r) => r.key === cur.k);
      if (!x) return;
      if (cur.edit) {
        if (e.key === 'Enter' || e.key === 'Tab') { e.preventDefault(); keepTyped(); move(e.shiftKey ? -1 : 1); }
        else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); move(0); }
        return;
      }
      if (e.key === 'ArrowUp' || e.key === 'ArrowDown') { e.preventDefault(); move(e.key === 'ArrowUp' ? -1 : 1); }
      else if (nameLock(x)) return;
      else if (e.key === 'Enter' || e.key === 'F2') { e.preventDefault(); go(cur.k, true); }
      else if (e.key === 'Delete' || e.key === 'Backspace') { e.preventDefault(); go(cur.k, true, ''); }
      else if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) { e.preventDefault(); go(cur.k, true, e.key); }
    });
    // Leaving a name keeps what was typed, wherever the focus goes
    $('list').addEventListener('focusout', (e) => {
      if (!cur?.edit || !e.target.matches('[data-in]') || $('list').contains(e.relatedTarget)) return;
      setTimeout(() => {
        if (!cur?.edit || document.activeElement === cellEl()) return;
        keepTyped();
        cur.edit = false;
        L.refresh([cur.k]);
      }, 0);
    });

    // A list of numbers with names: two columns, with or without titles (Export CSV with the names filled in works too).
    // Resolves { marks: [[row, name]], missing: numbers not found } or { error }
    function readNames(table) {
      const head = (table[0] || []).map((h) => String(h).toLowerCase().replace(/[_.-]/g, ' ').replace(/\s+/g, ' ').trim());
      let num = head.findIndex((h) => DID_HEADERS.number.includes(h)), name = head.findIndex((h) => DID_HEADERS.name.includes(h));
      const known = num >= 0 || name >= 0;
      if (num < 0) num = name === 0 ? 1 : 0;
      if (name < 0) name = num === 0 ? 1 : 0;
      // A first row without digits where the number should be is a row of titles too
      const titled = known || !/\d/.test(table[0]?.[num] ?? '');
      const lines = (titled ? table.slice(1) : table).filter((r) => r.some(Boolean));
      if (!lines.length) return { error: titled && table.length ? 'Only a title row: add the numbers below it.' : '' };
      if (lines.every((r) => r.length < 2)) return { error: 'Two columns are needed: the number and its name.' };
      const byDigits = new Map();
      for (const x of rows) { const d = didDigits(x.number); byDigits.set(d, [...(byDigits.get(d) || []), x]); }
      const marks = [], missing = [];
      for (const r of lines) {
        const d = didDigits(r[num]), found = (d && byDigits.get(d)) || [];
        if (!found.length) missing.push(r[num] || '(empty)');
        for (const x of found) marks.push([x, r[name] ?? '']);
      }
      return { marks, missing };
    }
    // Mark the names of a list; resolves what was not taken over
    const markNames = (marks) => marks.map(([x, v]) => [x, stage(x, v)]).filter(([, why]) => why).map(([x, why]) => `${x.number} (${why})`);

    // Paste into a name: one column goes down from there; two or more columns are a list of numbers and names
    $('list').addEventListener('paste', (e) => {
      const text = e.clipboardData?.getData('text/plain') ?? '';
      if (!cur || kit.busy || !e.target.closest('[data-f], [data-in]') || (cur.edit && !/[\t\n]/.test(text.replace(/\r?\n$/, '')))) return;
      e.preventDefault();
      keepTyped();
      cur.k = e.target.closest('.tx-r[data-k]')?.dataset.k ?? cur.k; // the name it was pasted into
      const block = text.includes('\t') ? parseTable(text).rows : text.replace(/\r\n?/g, '\n').replace(/\n+$/, '').split('\n').map((l) => [l]);
      let done, why, missing = [];
      if (block.some((r) => r.length > 1)) {
        const x = readNames(block);
        if (x.error) { status(x.error); return; }
        why = markNames(x.marks);
        done = x.marks.length - why.length;
        missing = x.missing;
      } else {
        const r0 = Math.max(0, L.shown.findIndex((r) => r.key === cur.k));
        const marks = block.map(([v], i) => [L.shown[r0 + i], v]).filter(([x]) => x);
        why = markNames(marks);
        done = marks.length - why.length;
        if (marks.length < block.length) why.push(`${plural(block.length - marks.length, 'name')} (no number below)`);
      }
      cur.edit = false;
      render();
      status(`${plural(done, 'name')} pasted. Check them and click Save.${why.length ? `\nNot taken over: ${few(why, 8)}` : ''}${missing.length ? `\nNot found: ${few(missing)}` : ''}`);
    });

    // --- One name, or a pattern, for the ticked numbers ---
    $('name').onclick = () => {
      const sel = rows.filter((x) => selected.has(x.key) && !nameLock(x)), skipped = rows.filter((x) => selected.has(x.key) && nameLock(x));
      if (!sel.length || kit.busy) return;
      const P = kit.panel(`
        <div class="tx-panel-h">Name ${plural(sel.length, 'number')}</div>
        <div class="tx-prow"><label>Name<input data-p="v" value="{dest}" style="width:280px"></label>
          <span class="tx-muted">Insert:</span><button data-p="t-dest" data-t="{dest}" title="The name of the user, queue, ... the number goes to">Destination name</button>
          <button data-p="t-ext" data-t="{ext}" title="The extension number the number goes to">Extension</button><button data-p="t-number" data-t="{number}" title="The DID number itself">Number</button></div>
        <div class="tx-muted"><code>{dest}</code> becomes the name of where each number goes during office hours, <code>{ext}</code> its extension number and
          <code>{number}</code> the number itself, so <code>{dest}</code> names every number after its user or queue. Without these, every number gets the same name.</div>
        <div class="tx-muted" data-p="info" style="margin:6px 0 10px"></div>
        <div class="tx-prow" style="margin:0"><button data-p="go" class="tx-primary">Mark changes</button><button data-p="cancel">Cancel</button><span class="tx-muted">Nothing is saved until you click Save.</span></div>`);
      const plan = () => sel.map((x) => [x, fillName(P('v').value, x)]);
      const info = () => {
        const pl = plan(), ok = pl.filter(([, v]) => v), empty = pl.filter(([, v]) => !v);
        P('info').textContent = (ok.length ? `For example: ${ok.slice(0, 3).map(([x, v]) => `${x.number} → ${v}`).join(', ')}${ok.length > 3 ? ', …' : ''}.` : '') +
          (empty.length ? ` ${plural(empty.length, 'number')} would get no name and ${empty.length === 1 ? 'is' : 'are'} skipped: ${few(empty.map(([x]) => x.number), 5)}.` : '') +
          (skipped.length ? ` ${plural(skipped.length, 'ticked number')} without a route ${skipped.length === 1 ? 'is' : 'are'} left out.` : '');
        P('go').disabled = !ok.length;
        P('go').textContent = ok.length ? `Mark ${plural(ok.length, 'name')}` : 'Mark changes';
      };
      for (const t of ['t-dest', 't-ext', 't-number']) {
        P(t).onclick = () => {
          const el = P('v'), at = el.selectionStart ?? el.value.length, end = el.selectionEnd ?? at;
          el.value = el.value.slice(0, at) + P(t).dataset.t + el.value.slice(end);
          el.focus();
          el.setSelectionRange?.(at + P(t).dataset.t.length, at + P(t).dataset.t.length);
          info();
        };
      }
      P('v').oninput = info;
      P('v').onkeydown = (e) => { if (e.key === 'Enter' && !P('go').disabled) { e.preventDefault(); P('go').click(); } };
      P('cancel').onclick = kit.hidePanel;
      P('go').onclick = () => {
        const marks = plan().filter(([, v]) => v);
        markNames(marks);
        kit.hidePanel();
        render();
        status(`${plural(marks.length, 'name')} marked. Check them and click Save.`);
      };
      P('v').focus();
      P('v').select();
      info();
    };

    // --- A list of numbers and names, from Excel or a CSV ---
    $('paste').onclick = () => {
      const P = kit.panel(`
        <div class="tx-panel-h">Paste names</div>
        <div class="tx-muted" style="margin-bottom:6px">Copy two columns from Excel: the number and its name, with or without titles. A file from Export CSV with the
          Name column filled in works too. A number is found by its digits, also when Excel dropped its leading 0 or +.</div>
        <textarea data-p="text" rows="6" placeholder="Number&#9;Name&#10;3100001000&#9;Reception&#10;3100001001&#9;Sales"></textarea>
        <div class="tx-muted" data-p="info" style="margin:6px 0 10px"></div>
        <div class="tx-prow" style="margin:0"><button data-p="go" class="tx-primary" disabled>Mark changes</button><button data-p="cancel">Cancel</button><span class="tx-muted">Nothing is saved until you click Save.</span></div>`);
      const read = () => { const t = parseTable(P('text').value).rows; return t.length ? readNames(t) : { error: '' }; };
      P('text').oninput = () => {
        const x = read(), ok = (x.marks || []).filter(([r]) => !nameLock(r)), off = (x.marks || []).filter(([r]) => nameLock(r));
        P('go').disabled = !!x.error || !ok.length;
        P('info').className = x.error ? 'tx-no' : 'tx-muted';
        P('info').textContent = x.error ?? `${plural(ok.length, 'number')} found.` +
          (off.length ? ` Without a route, so no name yet: ${few(off.map(([r]) => r.number))}.` : '') + (x.missing.length ? ` Not found: ${few(x.missing)}.` : '');
      };
      P('cancel').onclick = kit.hidePanel;
      P('go').onclick = () => {
        const x = read();
        if (x.error) return;
        const why = markNames(x.marks);
        kit.hidePanel();
        render();
        status(`${plural(x.marks.length - why.length, 'name')} marked. Check them and click Save.${why.length ? `\nNot taken over: ${few(why, 8)}` : ''}` +
          (x.missing.length ? `\nNot found: ${few(x.missing)}` : ''));
      };
      P('text').focus();
    };
    $('revert').onclick = () => { pending = new Map(); cur = null; render(); kit.sync(); };

    // --- Save the names: one PATCH per rule, read back ---
    $('save').onclick = async () => {
      if (cur?.edit) { keepTyped(); cur.edit = false; }
      const todo = rows.filter((x) => pending.has(x.key) && x.rule?.Id != null);
      if (!todo.length || kit.busy) return render();
      const bad = todo.filter(nameBad);
      if (bad.length) { render(); return tell('Check the red names', `Every number needs a name. Empty now: ${few(bad.map((x) => x.number))}`); }
      // A rule that routes the number on two trunks is written once, with the name typed last
      const items = [...new Map(todo.map((x) => [x.rule.Id, x])).values()];
      if (!(await preview({
        title: `Name ${plural(items.length, 'number')}`, head: ['Number', 'Goes to', 'Now', 'New'], action: 'Save', file: 'did-names',
        note: 'The name of a number is the name of its inbound rule. 3CX shows it with the number at its destination.',
        rows: items.map((x) => [x.number, dest(x), origName(x) || 'empty', nameOf(x)]),
      }))) return;
      cur = null;
      await kit.batch({
        title: 'Name numbers', items, noun: 'name', done: 'saved', rest: 'What was not saved is still marked in green.',
        label: (x) => `${x.number}: ${nameOf(x)}`, key: (x) => x.key,
        fn: (x, undo) => writeFields({ undo, key: x.key, label: x.number, rows: [['Name', nameOf(x), origName(x) || 'empty']], target: ruleName(x.rule.Id),
          sent: { RuleName: nameOf(x) }, name: () => 'the name' }),
        after: (results) => results.forEach((r) => { if (r.state === 'ok') pending.delete(r.key); }),
      });
    };

    // --- Add numbers to a trunk ---
    $('add').onclick = () => {
      const P = kit.panel(`
        <div class="tx-panel-h">Add numbers to a trunk</div>
        <div class="tx-prow"><label>Trunk<select data-p="trunk" class="tx-wide">${options(trunks.map((x) => [x.id, `${x.name} (${x.dids.length} numbers)`]))}</select></label></div>
        <label>Numbers: one per line, or separated by commas. A range: <code>3100001000-999</code> or <code>3100001000-3100001999</code>
          <textarea data-p="text" rows="4" placeholder="3100001000-999"></textarea></label>
        <div class="tx-muted" data-p="info" style="margin:6px 0 10px"></div>
        <div class="tx-prow" style="margin:0"><button data-p="go" class="tx-primary" disabled>Add</button><button data-p="cancel">Cancel</button></div>`);
      if ($('trunk').value) P('trunk').value = $('trunk').value;
      const parsed = () => {
        const { numbers, errors } = parseDids(P('text').value);
        const tr = trunks.find((x) => String(x.id) === P('trunk').value), have = new Set(tr?.dids.map(String));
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
      P('cancel').onclick = kit.hidePanel;
      P('go').onclick = async () => {
        const { tr, add, errors } = parsed();
        if (errors.length || !add.length || kit.busy) return;
        if (!(await preview({ title: `Add ${plural(add.length, 'number')} to trunk ${tr.name}`, head: ['Number', 'Trunk'], rows: add.map((n) => [n, tr.name]), action: 'Add', file: 'new-dids' }))) return;
        await kit.batch({
          title: `Add numbers to ${tr.name}`, items: [tr], noun: 'trunk', verb: 'Adding to', done: 'updated', label: () => `${tr.name}: ${plural(add.length, 'number')}`,
          fn: async (_, undo) => {
            // The trunk's list as 3CX has it now, so numbers added elsewhere in the meantime are kept
            await setTrunkDids(tr.id, [...new Set([...(await trunkDids(tr.id)), ...add])]);
            undo.add({ label: tr.name, rows: add.map((n) => [n, 'on the trunk', 'removed']), fn: async () => {
              // A number that has a route by now stays
              const routed = new Set();
              for (const n of add) if ((await rulesFor(n)).length) routed.add(n);
              await setTrunkDids(tr.id, (await trunkDids(tr.id)).filter((n) => !add.includes(n) || routed.has(n)));
              return routed.size ? `${plural(routed.size, 'number')} with a route now stayed: ${[...routed].slice(0, 10).join(', ')}` : '';
            } });
            const after = new Set(await trunkDids(tr.id)), lost = add.filter((n) => !after.has(n));
            return lost.length ? { state: 'warn', text: `3CX did not keep ${plural(lost.length, 'number')}: ${lost.slice(0, 10).join(', ')}` } : { text: 'Tick them and use Route to send them to a user, queue or other destination.' };
          },
          after: ([r]) => { if (r.state !== 'fail') kit.setFilters({ trunk: String(tr.id), filter: 'free' }); },
        });
      };
      info();
    };

    // --- Route numbers ---
    $('assign').onclick = () => {
      const sel = rows.filter((x) => selected.has(x.key));
      if (!sel.length || kit.busy) return;
      // Default: the most common length of user extension numbers
      const lens = new Map();
      for (const p of peers.values()) if (p.type === 'Extension') lens.set(p.number.length, (lens.get(p.number.length) || 0) + 1);
      const common = [...lens].sort((a, b) => b[1] - a[1])[0]?.[0] || 3;
      const P = kit.panel(`
        <div class="tx-panel-h">Route ${plural(sel.length, 'number')}</div>
        <div class="tx-prow">
          <label>How<select data-p="mode"><option value="one">All to one destination</option><option value="tail">Each to the extension in its last digits</option></select></label>
          <label data-p="one-w">Destination${destField('dest', peers, { none: false })}</label>
          <label data-p="tail-w" style="display:none">Last digits<input data-p="digits" type="number" min="1" max="8" value="${common}" style="width:80px"></label>
        </div>
        <label class="tx-inline"><input type="checkbox" data-p="all" checked> Also out of office hours and on holidays (the destination's own office hours then apply)</label>
        <label class="tx-inline"><input type="checkbox" data-p="cid"> Make the number the outbound caller ID of the user it goes to</label>
        <div class="tx-muted" data-p="info" style="margin-top:10px"></div>
        <div class="tx-prow" style="margin:10px 0 0"><button data-p="go" class="tx-primary">Route</button><button data-p="cancel">Cancel</button></div>`);
      const D = wireDest(P, 'dest');
      // The destination for each number, or why it has none
      const plan = () => sel.map((x) => {
        if (P('mode').value === 'one') return { x, d: D.valid() ? D.get(peers) : null, why: 'enter the external number' };
        const n = Number(P('digits').value) || 0, tail = x.number.slice(-n), p = peers.get(tail);
        if (!n || !p || !DID_TARGET[p.type]) return { x, d: null, why: `no extension ${tail}` };
        return { x, d: { To: DID_TARGET[p.type], Number: p.number, Name: p.name, Type: p.type } };
      });
      const info = () => {
        P('one-w').style.display = P('mode').value === 'one' ? '' : 'none';
        P('tail-w').style.display = P('mode').value === 'tail' ? '' : 'none';
        const pl = plan(), ok = pl.filter((p) => p.d);
        P('info').textContent = ok.length < pl.length ? `${pl.length - ok.length} skipped: ${pl.filter((p) => !p.d).slice(0, 5).map((p) => `${p.x.number} (${p.why})`).join(', ')}${pl.length - ok.length > 5 ? ', …' : ''}` : '';
        P('go').disabled = !ok.length;
        P('go').textContent = ok.length ? `Route ${plural(ok.length, 'number')}` : 'Route';
      };
      for (const n of ['mode', 'dest', 'dest-ext', 'digits']) { P(n).addEventListener('input', info); P(n).addEventListener('change', info); }
      P('cancel').onclick = kit.hidePanel;
      P('go').onclick = () => route(plan().filter((p) => p.d), P('all').checked, P('cid').checked);
      info();
    };

    async function route(todo, all, cid) {
      if (!todo.length || kit.busy) return;
      const moving = todo.filter((p) => p.x.rule);
      // Outbound caller ID: per user the last number routed to that user
      const cids = cid ? [...new Map(todo.filter((p) => p.d.To === 'Extension').map((p) => [p.d.Number, p.x.number]))] : [];
      if (!(await preview({
        title: `Route ${plural(todo.length, 'number')}`, warn: [moving.length && `${plural(moving.length, 'number')} ${moving.length === 1 ? 'has' : 'have'} a route now, which changes.`],
        head: ['Number', 'What', 'Now', 'New'], action: 'Route', file: 'did-routes',
        rows: [...todo.map((p) => [p.x.number, 'Goes to', p.x.rule ? dest(p.x) : 'no route', destText(p.d, peers)]),
          ...cids.map(([ext, number]) => [ext, 'Outbound caller ID of the user', peers.get(ext)?.name || '', number])],
      }))) return;
      // A new rule looks like the PBX's other DID rules; without one, like the console's defaults
      const like = rules.find((r) => r.Condition === 'BasedOnDID') || {};
      const base = {
        Condition: 'BasedOnDID', CallType: like.CallType || 'AllCalls',
        AlterDestinationDuringOutOfOfficeHours: like.AlterDestinationDuringOutOfOfficeHours ?? false,
        AlterDestinationDuringHolidays: like.AlterDestinationDuringHolidays ?? false,
        ...(like.Hours ? { Hours: clone(like.Hours) } : {}),
      };
      const items = [...todo.map((p) => ({ p })), ...cids.map(([ext, number]) => ({ ext, number }))];
      await kit.batch({
        title: 'Route numbers', items, noun: 'change', verb: 'Routing', done: 'done', rest: 'The others stay selected.',
        label: (it) => (it.p ? `${it.p.x.number} → ${destText(it.p.d, peers)}` : `Caller ID of ${it.ext}: ${it.number}`), key: (it) => (it.p ? it.p.x.key : null),
        fn: async (it, undo) => {
          if (it.ext) {
            const u = peers.get(it.ext), target = entityFields(`/Users(${u.id})`, u.id, '?$select=Id,OutboundCallerID'), was = await target.read();
            return writeFields({ undo, label: `Caller ID of ${it.ext}`, rows: [['Outbound caller ID', it.number, was.OutboundCallerID || 'empty']], target, was,
              sent: { OutboundCallerID: it.number }, name: () => 'the caller ID' });
          }
          const { x, d } = it.p, dests = { OfficeHoursDestination: d, ...(all || !x.rule ? { OutOfOfficeHoursDestination: d, HolidaysDestination: d } : {}) };
          if (x.rule?.Id != null) {
            return writeFields({ undo, key: x.key, label: x.number, rows: [['Goes to', destText(d, peers), dest(x)]], target: inboundDests(x.rule.Id), sent: dests, name: (k) => ROUTE_LABEL[k] || k });
          }
          const made = await api('/InboundRules', { method: 'POST', body: JSON.stringify({ ...base, RuleName: x.number, Data: x.number, TrunkDN: { Id: x.trunk.id, Number: x.trunk.number }, ...dests }) });
          const id = made?.Id ?? (await rulesFor(x.number)).pop()?.Id;
          if (id == null) return { state: 'warn', text: '3CX accepted the rule, but it was not found afterwards: Reload to check' };
          undo.add({ key: x.key, label: x.number, rows: [['Goes to', destText(d, peers), 'no route']], fn: async () => {
            if (!covers(dests, await inboundDests(id).read())) throw new Error('the route was changed after this run, so it is left as it is');
            await api(`/InboundRules(${id})`, { method: 'DELETE' });
          } });
          return covers(dests, await inboundDests(id).read()) ? {} : { state: 'warn', text: '3CX shows another destination' };
        },
        after: (results) => results.forEach((r) => { if (r.state === 'ok' && r.key) selected.delete(r.key); }),
      });
    }

    $('unroute').onclick = async () => {
      const sel = rows.filter((x) => selected.has(x.key) && x.rule?.Id != null);
      if (!sel.length || kit.busy) return;
      if (!(await preview({
        title: `Remove the route of ${plural(sel.length, 'number')}`, note: 'Calls to them then have no destination. The numbers stay on their trunk.',
        head: ['Number', 'Now', 'New'], rows: sel.map((x) => [x.number, dest(x), 'no route']), action: 'Remove route', danger: true, file: 'did-routes',
      }))) return;
      await kit.batch({
        title: 'Remove routes', items: sel, noun: 'number', verb: 'Removing the route of', done: 'have no route now', label: (x) => x.number, key: (x) => x.key,
        fn: async (x, undo) => {
          const { Id, ...rule } = x.rule;
          await api(`/InboundRules(${Id})`, { method: 'DELETE' });
          undo.add({ key: x.key, label: x.number, rows: [['Goes to', 'no route', dest(x)]], fn: async () => {
            if ((await rulesFor(x.number)).length) throw new Error('has a route again, so it is left as it is');
            await api('/InboundRules', { method: 'POST', body: JSON.stringify({ ...rule, TrunkDN: rule.TrunkDN ? { Id: rule.TrunkDN.Id, Number: rule.TrunkDN.Number } : undefined }) });
          } });
          return (await rulesFor(x.number)).some((r) => r.Id === Id) ? { state: 'warn', text: '3CX still has the rule' } : {};
        },
      });
    };

    load();
    return kit.handle();
  }

  // =====================================================================
  // Tool: Call handling (queues, ring groups and digital receptionists: settings side by side, copy, duplicate, renumber,
  // delete)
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
  const IVRTYPE_LABEL = { Default: 'Standard', CodeBased: 'Call flow', ScriptBased: 'Script', Wakeup: 'Wake-up call' };
  const IVRKEY_LABEL = { EndCall: 'End call', Extension: '', RingGroup: 'Ring group', Queue: 'Queue', IVR: 'Digital receptionist', VoiceMail: 'Voicemail', CallByName: 'Dial by name', RepeatPrompt: 'Repeat the prompt', CustomInput: 'Custom input' };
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
    // A key goes to ForwardDN as ForwardType says (a type and a number, not a destination): shown, not changed here
    ivr: { label: 'Digital receptionists', one: 'digital receptionist', entity: 'Receptionists', members: 'Forwards', count: 'Keys', expand: 'Forwards', width: 0, fields: [
      { key: 'PromptFilename', label: 'Prompt', long: 'Menu prompt', type: 'file', w: 'minmax(150px,1fr)' },
      { key: 'Timeout', label: 'Wait (s)', long: 'Seconds to wait for a key', type: 'int', w: '80px' },
      { key: 'TimeoutForwardDN', label: 'If no key', long: 'Where a call goes when no key is pressed', type: 'ivrkey', typeField: 'TimeoutForwardType', ro: true, w: 'minmax(170px,1.1fr)' },
      { key: 'TimeoutForwardType', hidden: true },
      { key: 'InvalidKeyForwardDN', label: 'Wrong key', long: 'Where a call goes after a key without a choice', type: 'text', ro: true, w: '100px' },
      { key: 'IVRType', label: 'Type', type: 'enum', values: IVRTYPE_LABEL, ro: true, w: '110px' },
    ] },
  };
  const ivrKeyText = (type, dn, peers) => (IVR_NUMBERED.has(type) ? `${type === 'VoiceMail' ? 'Voicemail ' : type === 'Extension' ? '' : (IVRKEY_LABEL[type] || type) + ' '}${dn ?? ''}${peers?.get(String(dn))?.name ? ' ' + peers.get(String(dn)).name : ''}`
    : IVRKEY_LABEL[type] || type || '');

  // Copy settings: what a queue or ring group can take over from another one, per part. Recording and the agents are off
  // at first: those are seldom the same everywhere.
  const QS_COPY = {
    queue: [
      { id: 'ring', label: 'Ring strategy and times', on: true, fields: ['PollingStrategy', 'RingTimeout', 'MasterTimeout', 'MaxCallersInQueue', 'WrapUpTime', 'PriorityQueue', 'AgentAvailabilityMode', 'SkillBasedRingAllCumulativePollingEnabled', 'AutoLogoutMissedCalls'] },
      { id: 'dest', label: 'Destinations (no answer, breaks, holidays, out of office)', on: true, fields: ['ForwardNoAnswer', 'BreakRoute', 'HolidaysRoute', 'OutOfOfficeRoute'] },
      { id: 'prompts', label: 'Prompts and music', on: true, fields: ['EnableIntro', 'IntroFile', 'OnHoldFile', 'GreetingFile', 'PlayFullPrompt', 'PromptSet', 'StopBackgroundWhenPrompt', 'ComfortPrompts', 'ComfortPromptsEnabled', 'ComfortPromptsInterval', 'DestinationNoAnswerPrompt'] },
      { id: 'announce', label: 'Announcements', on: true, fields: ['AnnounceQueuePosition', 'AnnouncementInterval', 'AnnounceEstimatedWaitTime', 'AnnounceEstimatedWaitTimeInterval'] },
      { id: 'callback', label: 'Callback', on: true, fields: ['CallbackEnableTime', 'CallbackPrefix', 'CallbackOfferOnly', 'CallbackOfferPrompt'] },
      { id: 'sla', label: 'SLA, notifications and statistics', on: true, fields: ['SLATime', 'NotifyCodes', 'VMEmailList', 'VMEmailOptions', 'ResetQueueStatisticsSchedule', 'ResetStatisticsScheduleEnabled'] },
      { id: 'rec', label: 'Recording and transcription', on: false, fields: ['Recording', 'TranscriptionMode'] },
      { id: 'members', label: 'Agents', on: false, fields: ['Agents'] },
    ],
    ringgroup: [
      { id: 'ring', label: 'Ring strategy and time', on: true, fields: ['RingStrategy', 'RingTime'] },
      { id: 'dest', label: 'Destinations (no answer, breaks, holidays, out of office)', on: true, fields: ['ForwardNoAnswer', 'BreakRoute', 'HolidaysRoute', 'OutOfOfficeRoute'] },
      { id: 'prompts', label: 'Greeting', on: true, fields: ['GreetingFile'] },
      { id: 'sla', label: 'Voicemail notifications', on: true, fields: ['VMEmailList', 'VMEmailOptions'] },
      { id: 'members', label: 'Members', on: false, fields: ['Members'] },
    ],
    ivr: [
      { id: 'prompt', label: 'Prompt', on: true, fields: ['PromptFilename', 'PromptSet'] },
      { id: 'timeout', label: 'Wait, no key and wrong key', on: true, fields: ['Timeout', 'TimeoutForwardDN', 'TimeoutForwardType', 'TimeoutForwardPeerType', 'InvalidKeyForwardDN'] },
      { id: 'dest', label: 'Destinations (breaks, holidays, out of office)', on: true, fields: ['BreakRoute', 'HolidaysRoute', 'OutOfOfficeRoute'] },
      { id: 'members', label: 'Keys', on: false, fields: ['Forwards'] },
    ],
  };
  // A name for a field without a column
  const qsFieldName = (k) => k.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/\bV M\b/, 'Voicemail').toLowerCase().replace(/^./, (c) => c.toUpperCase());
  // A destination to the template's own number becomes the target's own
  function ownNumber(v, from, to) {
    const out = clone(v);
    eachDest(out, (d) => { if (String(d.Number ?? '') === from.number) Object.assign(d, { Number: to.number, Name: to.name }); });
    return out;
  }

  function mountQueueSettings(root, ctx) {
    const kit = toolKit(root, ctx, {
      ticks: true, filters: ['search', 'filter'],
      top: `<label>Type<select data-r="type">${options(Object.entries(QS_TYPES).map(([k, t]) => [k, t.label]))}</select></label>
        ${SEARCH_FILTER('number, name')}${SHOW_FILTER(['changed', 'Changes only'])}`,
      tools: `<button data-r="change">Change setting</button><button data-r="copy" title="Make one the template and copy its settings to the ticked ones">Copy settings</button><button data-r="revert">Discard changes</button>
        <span class="tx-sep"></span><button data-r="dup">Duplicate</button><button data-r="renumber">Renumber</button><button data-r="delete" class="tx-danger">Delete unused</button>`,
      foot: '<button data-r="save" class="tx-primary">Save</button>',
      render: () => render(), load: (fresh) => load(fresh), dirty: () => pending.size > 0,
      buttons: () => {
        const n = selected.size, changed = pending.size;
        $('change').disabled = !n || !fields.some((f) => !f.ro && !f.hidden);
        $('dup').disabled = $('delete').disabled = !n;
        $('change').textContent = n ? `Change setting of ${n}` : 'Change setting';
        $('copy').disabled = !n || items.length < 2;
        $('revert').disabled = !changed;
        $('save').disabled = !changed;
        $('save').textContent = changed ? `Save ${plural(changed, T().one)}` : 'Save';
        $('type').disabled = kit.busy;
      },
    });
    const { $, status } = kit;
    let type = QS_TYPES[ctx.params?.type] ? ctx.params.type : QS_TYPES[kit.stored('type')] ? kit.stored('type') : 'queue';
    $('type').value = type;
    let items = [];          // { id, number, name, members, raw }
    let fields = [];         // the fields of this type that this 3CX returned, with a column
    let pending = new Map(); // id as text -> { field: new value }
    let selected = new Set();
    let peers = new Map(), prompts = [];
    const T = () => QS_TYPES[type];
    const def = (k) => fields.find((f) => f.key === k) || T().fields.find((f) => f.key === k);
    const label = (k) => def(k)?.long || def(k)?.label || qsFieldName(k);

    const value = (x, k) => { const p = pending.get(String(x.id)); return p && k in p ? p[k] : x.raw[k]; };
    const fileName = (v) => prompts.find((p) => p.file === v)?.name || v || '';
    function show(k, v) {
      const f = def(k);
      if (v === undefined) return '';
      if (f?.type === 'enum') return f.values[v] || v || '';
      if (f?.type === 'file' || (typeof v === 'string' && isAudio(v))) return fileName(v);
      if (typeof v === 'boolean') return v ? 'yes' : 'no';
      if (isDest(v)) return destText(v, peers);
      if (v && typeof v === 'object' && 'Route' in v) return `${destText(v.Route, peers) || 'as usual'}${v.IsPromptEnabled && v.Prompt ? `, prompt ${fileName(v.Prompt)}` : ''}`;
      if (Array.isArray(v)) return v.map((x) => (x && typeof x === 'object' ? x.Number ?? JSON.stringify(x) : x)).join(', ');
      if (v && typeof v === 'object') return JSON.stringify(v);
      return v ?? '';
    }
    // [setting, now, new] of the changes of one item
    const changeRows = (x) => Object.entries(pending.get(String(x.id)) || {}).map(([k, v]) => [label(k), String(show(k, x.raw[k])) || 'empty', String(show(k, v)) || 'empty']);

    const L = kit.list({
      selected: () => selected, key: (x) => x.id, onTick: kit.hidePanel, extra: () => (pending.size ? ` · ${pending.size} changed` : ''),
      // The agents or members count opens them in Queue & ring group members
      onClick: (e, x) => {
        const m = e.target.closest('[data-members]');
        if (m) { e.preventDefault(); ctx.openTool('members', { group: { type, number: x.number } }); }
        return !!m;
      },
      rowClass: (x) => (pending.has(String(x.id)) ? 'add' : ''),
      empty: () => (items.length ? 'Nothing matches the filters.' : `No ${T().label.toLowerCase()}.`),
      cols: [],
    });
    const columns = () => [
      { id: 'Number', label: 'Number', w: '70px', val: (x) => x.number, html: (x) => `<b>${esc(x.number)}</b>` },
      { id: 'Name', label: 'Name', w: 'minmax(140px,1fr)', val: (x) => x.name },
      { id: 'Members', label: T().count || T().members, long: type === 'ivr' ? 'Keys' : `${T().members}: click to change them`, w: '70px', val: (x) => (value(x, T().members) || []).length || x.members,
        html: (x) => { const n = (value(x, T().members) || []).length || x.members; return type === 'ivr' ? String(n) : `<a href="#" data-members title="Open in Queue & ring group members">${n}</a>`; } },
      ...fields.filter((f) => !f.hidden).map((f) => (f.type === 'ivrkey' ? {
        id: f.key, label: f.label, long: f.long, w: f.w, val: (x) => ivrKeyText(x.raw[f.typeField], x.raw[f.key], peers),
      } : {
        id: f.key, label: f.label, long: f.long, w: f.w, val: (x) => (f.type === 'int' ? value(x, f.key) ?? null : String(show(f.key, value(x, f.key)))),
        text: (x) => String(show(f.key, value(x, f.key))), cls: (x) => (f.key in (pending.get(String(x.id)) || {}) ? 'tx-chg' : ''),
        title: (x) => (f.key in (pending.get(String(x.id)) || {}) ? `${show(f.key, value(x, f.key))} (was: ${show(f.key, x.raw[f.key]) || 'empty'})` : String(show(f.key, x.raw[f.key]))),
      })),
    ];
    L.cols = columns();

    // The changes that are not saved stay, for the items where 3CX does not have them yet; fresh: drop them
    async function load(fresh = false) {
      status(`Loading ${T().label.toLowerCase()}...`);
      try {
        const t = T(), want = type;
        const [res, p, cp] = await Promise.all([
          getFields((sel) => `/${t.entity}?$select=Id,Number,Name${sel ? ',' + sel : ''}&$expand=${t.expand || `${t.members}($select=Number)`}&$orderby=Number`, t.fields.map((f) => f.key)),
          loadPeers().catch(() => new Map()),
          getAll('/CustomPrompts?$select=Filename,DisplayName').catch(() => []),
        ]);
        if (kit.closed || type !== want) return '';
        peers = p;
        prompts = cp.map((x) => ({ file: x.Filename, name: x.DisplayName || x.Filename })).sort((a, b) => cmp(a.name, b.name));
        fields = t.fields.filter((f) => res.fields.includes(f.key));
        const keep = fresh ? [] : [...pending];
        items = res.data.map((x) => ({ id: x.Id, number: String(x.Number ?? ''), name: x.Name || '', members: (x[t.members] || []).length, raw: stripOdata(x) }));
        pending = new Map();
        for (const [id, ch] of keep) {
          const x = items.find((y) => String(y.id) === id);
          if (!x) continue;
          const left = Object.fromEntries(Object.entries(ch).filter(([k, v]) => !(k in x.raw) || !covers(v, x.raw[k])));
          if (Object.keys(left).length) pending.set(id, left);
        }
        selected = new Set([...selected].filter((id) => items.some((x) => String(x.id) === id)));
        const missing = t.fields.filter((f) => !f.hidden && !res.fields.includes(f.key)).map((f) => f.long || f.label);
        kit.note(missing.length ? `Not available on this 3CX version: ${missing.join(', ')}.` : '');
        L.cols = columns();
        L.minWidth = t.width;
        render();
        status(`${plural(items.length, t.one)}. Tick some, then Change setting or Copy settings.`);
        return '';
      } catch (e) {
        status('Error: ' + errorText(e));
        return errorText(e);
      }
    }

    function render() {
      const match = kit.matcher($('search').value), f = $('filter').value;
      L.draw(items.filter((x) => match(x.number, () => `${x.number} ${x.name}`) && (f === 'sel' ? selected.has(String(x.id)) : f === 'changed' ? pending.has(String(x.id)) : true)), items.length);
    }

    function stage(x, k, v) {
      const ch = { ...(pending.get(String(x.id)) || {}) };
      if (covers(v, x.raw[k]) && covers(x.raw[k], v)) delete ch[k]; else ch[k] = clone(v);
      if (Object.keys(ch).length) pending.set(String(x.id), ch); else pending.delete(String(x.id));
    }

    // --- Change one setting of the ticked ones ---
    $('change').onclick = () => {
      const sel = items.filter((x) => selected.has(String(x.id)));
      if (!sel.length) return;
      const P = kit.panel(`
        <div class="tx-panel-h">Change a setting of ${plural(sel.length, T().one)}</div>
        <div class="tx-prow">
          <label>Setting<select data-p="field">${options(fields.filter((f) => !f.ro && !f.hidden).map((f) => [f.key, f.long || f.label]))}</select></label>
          <label>New value<span data-p="slot"></span></label>
        </div>
        <div class="tx-muted" data-p="now" style="margin-bottom:10px"></div>
        <div class="tx-prow" style="margin:0"><button data-p="go" class="tx-primary">Apply to ${plural(sel.length, T().one)}</button><button data-p="cancel">Cancel</button>
          <span class="tx-muted">Nothing is saved until you click Save.</span></div>`);
      let get = () => undefined;
      const slot = () => {
        const f = def(P('field').value);
        const vals = [...new Set(sel.map((x) => JSON.stringify(value(x, f.key))))];
        P('now').textContent = `Now: ${vals.map((v) => show(f.key, v === undefined ? undefined : JSON.parse(v)) || 'empty').slice(0, 6).join(' · ')}${vals.length > 6 ? ' …' : ''}`;
        const first = value(sel[0], f.key);
        if (f.type === 'enum') {
          P('slot').innerHTML = `<select data-p="v">${options(Object.entries(f.values))}</select>`;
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
          P('slot').innerHTML = `<select data-p="v" class="tx-wide">${options(prompts.map((p) => [p.file, p.name]), '(none)')}</select>`;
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
      P('cancel').onclick = kit.hidePanel;
      P('go').onclick = () => {
        const f = def(P('field').value), v = get();
        if (v === undefined) return tell('Enter a valid value');
        sel.forEach((x) => stage(x, f.key, v));
        kit.hidePanel();
        render();
        status(`${plural(sel.filter((x) => pending.has(String(x.id))).length, T().one)} with changes, shown in green. Check them and click Save.`);
      };
      slot();
    };

    // --- Copy settings from a template queue or ring group ---
    $('copy').onclick = () => {
      const sel = items.filter((x) => selected.has(String(x.id)));
      if (!sel.length) return;
      const parts = QS_COPY[type];
      const P = kit.panel(`
        <div class="tx-panel-h">Copy settings to ${plural(sel.length, T().one)}</div>
        <div class="tx-prow"><label>From (the template)<select data-p="src" class="tx-wide">${options(items.map((x) => [x.id, `${x.number} ${x.name}`]))}</select></label></div>
        <div class="tx-chips">${parts.map((p) => `<label><input type="checkbox" data-part="${p.id}" ${p.on ? 'checked' : ''}> ${esc(p.label)}</label>`).join('')}</div>
        <div class="tx-muted" style="margin-bottom:10px">A destination to the template itself (such as its voicemail) becomes each ${T().one}'s own. The template itself is skipped. Nothing is saved until you click Save.</div>
        <div class="tx-prow" style="margin:0"><button data-p="go" class="tx-primary">Mark changes</button><button data-p="cancel">Cancel</button></div>`);
      const other = items.find((x) => !selected.has(String(x.id)));
      if (other) P('src').value = String(other.id);
      P('cancel').onclick = kit.hidePanel;
      P('go').onclick = async () => {
        const src = items.find((x) => String(x.id) === P('src').value), keys = parts.filter((p) => $('panel').querySelector(`[data-part="${p.id}"]`).checked).flatMap((p) => p.fields);
        if (!keys.length) return tell('Tick at least one part');
        const targets = sel.filter((x) => x !== src);
        if (!targets.length) return tell('Nothing to copy to', 'Tick other ones than the template.');
        P('go').disabled = true;
        status(`Reading the settings of ${plural(items.length, T().one)}...`);
        try {
          // All copied fields of all of them, so the preview can show what each has now
          const t = T(), plain = keys.filter((k) => k !== t.members), withMembers = keys.includes(t.members);
          const { data, fields: got } = await getFields((sel2) => `/${t.entity}?$select=Id${sel2 ? ',' + sel2 : ''}${withMembers ? `&$expand=${t.members}` : ''}&$orderby=Number`, plain, false, `copy:${type}:${plain}`);
          for (const r of data.map(stripOdata)) { const x = items.find((y) => y.id === r.Id); if (x) Object.assign(x.raw, r); }
          const use = [...got, ...(withMembers ? [t.members] : [])], lost = keys.filter((k) => !use.includes(k));
          for (const x of targets) for (const k of use.filter((f) => src.raw[f] !== undefined)) stage(x, k, k === t.members ? (src.raw[k] || []).map(RENUMBER_KINDS[type].lists[k]) : ownNumber(src.raw[k], src, x));
          kit.hidePanel();
          render();
          const n = targets.filter((x) => pending.has(String(x.id))).length;
          status(`${plural(n, T().one)} with changes from ${src.number} ${src.name}, shown in green. Settings without a column are in the preview of Save.` +
            (lost.length ? `\nNot available on this 3CX version: ${lost.map(label).join(', ')}.` : ''));
        } catch (e) { P('go').disabled = false; status('Error: ' + errorText(e)); }
      };
    };
    $('revert').onclick = () => { pending = new Map(); render(); };

    $('save').onclick = async () => {
      const todo = items.filter((x) => pending.has(String(x.id)));
      if (!todo.length || kit.busy) return;
      if (!(await preview({
        title: `Change ${plural(todo.length, T().one)}`, head: ['Number', 'Name', 'Setting', 'Now', 'New'], action: 'Save', file: 'queue-settings',
        rows: todo.flatMap((x) => changeRows(x).map((r) => [x.number, x.name, ...r])),
      }))) return;
      const t = T();
      await kit.batch({
        title: `${t.label} settings`, items: todo, noun: t.one, done: 'saved', rest: 'What was not saved is still marked in green.', label: (x) => `${x.number} ${x.name}`, key: (x) => x.id,
        fn: (x, undo) => {
          const ch = pending.get(String(x.id)), keys = Object.keys(ch), plain = keys.filter((k) => k !== t.members);
          const target = entityFields(`/${t.entity}(${x.id})`, x.id, `?$select=Id${plain.length ? ',' + plain.join(',') : ''}${keys.includes(t.members) ? `&$expand=${t.members}` : ''}`);
          return writeFields({ undo, key: String(x.id), label: `${x.number} ${x.name}`, rows: changeRows(x).map(([w, was, now]) => [w, now, was]), target, sent: ch, name: label });
        },
        // Saved: no longer a change, also for the settings that have no column (and are not read again)
        after: (results) => results.forEach((r) => { if (r.state === 'ok') pending.delete(String(r.item.id)); }),
      });
    };

    // --- Duplicate, renumber and delete (see duplicatePanel, renumberPanel and deleteUnused) ---
    const entry = (x) => ({ id: x.id, number: x.number, name: x.name, key: String(x.id) });
    const unsaved = () => {
      if (!pending.size) return false;
      tell('Save or discard your changes first', 'Duplicate, Renumber and Delete unused read them from 3CX again.');
      return true;
    };
    const ticked = () => items.filter((x) => selected.has(String(x.id))).map(entry);
    const clear = () => selected.clear();
    $('dup').onclick = () => { if (!unsaved()) duplicatePanel(kit, type, ticked(), clear); };
    $('renumber').onclick = () => { if (!unsaved()) renumberPanel(kit, type, ticked(), items.map(entry)); };
    $('delete').onclick = () => { if (!unsaved()) deleteUnused(kit, type, ticked()); };

    $('type').onchange = async () => {
      if (!(await kit.discardOk())) { $('type').value = type; return; }
      type = $('type').value;
      kit.store({ type });
      pending = new Map();
      selected.clear();
      kit.hidePanel();
      kit.hideResults();
      load(true);
    };

    load();
    return kit.handle();
  }

  // =====================================================================
  // Tool: Office hours per department
  // =====================================================================
  // Groups.Hours and Groups.BreakTime are schedules: Type, IgnoreHolidays and Periods of { DayOfWeek, Start, Stop }
  // (times as HH:MM:SS). The tool shows every department's week side by side, lets you set or copy a week for many
  // departments, and saves with PATCH Groups, keeping each department's own Type and IgnoreHolidays.
  const HOURS_KIND = { Hours: 'Office hours', BreakTime: 'Break times' };

  const weekText = (by) => WEEK.filter((day) => by[day]?.length).map((day) => `${day.slice(0, 3)} ${rangesText(by[day])}`).join('; ') || 'closed all week';
  const sameSchedule = (a, b) => sameRanges(dayRanges(a), dayRanges(b)) && (a?.Type ?? null) === (b?.Type ?? null) && !!a?.IgnoreHolidays === !!b?.IgnoreHolidays;

  function mountOfficeHours(root, ctx) {
    const kit = toolKit(root, ctx, {
      ticks: true, filters: ['kind', 'search', 'filter'],
      top: `<label>Hours<select data-r="kind"><option value="Hours">Office hours</option><option value="BreakTime">Break times</option></select></label>
        ${SEARCH_FILTER('department')}${SHOW_FILTER(['changed', 'Changes only'])}`,
      tools: '<button data-r="edit">Set hours</button><button data-r="revert">Discard changes</button>',
      foot: '<button data-r="save" class="tx-primary">Save</button>',
      render: () => render(), load: (fresh) => load(fresh), dirty: () => pending.size > 0,
      buttons: () => {
        const n = selected.size;
        $('edit').disabled = !n;
        $('edit').textContent = n ? `Set ${HOURS_KIND[kind()].toLowerCase()} of ${plural(n, 'department')}` : 'Set hours';
        $('revert').disabled = $('save').disabled = !pending.size;
      },
    });
    const { $, status } = kit;
    let depts = [];          // { id, name, raw: { Hours, BreakTime, TimeZoneId } }
    let pending = new Map(); // `${id}|${kind}` -> day ranges
    let selected = new Set();
    const kind = () => $('kind').value;
    const ranges = (d, k = kind()) => pending.get(`${d.id}|${k}`) || dayRanges(d.raw[k]);
    const changed = (d, k = kind()) => pending.has(`${d.id}|${k}`);

    const L = kit.list({
      selected: () => selected, key: (d) => d.id, csv: 'office-hours', onTick: kit.hidePanel,
      extra: () => { const n = new Set([...pending.keys()].map((x) => x.split('|')[0])).size; return n ? ` · ${plural(n, 'department')} changed` : ''; },
      empty: () => (depts.length ? 'No departments match the filters.' : 'No departments.'),
      cols: [
        { id: 'Name', label: 'Department', w: 'minmax(150px,1.2fr)', val: (d) => d.name, html: (d) => `<b>${esc(d.name)}</b>` },
        ...WEEK.map((day) => ({
          id: day, label: day, w: 'minmax(95px,1fr)', wrap: true, val: (d) => rangesText(ranges(d)[day]),
          cls: (d) => (changed(d) && rangesText(ranges(d)[day]) !== rangesText(dayRanges(d.raw[kind()])[day]) ? 'tx-chg' : ''),
          title: (d) => `${day}: ${rangesText(ranges(d)[day]) || 'closed'}`,
          html: (d) => { const t = rangesText(ranges(d)[day]); return t ? esc(t.replace(/, /g, ' ')) : '<span class="tx-faint">–</span>'; },
        })),
        { id: 'Type', label: 'Type', w: 'minmax(110px,.8fr)', val: (d) => d.raw[kind()]?.Type || '', cls: () => 'tx-muted',
          title: (d) => `Type: ${d.raw[kind()]?.Type || '?'}${d.raw[kind()]?.IgnoreHolidays ? ', ignores holidays' : ''}` },
      ],
    });

    // The changes that are not saved stay, for the departments where 3CX does not have them yet; fresh: drop them
    async function load(fresh = false) {
      status('Loading departments...');
      try {
        const { data, fields } = await getFields((sel) => `/Groups?$select=Id,Name${sel ? ',' + sel : ''}&$filter=${NO_FAVORITES}&$orderby=Name`, ['Hours', 'BreakTime', 'TimeZoneId']);
        if (kit.closed) return '';
        const keep = fresh ? [] : [...pending];
        depts = data.map((g) => ({ id: g.Id, name: g.Name || '#' + g.Id, raw: stripOdata(g) }));
        pending = new Map(keep.filter(([key, by]) => { const [id, k] = key.split('|'), d = depts.find((x) => String(x.id) === id); return d && !sameRanges(by, dayRanges(d.raw[k])); }));
        selected = new Set([...selected].filter((id) => depts.some((d) => String(d.id) === id)));
        const missing = ['Hours', 'BreakTime'].filter((f) => !fields.includes(f));
        kit.note(missing.length ? `Not available on this 3CX version: ${missing.map((f) => HOURS_KIND[f]).join(', ')}.` : '');
        render();
        status(`${plural(depts.length, 'department')}. Tick departments, then Set hours.`);
        return '';
      } catch (e) {
        status('Error: ' + errorText(e));
        return errorText(e);
      }
    }

    function render() {
      const match = kit.matcher($('search').value), f = $('filter').value;
      L.draw(depts.filter((d) => match('', () => d.name) && (f === 'sel' ? selected.has(String(d.id)) : f === 'changed' ? [...pending.keys()].some((k) => k.startsWith(d.id + '|')) : true)), depts.length);
    }

    $('edit').onclick = () => {
      const sel = depts.filter((d) => selected.has(String(d.id)));
      if (!sel.length) return;
      const k = kind(), off = sel.filter((d) => ['AllHours', 'Never'].includes(d.raw[k]?.Type));
      const P = kit.panel(`
        <div class="tx-panel-h">${HOURS_KIND[k]} for ${plural(sel.length, 'department')}</div>
        <div class="tx-prow">
          <label>Start from<select data-p="from">${options(depts.map((d) => [d.id, d.name]), 'Empty week')}</select></label>
          <button data-p="weekdays" type="button">Monday to all weekdays</button>
        </div>
        <div class="tx-hours">${WEEK.map((day) => `<label>${day}<input data-p="d-${day}" placeholder="closed"></label>`).join('')}</div>
        <div class="tx-muted" style="margin:8px 0">Per day one or more ranges, such as <code>09:00-12:30, 13:00-17:30</code>. Empty is closed. 24:00 is the end of the day.</div>
        ${off.length ? `<div class="tx-warn" style="margin-bottom:8px">Set to ${esc([...new Set(off.map((d) => d.raw[k].Type))].join(' / '))} in 3CX: ${esc(off.map((d) => d.name).join(', '))}. Their periods have no effect until that is changed in the department.</div>` : ''}
        <div class="tx-no" data-p="err" style="margin-bottom:8px"></div>
        <div class="tx-prow" style="margin:0"><button data-p="go" class="tx-primary">Apply to ${plural(sel.length, 'department')}</button><button data-p="cancel">Cancel</button>
          <span class="tx-muted">Nothing is saved until you click Save.</span></div>`);
      const fill = (by) => WEEK.forEach((day) => { P('d-' + day).value = rangesText(by[day] || []); });
      P('from').value = String(sel[0].id);
      fill(ranges(sel[0], k));
      P('from').onchange = () => { const d = depts.find((x) => String(x.id) === P('from').value); fill(d ? ranges(d, k) : {}); };
      P('weekdays').onclick = () => WEEK.slice(1, 5).forEach((day) => { P('d-' + day).value = P('d-Monday').value; });
      P('cancel').onclick = kit.hidePanel;
      P('go').onclick = () => {
        const by = {};
        try { for (const day of WEEK) by[day] = parseTimeRanges(P('d-' + day).value); } catch (e) { P('err').textContent = e.message; return; }
        for (const d of sel) {
          const key = `${d.id}|${k}`;
          if (sameRanges(by, dayRanges(d.raw[k]))) pending.delete(key); else pending.set(key, by);
        }
        kit.hidePanel();
        render();
        status(`${plural(sel.filter((d) => changed(d, k)).length, 'department')} with changes, shown in green. Check them and click Save.`);
      };
    };
    $('revert').onclick = () => { pending = new Map(); render(); };

    $('save').onclick = async () => {
      if (!pending.size || kit.busy) return;
      const kinds = (d) => Object.keys(HOURS_KIND).filter((k) => changed(d, k));
      const todo = depts.filter((d) => kinds(d).length);
      const rows = (d) => kinds(d).map((k) => [HOURS_KIND[k], weekText(dayRanges(d.raw[k])), weekText(pending.get(`${d.id}|${k}`))]);
      if (!(await preview({ title: `Change the hours of ${plural(todo.length, 'department')}`, head: ['Department', 'What', 'Now', 'New'], rows: todo.flatMap((d) => rows(d).map((r) => [d.name, ...r])), action: 'Save', file: 'office-hours' }))) return;
      await kit.batch({
        title: 'Office hours', items: todo, noun: 'department', done: 'saved', rest: 'What was not saved is still marked in green.', label: (d) => d.name, key: (d) => d.id,
        fn: (d, undo) => {
          // The department's own Type and IgnoreHolidays stay; only the periods change
          const sent = Object.fromEntries(kinds(d).map((k) => {
            const own = d.raw[k] || {};
            return [k, { Type: own.Type || 'SpecificHours', IgnoreHolidays: own.IgnoreHolidays ?? false, Periods: periodsOf(pending.get(`${d.id}|${k}`)) }];
          }));
          return writeFields({ undo, key: String(d.id), label: d.name, rows: rows(d).map(([w, was, now]) => [w, now, was]), target: entityFields(`/Groups(${d.id})`, d.id, '?$select=Id,Hours,BreakTime'),
            sent, same: sameSchedule, name: (k) => HOURS_KIND[k].toLowerCase() });
        },
      });
    };

    load();
    return kit.handle();
  }

  // =====================================================================
  // Tool: Audio files (which prompt files are used, and where; upload and rename)
  // =====================================================================
  // CustomPrompts lists the uploaded audio files. The tool reads the places that name an audio file, finds every
  // file name in them, and shows per file where it is used. Upload sends files the way the console does (POST
  // customPrompts, multipart). 3CX has no rename: Rename downloads the file (FileLink), uploads it under the new name,
  // points every place that uses it to the new name, and then deletes the old file (DELETE CustomPrompts('name')).
  // Delete only takes files nothing uses, and only when every place could be read; it keeps a copy for Undo.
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

  // Where a use of a file is written: the entity of each source, or one settings object
  const AUDIO_TARGET = { queues: 'Queues', ringGroups: 'RingGroups', ivrs: 'Receptionists', groups: 'Groups', holidays: 'Holidays', moh: '/MusicOnHoldSettings', conference: '/ConferenceSettings' };
  function audioTarget(src, id, fields) {
    const t = AUDIO_TARGET[src], single = t.startsWith('/'), path = single ? t : `/${t}(${id})`;
    const plain = fields.filter((f) => f !== 'OfficeHolidays');
    const query = `?$select=${[...(single ? [] : ['Id']), ...plain].join(',') || 'Id'}${fields.includes('OfficeHolidays') ? '&$expand=OfficeHolidays' : ''}`;
    return { read: async () => stripOdata(await api(path + query)), write: (f) => api(path, patchOf(single ? null : id, f)) };
  }
  // Every string in v that is the file name (any case) becomes the new name
  const swapName = (v, from, to) => (typeof v === 'string' ? (v.toLowerCase() === from.toLowerCase() ? to : v)
    : Array.isArray(v) ? v.map((x) => swapName(x, from, to)) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, swapName(x, from, to)])) : v);
  const promptKey = (name) => `/CustomPrompts('${encodeURIComponent(String(name).replace(/'/g, "''"))}')`;
  const readBytes = (blob) => new Promise((ok, no) => { const r = new FileReader(); r.onload = () => ok(r.result); r.onerror = () => no(r.error); r.readAsArrayBuffer(blob); });
  // The format of a WAV file from its header; good: what 3CX asks for (PCM, 8 kHz, 16 bit, mono)
  async function audioFormat(file) {
    const ext = (/\.([^.]+)$/.exec(file.name)?.[1] || '').toLowerCase();
    if (ext === 'mp3') return { text: 'MP3', good: false };
    if (ext !== 'wav') return { text: 'not a WAV or MP3 file', good: false, bad: true };
    const b = new DataView(await readBytes(file.slice(0, 4096))), tag = (at) => String.fromCharCode(...[0, 1, 2, 3].map((i) => b.getUint8(at + i)));
    if (b.byteLength < 12 || tag(0) !== 'RIFF' || tag(8) !== 'WAVE') return { text: 'not a WAV file inside', good: false, bad: true };
    for (let at = 12; at + 24 <= b.byteLength; at += 8 + b.getUint32(at + 4, true)) {
      if (tag(at) !== 'fmt ') continue;
      const pcm = b.getUint16(at + 8, true) === 1, ch = b.getUint16(at + 10, true), hz = b.getUint32(at + 12, true), bits = b.getUint16(at + 22, true);
      return { text: `WAV ${pcm ? 'PCM' : 'compressed'}, ${hz % 1000 ? (hz / 1000).toFixed(1) : hz / 1000} kHz, ${bits} bit, ${ch === 1 ? 'mono' : ch === 2 ? 'stereo' : ch + ' channels'}`, good: pcm && hz === 8000 && bits === 16 && ch === 1 };
    }
    return { text: 'WAV without a format block', good: false, bad: true };
  }
  // A ZIP file of [name, bytes] (stored, not compressed: audio files hardly get smaller)
  const CRC = Array.from({ length: 256 }, (_, n) => { for (let k = 0; k < 8; k++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1; return n >>> 0; });
  const crc32 = (b) => { let c = 0xffffffff; for (let i = 0; i < b.length; i++) c = CRC[(c ^ b[i]) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  function zip(entries, at = new Date()) {
    const time = (at.getHours() << 11) | (at.getMinutes() << 5) | (at.getSeconds() >> 1), date = ((at.getFullYear() - 1980) << 9) | ((at.getMonth() + 1) << 5) | at.getDate();
    const parts = [], dir = [];
    let offset = 0;
    const head = (sig, size) => { const v = new DataView(new ArrayBuffer(size)); v.setUint32(0, sig, true); return v; };
    for (const [name, bytes] of entries) {
      const n = new TextEncoder().encode(name), crc = crc32(bytes);
      // version, flags (UTF-8 names), method 0 = stored, time, date, crc, sizes, name length
      const fields = (v, at) => { v.setUint16(at, 20, true); v.setUint16(at + 2, 0x800, true); v.setUint16(at + 4, 0, true); v.setUint16(at + 6, time, true); v.setUint16(at + 8, date, true);
        v.setUint32(at + 10, crc, true); v.setUint32(at + 14, bytes.length, true); v.setUint32(at + 18, bytes.length, true); v.setUint16(at + 22, n.length, true); };
      const local = head(0x04034b50, 30);
      fields(local, 4);
      parts.push(local, n, bytes);
      const central = head(0x02014b50, 46);
      central.setUint16(4, 20, true);
      fields(central, 6);
      central.setUint32(42, offset, true);
      dir.push(central, n);
      offset += 30 + n.length + bytes.length;
    }
    const size = dir.reduce((x, p) => x + p.byteLength, 0), end = head(0x06054b50, 22);
    end.setUint16(8, entries.length, true); end.setUint16(10, entries.length, true); end.setUint32(12, size, true); end.setUint32(16, offset, true);
    return new Blob([...parts, ...dir, end], { type: 'application/zip' });
  }
  const sizeText = (n) => (n < 1024 ? `${n} B` : n < 1048576 ? `${Math.round(n / 1024)} KB` : `${(n / 1048576).toFixed(1)} MB`);

  function mountAudio(root, ctx) {
    const kit = toolKit(root, ctx, {
      ticks: true, filters: ['search', 'show', 'filter'],
      top: `${SEARCH_FILTER('file, queue, department')}
        <label>Files
          <select data-r="show"><option value="">All files</option><option value="used">Used</option><option value="unused">Not used</option><option value="missing">Used but not in the list</option></select>
        </label>${SHOW_FILTER()}`,
      tools: `<button data-r="upload">Upload files</button><button data-r="download">Download</button><button data-r="rename">Rename</button><button data-r="delete" class="tx-danger">Delete</button>
        <input type="file" data-r="files" accept=".wav,.mp3,audio/wav,audio/mpeg" multiple style="display:none">`,
      render: () => render(), load,
      buttons: () => {
        $('rename').disabled = $('download').disabled = $('delete').disabled = !selected.size;
        $('download').textContent = selected.size ? `Download ${plural(selected.size, 'file')}` : 'Download';
      },
    });
    const { $, status } = kit;
    let files = [];   // { file, name, type, link, listed, uses: [{ where, what, src, id, field }] }
    let selected = new Set();
    let failed = [];  // what could not be read
    let blocking = []; // of that, what 3CX has (not a 404): then it is not known which files are unused
    const fileKey = (f) => f.file.toLowerCase();

    const L = kit.list({
      selected: () => selected, key: fileKey, csv: 'audio', empty: () => (files.length ? 'No files match.' : 'No audio files.'),
      can: (f) => f.listed && !!f.link && f.type !== 'Playlist',
      why: (f) => (!f.listed ? 'Not in the audio file list of 3CX' : !f.link ? '3CX gives no link to download it' : 'A playlist: change it in the playlist'),
      cols: [
        { id: 'File', label: 'File', w: 'minmax(200px,1fr)', val: (f) => f.name, title: (f) => f.file,
          html: (f) => `${f.link ? `<a href="${esc(f.link)}" target="_blank" rel="noopener" title="Open ${esc(f.file)}">${esc(f.name)}</a>` : esc(f.name)}${f.name !== f.file ? ` <span class="tx-faint">${esc(f.file)}</span>` : ''}` },
        { id: 'Type', label: 'Type', w: '110px', val: (f) => (f.listed ? f.type : 'not listed'), cls: (f) => (f.listed ? '' : 'tx-warn'), title: (f) => (f.listed ? f.type : 'Used, but not in the audio file list') },
        { id: 'Used', label: 'Used', w: '60px', val: (f) => f.uses.length, cls: (f) => (f.uses.length ? '' : 'tx-faint') },
        { id: 'Where', label: 'Where', w: 'minmax(300px,2.2fr)', wrap: true, sort: false, title: () => '', val: (f) => f.uses.map((u) => `${u.where} · ${u.what}`).join('; '),
          html: (f) => f.uses.map((u) => `<span class="tx-tag" title="${esc(u.what)}">${esc(u.where)} · ${esc(u.what)}</span>`).join('') || '<span class="tx-faint">Not used</span>' },
      ],
    });

    async function load() {
      status('Loading audio files and where they are used...');
      const [prompts, ...got] = await Promise.allSettled([
        getFields((x) => `/CustomPrompts?$select=Filename${x ? ',' + x : ''}`, ['DisplayName', 'PromptType', 'FileLink', 'CanBeDeleted']).then((r) => r.data),
        ...AUDIO_SOURCES.map((s) => (s.fields.length ? getFields(s.make, s.fields, s.one).then((r) => r.data) : getAll(s.make()))),
      ]);
      if (kit.closed) return '';
      failed = [];
      blocking = [];
      const fail = (what, e) => { failed.push(`${what} (${errorText(e)})`); if (!/-> 404\b/.test(String(e?.message ?? e))) blocking.push(failed[failed.length - 1]); };
      const map = new Map(); // lower-case file name -> entry
      const entry = (file) => {
        const k = file.toLowerCase();
        if (!map.has(k)) map.set(k, { file, name: file, type: '', link: '', listed: false, uses: [] });
        return map.get(k);
      };
      if (prompts.status === 'fulfilled') {
        for (const p of prompts.value) if (p.Filename) Object.assign(entry(p.Filename), { name: p.DisplayName || p.Filename, type: p.PromptType || '', link: p.FileLink || '', listed: true, locked: p.CanBeDeleted === false });
      } else fail('audio file list', prompts.reason);
      const known = new Set(map.keys());
      got.forEach((r, i) => {
        const s = AUDIO_SOURCES[i];
        if (r.status !== 'fulfilled') { fail(s.label, r.reason); return; }
        for (const o of s.one ? [r.value] : r.value) {
          const raw = stripOdata(o);
          const where = s.one ? s.kind : s.key === 'playlists' ? `Playlist ${raw.Name || raw.PromptName || ''}`.trim()
            : `${s.kind} ${raw.Number ?? ''} ${raw.Name || ''}`.replace(/\s+/g, ' ').trim();
          for (const ref of audioRefs({ ...raw, Id: undefined, Number: undefined, Name: undefined }, known)) {
            let what = AUDIO_FIELD[ref.path] || AUDIO_FIELD[ref.path.split('.').pop()] || ref.path;
            if (ref.path.startsWith('OfficeHolidays')) { const h = (raw.OfficeHolidays || []).find((x) => x.HolidayPrompt === ref.file); what = `Holiday prompt${h?.Name ? ' (' + h.Name + ')' : ''}`; }
            if (s.key === 'moh' && /\d$/.test(ref.path)) what = `Music on hold ${ref.path.slice(-1)}`;
            if (s.key === 'playlists' && ref.path === 'PromptName') continue; // the playlist's own name
            entry(ref.file).uses.push({ where, what, src: s.key, id: s.one ? null : raw.Id, field: ref.path.split('.')[0] });
          }
        }
      });
      files = [...map.values()];
      selected = new Set([...selected].filter((k) => files.some((f) => fileKey(f) === k)));
      kit.note(failed.length ? `Could not read: ${failed.join('; ')}. Files used there show as not used.` : '');
      render();
      const used = files.filter((f) => f.listed && f.uses.length).length, missing = files.filter((f) => !f.listed).length;
      status(`${plural(files.filter((f) => f.listed).length, 'audio file')}: ${used} used, ${files.filter((f) => f.listed && !f.uses.length).length} not used` +
        (missing ? `, ${missing} used but not in the audio file list (a system prompt, or deleted)` : '') +
        '.\nChecked: queues, ring groups, digital receptionists, departments (prompts, music on hold, holidays), holidays, music on hold, conference and playlists. Call flow apps and voicemail greetings are not checked.');
      return '';
    }

    function render() {
      const match = kit.matcher($('search').value), show = $('show').value;
      L.draw(files.filter((f) => {
        if (show === 'used' && !f.uses.length) return false;
        if (show === 'unused' && (f.uses.length || !f.listed)) return false;
        if (show === 'missing' && f.listed) return false;
        if ($('filter').value === 'sel' && !selected.has(fileKey(f))) return false;
        return match('', () => `${f.name} ${f.file} ${f.uses.map((u) => u.where + ' ' + u.what).join(' ')}`);
      }), files.length);
    }

    // --- Upload: one file at a time, then read the list again to see under which name 3CX keeps it ---
    const names = async () => new Set((await getAll('/CustomPrompts?$select=Filename')).map((p) => String(p.Filename).toLowerCase()));
    // Upload a file; resolves the name 3CX keeps it under (3CX may change it, such as an MP3 kept as WAV)
    async function put(blob, name) {
      const before = await names();
      await upload('/customPrompts', blob, name);
      const now = (await getAll('/CustomPrompts?$select=Filename')).map((p) => String(p.Filename)), added = now.filter((n) => !before.has(n.toLowerCase()));
      if (added.length === 1) return added[0];
      const same = now.find((n) => n.toLowerCase() === name.toLowerCase());
      if (same) return same;
      throw new Error('3CX accepted the file, but it is not in the list of audio files');
    }
    const remove = (name) => api(promptKey(name), { method: 'DELETE' });
    // Undo of an upload: delete the file again; undo of a delete: upload the old file again
    const undoUpload = (name) => async () => { await remove(name); };
    const undoDelete = (blob, name) => async () => { if ((await names()).has(name.toLowerCase())) return 'it is there again already'; await put(blob, name); return ''; };

    $('upload').onclick = () => $('files').click();
    $('files').onchange = async () => {
      const list = [...$('files').files];
      $('files').value = '';
      if (!list.length || kit.busy) return;
      const have = new Map(files.filter((f) => f.listed).map((f) => [fileKey(f), f]));
      const info = await Promise.all(list.map(async (file) => ({ file, fmt: await audioFormat(file), old: have.get(file.name.toLowerCase()) })));
      const go = async (replace) => {
        const todo = info.filter((x) => !x.fmt.bad && (!x.old || replace)), left = info.filter((x) => !todo.includes(x));
        if (!todo.length) return tell('Nothing to upload', left.map((x) => `${x.file.name}: ${x.fmt.bad ? x.fmt.text : 'a file with this name exists'}`).join('\n'));
        if (!(await preview({
          title: `Upload ${plural(todo.length, 'file')}`, head: ['File', 'Size', 'Format', 'What'], action: 'Upload', file: 'audio-upload',
          note: '3CX asks for WAV files: PCM, 8 kHz, 16 bit, mono.',
          warn: [todo.some((x) => !x.fmt.good) && `Not in the format 3CX asks for (WAV PCM, 8 kHz, 16 bit, mono): ${todo.filter((x) => !x.fmt.good).map((x) => x.file.name).join(', ')}.`,
            left.length && `Left out: ${left.map((x) => `${x.file.name} (${x.fmt.bad ? x.fmt.text : 'a file with this name exists'})`).join(', ')}.`,
            todo.some((x) => x.old) && 'A replaced file is deleted before the new one is uploaded. If the upload fails, Undo uploads the old file again.'],
          rows: todo.map((x) => [x.file.name, sizeText(x.file.size), x.fmt.text, x.old ? `replaces the file in 3CX${x.old.uses.length ? ` (used ${x.old.uses.length}×)` : ''}` : 'new']),
        }))) return;
        await kit.batch({
          title: 'Upload audio files', items: todo, noun: 'file', verb: 'Uploading', done: 'uploaded', label: (x) => x.file.name, key: (x) => x.file.name.toLowerCase(),
          fn: async (x, undo) => {
            if (x.old) {
              const blob = await fetchFile(x.old.link);
              await remove(x.old.file);
              undo.add({ key: fileKey(x.old), label: x.old.file, rows: [['File', 'replaced', 'the old file again']], fn: undoDelete(blob, x.old.file) });
            }
            const kept = await put(x.file, x.file.name);
            undo.add({ key: kept.toLowerCase(), label: kept, rows: [['File', 'uploaded', 'deleted']], fn: undoUpload(kept) });
            return kept !== x.file.name ? { text: `3CX keeps it as ${kept}` } : {};
          },
        });
      };
      // Files with a name that exists: replace them, or leave them out
      if (!info.some((x) => x.old)) return go(false);
      const P = kit.panel(`
        <div class="tx-panel-h">Upload ${plural(list.length, 'file')}</div>
        <label class="tx-inline"><input type="checkbox" data-p="replace"> Replace the files with the same name (${info.filter((x) => x.old).map((x) => esc(x.file.name)).join(', ')}): the old file is deleted first, and the places that use it keep its name</label>
        <div class="tx-muted" style="margin:6px 0 10px">Without this, these files are left out. The next step shows the format of each file.</div>
        <div class="tx-prow" style="margin:0"><button data-p="go" class="tx-primary">Next</button><button data-p="cancel">Cancel</button></div>`);
      P('cancel').onclick = kit.hidePanel;
      P('go').onclick = () => go(P('replace').checked);
    };

    // --- Download: the ticked files in one ZIP file ---
    $('download').onclick = async () => {
      const sel = files.filter((f) => selected.has(fileKey(f)) && f.listed && f.link);
      if (!sel.length || kit.busy) return;
      kit.begin();
      const got = await kit.run(sel, { verb: 'Downloading', label: (f) => f.file, key: fileKey, fn: async (f) => ({ bytes: new Uint8Array(await readBytes(await fetchFile(f.link))) }) });
      const ok = got.filter((r) => r.state === 'ok');
      let error = '';
      try { if (ok.length) download(`3cx-audio-${location.hostname}-${today()}.zip`, zip(ok.map((r) => [r.item.file, r.bytes])), 'application/zip'); } catch (e) { error = e.message; }
      kit.end();
      if (error) return status(`The ZIP file could not be made: ${error}`);
      status(`${ok.length} of ${plural(sel.length, 'file')} downloaded${ok.length ? ` in one ZIP file (${sizeText(ok.reduce((n, r) => n + r.bytes.length, 0))})` : ''}.`);
      kit.showResults(got.map((r) => ({ ...r, text: r.state === 'ok' ? sizeText(r.bytes.length) : r.text })), 'Download');
    };

    // --- Delete files that nothing uses ---
    $('delete').onclick = async () => {
      if (kit.busy || !selected.size) return;
      // Read every place again first: a file may have been taken into use since the list was read
      kit.hideResults();
      status('Checking that the files are not used...');
      await load();
      // A part this 3CX does not have (404) cannot use a file; one that could not be read for another reason might
      if (blocking.length) return tell('Not deleted', `These could not be read, so it is not known whether the files are used there: ${blocking.join('; ')}.`);
      const sel = files.filter((f) => selected.has(fileKey(f)));
      const why = (f) => (f.uses.length ? `used ${f.uses.length}×` : f.locked ? '3CX does not allow deleting it' : f.type === 'Playlist' ? 'a playlist' : !f.link ? 'no download link, so it cannot be undone' : '');
      const todo = sel.filter((f) => !why(f)), left = sel.filter(why);
      if (!todo.length) return tell('Nothing to delete', left.map((f) => `${f.file}: ${why(f)}`).join('\n'));
      const P = kit.panel(`
        <div class="tx-panel-h">Delete ${plural(todo.length, 'file')} that nothing uses</div>
        ${left.length ? `<div class="tx-muted" style="margin-bottom:6px">Left out: ${left.map((f) => `${esc(f.file)} (${esc(why(f))})`).join(', ')}.</div>` : ''}
        <label class="tx-inline"><input type="checkbox" data-p="zip" checked> Save a ZIP file with them first (Undo keeps a copy only until the page is reloaded)</label>
        <div class="tx-prow" style="margin:10px 0 0"><button data-p="go" class="tx-primary tx-red">Delete</button><button data-p="cancel">Cancel</button></div>`);
      P('cancel').onclick = kit.hidePanel;
      P('go').onclick = async () => {
        const keepZip = P('zip').checked;
        if (!(await preview({
          title: `Delete ${plural(todo.length, 'file')}`, head: ['File', 'Name', 'Now', 'New'], action: 'Delete', danger: true, file: 'audio-delete',
          note: `Each file is downloaded first, so Undo last change can upload it again.${keepZip ? ' The ZIP file is saved before anything is deleted.' : ''}`,
          warn: ['Call flow apps and voicemail greetings are not checked: a file used only there shows as not used.'],
          rows: todo.map((f) => [f.file, f.name === f.file ? '' : f.name, 'not used', 'deleted']),
        }))) return;
        // The copies first: nothing is deleted when a file cannot be downloaded
        kit.begin();
        const copies = await kit.run(todo, { verb: 'Downloading', label: (f) => f.file, key: fileKey, fn: async (f) => ({ blob: await fetchFile(f.link) }) });
        kit.end();
        const lost = copies.filter((r) => r.state !== 'ok');
        if (lost.length) { kit.showResults(copies, 'Download'); return status(`Nothing was deleted: ${plural(lost.length, 'file')} could not be downloaded first.`); }
        if (keepZip) download(`3cx-audio-deleted-${location.hostname}-${today()}.zip`, zip(await Promise.all(copies.map(async (r) => [r.item.file, new Uint8Array(await readBytes(r.blob))]))), 'application/zip');
        await kit.batch({
          title: 'Delete audio files', items: copies, noun: 'file', verb: 'Deleting', done: 'deleted', label: (r) => r.item.file, key: (r) => fileKey(r.item),
          fn: async (r, undo) => {
            await remove(r.item.file);
            undo.add({ key: fileKey(r.item), label: r.item.file, rows: [['File', 'deleted', 'uploaded again']], fn: undoDelete(r.blob, r.item.file) });
            return (await names()).has(fileKey(r.item)) ? { state: 'warn', text: '3CX still lists it' } : {};
          },
          after: () => selected.clear(),
        });
      };
    };

    // --- Rename: upload under the new name, point the places to it, delete the old file ---
    $('rename').onclick = () => {
      const sel = files.filter((f) => selected.has(fileKey(f)) && f.listed);
      if (!sel.length) return;
      const P = kit.panel(`
        <div class="tx-panel-h">Rename ${plural(sel.length, 'file')}</div>
        <div class="tx-muted" style="margin-bottom:8px">3CX cannot rename a file. The tool downloads it, uploads it under the new name, points every place that uses it to the new name, and then deletes the old file.</div>
        <div class="tx-me" style="grid-template-columns:minmax(200px,auto) minmax(240px,1fr);max-width:760px">${sel.map((f, i) => `<span>${esc(f.file)}${f.uses.length ? ` <span class="tx-faint">(used ${f.uses.length}×)</span>` : ''}</span><input data-p="n${i}" value="${esc(f.file)}">`).join('')}</div>
        <label class="tx-inline" style="margin-top:8px"><input type="checkbox" data-p="del" checked> Delete the old files afterwards</label>
        <div class="tx-no" data-p="err" style="margin:6px 0"></div>
        <div class="tx-prow" style="margin:0"><button data-p="go" class="tx-primary">Rename</button><button data-p="cancel">Cancel</button></div>`);
      P('cancel').onclick = kit.hidePanel;
      P('go').onclick = async () => {
        const want = sel.map((f, i) => ({ f, to: P('n' + i).value.trim() })).filter((x) => x.to !== x.f.file);
        const ext = (n) => (/\.[^.]+$/.exec(n)?.[0] || '').toLowerCase(), taken = new Set(files.map(fileKey));
        const why = want.map((x) => (!x.to ? `${x.f.file}: enter a name` : /[\\/:*?"<>|]/.test(x.to) ? `${x.to}: no \\ / : * ? " < > |`
          : ext(x.to) !== ext(x.f.file) ? `${x.to}: keep the extension ${ext(x.f.file)}` : taken.has(x.to.toLowerCase()) ? `${x.to}: a file with this name exists`
          : want.filter((y) => y.to.toLowerCase() === x.to.toLowerCase()).length > 1 ? `${x.to}: twice` : '')).filter(Boolean);
        if (why.length) { P('err').textContent = why.join('; '); return; }
        if (!want.length) { P('err').textContent = 'Type a new name.'; return; }
        const del = P('del').checked, kept = (f) => f.uses.filter((u) => !AUDIO_TARGET[u.src]);
        if (!(await preview({
          title: `Rename ${plural(want.length, 'file')}`, head: ['File', 'Where', 'Now', 'New'], action: 'Rename', file: 'audio-rename',
          warn: [want.some((x) => kept(x.f).length) && `Used in a playlist, which this tool does not change, so the old file is kept: ${want.filter((x) => kept(x.f).length).map((x) => x.f.file).join(', ')}.`],
          rows: want.flatMap(({ f, to }) => [[f.file, 'The file', f.file, del && !kept(f).length ? `${to} (the old one is deleted)` : `${to} (the old one stays)`],
            ...f.uses.filter((u) => AUDIO_TARGET[u.src]).map((u) => [f.file, `${u.where} · ${u.what}`, f.file, to])]),
        }))) return;
        await kit.batch({
          title: 'Rename audio files', items: want, noun: 'file', verb: 'Renaming', done: 'renamed', label: (x) => `${x.f.file} → ${x.to}`, key: (x) => fileKey(x.f),
          fn: async ({ f, to }, undo) => {
            const blob = await fetchFile(f.link), name = await put(blob, to);
            undo.add({ key: name.toLowerCase(), label: name, rows: [['File', 'uploaded', 'deleted']], fn: undoUpload(name) });
            // The places, one entity at a time
            const by = new Map();
            for (const u of f.uses.filter((x) => AUDIO_TARGET[x.src])) {
              const k = `${u.src}:${u.id}`;
              if (!by.has(k)) by.set(k, { ...u, fields: new Set(), whats: [] });
              by.get(k).fields.add(u.field);
              by.get(k).whats.push(u.what);
            }
            const problems = [];
            for (const e of by.values()) {
              const target = audioTarget(e.src, e.id, [...e.fields]), was = await target.read();
              const sent = Object.fromEntries([...e.fields].map((k) => [k, swapName(was[k], f.file, name)]));
              const r = await writeFields({ undo, key: fileKey(f), label: e.where, rows: e.whats.map((w) => [w, name, f.file]), target, was, sent, name: (k) => AUDIO_FIELD[k] || k });
              if (r.state) problems.push(`${e.where}: ${r.text}`);
            }
            const changed = plural(f.uses.length - kept(f).length, 'place');
            if (problems.length) return { state: 'warn', text: `${problems.join('; ')}. The old file is kept.` };
            if (!del || kept(f).length) return { text: `${changed} changed; the old file is kept` };
            await remove(f.file);
            undo.add({ key: fileKey(f), label: f.file, rows: [['File', 'deleted', 'uploaded again']], fn: undoDelete(blob, f.file) });
            return { text: `${changed} changed${name !== to ? `; 3CX keeps it as ${name}` : ''}` };
          },
          after: () => selected.clear(),
        });
      };
    };

    load();
    return kit.handle();
  }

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

  // =====================================================================
  // Tool: Snapshot & compare (save the configuration, and see what changed)
  // =====================================================================
  // A snapshot is a JSON file with the settings of the chosen parts, keyed by number or name instead of 3CX's ids, so two
  // snapshots, a snapshot and this PBX now, or two PBXs can be compared. Only the fields listed here are saved, and never
  // passwords, PINs or provisioning links; SNAP_SECRET also drops any field whose name looks like one. It only compares:
  // nothing is put back from a snapshot.
  const SNAP_FORMAT = '3cx-tools/snapshot';
  const SNAP_SECRET = /password|secret|token|authid|provlink|provisioning|^vmpin$|^pin$|pincode|apikey|accesskey/i;
  const QUEUE_SNAP_FIELDS = [...new Set(['Name', ...QS_TYPES.queue.fields.map((f) => f.key), ...QS_COPY.queue.flatMap((p) => p.fields).filter((f) => f !== 'Agents')])];

  // A value as people read it: destinations, routes and schedules as text, lists of members as numbers
  function snapValue(v) {
    if (v == null || v === '') return null;
    if (Array.isArray(v)) {
      if (v.every((x) => x && typeof x === 'object' && 'Number' in x)) return v.map((x) => String(x.Number) + (x.SkillGroup && x.SkillGroup !== '1' ? ` (skill ${x.SkillGroup})` : '')).join(', ');
      return v.map((x) => (x && typeof x === 'object' ? JSON.stringify(snapObject(x)) : String(x))).join(', ');
    }
    if (typeof v !== 'object') return v;
    if (isDest(v)) return destText(v) || 'none';
    if ('Route' in v && ('IsPromptEnabled' in v || 'Prompt' in v)) return `${destText(v.Route) || 'as usual'}${v.IsPromptEnabled && v.Prompt ? `, prompt ${v.Prompt}` : ''}`;
    if ('Periods' in v) return `${v.Type || ''}${v.IgnoreHolidays ? ', ignores holidays' : ''}: ${weekText(dayRanges(v))}`;
    return snapObject(v);
  }
  function snapObject(o) {
    const out = {};
    for (const [k, v] of Object.entries(o || {})) {
      if (SNAP_SECRET.test(k) || k === 'Id' || k.includes('@odata')) continue;
      const x = snapValue(v);
      if (x != null && !(typeof x === 'object' && !Object.keys(x).length)) out[k] = x;
    }
    return out;
  }
  // Read with these fields (those this 3CX has), trying each $expand in turn
  async function snapRead(make, fields, expands = ['']) {
    let last;
    for (const ex of expands) {
      try { return (await getFields((s) => make(s, ex), fields, false, `snap:${make('', ex)}:${fields}`)).data.map(stripOdata); } catch (e) { last = e; }
    }
    throw last;
  }
  const snapSel = (base, s) => [base, s].filter(Boolean).join(',');
  const SNAP_PARTS = [
    { id: 'users', label: 'Users', personal: true, read: async () => (await snapRead((s, ex) => `/Users?$select=${snapSel('Number', s)}${ex}&$orderby=Number`,
      ['FirstName', 'LastName', 'EmailAddress', 'Mobile', 'OutboundCallerID', 'Enabled', 'Language', 'PromptSet', 'VMEnabled', 'VMEmailOptions', 'RecordCalls', 'SendEmailMissedCalls',
        'CallScreening', 'HideInPhonebook', 'Hours', 'BreakTime', 'Blfs'],
      ['&$expand=ForwardingProfiles,Groups($select=Name;$expand=Rights($select=RoleName))', '&$expand=ForwardingProfiles', '']))
      .map((u) => {
        const { Number, ForwardingProfiles, Groups, Blfs, ...rest } = u;
        const keys = parseBlfs(Blfs);
        return [Number, { ...snapObject(rest),
          ...(Groups ? { Departments: Groups.filter((g) => g.Rights?.RoleName !== 'observers' && !isHiddenDept(g.Name)).map((g) => `${g.Name}${g.Rights?.RoleName ? ` (${g.Rights.RoleName})` : ''}`).join(', ') } : {}),
          ...(ForwardingProfiles ? { Forwarding: Object.fromEntries(ForwardingProfiles.map((p) => [profileName(p), snapObject({ ...p, Name: undefined, CustomName: undefined })])) } : {}),
          ...(keys?.length ? { Keys: Object.fromEntries(keys.map((k) => [`Button ${k.no}`, blfText(k)])) } : {}) }];
      }) },
    { id: 'queues', label: 'Queues', read: async () => (await snapRead((s, ex) => `/Queues?$select=${snapSel('Number', s)}${ex}&$orderby=Number`, QUEUE_SNAP_FIELDS,
      ['&$expand=Agents($select=Number,SkillGroup),Managers($select=Number)', '&$expand=Agents', ''])).map(({ Number, ...q }) => [Number, snapObject(q)]) },
    { id: 'ringGroups', label: 'Ring groups', read: async () => (await snapRead((s, ex) => `/RingGroups?$select=${snapSel('Number', s)}${ex}&$orderby=Number`,
      ['Name', 'RingStrategy', 'RingTime', 'ForwardNoAnswer', 'BreakRoute', 'HolidaysRoute', 'OutOfOfficeRoute', 'GreetingFile', 'VMEmailList', 'VMEmailOptions'],
      ['&$expand=Members($select=Number)', '&$expand=Members', ''])).map(({ Number, ...g }) => [Number, snapObject(g)]) },
    { id: 'ivrs', label: 'Digital receptionists', read: async () => (await snapRead((s, ex) => `/Receptionists?$select=${snapSel('Number', s)}${ex}&$orderby=Number`,
      ['Name', 'PromptFilename', 'Timeout', 'TimeoutForwardDN', 'TimeoutForwardType', 'InvalidKeyForwardDN', 'BreakRoute', 'HolidaysRoute', 'OutOfOfficeRoute'], ['&$expand=Forwards', '']))
      .map(({ Number, Forwards, ...r }) => [Number, { ...snapObject(r), ...(Forwards ? { Keys: Object.fromEntries(Forwards.map((f) => [`Key ${f.Input}`, `${f.ForwardType}${f.ForwardDN ? ' ' + f.ForwardDN : ''}`])) } : {}) }]) },
    { id: 'groups', label: 'Departments', read: async () => (await snapRead((s, ex) => `/Groups?$select=${snapSel('Name', s)}${ex}&$filter=${NO_FAVORITES}&$orderby=Name`,
      ['Hours', 'BreakTime', 'OfficeRoute', 'OutOfOfficeRoute', 'BreakRoute', 'HolidaysRoute', 'TimeZoneId'], ['&$expand=OfficeHolidays', '']))
      .map(({ Name, OfficeHolidays, ...g }) => [Name, { ...snapObject(g), ...(OfficeHolidays ? { Holidays: OfficeHolidays.map((h) => `${h.Name} ${holidayDate(h)}`).sort(cmp).join(', ') } : {}) }]) },
    { id: 'inbound', label: 'Inbound rules', read: async () => (await snapRead((s, ex) => `/InboundRules?$select=${snapSel('Data', s)}${ex}`,
      ['RuleName', 'Condition', 'CallType', 'OfficeHoursDestination', 'OutOfOfficeHoursDestination', 'HolidaysDestination', 'AlterDestinationDuringOutOfOfficeHours', 'AlterDestinationDuringHolidays', 'Hours'],
      ['&$expand=TrunkDN($select=Number,Name)', ''])).map(({ Data, TrunkDN, ...r }) => [Data || r.RuleName, { ...snapObject(r), ...(TrunkDN ? { Trunk: TrunkDN.Name || TrunkDN.Number } : {}) }]) },
    { id: 'outbound', label: 'Outbound rules', read: async () => {
      const [rules, depts] = await Promise.all([getAll('/OutboundRules?$select=Name,Priority,Prefix,NumberLengthRanges,DNRanges,GroupIds,GroupNames,Routes&$orderby=Priority'), getDepartments().catch(() => [])]);
      const seen = new Map();
      return rules.map(stripOdata).sort(byPrio).map((r, i) => {
        const n = (seen.get(r.Name) || 0) + 1;
        seen.set(r.Name, n);
        return [n > 1 ? `${r.Name} (${n})` : r.Name, snapObject({ Position: i + 1, Prefix: r.Prefix, Length: rangesToText(r.NumberLengthRanges), Extensions: rangesToText(r.DNRanges),
          Departments: ruleDepts(r, depts.map((d) => ({ id: d.id, name: d.name }))).join(', '), Routes: (r.Routes || []).filter(routeSet).map((x, k) => `${k + 1}. ${routeText(x, [])}`).join('; ') })];
      });
    } },
    { id: 'trunks', label: 'Trunks', read: async () => (await snapRead((s, ex) => `/Trunks?$select=${snapSel('Number', s)}${ex}`, ['ExternalNumber', 'OutboundCallerID', 'SimultaneousCalls', 'DidNumbers'], ['&$expand=Gateway($select=Name)', '']))
      .map(({ Number, Gateway, DidNumbers, ...t }) => [Gateway?.Name || Number, { Number, ...snapObject(t), ...(DidNumbers ? { 'DID numbers': [...DidNumbers].map(String).sort(cmp).join(', ') } : {}) }]) },
    { id: 'phones', label: 'Phones', read: async () => (await firstWorking(SIP_DEVICES)).map(sipDevice).filter((d) => d.mac)
      .map((d) => [`${d.mac}${d.number ? ` (${d.number})` : ''}`, snapObject({ Extension: d.number, Model: d.model, Firmware: d.fwVersion, Provisioning: d.prov })]) },
    { id: 'system', label: 'System settings', read: async () => {
      const one = async (path, fields) => { try { return (await getFields((s) => `${path}?$select=${s}`, fields, true)).data; } catch { return null; } };
      const [general, parking, moh] = await Promise.all([one('/GeneralSettingsForPbx', ['OperatorExtension']), one('/CallParkingSettings', ['AutoPickupEnabled', 'AutoPickupForwardDN', 'AutoPickupForwardType', 'AutoPickupTimeout', 'MaximumParkedCalls', 'MusicOnHold']),
        one('/MusicOnHoldSettings', ['MusicOnHold'])]);
      return [['General', general], ['Call parking', parking], ['Music on hold', moh]].filter(([, v]) => v).map(([k, v]) => [k, snapObject(v)]);
    } },
  ];

  // Every value of an item as path -> text, for comparing
  function flatSnap(o, path = '', out = {}) {
    if (o && typeof o === 'object' && !Array.isArray(o)) { for (const [k, v] of Object.entries(o)) flatSnap(v, path ? `${path} · ${k}` : k, out); }
    else out[path] = o == null ? '' : String(o);
    return out;
  }
  const SNAP_FIELD_NAME = (p) => p.split(' · ').map((k) => TEMPLATE_LABEL[k] || QS_TYPES.queue.fields.find((f) => f.key === k)?.long || qsFieldName(k)).join(' · ');
  // The differences between two snapshots: [{ part, key, what, a, b, kind }]
  function snapDiff(A, B) {
    const out = [];
    for (const p of SNAP_PARTS) {
      const a = A.parts?.[p.id], b = B.parts?.[p.id];
      if (!a || !b) continue;
      for (const key of [...new Set([...Object.keys(a), ...Object.keys(b)])].sort(cmp)) {
        if (!(key in b)) { out.push({ part: p.id, key, what: '', a: 'exists', b: '', kind: 'removed' }); continue; }
        if (!(key in a)) { out.push({ part: p.id, key, what: '', a: '', b: 'exists', kind: 'added' }); continue; }
        const fa = flatSnap(a[key]), fb = flatSnap(b[key]);
        for (const path of [...new Set([...Object.keys(fa), ...Object.keys(fb)])]) {
          if ((fa[path] ?? '') !== (fb[path] ?? '')) out.push({ part: p.id, key, what: SNAP_FIELD_NAME(path), a: fa[path] ?? '', b: fb[path] ?? '', kind: 'changed' });
        }
      }
    }
    return out;
  }

  function mountSnapshot(root, ctx) {
    const kit = toolKit(root, ctx, {
      filters: ['search', 'part', 'kind'],
      top: `${SEARCH_FILTER('item, setting, value')}
        <label>Part<select data-r="part"><option value="">All parts</option>${options(SNAP_PARTS.map((p) => [p.id, p.label]))}</select></label>
        <label>Change<select data-r="kind"><option value="">All changes</option><option value="changed">Changed</option><option value="added">Added</option><option value="removed">Removed</option></select></label>
        <div style="flex-basis:100%" class="tx-chips" data-r="parts">${SNAP_PARTS.map((p) => `<label${p.personal ? ' title="Names, e-mail addresses and mobile numbers: keep the file safe"' : ''}><input type="checkbox" data-part="${p.id}" ${p.personal ? '' : 'checked'}> ${esc(p.label)}${p.personal ? ' (personal data)' : ''}</label>`).join('')}</div>`,
      tools: '<button data-r="save" class="tx-primary">Save snapshot</button><button data-r="compare">Compare</button><span class="tx-muted">Reads only: nothing is changed, and nothing is put back from a snapshot.</span>',
      render: () => render(), load: async () => { status('Save a snapshot of the ticked parts, or compare two snapshots, or a snapshot with this PBX now.'); render(); return ''; },
      buttons: () => { $('save').disabled = !parts().length; },
    });
    const { $, status } = kit;
    let diff = [], sides = ['', ''];
    const parts = () => SNAP_PARTS.filter((p) => root.querySelector(`[data-part="${p.id}"]`).checked);
    const partLabel = (id) => SNAP_PARTS.find((p) => p.id === id)?.label || id;

    const L = kit.list({
      key: (d) => `${d.part}|${d.key}|${d.what}`, csv: 'compare', empty: () => (diff.length ? 'Nothing matches the filters.' : sides[0] ? 'No differences.' : 'Nothing compared yet.'),
      csvCols: [{ label: 'Part', text: (d) => partLabel(d.part) }],
      cols: [],
    });
    const columns = () => [
      { id: 'key', label: 'Item', w: 'minmax(150px,1fr)', val: (d) => d.key, html: (d) => `<b>${esc(d.key)}</b>` },
      { id: 'what', label: 'Setting', w: 'minmax(170px,1.2fr)', val: (d) => d.what, wrap: true },
      { id: 'a', label: sides[0] || 'A', w: 'minmax(170px,1.3fr)', val: (d) => d.a, wrap: true, cls: () => 'tx-faint' },
      { id: 'b', label: sides[1] || 'B', w: 'minmax(170px,1.3fr)', val: (d) => d.b, wrap: true },
      { id: 'kind', label: 'Change', w: '90px', val: (d) => d.kind, html: (d) => `<span class="tx-badge ${{ added: 'new', removed: 'rem' }[d.kind] || ''}">${d.kind}</span>` },
    ];
    L.cols = columns();

    function render() {
      const match = kit.matcher($('search').value), part = $('part').value, kind = $('kind').value;
      const rows = diff.filter((d) => (!part || d.part === part) && (!kind || d.kind === kind) && match('', () => `${d.key} ${d.what} ${d.a} ${d.b}`));
      const groups = SNAP_PARTS.map((p) => ({ key: p.id, rows: rows.filter((d) => d.part === p.id) })).filter((g) => g.rows.length)
        .map((g) => ({ ...g, html: `<b>${esc(partLabel(g.key))}</b><span class="sp"></span><span class="tx-gn">${plural(new Set(g.rows.map((d) => d.key)).size, 'item')}, ${plural(g.rows.length, 'difference')}</span>` }));
      L.draw(rows, diff.length, groups);
    }

    // This PBX now, as a snapshot of these parts
    async function take(list) {
      const snap = { format: SNAP_FORMAT, version: 1, pbx: location.host, taken: new Date().toISOString(), parts: {}, failed: [] };
      for (const p of list) {
        if (kit.closed) break;
        status(`Reading ${p.label.toLowerCase()}...`);
        try { snap.parts[p.id] = Object.fromEntries((await p.read()).filter(([k]) => k != null && k !== '').map(([k, v]) => [String(k), v])); }
        catch (e) { snap.failed.push(`${p.label.toLowerCase()} (${errorText(e)})`); }
      }
      return snap;
    }
    const stamp = (s) => `${s.pbx}, ${String(s.taken).slice(0, 16).replace('T', ' ')}`;

    $('save').onclick = async () => {
      const list = parts();
      if (!list.length || kit.busy) return;
      kit.begin();
      const snap = await take(list);
      kit.end();
      if (kit.closed) return;
      if (!Object.keys(snap.parts).length) return status(`Nothing could be read: ${snap.failed.join('; ')}`);
      saveJson(`3cx-snapshot-${location.hostname}-${today()}.json`, snap);
      const n = Object.values(snap.parts).reduce((x, p) => x + Object.keys(p).length, 0);
      status(`Saved: ${plural(n, 'item')} in ${plural(Object.keys(snap.parts).length, 'part')}.` + (snap.parts.users ? ' The file holds personal data: keep it safe, and delete it when you no longer need it.' : '') +
        (snap.failed.length ? `\nCould not read: ${snap.failed.join('; ')}.` : ''));
    };

    $('compare').onclick = () => {
      const side = (n, def) => `<div><label>${n === 'a' ? 'Compare' : 'With'}<select data-p="${n}">${options([['file', 'A snapshot file'], ['now', 'This PBX now']])}</select></label>
        <input type="file" accept=".json,application/json" data-p="${n}-file" style="margin-top:6px"><div class="tx-muted" data-p="${n}-info"></div></div>`;
      const P = kit.panel(`
        <div class="tx-panel-h">Compare</div>
        <div class="tx-prow" style="align-items:flex-start;gap:28px">${side('a')}${side('b')}</div>
        <div class="tx-muted" style="margin-bottom:10px">Only the parts that both sides have are compared. A file from another PBX works too.</div>
        <div class="tx-prow" style="margin:0"><button data-p="go" class="tx-primary">Compare</button><button data-p="cancel">Cancel</button></div>`);
      P('b').value = 'now';
      const files = {};
      for (const n of ['a', 'b']) {
        const sync = () => { P(`${n}-file`).style.display = P(n).value === 'file' ? '' : 'none'; };
        P(n).onchange = sync;
        sync();
        P(`${n}-file`).onchange = async () => {
          const f = P(`${n}-file`).files[0];
          files[n] = null;
          try {
            const j = JSON.parse(await f.text());
            if (j.format !== SNAP_FORMAT || !j.parts) throw new Error('this is not a snapshot of 3CX Tools');
            files[n] = j;
            P(`${n}-info`).textContent = `${stamp(j)}: ${Object.keys(j.parts).map(partLabel).join(', ')}`;
          } catch (e) { P(`${n}-info`).textContent = 'Cannot use this file: ' + e.message; }
        };
      }
      P('cancel').onclick = kit.hidePanel;
      P('go').onclick = async () => {
        const pick = (n) => (P(n).value === 'now' ? 'now' : files[n]);
        const a = pick('a'), b = pick('b');
        if (!a || !b) return tell('Choose the files', 'Choose a snapshot file for each side that is not This PBX now.');
        if (a === 'now' && b === 'now') return tell('Choose a file', 'At least one side must be a snapshot file.');
        // This PBX now: only the parts the file has
        const want = SNAP_PARTS.filter((p) => (a === 'now' ? b : a).parts[p.id]);
        kit.begin();
        const now = a === 'now' || b === 'now' ? await take(want) : null;
        kit.end();
        if (kit.closed) return;
        const A = a === 'now' ? now : a, B = b === 'now' ? now : b;
        sides = [a === 'now' ? 'Now' : stamp(A), b === 'now' ? 'Now' : stamp(B)];
        diff = snapDiff(A, B);
        L.cols = columns();
        kit.setFilters({});
        render();
        const items = new Set(diff.map((d) => `${d.part}|${d.key}`)).size, count = (k) => new Set(diff.filter((d) => d.kind === k).map((d) => `${d.part}|${d.key}`)).size;
        const both = SNAP_PARTS.filter((p) => A.parts[p.id] && B.parts[p.id]).map((p) => p.label.toLowerCase());
        status(`${plural(diff.length, 'difference')} in ${plural(items, 'item')}: ${count('changed')} changed, ${count('added')} added, ${count('removed')} removed. Compared: ${both.join(', ') || 'nothing (no parts in common)'}.` +
          (now?.failed.length ? `\nCould not read: ${now.failed.join('; ')}.` : ''));
      };
    };

    $('parts').addEventListener('change', () => kit.sync());
    status('Save a snapshot of the ticked parts, or compare two snapshots, or a snapshot with this PBX now.');
    render();
    return kit.handle();
  }

  // =====================================================================
  // Renumber, duplicate and delete users, queues, ring groups and digital receptionists (for the Users and Call handling pages)
  // =====================================================================
  // 3CX cannot change the number of a user, queue, ring group or digital receptionist. To renumber one, the tool creates a
  // new one with the new number and the settings of the old one (POST), points every place that names the old number to
  // the new one (as Replace in Where is it used), moves a user's phones, and only then deletes the old one (DELETE). A
  // user's logins (passwords, e-mail) go to the new user last, when the old one is gone and they cannot clash. Creating
  // first means that nothing is lost when a step fails: the old one is still there. There is no undo: to go back,
  // renumber again. They are done in an order that frees a number before it is taken again (101 → 102 after 102 → 103); a
  // circle (101 ↔ 102) needs a free number in between. Queues, ring groups and digital receptionists can also be duplicated.
  // Delete takes only what nothing points to (users also without a phone, and not registered now); Undo creates them again.
  // entries: [{ id, number, name, key }]: the Id in 3CX, the number, a name, and the key of the row on the page.
  const RENUMBER_FORMAT = '3cx-tools/renumber-backup';
  // Fields a new user does not get from the old one at first: lists that are set later, and logins that must be unique
  const RENUMBER_LATER = ['Id', 'Phones', 'ForwardingProfiles', 'ForwardingExceptions', 'Blfs', 'EmailAddress', 'AccessPassword', 'AuthID', 'AuthPassword',
    'DeskphonePassword', 'VMPIN', 'SIPID', 'ClickToCallId'];
  const RENUMBER_LOGINS = ['AuthID', 'AuthPassword', 'AccessPassword', 'VMPIN', 'DeskphonePassword', 'SIPID'];
  const RENUMBER_SECRET = ['AccessPassword', 'AuthID', 'AuthPassword', 'DeskphonePassword', 'VMPIN', 'SIPID', 'Secret'];
  const MUST_KEEP = ['Number', 'FirstName', 'LastName', 'Groups', 'PrimaryGroupId'];
  const FULL_USER = ['Groups($expand=Rights),Phones,ForwardingProfiles,ForwardingExceptions', 'Groups,Phones,ForwardingProfiles', 'Groups,Phones'];

  // Point every destination in o from old numbers to new ones
  function mapNumbers(o, map, peers) {
    const out = clone(o);
    eachDest(out, (d) => { if (map.has(String(d.Number ?? ''))) { d.Number = map.get(String(d.Number)); d.Name = peers.get(d.Number)?.name || d.Name; } });
    return out;
  }
  function mapKeys(xml, map, cx) {
    const keys = parseBlfs(xml);
    if (!keys) return xml;
    for (const k of keys) {
      const [n, ...rest] = String(k.value || '').split('\n');
      if (!map.has(n.trim())) continue;
      const to = map.get(n.trim());
      if (k.kind === 'CustomSpeedDial') k.value = [to, ...rest].join('\n');
      else Object.assign(k, { value: to, id: String(cx.users.get(to)?.Id ?? k.id) });
    }
    return renderBlfs(keys);
  }
  // A copy without passwords and other secrets, for the file
  const noSecrets = (o) => (Array.isArray(o) ? o.map(noSecrets) : o && typeof o === 'object'
    ? Object.fromEntries(Object.entries(o).filter(([k]) => !RENUMBER_SECRET.includes(k) && !SNAP_SECRET.test(k)).map(([k, v]) => [k, noSecrets(v)])) : o);
  const userByNumber = async (n) => (await getAll(`/Users?$filter=Number eq '${String(n).replace(/'/g, "''")}'&$select=Id,Number,FirstName,LastName`)).map(stripOdata)[0] || null;
  async function readFullUser(id) {
    let last;
    for (const ex of FULL_USER) {
      try { return stripOdata(await api(`/Users(${id})?$expand=${ex}`)); } catch (e) { last = e; if (!/-> 400/.test(e.message)) throw e; }
    }
    throw last;
  }
  // POST to an entity set; a field 3CX refuses (named in a 400) is left out and the request sent again, unless it is one of
  // keep. Resolves the fields left out
  async function createEntity(set, body, keep) {
    const dropped = [];
    for (let i = 0; i <= 20; i++) {
      try { await api(`/${set}`, { method: 'POST', body: JSON.stringify(body) }); return dropped; } catch (e) {
        const reply = String(e.message).split(' -> ').slice(1).join(' -> ');
        if (!/^400/.test(reply)) throw e;
        const quoted = [...reply.matchAll(/['"]([A-Za-z0-9_]+)['"]/g)].map((m) => m[1]), keys = Object.keys(body).filter((k) => !keep.includes(k));
        const bad = keys.find((k) => quoted.includes(k)) || keys.find((k) => new RegExp(`\\b${k}\\b`).test(reply));
        if (!bad) throw e;
        delete body[bad];
        dropped.push(bad);
      }
    }
    throw new Error(`3CX refused the new ${set === 'Users' ? 'user' : 'one'}`);
  }
  async function createUser(body) { return createEntity('Users', body, MUST_KEEP); }

  // Queues, ring groups and digital receptionists. lists: the lists in it, and how each item is sent back; src: the
  // source of the references engine; peer: its type among the extensions
  const RENUMBER_KINDS = {
    user: { label: 'Users', one: 'user', Kind: 'User' },
    queue: { label: 'Queues', one: 'queue', Kind: 'Queue', set: 'Queues', src: 'queues', peer: 'Queue', count: 'Agents', listQuery: 'Agents($select=Number)',
      lists: { Agents: (m) => ({ Number: m.Number, SkillGroup: m.SkillGroup || '1' }), Managers: (m) => ({ Number: m.Number }) }, members: ['Agents', 'Managers'] },
    ringgroup: { label: 'Ring groups', one: 'ring group', Kind: 'Ring group', set: 'RingGroups', src: 'ringGroups', peer: 'RingGroup', count: 'Members', listQuery: 'Members($select=Number)',
      lists: { Members: (m) => ({ Number: m.Number }) }, members: ['Members'] },
    ivr: { label: 'Digital receptionists', one: 'digital receptionist', Kind: 'Digital receptionist', set: 'Receptionists', src: 'ivrs', peer: 'IVR', count: 'Forwards', listQuery: 'Forwards',
      lists: { Forwards: ({ Id, ...f }) => f }, members: [] },
  };
  const ENTITY_KEEP = ['Number', 'Name'];
  const entityByNumber = async (set, n) => (await getAll(`/${set}?$filter=Number eq '${String(n).replace(/'/g, "''")}'&$select=Id,Number,Name`)).map(stripOdata)[0] || null;
  // The whole queue, ring group or digital receptionist, with its lists and departments
  async function readFullEntity(K, id) {
    const lists = Object.keys(K.lists).join(',');
    let last;
    for (const ex of [`${lists},Groups`, lists, '']) {
      try { return stripOdata(await api(`/${K.set}(${id})${ex ? `?$expand=${ex}` : ''}`)); } catch (e) { last = e; if (!/-> 400/.test(e.message)) throw e; }
    }
    throw last;
  }
  // Every number in a queue, ring group or digital receptionist that is in the map becomes the new one: destinations, and
  // the keys and timeouts of a digital receptionist
  function mapEntity(o, map, peers) {
    const out = mapNumbers(o, map, peers);
    const n = (v) => (map.has(String(v ?? '')) ? map.get(String(v)) : v);
    if (Array.isArray(out.Forwards)) out.Forwards = out.Forwards.map((f) => (IVR_NUMBERED.has(f.ForwardType) ? { ...f, ForwardDN: n(f.ForwardDN) } : f));
    for (const k of ['TimeoutForwardDN', 'InvalidKeyForwardDN']) if (k in out) out[k] = n(out[k]);
    return out;
  }
  // The body to create a copy of it: without its id, the lists as 3CX takes them, the departments as roles. members: also
  // the agents or members
  function entityBody(K, full, number, members = true) {
    const body = Object.fromEntries(Object.entries(full).filter(([k]) => k !== 'Id' && !k.includes('@odata')));
    body.Number = number;
    for (const [f, clean] of Object.entries(K.lists)) {
      if (!members && K.members.includes(f)) delete body[f];
      else if (Array.isArray(full[f])) body[f] = full[f].map(clean);
    }
    if (Array.isArray(full.Groups)) body.Groups = full.Groups.filter((g) => !isHiddenDept(g.Name)).map((g) => ({ GroupId: g.GroupId, ...(g.Rights?.RoleName ? { Rights: { RoleName: g.Rights.RoleName } } : {}) }));
    return body;
  }
  // Create it; a list 3CX left out of the new one is sent again. Resolves { id, dropped }
  async function createCopy(K, body) {
    const dropped = await createEntity(K.set, { ...body }, ENTITY_KEEP);
    const made = await entityByNumber(K.set, body.Number);
    if (!made) throw new Error(`3CX accepted it, but ${body.Number} was not found afterwards`);
    const again = Object.keys(K.lists).filter((f) => dropped.includes(f) && Array.isArray(body[f]));
    if (again.length) await api(`/${K.set}(${made.Id})`, patchOf(made.Id, Object.fromEntries(again.map((f) => [f, body[f]]))));
    return { id: made.Id, dropped: dropped.filter((f) => !again.includes(f)) };
  }
  // The order to do the users in: a user whose new number is another user's old number comes after that user
  function renumberOrder(items) {
    const out = [], left = [...items];
    while (left.length) {
      const i = left.findIndex((x) => !left.some((y) => y !== x && y.old === x.new));
      out.push(...left.splice(i < 0 ? 0 : i, 1));
    }
    return out;
  }


  // Users as they are now: phones, registration and roles, for Delete unused (later queries for older 3CX versions)
  const USERS_LIVE = [
    '/Users?$select=Id,Number,FirstName,LastName,IsRegistered&$expand=Phones($select=MacAddress),Groups($select=GroupId,Name;$expand=Rights($select=RoleName))',
    '/Users?$select=Id,Number,FirstName,LastName,IsRegistered&$expand=Phones($select=MacAddress)',
    '/Users?$select=Id,Number,FirstName,LastName,IsRegistered&$expand=Phones',
    '/Users?$select=Id,Number,FirstName,LastName',
  ];
  // Roles that run the PBX: such a user is deleted in 3CX itself, never in bulk
  const ADMIN_ROLES = { system_owners: 'a system owner', system_admins: 'a system admin' };
  // Undo of deleting a user: the same number, settings and logins again (as Renumber creates a user)
  const recreateUser = (full, name) => async () => {
    const n = String(full.Number);
    if (await userByNumber(n)) throw new Error('the number is used again');
    const body = Object.fromEntries(Object.entries(full).filter(([k]) => !RENUMBER_LATER.includes(k) && !k.includes('@odata')));
    body.Number = n;
    if (Array.isArray(full.Groups)) body.Groups = full.Groups.filter((g) => !isHiddenDept(g.Name)).map((g) => ({ GroupId: g.GroupId, ...(g.Rights?.RoleName ? { Rights: { RoleName: g.Rights.RoleName } } : {}) }));
    const dropped = await createUser(body), made = await userByNumber(n), notes = [];
    if (!made) throw new Error(`3CX accepted the user, but ${n} was not found afterwards`);
    const id = made.Id;
    try {
      const own = stripOdata(await api(`/Users(${id})?$select=Id&$expand=ForwardingProfiles`)), patch = {};
      if (Array.isArray(full.ForwardingProfiles)) patch.ForwardingProfiles = profilesFor(full.ForwardingProfiles, { Number: null }, { Number: n, name }, own.ForwardingProfiles || []);
      // A key for the user's own number points to the user's new Id
      if (full.Blfs) patch.Blfs = mapKeys(full.Blfs, new Map([[n, n]]), { users: new Map([[n, { Id: id }]]) });
      if (full.ForwardingExceptions?.length) patch.ForwardingExceptions = full.ForwardingExceptions.map(({ Id, ...e }) => e);
      if (Object.keys(patch).length) await api(`/Users(${id})`, patchOf(id, patch));
    } catch (e) { notes.push(`forwarding and keys not put back: ${errorText(e)}`); }
    try {
      const logins = { ...(full.EmailAddress ? { EmailAddress: full.EmailAddress } : {}), ...Object.fromEntries(RENUMBER_LOGINS.filter((k) => full[k]).map((k) => [k, full[k]])) };
      if (Object.keys(logins).length) await api(`/Users(${id})`, patchOf(id, logins));
    } catch (e) { notes.push(`logins not put back: ${errorText(e)}`); }
    if (dropped.length) notes.push(`left out: ${dropped.join(', ')}`);
    return notes.join('; ');
  };

  // Undo of deleting a queue, ring group or digital receptionist: the same number, settings and members again
  const recreateEntity = (K, full) => async () => {
    const n = String(full.Number);
    if (await entityByNumber(K.set, n)) throw new Error('the number is used again');
    const { dropped } = await createCopy(K, entityBody(K, full, n, true));
    return dropped.length ? `left out: ${dropped.join(', ')}` : '';
  };
  // What each kind loses when it is deleted
  const DELETE_LOSES = {
    user: 'Voicemail messages, greetings, call history and recordings of these users are lost: Undo does not bring those back.',
    queue: 'The statistics and call history of these queues are lost: Undo does not bring those back.',
  };


  // The number of digits of an extension on this PBX (Extension Number Length, a system setting); null when 3CX does not
  // tell. 3CX refuses a user, queue, ring group or digital receptionist with another length ("Number: WARNINGS.INVALID").
  let extensionDigits;
  async function extensionLength() {
    if (extensionDigits === undefined) {
      try { extensionDigits = Number(stripOdata(await api('/Defs/Pbx.GetSystemParameters()'))?.ENL) || null; } catch { extensionDigits = null; }
    }
    return extensionDigits;
  }
  // Why a new number cannot be used, or ''. map: old number -> new number; peers: every number in 3CX now; len: the number
  // of digits an extension must have, if known
  function planProblem(map, peers, old, len = null) {
    const to = map.get(old);
    if (!to) return 'no new number';
    if (!/^\d+$/.test(to)) return 'not a number';
    if (len && to.length !== len) return `${to.length} digits: extensions on this PBX have ${len}`;
    if (to === old) return 'the same number';
    const twice = [...map].find(([o, n]) => n === to && o !== old);
    if (twice) return `also planned for ${twice[0]}`;
    const p = peers.get(to);
    // A number that is renumbered away itself is free after that one is done
    if (p && !(map.has(to) && map.get(to) !== to)) return `${to} exists: ${peerText(p)}`;
    // The new one is made before the old one goes, so numbers can't go round in a circle
    for (let x = to, n = 0; map.has(x) && n <= map.size; x = map.get(x), n++) if (map.get(x) === old) return 'a circle: use a free number in between';
    return '';
  }

  // --- Renumber: a form for the new numbers, then a preview, then the run ---
  // ticked: the ticked entries; all: every entry on the page (a list can name any of them); after(results) runs after the run
  async function renumberPanel(kit, kind, ticked, all, after = () => {}) {
    const K = RENUMBER_KINDS[kind], user = kind === 'user';
    kit.status('Checking the numbers...');
    let peers, len;
    try { [peers, len] = await Promise.all([loadPeers(), extensionLength()]); } catch (e) { return kit.status('Error: ' + errorText(e)); }
    kit.status('');
    const P = kit.panel(`
      <div class="tx-panel-h">Renumber ${K.label.toLowerCase()}${len ? ` <span class="tx-muted">(extensions on this PBX have ${len} digits)</span>` : ''}</div>
      <div class="tx-prow">
        <label>New numbers<select data-p="how"><option value="prefix">Other first digits (1xx becomes 2xx)</option><option value="add">Add or subtract</option><option value="list">A list: old and new number per line</option></select></label>
        <label data-p="w-prefix">First digits<span class="tx-dest"><input data-p="from" placeholder="1" style="width:70px"> become <input data-p="to" placeholder="2" style="width:70px"></span></label>
        <label data-p="w-add" style="display:none">Add (or a minus)<input data-p="add" type="number" value="100" style="width:110px"></label>
      </div>
      <textarea data-p="list" rows="5" style="display:none" placeholder="101 201&#10;102 202"></textarea>
      <div class="tx-chips tx-places" data-p="pairs" style="margin:6px 0"></div>
      ${user ? `<label class="tx-inline"><input type="checkbox" data-p="keep" checked> Keep the same logins: phones and the 3CX app keep working with the same passwords</label>
      <label class="tx-inline"><input type="checkbox" data-p="copy" checked> Save a copy of these users first (a file without passwords)</label>` : ''}
      <div class="tx-muted" style="margin:8px 0 10px">The new ${K.one} is created first; the old one is deleted only when everything else worked. ${user
        ? 'Voicemail messages and greetings of the old users are not moved, and call history and recordings keep the old number.' : 'Statistics and call history stay with the old number.'}</div>
      <div class="tx-prow" style="margin:0"><button data-p="go" class="tx-primary">Next</button><button data-p="cancel">Cancel</button></div>`);
    const find = (n) => all.find((e) => e.number === n);
    // [entry, new number] of what the form gives
    const pairs = () => {
      const how = P('how').value;
      if (how === 'list') return parseTable(P('list').value.replace(/[ \t]*[;,\t ][ \t]*/g, '\t')).rows.filter((r) => r[0]).map((r) => [find(r[0]) || { number: r[0] }, r[1] || '']);
      if (how === 'add') { const n = Number(P('add').value); return ticked.map((e) => [e, Number.isFinite(n) && /^\d+$/.test(e.number) ? String(Number(e.number) + n).padStart(e.number.length, '0') : '']); }
      const a = P('from').value.trim(), b = P('to').value.trim();
      return ticked.filter((e) => a && e.number.startsWith(a)).map((e) => [e, b + e.number.slice(a.length)]);
    };
    const plan = () => {
      const p = pairs(), map = new Map(p.filter(([e]) => e.id != null).map(([e, n]) => [e.number, n]));
      return { p, map, bad: p.map(([e, n]) => [e, n, e.id == null ? `not a ${K.one} here` : planProblem(map, peers, e.number, len)]).filter(([, , w]) => w) };
    };
    const sync = () => {
      const how = P('how').value;
      P('w-prefix').style.display = how === 'prefix' ? '' : 'none';
      P('w-add').style.display = how === 'add' ? '' : 'none';
      P('list').style.display = how === 'list' ? '' : 'none';
      const { p, map } = plan();
      P('pairs').innerHTML = p.map(([e, n]) => { const why = e.id == null ? `not a ${K.one} here` : planProblem(map, peers, e.number, len);
        return `<span>${esc(e.number)} → <b>${esc(n || '?')}</b> ${esc(e.name || '')}${why ? ` <span class="tx-no">${esc(why)}</span>` : ''}</span>`; }).join('') ||
        `<span class="tx-faint">${how === 'prefix' ? `Type the first digits${ticked.length ? '' : ', and tick what to renumber'}.` : 'Nothing yet.'}</span>`;
      P('go').disabled = !p.length || plan().bad.length > 0;
      P('go').textContent = p.length ? `Next: ${plural(map.size, K.one)}` : 'Next';
    };
    for (const n of ['how', 'from', 'to', 'add', 'list']) P(n).addEventListener('input', sync);
    P('how').onchange = sync;
    P('cancel').onclick = kit.hidePanel;
    P('go').onclick = () => {
      const { map, bad } = plan();
      if (bad.length || !map.size) return;
      renumberRun(kit, kind, all.filter((e) => map.has(e.number)), map, { keep: !!P('keep')?.checked, copy: !!P('copy')?.checked, after });
    };
    sync();
  }

  async function renumberRun(kit, kind, entries, map, { keep = true, copy = false, after = () => {} } = {}) {
    const K = RENUMBER_KINDS[kind], user = kind === 'user';
    kit.begin();
    kit.status(`Reading the ${K.label.toLowerCase()} and every place that points to them...`);
    let refs, items;
    try {
      refs = await loadRefs();
      const ids = new Set(entries.map((e) => e.id)), src = user ? 'users' : K.src;
      items = [];
      for (const e of entries) {
        const full = user ? await readFullUser(e.id) : await readFullEntity(K, e.id);
        const all = refs.places.filter((p) => p.number === e.number && p.kind !== 'cover');
        // A place inside one that is renumbered too is in its copy already
        items.push({ id: e.id, key: e.key, old: e.number, new: map.get(e.number), name: e.name, full, info: all.filter((p) => p.kind === 'info'),
          places: all.filter((p) => p.kind !== 'info' && !(p.src === src && ids.has(p.id))) });
      }
    } catch (e) {
      kit.end();
      return kit.status('Error: ' + errorText(e));
    }
    kit.end();
    if (kit.closed) return;
    items = renumberOrder(items);
    if (user && copy) {
      saveJson(`3cx-renumber-${location.hostname}-${today()}.json`, {
        format: RENUMBER_FORMAT, version: 1, pbx: location.host, made: new Date().toISOString(),
        users: items.map((x) => ({ old: x.old, new: x.new, name: x.name, user: noSecrets(x.full) })), places: items.flatMap((x) => x.places),
      });
    }
    kit.status('Check every change in the preview.');
    const info = items.flatMap((x) => x.info.map((p) => `${p.owner} · ${p.what} (${p.why})`));
    const rows = items.flatMap((x) => {
      const L1 = `${x.old} → ${x.new}`;
      return user ? [[L1, `User ${x.new} ${x.name}`, 'New user', '', `created with the settings of ${x.old}`],
        ...x.places.map((p) => [L1, p.owner, p.what, x.old, x.new]),
        ...(x.full.Phones || []).map((ph) => [L1, ph.Name || ph.TemplateName || 'Phone', `Phone ${ph.MacAddress}`, `on ${x.old}`, `on ${x.new}`]),
        [L1, `User ${x.old} ${x.name}`, 'Old user', 'exists', 'deleted'],
        [L1, `User ${x.new} ${x.name}`, 'Logins', '', keep ? `the same passwords as ${x.old}` : 'new passwords; welcome email']]
        : [[L1, `${K.Kind} ${x.new} ${x.name}`, `New ${K.one}`, '', `created with the settings of ${x.old}`],
          ...x.places.map((p) => [L1, p.owner, p.what, x.old, x.new]),
          [L1, `${K.Kind} ${x.old} ${x.name}`, `Old ${K.one}`, 'exists', 'deleted']];
    });
    if (!(await preview({
      title: `Renumber ${plural(items.length, K.one)}`, head: [user ? 'User' : 'Number', 'Place', 'What', 'Now', 'New'], action: 'Renumber', danger: true, file: 'renumber', rows,
      warn: ['Undo is not possible: to go back, renumber again from the new to the old numbers.',
        user ? 'Voicemail messages and greetings of the old users are not moved. Call history and recordings keep the old number.'
          : `Statistics and call history stay with the old ${K.one}${kind === 'queue' ? ', and the agents are logged in to the new queue as they are to all queues' : ''}.`,
        info.length && `Not changed: ${info.join('; ')}.`],
    }))) return kit.status('Nothing was renumbered.');
    const made = []; // copies made in this run, to point them to the numbers that are done later
    kit.hidePanel();
    await kit.batch({
      title: 'Renumber', items, noun: K.one, verb: 'Renumbering', done: 'renumbered', rest: 'The others were left as they are; see the results.',
      label: (it) => `${it.old} → ${it.new} ${it.name}`, key: (it) => it.key,
      fn: (it) => (user ? renumberUser(kit, it, map, refs, keep) : renumberEntity(kit, K, it, items, refs, made)),
      after,
    });
  }

  // Move every place that points to the old number. Resolves [done, failed]
  async function movePlaces(it, refs, notes) {
    let done = 0, bad = 0;
    for (const item of refItems(it.places.map((p) => ({ place: p, from: it.old, to: it.new })))) {
      try {
        const r = await refRun(item, { add() {} }, refs.cx, null);
        if (r.state && r.state !== 'ok') { bad++; notes.push(`${item.label}: ${r.text}`); } else done += item.changes.length;
      } catch (e) { bad++; notes.push(`${item.label}: ${errorText(e)}`); }
    }
    return [done, bad];
  }

  // One user: create, own settings, places, phones, delete, logins, reprovision
  async function renumberUser(kit, it, map, refs, keep) {
    const { old, full } = it, to = it.new, say = (m) => kit.status(`${old} → ${to}: ${m}`), notes = [];
    // 1. The new user (or the one an earlier run made)
    say('creating the new user...');
    let dropped = [];
    const there = await userByNumber(to);
    if (there && !(there.FirstName === full.FirstName && there.LastName === full.LastName)) throw new Error(`${to} exists`);
    if (!there) {
      const body = Object.fromEntries(Object.entries(full).filter(([k]) => !RENUMBER_LATER.includes(k) && !k.includes('@odata')));
      body.Number = to;
      if (Array.isArray(full.Groups)) body.Groups = full.Groups.filter((g) => !isHiddenDept(g.Name)).map((g) => ({ GroupId: g.GroupId, ...(g.Rights?.RoleName ? { Rights: { RoleName: g.Rights.RoleName } } : {}) }));
      dropped = await createUser(body);
    }
    const made = await userByNumber(to);
    if (!made) throw new Error(`3CX accepted the new user, but ${to} was not found afterwards`);
    const newId = made.Id;
    refs.cx.peers.set(to, { id: newId, number: to, name: it.name, type: 'Extension' });
    refs.cx.users.set(to, { Id: newId, Number: to });
    // 2. The old user's own forwarding, exceptions and keys, with every number of the plan changed
    say('copying the forwarding and keys...');
    try {
      const own = stripOdata(await api(`/Users(${newId})?$select=Id&$expand=ForwardingProfiles`));
      const patch = {};
      // Numbers first, then the statuses matched by name (so a number is changed only once)
      if (Array.isArray(full.ForwardingProfiles)) patch.ForwardingProfiles = profilesFor(mapNumbers(full.ForwardingProfiles, map, refs.cx.peers), { Number: null }, { Number: to, name: it.name }, own.ForwardingProfiles || []);
      if (full.Blfs) patch.Blfs = mapKeys(full.Blfs, map, refs.cx);
      if (full.ForwardingExceptions?.length) patch.ForwardingExceptions = mapNumbers(full.ForwardingExceptions.map(({ Id, ...e }) => e), map, refs.cx.peers);
      if (Object.keys(patch).length) await api(`/Users(${newId})`, patchOf(newId, patch));
    } catch (e) { notes.push(`forwarding and keys not copied: ${errorText(e)}`); }
    // 3. Every place that points to the old number
    say(`moving ${plural(it.places.length, 'place')}...`);
    const [placesDone, placesBad] = await movePlaces(it, refs, notes);
    // 4. The phones
    const phones = (full.Phones || []).map(({ Id, ...ph }) => ph);
    let phonesOk = true;
    if (phones.length) {
      say(`moving ${plural(phones.length, 'phone')}...`);
      let off = false;
      try {
        await api(`/Users(${it.id})`, patchOf(it.id, { Phones: [] }));
        off = true;
        await api(`/Users(${newId})`, patchOf(newId, { Phones: phones }));
        const now = stripOdata(await api(`/Users(${newId})?$select=Id&$expand=Phones`)).Phones || [];
        const lost = phones.filter((ph) => !now.some((x) => macKey(x.MacAddress) === macKey(ph.MacAddress)));
        if (lost.length) { phonesOk = false; notes.push(`3CX did not keep ${plural(lost.length, 'phone')} on ${to}: ${lost.map((ph) => ph.MacAddress).join(', ')}`); }
      } catch (e) { phonesOk = false; notes.push(`phones not moved: ${errorText(e)}`); }
      // Phones that did not reach the new user go back to the old one, so they are not lost
      if (!phonesOk && off) {
        try {
          await api(`/Users(${newId})`, patchOf(newId, { Phones: [] }));
          await api(`/Users(${it.id})`, patchOf(it.id, { Phones: full.Phones }));
          notes.push(`the phones are back on ${old}`);
        } catch (e) { notes.push(`the phones could not be put back on ${old} either (${errorText(e)}): add them in 3CX`); }
      }
    }
    // 5. The old user, only when all went well
    const why = !phonesOk ? 'the phones did not move' : placesBad ? `${plural(placesBad, 'place')} did not change` : '';
    if (why) return { state: 'warn', text: `${old} is still there, because ${why}. ${notes.join('; ')}` };
    say(`deleting ${old}...`);
    try { await api(`/Users(${it.id})`, { method: 'DELETE' }); } catch (e) { return { state: 'warn', text: `${old} is still there: 3CX did not delete it (${errorText(e)}). ${notes.join('; ')}`.trim() }; }
    it.deleted = true;
    // 6. The logins, now that the old user is gone
    say('setting the logins...');
    try {
      const logins = { ...(full.EmailAddress ? { EmailAddress: full.EmailAddress } : {}),
        ...(keep ? Object.fromEntries(RENUMBER_LOGINS.filter((k) => full[k]).map((k) => [k, full[k]])) : {}) };
      if (Object.keys(logins).length) await api(`/Users(${newId})`, patchOf(newId, logins));
      if (!keep) await api(`/Users(${newId})/Pbx.SendWelcomeEmail`, { method: 'POST', body: '{}' });
    } catch (e) { notes.push(`logins: ${errorText(e)}`); }
    // 7. The phones get their configuration with the new number
    for (const ph of phones) {
      try { await api('/Users/Pbx.ReprovisionPhone', { method: 'POST', body: JSON.stringify({ mac: ph.MacAddress }) }); } catch (e) { notes.push(`reprovision of ${ph.MacAddress}: ${errorText(e)}`); }
    }
    const text = `${to} created, ${plural(placesDone, 'place')}, ${plural(phones.length, 'phone')}, ${old} deleted${dropped.length ? `; left out: ${dropped.join(', ')}` : ''}`;
    return notes.length ? { state: 'warn', text: `${text}. ${notes.join('; ')}` } : { text };
  }

  // One queue, ring group or digital receptionist: create, point the copies made before to it, places, delete
  async function renumberEntity(kit, K, it, items, refs, made) {
    const { old, full } = it, to = it.new, say = (m) => kit.status(`${old} → ${to}: ${m}`), notes = [];
    // Numbers of the plan that exist already: the ones done, and this one itself
    const done = new Map([[old, to], ...items.filter((x) => x.made).map((x) => [x.old, x.new])]);
    // 1. The new one (or the one an earlier run made)
    say(`creating the new ${K.one}...`);
    let id, dropped = [];
    const there = await entityByNumber(K.set, to);
    if (there && there.Name !== full.Name) throw new Error(`${to} exists`);
    if (there) id = there.Id;
    else ({ id, dropped } = await createCopy(K, mapEntity(entityBody(K, full, to), done, refs.cx.peers)));
    it.made = true;
    refs.cx.peers.set(to, { id, number: to, name: it.name, type: K.peer });
    // Copies made before point to this one's old number: now to the new one
    for (const m of made) {
      try {
        const cur = await readFullEntity(K, m.id), next = mapEntity(cur, new Map([[old, to]]), refs.cx.peers);
        const fields = Object.keys(next).filter((f) => f !== 'Groups' && JSON.stringify(next[f]) !== JSON.stringify(cur[f]));
        const body = Object.fromEntries(fields.map((f) => [f, K.lists[f] && Array.isArray(next[f]) ? next[f].map(K.lists[f]) : next[f]]));
        if (fields.length) await api(`/${K.set}(${m.id})`, patchOf(m.id, body));
      } catch (e) { notes.push(`${m.number} still points to ${old}: ${errorText(e)}`); }
    }
    made.push({ id, number: to });
    // 2. Every place that points to the old number
    say(`moving ${plural(it.places.length, 'place')}...`);
    const [placesDone, placesBad] = await movePlaces(it, refs, notes);
    // 3. The old one, only when all went well
    if (placesBad) return { state: 'warn', text: `${old} is still there, because ${plural(placesBad, 'place')} did not change. ${notes.join('; ')}` };
    say(`deleting ${old}...`);
    try { await api(`/${K.set}(${it.id})`, { method: 'DELETE' }); } catch (e) { return { state: 'warn', text: `${old} is still there: 3CX did not delete it (${errorText(e)}). ${notes.join('; ')}`.trim() }; }
    it.deleted = true;
    const text = `${to} created, ${plural(placesDone, 'place')}, ${old} deleted${dropped.length ? `; left out: ${dropped.join(', ')}` : ''}`;
    return notes.length ? { state: 'warn', text: `${text}. ${notes.join('; ')}` } : { text };
  }

  // --- Duplicate queues, ring groups or digital receptionists: a copy with a new number and name ---
  async function duplicatePanel(kit, kind, sel, after = () => {}) {
    const K = RENUMBER_KINDS[kind];
    kit.status('Checking the numbers...');
    let peers, len;
    try { [peers, len] = await Promise.all([loadPeers(), extensionLength()]); } catch (e) { return kit.status('Error: ' + errorText(e)); }
    kit.status('');
    // The first free number above each one, that no other copy takes
    const taken = new Set(peers.keys()), free = (n) => {
      let x = Number(n);
      do x++; while (taken.has(String(x).padStart(n.length, '0')));
      const v = String(x).padStart(n.length, '0');
      taken.add(v);
      return v;
    };
    const P = kit.panel(`
      <div class="tx-panel-h">Duplicate ${plural(sel.length, K.one)}</div>
      <div class="tx-me" style="grid-template-columns:minmax(200px,auto) 120px minmax(220px,1fr);max-width:820px">
        <span class="tx-muted">Copy of</span><span class="tx-muted">New number</span><span class="tx-muted">New name</span>
        ${sel.map((u, i) => `<span>${esc(u.number)} ${esc(u.name)}</span><input data-p="num${i}" value="${esc(/^\d+$/.test(u.number) ? free(u.number) : '')}"><input data-p="name${i}" value="${esc(`${u.name} (copy)`)}">`).join('')}
      </div>
      ${K.members.length ? `<label class="tx-inline" style="margin-top:8px"><input type="checkbox" data-p="members" checked> Also copy the ${kind === 'queue' ? 'agents and managers' : 'members'}</label>`
        : '<div class="tx-muted" style="margin-top:8px">The keys of the menu are copied too.</div>'}
      <div class="tx-muted" style="margin-top:4px">All other settings are copied as they are. Nothing points to the copies yet.</div>
      <div class="tx-no" data-p="err" style="margin:6px 0"></div>
      <div class="tx-prow" style="margin:0"><button data-p="go" class="tx-primary">Duplicate</button><button data-p="cancel">Cancel</button></div>`);
    P('cancel').onclick = kit.hidePanel;
    P('go').onclick = async () => {
      const copies = sel.map((u, i) => ({ from: u, to: P('num' + i).value.trim(), name: P('name' + i).value.trim() }));
      const why = copies.map((c) => (!/^\d+$/.test(c.to) ? `${c.from.number}: enter a number` : len && c.to.length !== len ? `${c.to}: extensions on this PBX have ${len} digits`
        : peers.has(c.to) ? `${c.to} exists: ${peerText(peers.get(c.to))}`
        : copies.filter((x) => x.to === c.to).length > 1 ? `${c.to}: twice` : !c.name ? `${c.from.number}: enter a name` : '')).filter(Boolean);
      if (why.length) { P('err').textContent = why.join('; '); return; }
      const members = P('members') ? P('members').checked : true;
      const who = kind === 'queue' ? 'agents and managers' : 'members';
      if (!(await preview({
        title: `Duplicate ${plural(copies.length, K.one)}`, head: ['Number', 'Name', 'New number', 'New name'], action: 'Duplicate', file: 'duplicate',
        note: `All settings are copied${K.members.length ? (members ? `, with the ${who}` : `, without the ${who}`) : ', with the keys'}.`,
        rows: copies.map((c) => [c.from.number, c.from.name, c.to, c.name]),
      }))) return;
      kit.hidePanel();
      await kit.batch({
        title: `Duplicate ${K.label.toLowerCase()}`, items: copies, noun: K.one, verb: 'Copying', done: 'created', label: (c) => `${c.from.number} ${c.from.name} → ${c.to}`, key: (c) => c.from.key,
        fn: async (c, undo) => {
          const full = await readFullEntity(K, c.from.id), body = entityBody(K, full, c.to, members);
          body.Name = c.name;
          const { id, dropped } = await createCopy(K, body);
          undo.add({ key: c.from.key, label: `${c.to} ${c.name}`, rows: [[`${K.Kind} ${c.to}`, 'created', 'deleted']], fn: async () => {
            const now = await entityByNumber(K.set, c.to);
            if (!now || now.Id !== id) throw new Error('changed in 3CX after this run, so it is left as it is');
            await api(`/${K.set}(${id})`, { method: 'DELETE' });
          } });
          return { text: `${c.to} ${c.name} created${dropped.length ? `; left out: ${dropped.join(', ')}` : ''}` };
        },
        after,
      });
    };
  }

  // --- Delete what nothing uses: users (also without a phone, and not registered now), queues, ring groups, menus ---
  // entries: [{ number, name, key }] of one kind; after(results) runs after the run
  async function deleteUnused(kit, kind, entries, after = () => {}) {
    const K = RENUMBER_KINDS[kind], user = kind === 'user';
    kit.hideResults();
    kit.begin();
    kit.status('Checking that nothing uses them...');
    let refs, live = new Map();
    try {
      refs = await loadRefs();
      if (user) live = new Map((await firstWorking(USERS_LIVE)).map((u) => [String(u.Number), stripOdata(u)]));
    } catch (e) {
      kit.end();
      return kit.status('Error: ' + errorText(e));
    }
    kit.end();
    kit.status('');
    // A part this 3CX does not have (404) cannot point to anything; one that could not be read for another reason might
    const blocking = refs.failed.filter((f) => !/\(404\)/.test(f));
    if (blocking.length) return tell('Not deleted', `These could not be read: ${blocking.join('; ')}, so it is not known whether they are used.`);
    const uses = (n) => refs.places.filter((p) => p.number === n && p.kind !== 'cover');
    const role = (u) => (u?.Groups || []).map((g) => ADMIN_ROLES[g.Rights?.RoleName]).find(Boolean);
    const why = (e) => {
      const used = uses(e.number), counted = used.filter((p) => p.kind !== 'info');
      if (counted.length) return `used ${counted.length}×`;
      if (used.length) return `named in ${used[0].owner} · ${used[0].what}`;
      if (!user) return '';
      const u = live.get(e.number);
      if (!u) return 'not found among the users';
      if (role(u)) return `${role(u)}: delete it in 3CX itself`;
      if (!Array.isArray(u.Phones)) return 'phones unknown';
      if (u.Phones.length) return `has ${plural(u.Phones.length, 'phone')}`;
      if (!('IsRegistered' in u)) return 'registration unknown';
      if (u.IsRegistered === true) return 'registered now';
      return '';
    };
    const todo = entries.filter((e) => !why(e)), left = entries.filter(why);
    if (!todo.length) return tell('Nothing to delete', left.map((e) => `${e.number} ${e.name}: ${why(e)}`).join('\n'));
    const P = kit.panel(`
      <div class="tx-panel-h">Delete ${plural(todo.length, K.one)} that nothing uses</div>
      <div class="tx-muted" style="margin-bottom:6px">Nothing points to ${todo.length === 1 ? 'it' : 'them'}${user ? `, and ${todo.length === 1 ? 'it has' : 'they have'} no IP phone and no phone or app registered now` : ''}.</div>
      ${left.length ? `<div class="tx-muted" style="margin-bottom:6px">Left out: ${left.map((e) => `${esc(e.number)} (${esc(why(e))})`).join(', ')}.</div>` : ''}
      <label class="tx-inline"><input type="checkbox" data-p="copy" checked> Save a copy of them first (a file without passwords)</label>
      <div class="tx-prow" style="margin:10px 0 0"><button data-p="go" class="tx-primary tx-red">Delete</button><button data-p="cancel">Cancel</button></div>`);
    P('cancel').onclick = kit.hidePanel;
    P('go').onclick = async () => {
      const copy = P('copy').checked;
      // Everything of each one, for the copy and for Undo
      kit.begin();
      const read = await kit.run(todo, {
        verb: 'Reading', label: (e) => `${e.number} ${e.name}`.trim(), key: (e) => e.key,
        fn: async (e) => {
          if (user) return { full: await readFullUser(live.get(e.number).Id) };
          const x = await entityByNumber(K.set, e.number);
          if (!x) throw new Error(`no ${K.one} with this number`);
          return { full: await readFullEntity(K, x.Id) };
        },
      });
      kit.end();
      if (kit.closed) return;
      const bad = read.filter((x) => x.state !== 'ok');
      if (bad.length) { kit.showResults(read, 'Reading'); return kit.status(`Nothing was deleted: ${plural(bad.length, K.one)} could not be read.`); }
      const items = read.map((x) => ({ number: x.item.number, name: x.item.name, key: x.item.key, full: x.full }));
      if (copy) saveJson(`3cx-deleted-${location.hostname}-${today()}.json`, { format: '3cx-tools/deleted', version: 1, pbx: location.host, made: new Date().toISOString(),
        items: items.map((x) => ({ type: K.Kind, ...noSecrets(x.full) })) });
      if (!(await preview({
        title: `Delete ${plural(items.length, K.one)}`, head: user ? ['Number', 'Name', 'E-mail', 'Now', 'New'] : ['Number', 'Name', 'Now', 'New'], action: 'Delete', danger: true, file: 'delete',
        note: `Undo last change creates them again with the same number and settings${user ? ' and logins' : K.members.length ? ', with their members' : ', with their keys'}, until the page is reloaded.`,
        warn: [DELETE_LOSES[kind], 'Call flow apps are not checked: something used only there shows as not used.'],
        rows: items.map((x) => (user ? [x.number, x.name, x.full.EmailAddress || '', 'exists', 'deleted'] : [x.number, x.name, 'exists', 'deleted'])),
      }))) return kit.status('Nothing was deleted.');
      kit.hidePanel();
      await kit.batch({
        title: `Delete ${K.label.toLowerCase()}`, undoNote: DELETE_LOSES[kind] || '', items, noun: K.one, verb: 'Deleting', done: 'deleted',
        label: (x) => `${x.number} ${x.name}`.trim(), key: (x) => x.key,
        fn: async (x, undo) => {
          await api(`/${user ? 'Users' : K.set}(${x.full.Id})`, { method: 'DELETE' });
          undo.add({ key: x.key, label: `${x.number} ${x.name}`.trim(), rows: [[K.Kind, 'deleted', 'created again']], fn: user ? recreateUser(x.full, x.name) : recreateEntity(K, x.full) });
          return (await (user ? userByNumber(x.number) : entityByNumber(K.set, x.number))) ? { state: 'warn', text: '3CX still lists it' } : {};
        },
        after,
      });
    };
  }

  // =====================================================================
  // Tool registry (add new tools here)
  // =====================================================================
  // The menu shows the tools per group, in this order. about: the line under the title; words: more to find it by.
  // mount(root, ctx) draws the tool in root; ctx has id, params, openTool(id, params) for a link, and setTitle(text).
  const TOOL_GROUPS = ['Users', 'Phones', 'Call routing', 'Overview'];
  const TOOLS = [
    { id: 'usersheet', group: 'Users', icon: 'table', title: 'Users', mount: mountUserSheet,
      about: 'Names, e-mail, mobile, caller ID and department in one sheet; renumber, delete unused', words: 'edit spreadsheet excel paste bulk outbound mail renumber change number migrate delete remove unused' },
    { id: 'members', group: 'Users', icon: 'users', title: 'Queue & ring group members', mount: mountMembers,
      about: 'Tick the users of a queue or ring group', words: 'agents add remove' },
    { id: 'memberships', group: 'Users', icon: 'list', title: 'User memberships', mount: mountMemberships,
      about: 'The queues and ring groups of each user, and queue login', words: 'agents log in out logout status' },
    { id: 'template', group: 'Users', icon: 'copy', title: 'Copy from a template user', mount: mountTemplate,
      about: 'Forwarding, hours, voicemail and more, to many users', words: 'settings recording language permissions' },
    { id: 'blf', group: 'Users', icon: 'grid', title: 'BLF keys', mount: mountBlf,
      about: 'Edit the phone keys of a user, or copy them to others', words: 'buttons speed dial parking' },
    { id: 'phones', group: 'Phones', icon: 'phone', title: 'Phone settings', mount: mountPhones,
      about: 'Language, time zone, ring tone and more; reprovision', words: 'transfer screensaver backlight led date format' },
    { id: 'firmware', group: 'Phones', icon: 'download', title: 'Phone firmware', mount: mountFirmware,
      about: 'See which phones have an update, and upgrade them', words: 'version update' },
    { id: 'rps', group: 'Phones', icon: 'refresh', title: 'Phone RPS', mount: mountRps,
      about: 'Register phones again with the RPS server of their maker', words: 'yealink redirect provisioning resend' },
    { id: 'routers', group: 'Phones', icon: 'share', title: 'Router phones', mount: mountRouters,
      about: 'Which phones are behind which router phone, its connection, and move them', words: 'sbc connection status latency provisioning link key' },
    { id: 'callhandling', group: 'Call routing', icon: 'sliders', title: 'Call handling', mount: mountQueueSettings,
      about: 'Queues, ring groups and digital receptionists: settings, copy, duplicate, renumber, delete', words: 'queue ring group receptionist menu ivr strategy timeout music recording duplicate copy clone renumber delete settings' },
    { id: 'dids', group: 'Call routing', icon: 'hash', title: 'DID numbers', mount: mountDids,
      about: 'Add ranges to a trunk, route and name many numbers at once', words: 'inbound rules route phone numbers name rename display label description' },
    { id: 'officehours', group: 'Call routing', icon: 'clock', title: 'Office hours', mount: mountOfficeHours,
      about: 'The week of every department side by side', words: 'break times opening hours' },
    { id: 'holidays', group: 'Call routing', icon: 'calendar', title: 'Department holidays', mount: mountHolidays,
      about: 'Copy holidays between departments', words: 'closed days' },
    { id: 'outbound', group: 'Call routing', icon: 'out', title: 'Outbound rules', mount: mountOutbound,
      about: 'Edit, copy, order, export and import rules and emergency numbers', words: 'trunk prefix emergency 112 911 999 sos' },
    { id: 'tester', group: 'Call routing', icon: 'check', title: 'Outbound rule tester', mount: mountTester,
      about: 'The rule, trunk and caller ID a call would get', words: 'simulate emergency move user department' },
    { id: 'health', group: 'Overview', icon: 'activity', title: 'Health check', mount: mountHealth,
      about: 'What looks wrong, with a link to where you fix it', words: 'offline errors problems' },
    { id: 'usage', group: 'Overview', icon: 'target', title: 'Where is it used', mount: mountUsage,
      about: 'Every place that points to an extension, and replace it', words: 'references find replace unused orphan' },
    { id: 'audio', group: 'Overview', icon: 'music', title: 'Audio files', mount: mountAudio,
      about: 'Which prompts and music are used; upload, download, rename, delete', words: 'wav mp3 unused prompt upload download zip rename replace delete remove' },
    { id: 'snapshot', group: 'Overview', icon: 'layers', title: 'Snapshot & compare', mount: mountSnapshot,
      about: 'Save the configuration, and see what changed', words: 'backup diff difference export json' },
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
          <button id="tx-back" style="display:none">‹ Menu</button>
          <h2 id="tx-title">3CX Tools</h2>
          <button id="tx-theme" title="Theme: auto, light or dark"></button>
          <button id="tx-close" title="Close">×</button>
        </header>
        <div id="tx-body"></div>
      </div>`;
    document.body.append(btn, overlay);

    const q = (id) => overlay.querySelector('#' + id);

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

    // The open tool, and the tools behind it: a link opens the next tool on top, and Back returns to where you were
    let current = null; // { tool, handle, view, title }
    let trail = [];

    const canLeave = async (list) => {
      const why = list.map((c) => c?.handle?.isDirty?.()).find(Boolean);
      return !why || ask('Leave this tool?', why, 'Leave');
    };
    // Let a tool stop what it keeps running (such as a live connection, or a run)
    const stop = (c) => { try { c?.handle?.destroy?.(); } catch { /* the tool is closed anyway */ } };
    function stopAll() {
      [current, ...trail].forEach(stop);
      current = null;
      trail = [];
    }

    function showHome() {
      stopAll();
      q('tx-back').style.display = 'none';
      q('tx-title').textContent = '3CX Tools';
      q('tx-modal').classList.add('home');
      q('tx-body').innerHTML = '<div class="tx-find"><input id="tx-find" placeholder="Find a tool, or type an extension number" aria-label="Find a tool" autocomplete="off"></div><div class="tx-home"></div>';
      const item = (t, title = t.title, about = t.about, number = '') =>
        `<button class="tx-item" data-tool="${t.id}"${number ? ` data-number="${esc(number)}"` : ''}>${icon(t.icon)}<span>${esc(title)}<small>${esc(about)}</small></span></button>`;
      const draw = () => {
        const text = q('tx-find').value.trim(), words = text.toLowerCase().split(/\s+/).filter(Boolean);
        const hits = TOOLS.filter((t) => words.every((w) => `${t.title} ${t.about} ${t.words || ''}`.toLowerCase().includes(w)));
        const number = /^[\d*#]+x*$/i.test(text) ? `<div><h4>Extension</h4>${item(TOOLS.find((t) => t.id === 'usage'), `Where is ${text} used?`, 'Every queue, ring group, menu, forwarding rule, number and phone key that points to it', text)}</div>` : '';
        q('tx-body').querySelector('.tx-home').innerHTML = number + TOOL_GROUPS.map((g) => [g, hits.filter((t) => t.group === g)]).filter(([, l]) => l.length)
          .map(([g, l]) => `<div><h4>${esc(g)}</h4>${l.map((t) => item(t)).join('')}</div>`).join('') || '<div class="tx-empty">No tool matches.</div>';
      };
      q('tx-find').oninput = draw;
      q('tx-find').onkeydown = (e) => { if (e.key === 'Enter') q('tx-body').querySelector('.tx-item')?.click(); };
      draw();
      if (overlay.style.display === 'flex') q('tx-find').focus();
    }

    const listOf = (entry) => entry.view.querySelector('.tx-scroll');
    function show(entry) {
      current = entry;
      q('tx-modal').classList.remove('home');
      q('tx-back').style.display = '';
      q('tx-back').textContent = `‹ ${trail.length ? trail[trail.length - 1].tool.title : 'Menu'}`;
      q('tx-back').title = trail.length ? 'Back to where you were' : 'Back to the menu';
      q('tx-title').textContent = entry.title;
      q('tx-body').replaceChildren(entry.view);
      if (entry.scroll) listOf(entry).scrollTop = entry.scroll;
    }

    // params: { filters, ... } for the tool; linked: opened from the tool that is open now, which stays as it is
    async function openTool(id, params = {}, linked = false) {
      const tool = TOOLS.find((t) => t.id === id);
      if (!tool) return;
      if (linked && current) {
        current.scroll = listOf(current)?.scrollTop; // taking the tool out of the page would lose it
        trail.push(current);
      } else {
        if (!(await canLeave([current, ...trail]))) return;
        stopAll();
      }
      // Fresh container per tool: late responses of a closed tool cannot touch the new one
      const entry = { tool, title: tool.title, view: document.createElement('div'), handle: null };
      entry.view.className = 'tx-view';
      show(entry);
      entry.handle = tool.mount(entry.view, {
        id, params,
        openTool: (next, p) => openTool(next, p, true),
        setTitle: (t) => { entry.title = t; if (current === entry) q('tx-title').textContent = t; },
      });
    }

    q('tx-body').addEventListener('click', (e) => {
      const c = e.target.closest('.tx-item[data-tool]');
      if (c) openTool(c.dataset.tool, c.dataset.number ? { filters: { search: c.dataset.number } } : {});
    });
    q('tx-back').onclick = async () => {
      if (!(await canLeave([current]))) return;
      if (!trail.length) return showHome();
      stop(current);
      show(trail.pop());
      current.handle?.resume?.();
    };

    const open = () => {
      applyTheme();
      overlay.style.display = 'flex';
      if (!q('tx-body').childElementCount) showHome(); else q('tx-find')?.focus();
    };
    const close = async () => {
      if (!(await canLeave([current, ...trail]))) return;
      overlay.style.display = 'none';
      showHome(); // start fresh next time, so data is reloaded
    };
    btn.onclick = open;
    q('tx-close').onclick = close;
    overlay.addEventListener('mousedown', (e) => { if (e.target === overlay && !dialogs.length) close(); });
    document.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape' || overlay.style.display !== 'flex') return;
      if (dialogs.length) dialogs[dialogs.length - 1].cancel(); else close();
    });
  }

  // Only inside the 3CX V20 admin console (#/office/...), not on the login page or other sites
  const tick = () => { if (location.hash.startsWith('#/office')) buildUI(); };
  window.addEventListener('hashchange', tick);
  tick();
})();