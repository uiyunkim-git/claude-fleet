// Version / update status for agents and the control plane, with live progress.
import { h, mount, icon, api, rpc, toast, busy, confirmDialog, ago, datetime } from './lib.js';
import { store } from './store.js';

export const upd = { data: null, at: 0, loading: null, onChange: null };

export function loadUpdates(force = false) {
  if (!force && upd.data && Date.now() - upd.at < 120_000) return Promise.resolve(upd.data);
  upd.loading = upd.loading || api(`/updates${force ? '?force=1' : ''}`)
    .then((d) => { upd.data = d; upd.at = Date.now(); upd.onChange?.(); return d; })
    .finally(() => { upd.loading = null; });
  return upd.loading;
}
setInterval(() => { if (store.connected) loadUpdates(true).catch(() => {}); }, 5 * 60_000);

const short = (sha) => (sha ? sha.slice(0, 7) : null);

// "Checked 3m ago · Check now" line shown under every update status.
function checkedLine() {
  const b = h('button.btn.ghost.sm', { onclick: (e) => busy(e.currentTarget, () => loadUpdates(true)) }, icon('refresh', 13), 'Check now');
  return h('div.row.faint.small', { style: { marginTop: '8px', gap: '6px' } },
    upd.data?.checkedAt ? `Checked ${ago(upd.data.checkedAt)}` : 'Not checked yet', upd.data?.error ? ` · ${upd.data.error}` : '', b);
}

// One status for a node's agent: progress from the hub wins over version comparison.
export function agentStatus(n) {
  const u = n.update;
  if (u && (u.phase === 'downloading' || u.phase === 'restarting')) return { kind: 'progress', u };
  const recent = u && Date.now() - (u.endedAt || 0) < 10 * 60_000;
  if (recent && u.phase === 'failed') return { kind: 'failed', u };
  if (recent && u.phase === 'done') return { kind: 'done', u };
  const a = upd.data?.nodes?.[n.id]?.agent;
  if (!a || a.state === 'unknown') return { kind: n.info?.build ? 'checking' : 'unknown' };
  if (a.state === 'current') return { kind: 'current', a };
  return { kind: 'behind', a };
}

export const nodesBehind = () => store.nodes.filter((n) => n.online && ['behind', 'unknown'].includes(agentStatus(n).kind));
export const serverBehind = () => upd.data?.server?.state === 'behind';

// Claude Code on one node or every node at once. The control plane runs the installs (they can
// outlast a proxied request) and reports each as `claude.job`; this page polls until they finish.
// Nothing restarts: running sessions keep the version they started with until they next restart,
// and the agent reinstalls it if an agent update brings an older one.
const claudeJob = (n) => upd.data?.nodes?.[n.id]?.claude?.job || null;
const claudeRunning = (n) => claudeJob(n)?.state === 'running';
export const claudeBehind = () => store.nodes.filter((n) => n.online && upd.data?.nodes?.[n.id]?.claude?.outdated && !claudeRunning(n));
let claudeWatch = null; // node ids started from this page
let claudePoll = null;
function watchClaude(ids) {
  claudeWatch = new Set([...(claudeWatch || []), ...ids]);
  if (claudePoll) return;
  claudePoll = setInterval(async () => {
    await loadUpdates(true).catch(() => {});
    const jobs = [...claudeWatch].map((id) => ({ name: store.node(id)?.name || id, j: upd.data?.nodes?.[id]?.claude?.job }));
    if (jobs.some((x) => x.j?.state === 'running')) return;
    clearInterval(claudePoll); claudePoll = null; claudeWatch = null;
    const ok = jobs.filter((x) => x.j?.state === 'done');
    const bad = jobs.filter((x) => x.j?.state === 'failed');
    if (ok.length) toast(`Claude Code ${ok[0].j.version || upd.data?.claudeLatest || ''} installed on ${ok.map((x) => x.name).join(', ')}. Sessions use it after their next restart.`, 'ok', 8000);
    if (bad.length) toast(`Claude Code update failed on ${bad.map((x) => `${x.name}: ${x.j.error}`).join('; ')}`, 'err', 12000);
  }, 4000);
}
export async function startClaudeUpdate(nodes) {
  const r = await api('/claude/update', { method: 'POST', body: { nodes: nodes.map((n) => n.id) } });
  watchClaude(nodes.map((n) => n.id));
  await loadUpdates(true).catch(() => {});
  return r;
}
export function claudeUpdateButton() {
  const running = store.nodes.filter(claudeRunning);
  if (running.length) return h('span.badge.info', h('span.spinner.xs'), `Updating Claude Code on ${running.length}`);
  const targets = claudeBehind();
  if (!targets.length) return null;
  const run = async (btn) => {
    const list = claudeBehind();
    if (!list.length) return;
    const ok = await confirmDialog({
      title: `Update Claude Code on ${list.length} node${list.length > 1 ? 's' : ''}?`,
      text: `Installs Claude Code ${upd.data.claudeLatest} on ${list.map((n) => n.name).join(', ')}. Nothing restarts: running sessions keep their current version until they next restart, and new sessions use the new one.`,
      confirm: 'Update',
    });
    if (!ok) return;
    await busy(btn, () => startClaudeUpdate(list)).catch(() => {});
  };
  return h('button.btn', { onclick: (e) => run(e.currentTarget), title: `Claude Code ${upd.data.claudeLatest} is out` }, icon('download'), `Update Claude Code (${targets.length})`);
}

export function agentChip(n) {
  const s = agentStatus(n);
  switch (s.kind) {
    case 'progress': return h('span.badge.info', h('span.spinner.xs'), s.u.phase === 'downloading' ? 'Updating · downloading' : 'Updating · restarting');
    case 'failed': return h('span.badge.err', 'Update failed');
    case 'done': return h('span.badge.ok', icon('check', 12), s.u.noop ? 'Up to date' : 'Updated');
    case 'behind': return h('span.badge.info', { title: `${s.a.count ?? 'Some'} newer change(s) available` }, icon('download', 12), 'Update available');
    case 'current': return h('span.badge', { title: `Build ${s.a.build}` }, 'Up to date');
    case 'unknown': return n.online ? h('span.badge.info', { title: 'This agent predates version tracking' }, icon('download', 12), 'Update recommended') : null;
    default: return null;
  }
}

function stepper(steps, active, startedAt) {
  return h('div.stepper',
    steps.map((label, i) => h('div.step-i', { class: i < active ? 'done' : i === active ? 'active' : '' },
      h('span.step-dot', i < active ? icon('check', 11) : i === active ? h('span.spinner.xs') : String(i + 1)),
      h('span', label))),
    startedAt && h('div.faint.small', { style: { marginTop: '6px' } }, `Started ${ago(startedAt)}. This usually takes 1–5 minutes; you can leave this page.`));
}

// "Latest" is the newest commit that changes this image (equal to Installed when up to date);
// newer commits that only touch other parts of the repo are counted on a line of their own.
function latestRow(latest, a, what, waiting) {
  const e = a?.effective || latest;
  if (!e) return h('div', h('span.faint', 'Latest'), h('span.faint', waiting));
  const n = a?.effective ? a.unrelated || 0 : 0;
  return h('div', h('span.faint', 'Latest'), h('span',
    h('code', e.short), ` · ${e.message}${e.date ? ` · ${ago(Date.parse(e.date))}` : ''}`,
    n > 0 ? h('div.faint.small', `${n} newer commit${n === 1 ? '' : 's'} after it ${n === 1 ? 'doesn\'t' : 'don\'t'} change ${what}`) : null));
}

function commitList(commits) {
  if (!commits?.length) return null;
  return h('details.changes', h('summary', `What's new (${commits.length})`),
    h('ul', commits.map((c) => h('li', h('code', c.sha), ' ', c.message))));
}

// Card for the node page: versions, status, and the update action with progress.
export function agentCard(n) {
  const body = h('div.card-body');
  const latest = upd.data?.latest;
  const s = agentStatus(n);
  const sessions = n.sessions.filter((x) => x.running);
  const working = n.sessions.filter((x) => x.state === 'working');
  const cl = upd.data?.nodes?.[n.id]?.claude;

  const startUpdate = async (btn) => {
    const ok = await confirmDialog({
      title: `Update the agent on ${n.name}?`,
      text: `Downloads build ${short(latest?.sha) || 'latest'} and recreates the agent container. ${sessions.length ? `${sessions.length} running session${sessions.length > 1 ? 's' : ''} restart and resume their conversations.` : 'No sessions are running.'}${working.length ? ` ${working.length} ${working.length > 1 ? 'are' : 'is'} working right now and will be interrupted.` : ''}`,
      confirm: 'Update agent', danger: working.length > 0,
    });
    if (!ok) return;
    await busy(btn, () => api(`/nodes/${n.id}/update`, { method: 'POST' })).catch(() => {});
  };

  const rows = h('div.kv',
    h('div', h('span.faint', 'Installed'), h('span', n.info?.build ? h('code', short(n.info.build)) : h('span.faint', 'older build (version unknown)'), n.info?.agentVersion ? ` · v${n.info.agentVersion}` : '')),
    latestRow(latest, s.a, 'the agent', upd.data?.error ? 'GitHub not reachable' : 'Checking…'),
    h('div', h('span.faint', 'Claude Code'), h('span', cl?.version || n.info?.claude?.version || '—',
      cl?.outdated ? h('span.faint', ` · ${cl.latest} available `) : cl?.latest ? h('span.faint', ' · latest') : null,
      cl?.job?.state === 'running'
        ? h('span.badge.info', { style: { marginLeft: '6px' } }, h('span.spinner.xs'), 'Updating')
        : cl?.outdated && h('button.btn.sm', { style: { marginLeft: '6px' }, disabled: !n.online, onclick: (e) => busy(e.currentTarget, () => startClaudeUpdate([n])).catch(() => {}) }, 'Update'))));

  let status;
  switch (s.kind) {
    case 'progress':
      status = stepper(['Download new image', 'Restart agent', 'Reconnect'], s.u.phase === 'downloading' ? 0 : 1, s.u.startedAt);
      break;
    case 'failed':
      status = h('div.notice.err', h('b', 'Update failed. '), s.u.error || '',
        s.u.log && h('pre.log', s.u.log),
        h('div', { style: { marginTop: '8px' } }, h('button.btn.sm', { onclick: (e) => startUpdate(e.currentTarget) }, icon('refresh'), 'Try again')));
      break;
    case 'done':
      status = s.u.noop
        ? h('div.notice.ok', icon('check', 14), ' Already on the latest build; nothing needed updating.')
        : h('div.notice.ok', icon('check', 14), ' Updated ', h('code', short(s.u.from) || '?'), ' → ', h('code', short(s.u.to)), ` ${ago(s.u.endedAt)}.`);
      break;
    case 'behind':
      status = h('div.stack', { style: { gap: '8px' } },
        h('div.notice.info', h('b', `${s.a.count ?? 'Newer'} change${s.a.count === 1 ? '' : 's'} available. `), 'Updating restarts this node\'s sessions; conversations resume.'),
        commitList(s.a.commits),
        h('div', h('button.btn.primary', { disabled: !n.online, onclick: (e) => startUpdate(e.currentTarget) }, icon('download'), 'Update agent')));
      break;
    case 'current':
      status = h('div.notice.ok', icon('check', 14), ' Up to date.');
      break;
    case 'unknown':
      status = h('div.stack', { style: { gap: '8px' } }, h('div.notice.info', h('b', 'Update recommended. '), 'This agent predates version tracking, so it can\'t be compared with the latest build. Updating installs the latest build and turns on version checks.'), h('div', h('button.btn.primary', { disabled: !n.online, onclick: (e) => startUpdate(e.currentTarget) }, icon('download'), 'Update agent')));
      break;
    default:
      status = h('div.faint.small', 'Checking for updates…');
  }
  mount(body, rows, h('div', { style: { marginTop: '12px' } }, status), s.kind !== 'progress' && checkedLine());
  return h('div.card', h('div.card-head', h('h2.grow', 'Agent & updates'), agentChip(n)), body);
}

// Control plane: same idea, but the progress spans this page losing its connection.
let cpWatch = null; // { phase, startedAt, from }
export function controlPlaneCard(onRerender) {
  const body = h('div.card-body', h('div.skeleton', { style: { width: '40%' } }));
  const render = (info) => {
    const latest = upd.data?.latest;
    const st = upd.data?.server;
    const updating = info.updating || (cpWatch && { startedAt: cpWatch.startedAt });
    const btn = h('button.btn.primary', { disabled: !info.canUpdate }, icon('download'), 'Update control plane');
    btn.addEventListener('click', async () => {
      if (!(await confirmDialog({ title: 'Update the control plane?', text: `Downloads build ${short(latest?.sha) || 'latest'} and restarts the web UI. Sessions on workers keep running; this page reconnects by itself.`, confirm: 'Update' }))) return;
      await busy(btn, async () => {
        await api('/server/update', { method: 'POST' });
        cpWatch = { startedAt: Date.now(), from: info.build, phase: 'downloading' };
        onRerender?.();
      }).catch(() => {});
    });
    const rows = h('div.kv',
      h('div', h('span.faint', 'Installed'), h('span', info.build ? h('code', short(info.build)) : h('span.faint', 'local build'), ` · v${info.version} · running since ${ago(info.startedAt)}`)),
      latestRow(latest, st, 'the control plane', 'Checking…'));
    let status;
    if (updating) {
      const phase = !store.connected ? 1 : cpWatch?.phase === 'reconnected' ? 2 : 0;
      status = stepper(['Download new image', 'Restart control plane', 'Reconnect'], phase, updating.startedAt);
      if (store.connected) setTimeout(() => { if (body.isConnected) onRerender?.(); }, 3000); // poll for the outcome
    } else if (info.lastResult && Date.now() - info.lastResult.endedAt < 10 * 60_000) {
      const r = info.lastResult;
      status = r.ok
        ? (r.noop ? h('div.notice.ok', icon('check', 14), ' Already on the latest build; nothing needed updating.') : h('div.notice.ok', icon('check', 14), ' Updated ', h('code', short(r.from) || '?'), ' → ', h('code', short(r.to)), ` ${ago(r.endedAt)}.`))
        : h('div.notice.err', h('b', 'Update failed. '), r.error || 'The control plane came back on the same build.', r.log && h('pre.log', r.log));
    } else if (st?.state === 'behind') {
      status = h('div.stack', { style: { gap: '8px' } },
        h('div.notice.info', h('b', `${st.count ?? 'Newer'} change${st.count === 1 ? '' : 's'} available.`)),
        commitList(st.commits), h('div', btn));
    } else if (st?.state === 'current') {
      status = h('div.notice.ok', icon('check', 14), ' Up to date.');
    } else {
      status = h('div.row.wrap', h('span.faint.small', info.canUpdate ? 'Version unknown (local build).' : 'Self-update needs the Docker socket and FLEET_SERVER_DIR.'), info.canUpdate && btn);
    }
    mount(body, rows, h('div', { style: { marginTop: '12px' } }, status), !updating && checkedLine(),
      h('div.faint.small', { style: { marginTop: '6px' } }, info.canUpdate ? 'Sessions can also run "fleet server-update".' : ''));
  };
  api('/server').then((info) => {
    if (cpWatch && info.build && info.build !== cpWatch.from) cpWatch = null; // new process is up
    else if (cpWatch && store.connected && cpWatch.phase === 'downloading' && !info.updating) cpWatch = null;
    render(info);
  }).catch((e) => mount(body, h('p', e.message)));
  return h('div.card', h('div.card-head', h('h2.grow', 'Control plane'), serverChip()), body);
}

export function serverChip() {
  if (cpWatch) return h('span.badge.info', h('span.spinner.xs'), 'Updating');
  const st = upd.data?.server?.state;
  if (st === 'behind') return h('span.badge.info', icon('download', 12), 'Update available');
  if (st === 'current') return h('span.badge', 'Up to date');
  return null;
}

// Called by the app on connection changes, so the control-plane progress moves on.
export function onConnectionChange() {
  if (!cpWatch) return false;
  if (!store.connected) cpWatch.phase = 'restarting';
  else if (cpWatch.phase === 'restarting') {
    cpWatch.phase = 'reconnected';
    api('/server').then((info) => {
      const ok = info.build && info.build !== cpWatch.from;
      toast(ok ? `Control plane updated to ${short(info.build)}` : 'Control plane restarted but the build did not change', ok ? 'ok' : 'err', 8000);
      cpWatch = null;
      loadUpdates(true).catch(() => {});
    }).catch(() => {});
  }
  return true;
}

// Overview banner when anything can be updated.
export function updatesBanner() {
  const nodes = nodesBehind();
  const srv = serverBehind();
  const claude = store.nodes.filter((n) => n.online && upd.data?.nodes?.[n.id]?.claude?.outdated);
  if (!nodes.length && !srv && !claude.length) return null;
  const parts = [];
  if (srv) parts.push('the control plane');
  if (nodes.length) parts.push(`${nodes.length} node${nodes.length > 1 ? 's' : ''} (${nodes.map((n) => n.name).join(', ')})`);
  const text = parts.length ? `Updates are available for ${parts.join(' and ')}.` : '';
  const ctext = claude.length ? ` Claude Code ${upd.data.claudeLatest} is out for ${claude.map((n) => n.name).join(', ')}.` : '';
  return h('div.banner',
    icon('download', 16),
    h('div.grow', h('b', 'Updates available. '), (text + ctext).replace('Updates are available for ', 'For ')),
    h('a.btn.sm', { href: srv && !nodes.length ? '#/settings' : '#/nodes' }, 'Review'));
}
