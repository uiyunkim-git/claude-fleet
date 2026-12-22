import { h, mount, icon, api, rpc, toast, busy, modal, confirmDialog, popupMenu, copyText, bytes, ago, duration, pct, clock, datetime, meter, stateBadge, stateDot } from './lib.js';
import { store } from './store.js';
import { TerminalView, keybar } from './terminal.js';
import { resourcesPanel, resourcesCompact } from './resources.js';
import { agentCard, agentChip, agentStatus, controlPlaneCard, updatesBanner, nodesBehind, loadUpdates, claudeUpdateButton } from './updates.js';

const page = (...c) => h('div.page', ...c);
const pageHead = (title, sub, ...actions) => h('div.page-head', h('div.grow', h('h1', title), sub && h('p', sub)), actions.length > 0 && h('div.btn-row', actions));
const sessionHref = (n, s) => `#/s/${n.id}/${encodeURIComponent(s.name)}`;
const empty = (ico, title, text, action) => h('div.empty', h('div.ico', icon(ico, 20)), h('h2', title), h('p', text), action);
const loading = () => h('div.card-body', h('div.skeleton', { style: { width: '60%' } }), h('div.skeleton', { style: { width: '40%', marginTop: '10px' } }));

// ---------- shared pieces ----------

function nodeMeters(n) {
  const m = n.metrics;
  if (!n.online) return h('div.faint.small', `Offline · last seen ${ago(n.lastSeen)}`);
  if (!m) return h('div.faint.small', 'Waiting for metrics…');
  return h('div',
    meter('CPU', m.cpu ?? 0, 100, `${(m.cpu ?? 0).toFixed(0)}% · ${n.info?.cpus ?? '?'} cores`),
    meter('Memory', m.mem.used, m.mem.total, `${bytes(m.mem.used, 0)} / ${bytes(m.mem.total, 0)}`),
    m.disk && meter('Disk', m.disk.used, m.disk.total, `${pct(m.disk.used, m.disk.total)}% of ${bytes(m.disk.total, 0)}`),
    (m.gpus || []).map((g) => [
      meter(`GPU ${g.index}`, g.util ?? 0, 100, `${g.util ?? 0}% · ${g.temp ?? '–'}°C`),
      meter('VRAM', g.memUsed, g.memTotal, `${bytes(g.memUsed, 1)} / ${bytes(g.memTotal, 0)}`),
    ]));
}

function claudeBadge(n) {
  const c = n.info?.claude;
  if (!c) return null;
  return c.loggedIn
    ? h('span.badge.ok', { title: c.email || '' }, 'Claude signed in')
    : h('span.badge.warn', 'Claude not signed in');
}

async function sessionAction(n, s, action) {
  if (action === 'remove') {
    const del = h('input', { type: 'checkbox' });
    const ok = await new Promise((resolve) => modal({
      title: `Remove session ${s.name}?`,
      text: `The session is stopped and removed from the fleet. Unless you tick the box, the folder and its Claude conversation history stay on ${n.name}, so a new session there continues where this one left off.`,
      body: h('label.check', del, h('span', 'Also delete the folder ', h('code', `/workspace/${s.folder}`), ' and its conversation history. This cannot be undone.')),
      actions: [{ label: 'Cancel', value: false }, { label: 'Remove session', kind: 'danger', value: true }],
      onClose: (v) => resolve(!!v),
    }));
    if (!ok) return;
    if (del.checked && !s.folder.includes('/')) {
      try {
        await rpc(n.id, 'workspace.delete', { folder: s.folder, history: true });
        toast(`Session removed and /workspace/${s.folder} deleted`);
        if (location.hash.startsWith(`#/s/${n.id}/`)) location.hash = `#/n/${n.id}`;
      } catch (e) { toast(e.message, 'err', 8000); }
      return;
    }
  }
  if (action === 'stop') {
    const ok = await confirmDialog({ title: `Stop ${s.name}?`, text: 'Claude is stopped mid-turn if it is working. The conversation is saved and resumes on the next start.', confirm: 'Stop', danger: true });
    if (!ok) return;
  }
  try {
    await rpc(n.id, `session.${action}`, { name: s.name });
    toast({ start: 'Session started', stop: 'Session stopped', restart: 'Session restarted', remove: 'Session removed' }[action]);
    if (action === 'remove' && location.hash.startsWith(`#/s/${n.id}/`)) location.hash = `#/n/${n.id}`;
  } catch (e) { toast(e.message, 'err', 6000); }
}

function sessionMenu(btn, n, s) {
  popupMenu(btn, [
    { label: 'Open terminal', icon: 'terminal', run: () => { location.hash = sessionHref(n, s); } },
    s.remoteUrl && { label: 'Open in claude.ai', icon: 'external', run: () => window.open(s.remoteUrl, '_blank', 'noopener') },
    '-',
    s.running ? { label: 'Restart', icon: 'restart', run: () => sessionAction(n, s, 'restart') } : { label: 'Start', icon: 'play', run: () => sessionAction(n, s, 'start') },
    s.running && { label: 'Stop', icon: 'stop', run: () => sessionAction(n, s, 'stop') },
    { label: 'Change model…', icon: 'edit', run: () => modelDialog(n, s) },
    '-',
    { label: 'Remove session', icon: 'trash', danger: true, run: () => sessionAction(n, s, 'remove') },
  ].filter(Boolean));
}

function sessionRow(n, s, { showNode = true, compact = false } = {}) {
  const more = h('button.btn.ghost.sm.icon', { title: 'More', onclick: (e) => { e.preventDefault(); sessionMenu(more, n, s); } }, icon('more'));
  return h('div.list-item',
    stateDot(s),
    h('div.main-col',
      h('div.title', h('a.ellipsis', { href: sessionHref(n, s) }, s.name), showNode && !compact && h('span.faint.small.nowrap', `on ${n.name}`)),
      h('div.sub.ellipsis', compact ? `${n.name} · ${s.state}` : `/workspace/${s.folder}`, !compact && s.model ? ` · ${s.model}` : '', s.lastActivity ? ` · active ${ago(s.lastActivity)}` : '')),
    !compact && h('div.hide-sm', stateBadge(s)),
    h('div.actions',
      s.github && h('a.btn.ghost.sm.icon', { href: `https://github.com/${s.github}`, target: '_blank', rel: 'noopener', title: `github.com/${s.github}` }, icon('git')),
      s.remoteUrl && h('a.btn.ghost.sm.icon', { href: s.remoteUrl, target: '_blank', rel: 'noopener', title: 'Open in claude.ai (Remote Control)' }, icon('external')),
      h('a.btn.sm', { href: sessionHref(n, s), title: 'Open terminal' }, icon('terminal'), !compact && h('span.hide-sm', 'Open')),
      more));
}

export function newSessionDialog(preNode, preFolder) {
  const online = store.nodes.filter((n) => n.online);
  if (!online.length) { toast('No online nodes. Add a worker first.', 'err'); return; }
  const MODES = [['github', 'New GitHub repo'], ['clone', 'Clone from GitHub'], ['existing', 'Existing folder'], ['local', 'Local only']];
  let mode = preFolder ? 'existing' : (localStorage.getItem('fleet.newMode') || 'github');
  let visibility = localStorage.getItem('fleet.visibility') || 'private';
  let gh = null; // { login, orgs } once loaded

  const nodeSel = h('select.input', online.map((n) => h('option', { value: n.id, selected: n.id === preNode }, n.name)));
  const name = h('input.input', { placeholder: 'my-project', value: preFolder || '', autocomplete: 'off', spellcheck: false, autocapitalize: 'off' });
  const model = h('select.input', ['', 'opus', 'sonnet', 'fable', 'haiku'].map((m) => h('option', { value: m }, m || 'Default model')));
  const seg = h('div.seg', { style: { flexWrap: 'wrap' } });

  // new GitHub repo
  const ownerSel = h('select.input', h('option', 'Loading…'));
  const visSeg = h('div.seg');
  const repoPreview = h('div.hint');
  const ghNote = h('div');
  const ghField = h('div', ghNote,
    h('div.form-grid', h('div.field', h('label', 'Owner'), ownerSel), h('div.field', h('label', 'Visibility'), visSeg)),
    repoPreview);

  // clone
  const cloneIn = h('input.input.mono', { placeholder: 'owner/repo or https://…/repo.git', autocomplete: 'off', spellcheck: false, autocapitalize: 'off', list: 'fleet-repos' });
  const repoList = h('datalist', { id: 'fleet-repos' });
  const cloneField = h('div.field', h('label', 'Repository'), cloneIn, repoList, h('div.hint', 'Pick one of your GitHub repos or paste any git URL. The folder gets the repo\'s name.'));

  // existing folder
  const folderSel = h('select.input');
  const folderField = h('div.field', h('label', 'Folder'), folderSel, h('div.hint', 'Folders without a session in this node\'s workspace. Folders with history resume their last conversation.'));
  const localNote = h('div.hint', 'Creates an empty folder without git or GitHub. You can still run "git init" and "gh repo create" later.');

  const renderVis = () => mount(visSeg, ['private', 'public'].map((v) => h('button', { type: 'button', class: visibility === v ? 'on' : '', onclick: () => { visibility = v; localStorage.setItem('fleet.visibility', v); renderVis(); updatePreview(); } }, v === 'private' ? 'Private' : 'Public')));
  const updatePreview = () => { repoPreview.textContent = name.value.trim() ? `Creates github.com/${ownerSel.value || '…'}/${name.value.trim()} (${visibility}), pushes an initial commit, and clones it to /workspace/${name.value.trim()}.` : ''; };

  const loadGithub = async () => {
    if (gh) return;
    try {
      gh = await api('/github/info');
      mount(ownerSel, [gh.login, ...gh.orgs].map((o) => h('option', { value: o }, o)));
      ghNote.replaceChildren();
      updatePreview();
      api('/github/repos').then((repos) => mount(repoList, repos.map((r) => h('option', { value: r.full_name }, `${r.private ? 'private' : 'public'}${r.description ? ` · ${r.description}` : ''}`)))).catch(() => {});
    } catch (e) {
      mount(ownerSel, h('option', { value: '' }, '—'));
      mount(ghNote, h('p', { style: { color: 'var(--warn)', margin: '0 0 10px' } }, e.message, ' ', h('a', { href: '#/settings' }, 'Open Settings')));
    }
  };
  const loadFolders = async () => {
    mount(folderSel, h('option', 'Loading…'));
    try {
      const list = await rpc(nodeSel.value, 'workspace.list');
      const free = list.filter((f) => !f.session);
      mount(folderSel, free.length ? free.map((f) => h('option', { value: f.folder, selected: f.folder === preFolder }, `${f.folder}${f.remote ? `  (${f.remote})` : f.git ? `  (${f.git})` : ''}${f.hasHistory ? '  · has history' : ''}`)) : h('option', { value: '' }, 'No free folders'));
      if (mode === 'existing' && !name.dataset.touched) name.value = folderSel.value;
    } catch (e) { mount(folderSel, h('option', { value: '' }, e.message)); }
  };
  const render = () => {
    mount(seg, MODES.map(([m, label]) => h('button', { type: 'button', class: mode === m ? 'on' : '', onclick: () => { mode = m; localStorage.setItem('fleet.newMode', m === 'existing' ? 'github' : m); render(); } }, label)));
    ghField.style.display = mode === 'github' ? '' : 'none';
    cloneField.style.display = mode === 'clone' ? '' : 'none';
    folderField.style.display = mode === 'existing' ? '' : 'none';
    localNote.style.display = mode === 'local' ? '' : 'none';
    if (mode === 'github' || mode === 'clone') loadGithub();
    if (mode === 'existing') loadFolders();
  };
  folderSel.addEventListener('change', () => { name.value = folderSel.value; });
  nodeSel.addEventListener('change', () => mode === 'existing' && loadFolders());
  ownerSel.addEventListener('change', updatePreview);
  cloneIn.addEventListener('input', () => {
    const m = /([^/:]+?)(\.git)?\/?$/.exec(cloneIn.value.trim());
    if (m && !name.dataset.touched) name.value = m[1];
  });
  name.addEventListener('input', () => { name.dataset.touched = '1'; updatePreview(); });
  renderVis();
  render();

  modal({
    title: 'New session',
    text: 'Starts Claude Code in a project folder with permissions bypassed and Remote Control on. It keeps running in the background and resumes its conversation after restarts.',
    body: h('div',
      h('div.field', h('label', 'Node'), nodeSel),
      h('div.field', h('label', 'Start from'), seg),
      h('div', { style: { marginTop: '14px' } }, ghField, cloneField, folderField, localNote),
      h('div.form-grid', { style: { marginTop: '14px' } },
        h('div.field', h('label', 'Session name'), name, h('div.hint', 'Also the folder (and new repo) name.')),
        h('div.field', h('label', 'Model'), model))),
    actions: [
      { label: 'Cancel' },
      {
        label: 'Create session', kind: 'primary',
        run: async () => {
          const params = { name: name.value.trim(), model: model.value || undefined };
          if (!params.name) throw new Error('Give the session a name');
          if (mode === 'github') {
            if (!ownerSel.value) throw new Error('GitHub is not set up; add a token in Settings');
            params.github = { mode: 'new', visibility, owner: ownerSel.value };
          } else if (mode === 'clone') {
            if (!cloneIn.value.trim()) throw new Error('Pick or paste a repository');
            params.git = cloneIn.value.trim();
          } else if (mode === 'existing') {
            if (!folderSel.value) throw new Error('Pick a folder');
            params.folder = folderSel.value;
          }
          await rpc(nodeSel.value, 'session.create', params);
          toast(mode === 'github' ? `Created github.com/${params.github.owner}/${params.name} and started the session` : `Session ${params.name} started`);
          location.hash = `#/s/${nodeSel.value}/${encodeURIComponent(params.name)}`;
        },
      },
    ],
  });
}

function modelDialog(n, s) {
  const model = h('select.input', ['', 'opus', 'sonnet', 'fable', 'haiku'].map((m) => h('option', { value: m, selected: (s.model || '') === m }, m || 'Default model')));
  modal({
    title: `Model for ${s.name}`,
    text: 'Applied the next time the session starts. You can also switch inside Claude with /model.',
    body: h('div.field', h('label', 'Model'), model),
    actions: [
      { label: 'Cancel' },
      { label: 'Save', run: async () => { await rpc(n.id, 'session.update', { name: s.name, model: model.value }); toast('Saved'); } },
      s.running && { label: 'Save & restart', kind: 'primary', run: async () => { await rpc(n.id, 'session.update', { name: s.name, model: model.value }); await rpc(n.id, 'session.restart', { name: s.name }); toast('Restarted with new model'); } },
    ].filter(Boolean),
  });
}

// ---------- overview ----------

export function overview() {
  const kpis = h('div.grid.kpis');
  const bannerSlot = h('div');
  loadUpdates().catch(() => {});
  const nodesEl = h('div.grid.nodes');
  const sessionsEl = h('div.list');
  const feed = h('div.feed');
  const el = page(
    pageHead('Overview', 'Every node and Claude session in the fleet.',
      h('button.btn.primary', { onclick: () => newSessionDialog() }, icon('plus'), 'New session')),
    bannerSlot,
    kpis,
    h('div.grid.two',
      h('div.stack', h('div.row', h('h3', 'Nodes'), h('span.spacer'), h('a.small', { href: '#/add' }, '+ Add worker')), nodesEl),
      h('div.stack',
        h('div.row', h('h3', 'Sessions'), h('span.spacer'), h('a.small', { href: '#/sessions' }, 'All sessions →')),
        h('div.card', sessionsEl),
        h('h3', { style: { marginTop: '8px' } }, 'Activity'),
        h('div.card', feed))));

  const loadFeed = async () => {
    try {
      const ev = await api('/events?limit=40');
      const name = (id) => store.node(id)?.name;
      mount(feed, ev.length ? ev.map((e) => h('div.ev', { class: e.level }, h('time', { title: datetime(e.ts) }, clock(e.ts)), h('span', e.node_id && name(e.node_id) && !e.text.includes(name(e.node_id)) ? `${name(e.node_id)}: ${e.text}` : e.text))) : h('div.empty.small', 'No activity yet'));
    } catch {}
  };
  loadFeed();
  const t = setInterval(loadFeed, 15_000);

  const update = (kind) => {
    if (kind === 'event') return loadFeed();
    if (kind !== 'state' && kind !== 'conn' && kind !== 'updates') return;
    mount(bannerSlot, updatesBanner());
    const nodes = store.nodes;
    const all = store.sessions();
    const gpus = nodes.filter((n) => n.online).flatMap((n) => n.metrics?.gpus || []);
    const gpuBusy = gpus.filter((g) => (g.util ?? 0) > 10).length;
    mount(kpis,
      h('div.card.kpi', h('div.label', 'Nodes online'), h('div.value', nodes.filter((n) => n.online).length, h('small', ` / ${nodes.length}`))),
      h('div.card.kpi', h('div.label', 'Sessions running'), h('div.value', all.filter((s) => s.running).length, h('small', ` / ${all.length}`))),
      h('div.card.kpi', h('div.label', 'Working right now'), h('div.value', all.filter((s) => s.state === 'working').length)),
      h('div.card.kpi', h('div.label', 'GPUs busy'), h('div.value', gpuBusy, h('small', ` / ${gpus.length}`))));
    if (!store.loaded) { mount(nodesEl, h('div.card', loading())); return; }
    mount(nodesEl, nodes.length ? nodes.map(nodeCard) : h('div.card', empty('server', 'No workers yet', 'Install the agent on a machine with one command and it shows up here.', h('a.btn.primary', { href: '#/add' }, icon('plus'), 'Add a worker'))));
    const sorted = [...all].sort((a, b) => (b.running - a.running) || (b.lastActivity || 0) - (a.lastActivity || 0)).slice(0, 12);
    mount(sessionsEl, sorted.length ? sorted.map((s) => sessionRow(s.node, s, { compact: true })) : empty('terminal', 'No sessions', 'Create a session to start Claude Code in a project folder.', h('button.btn.primary', { onclick: () => newSessionDialog() }, icon('plus'), 'New session')));
  };
  return { el, update, dispose: () => clearInterval(t) };
}

function nodeCard(n) {
  const gpuNames = [...new Set((n.info?.gpus || []).map((g) => g.name.replace(/NVIDIA |GeForce /g, '')))];
  return h('div.card.node-card', { class: n.online ? '' : 'node-off', onclick: (e) => { if (!e.target.closest('a,button')) location.hash = `#/n/${n.id}`; } },
    h('div.card-head',
      h('span.dot', { class: n.online ? 'ok' : '' }),
      h('div.grow', { style: { minWidth: 0 } }, h('h2.ellipsis', n.name), h('div.faint.small.ellipsis', [n.info?.tailscaleIp, n.info?.os].filter(Boolean).join(' · ') || '—')),
      ['progress', 'failed', 'behind', 'unknown'].includes(agentStatus(n).kind) ? agentChip(n) : claudeBadge(n)),
    h('div.card-body',
      resourcesCompact(n),
      h('div.sessions-mini', n.sessions.length
        ? n.sessions.map((s) => h('a.chip', { href: sessionHref(n, s) }, stateDot(s), h('span.ellipsis', s.name)))
        : h('span.faint.small', 'No sessions'))));
}

// ---------- sessions list ----------

export function sessions() {
  let filter = localStorage.getItem('fleet.sessFilter') || 'all';
  let q = '';
  const listEl = h('div.list');
  const seg = h('div.seg');
  const search = h('input.input', { placeholder: 'Filter by name, folder or node…', style: { maxWidth: '320px' }, oninput: () => { q = search.value.toLowerCase(); update('state'); } });
  const el = page(
    pageHead('Sessions', 'One Claude Code session per project folder. Sessions keep running in tmux when nobody is watching.',
      h('button.btn.primary', { onclick: () => newSessionDialog() }, icon('plus'), 'New session')),
    h('div.row.wrap', { style: { marginBottom: '14px' } }, seg, h('span.spacer'), search),
    h('div.card', listEl));
  const update = (kind) => {
    if (kind !== 'state') return;
    mount(seg, [['all', 'All'], ['running', 'Running'], ['working', 'Working'], ['waiting', 'Needs input'], ['stopped', 'Stopped']].map(([k, label]) =>
      h('button', { class: filter === k ? 'on' : '', onclick: () => { filter = k; localStorage.setItem('fleet.sessFilter', k); update('state'); } }, label)));
    let all = store.sessions();
    if (filter === 'running') all = all.filter((s) => s.running);
    if (filter === 'working') all = all.filter((s) => s.state === 'working');
    if (filter === 'waiting') all = all.filter((s) => s.state === 'waiting');
    if (filter === 'stopped') all = all.filter((s) => !s.running);
    if (q) all = all.filter((s) => `${s.name} ${s.folder} ${s.node.name}`.toLowerCase().includes(q));
    all.sort((a, b) => a.node.name.localeCompare(b.node.name) || a.name.localeCompare(b.name));
    if (!store.loaded) return mount(listEl, loading());
    mount(listEl, all.length ? all.map((s) => sessionRow(s.node, s)) : empty('terminal', store.sessions().length ? 'Nothing matches' : 'No sessions yet', store.sessions().length ? 'Try another filter.' : 'Create one to start Claude Code in a project folder.', !store.sessions().length && h('button.btn.primary', { onclick: () => newSessionDialog() }, icon('plus'), 'New session')));
  };
  return { el, update };
}

// ---------- jobs ----------
// Workloads submitted from sessions (`fleet job submit`) and run on another node's GPUs.
const JOB_STATE = {
  queued: ['', 'Queued', ''], starting: ['info', 'Starting', 'warn'], running: ['accent', 'Running', 'working'],
  cancelling: ['warn', 'Cancelling', 'warn'], done: ['ok', 'Done', 'ok'], failed: ['err', 'Failed', 'err'], cancelled: ['', 'Cancelled', ''],
};
const JOB_PHASE = { transfer: 'Transferring', run: 'Training', collect: 'Collecting results', cleanup: 'Cleaning up' };
const jobActive = (j) => !['done', 'failed', 'cancelled'].includes(j.state);

function jobRow(j) {
  const [badge, label, dot] = JOB_STATE[j.state] || ['', j.state, ''];
  const where = j.node ? `${j.node.name} · GPU ${(j.gpus || []).join(', ') || 'none'}` : jobActive(j) ? `waiting for ${j.want?.gpus ?? '?'} GPU${j.want?.vram_gb ? ` × ${j.want.vram_gb} GB` : ''}${j.want?.node ? ` on ${j.want.node}` : ''}` : 'never placed';
  const when = j.ended ? `ended ${ago(j.ended)} · took ${duration(Math.round((j.ended - (j.started || j.submitted)) / 1000))}`
    : j.started ? `started ${ago(j.started)}` : `submitted ${ago(j.submitted)}`;
  const progress = [j.state === 'running' && j.phase ? JOB_PHASE[j.phase] || j.phase : '', j.step != null ? `step ${j.step}` : '', j.loss != null ? `loss ${Number(j.loss).toPrecision(4)}` : ''].filter(Boolean).join(' · ');
  const cancel = jobActive(j) && j.state !== 'cancelling' && h('button.btn.sm.ghost', { onclick: async (e) => {
    if (!await confirmDialog({ title: `Cancel ${j.name}?`, text: j.state === 'queued' ? 'It hasn\u2019t started; it is removed from the queue.' : 'The job is stopped. Its runner gets up to 2 minutes to remove what it put on the node.', confirm: 'Cancel job', danger: true })) return;
    await busy(e.target.closest('button'), () => api(`/jobs/${j.id}/cancel`, { method: 'POST' }), 'Cancelling').catch(() => {});
  } }, 'Cancel');
  return h('div.list-item', { style: { alignItems: 'flex-start' } },
    h('span.dot', { class: dot, style: { marginTop: '6px' } }),
    h('div.main-col',
      h('div.title', h('a.ellipsis', { href: `#/jobs/${j.id}` }, j.name), h('code.faint.small.nowrap', j.id)),
      h('div.sub', { style: { overflowWrap: 'anywhere' } }, where, ' · ', when),
      progress && h('div.sub', progress),
      j.verify && h('div.sub', { style: { overflowWrap: 'anywhere' } }, 'Cleanup check: ', j.verify),
      j.error && h('div.sub', { style: { color: 'var(--err)', overflowWrap: 'anywhere' } }, j.error.split('\n')[0]),
      h('div.faint.small', `by ${j.submittedBy || '?'}`)),
    h('div.actions', { style: { flexDirection: 'column', alignItems: 'flex-end', gap: '6px' } },
      h('span.badge', { class: badge }, label), cancel));
}

export function jobs() {
  let data = null, err = null;
  const freeEl = h('div');
  const listEl = h('div.list');
  const el = page(
    pageHead('Jobs', 'Runs on any node\u2019s GPUs, started from a session with fleet job submit. A run keeps nothing on the node it ran on; its metrics, logs, images and files come back here.'),
    h('div.card', { style: { marginBottom: '14px' } }, h('div.card-head', h('h2', 'Free GPUs')), h('div.card-body', freeEl)),
    h('div.card', listEl));
  const render = () => {
    if (err) return mount(listEl, h('div.card-body', h('p', err)));
    if (!data) return mount(listEl, loading());
    const gpuNodes = data.nodes.filter((n) => n.gpus.length);
    mount(freeEl, gpuNodes.length ? h('div.list', gpuNodes.map((n) => {
      const free = n.gpus.filter((g) => g.free).length;
      const held = n.gpus.filter((g) => g.job).length;
      const kinds = [...new Set(n.gpus.map((g) => `${g.name.replace(/^NVIDIA /, '')} ${Math.round(g.memTotal / 1e9)} GB`))].join(', ');
      return h('div.row', { style: { padding: '6px 0', borderBottom: '1px solid var(--border)', gap: '10px' } },
        h('span.dot', { class: n.online && free ? 'ok' : '' }),
        h('div.grow', { style: { minWidth: 0 } }, h('div', n.name), h('div.faint.small', { style: { overflowWrap: 'anywhere' } }, kinds)),
        h('span.small.nowrap', n.online ? `${free} of ${n.gpus.length} free${held ? ` · ${held} in jobs` : ''}` : 'offline'));
    })) : h('p.muted', 'No node reports a GPU.'));
    // Grouped by project, the project with the newest run first; active runs first inside it.
    const groups = new Map();
    for (const j of data.jobs) { const p = j.project || 'default'; if (!groups.has(p)) groups.set(p, []); groups.get(p).push(j); }
    mount(listEl, data.jobs.length ? [...groups].map(([p, js]) => h('div',
      h('div.row', { style: { padding: '10px 14px 6px', gap: '10px', borderBottom: '1px solid var(--border)' } },
        h('b.grow.ellipsis', p), h('span.faint.small.nowrap', `${js.length} run${js.length === 1 ? '' : 's'}`),
        h('a.btn.sm.ghost', { href: `#/jobs/p/${encodeURIComponent(p)}` }, icon('activity'), 'Compare')),
      [...js.filter(jobActive), ...js.filter((j) => !jobActive(j))].map(jobRow)))
      : empty('cpu', 'No jobs yet', 'A session packs an image with fleet job pack and starts runs with fleet job submit; they show up here.'));
  };
  let timer = null, pending = null;
  const load = () => api('/jobs').then((d) => { data = d; err = null; render(); }).catch((e) => { err = e.message; render(); });
  load();
  timer = setInterval(load, 10_000);
  const update = (kind, d) => { if ((kind === 'jobs' || (kind === 'run' && d?.what === 'metrics')) && !pending) pending = setTimeout(() => { pending = null; load(); }, 1000); };
  return { el, update, dispose: () => { clearInterval(timer); clearTimeout(pending); } };
}

// ---------- session terminal ----------

export function sessionView(nodeId, name) {
  const titleEl = h('div.title');
  const badgeEl = h('span');
  const actions = h('div.btn-row');
  const host = h('div.term-host');
  const wrap = h('div.term-wrap', host);
  const msgInput = h('textarea.input', { placeholder: 'Type a prompt and press Enter to send it to Claude (Shift+Enter for a new line)…', rows: 1 });
  const msgBar = h('div.msgbar', msgInput, h('button.btn.primary.icon', { title: 'Send', onclick: () => sendPrompt() }, icon('send')));
  msgBar.style.display = localStorage.getItem('fleet.msgbar') === '1' ? '' : 'none';
  const el = h('div.term-page', h('div.term-head',
    h('a.btn.ghost.sm.icon', { href: `#/n/${nodeId}`, title: 'Back to node' }, '←'),
    titleEl, badgeEl, h('span.spacer'), actions), wrap);
  let tv = null;
  const sendPrompt = () => {
    const v = msgInput.value;
    if (!v.trim() || !tv) return;
    tv.send(`\x1b[200~${v}\x1b[201~`);
    setTimeout(() => tv.send('\r'), 120);
    if (/^\/\S+$/.test(v.trim())) setTimeout(() => tv.send('\r'), 520); // accept autocomplete, then run
    msgInput.value = '';
    msgInput.style.height = '';
  };
  msgInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); sendPrompt(); }
  });
  msgInput.addEventListener('input', () => { msgInput.style.height = 'auto'; msgInput.style.height = `${Math.min(160, msgInput.scrollHeight)}px`; });

  let started = false;
  const openedAt = Date.now();
  let recheck = null;
  let waitEl = null;
  const showWaiting = ([title, text, final]) => {
    waitEl?.remove();
    waitEl = h('div.term-overlay', h('div.box',
      final ? null : h('span.spinner', { style: { width: '22px', height: '22px', marginBottom: '12px' } }),
      h('h2', title), h('p', text),
      final && h('a.btn', { href: '#/sessions' }, 'All sessions')));
    wrap.append(waitEl);
  };
  const hideWaiting = () => { waitEl?.remove(); waitEl = null; };
  const update = (kind) => {
    if (kind !== 'state') return;
    const n = store.node(nodeId);
    const s = n?.sessions.find((x) => x.name === name);
    if (!store.loaded) return;
    if (!n || !s) {
      // The node's session list may simply not have arrived yet (just opened,
      // node reconnecting). Show a waiting state, and only call it "not found"
      // once the node is online and has had time to report.
      if (!started) {
        const settled = n?.online && Date.now() - openedAt > 5000;
        showWaiting(settled
          ? ['Session not found', `${name} doesn't exist on ${n.name} anymore.`, true]
          : ['Connecting…', n && !n.online ? `${n.name} is offline. This opens automatically when it reconnects.` : 'Waiting for the node to report its sessions.', false]);
        if (!settled) { clearTimeout(recheck); recheck = setTimeout(() => update('state'), 5200); }
      }
      return;
    }
    hideWaiting();
    document.title = `${s.name} · ${n.name} — Claude Fleet`;
    mount(titleEl, h('b', s.name), h('span.mono', `${n.name}:/workspace/${s.folder}`));
    mount(badgeEl, n.online ? stateBadge(s) : h('span.badge.err', 'Node offline'));
    const more = h('button.btn.sm.icon', { title: 'More', onclick: () => sessionMenu(more, n, s) }, icon('more'));
    mount(actions,
      s.remoteUrl && h('a.btn.sm', { href: s.remoteUrl, target: '_blank', rel: 'noopener', title: 'Continue this session on claude.ai or the Claude app' }, icon('external'), h('span.hide-sm', 'claude.ai')),
      h('button.btn.sm', { title: 'Toggle prompt box (handy on phones and for IME input)', onclick: () => { const on = msgBar.style.display === 'none'; msgBar.style.display = on ? '' : 'none'; localStorage.setItem('fleet.msgbar', on ? '1' : '0'); tv?.scheduleFit(); if (on) msgInput.focus(); } }, icon('message'), h('span.hide-sm', 'Prompt box')),
      h('button.btn.sm.icon.hide-sm', { title: 'Smaller text', onclick: () => tv?.setFontSize(-1) }, 'A−'),
      h('button.btn.sm.icon.hide-sm', { title: 'Larger text', onclick: () => tv?.setFontSize(1) }, 'A+'),
      h('button.btn.sm', { onclick: (e) => busy(e.currentTarget, () => rpc(n.id, 'session.restart', { name: s.name }), 'Restarted') }, icon('restart'), h('span.hide-sm', 'Restart')),
      more);
    if (!started) {
      started = true;
      tv = new TerminalView(host, { node: n.id, target: { type: 'session', name: s.name } });
      el.append(msgBar, keybar(tv));
      setTimeout(() => tv.focus(), 50);
    }
  };
  return { el, update, dispose: () => { clearTimeout(recheck); tv?.dispose(); document.title = 'Claude Fleet'; } };
}

// Node shell or Claude login terminal.
export function auxTerminal(nodeId, kind) {
  const host = h('div.term-host');
  const n0 = store.node(nodeId);
  const titleEl = h('div.title');
  const el = h('div.term-page', h('div.term-head',
    h('a.btn.ghost.sm.icon', { href: `#/n/${nodeId}`, title: 'Back to node' }, '←'), titleEl, h('span.spacer'),
    kind === 'login' && h('button.btn.sm', { onclick: (e) => busy(e.currentTarget, async () => { const c = await rpc(nodeId, 'claude.status'); toast(c.loggedIn ? `Signed in as ${c.email}` : 'Not signed in yet', c.loggedIn ? 'ok' : 'err'); if (c.loggedIn) location.hash = `#/n/${nodeId}`; }) }, icon('refresh'), 'Check sign-in')),
  h('div.term-wrap', host));
  let tv = null;
  const update = () => {
    const n = store.node(nodeId);
    mount(titleEl, h('b', kind === 'login' ? 'Sign in to Claude' : 'Shell'), h('span', kind === 'login'
      ? `${n?.name || ''} · open the link, approve, then paste the code here`
      : `${n?.name || ''} · persistent tmux shell in /workspace`));
    if (!tv && n?.online) {
      tv = new TerminalView(host, { node: nodeId, target: { type: kind }, autoReconnect: kind === 'shell' });
      el.append(keybar(tv));
      setTimeout(() => tv.focus(), 50);
    }
  };
  if (!n0) setTimeout(update, 300);
  return { el, update: (k) => k === 'state' && update(), dispose: () => tv?.dispose() };
}

// ---------- nodes ----------

export function nodes() {
  const grid = h('div.grid.nodes');
  const updateAll = async (btn) => {
    const targets = nodesBehind();
    if (!targets.length) return toast('Every node is up to date');
    const running = targets.reduce((a, n) => a + n.sessions.filter((x) => x.running).length, 0);
    const working = targets.reduce((a, n) => a + n.sessions.filter((x) => x.state === 'working').length, 0);
    const ok = await confirmDialog({
      title: `Update ${targets.length} node${targets.length > 1 ? 's' : ''}?`,
      text: `${targets.map((n) => n.name).join(', ')} download the latest agent image and restart. ${running} running session${running === 1 ? '' : 's'} restart and resume their conversations.${working ? ` ${working} ${working > 1 ? 'are' : 'is'} working right now and will be interrupted.` : ''} Progress shows on each node.`,
      confirm: 'Update', danger: working > 0,
    });
    if (!ok) return;
    const res = await Promise.allSettled(targets.map((n) => api(`/nodes/${n.id}/update`, { method: 'POST' })));
    const failed = res.map((r, i) => r.status === 'rejected' ? `${targets[i].name}: ${r.reason.message}` : null).filter(Boolean);
    if (failed.length) toast(`Could not start the update on ${failed.join('; ')}`, 'err', 10000);
  };
  const updBtnSlot = h('span');
  const claudeSlot = h('span');
  const el = page(pageHead('Nodes', 'Machines running the claude-fleet agent, connected over Tailscale.',
    claudeSlot, updBtnSlot,
    h('a.btn.primary', { href: '#/add' }, icon('plus'), 'Add worker')), grid);
  loadUpdates().catch(() => {});
  return {
    el,
    update: (k) => {
      if (k !== 'state' && k !== 'updates') return;
      const behind = nodesBehind().length;
      const inProgress = store.nodes.filter((n) => agentStatus(n).kind === 'progress').length;
      mount(claudeSlot, claudeUpdateButton());
      mount(updBtnSlot, inProgress
        ? h('span.badge.info', h('span.spinner.xs'), `Updating ${inProgress} node${inProgress > 1 ? 's' : ''}`)
        : h('button.btn', { disabled: !behind, title: behind ? '' : 'Every node runs the latest build', onclick: (e) => updateAll(e.currentTarget) }, icon('download'), behind ? `Update ${behind} node${behind > 1 ? 's' : ''}` : 'All up to date'));
      if (!store.loaded) return mount(grid, h('div.card', loading()));
      mount(grid, store.nodes.length ? store.nodes.map(nodeCard) : h('div.card', empty('server', 'No workers yet', 'Install the agent on a machine with one command.', h('a.btn.primary', { href: '#/add' }, icon('plus'), 'Add a worker'))));
    },
  };
}

export function nodeView(nodeId) {
  const head = h('div');
  const infoEl = h('div.card-body');
  const metricsEl = h('div.card-body');
  const agentSlot = h('div');
  loadUpdates().catch(() => {});
  const claudeEl = h('div.card-body');
  const sessEl = h('div.list');
  const foldersEl = h('div.list');
  const el = page(head,
    h('div.grid.two',
      h('div.stack',
        h('div.card', h('div.card-head', h('h2.grow', 'Sessions'), h('button.btn.sm.primary', { onclick: () => newSessionDialog(nodeId) }, icon('plus'), 'New session')), sessEl),
        h('div.card', h('div.card-head', h('h2.grow', 'Workspace folders'), h('button.btn.sm.ghost.icon', { title: 'Refresh', onclick: () => loadFolders() }, icon('refresh'))), foldersEl)),
      h('div.stack',
        h('div.card', h('div.card-head', h('h2.grow', 'Claude account')), claudeEl),
        h('div.card', h('div.card-head', h('h2.grow', 'Resources'), h('span.faint.small', 'live · 10 min trend')), metricsEl),
        agentSlot,
        h('div.card', h('div.card-head', h('h2.grow', 'System')), infoEl))));

  const loadFolders = async () => {
    const n = store.node(nodeId);
    if (!n?.online) { mount(foldersEl, h('div.empty.small', 'Node is offline')); return; }
    mount(foldersEl, loading());
    try {
      const list = await rpc(nodeId, 'workspace.list');
      mount(foldersEl, list.length ? list.map((f) => h('div.list-item',
        icon(f.git ? 'git' : 'folder'),
        h('div.main-col', h('div.title', f.folder), h('div.sub', [f.remote && `github.com/${f.remote}`, f.git && `branch ${f.git}`, f.hasHistory && 'has Claude history', f.mtime && `modified ${ago(f.mtime)}`].filter(Boolean).join(' · '))),
        f.session
          ? h('a.btn.sm', { href: `#/s/${nodeId}/${encodeURIComponent(f.session)}` }, icon('terminal'), h('span.hide-sm', 'Open'))
          : h('button.btn.sm', { onclick: () => newSessionDialog(nodeId, f.folder) }, icon('play'), h('span.hide-sm', 'Start session')),
        (() => {
          const more = h('button.btn.ghost.sm.icon', { title: 'More', onclick: () => popupMenu(more, [
            { label: 'Delete folder…', icon: 'trash', danger: true, run: () => deleteFolderDialog(nodeId, f, loadFolders) },
          ]) }, icon('more'));
          return more;
        })())) : h('div.empty.small', 'The workspace is empty.'));
    } catch (e) { mount(foldersEl, h('div.empty.small', e.message)); }
  };

  let foldersLoaded = false;
  const update = (k) => {
    if (k !== 'state' && k !== 'conn' && k !== 'updates') return;
    const n = store.node(nodeId);
    if (!store.loaded) return;
    if (!n) { mount(el, empty('server', 'Node not found', 'It may have been removed.', h('a.btn', { href: '#/nodes' }, 'All nodes'))); return; }
    if (n.online && !foldersLoaded) { foldersLoaded = true; loadFolders(); }
    const more = h('button.btn.icon', { title: 'More', onclick: () => popupMenu(more, [
      { label: 'Rename node…', icon: 'edit', run: () => renameNode(n) },
      { label: 'Refresh info', icon: 'refresh', run: () => rpc(n.id, 'node.refresh').then(() => toast('Refreshed')).catch((e) => toast(e.message, 'err')) },
      '-',
      { label: 'Remove node', icon: 'trash', danger: true, run: () => removeNode(n) },
    ]) }, icon('more'));
    mount(head, h('div.page-head',
      h('div.grow', h('div.crumbs', h('a', { href: '#/nodes' }, 'Nodes'), ' / '),
        h('div.row.wrap', h('h1', n.name), n.online ? h('span.badge.ok', h('span.dot.ok'), 'Online') : h('span.badge', 'Offline'), claudeBadge(n), agentChip(n)),
        h('p', [n.info?.hostname, n.info?.tailscaleIp, n.online ? null : `last seen ${ago(n.lastSeen)}`].filter(Boolean).join(' · '))),
      h('div.btn-row',
        h('a.btn', { href: `#/n/${n.id}/shell`, class: n.online ? '' : 'disabled' }, icon('terminal'), 'Shell'),
        more)));
    mount(sessEl, n.sessions.length ? n.sessions.map((s) => sessionRow(n, s, { showNode: false })) : empty('terminal', 'No sessions on this node', 'Start one in a new or existing folder.', h('button.btn.primary', { onclick: () => newSessionDialog(n.id) }, icon('plus'), 'New session')));
    mount(metricsEl, resourcesPanel(n));
    mount(agentSlot, agentCard(n));
    const i = n.info || {};
    const kv = (k, v) => v ? h('div.row', { style: { padding: '5px 0', borderTop: '1px solid var(--border)' } }, h('span.faint', { style: { width: '120px', flex: 'none' } }, k), h('span.ellipsis', v)) : null;
    mount(infoEl,
      kv('Hostname', i.hostname), kv('OS', i.os), kv('Kernel', i.kernel), kv('CPU', i.cpuModel && `${i.cpuModel} (${i.cpus} threads)`),
      kv('Memory', i.memTotal && bytes(i.memTotal, 0)), kv('GPUs', (() => { const g = i.gpus || []; if (!g.length) return 'none'; const names = [...new Set(g.map((x) => x.name))]; return names.map((nm) => `${g.filter((x) => x.name === nm).length}× ${nm}`).join(', '); })()),
      kv('Workspace', i.workspace), kv('Tailscale IP', i.tailscaleIp), kv('Network', i.network), kv('Agent', i.agentVersion && `v${i.agentVersion}`), kv('Claude Code', i.claude?.version));
    const c = i.claude;
    mount(claudeEl, !c ? h('div.faint', 'Unknown') : c.loggedIn
      ? h('div.stack',
        h('div.row', h('span.dot.ok'), h('div', h('b', c.email || 'Signed in'), h('div.faint.small', [c.org, c.plan && `${c.plan} plan`, c.expires && `token renews by ${datetime(Date.parse(c.expires))}`].filter(Boolean).join(' · ')))),
        h('div.btn-row',
          h('button.btn.sm', { onclick: (e) => busy(e.currentTarget, () => rpc(n.id, 'claude.status'), 'Status refreshed') }, icon('refresh'), 'Refresh'),
          h('a.btn.sm', { href: `#/n/${n.id}/login` }, icon('user'), 'Switch account'),
          h('button.btn.sm.danger', { onclick: async (e) => { if (await confirmDialog({ title: 'Sign out of Claude on this node?', text: 'Every session on this node shares this login and will stop working until you sign in again.', confirm: 'Sign out', danger: true })) busy(e.target.closest('button'), () => rpc(n.id, 'claude.logout'), 'Signed out'); } }, 'Sign out')))
      : h('div.stack',
        h('p.muted', { style: { margin: 0 } }, 'Sessions on this node need a Claude subscription login. Sign in once; every session on the node shares it.'),
        h('div.btn-row', h('a.btn.primary', { href: `#/n/${n.id}/login`, class: n.online ? '' : 'disabled' }, icon('key'), 'Sign in to Claude'),
          h('button.btn.sm.ghost', { onclick: (e) => busy(e.currentTarget, () => rpc(n.id, 'claude.status')) }, icon('refresh'), 'Re-check'))));
  };
  return { el, update };
}

function renameNode(n) {
  const input = h('input.input', { value: n.name });
  modal({
    title: 'Rename node', text: 'Used in session addresses (node/session) and in Remote Control session names.',
    body: h('div.field', h('label', 'Name'), input),
    actions: [{ label: 'Cancel' }, { label: 'Rename', kind: 'primary', run: async () => { await api(`/nodes/${n.id}`, { method: 'PATCH', body: { name: input.value } }); toast('Renamed'); } }],
  });
}

async function removeNode(n) {
  const ok = await confirmDialog({
    title: `Remove ${n.name} from the fleet?`,
    text: 'The node\'s credentials are revoked and it disconnects. Its containers, workspace and sessions stay on the machine; run "fleet-worker uninstall" there to remove them, or reinstall with a new enrollment token to rejoin.',
    confirm: 'Remove node', danger: true,
  });
  if (!ok) return;
  try { await api(`/nodes/${n.id}`, { method: 'DELETE' }); toast('Node removed'); location.hash = '#/nodes'; } catch (e) { toast(e.message, 'err'); }
}

// ---------- add worker ----------

export function addWorker() {
  const tokSel = h('select.input');
  const nameIn = h('input.input', { placeholder: 'Defaults to the machine hostname' });
  const wsIn = h('input.input.mono', { placeholder: '/opt/claude-fleet/workspace (default)' });
  const gpuSel = h('select.input', h('option', { value: 'auto' }, 'Use all GPUs (auto-detect)'), h('option', { value: 'none' }, 'No GPU'));
  const cmdBox = h('div');
  const tsWarn = h('div');
  const el = h('div.page', h('div.page-narrow',
    pageHead('Add a worker', 'Run one command on any Linux machine with Docker. It joins your tailnet, pulls the agent image from GitHub, and connects to this control plane.'),
    h('div.steps',
      h('div.step', h('div', h('h2', 'Choose an enrollment token'), h('p.muted', 'Tokens let new machines register. Revoke one any time; already-enrolled nodes keep working.'),
        h('div.row', { style: { marginTop: '10px' } }, tokSel, h('button.btn', { onclick: () => newToken() }, icon('plus'), 'New token')))),
      h('div.step', h('div', h('h2', 'Options'), h('p.muted', 'Optional. Leave empty for sensible defaults.'),
        h('div.form-grid', { style: { marginTop: '10px' } },
          h('div.field', h('label', 'Node name'), nameIn),
          h('div.field', h('label', 'GPUs'), gpuSel)),
        h('div.field', { style: { marginTop: '14px' } }, h('label', 'Workspace folder on the host'), wsIn, h('div.hint', 'Mounted as /workspace in the container. Each project folder in it can run one Claude session.')))),
      h('div.step', h('div', h('h2', 'Run this on the machine'), tsWarn, cmdBox)),
      h('div.step', h('div', h('h2', 'Sign in to Claude'), h('p.muted', 'The node appears here within a minute. Open it and click "Sign in to Claude" to log in with your subscription; every session on the node shares that login.'))))));

  const loadTokens = async (select) => {
    const toks = await api('/enroll-tokens');
    mount(tokSel, toks.length ? toks.map((t) => h('option', { value: t.id, selected: t.id === select }, `${t.name} · ${t.uses} use${t.uses === 1 ? '' : 's'}${t.expires ? ` · expires ${datetime(t.expires)}` : ''}`)) : h('option', { value: '' }, 'No tokens yet'));
    if (!toks.length) { await createToken('default'); return; }
    renderCmd();
  };
  const createToken = async (name, days) => {
    const t = await api('/enroll-tokens', { method: 'POST', body: { name, expiresDays: days } });
    await loadTokens(t.id);
  };
  const newToken = () => {
    const name = h('input.input', { placeholder: 'e.g. lab-gpu-boxes' });
    const exp = h('select.input', [['0', 'Never expires'], ['1', '1 day'], ['7', '7 days'], ['30', '30 days']].map(([v, l]) => h('option', { value: v }, l)));
    modal({ title: 'New enrollment token', body: h('div', h('div.field', h('label', 'Label'), name), h('div.field', h('label', 'Expiry'), exp)),
      actions: [{ label: 'Cancel' }, { label: 'Create', kind: 'primary', run: () => createToken(name.value || 'token', Number(exp.value)) }] });
  };
  const renderCmd = async () => {
    if (!tokSel.value) return mount(cmdBox, h('p.faint', 'Create a token first.'));
    const qs = new URLSearchParams({ token: tokSel.value });
    if (nameIn.value.trim()) qs.set('name', nameIn.value.trim());
    if (wsIn.value.trim()) qs.set('workspace', wsIn.value.trim());
    if (gpuSel.value === 'none') qs.set('gpu', 'none');
    try {
      const r = await api(`/install-command?${qs}`);
      mount(tsWarn, r.tsKeySet ? null : h('p', { style: { color: 'var(--warn)' } }, 'No Tailscale auth key is set. Add one in Settings, or the machine must already be on your tailnet.'));
      const box = (cmd) => { const b = h('button.btn.sm.copy', { onclick: () => copyText(cmd, b) }, icon('copy'), 'Copy'); return h('div.codebox', cmd, b); };
      mount(cmdBox,
        h('p.muted', 'Needs root (sudo), curl and Docker. For GPUs, the NVIDIA driver and NVIDIA Container Toolkit (the installer offers to set up the toolkit).'),
        box(r.github),
        h('details', { style: { marginTop: '10px' } }, h('summary.faint.small', { style: { cursor: 'pointer' } }, 'Machine already on the tailnet but without GitHub access? Install from this server instead'),
          h('div', { style: { marginTop: '8px' } }, box(r.direct))),
        h('details', { style: { marginTop: '10px' } }, h('summary.faint.small', { style: { cursor: 'pointer' } }, 'No sudo, only Docker access (docker group)? Use this instead'),
          h('div', { style: { marginTop: '8px' } },
            h('p.faint.small', 'Installs into ~/claude-fleet. Docker, Docker Compose and, for GPUs, the NVIDIA Container Toolkit must already be set up, since installing them needs root.'),
            box(r.nosudo.github),
            h('p.faint.small', { style: { marginTop: '8px' } }, 'Without GitHub access:'),
            box(r.nosudo.direct))),
        h('p.faint.small', 'The command contains your enrollment token and Tailscale auth key. Treat it like a password.'));
    } catch (e) { mount(cmdBox, h('p', { style: { color: 'var(--err)' } }, e.message)); }
  };
  tokSel.addEventListener('change', renderCmd);
  for (const i of [nameIn, wsIn]) i.addEventListener('input', () => { clearTimeout(i._t); i._t = setTimeout(renderCmd, 250); });
  gpuSel.addEventListener('change', renderCmd);
  loadTokens().catch((e) => toast(e.message, 'err'));

  const knownIds = new Set(store.nodes.map((n) => n.id));
  return {
    el,
    update: (k) => {
      if (k !== 'state') return;
      for (const n of store.nodes) {
        if (!knownIds.has(n.id)) { knownIds.add(n.id); if (store.loaded) toast(`${n.name} joined the fleet`); }
      }
    },
  };
}

// ---------- settings ----------

export function settings() {
  const body = h('div', loading());
  const el = h('div.page', h('div.page-narrow', pageHead('Settings', 'Fleet-wide configuration. Changes are pushed to connected nodes immediately.'), body));
  const secretField = (label, key, s, hint) => {
    const input = h('input.input.mono', { type: 'password', placeholder: s[key].set ? `Saved (${s[key].preview}). Type to replace.` : 'Not set', autocomplete: 'off' });
    input.dataset.key = key;
    return h('div.field', h('label', label), h('div.row', input, s[key].set && h('button.btn.sm.ghost', { type: 'button', onclick: async (e) => { if (await confirmDialog({ title: `Clear ${label}?`, confirm: 'Clear', danger: true })) { await busy(e.target.closest('button'), () => api('/settings', { method: 'PUT', body: { [key]: '' } }), 'Cleared'); load(); } } }, 'Clear')), hint && h('div.hint', hint));
  };
  const textField = (label, key, s, hint, opts = {}) => {
    const input = h(opts.area ? 'textarea.input' : 'input.input', { value: s[key] || '', placeholder: opts.placeholder || '', class: opts.mono ? 'mono' : '' });
    input.dataset.key = key;
    return h('div.field', h('label', label), input, hint && h('div.hint', hint));
  };
  const section = (title, sub, ...fields) => {
    const form = h('form', ...fields, h('div.btn-row', { style: { marginTop: '16px' } }, h('button.btn.primary', { type: 'submit' }, 'Save')));
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const payload = {};
      for (const i of form.querySelectorAll('[data-key]')) {
        if (i.type === 'password') { if (i.value) payload[i.dataset.key] = i.value; } else payload[i.dataset.key] = i.value;
      }
      await busy(form.querySelector('button[type=submit]'), () => api('/settings', { method: 'PUT', body: payload }), 'Saved').catch(() => {});
      load();
    });
    return h('div.card', h('div.card-head', h('div', h('h2', title), sub && h('div.faint.small', sub))), h('div.card-body', form));
  };
  const load = async () => {
    const s = await api('/settings');
    const cur = h('input.input', { type: 'password', autocomplete: 'current-password' });
    const nxt = h('input.input', { type: 'password', autocomplete: 'new-password' });
    mount(body,
      section('Enrollment', 'Used to build the one-line worker install command.',
        textField('Web address', 'canonical_url', s, 'The only address browsers may use, e.g. https://agent.example.com behind your reverse proxy. Requests to any other address are redirected there. Workers are not affected.', { mono: true }),
        textField('Control plane URL', 'public_url', s, 'How new workers reach this server (used in install commands), e.g. https://agent.example.com or http://100.x.y.z:7800', { mono: true }),
        secretField('Tailscale auth key', 'ts_authkey', s, 'Workers without Tailscale join the tailnet with this key. Use a reusable key; tag it if you use ACLs.'),
        h('div.form-grid', { style: { marginTop: '14px' } },
          textField('GitHub repository', 'repo', s, 'Where install.sh and the agent image come from.', { mono: true }),
          textField('Branch', 'repo_branch', s, null, { mono: true }))),
      section('Sessions', 'Applies to every session on every node.',
        secretField('GitHub token for sessions', 'github_token_sessions', s, 'Exported as GH_TOKEN in every session so Claude can push and open PRs. Prefer a fine-grained token limited to the repos you need.'),
        h('div.form-grid', { style: { marginTop: '14px' } },
          textField('Git author name', 'git_name', s),
          textField('Git author email', 'git_email', s)),
        textField('Extra claude arguments', 'claude_extra_args', s, 'Appended to every launch, e.g. --effort high. Restart sessions to apply.', { mono: true }),
        textField('Fleet-wide instructions', 'fleet_claude_md', s, 'Added to the managed CLAUDE.md on every node.', { area: true })),
      driveCard(),
      cpSlot,
      androidCard(),
      h('div.card', h('div.card-head', h('h2', 'Admin password')), h('div.card-body',
        h('form', {
          onsubmit: async (e) => {
            e.preventDefault();
            await busy(e.target.querySelector('button'), () => api('/password', { method: 'POST', body: { current: cur.value, next: nxt.value } }), 'Password changed; other browsers were signed out').catch(() => {});
            cur.value = nxt.value = '';
          },
        },
        h('div.form-grid', h('div.field', h('label', 'Current password'), cur), h('div.field', h('label', 'New password'), nxt)),
        h('div.btn-row', { style: { marginTop: '16px' } }, h('button.btn', { type: 'submit' }, 'Change password'))))));
  };
  const cpSlot = h('div');
  const renderCp = () => mount(cpSlot, controlPlaneCard(renderCp));
  renderCp();
  loadUpdates().then(renderCp).catch(() => {});
  load().catch((e) => mount(body, h('p', e.message)));
  return { el, update: (k) => { if (k === 'conn' || k === 'updates' || k === 'event') renderCp(); } };
}

export function notFound() {
  return { el: page(empty('grid', 'Page not found', 'That address doesn\'t match anything here.', h('a.btn', { href: '#/' }, 'Go to overview'))) };
}

// ---------- Claude sign-in (no terminal needed; works on phones) ----------

export function loginView(nodeId) {
  const n0 = store.node(nodeId);
  const body = h('div.card-body');
  const el = h('div.page', h('div.page-narrow',
    h('div.page-head', h('div.grow',
      h('div.crumbs', h('a', { href: `#/n/${nodeId}` }, n0?.name || 'Node'), ' / '),
      h('h1', 'Sign in to Claude'),
      h('p', 'Sign in once with your Claude subscription; every session on this node shares the login.'))),
    h('div.card', body),
    h('p.faint.small', { style: { marginTop: '14px' } }, 'Prefer the raw CLI? ', h('a', { href: `#/n/${nodeId}/login-term` }, 'Use a terminal instead'), '.')));

  let url = null;
  let disposed = false;
  const codeIn = h('input.input.mono', {
    placeholder: 'Paste the code here', autocomplete: 'one-time-code', autocapitalize: 'off', autocorrect: 'off', spellcheck: false, inputmode: 'text',
  });
  const err = h('div.small', { style: { color: 'var(--err)', minHeight: '18px', marginTop: '8px' } });

  const start = async () => {
    url = null;
    err.textContent = '';
    codeIn.value = '';
    mount(body, h('div.row', h('span.spinner'), h('span.muted', 'Starting a new sign-in…')));
    try {
      url = (await rpc(nodeId, 'claude.login.start')).url;
      if (!disposed) render();
    } catch (e) {
      mount(body, h('div.stack', h('p', { style: { color: 'var(--err)', margin: 0 } }, e.message), h('div', h('button.btn', { onclick: start }, icon('refresh'), 'Try again'))));
    }
  };

  const submit = async (btn) => {
    err.textContent = '';
    if (!codeIn.value.trim()) { err.textContent = 'Paste the code shown after you approve on claude.ai.'; codeIn.focus(); return; }
    try {
      const r = await busy(btn, () => rpc(nodeId, 'claude.login.submit', { code: codeIn.value }));
      mount(body, h('div.stack',
        h('div.row', h('span.dot.ok'), h('b', `Signed in${r.email ? ` as ${r.email}` : ''}`)),
        h('p.muted', { style: { margin: 0 } }, 'Sessions on this node can use Claude now. Restart any session that was started before signing in.'),
        h('div', h('a.btn.primary', { href: `#/n/${nodeId}` }, 'Back to node'))));
    } catch (e) {
      err.replaceChildren(e.message, ' ', h('a', { href: '#', onclick: (ev) => { ev.preventDefault(); start(); } }, 'Start a new sign-in'));
    }
  };

  const render = () => {
    const copyBtn = h('button.btn', { type: 'button', onclick: () => copyText(url, copyBtn) }, icon('copy'), 'Copy link');
    const submitBtn = h('button.btn.primary', { type: 'submit' }, 'Sign in');
    mount(body, h('div.steps',
      h('div.step', h('div',
        h('h2', 'Open the sign-in page'),
        h('p.muted', 'Approve access on claude.ai. It then shows a code.'),
        h('div.btn-row', { style: { marginTop: '10px' } },
          h('a.btn.primary', { href: url, target: '_blank', rel: 'noopener' }, icon('external'), 'Open sign-in page'),
          copyBtn))),
      h('div.step', h('div',
        h('h2', 'Paste the code'),
        h('p.muted', 'Copy the code from claude.ai and paste it here. Each sign-in attempt has its own code.'),
        h('form', { style: { marginTop: '10px' }, onsubmit: (e) => { e.preventDefault(); submit(submitBtn); } },
          h('div.row', codeIn, submitBtn), err))),
      h('div.step', h('div',
        h('h2', 'Code not accepted?'),
        h('p.muted', 'Codes from an earlier attempt don\'t work. Start over to get a fresh link.'),
        h('div', { style: { marginTop: '8px' } }, h('button.btn.sm', { type: 'button', onclick: start }, icon('refresh'), 'Start over'))))));
  };

  start();
  return { el, dispose: () => { disposed = true; } };
}

function deleteFolderDialog(nodeId, f, onDone) {
  const n = store.node(nodeId);
  const typed = h('input.input.mono', { placeholder: f.folder, autocomplete: 'off', autocapitalize: 'off', spellcheck: false });
  const hist = h('input', { type: 'checkbox', checked: true });
  modal({
    title: `Delete /workspace/${f.folder}?`,
    text: `Every file in this folder on ${n?.name || 'the node'} is permanently deleted${f.git ? ', including uncommitted and unpushed git work' : ''}.${f.session ? ` The session "${f.session}" using it is removed too.` : ''} This cannot be undone.`,
    body: h('div',
      h('label.check', hist, h('span', 'Also delete its Claude conversation history')),
      h('div.field', { style: { marginTop: '14px' } }, h('label', 'Type the folder name to confirm'), typed)),
    actions: [
      { label: 'Cancel' },
      {
        label: 'Delete folder', kind: 'danger',
        run: async () => {
          if (typed.value.trim() !== f.folder) throw new Error('The folder name does not match');
          await rpc(nodeId, 'workspace.delete', { folder: f.folder, history: hist.checked });
          toast(`Deleted /workspace/${f.folder}`);
          onDone?.();
        },
      },
    ],
  });
}

// Settings → Drive: every node's workspace as one network drive on the user's own computers.
function driveCard() {
  const body = loading();
  const box = (cmd) => { const b = h('button.btn.sm.copy', { onclick: () => copyText(cmd, b) }, icon('copy'), 'Copy'); return h('div.codebox', cmd, b); };
  const STATE = { online: ['ok', 'Online'], starting: ['warn', 'Starting'], error: ['err', 'Error'], unavailable: ['', 'Unavailable'], off: ['', 'Not started'] };
  const render = (d) => {
    mount(body,
      h('div.list', d.nodes.map((n) => {
        const [cls, label] = STATE[n.state] || ['', n.state];
        return h('div.row', { style: { padding: '7px 0', borderBottom: '1px solid var(--border)' } },
          h('span.dot', { class: n.online ? cls : '' }),
          h('div.grow', { style: { minWidth: 0 } },
            h('div', n.name),
            h('div.faint.small', { style: { overflowWrap: 'anywhere' } }, !n.online ? 'Node offline' : n.message || (n.ip ? `${n.host || ''} · ${n.ip}` : label))),
          h('span.faint.small', label));
      })),
      !d.commands
        ? h('p.muted', { style: { marginTop: '14px' } }, 'No node\'s drive is online yet. A node starts its drive after its agent is updated.')
        : h('div', { style: { marginTop: '16px' } },
          h('p.small', { style: { margin: '0 0 14px' } }, d.rootIsControlPlane
            ? `Connects through ${d.root}, the machine running this control plane.`
            : `Connects through ${d.root} (the control plane's own machine has no drive running).`),
          h('h3.small', { style: { margin: '0 0 6px' } }, 'Windows'),
          box(d.commands.windows),
          h('p.faint.small', 'Run once in PowerShell. W: comes back by itself at every sign-in. Run it again after a new node joins, so Windows has its sign-in too.'),
          h('h3.small', { style: { margin: '16px 0 6px' } }, 'Linux'),
          box(d.commands.linux),
          h('p.faint.small', 'Mounts the drive at /mnt/fleet and again at every boot.'),
          d.commands.android && h('div',
            h('h3.small', { style: { margin: '16px 0 6px' } }, 'Android'),
            h('div', ['Server', 'Share', 'User name', 'Password'].map((k, i) => {
              const v = [d.commands.android.server, d.commands.android.share, d.commands.android.user, d.commands.android.password][i];
              const b = h('button.btn.sm.ghost.icon', { title: 'Copy', onclick: () => copyText(v, b) }, icon('copy'));
              return h('div.row', { style: { padding: '4px 0', gap: '8px' } },
                h('span.faint.small', { style: { width: '84px', flex: 'none' } }, k),
                h('code.grow', { style: { minWidth: 0, overflowWrap: 'anywhere' } }, i === 3 ? '••••••••' : v), b);
            })),
            h('p.faint.small', 'In Samsung My Files: Network storage → Add → Network drive (SMB), with these values. Other file managers take the same as an SMB address: smb://' + d.commands.android.server + '/' + d.commands.android.share + '. If the Tailscale app uses split tunneling, include the file manager. Every node is a folder there; files from other nodes pass through ' + d.root + '.')),
          h('p.faint.small', { style: { marginTop: '12px' } }, 'The computer must be on your tailnet. Files open and save directly on the node they live on; sessions see your changes immediately and you see theirs.')),
      h('div.btn-row', { style: { marginTop: '14px' } },
        h('button.btn.sm.ghost', { onclick: async (e) => {
          if (!await confirmDialog({ title: 'Change the drive password?', text: 'Computers that mounted the drive lose access until you run the new command on them.', confirm: 'Change password', danger: true })) return;
          await busy(e.target.closest('button'), async () => render(await api('/drive/password', { method: 'POST' })), 'Password changed').catch(() => {});
        } }, 'Change password'),
        h('button.btn.sm.ghost', { onclick: () => load() }, icon('refresh'), 'Refresh')));
  };
  const load = () => api('/drive').then(render).catch((e) => mount(body, h('p', e.message)));
  load();
  return h('div.card', h('div.card-head', h('div', h('h2', 'Drive'), h('div.faint.small', 'Every node\'s workspace as one network drive on your own computers, over Tailscale.'))), body);
}

export const inAndroidApp = /ClaudeFleetApp/.test(navigator.userAgent);

function androidCard() {
  return h('div.card', h('div.card-head', h('h2', 'Android app')), h('div.card-body',
    h('div.row.wrap',
      h('div.grow', h('div', 'Claude Fleet for Android'), h('div.faint.small', inAndroidApp
        ? 'You are using the app. Download the latest build to update it.'
        : 'A full-screen app for this control plane, with your sign-in kept. Open this page on your phone and install the APK (allow installing from your browser when Android asks).')),
      h('a.btn', { href: '/download/android' }, icon('download'), 'Download APK'))));
}
