import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import WebSocket from 'ws';
import pty from 'node-pty';
import { Sessions, TMUX } from './sessions.js';
import { Drive } from './drive.js';
import * as jobs from './jobs.js';
import { collect, gpuStats, tailscaleIp } from './metrics.js';
import { log, run, readJson, writeJsonAtomic, sleep } from './util.js';

const VERSION = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
const HOME = process.env.HOME || '/home/dev';
const WORKSPACE = path.resolve(process.env.FLEET_WORKSPACE || '/workspace');
const STATE_DIR = path.join(HOME, '.fleet');
const CRED_FILE = process.env.FLEET_CRED_FILE || '/etc/fleet/agent/credentials.json';
const SERVER = (process.env.FLEET_SERVER || '').replace(/\/$/, '');
const SOCK = path.join(STATE_DIR, 'agent.sock');
const REVOKED_FILE = path.join(path.dirname(CRED_FILE), 'revoked.json');

if (!SERVER) { console.error('FLEET_SERVER is not set'); process.exit(1); }
fs.mkdirSync(STATE_DIR, { recursive: true });

let config = readJson(path.join(STATE_DIR, 'config.json'), { nodeName: process.env.FLEET_NODE_NAME || os.hostname() });
let ws = null;
let connected = false;
const terms = new Map(); // ch -> pty
const pendingReq = new Map();

const send = (obj) => { if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(obj)); };

const sessions = new Sessions({
  home: HOME,
  workspace: WORKSPACE,
  stateDir: STATE_DIR,
  getConfig: () => config,
  onChange: (list) => send({ t: 'sessions', list }),
});

const drive = new Drive({
  getConfig: () => config,
  onStatus: (status) => send({ t: 'info', info: { drive: status } }),
});

// ---------- enrollment ----------
async function credentials() {
  const existing = readJson(CRED_FILE, null);
  if (existing?.nodeId && existing?.secret && existing.server === SERVER) return existing;
  const token = process.env.FLEET_ENROLL_TOKEN;
  if (!token) throw new Error(`no credentials in ${CRED_FILE} and FLEET_ENROLL_TOKEN is not set`);
  // A node removed in the web UI must not silently re-enroll with the token it was
  // installed with; re-running install.sh clears this marker.
  if (readJson(REVOKED_FILE, null)?.token === token) {
    throw Object.assign(new Error('this node was removed from the fleet; re-run the install command from the web UI to join again'), { fatal: true });
  }
  const res = await fetch(`${SERVER}/api/agent/enroll`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token, name: process.env.FLEET_NODE_NAME || os.hostname(), hostname: process.env.FLEET_HOST_HOSTNAME || os.hostname() }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(`enrollment failed: ${body.error || res.status}`), { fatal: res.status === 401 });
  const cred = { server: SERVER, nodeId: body.nodeId, secret: body.secret, name: body.name, enrolled: Date.now() };
  writeJsonAtomic(CRED_FILE, cred, 0o600);
  log(`enrolled as ${body.name} (${body.nodeId})`);
  return cred;
}

// ---------- static info ----------
async function claudeInfo() {
  const env = sessions.sessionEnv();
  const v = await run('claude', ['--version'], { allowFail: true, env, timeout: 20_000 });
  const a = await run('claude', ['auth', 'status', '--json'], { allowFail: true, env, timeout: 20_000, cwd: HOME });
  let auth = null;
  try { auth = JSON.parse(a.stdout); } catch {}
  return {
    version: v.stdout.trim().split(' ')[0] || null,
    loggedIn: !!auth?.loggedIn,
    email: auth?.email || null,
    org: auth?.orgName || null,
    plan: auth?.subscriptionType || null,
    authMethod: auth?.authMethod || null,
    expires: auth?.loginExpiresAt || null,
  };
}

async function hostInfo() {
  const gpus = await gpuStats();
  let osName = process.env.FLEET_HOST_OS || null;
  if (!osName) {
    try { osName = /PRETTY_NAME="([^"]+)"/.exec(fs.readFileSync('/etc/os-release', 'utf8'))[1]; } catch {}
  }
  return {
    hostname: process.env.FLEET_HOST_HOSTNAME || os.hostname(),
    os: osName,
    kernel: os.release(),
    arch: os.arch(),
    cpuModel: os.cpus()[0]?.model || null,
    cpus: os.cpus().length,
    memTotal: os.totalmem(),
    gpus: gpus.map((g) => ({ index: g.index, name: g.name, memTotal: g.memTotal, uuid: g.uuid })),
    agentVersion: VERSION,
    build: process.env.FLEET_BUILD_SHA || null,
    updateLog: (() => { try { return fs.readFileSync(path.join(process.env.FLEET_INSTALL_DIR || '/nonexistent', 'update.log'), 'utf8').trim().split('\n').slice(-12).join('\n'); } catch { return null; } })(),
    workspace: process.env.FLEET_HOST_WORKSPACE || WORKSPACE,
    tailscaleIp: tailscaleIp(),
    network: process.env.FLEET_NETWORK_MODE || null,
    jobs: 1, // runs fleet jobs (bin/fleet-runner, run URLs as paths); the server places jobs only here
    claude: await claudeInfo(),
    drive: drive.status,
  };
}

// ---------- config pushed by the server ----------
const shq = (v) => `'${String(v).replace(/'/g, `'\\''`)}'`;
async function applyConfig(c) {
  config = { ...config, ...c };
  writeJsonAtomic(path.join(STATE_DIR, 'config.json'), config, 0o600);
  const lines = ['# written by claude-fleet agent; do not edit'];
  if (config.githubToken) lines.push(`export GH_TOKEN=${shq(config.githubToken)}`, `export GITHUB_TOKEN=${shq(config.githubToken)}`);
  if (config.claudeArgs) lines.push(`export FLEET_CLAUDE_ARGS=${shq(config.claudeArgs)}`);
  lines.push(`export FLEET_NODE=${shq(config.nodeName || '')}`);
  fs.writeFileSync(path.join(STATE_DIR, 'env'), lines.join('\n') + '\n', { mode: 0o600 });

  // Folders created on the host (often by root) would otherwise trip git's ownership check.
  await run('git', ['config', '--global', '--replace-all', 'safe.directory', '*'], { allowFail: true });
  if (config.gitName) await run('git', ['config', '--global', 'user.name', config.gitName], { allowFail: true });
  if (config.gitEmail) await run('git', ['config', '--global', 'user.email', config.gitEmail], { allowFail: true });
  if (config.githubToken) {
    await run('git', ['config', '--global', '--replace-all', 'credential.https://github.com.helper', ''], { allowFail: true });
    await run('git', ['config', '--global', '--add', 'credential.https://github.com.helper', '!/usr/bin/gh auth git-credential'], { allowFail: true });
  }
  writeManagedClaudeMd();
  drive.reconcile();
}

// Every session runs with permissions bypassed, including sessions spawned from claude.ai.
function ensureClaudeSettings() {
  const file = path.join(HOME, '.claude', 'settings.json');
  const s = readJson(file, {});
  const want = { ...s, skipDangerousModePermissionPrompt: true, permissions: { ...(s.permissions || {}), defaultMode: 'bypassPermissions' } };
  if (JSON.stringify(want) !== JSON.stringify(s)) writeJsonAtomic(file, want, 0o644);
}

function writeManagedClaudeMd() {
  ensureClaudeSettings();
  const body = `# Claude Fleet worker

You are running inside a claude-fleet worker container on node **${config.nodeName}**.

- Your project folder is your current directory, under \`/workspace\`. Other sessions on this node work in sibling folders.
- Permissions are bypassed on purpose: this container is a disposable sandbox. You have passwordless \`sudo\`, so install whatever you need (\`sudo apt-get install -y ...\`, \`pip\`, \`uv\`, \`npm\`).
- GPUs on this node (if any) are available directly; check with \`nvidia-smi\`.
- Files outside \`/workspace\` and \`$HOME\` are reset when the container image is updated; keep anything that matters in your project folder.

## Host Docker
The host's Docker daemon is available (\`docker\`, \`docker compose\`, \`docker buildx\`). Containers you start run on the host, next to this one.
- Bind mounts are resolved on the host. Your workspace is also mounted at its host path, **${process.env.FLEET_HOST_WORKSPACE || '/workspace'}**, so use that path for \`-v\`: e.g. \`docker run -v "${process.env.FLEET_HOST_WORKSPACE || '/workspace'}/<project>:/app" ...\` (\`/workspace\` does not exist on the host).
- Don't stop or remove \`claude-fleet-agent\`${process.env.FLEET_NETWORK_MODE === 'sidecar' ? ' or `claude-fleet-tailscale`' : ''}: every session on this node runs inside it. Run \`fleet update\` to update it safely.
- \`claude-fleet-drive\` shares this node's workspace as the fleet drive (SMB on the tailnet, mounted by the user's own computers). Leave it running; the agent manages it.
- Other containers on this host may belong to other people or services. Leave them alone unless asked.

## GitHub
\`gh\` and \`git\` are signed in to GitHub (\`GH_TOKEN\` is set${config.githubToken ? '' : ' once an admin adds a token in Settings'}). Project folders are normally GitHub repos:
- Commit in small, meaningful steps and **push to origin regularly** so work is never only on this machine.
- Create repos with \`gh repo create <owner>/<name> --private|--public\`, open PRs with \`gh pr create\`.
- Never commit secrets (tokens, keys, .env files).

## Updating the fleet itself
- \`fleet update\` updates this node's agent (every session here restarts and resumes).
- \`fleet server-update\` updates the central control plane (web UI) from its GitHub image.

## Other sessions
Every session in the fleet, on this node and on the others, runs Claude Code with Remote Control, so Claude Code's own cross-session messaging reaches all of them: \`ListAgents\` shows who is there and whether they are busy, \`SendMessage\` talks to them. A session is listed and addressed as \`<project folder> (<node>)\`, e.g. \`api (gpu1)\`; copy the name from \`ListAgents\`.
${config.claudeMd ? `\n## Fleet-wide instructions\n${config.claudeMd}\n` : ''}`;
  try {
    fs.mkdirSync('/etc/claude-code', { recursive: true });
    fs.writeFileSync('/etc/claude-code/CLAUDE.md', body);
  } catch (e) { log(`could not write managed CLAUDE.md: ${e.message}`); }
}

// ---------- terminals ----------
async function ensureAux(name, cmd, cwd) {
  const has = await run('tmux', [...TMUX, 'has-session', '-t', `=${name}`], { allowFail: true });
  if (has.code === 0) return;
  await run('tmux', [...TMUX, 'new-session', '-d', '-s', name, '-c', cwd, '-x', '200', '-y', '50', ...cmd]);
}

async function openTerm(ch, target, cols, rows) {
  cols = Math.max(20, Math.min(500, Number(cols) || 120));
  rows = Math.max(5, Math.min(200, Number(rows) || 30));
  let tmuxTarget;
  if (target?.type === 'session') {
    const s = sessions.get(target.name);
    if (!s) throw new Error(`no session ${target.name}`);
    await sessions.refresh();
    if (!sessions.live.has(s.name)) await sessions.start(s.name);
    tmuxTarget = s.name;
  } else if (target?.type === 'shell') {
    await ensureAux('_shell', ['bash', '-l'], WORKSPACE);
    tmuxTarget = '_shell';
  } else if (target?.type === 'login') {
    await run('tmux', [...TMUX, 'kill-session', '-t', '=_login'], { allowFail: true });
    await ensureAux('_login', ['bash', '-lc', 'claude auth login --claudeai; echo; claude auth status --text; echo; echo "[fleet] You can close this window."; sleep 600'], HOME);
    tmuxTarget = '_login';
  } else {
    throw new Error('unknown terminal target');
  }
  const p = pty.spawn('tmux', [...TMUX, 'attach-session', '-t', `=${tmuxTarget}`], {
    name: 'xterm-256color', cols, rows, cwd: HOME,
    env: { ...process.env, TERM: 'xterm-256color', COLORTERM: 'truecolor', LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8' },
  });
  terms.set(ch, p);
  // Coalesce small chunks so a busy TUI doesn't produce thousands of frames per second.
  let buf = '';
  let timer = null;
  const flush = () => { timer = null; if (buf) { send({ t: 'term_data', ch, d: buf }); buf = ''; } };
  p.onData((d) => {
    buf += d;
    if (buf.length > 65536) { clearTimeout(timer); flush(); } else if (!timer) timer = setTimeout(flush, 8);
  });
  p.onExit(({ exitCode }) => {
    flush();
    terms.delete(ch);
    send({ t: 'term_exit', ch, code: exitCode });
    if (target?.type === 'login') refreshInfo().catch(() => {});
  });
}

function closeTerm(ch) {
  const p = terms.get(ch);
  if (p) { terms.delete(ch); try { p.kill(); } catch {} }
}

// ---------- RPC from the server ----------
const handlers = {
  'session.create': (p) => sessions.create(p),
  'session.start': (p) => sessions.start(p.name),
  'session.stop': (p) => sessions.stop(p.name),
  'session.restart': (p) => sessions.restart(p.name),
  'session.remove': (p) => sessions.remove(p.name),
  'session.delete': (p) => sessions.deleteSession(p.name, { force: !!p.force }),
  'session.update': (p) => sessions.update(p.name, p),
  'workspace.list': () => sessions.workspaceList(),
  'workspace.delete': (p) => sessions.deleteFolder(p.folder, { history: !!p.history }),
  'claude.status': async () => { const c = await claudeInfo(); send({ t: 'info', info: { claude: c } }); return c; },
  'claude.logout': async () => { await run('claude', ['auth', 'logout'], { allowFail: true }); return refreshInfo(); },
  'claude.update': async () => {
    // The native package download is sometimes cut off ("not found in full"): try twice.
    let r;
    for (let i = 0; i < 2; i++) {
      r = await run('sudo', ['-n', 'npm', 'install', '-g', '@anthropic-ai/claude-code@latest'], { allowFail: true, timeout: 140_000 });
      if (r.code === 0) break;
    }
    const info = await refreshInfo();
    if (r.code !== 0) throw new Error(r.stderr.split('\n').slice(-5).join('\n'));
    const version = info?.claude?.version || (await claudeInfo()).version;
    if (version) writeJsonAtomic(CLAUDE_PIN, { version, at: Date.now() }, 0o644);
    return { version };
  },
  'job.start': (p) => jobs.startJob(p).then((r) => { reportJobs(); return r; }),
  'job.stop': (p) => jobs.stopJob(p).then((r) => { reportJobs(); return r; }),
  'job.remove': (p) => jobs.removeJob(p),
  'node.refresh': () => refreshInfo(),
  'node.update': () => selfUpdate(),
  'claude.login.start': () => loginStart(),
  'claude.login.submit': (p) => loginSubmit(String(p.code || '')),
};

// ---------- self-update ----------
// The agent can't recreate its own container from inside it (the process doing
// the work would be killed mid-way), so a short-lived helper container runs
// `docker compose pull && up -d` in the install dir on the host.
// Job runners on this node, for the control plane (it decides when a job ended).
async function reportJobs() {
  if (!connected) return;
  const list = await jobs.listJobs().catch(() => null);
  if (list) send({ t: 'jobs', list });
}

async function selfUpdate({ force = false } = {}) {
  // An update can recreate the Tailscale sidecar that job runners share the network of.
  const busy = force ? [] : await jobs.runningJobs().catch(() => []);
  if (busy.length) throw new Error(`job ${busy.map((j) => j.id).join(', ')} is running on this node; an update would cut it off (fleet update --force to update anyway)`);
  const base = process.env.FLEET_INSTALL_DIR;
  const image = process.env.FLEET_IMAGE;
  if (!base || !image) throw new Error('this node was installed without self-update support; re-run install.sh');
  if (!fs.existsSync('/var/run/docker.sock')) throw new Error('host Docker is not available in this container');
  await run('docker', ['rm', '-f', 'claude-fleet-updater'], { allowFail: true });
  const logPath = path.join(base, 'update.log');
  let logStart = 0;
  try { logStart = fs.statSync(logPath).size; } catch {}
  const script = 'sleep 3; { date; docker compose pull && docker compose up -d --remove-orphans && docker image prune -f; echo "exit=$?"; } >> update.log 2>&1';
  await run('docker', ['run', '-d', '--rm', '--name', 'claude-fleet-updater', '--entrypoint', 'sh',
    '-v', '/var/run/docker.sock:/var/run/docker.sock', '-v', `${base}:${base}`, '-w', base, image, '-c', script], { timeout: 60_000 });
  send({ t: 'event', level: 'info', text: `${config.nodeName}: updating agent (pulling ${image}); sessions restart in a moment` });
  // If the image didn't change, compose leaves this container running, so report
  // the helper's outcome ourselves. (If we get recreated, the new agent's hello does.)
  watchHelperLog(logPath, logStart).then((r) => { if (r) send({ t: 'update_result', code: r.code, log: r.log }); });
  return 'update started';
}

async function watchHelperLog(file, start, timeoutMs = 20 * 60_000) {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    await sleep(3000);
    try {
      const buf = fs.readFileSync(file);
      const text = buf.subarray(Math.min(start, buf.length)).toString('utf8');
      const m = /exit=(\d+)/.exec(text);
      if (m) return { code: Number(m[1]), log: text.trim().split('\n').slice(-12).join('\n') };
    } catch {}
  }
  return null;
}

// ---------- Claude sign-in without a terminal (works on phones) ----------
// `claude auth login` prints an OAuth URL and waits for the code. Every attempt
// has its own code, so a failed or stale code means starting a new attempt.
const LOGIN = '_login';
const capLogin = async () => {
  const r = await run('tmux', [...TMUX, 'capture-pane', '-p', '-J', '-t', `=${LOGIN}:`, '-S', '-200'], { allowFail: true });
  return r.code === 0 ? r.stdout : null;
};

async function loginStart() {
  await run('tmux', [...TMUX, 'kill-session', '-t', `=${LOGIN}`], { allowFail: true });
  await run('tmux', [...TMUX, 'new-session', '-d', '-s', LOGIN, '-c', HOME, '-x', '500', '-y', '50',
    'bash', '-lc', 'claude auth login --claudeai; echo "[fleet-login-exit:$?]"; sleep 1800']);
  for (let i = 0; i < 40; i++) {
    await sleep(500);
    const out = await capLogin();
    const m = out && out.match(/https:\/\/\S+oauth\/authorize\S*/);
    if (m) return { url: m[0] };
    if (out && /fleet-login-exit:/.test(out)) throw new Error(out.trim().split('\n').slice(-3).join(' '));
  }
  throw new Error('claude auth login did not print a sign-in link');
}

async function loginSubmit(code) {
  code = code.trim();
  if (!code) throw new Error('Paste the code from the sign-in page');
  const before = await capLogin();
  if (!before || /fleet-login-exit:/.test(before) || !/Paste code here/i.test(before)) {
    throw Object.assign(new Error('This sign-in attempt has ended. Start a new one and use the new link.'), { restart: true });
  }
  await run('tmux', [...TMUX, 'send-keys', '-t', `=${LOGIN}:`, '-l', code]);
  await sleep(200);
  await run('tmux', [...TMUX, 'send-keys', '-t', `=${LOGIN}:`, 'Enter']);
  for (let i = 0; i < 60; i++) {
    await sleep(500);
    const out = (await capLogin()) || '';
    const tail = out.slice(before.length > 50 ? out.indexOf('Paste code here') : 0);
    if (/fleet-login-exit:0/.test(tail)) {
      const info = await refreshInfo();
      return { loggedIn: true, email: info.claude.email };
    }
    const fail = /Couldn't log in[^\n]*/.exec(tail) || (/fleet-login-exit:[1-9]/.test(tail) && /\n([^\n]+)\n[^\n]*fleet-login-exit/.exec(tail));
    if (fail) throw new Error((fail[1] || fail[0]).replace(/^Couldn't log in:\s*/, '').trim());
  }
  throw new Error('Timed out waiting for Claude to accept the code');
}

async function refreshInfo() {
  const info = await hostInfo();
  send({ t: 'info', info });
  return info;
}

async function onMessage(msg) {
  switch (msg.t) {
    case 'config':
      await applyConfig(msg.config || {});
      break;
    case 'rpc': {
      const h = handlers[msg.method];
      try {
        if (!h) throw new Error(`unknown method ${msg.method}`);
        const result = await h(msg.params || {});
        send({ t: 'rpc_res', id: msg.id, ok: true, result });
      } catch (e) {
        send({ t: 'rpc_res', id: msg.id, ok: false, error: e.message });
      }
      break;
    }
    case 'res': {
      const p = pendingReq.get(msg.id);
      if (p) { pendingReq.delete(msg.id); msg.ok ? p.resolve(msg.result) : p.reject(new Error(msg.error)); }
      break;
    }
    case 'term_open':
      openTerm(msg.ch, msg.target, msg.cols, msg.rows).catch((e) => {
        send({ t: 'term_data', ch: msg.ch, d: `\r\n\x1b[31m[fleet] ${e.message}\x1b[0m\r\n` });
        send({ t: 'term_exit', ch: msg.ch, reason: e.message });
      });
      break;
    case 'term_in': terms.get(msg.ch)?.write(msg.d); break;
    case 'term_resize': {
      const p = terms.get(msg.ch);
      if (p) try { p.resize(Math.max(20, Math.min(500, msg.cols | 0)), Math.max(5, Math.min(200, msg.rows | 0))); } catch {}
      break;
    }
    case 'term_pause': terms.get(msg.ch)?.pause(); break;
    case 'term_resume': terms.get(msg.ch)?.resume(); break;
    case 'term_close': closeTerm(msg.ch); break;
    case 'revoked':
      log(`server revoked this node: ${msg.reason}`);
      try { fs.unlinkSync(CRED_FILE); } catch {}
      try { writeJsonAtomic(REVOKED_FILE, { token: process.env.FLEET_ENROLL_TOKEN || null, at: Date.now(), reason: msg.reason }, 0o600); } catch {}
      break;
  }
}

function request(method, params, timeout = 30_000) {
  if (!connected) return Promise.reject(new Error('not connected to the fleet server'));
  const id = Math.random().toString(36).slice(2);
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => { pendingReq.delete(id); reject(new Error('timeout')); }, timeout);
    pendingReq.set(id, { resolve: (v) => { clearTimeout(t); resolve(v); }, reject: (e) => { clearTimeout(t); reject(e); } });
    send({ t: 'req', id, method, params });
  });
}

// ---------- connection loop ----------
async function connectLoop() {
  let backoff = 1000;
  for (;;) {
    let cred;
    try {
      cred = await credentials();
    } catch (e) {
      log(e.message);
      await sleep(e.fatal ? 60_000 : Math.min(backoff *= 2, 30_000));
      continue;
    }
    const url = SERVER.replace(/^http/, 'ws') + '/ws/agent';
    await new Promise((resolve) => {
      const sock = new WebSocket(url, { headers: { authorization: `Bearer ${cred.nodeId}:${cred.secret}` }, perMessageDeflate: true, handshakeTimeout: 15_000 });
      ws = sock;
      let alive = true;
      const ping = setInterval(() => {
        if (!alive) { sock.terminate(); return; }
        alive = false;
        try { sock.ping(); } catch {}
      }, 25_000);
      sock.on('pong', () => { alive = true; });
      sock.on('ping', () => { alive = true; });
      sock.on('open', async () => {
        connected = true;
        backoff = 1000;
        log(`connected to ${SERVER} as ${cred.name}`);
        try {
          send({ t: 'hello', info: await hostInfo() });
          await sessions.refresh();
          sessions.report(true);
        } catch (e) { log(`hello failed: ${e.message}`); }
      });
      sock.on('message', (data) => {
        let msg;
        try { msg = JSON.parse(data.toString()); } catch { return; }
        onMessage(msg).catch((e) => log(`message error: ${e.message}`));
      });
      sock.on('unexpected-response', (req, res) => {
        log(`server refused connection: HTTP ${res.statusCode}`);
        if (res.statusCode === 401) { try { fs.unlinkSync(CRED_FILE); } catch {} }
      });
      sock.on('error', (e) => log(`ws error: ${e.message}`));
      sock.on('close', (code) => {
        clearInterval(ping);
        if (connected) log(`disconnected (${code})`);
        connected = false;
        ws = null;
        for (const ch of [...terms.keys()]) closeTerm(ch);
        resolve();
      });
    });
    await sleep(Math.min(backoff *= 2, 30_000));
  }
}

// ---------- local API for the `fleet` CLI ----------
function startLocalApi() {
  try { fs.unlinkSync(SOCK); } catch {}
  const server = http.createServer(async (req, res) => {
    const reply = (code, obj) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
    try {
      let body = '';
      for await (const c of req) body += c;
      const p = body ? JSON.parse(body) : {};
      if (req.url === '/update') return reply(200, { result: await selfUpdate({ force: !!p.force }) });
      if (req.url === '/job') return reply(200, { result: await request('fleet.job', { ...p, from: p.from || 'shell' }, 60_000) });
      if (req.url === '/server-update') return reply(200, { result: await request('fleet.serverUpdate', { from: p.from || 'shell' }) });
      if (req.url === '/session') {
        const params = { action: p.action, node: p.node || null, args: p.args || {}, from: p.from || 'shell' };
        return reply(200, { result: await request('fleet.session', params, p.action === 'create' || p.action === 'delete' ? 310_000 : 40_000) });
      }
      reply(404, { error: 'not found' });
    } catch (e) {
      reply(500, { error: e.message });
    }
  });
  server.listen(SOCK, () => fs.chmodSync(SOCK, 0o600));
}

// Claude Code updated from the UI lives in the container's /usr/local, so recreating the container
// (agent update) brings back the image's version. Reinstall the version the user last chose when the
// image's is older, before sessions start.
const CLAUDE_PIN = path.join(STATE_DIR, 'claude-version.json');
const verLess = (a, b) => {
  const pa = String(a).split('.').map(Number);
  const pb = String(b).split('.').map(Number);
  for (let i = 0; i < 3; i++) if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) < (pb[i] || 0);
  return false;
};
async function restoreClaude() {
  const want = readJson(CLAUDE_PIN, null)?.version;
  if (!want || !/^\d+\.\d+\.\d+/.test(want)) return;
  const v = await run('claude', ['--version'], { allowFail: true, timeout: 20_000 });
  const have = v.stdout.trim().split(' ')[0];
  if (have && !verLess(have, want)) return;
  log(`claude: image has ${have || 'none'}, reinstalling ${want} (updated from the UI earlier)`);
  const r = await run('sudo', ['-n', 'npm', 'install', '-g', `@anthropic-ai/claude-code@${want}`], { allowFail: true, timeout: 280_000 });
  if (r.code !== 0) log(`claude: reinstall failed: ${r.stderr.trim().split('\n').slice(-2).join(' ')}`);
}

// ---------- main ----------
async function main() {
  log(`claude-fleet agent ${VERSION}; server ${SERVER}; workspace ${WORKSPACE}`);
  fs.mkdirSync(WORKSPACE, { recursive: true });
  await applyConfig({});
  startLocalApi();
  await restoreClaude().catch((e) => log(`claude restore: ${e.message}`));
  await sessions.reconcile().catch((e) => log(`reconcile: ${e.message}`));
  connectLoop();

  setInterval(async () => {
    if (!connected) return;
    try { send({ t: 'metrics', m: await collect(WORKSPACE) }); } catch (e) { log(`metrics: ${e.message}`); }
  }, 5000);
  setInterval(async () => {
    try { await sessions.refresh(); await sessions.scanStates(); sessions.report(); } catch {}
  }, 3000);
  setInterval(() => { sessions.reconcile().catch(() => {}); }, 15_000);
  setInterval(() => { drive.reconcile(); }, 30_000);
  setInterval(() => { reportJobs().catch(() => {}); }, 10_000);
  const sweep = () => jobs.sweep().then((r) => { if (r.containers || r.images) log(`removed leftovers of interrupted runs: containers=${r.containers} images=${r.images}`); }).catch(() => {});
  sweep();
  setInterval(sweep, 10 * 60_000);
  setInterval(() => { sessions.scanRemoteUrls().then(() => sessions.report()).catch(() => {}); }, 10_000);
  setInterval(() => { if (connected) refreshInfo().catch(() => {}); }, 10 * 60_000);
}

process.on('SIGTERM', () => { log('agent stopping (tmux sessions keep running until the container stops)'); process.exit(0); });
main();
