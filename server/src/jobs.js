// Jobs: runs of a package (see runs.js) on another node's GPUs, leaving nothing behind there.
//
// A run is submitted (from a session: `fleet job submit`) with what it needs: n GPUs on one
// node, minimum VRAM per GPU, host RAM, optionally a node. The control plane reserves free
// GPUs (not reserved by another run, and idle right now), then asks that node's agent to start
// a runner container on the host's Docker (agent/bin/fleet-runner). The runner streams the
// package image in, hands the job its key once, runs it with no logs, tmpfs and no swap, and
// removes everything afterwards; what the job produces comes back here (runs.js).
//
// queued → starting → running → done | failed | cancelled   (cancelling while it stops)
import crypto from 'node:crypto';

const TERMINAL = new Set(['done', 'failed', 'cancelled']);
const PHASES = new Set(['transfer', 'run', 'collect', 'cleanup']);
const FREE_VRAM = 2e9;      // a GPU using less than this...
const FREE_UTIL = 10;       // ...and below this utilisation counts as idle
const OFFLINE_FAIL = 10 * 60_000;

// Whether a node's agent can run jobs: it says so (info.jobs), or it is one of the builds from
// before that field that already could (run URLs as paths, from 2d654d1).
const JOB_BUILDS = ['2d654d1', 'f8aaef3', '54ae99b', 'e89caa5', 'f77833a', 'c00240f', '6505a2d'];
export function runsJobs(node) {
  let info = {};
  try { info = typeof node.info === 'string' ? JSON.parse(node.info || '{}') : node.info || {}; } catch {}
  return (info.jobs || 0) >= 1 || JOB_BUILDS.some((b) => String(info.build || '').startsWith(b));
}

export class Jobs {
  constructor({ db, hub, log = console.log }) {
    this.db = db;
    this.hub = hub;
    this.log = log;
    this.listeners = new Set();
    db.raw.exec(`
      CREATE TABLE IF NOT EXISTS jobs (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        spec TEXT NOT NULL,
        state TEXT NOT NULL,
        phase TEXT,
        node_id TEXT,
        gpus TEXT,
        container TEXT,
        submitted_by TEXT,
        submitted INTEGER NOT NULL,
        started INTEGER,
        ended INTEGER,
        step INTEGER,
        loss REAL,
        verify TEXT,
        error TEXT,
        exit_code INTEGER,
        updated INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS jobs_submitted ON jobs(submitted);
    `);
    this.get = db.raw.prepare('SELECT * FROM jobs WHERE id = ?');
    this.active = db.raw.prepare(`SELECT * FROM jobs WHERE state NOT IN ('done','failed','cancelled') ORDER BY submitted`);
    this.offlineSince = new Map();
    this.timer = setInterval(() => this.tick().catch((e) => this.log('jobs tick', e)), 10_000);
    this.timer.unref?.();
  }

  onChange(fn) { this.listeners.add(fn); }
  _changed() { for (const fn of this.listeners) { try { fn(); } catch {} } }

  _set(id, fields) {
    const keys = Object.keys(fields);
    this.db.raw.prepare(`UPDATE jobs SET ${keys.map((k) => `${k} = @${k}`).join(', ')}, updated = @updated WHERE id = @id`)
      .run({ ...fields, updated: Date.now(), id });
    this._changed();
  }

  view(r) {
    if (!r) return null;
    const node = r.node_id ? this.hub.stmts.node.get(r.node_id) : null;
    let spec = {};
    try { spec = JSON.parse(r.spec); } catch {}
    return {
      id: r.id, name: r.name, state: r.state, phase: r.phase,
      node: node ? { id: node.id, name: node.name } : null,
      gpus: r.gpus ? JSON.parse(r.gpus) : null,
      want: { gpus: spec.gpus, vram_gb: spec.vram_gb, ram_gb: spec.ram_gb, node: spec.node || null },
      submittedBy: r.submitted_by, submitted: r.submitted, started: r.started, ended: r.ended,
      step: r.step, loss: r.loss, verify: r.verify, error: r.error, exitCode: r.exit_code, updated: r.updated,
      project: r.project || spec.project || null, package: spec.packageName || null, runDir: r.run_dir || null,
      config: spec.config || {}, spec: { tmpfs_gb: spec.tmpfs_gb, shm_gb: spec.shm_gb, env: spec.env, args: spec.args, watch: spec.watch },
    };
  }

  list(limit = 200) {
    return this.db.raw.prepare('SELECT * FROM jobs ORDER BY submitted DESC LIMIT ?').all(limit).map((r) => this.view(r));
  }

  show(id) {
    const r = this.get.get(String(id)) || this.db.raw.prepare('SELECT * FROM jobs WHERE id LIKE ? ORDER BY submitted DESC').get(`${String(id)}%`);
    if (!r) throw Object.assign(new Error(`no job ${id}`), { status: 404 });
    return r;
  }

  // Jobs that hold GPUs on a node right now (an update there would cut them off).
  busyOn(nodeId) { return this.active.all().filter((j) => j.node_id === nodeId && j.state !== 'queued'); }

  submit(spec, by) {
    const s = spec && typeof spec === 'object' ? spec : {};
    if (!this.runs) throw new Error('runs are not available');
    const pkg = this.runs.package(String(s.package || ''));
    const num = (v, def, name, max) => {
      const n = v == null || v === '' ? def : Number(v);
      if (!Number.isFinite(n) || n < 0 || n > max) throw new Error(`spec.${name} must be a number from 0 to ${max}`);
      return n;
    };
    const gpus = num(s.gpus, 1, 'gpus', 16);
    if (!Number.isInteger(gpus)) throw new Error('spec.gpus must be a whole number');
    if (s.node) {
      const n = this.hub.stmts.nodes.all().find((r) => r.name.toLowerCase() === String(s.node).toLowerCase());
      if (!n) throw new Error(`unknown node "${s.node}"`);
      if (!runsJobs(n)) throw new Error(`${n.name}'s agent is too old to run jobs: update it first (node page → Update agent)`);
    }
    const env = {};
    for (const [k, v] of Object.entries(s.env && typeof s.env === 'object' ? s.env : {})) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k) || /^FLEET_/.test(k)) throw new Error(`spec.env: bad name ${k}`);
      env[k] = String(v);
    }
    if (s.args != null && !Array.isArray(s.args)) throw new Error('spec.args must be a list of strings');
    const name = String(s.name || pkg.name || 'run').slice(0, 80);
    const clean = {
      package: pkg.id, packageName: pkg.name, project: String(s.project || pkg.name || 'default').slice(0, 60), name,
      gpus, vram_gb: num(s.vram_gb, 0, 'vram_gb', 1000), ram_gb: num(s.ram_gb, 16, 'ram_gb', 4000),
      tmpfs_gb: num(s.tmpfs_gb, 16, 'tmpfs_gb', 4000), shm_gb: num(s.shm_gb, 8, 'shm_gb', 1000),
      node: s.node ? String(s.node) : null, env, args: (s.args || []).map(String),
      config: s.config && typeof s.config === 'object' ? s.config : {},
      watch: s.watch && typeof s.watch === 'object' ? s.watch : null,
    };
    const id = crypto.randomBytes(4).toString('hex');
    const now = Date.now();
    this.db.raw.prepare(`INSERT INTO jobs (id, name, spec, state, submitted_by, submitted, updated) VALUES (?, ?, ?, 'queued', ?, ?, ?)`)
      .run(id, name, JSON.stringify(clean), by || null, now, now);
    this.runs.createRun({ id }, clean);
    this.db.event('info', null, `run ${id} (${clean.project}/${name}) submitted by ${by || '?'}: ${gpus} GPU × ${clean.vram_gb} GB${s.node ? ` on ${s.node}` : ''}`);
    this._changed();
    this.tick().catch((e) => this.log('jobs tick', e));
    return this.view(this.get.get(id));
  }

  report(id, p) {
    const r = this.show(id);
    if (TERMINAL.has(r.state)) return this.view(r);
    const f = {};
    if (p.phase != null) { if (!PHASES.has(p.phase)) throw new Error(`phase must be one of ${[...PHASES].join(', ')}`); f.phase = p.phase; }
    if (p.step != null) { const n = Number(p.step); if (!Number.isFinite(n)) throw new Error('step must be a number'); f.step = Math.round(n); }
    if (p.loss != null) { const n = Number(p.loss); if (!Number.isFinite(n)) throw new Error('loss must be a number'); f.loss = n; }
    if (p.verify != null) f.verify = String(p.verify).slice(0, 500);
    if (p.error != null) f.error = String(p.error).slice(0, 1000);
    if (Object.keys(f).length) this._set(r.id, f);
    return this.view(this.get.get(r.id));
  }

  async cancel(id, by) {
    const r = this.show(id);
    if (TERMINAL.has(r.state)) return this.view(r);
    if (r.state === 'queued') {
      this._set(r.id, { state: 'cancelled', ended: Date.now() });
      this.db.event('info', null, `job ${r.id} cancelled by ${by || '?'} before it started`);
      return this.view(this.get.get(r.id));
    }
    this._set(r.id, { state: 'cancelling' });
    this.db.event('info', r.node_id, `job ${r.id} cancelled by ${by || '?'}; stopping it`);
    // The runner gets SIGTERM and up to 120 s to clean up before Docker kills it.
    this.hub.rpc(r.node_id, 'job.stop', { id: r.id, container: r.container }, 150_000)
      .catch((e) => this.log(`job ${r.id} stop: ${e.message}`));
    return this.view(this.get.get(r.id));
  }

  _finish(r, state, fields = {}) {
    this._set(r.id, { state, ended: Date.now(), ...fields });
    try { this.runs?.event(r.id, { phase: state, ...(fields.error ? { error: fields.error } : {}) }); } catch {}
    const text = `job ${r.id} (${r.name}) ${state}${fields.error || r.error ? `: ${fields.error || r.error}` : ''}`;
    this.db.event(state === 'done' ? 'info' : 'warn', r.node_id, text);
    this.hub.broadcast({ t: 'event', nodeId: r.node_id, level: state === 'done' ? 'info' : 'warn', text, ts: Date.now() });
    if (r.node_id && r.container) this.hub.rpc(r.node_id, 'job.remove', { container: r.container }).catch(() => {});
  }

  // An agent's list of job runner containers: [{ id, container, running, exitCode }].
  agentJobs(nodeId, list) {
    const seen = new Map((list || []).map((c) => [c.id, c]));
    for (const r of this.active.all().filter((j) => j.node_id === nodeId)) {
      const c = seen.get(r.id);
      if (r.state === 'starting') continue;
      if (!c) {
        if (Date.now() - (r.started || 0) > 60_000) this._finish(r, 'failed', { error: r.error || 'the runner container disappeared' });
        continue;
      }
      if (c.running) continue;
      const code = Number.isInteger(c.exitCode) ? c.exitCode : null;
      if (r.state === 'cancelling') this._finish(r, 'cancelled', { exit_code: code });
      else if (code === 0 && !r.error) this._finish(r, 'done', { exit_code: code });
      else this._finish(r, 'failed', { exit_code: code, error: r.error || `the runner exited with code ${code}` });
    }
    // Runners whose job is over (marked failed while the node was away): stop them.
    for (const [id, c] of seen) {
      const r = this.get.get(id);
      if ((!r || TERMINAL.has(r.state)) && c.container) {
        this.hub.rpc(nodeId, c.running ? 'job.stop' : 'job.remove', { id, container: c.container }, 150_000).catch(() => {});
      }
    }
  }

  // Free GPUs on a node: idle now and not held by another job.
  _free(nodeId, minVram) {
    const m = this.hub.metrics.get(nodeId);
    if (!m?.gpus?.length) return [];
    const held = new Set();
    for (const j of this.active.all()) if (j.node_id === nodeId && j.gpus) for (const g of JSON.parse(j.gpus)) held.add(g);
    return m.gpus.filter((g) => !held.has(g.index) && (g.memTotal || 0) >= minVram * 1e9 && (g.memUsed || 0) < FREE_VRAM && (g.util || 0) < FREE_UTIL).map((g) => g.index);
  }

  _place(spec) {
    let best = null;
    for (const n of this.hub.stmts.nodes.all()) {
      if (!this.hub.agents.has(n.id) || !runsJobs(n)) continue;
      if (spec.node && n.name.toLowerCase() !== spec.node.toLowerCase()) continue;
      const u = this.hub.updating.get(n.id);
      if (u && (u.phase === 'downloading' || u.phase === 'restarting')) continue;
      const m = this.hub.metrics.get(n.id);
      if (!m) continue;
      // RAM: what is free now, minus what runs that are still loading will take.
      const loading = this.active.all().filter((j) => j.node_id === n.id && (j.state === 'starting' || (j.state === 'running' && (!j.phase || j.phase === 'transfer'))));
      const pending = loading.reduce((a, j) => a + (JSON.parse(j.spec).ram_gb || 0), 0);
      // Keep headroom for the host itself (no swap: a host that runs out of memory can hang outright).
      const headroom = Math.max(16e9, 0.08 * (m.mem?.total || 0));
      if (spec.ram_gb && (m.mem?.total || 0) - (m.mem?.used || 0) - pending * 1e9 - headroom < spec.ram_gb * 1e9) continue;
      // A run of the same package still loading its image here: wait for it, then reuse that image.
      if (spec.package && loading.some((j) => JSON.parse(j.spec).package === spec.package)) continue;
      const free = this._free(n.id, spec.vram_gb || 0);
      if (free.length < spec.gpus) continue;
      // Best fit: the node with the fewest spare GPUs left, so big free nodes stay free.
      if (!best || free.length < best.free.length) best = { node: n, free };
    }
    return best && { node: best.node, gpus: best.free.slice(0, spec.gpus) };
  }

  async _start(r) {
    const spec = JSON.parse(r.spec);
    const p = this._place(spec);
    if (!p) return false;
    this._set(r.id, { state: 'starting', node_id: p.node.id, gpus: JSON.stringify(p.gpus), started: Date.now(), phase: null });
    this.db.event('info', p.node.id, `job ${r.id} (${r.name}) starting on ${p.node.name}, GPU ${p.gpus.join(',') || 'none'}`);
    try {
      const run = this.runs.newToken(r.id);
      this.runs.event(r.id, { text: `placed on ${p.node.name}, GPU ${p.gpus.join(',') || 'none'}` });
      // Only ids and tokens go to the node: names, config and the rest stay here (the runner and the
      // job fetch them over the tailnet), so nothing on the node says what the run is.
      const res = await this.hub.rpc(p.node.id, 'job.start', { id: r.id, gpus: p.gpus, run }, 120_000);
      const cur = this.get.get(r.id);
      this._set(r.id, { container: res.container, ...(cur.state === 'starting' ? { state: 'running' } : {}) });
      if (cur.state === 'cancelling') this.hub.rpc(p.node.id, 'job.stop', { id: r.id, container: res.container }, 150_000).catch(() => {});
    } catch (e) {
      this._finish(this.get.get(r.id), 'failed', { error: `could not start on ${p.node.name}: ${e.message}` });
    }
    return true;
  }

  async tick() {
    if (this.ticking) { this.again = true; return; }
    this.ticking = true;
    this.again = false;
    try {
      for (const r of this.active.all()) {
        if (r.state === 'queued') { await this._start(r); continue; }
        // A node that stays away fails its jobs (their GPUs are freed; the runner is stopped if it comes back).
        if (r.node_id && !this.hub.agents.has(r.node_id)) {
          const since = this.offlineSince.get(r.node_id) || Date.now();
          this.offlineSince.set(r.node_id, since);
          if (Date.now() - since > OFFLINE_FAIL) this._finish(r, 'failed', { error: 'the node was offline for 10 minutes' });
        } else if (r.node_id) this.offlineSince.delete(r.node_id);
      }
    } finally { this.ticking = false; }
    if (this.again) return this.tick();
  }

  // GPUs per node for `fleet nodes`: what a job could get there now.
  nodes() {
    return this.hub.stmts.nodes.all().map((n) => {
      const m = this.hub.metrics.get(n.id);
      const held = new Map();
      for (const j of this.active.all()) if (j.node_id === n.id && j.gpus) for (const g of JSON.parse(j.gpus)) held.set(g, j.id);
      return {
        name: n.name,
        online: this.hub.agents.has(n.id),
        jobs: runsJobs(n),
        ram: m?.mem ? { total: m.mem.total, free: m.mem.total - m.mem.used } : null,
        disk: m?.disk ? { total: m.disk.total, free: m.disk.total - m.disk.used } : null,
        gpus: (m?.gpus || []).map((g) => ({
          index: g.index, name: g.name, memTotal: g.memTotal, memUsed: g.memUsed, util: g.util,
          job: held.get(g.index) || null,
          free: !held.has(g.index) && (g.memUsed || 0) < FREE_VRAM && (g.util || 0) < FREE_UTIL,
        })),
      };
    });
  }
}
