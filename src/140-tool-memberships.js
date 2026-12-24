// =====================================================================
// Tool: User memberships (which queues / ring groups is a user in) + queue login/logout
// =====================================================================
let queueFeed = null; // the connection of the open tool (see openQueueFeed); Undo uses it too

// Log a user in to or out of one queue, and wait until the live status shows it
async function switchQueue(queueId, userId, on) {
  if (!queueFeed || queueFeed.closed) throw new Error('no live connection to the queue: click Reload first');
  const done = () => queueFeed?.state.get(queueId)?.get(userId) === on;
  await queueFeed.send(pbRequest(132, [8, ...pbVarint(queueId), 16, ...pbVarint(userId), 24, on ? 1 : 0]));
  if (!(await queueFeed.waitFor(done, 5000))) throw new Error('3CX did not confirm the change');
}
const queueStatusOf = (id) => entityFields(`/Users(${id})`, id, '?$select=Id,QueueStatus');

function mountMemberships(root, ctx) {
  const kit = toolKit(root, ctx, {
    ticks: true, filters: ['search', 'dept', 'group', 'qs', 'filter'],
    top: `${SEARCH_FILTER('number, name, group')}${DEPT_FILTER}
      <label>Member of<select data-r="group" style="max-width:260px"><option value="">Anything</option></select></label>
      <label>Queue status<select data-r="qs"><option value="">Any</option><option value="LoggedIn">Logged in</option><option value="LoggedOut">Logged out</option></select></label>
      ${SHOW_FILTER()}`,
    tools: `<button data-r="login">Log in to all queues</button><button data-r="logout">Log out of all queues</button>
      <span class="tx-sep"></span><button data-r="qin">Log in to queue</button><button data-r="qout">Log out of queue</button>`,
    render: () => render(), load, buttons: () => buttons(),
  });
  const { $, status } = kit;
  let users = [], queueList = [], hasStatus = false;
  const selected = new Set();
  // Login status per queue, from the web client connection
  let connecting = null, feedError = '', renderTimer = null;
  const live = () => (queueFeed && !queueFeed.closed ? queueFeed : null);

  // One connection at a time; kept open while the tool is open, so the status stays live
  function connectFeed() {
    if (live()) return Promise.resolve();
    connecting ||= openQueueFeed({
      onChange: () => { if (!renderTimer) renderTimer = setTimeout(() => { renderTimer = null; render(); }, 150); },
      onClose: () => { feedError = 'The live status per queue stopped. Click Reload to reconnect.'; render(); if (!kit.busy) status(feedError); },
    }).then((f) => {
      if (kit.closed) return f.close();
      queueFeed = f;
      feedError = '';
    }, (e) => { queueFeed = null; feedError = 'Status per queue not available: ' + e.message; })
      .finally(() => { connecting = null; });
    return connecting;
  }

  // true = logged in to this queue, false = logged out, null = unknown. A user who is logged out of all queues
  // (QueueStatus) takes no calls from any queue, whatever the queue itself says.
  function inQueue(u, id) {
    const on = queueFeed?.state.get(id)?.get(u.id);
    return on === undefined ? null : on && u.queueStatus !== 'LoggedOut';
  }

  function feedSummary() {
    if (!queueFeed) return feedError || 'Loading the status per queue...';
    const known = queueList.filter((g) => queueFeed.state.has(g.Id)).length;
    return `Status per queue (live) for ${known} of ${plural(queueList.length, 'queue')}` +
      (known < queueList.length ? '. You only see the status of queues you are an agent or manager of.' : '.');
  }

  // A queue with a live status can be clicked: it logs the user in to or out of that queue only
  const queueTag = (u, g) => {
    const on = inQueue(u, g.id), name = `${esc(g.num)} ${esc(g.name)}`;
    if (on === null) return `<span class="tx-tag" title="No live status: you are not an agent or manager of this queue">${name}</span>`;
    const set = queueFeed.state.get(g.id).get(u.id); // the queue's own setting, without the overall status
    const why = on ? 'Logged in to this queue' : !set ? 'Logged out of this queue' : 'Logged out of all queues (this queue itself is on)';
    const click = !live() || kit.busy ? '' : set ? ' Click to log out of this queue.' : ' Click to log in to this queue.';
    return `<span class="tx-tag" ${click ? `data-q="${esc(g.id)}"` : ''} title="${why}.${click}"><span class="tx-dot ${on ? 'on' : ''}"></span>${name}</span>`;
  };
  const names = (list) => list.map((g) => `${g.num} ${g.name}`).join(', ');
  const none = '<span class="tx-faint">–</span>';
  const L = kit.list({
    selected: () => selected, key: (u) => u.Number, empty: 'No users match the filters.',
    cols: [
      { id: 'Number', label: 'Number', w: '80px', val: (u) => u.Number, html: (u) => `<b>${esc(u.Number)}</b>` },
      { id: 'Name', label: 'Name', w: 'minmax(140px,1fr)', val: (u) => u.name },
      { id: 'Dept', label: 'Department', w: 'minmax(110px,.8fr)', val: deptNames },
      { id: 'Queues', label: 'Queues', w: 'minmax(200px,1.8fr)', wrap: true, val: (u) => names(u.queues), title: () => '', html: (u) => u.queues.map((g) => queueTag(u, g)).join('') || none },
      { id: 'Rings', label: 'Ring groups', w: 'minmax(180px,1.4fr)', wrap: true, val: (u) => names(u.rings), html: (u) => u.rings.map((g) => `<span class="tx-tag">${esc(g.num)} ${esc(g.name)}</span>`).join('') || none },
      { id: 'Status', label: 'Queue status', w: '115px', val: (u) => ({ LoggedIn: 'logged in', LoggedOut: 'logged out' }[u.queueStatus] || ''),
        html: (u) => ({ LoggedIn: '<span class="tx-badge new">logged in</span>', LoggedOut: '<span class="tx-badge off">logged out</span>' }[u.queueStatus] || '') },
    ],
    onClick: (e, u) => {
      const tag = e.target.closest('[data-q]'), g = tag && queueList.find((x) => String(x.Id) === tag.dataset.q);
      if (g) setQueueLogin(g, [u], !queueFeed?.state.get(g.Id)?.get(u.id));
      return !!g;
    },
  });

  async function load() {
    status('Loading users, queues and ring groups...');
    const feedReady = connectFeed(); // never rejects; the list does not wait for it
    try {
      const [list, queues, rings] = await Promise.all([
        loadUserList(USERS_MEMBERSHIPS),
        firstWorking(groupQueries('Queues', 'Agents', 'Number')),
        firstWorking(groupQueries('RingGroups', 'Members', 'Number')),
      ]);
      if (kit.closed) return '';
      const index = (groups, field) => {
        const m = new Map();
        groups.forEach((g) => (g[field] || []).forEach((x) => {
          const n = String(x.Number);
          if (!m.has(n)) m.set(n, []);
          m.get(n).push({ id: g.Id, num: String(g.Number), name: g.Name });
        }));
        return m;
      };
      const q = index(queues, 'Agents'), r = index(rings, 'Members');
      queueList = queues;
      users = list.users.map((u) => ({ ...u, queues: q.get(u.Number) || [], rings: r.get(u.Number) || [] }));
      hasStatus = users.some((u) => u.queueStatus);
      const opts = (gs) => options(gs.map((g) => [g.Number, `${g.Number} ${g.Name}`]));
      kit.fill('dept', options(list.depts.map((d) => [d.id, d.name]), 'All departments'));
      kit.fill('group', `<option value="">Anything</option><option value="none">No queue or ring group</option>
        <optgroup label="Queues">${opts(queues)}</optgroup><optgroup label="Ring groups">${opts(rings)}</optgroup>`);
      for (const n of selected) if (!users.some((u) => u.Number === n)) selected.delete(n);
      const summary = () => `${plural(users.length, 'user')}, ${plural(queues.length, 'queue')}, ${plural(rings.length, 'ring group')}.` +
        (hasStatus ? '' : ' This 3CX version does not return a queue status, so login and logout are off.') + '\n' + feedSummary();
      const first = summary();
      render();
      status(first);
      feedReady.then(() => {
        if (kit.closed) return;
        render();
        if ($('status').textContent === first) status(summary());
      });
      return '';
    } catch (e) {
      status('Error: ' + errorText(e));
      return errorText(e);
    }
  }

  function render() {
    if (kit.closed) return;
    const match = kit.matcher($('search').value), dept = $('dept').value, group = $('group').value, qs = $('qs').value, f = $('filter').value;
    kit.able('qs', hasStatus || !!queueFeed);
    // With a queue picked under "Member of", the queue status filter looks at that queue only
    const q = queueFeed && queueList.find((g) => String(g.Number) === group), byQueue = q && queueFeed.state.has(q.Id) ? q.Id : null;
    L.draw(users.filter((u) => {
      const all = [...u.queues, ...u.rings];
      if (!match(u.Number, () => `${u.Number} ${u.name} ${names(all)}`)) return false;
      if (dept && !u.depts.some((d) => d.id === dept)) return false;
      if (group === 'none' ? all.length : group && !all.some((g) => g.num === group)) return false;
      if (f === 'sel' && !selected.has(u.Number)) return false;
      if (!qs) return true;
      return byQueue === null ? u.queueStatus === qs : inQueue(u, byQueue) === (qs === 'LoggedIn');
    }), users.length);
  }

  const pickedQueue = () => queueList.find((g) => String(g.Number) === $('group').value);
  function buttons() {
    for (const r of ['login', 'logout']) $(r).disabled = !selected.size || !hasStatus;
    // Log in to / out of one queue: the queue picked under "Member of", only with its live status
    const g = pickedQueue(), name = g ? `${g.Number} ${g.Name || ''}`.trim() : '';
    const why = !g ? 'Pick a queue under Member of first, or click a queue in the list.'
      : !live() ? feedError || 'Waiting for the live status per queue...'
      : !queueFeed.state.has(g.Id) ? `There is no live status for queue ${g.Number}: you are not an agent or manager of it.` : '';
    for (const [r, word] of [['qin', 'in to'], ['qout', 'out of']]) {
      $(r).textContent = g ? `Log ${word} ${g.Number}` : `Log ${word} queue`;
      $(r).title = why || `Log the selected users ${word} queue ${name}; their other queues stay as they are`;
      $(r).disabled = !!why || !selected.size;
    }
  }

  const person = (u) => `${u.Number} ${u.name}`.trim();
  // Log users in to or out of one queue, over the web client connection. picked: the users to change (the selection,
  // or the user whose queue was clicked).
  async function setQueueLogin(g, picked, on) {
    if (!g || !live() || !queueFeed.state.has(g.Id) || kit.busy) return;
    const word = on ? 'in to' : 'out of', name = `${g.Number} ${g.Name || ''}`.trim();
    const members = picked.filter((u) => u.queues.some((x) => x.id === g.Id));
    const todo = members.filter((u) => queueFeed.state.get(g.Id).get(u.id) !== on), skipped = picked.length - members.length;
    if (!todo.length) return tell('Nothing to do', `The selected users are already logged ${word} queue ${name}${skipped ? ' or are not in it.' : '.'}`);
    const stay = 'Their other queues stay as they are.';
    if (picked.length === 1) { if (!(await ask(`Log ${word} queue ${name}`, `Log ${person(todo[0])} ${word} queue ${name}? ${stay}`, `Log ${on ? 'in' : 'out'}`))) return; }
    else if (!(await preview({
      title: `Log ${plural(todo.length, 'user')} ${word} queue ${name}`, note: stay, warn: [skipped && `${plural(skipped, 'selected user')} not in this queue will be skipped.`],
      head: ['Number', 'Name', 'Now', 'New'], rows: todo.map((u) => [u.Number, u.name, `logged ${on ? 'out' : 'in'}`, `logged ${on ? 'in' : 'out'}`]), action: `Log ${on ? 'in' : 'out'}`, file: 'queue-login',
    }))) return;
    await kit.batch({
      title: `Log ${word} queue ${name}`, items: todo, noun: 'user', verb: `Logging ${word} ${g.Number}`, done: `now logged ${word} queue ${name}`, label: person, key: (u) => u.Number,
      fn: async (u, undo) => {
        await switchQueue(g.Id, u.id, on);
        undo.add({ key: u.Number, label: person(u), rows: [[`Queue ${name}`, `logged ${on ? 'in' : 'out'}`, `logged ${on ? 'out' : 'in'}`]], fn: async () => {
          if (queueFeed?.state.get(g.Id)?.get(u.id) === !on) throw new Error('changed after this run, so it is left as it is');
          await switchQueue(g.Id, u.id, !on);
        } });
        // The overall queue status can change with it
        return on && u.queueStatus === 'LoggedOut' && (await queueStatusOf(u.id).read()).QueueStatus === 'LoggedOut'
          ? { state: 'warn', text: 'logged in to this queue, but still logged out of all queues in the Queue status column, so without calls' } : {};
      },
    });
  }

  async function setStatus(value) {
    const word = value === 'LoggedIn' ? 'in' : 'out', other = value === 'LoggedIn' ? 'out' : 'in';
    const todo = users.filter((u) => selected.has(u.Number) && u.queues.length && u.queueStatus !== value);
    if (!todo.length) return tell('Nothing to do', `The selected users are already logged ${word} or are not in a queue.`);
    if (!(await preview({
      title: `Log ${word} ${plural(todo.length, 'user')}`, note: 'This applies to all queues of each user.',
      head: ['Number', 'Name', 'Queues', 'Now', 'New'], rows: todo.map((u) => [u.Number, u.name, names(u.queues), `logged ${other}`, `logged ${word}`]), action: `Log ${word}`, file: 'queue-login',
    }))) return;
    await kit.batch({
      title: `Log ${word}, all queues`, items: todo, noun: 'user', verb: `Logging ${word}`, done: `now logged ${word}`, label: person, key: (u) => u.Number,
      fn: (u, undo) => writeFields({
        undo, key: u.Number, label: person(u), rows: [['All queues', `logged ${word}`, `logged ${other}`]],
        target: queueStatusOf(u.id), sent: { QueueStatus: value }, name: () => 'the queue status',
      }),
    });
  }

  $('login').onclick = () => setStatus('LoggedIn');
  $('logout').onclick = () => setStatus('LoggedOut');
  const selectedUsers = () => users.filter((u) => selected.has(u.Number));
  $('qin').onclick = () => setQueueLogin(pickedQueue(), selectedUsers(), true);
  $('qout').onclick = () => setQueueLogin(pickedQueue(), selectedUsers(), false);
  load();
  return kit.handle({ destroy: () => { clearTimeout(renderTimer); queueFeed?.close(); queueFeed = null; } });
}
