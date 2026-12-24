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
