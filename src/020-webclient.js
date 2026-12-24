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
