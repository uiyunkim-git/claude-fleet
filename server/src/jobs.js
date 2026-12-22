// Jobs: run a container workload on another node's GPUs and leave nothing behind there.
//
// A job is submitted (from a session: `fleet job submit`) with what it needs: n GPUs on one
// node, minimum VRAM per GPU, host RAM, optionally a node. The control plane reserves free
// GPUs (not reserved by another job, and idle right now), then asks that node's agent to start
// a runner container on the host's Docker. The runner fetches `<url>/run_job.sh` from the
// submitter's job server over the tailnet and runs it; everything the job needs (image, data,
// key) comes from there, and results go back there. Fleet only places, starts, watches and
// stops it: it never sees the data or the key. The submitter's job server reports progress
// with `fleet job report` (phase, step, loss, cleanup check, error).
//
// queued → starting → running → done | failed | cancelled   (cancelling while it stops)
import crypto from 'node:crypto';

const TERMINAL = new Set(['done', 'failed', 'cancelled']);
const PHASES = new Set(['transfer', 'run', 'collect', 'cleanup']);
const FREE_VRAM = 2e9;      // a GPU using less than this...
const FREE_UTIL = 10;       // ...and below this utilisation counts as idle
const OFFLINE_FAIL = 10 * 60_000;
const sha = (t) => crypto.createHash('sha256').update(String(t)).digest('hex');

export class Jobs {
  constructor({ db, hub, log = console.log, reportBase = () => '' }) {
    this.reportBase = reportBase;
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
    // Each job's server reports progress over HTTP with a per-job token (sha256 stored).
    try { db.raw.exec('ALTER TABLE jobs ADD COLUMN report_token TEXT'); } catch {}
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
    const url = String(s.url || '');
    if (!/^https?:\/\/[^\s'"]+$/.test(url)) throw new Error('spec.url must be an http(s) URL (the job server that serves run_job.sh)');
    const gpus = Number.isInteger(s.gpus) ? s.gpus : Number(s.gpus ?? 1);
    if (!Number.isInteger(gpus) || gpus < 0 || gpus > 16) throw new Error('spec.gpus must be a whole number from 0 to 16');
    const vram = Number(s.vram_gb ?? 0), ram = Number(s.ram_gb ?? 0);
    if (!(vram >= 0) || !(ram >= 0)) throw new Error('spec.vram_gb and spec.ram_gb must be numbers');
    if (s.node) {
      const n = this.hub.stmts.nodes.all().find((r) => r.name.toLowerCase() === String(s.node).toLowerCase());
      if (!n) throw new Error(`unknown node "${s.node}"`);
    }
    const id = crypto.randomBytes(4).toString('hex');
    const token = crypto.randomBytes(24).toString('base64url');
    const name = String(s.name || 'job').slice(0, 80);
    const clean = { name, url: url.endsWith('/') ? url : `${url}/`, gpus, vram_gb: vram, ram_gb: ram, node: s.node ? String(s.node) : null };
    const now = Date.now();
    this.db.raw.prepare(`INSERT INTO jobs (id, name, spec, state, submitted_by, submitted, updated, report_token) VALUES (?, ?, ?, 'queued', ?, ?, ?, ?)`)
      .run(id, name, JSON.stringify(clean), by || null, now, now, sha(token));
    this.db.event('info', null, `job ${id} (${name}) submitted by ${by || '?'}: ${gpus} GPU × ${vram} GB${s.node ? ` on ${s.node}` : ''}`);
    this._changed();
    this.tick().catch((e) => this.log('jobs tick', e));
    // The token is shown once, here: the job's server uses it with reportUrl instead of the CLI.
    return { ...this.view(this.get.get(id)), reportUrl: `${this.reportBase()}/api/job-report/${id}`, reportToken: token };
  }

  // POST /api/job-report/:id with "Authorization: Bearer <reportToken>".
  reportWithToken(id, header, body) {
    const r = this.get.get(String(id));
    const m = /^Bearer\s+(\S+)$/.exec(header || '');
    const a = Buffer.from(r?.report_token || ''), b = Buffer.from(m ? sha(m[1]) : '');
    if (!r || !m || a.length !== b.length || !crypto.timingSafeEqual(a, b)) throw Object.assign(new Error('unknown job or wrong token'), { status: 401 });
    return this.report(r.id, body || {});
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
      if (!this.hub.agents.has(n.id)) continue;
      if (spec.node && n.name.toLowerCase() !== spec.node.toLowerCase()) continue;
      const u = this.hub.updating.get(n.id);
      if (u && (u.phase === 'downloading' || u.phase === 'restarting')) continue;
      const m = this.hub.metrics.get(n.id);
      if (!m) continue;
      if (spec.ram_gb && (m.mem?.total || 0) - (m.mem?.used || 0) < spec.ram_gb * 1e9) continue;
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
      const res = await this.hub.rpc(p.node.id, 'job.start', { id: r.id, url: spec.url, gpus: p.gpus }, 120_000);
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
