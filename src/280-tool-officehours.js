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
