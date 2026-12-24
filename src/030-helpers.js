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
