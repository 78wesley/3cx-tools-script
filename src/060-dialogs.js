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
