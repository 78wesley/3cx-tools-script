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
