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
