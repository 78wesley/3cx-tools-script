const VERSION = '4.10.0';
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
