import express from 'express';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { openDb } from './db.js';
import { createAuth, hashPassword, verifyPassword, parseCookies, COOKIE, randomToken, sha256 } from './auth.js';
import { Hub } from './hub.js';
import { Jobs } from './jobs.js';
import { Runs } from './runs.js';
import { composeUpdate, dockerAvailable } from './docker.js';
import { createUpdates, semverLess } from './updates.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;

const STARTED_AT = Date.now();
const PORT = Number(process.env.PORT || 7800);
const HOST = process.env.HOST || '0.0.0.0';
const DATA_DIR = process.env.FLEET_DATA || path.join(ROOT, 'data');
const SECURE_COOKIE = process.env.FLEET_SECURE_COOKIE === '1';

const log = (...a) => console.log(new Date().toISOString(), ...a);
const db = openDb(DATA_DIR);
const auth = createAuth(db);
const hub = new Hub(db, log);
const jobs = new Jobs({ db, hub, log });
hub.jobs = jobs;
jobs.onChange(() => hub.broadcast({ t: 'jobs' }));
// Run storage on this machine (FLEET_RUNS_DIR, e.g. a folder sessions here can read too).
const runs = new Runs({
  db, log, root: process.env.FLEET_RUNS_DIR || path.join(DATA_DIR, 'runs'),
  publicUrl: () => (db.get('public_url') || '').replace(/\/$/, ''),
  onChange: (id, what) => hub.broadcast({ t: 'run', id, what }),
});
jobs.runs = runs;
hub.runs = runs;
runs.onEvent = (id, ev) => { try { jobs.report(id, { phase: ev.phase, verify: ev.verify, error: ev.error }); } catch {} };

// ---------- first-run defaults (env only seeds values that are not set yet) ----------
const seed = (key, env) => { if (process.env[env] && db.get(key) === null) db.set(key, process.env[env]); };
seed('ts_authkey', 'FLEET_TS_AUTHKEY');
seed('public_url', 'FLEET_PUBLIC_URL');
seed('repo', 'FLEET_REPO');
seed('repo_branch', 'FLEET_REPO_BRANCH');
seed('agent_image', 'FLEET_AGENT_IMAGE');
seed('canonical_url', 'FLEET_CANONICAL_URL');
// The fleet drive's SMB password (user "fleet"), handed to every node's drive container.
if (!db.get('drive_password')) db.set('drive_password', crypto.randomBytes(18).toString('base64url').replace(/[-_]/g, 'x'));
if (process.env.FLEET_ADMIN_PASSWORD && !db.get('admin_password')) {
  db.set('admin_password', hashPassword(process.env.FLEET_ADMIN_PASSWORD));
  log('admin password initialised from FLEET_ADMIN_PASSWORD');
}

const settingsDefaults = () => ({
  public_url: db.get('public_url', `http://localhost:${PORT}`),
  repo: db.get('repo', 'uiyunkim-git/claude-fleet'),
  repo_branch: db.get('repo_branch', 'main'),
  agent_image: db.get('agent_image', 'ghcr.io/uiyunkim-git/claude-fleet-agent:latest'),
});

// ---------- app ----------
const app = express();
app.disable('x-powered-by');
// Behind Nginx Proxy Manager on a private Docker network: trust its X-Forwarded-* headers.
app.set('trust proxy', 'loopback, uniquelocal');
// Runners, job wrappers and fleet job pack/fetch talk to these with their own tokens (runs.js);
// they take large bodies, so they come before the JSON parser and the canonical-host redirect.
app.use('/api', runs.runnerRouter());
app.use(express.json({ limit: '1mb' }));
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader('X-Frame-Options', 'DENY');
  next();
});

const isAuthed = (req) => auth.check(parseCookies(req.headers.cookie)[COOKIE]);
const requireAuth = (req, res, next) => {
  if (!isAuthed(req)) return res.status(401).json({ error: 'not signed in' });
  // CSRF guard for state-changing calls: browsers can't send this header cross-site without CORS.
  if (req.method !== 'GET' && req.headers['x-fleet'] !== '1') return res.status(403).json({ error: 'missing x-fleet header' });
  next();
};
// .then() so an error thrown synchronously also becomes a JSON reply, not Express's HTML page.
const wrap = (fn) => (req, res) => Promise.resolve().then(() => fn(req, res)).catch((e) => {
  res.status(e.status || 500).json({ error: e.message });
});

app.get('/healthz', (req, res) => res.json({ ok: true, version: VERSION }));

// Browsers use only the canonical URL (e.g. https://agent.example.com through the
// reverse proxy). Worker traffic is exempt so agents can keep their direct URL.
const AGENT_PATHS = /^\/(healthz|install\.sh|drive\.sh|api\/agent\/|ws\/agent)/;
app.use((req, res, next) => {
  const canonical = db.get('canonical_url');
  if (!canonical || AGENT_PATHS.test(req.path)) return next();
  let c;
  try { c = new URL(canonical); } catch { return next(); }
  if (req.headers.host === c.host) return next();
  if (req.method === 'GET' && !req.path.startsWith('/api/')) return res.redirect(301, c.origin + req.originalUrl);
  res.status(421).json({ error: `use ${c.origin}` });
});

// Android app: served from the data dir when built locally (android/build-apk.sh),
// otherwise from the GitHub release built by CI.
app.get('/download/android', (req, res) => {
  const local = path.join(DATA_DIR, 'app', 'claude-fleet.apk');
  if (fs.existsSync(local)) {
    res.setHeader('Content-Type', 'application/vnd.android.package-archive');
    return res.download(local, 'claude-fleet.apk');
  }
  const repo = db.get('repo', 'uiyunkim-git/claude-fleet');
  res.redirect(302, `https://github.com/${repo}/releases/download/android-latest/claude-fleet.apk`);
});

// Install script mirror (the canonical copy lives in the GitHub repo).
app.get('/install.sh', (req, res) => {
  const p = path.join(ROOT, 'install.sh');
  if (!fs.existsSync(p)) return res.status(404).send('# install.sh not bundled\n');
  res.type('text/x-shellscript').send(fs.readFileSync(p));
});

// Linux mount script for the fleet drive (the command in Settings → Drive passes its arguments).
app.get('/drive.sh', (req, res) => {
  const p = path.join(ROOT, 'drive-mount-linux.sh');
  if (!fs.existsSync(p)) return res.status(404).send('# drive.sh not bundled\n');
  res.type('text/x-shellscript').send(fs.readFileSync(p));
});

// ----- auth -----
app.get('/api/me', (req, res) => {
  res.json({ authed: isAuthed(req), setup: !db.get('admin_password'), version: VERSION });
});

app.post('/api/setup', (req, res) => {
  if (db.get('admin_password')) return res.status(409).json({ error: 'already set up' });
  const pw = String(req.body?.password || '');
  if (pw.length < 10) return res.status(400).json({ error: 'password must be at least 10 characters' });
  db.set('admin_password', hashPassword(pw));
  const token = auth.issue(req.headers['user-agent']);
  res.setHeader('Set-Cookie', auth.cookie(token, SECURE_COOKIE));
  res.json({ ok: true });
});

app.post('/api/login', (req, res) => {
  const ip = req.ip;
  const gate = auth.login(ip);
  if (!gate.ok) return res.status(429).json({ error: `too many attempts, retry in ${gate.retryAfter}s` });
  if (!verifyPassword(String(req.body?.password || ''), db.get('admin_password'))) {
    auth.failed(ip);
    db.event('warn', null, `failed sign-in from ${ip}`);
    return res.status(401).json({ error: 'wrong password' });
  }
  auth.succeeded(ip);
  const token = auth.issue(req.headers['user-agent']);
  res.setHeader('Set-Cookie', auth.cookie(token, SECURE_COOKIE));
  res.json({ ok: true });
});

app.post('/api/logout', (req, res) => {
  auth.revoke(parseCookies(req.headers.cookie)[COOKIE]);
  res.setHeader('Set-Cookie', auth.clearCookie());
  res.json({ ok: true });
});

// ----- agent enrollment (authenticated by an enrollment token) -----
const enrollLimiter = new Map();
app.post('/api/agent/enroll', (req, res) => {
  const ip = req.ip;
  const n = (enrollLimiter.get(ip) || 0) + 1;
  enrollLimiter.set(ip, n);
  setTimeout(() => enrollLimiter.set(ip, Math.max(0, (enrollLimiter.get(ip) || 1) - 1)), 60_000).unref();
  if (n > 20) return res.status(429).json({ error: 'slow down' });

  const token = String(req.body?.token || '');
  const row = db.raw.prepare('SELECT * FROM enroll_tokens WHERE token = ?').get(token);
  if (!row || row.revoked || (row.expires && row.expires < Date.now())) {
    db.event('warn', null, `rejected enrollment from ${ip}`);
    return res.status(401).json({ error: 'invalid or expired enrollment token' });
  }
  let name = String(req.body?.name || req.body?.hostname || 'worker').toLowerCase().replace(/[^a-z0-9-]/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'worker';
  const taken = new Set(db.raw.prepare('SELECT name FROM nodes').all().map((r) => r.name));
  if (taken.has(name)) { let i = 2; while (taken.has(`${name}-${i}`)) i++; name = `${name}-${i}`; }
  const id = crypto.randomUUID();
  const secret = randomToken(32);
  db.raw.prepare('INSERT INTO nodes(id, name, secret_hash, created, enrolled_with) VALUES(?, ?, ?, ?, ?)')
    .run(id, name, sha256(secret), Date.now(), row.id);
  db.raw.prepare('UPDATE enroll_tokens SET uses = uses + 1 WHERE id = ?').run(row.id);
  db.event('info', id, `node ${name} enrolled from ${ip} using token "${row.name}"`);
  hub.pushState();
  res.json({ nodeId: id, secret, name });
});

// ----- everything below needs a signed-in admin -----
const api = express.Router();
api.use(requireAuth);

api.get('/nodes', (req, res) => res.json(hub.snapshot()));

api.patch('/nodes/:id', wrap((req, res) => {
  const name = String(req.body?.name || '').toLowerCase().replace(/[^a-z0-9-]/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
  if (!name) throw Object.assign(new Error('invalid name'), { status: 400 });
  if (db.raw.prepare('SELECT 1 FROM nodes WHERE name = ? AND id != ?').get(name, req.params.id)) {
    throw Object.assign(new Error('name already in use'), { status: 409 });
  }
  db.raw.prepare('UPDATE nodes SET name = ? WHERE id = ?').run(name, req.params.id);
  hub.broadcastConfig(); // drive links are named after nodes
  hub.pushState();
  res.json({ ok: true });
}));

api.delete('/nodes/:id', wrap((req, res) => {
  const row = db.raw.prepare('SELECT * FROM nodes WHERE id = ?').get(req.params.id);
  if (!row) throw Object.assign(new Error('no such node'), { status: 404 });
  hub.disconnectNode(row.id, 'node removed from fleet');
  db.raw.prepare('DELETE FROM nodes WHERE id = ?').run(row.id);
  db.event('warn', null, `node ${row.name} removed`);
  hub.broadcastConfig(); // drops its drive link
  hub.pushState();
  res.json({ ok: true });
}));

const RPC_ALLOWED = new Set([
  'session.create', 'session.start', 'session.stop', 'session.restart', 'session.remove',
  'session.update',
  'workspace.list', 'workspace.delete', 'node.update', 'claude.status', 'claude.logout', 'node.refresh', 'claude.update', 'claude.login.start', 'claude.login.submit',
]);
api.post('/nodes/:id/rpc', wrap(async (req, res) => {
  const { method, params } = req.body || {};
  if (!RPC_ALLOWED.has(method)) throw Object.assign(new Error('method not allowed'), { status: 400 });
  const timeout = method === 'session.create' || method === 'claude.update' || method === 'workspace.delete' ? 300_000 : method.startsWith('claude.login') ? 60_000 : 30_000;
  const result = await hub.rpc(req.params.id, method, params || {}, timeout);
  res.json({ ok: true, result });
}));

// enrollment tokens
api.get('/enroll-tokens', (req, res) => {
  res.json(db.raw.prepare('SELECT * FROM enroll_tokens WHERE revoked = 0 ORDER BY created DESC').all());
});
api.post('/enroll-tokens', wrap((req, res) => {
  const name = String(req.body?.name || 'default').slice(0, 60);
  const days = Number(req.body?.expiresDays || 0);
  const row = {
    id: crypto.randomUUID(), name, token: `fe_${randomToken(24)}`, created: Date.now(),
    expires: days > 0 ? Date.now() + days * 86400_000 : null,
  };
  db.raw.prepare('INSERT INTO enroll_tokens(id, name, token, created, expires) VALUES(?, ?, ?, ?, ?)')
    .run(row.id, row.name, row.token, row.created, row.expires);
  res.json(row);
}));
api.delete('/enroll-tokens/:id', (req, res) => {
  db.raw.prepare('UPDATE enroll_tokens SET revoked = 1 WHERE id = ?').run(req.params.id);
  res.json({ ok: true });
});

api.get('/install-command', wrap((req, res) => {
  const tok = db.raw.prepare('SELECT * FROM enroll_tokens WHERE id = ? AND revoked = 0').get(String(req.query.token || ''));
  if (!tok) throw Object.assign(new Error('pick a valid enrollment token'), { status: 400 });
  const s = settingsDefaults();
  const tsKey = db.get('ts_authkey', '');
  const q = (v) => `'${String(v).replace(/'/g, `'\\''`)}'`;
  const args = [`--server ${q(s.public_url)}`, `--token ${q(tok.token)}`];
  if (tsKey) args.push(`--ts-authkey ${q(tsKey)}`);
  const extra = [];
  if (req.query.workspace) extra.push(`--workspace ${q(req.query.workspace)}`);
  if (req.query.name) extra.push(`--name ${q(req.query.name)}`);
  if (req.query.gpu === 'none') extra.push('--no-gpu');
  const all = [...args, ...extra].join(' ');
  const github = `curl -fsSL https://raw.githubusercontent.com/${s.repo}/${s.repo_branch}/install.sh | sudo bash -s -- ${all}`;
  const direct = `curl -fsSL ${s.public_url.replace(/\/$/, '')}/install.sh | sudo bash -s -- ${all}`;
  // Hosts where the user has Docker access (docker group) but no sudo.
  const nosudo = { github: github.replace('| sudo bash', '| bash'), direct: direct.replace('| sudo bash', '| bash') };
  res.json({ github, direct, nosudo, tsKeySet: !!tsKey });
}));

// settings
const PUBLIC_SETTINGS = ['canonical_url', 'public_url', 'repo', 'repo_branch', 'agent_image', 'git_name', 'git_email', 'claude_extra_args', 'fleet_claude_md'];
const SECRET_SETTINGS = ['ts_authkey', 'github_token_sessions'];
const mask = (v) => (v ? `${v.slice(0, 8)}…${v.slice(-4)}` : '');
api.get('/settings', (req, res) => {
  const out = { ...settingsDefaults() };
  for (const k of PUBLIC_SETTINGS) if (db.get(k) !== null) out[k] = db.get(k);
  for (const k of SECRET_SETTINGS) out[k] = { set: !!db.get(k), preview: mask(db.get(k, '')) };
  res.json(out);
});
api.put('/settings', wrap((req, res) => {
  const body = req.body || {};
  for (const k of PUBLIC_SETTINGS) {
    if (k in body) db.set(k, String(body[k] ?? '').trim() || null);
  }
  for (const k of SECRET_SETTINGS) {
    if (k in body && body[k] !== undefined) db.set(k, String(body[k] ?? '').trim() || null);
  }
  fillGitIdentity().then(() => hub.broadcastConfig());
  db.event('info', null, `settings updated (${Object.keys(body).join(', ')})`);
  res.json({ ok: true });
}));
api.post('/password', wrap((req, res) => {
  const { current, next } = req.body || {};
  if (!verifyPassword(String(current || ''), db.get('admin_password'))) throw Object.assign(new Error('current password is wrong'), { status: 400 });
  if (String(next || '').length < 10) throw Object.assign(new Error('new password must be at least 10 characters'), { status: 400 });
  db.set('admin_password', hashPassword(String(next)));
  auth.revokeAll();
  const token = auth.issue(req.headers['user-agent']);
  res.setHeader('Set-Cookie', auth.cookie(token, SECURE_COOKIE));
  res.json({ ok: true });
}));

// Files that end up in each image (the agent also pulls the drive image when it starts).
const IMAGE_PATHS = {
  server: ['server/', 'install.sh', 'drive/mount-linux.sh'],
  agent: ['agent/', 'drive/'],
};

// ----- fleet drive -----
// The drive a client mounts is a node's "fleet" share (DFS root: the folder list; file traffic
// goes straight to each node). It is served by the node on the control plane's own machine,
// recognised by its Tailscale IP being the one the control plane is reached at.
function controlPlaneIps() {
  const ips = new Set();
  for (const u of [process.env.FLEET_PUBLIC_URL, db.get('public_url'), process.env.TAILSCALE_IP]) {
    try { if (u) ips.add(u.includes('://') ? new URL(u).hostname : u); } catch {}
  }
  return ips;
}
function driveInfo() {
  const nodes = hub.driveNodes();
  const ready = nodes.filter((n) => n.drive?.ip);
  const ips = controlPlaneIps();
  const home = nodes.find((n) => ips.has(n.tailscaleIp));
  // Otherwise the first node that joined the fleet whose drive is up.
  const byAge = [...ready].sort((a, b) => a.created - b.created);
  const root = (home?.drive?.ip ? home : null) || byAge.find((n) => n.drive.state === 'online') || byAge[0] || null;
  const password = db.get('drive_password', '');
  let commands = null;
  if (root) {
    const hosts = [...new Set([root.drive.ip, ...ready.map((n) => n.drive.ip)])];
    const base = (db.get('canonical_url') || settingsDefaults().public_url || '').replace(/\/$/, '');
    commands = {
      windows: `$p='${password}'; foreach ($h in ${hosts.map((h) => `'${h}'`).join(',')}) { cmdkey /add:$h /user:fleet /pass:$p | Out-Null }; net use W: \\\\${root.drive.ip}\\fleet /persistent:yes`,
      // Android file managers can't follow DFS links: they open the "nodes" share, which the
      // drive serves from real mounts of every node.
      android: { server: root.drive.ip, share: 'nodes', user: 'fleet', password },
      linux: `curl -fsSL ${base}/drive.sh | sudo bash -s -- --root ${root.drive.ip} --password '${password}' --nodes ${ready.map((n) => `${n.name}=${n.drive.ip}`).join(',')}`,
    };
  }
  return {
    root: root?.name || null,
    rootIsControlPlane: !!root && root === home,
    nodes: nodes.map((n) => ({ name: n.name, online: n.online, ...(n.drive || { state: 'off' }) })),
    passwordSet: !!password,
    commands,
  };
}
api.get('/drive', (req, res) => res.json(driveInfo()));
api.post('/drive/password', wrap((req, res) => {
  db.set('drive_password', crypto.randomBytes(18).toString('base64url').replace(/[-_]/g, 'x'));
  hub.broadcastConfig();
  db.event('warn', null, 'drive password changed; reconnect computers with the new command');
  res.json(driveInfo());
}));

// events
api.get('/events', (req, res) => {
  res.json(db.raw.prepare('SELECT * FROM events ORDER BY id DESC LIMIT ?').all(Math.min(1000, Number(req.query.limit) || 200)));
});

// ----- control plane self-update -----
const SERVER_DIR = process.env.FLEET_SERVER_DIR || '';
const BUILD = process.env.FLEET_BUILD_SHA || null;
const UPDATE_LOG = path.join(DATA_DIR, 'update.log');
const readUpdateLog = () => { try { return fs.readFileSync(UPDATE_LOG, 'utf8').trim().split('\n').slice(-15).join('\n'); } catch { return null; } };

// Finish a self-update that was started before this process restarted.
{
  const pending = db.get('server_update');
  if (pending) {
    const p = JSON.parse(pending);
    const ok = !!BUILD && BUILD !== p.from;
    db.set('server_update_result', JSON.stringify({ ok, from: p.from, to: BUILD, startedAt: p.startedAt, endedAt: Date.now(), log: ok ? null : readUpdateLog() }));
    db.set('server_update', null);
    db.event(ok ? 'info' : 'warn', null, ok ? `control plane updated ${(p.from || '?').slice(0, 7)} → ${BUILD.slice(0, 7)}` : 'control plane update did not change the build');
  }
}

async function serverUpdate(by) {
  if (!SERVER_DIR || !dockerAvailable()) throw Object.assign(new Error('self-update needs FLEET_SERVER_DIR and the Docker socket mounted into the server container'), { status: 409 });
  const helperImage = settingsDefaults().agent_image;
  db.set('server_update', JSON.stringify({ startedAt: Date.now(), from: BUILD, by }));
  db.set('server_update_result', null);
  db.event('warn', null, `control plane update started by ${by}; the UI reconnects in a minute`);
  hub.broadcast({ t: 'event', level: 'info', text: 'Control plane is updating; reconnecting shortly', ts: Date.now() });
  // Respond first; the helper waits a few seconds before replacing this container.
  let logStart = 0;
  try { logStart = fs.statSync(UPDATE_LOG).size; } catch {}
  // When the image didn't change, compose keeps this container running: finish here.
  const watch = setInterval(() => {
    let text = '';
    try { const b = fs.readFileSync(UPDATE_LOG); text = b.subarray(Math.min(logStart, b.length)).toString('utf8'); } catch {}
    const m = /exit=(\d+)/.exec(text);
    if (!m) return;
    clearInterval(watch);
    if (!db.get('server_update')) return;
    const code = Number(m[1]);
    db.set('server_update', null);
    db.set('server_update_result', JSON.stringify({ ok: code === 0, noop: code === 0, from: BUILD, to: BUILD, startedAt: Date.now(), endedAt: Date.now(), error: code === 0 ? null : `The update helper exited with code ${code}.`, log: code === 0 ? null : text.trim().split('\n').slice(-15).join('\n') }));
    db.event(code === 0 ? 'info' : 'warn', null, code === 0 ? 'control plane already on the latest build; nothing to update' : `control plane update failed (exit ${code})`);
    hub.broadcast({ t: 'event', level: code === 0 ? 'info' : 'warn', text: code === 0 ? 'Control plane is already on the latest build' : `Control plane update failed (exit ${code})`, ts: Date.now(), scope: 'server-update' });
  }, 3000);
  setTimeout(() => clearInterval(watch), 20 * 60_000).unref();
  setTimeout(() => composeUpdate({ dir: SERVER_DIR, helperImage, name: 'claude-fleet-server-updater', logFile: 'data/update.log' })
    .catch((e) => {
      db.set('server_update', null);
      db.set('server_update_result', JSON.stringify({ ok: false, from: BUILD, startedAt: Date.now(), endedAt: Date.now(), error: e.message }));
      db.event('error', null, `control plane update failed: ${e.message}`);
    }), 200);
  return 'update started';
}
hub.serverUpdate = serverUpdate;

const updates = createUpdates(db, log);

// Claude Code updates run here, not in the browser's request: an npm install can take longer than
// the reverse proxy keeps a request open. The UI starts them and watches `claude.job` in /updates.
const claudeJobs = new Map(); // nodeId -> { state: running|done|failed, startedAt, endedAt, version, error }
// jobs (submitted from sessions with `fleet job submit`; see jobs.js)
api.get('/jobs', (req, res) => res.json({ jobs: jobs.list(500), nodes: jobs.nodes() }));
api.use(runs.uiRouter());
api.post('/jobs/:id/cancel', wrap(async (req, res) => res.json(await jobs.cancel(req.params.id, 'web UI'))));

api.post('/claude/update', wrap(async (req, res) => {
  const ids = Array.isArray(req.body?.nodes) ? req.body.nodes.map(String) : [];
  const started = [];
  for (const id of ids) {
    const n = hub.snapshot().find((x) => x.id === id);
    if (!n || !n.online || claudeJobs.get(id)?.state === 'running') continue;
    claudeJobs.set(id, { state: 'running', startedAt: Date.now(), from: n.info?.claude?.version || null });
    started.push(n.name);
    hub.rpc(id, 'claude.update', {}, 300_000)
      .then((r) => claudeJobs.set(id, { ...claudeJobs.get(id), state: 'done', endedAt: Date.now(), version: r?.version || null }))
      .catch((e) => claudeJobs.set(id, { ...claudeJobs.get(id), state: 'failed', endedAt: Date.now(), error: String(e.message || e).split('\n').slice(-3).join(' ') }))
      .finally(() => { db.event(claudeJobs.get(id).state === 'done' ? 'info' : 'warn', id, `${n.name}: Claude Code ${claudeJobs.get(id).state === 'done' ? `updated to ${claudeJobs.get(id).version || 'latest'}` : `update failed: ${claudeJobs.get(id).error}`}`); });
  }
  res.json({ ok: true, started });
}));
api.get('/updates', wrap(async (req, res) => {
  const st = await updates.status(req.query.force === '1');
  const nodes = {};
  for (const n of hub.snapshot()) {
    const agent = await updates.behind(n.info?.build, IMAGE_PATHS.agent);
    const cv = n.info?.claude?.version;
    const job = claudeJobs.get(n.id);
    nodes[n.id] = { agent, claude: { version: cv, latest: st.claudeLatest, outdated: !!(cv && st.claudeLatest && semverLess(cv, st.claudeLatest)), job: job && (job.state === 'running' || Date.now() - job.endedAt < 10 * 60_000) ? job : null } };
  }
  res.json({
    latest: st.latest, claudeLatest: st.claudeLatest, checkedAt: st.checkedAt, error: st.error,
    server: await updates.behind(process.env.FLEET_BUILD_SHA, IMAGE_PATHS.server),
    nodes,
  });
}));
api.get('/server', (req, res) => res.json({
  version: VERSION, build: BUILD, startedAt: STARTED_AT,
  canUpdate: !!SERVER_DIR && dockerAvailable(), dir: SERVER_DIR || null,
  updating: db.get('server_update') ? JSON.parse(db.get('server_update')) : null,
  lastResult: db.get('server_update_result') ? JSON.parse(db.get('server_update_result')) : null,
}));
api.post('/nodes/:id/update', wrap(async (req, res) => res.json({ ok: true, update: await hub.startUpdate(req.params.id) })));
api.post('/server/update', wrap(async (req, res) => res.json({ ok: true, result: await serverUpdate('web/admin') })));

// ----- GitHub (uses the sessions' token) -----
async function gh(path) {
  const token = db.get('github_token_sessions');
  if (!token) throw Object.assign(new Error('Set a GitHub token in Settings first'), { status: 409 });
  const r = await fetch(`https://api.github.com${path}`, { headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json', 'user-agent': 'claude-fleet' } });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(`GitHub: ${j.message || r.status}`), { status: 502 });
  return j;
}
api.get('/github/info', wrap(async (req, res) => {
  const [me, orgs] = await Promise.all([gh('/user'), gh('/user/orgs?per_page=100').catch(() => [])]);
  res.json({ login: me.login, orgs: orgs.map((o) => o.login) });
}));
api.get('/github/repos', wrap(async (req, res) => {
  const pages = await Promise.all([1, 2, 3].map((p) => gh(`/user/repos?per_page=100&page=${p}&sort=pushed&affiliation=owner,collaborator,organization_member`).catch(() => [])));
  res.json(pages.flat().map((r) => ({ full_name: r.full_name, private: r.private, pushed_at: r.pushed_at, description: r.description })));
}));

// Default git author = the token's GitHub account, so sessions can commit right away.
async function fillGitIdentity() {
  if (!db.get('github_token_sessions') || (db.get('git_name') && db.get('git_email'))) return;
  try {
    const me = await gh('/user');
    if (!db.get('git_name')) db.set('git_name', me.name || me.login);
    if (!db.get('git_email')) db.set('git_email', `${me.id}+${me.login}@users.noreply.github.com`);
    hub.broadcastConfig();
  } catch (e) { log(`git identity lookup failed: ${e.message}`); }
}
fillGitIdentity();

app.use('/api', api);

// ----- static frontend -----
const nm = path.join(ROOT, 'node_modules');
app.use('/vendor/xterm', express.static(path.join(nm, '@xterm/xterm'), { maxAge: '7d' }));
app.use('/vendor/addon-fit', express.static(path.join(nm, '@xterm/addon-fit'), { maxAge: '7d' }));
app.use('/vendor/addon-web-links', express.static(path.join(nm, '@xterm/addon-web-links'), { maxAge: '7d' }));
app.use('/vendor/addon-webgl', express.static(path.join(nm, '@xterm/addon-webgl'), { maxAge: '7d' }));
app.use('/vendor/addon-unicode11', express.static(path.join(nm, '@xterm/addon-unicode11'), { maxAge: '7d' }));
app.use(express.static(path.join(ROOT, 'public'), { index: false, maxAge: 0 }));
app.get(/^\/(?!api|ws|vendor).*/, (req, res) => res.sendFile(path.join(ROOT, 'public', 'index.html')));

// ---------- websockets ----------
const server = http.createServer(app);
// Package uploads are tens of GB in one request: Node's default 5 min requestTimeout answered 408.
// Headers still have to arrive in time (headersTimeout); a body may take as long as it needs.
server.requestTimeout = 0;
const wssUi = new WebSocketServer({ noServer: true, maxPayload: 4 * 1024 * 1024 });
const wssAgent = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 * 1024, perMessageDeflate: true });

server.on('upgrade', (req, socket, head) => {
  const url = new URL(req.url, 'http://x');
  const reject = (code, text) => {
    socket.write(`HTTP/1.1 ${code} ${text}\r\nConnection: close\r\n\r\n`);
    socket.destroy();
  };
  if (url.pathname === '/ws/ui') {
    const canonical = db.get('canonical_url');
    if (canonical) { try { if (new URL(canonical).host !== req.headers.host) return reject(421, 'Misdirected Request'); } catch {} }
    if (!isAuthed(req)) return reject(401, 'Unauthorized');
    const origin = req.headers.origin;
    if (origin && new URL(origin).host !== req.headers.host) return reject(403, 'Forbidden');
    wssUi.handleUpgrade(req, socket, head, (ws) => hub.attachUi(ws));
  } else if (url.pathname === '/ws/agent') {
    const row = hub.authenticateAgent(req.headers.authorization);
    if (!row) return reject(401, 'Unauthorized');
    const remote = req.headers['x-forwarded-for'] || req.socket.remoteAddress;
    wssAgent.handleUpgrade(req, socket, head, (ws) => hub.attachAgent(ws, row, remote));
  } else {
    reject(404, 'Not Found');
  }
});

setInterval(() => hub.heartbeat(), 20_000).unref();

server.listen(PORT, HOST, () => log(`claude-fleet server ${VERSION} listening on ${HOST}:${PORT}, data in ${DATA_DIR}`));

const shutdown = () => { log('shutting down'); server.close(); db.raw.close(); process.exit(0); };
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
