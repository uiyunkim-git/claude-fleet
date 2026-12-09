// Claude Code sessions live in a dedicated tmux server (-L fleet). Each session
// is one project folder under the workspace, launched by `fleet-session`, which
// runs claude with bypassed permissions + Remote Control and resumes (--continue)
// the folder's last conversation.
import fs from 'node:fs';
import path from 'node:path';
import { run, readJson, writeJsonAtomic, log, claudeProjectDir } from './util.js';

export const TMUX = ['-L', 'fleet', '-f', '/etc/fleet/tmux.conf'];
const NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,47}$/;
const RESERVED = /^_/;

export class Sessions {
  constructor({ home, workspace, stateDir, getConfig, onChange }) {
    this.home = home;
    this.workspace = workspace;
    this.file = path.join(stateDir, 'sessions.json');
    this.getConfig = getConfig;
    this.onChange = onChange;
    this.registry = readJson(this.file, []);
    // The Remote Control title each session was last given ("<name> (<node>)"), per session.
    this.titlesFile = path.join(stateDir, 'titles.json');
    this.titles = readJson(this.titlesFile, {});
    this.live = new Map(); // name -> tmux info
    this.rcUrls = new Map();
    this.states = new Map(); // name -> 'working' | 'waiting' | 'idle', as Claude Code reports it
    this.lastReport = '';
    this.busy = new Set();
  }

  save() { writeJsonAtomic(this.file, this.registry, 0o644); }
  get(name) { return this.registry.find((s) => s.name === name); }
  // What other sessions see in ListAgents and address with SendMessage: the name plus its node,
  // so the origin is visible everywhere. fleet-session passes the same string to --remote-control
  // and --name.
  title(name) { const node = this.getConfig().nodeName; return node ? `${name} (${node})` : name; }

  tmux(args, opts) { return run('tmux', [...TMUX, ...args], opts); }

  folderPath(folder) {
    const p = path.resolve(this.workspace, folder);
    if (p !== this.workspace && !p.startsWith(this.workspace + path.sep)) throw new Error('folder must be inside the workspace');
    return p;
  }

  // ---------- inspection ----------

  async refresh() {
    const r = await this.tmux(['list-sessions', '-F', '#{session_name}\t#{session_created}\t#{session_activity}\t#{session_attached}\t#{pane_pid}\t#{pane_current_command}\t#{pane_dead}'], { allowFail: true });
    const live = new Map();
    if (r.code === 0) {
      for (const line of r.stdout.trim().split('\n').filter(Boolean)) {
        const [name, created, activity, attached, pid, cmd, dead] = line.split('\t');
        live.set(name, { created: Number(created) * 1000, activity: Number(activity) * 1000, attached: Number(attached), pid: Number(pid), cmd, dead: dead === '1' });
      }
    }
    this.live = live;
    return live;
  }

  list() {
    const now = Date.now();
    return this.registry.map((s) => {
      const l = this.live.get(s.name);
      let state = 'stopped';
      if (l) state = this.states.get(s.name) || 'idle';
      if (this.busy.has(s.name)) state = 'starting';
      return {
        name: s.name,
        folder: s.folder,
        desired: s.desired,
        created: s.created,
        running: !!l,
        state,
        viewers: l?.attached || 0,
        lastActivity: l?.activity || s.lastActivity || null,
        startedAt: l?.created || null,
        remoteUrl: this.rcUrls.get(s.name) || null,
        model: s.model || null,
        github: s.github || null,
      };
    });
  }

  report(force = false) {
    const list = this.list();
    const key = JSON.stringify(list.map((s) => [s.name, s.state, s.viewers, s.remoteUrl, s.desired, s.running]));
    if (force || key !== this.lastReport) {
      this.lastReport = key;
      this.onChange(list);
    }
  }

  // ---------- lifecycle ----------

  async create({ name, folder, git, github, start = true, model, createdBy }) {
    name = String(name || '').trim();
    if (!NAME_RE.test(name) || RESERVED.test(name)) throw new Error('name: letters, digits, . _ - (max 48, not starting with _)');
    if (this.get(name)) throw new Error(`session ${name} already exists`);
    folder = String(folder || name).trim().replace(/^\/+|\/+$/g, '');
    const dir = this.folderPath(folder);
    // Whether this session brings its own folder (so `fleet rm` may delete it with the session).
    const ownsFolder = !fs.existsSync(dir) || fs.readdirSync(dir).length === 0;
    let repo = null;
    if (github?.mode === 'new') {
      repo = await this.createGithubRepo(name, dir, github);
    } else if (git) {
      git = String(git).trim();
      // owner/repo shorthand means GitHub
      const short = /^([\w.-]+)\/([\w.-]+?)(\.git)?$/.exec(git);
      if (short) { repo = `${short[1]}/${short[2]}`; git = `https://github.com/${repo}.git`; }
      const exists = fs.existsSync(dir) && fs.readdirSync(dir).length > 0;
      if (exists) throw new Error(`folder ${folder} already exists and is not empty; cannot clone into it`);
      fs.mkdirSync(path.dirname(dir), { recursive: true });
      const r = await run('git', ['clone', '--', git, dir], { timeout: 280_000, env: this.sessionEnv(), allowFail: true });
      if (r.code !== 0) throw new Error(`git clone failed: ${r.stderr.trim().split('\n').slice(-2).join(' ')}`);
    } else {
      fs.mkdirSync(dir, { recursive: true });
    }
    this.registry.push({ name, folder, desired: start ? 'running' : 'stopped', created: Date.now(), model: model || null, github: repo, createdBy: createdBy || null, ownsFolder });
    this.save();
    if (start) await this.start(name);
    this.report(true);
    return this.list().find((s) => s.name === name);
  }

  // Create a GitHub repository for a new project folder and push an initial commit.
  async createGithubRepo(name, dir, { visibility = 'private', owner } = {}) {
    const env = this.sessionEnv();
    if (!env.GH_TOKEN) throw new Error('No GitHub token is configured for sessions (Settings → GitHub token for sessions)');
    if (fs.existsSync(dir) && fs.readdirSync(dir).length > 0) throw new Error(`/workspace/${path.basename(dir)} already exists and is not empty`);
    if (!owner) owner = (await run('gh', ['api', 'user', '--jq', '.login'], { env })).stdout.trim();
    const repo = `${owner}/${name}`;
    const exists = await run('gh', ['repo', 'view', repo, '--json', 'name'], { env, allowFail: true });
    if (exists.code === 0) throw new Error(`github.com/${repo} already exists; use "Clone from GitHub" instead`);
    const vis = visibility === 'public' ? '--public' : '--private';
    const c = await run('gh', ['repo', 'create', repo, vis, '--description', `${name} (claude-fleet workspace)`], { env, allowFail: true, timeout: 60_000 });
    if (c.code !== 0) throw new Error(`gh repo create failed: ${c.stderr.trim()}`);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'README.md'), `# ${name}\n`);
    const g = (...args) => run('git', args, { cwd: dir, env, timeout: 120_000 });
    await g('init', '-q', '-b', 'main');
    await g('add', '-A');
    await g('commit', '-q', '-m', 'Initial commit');
    await g('remote', 'add', 'origin', `https://github.com/${repo}.git`);
    await g('push', '-q', '-u', 'origin', 'main');
    log(`created github.com/${repo} (${visibility}) for ${name}`);
    return repo;
  }

  update(name, patch) {
    const s = this.get(name);
    if (!s) throw new Error(`no session ${name}`);
    if ('model' in patch) s.model = patch.model || null;
    this.save();
    this.report(true);
    return true;
  }

  sessionEnv() {
    const env = { ...process.env };
    const file = path.join(this.home, '.fleet', 'env');
    try {
      for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
        const m = /^export\s+([A-Z_][A-Z0-9_]*)=(.*)$/.exec(line);
        if (m) env[m[1]] = m[2].replace(/^'|'$/g, '').replace(/'\\''/g, "'");
      }
    } catch {}
    return env;
  }

  async start(name) {
    const s = this.get(name);
    if (!s) throw new Error(`no session ${name}`);
    s.desired = 'running';
    this.save();
    await this.refresh();
    if (this.live.has(name)) return true;
    const dir = this.folderPath(s.folder);
    fs.mkdirSync(dir, { recursive: true });
    this.trustFolder(dir);
    const cfg = this.getConfig();
    this.busy.add(name);
    try {
      await this.tmux([
        'new-session', '-d', '-s', name, '-c', dir, '-x', '220', '-y', '50',
        '-e', `FLEET_SESSION=${name}`,
        '-e', `FLEET_NODE=${cfg.nodeName || ''}`,
        '-e', `FLEET_MODEL=${s.model || ''}`,
        '/usr/local/bin/fleet-session',
      ]);
    } finally {
      setTimeout(() => { this.busy.delete(name); this.report(); }, 2500);
    }
    log(`started session ${name} in ${dir}`);
    await this.refresh();
    this.report(true);
    this.guardStartup(name).then(() => this.ensureTitle(name)).catch(() => {});
    return true;
  }

  // A session resumed with --continue keeps the Remote Control title it had before, whatever
  // --remote-control says; only /rename changes it (and that persists). So when the title we
  // want differs from the one we last set, type /rename once Claude is ready.
  async ensureTitle(name) {
    const want = this.title(name);
    if (this.titles[name] === want) return;
    const t = `=${name}:`;
    for (let i = 0; i < 24; i++) {
      const r = await this.tmux(['capture-pane', '-p', '-J', '-t', t], { allowFail: true });
      if (r.code !== 0) return;
      if (/bypass permissions on/i.test(r.stdout) && !/Enter to confirm/.test(r.stdout)) {
        await this.tmux(['send-keys', '-t', t, '-l', `/rename ${want}`], { allowFail: true });
        await new Promise((res) => setTimeout(res, 500));
        await this.tmux(['send-keys', '-t', t, 'Enter'], { allowFail: true });
        await new Promise((res) => setTimeout(res, 600));
        await this.tmux(['send-keys', '-t', t, 'Enter'], { allowFail: true });
        await new Promise((res) => setTimeout(res, 2500));
        const after = await this.tmux(['capture-pane', '-p', '-J', '-t', t, '-S', '-40'], { allowFail: true });
        if (after.stdout.includes(`Session renamed to: ${want}`)) {
          this.titles[name] = want;
          writeJsonAtomic(this.titlesFile, this.titles, 0o644);
          log(`renamed session ${name} to "${want}"`);
        } else log(`could not confirm /rename in ${name}`);
        return;
      }
      await new Promise((res) => setTimeout(res, 5000));
    }
  }

  // Claude Code adds one-off startup dialogs ("try the new renderer?", "make auto
  // mode the default?") that would leave an unattended session waiting forever.
  // For the first minute after a start, answer any such dialog with Esc ("not now").
  // The bypass-permissions confirmation is excluded: Esc there would exit claude.
  async guardStartup(name) {
    let presses = 0;
    for (let t = 0; t < 60_000 && presses < 5; t += 2500) {
      await new Promise((r) => setTimeout(r, 2500));
      const r = await this.tmux(['capture-pane', '-p', '-J', '-t', `=${name}:`], { allowFail: true });
      if (r.code !== 0) return;
      const screen = r.stdout;
      if (!/Enter to confirm\s*·\s*Esc to \w+/.test(screen)) continue;
      if (/Bypass Permissions mode|trust (this|the files)|Paste code here/i.test(screen)) continue;
      presses++;
      log(`dismissing startup dialog in ${name}: ${screen.split('\n').map((l) => l.trim()).find((l) => /\?$/.test(l)) || '(unknown)'}`);
      await this.tmux(['send-keys', '-t', `=${name}:`, 'Escape'], { allowFail: true });
    }
  }

  async stop(name, { keepDesired = false } = {}) {
    const s = this.get(name);
    if (!s) throw new Error(`no session ${name}`);
    if (!keepDesired) { s.desired = 'stopped'; s.lastActivity = this.live.get(name)?.activity || s.lastActivity; this.save(); }
    await this.tmux(['kill-session', '-t', `=${name}`], { allowFail: true });
    this.rcUrls.delete(name);
    await this.refresh();
    this.report(true);
    return true;
  }

  async restart(name) {
    await this.stop(name, { keepDesired: true });
    return this.start(name);
  }

  async remove(name) {
    const s = this.get(name);
    if (!s) throw new Error(`no session ${name}`);
    await this.tmux(['kill-session', '-t', `=${name}`], { allowFail: true });
    this.registry = this.registry.filter((x) => x.name !== name);
    this.save();
    await this.refresh();
    this.report(true);
    return true; // the folder and the conversation history are kept
  }

  // `fleet rm`: delete a session another session made with `fleet new`, with the folder it came
  // with and its conversation history. Sessions the user made are left to the user. Work that only
  // exists here (uncommitted or unpushed git changes) needs force.
  async deleteSession(name, { force = false } = {}) {
    const s = this.get(name);
    if (!s) throw new Error(`no session ${name}`);
    if (!s.createdBy) throw new Error(`${name} was not created with "fleet new"; only the user deletes it (web UI)`);
    const dir = this.folderPath(s.folder);
    const deleteFolder = s.ownsFolder && fs.existsSync(dir) && path.dirname(dir) === this.workspace;
    if (deleteFolder && !force && fs.existsSync(path.join(dir, '.git'))) {
      const env = this.sessionEnv();
      const problems = [];
      const st = await run('git', ['-C', dir, 'status', '--porcelain'], { allowFail: true, env });
      if (st.stdout.trim()) problems.push(`${st.stdout.trim().split('\n').length} uncommitted change(s)`);
      const up = await run('git', ['-C', dir, 'rev-list', '--count', '@{u}..HEAD'], { allowFail: true, env });
      if (up.code !== 0) {
        const any = await run('git', ['-C', dir, 'rev-list', '--count', 'HEAD'], { allowFail: true, env });
        if (any.code === 0 && Number(any.stdout.trim()) > 0) problems.push('commits on a branch that was never pushed');
      } else if (Number(up.stdout.trim()) > 0) problems.push(`${up.stdout.trim()} unpushed commit(s)`);
      if (problems.length) throw new Error(`${name} has ${problems.join(' and ')} in /workspace/${s.folder}; push it first, or use --force to delete anyway`);
    }
    await this.remove(name);
    if (deleteFolder) await this.deleteFolder(s.folder, { history: true });
    else await fs.promises.rm(claudeProjectDir(this.home, dir), { recursive: true, force: true }).catch(() => {});
    delete this.titles[name];
    writeJsonAtomic(this.titlesFile, this.titles, 0o644);
    log(`deleted session ${name}${deleteFolder ? ` with /workspace/${s.folder}` : ''} (fleet rm)`);
    return { name, folder: s.folder, folderDeleted: deleteFolder };
  }

  // Claude Code tracks each session's status itself (busy, waiting for input,
  // idle); `claude agents --json` lists the live ones by their --name ("<name> (<node>)",
  // or the bare name for a session started by an older agent).
  async scanStates() {
    const r = await run('claude', ['agents', '--json'], { allowFail: true, cwd: this.home, env: this.sessionEnv(), timeout: 15_000 });
    let list;
    try { list = JSON.parse(r.stdout); } catch { return; }
    const next = new Map();
    const byTitle = new Map([...this.live.keys()].map((n) => [this.title(n), n]));
    for (const a of Array.isArray(list) ? list : []) {
      const name = byTitle.get(a?.name) || (this.live.has(a?.name) ? a.name : null);
      if (!name) continue;
      next.set(name, a.status === 'busy' ? 'working' : a.status === 'waiting' ? 'waiting' : 'idle');
    }
    this.states = next;
  }

  // Look for the Remote Control link Claude prints, so the UI can deep-link to claude.ai.
  async scanRemoteUrls() {
    for (const name of this.live.keys()) {
      if (name.startsWith('_')) continue;
      const r = await this.tmux(['capture-pane', '-p', '-J', '-t', `=${name}:`, '-S', '-400'], { allowFail: true });
      if (r.code !== 0) continue;
      const all = r.stdout.match(/https:\/\/claude\.ai\/code\/[^\s)'"\]]+/g);
      if (all?.length) this.rcUrls.set(name, all[all.length - 1]);
    }
  }

  // Bring up sessions that should be running (container restart, crash, manual kill).
  async reconcile() {
    await this.refresh();
    for (const s of this.registry) {
      if (s.desired === 'running' && !this.live.has(s.name) && !this.busy.has(s.name)) {
        try { await this.start(s.name); } catch (e) { log(`failed to start ${s.name}: ${e.message}`); }
      }
    }
  }

  hasHistory(dir) {
    try { return fs.readdirSync(claudeProjectDir(this.home, dir)).some((f) => f.endsWith('.jsonl')); } catch { return false; }
  }

  // Pre-accept the workspace trust dialog and onboarding so sessions start unattended.
  trustFolder(dir) {
    const file = path.join(this.home, '.claude.json');
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const j = readJson(file, {});
        let changed = false;
        // Startup dialogs that would block an unattended session.
        for (const k of ['hasCompletedOnboarding', 'hasSeenAutoDefaultNudge']) {
          if (!j[k]) { j[k] = true; changed = true; }
        }
        if (!(j.fullscreenUpsellSeenCount >= 99)) { j.fullscreenUpsellSeenCount = 99; changed = true; }
        j.projects = j.projects || {};
        const p = (j.projects[dir] = j.projects[dir] || {});
        if (!p.hasTrustDialogAccepted) { p.hasTrustDialogAccepted = true; changed = true; }
        if (!changed) return;
        writeJsonAtomic(file, j, 0o600);
        return;
      } catch (e) {
        log(`trustFolder retry: ${e.message}`);
      }
    }
  }

  // Permanently delete a top-level workspace folder (and its session, and optionally
  // its Claude conversation history). Only direct children of the workspace.
  async deleteFolder(folder, { history = false } = {}) {
    folder = String(folder || '');
    if (!folder || folder.includes('/') || folder === '.' || folder === '..' || folder.startsWith('.')) {
      throw new Error('pick a top-level folder in the workspace');
    }
    const dir = this.folderPath(folder);
    if (path.dirname(dir) !== this.workspace) throw new Error('only top-level folders can be deleted');
    if (!fs.existsSync(dir)) throw new Error(`/workspace/${folder} does not exist`);
    for (const s of this.registry.filter((x) => x.folder === folder || x.folder.startsWith(folder + '/'))) {
      await this.remove(s.name);
    }
    const targets = [dir];
    if (history) targets.push(claudeProjectDir(this.home, dir));
    for (const t of targets) {
      try {
        await fs.promises.rm(t, { recursive: true, force: true });
      } catch (e) {
        // Files created by root (e.g. via sudo in a session) need sudo to remove.
        const r = await run('sudo', ['-n', 'rm', '-rf', '--', t], { allowFail: true, timeout: 280_000 });
        if (r.code !== 0) throw new Error(`could not delete ${t}: ${e.message}`);
      }
    }
    log(`deleted workspace folder ${folder}${history ? ' and its Claude history' : ''}`);
    return true;
  }

  async workspaceList() {
    const out = [];
    let entries = [];
    try { entries = fs.readdirSync(this.workspace, { withFileTypes: true }); } catch {}
    for (const e of entries) {
      if (!e.isDirectory() || e.name.startsWith('.')) continue;
      const dir = path.join(this.workspace, e.name);
      let mtime = null;
      try { mtime = fs.statSync(dir).mtimeMs; } catch {}
      let branch = null;
      try {
        const head = fs.readFileSync(path.join(dir, '.git', 'HEAD'), 'utf8').trim();
        branch = head.startsWith('ref: ') ? head.slice(16) : head.slice(0, 8);
      } catch {}
      let remote = null;
      try {
        const cfg = fs.readFileSync(path.join(dir, '.git', 'config'), 'utf8');
        const m = /\[remote "origin"\][^[]*?url\s*=\s*(\S+)/.exec(cfg);
        if (m) { const gh = /github\.com[/:]([^/]+\/[^/]+?)(\.git)?$/.exec(m[1]); remote = gh ? gh[1] : m[1]; }
      } catch {}
      out.push({
        remote,
        folder: e.name,
        mtime,
        git: branch,
        hasHistory: this.hasHistory(dir),
        session: this.registry.find((s) => s.folder === e.name)?.name || null,
      });
    }
    return out.sort((a, b) => (b.mtime || 0) - (a.mtime || 0));
  }
}
