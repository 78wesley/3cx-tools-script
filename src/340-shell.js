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
