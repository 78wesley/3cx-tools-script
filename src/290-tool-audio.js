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
