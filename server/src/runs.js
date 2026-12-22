// Runs: what jobs send back, stored on the control plane's machine and shown in the web UI.
//
// A job (see jobs.js) is one run of a package. A package is an image built with `fleet job pack`:
// the job's code and public files as plain layers, its private inputs encrypted with the
// package's key (served to a run once, through its runner). While a run works, the runner,
// the job's entry wrapper and the SDK inside it (fleetlog) send metrics, log lines, images,
// events and artifacts here over the tailnet. Everything lands in one folder per run:
//
//   <root>/packages/<pkg>/image.tar.zst
//   <root>/<project>/<run name>-<id>/
//       run.json        what was asked (spec, config), kept current
//       metrics.jsonl   {s: step, t, d: {key: value}}
//       log.txt         the job's stdout/stderr and fleetlog.text lines, as they come
//       events.jsonl    {t, phase | verify | error | text}
//       media/<key>/<file> + media.jsonl {key, step, file, caption, t}
//       artifacts/<path> (+ .part while uploading) + artifacts.jsonl {path, size, t}
//
// Runner endpoints (bearer: the run's token) live under /api/run/:id/; the browser's under
// /api/runs/ (signed-in user); `fleet job fetch` gets a short-lived read token.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import express from 'express';

const sha = (t) => crypto.createHash('sha256').update(String(t)).digest('hex');
const tokenEq = (hash, presented) => {
  const a = Buffer.from(hash || ''), b = Buffer.from(presented ? sha(presented) : '');
  return a.length > 0 && a.length === b.length && crypto.timingSafeEqual(a, b);
};
const bearer = (req) => /^Bearer\s+(\S+)$/.exec(req.headers.authorization || '')?.[1] || req.query.t || null;
const slug = (s, def) => (String(s || '').trim().replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[-.]+|-+$/g, '').slice(0, 60) || def);

// A path inside a run folder: relative, no "..", no hidden first segment.
// Watched sample folders are often laid out samples/step_00000500/000.png: the step is the
// numbered folder, not the file. Images whose key has such a folder get that step and lose it from
// the key, so every image of one step shows together. (entry.py does the same for new packages;
// this also fixes runs packed before.)
const STEP_DIR = /^(?:step|global_step|iter|it|epoch|ckpt|checkpoint)?[_-]?(\d+)$/i;
function mediaStep(m) {
  const parts = String(m.key || '').split('/');
  const i = parts.findLastIndex((p) => STEP_DIR.test(p));
  if (i < 0) return m;
  const step = Number(STEP_DIR.exec(parts[i])[1]);
  parts.splice(i, 1);
  return { ...m, key: parts.join('/') || 'images', step };
}

function safeRel(p) {
  const parts = String(p || '').replace(/\\/g, '/').split('/').filter((x) => x && x !== '.');
  if (!parts.length || parts.some((x) => x === '..' || x.length > 200)) throw Object.assign(new Error('bad path'), { status: 400 });
  return parts.join('/');
}
const httpErr = (status, msg) => Object.assign(new Error(msg), { status });

export class Runs {
  // URLs handed out are paths: agents and the CLI put their own server address (FLEET_SERVER, the
  // tailnet one) in front, so big transfers never go through the web proxy.
  constructor({ db, root, publicUrl, onChange = () => {}, log = console.log }) {
    this.db = db;
    this.root = root;
    this.publicUrl = publicUrl;
    this.onChange = onChange;
    this.log = log;
    this.metricCache = new Map(); // run id -> { size, series: Map(key -> [[step, value, t]]) }
    this.readTokens = new Map(); // sha(token) -> { id, expires }
    fs.mkdirSync(path.join(root, 'packages'), { recursive: true });
    db.raw.exec(`
      CREATE TABLE IF NOT EXISTS packages (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        created INTEGER NOT NULL,
        created_by TEXT,
        state TEXT NOT NULL,
        size INTEGER,
        upload_token TEXT,
        secret_key TEXT,
        meta TEXT
      );
    `);
    for (const col of ['project TEXT', 'run_dir TEXT', 'run_token TEXT', 'package_id TEXT', 'key_served INTEGER']) {
      try { db.raw.exec(`ALTER TABLE jobs ADD COLUMN ${col}`); } catch {}
    }
    this.pending = new Map(); // run id -> timer for coalesced change notices
  }

  changed(id, what) {
    if (this.pending.has(`${id}:${what}`)) return;
    this.pending.set(`${id}:${what}`, setTimeout(() => { this.pending.delete(`${id}:${what}`); this.onChange(id, what); }, 700));
  }

  // ---------- packages ----------
  packageBegin(name, by) {
    const id = crypto.randomBytes(4).toString('hex');
    const token = crypto.randomBytes(24).toString('base64url');
    this.db.raw.prepare('INSERT INTO packages (id, name, created, created_by, state, upload_token) VALUES (?, ?, ?, ?, ?, ?)')
      .run(id, slug(name, 'job'), Date.now(), by || null, 'uploading', sha(token));
    fs.mkdirSync(path.join(this.root, 'packages', id), { recursive: true });
    return { id, uploadUrl: `/api/package/${id}/image`, uploadToken: token };
  }

  packageFinish(id, { key, meta }) {
    const p = this.db.raw.prepare('SELECT * FROM packages WHERE id = ?').get(String(id));
    if (!p) throw httpErr(404, `no package ${id}`);
    const file = path.join(this.root, 'packages', p.id, 'image.tar.zst');
    if (!fs.existsSync(file)) throw httpErr(409, 'the image was not uploaded');
    const size = fs.statSync(file).size;
    this.db.raw.prepare('UPDATE packages SET state = ?, size = ?, secret_key = ?, meta = ?, upload_token = NULL WHERE id = ?')
      .run('ready', size, key || null, JSON.stringify(meta || {}), p.id);
    return { id: p.id, name: p.name, size };
  }

  packages() {
    return this.db.raw.prepare('SELECT id, name, created, created_by, state, size, meta, secret_key IS NOT NULL AS secret FROM packages ORDER BY created DESC LIMIT 200').all()
      .map((p) => ({ ...p, secret: !!p.secret, meta: p.meta ? JSON.parse(p.meta) : null }));
  }

  package(id) {
    const p = this.db.raw.prepare('SELECT * FROM packages WHERE id = ? OR name = ? ORDER BY created DESC').get(String(id), String(id));
    if (!p || p.state !== 'ready') throw httpErr(404, `no ready package ${id}`);
    return p;
  }

  // ---------- runs ----------
  // Called by jobs.js when a run is submitted: make its folder and token.
  createRun(job, spec) {
    const project = slug(spec.project, 'default');
    const dir = path.join(this.root, project, `${slug(spec.name, 'run')}-${job.id}`);
    fs.mkdirSync(path.join(dir, 'media'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'artifacts'), { recursive: true });
    const token = crypto.randomBytes(24).toString('base64url');
    this.db.raw.prepare('UPDATE jobs SET project = ?, run_dir = ?, run_token = ?, package_id = ?, key_served = 0 WHERE id = ?')
      .run(project, dir, sha(token), spec.package, job.id);
    this.writeRunJson(job.id, { spec, config: spec.config || {} });
    return { token, url: `/api/run/${job.id}/` };
  }

  // A fresh token for a run that starts again (a queued run is only told its token when it starts).
  newToken(id) {
    const token = crypto.randomBytes(24).toString('base64url');
    this.db.raw.prepare('UPDATE jobs SET run_token = ? WHERE id = ?').run(sha(token), id);
    return { token, url: `/api/run/${id}/` };
  }

  row(id) {
    const r = this.db.raw.prepare('SELECT * FROM jobs WHERE id = ?').get(String(id));
    if (!r || !r.run_dir) throw httpErr(404, `no run ${id}`);
    return r;
  }

  runJson(id) {
    try { return JSON.parse(fs.readFileSync(path.join(this.row(id).run_dir, 'run.json'), 'utf8')); } catch { return {}; }
  }

  writeRunJson(id, patch) {
    const r = this.row(id);
    const cur = this.runJson(id);
    fs.writeFileSync(path.join(r.run_dir, 'run.json'), JSON.stringify({ ...cur, ...patch }, null, 2));
  }

  append(id, file, line) {
    fs.appendFileSync(path.join(this.row(id).run_dir, file), line);
  }

  event(id, ev) {
    this.append(id, 'events.jsonl', JSON.stringify({ t: Date.now(), ...ev }) + '\n');
    this.changed(id, 'events');
  }

  readJsonl(id, file, limit = 100000) {
    let text = '';
    try { text = fs.readFileSync(path.join(this.row(id).run_dir, file), 'utf8'); } catch { return []; }
    const out = [];
    for (const l of text.split('\n')) { if (!l) continue; try { out.push(JSON.parse(l)); } catch {} if (out.length >= limit) break; }
    return out;
  }

  // Metrics, parsed incrementally from metrics.jsonl and kept per run.
  series(id) {
    const r = this.row(id);
    const file = path.join(r.run_dir, 'metrics.jsonl');
    let c = this.metricCache.get(id);
    let size = 0;
    try { size = fs.statSync(file).size; } catch {}
    if (!c || size < c.size) c = { size: 0, rest: '', series: new Map() };
    if (size > c.size) {
      const fd = fs.openSync(file, 'r');
      const buf = Buffer.alloc(size - c.size);
      fs.readSync(fd, buf, 0, buf.length, c.size);
      fs.closeSync(fd);
      const lines = (c.rest + buf.toString('utf8')).split('\n');
      c.rest = lines.pop();
      for (const l of lines) {
        let m; try { m = JSON.parse(l); } catch { continue; }
        for (const [k, v] of Object.entries(m.d || {})) {
          if (typeof v !== 'number' || !Number.isFinite(v)) continue;
          if (!c.series.has(k)) c.series.set(k, []);
          c.series.get(k).push([m.s ?? null, v, m.t]);
        }
      }
      c.size = size;
      this.metricCache.set(id, c);
      if (this.metricCache.size > 200) this.metricCache.delete(this.metricCache.keys().next().value);
    }
    return c.series;
  }

  // Points for a chart: at most `max`, keeping each bucket's mean (and first/last points).
  points(id, key, max = 1500) {
    const s = this.series(id).get(key) || [];
    const pts = s.map(([step, v, t], i) => [step ?? i, v, t]);
    if (pts.length <= max) return pts;
    const out = [], n = Math.ceil(pts.length / max);
    for (let i = 0; i < pts.length; i += n) {
      const b = pts.slice(i, i + n);
      out.push([b[b.length - 1][0], b.reduce((a, p) => a + p[1], 0) / b.length, b[b.length - 1][2]]);
    }
    return out;
  }

  summary(id) {
    const out = {};
    for (const [k, s] of this.series(id)) if (s.length) out[k] = { last: s[s.length - 1][1], step: s[s.length - 1][0], n: s.length };
    return out;
  }

  logSize(id) { try { return fs.statSync(path.join(this.row(id).run_dir, 'log.txt')).size; } catch { return 0; } }

  readLog(id, offset, limit = 256 * 1024) {
    const file = path.join(this.row(id).run_dir, 'log.txt');
    let size = 0;
    try { size = fs.statSync(file).size; } catch { return { offset: 0, next: 0, size: 0, text: '' }; }
    // Without an offset: the last `limit` bytes, from a line start.
    let start = offset == null ? Math.max(0, size - limit) : Math.min(Number(offset) || 0, size);
    const len = Math.min(limit, size - start);
    const buf = Buffer.alloc(len);
    const fd = fs.openSync(file, 'r');
    fs.readSync(fd, buf, 0, len, start);
    fs.closeSync(fd);
    let text = buf.toString('utf8');
    if (offset == null && start > 0) { const nl = text.indexOf('\n'); if (nl >= 0) { start += Buffer.byteLength(text.slice(0, nl + 1)); text = text.slice(nl + 1); } }
    // Stop at the last full line unless this reaches the end.
    if (start + len < size) { const nl = text.lastIndexOf('\n'); if (nl >= 0) text = text.slice(0, nl + 1); }
    return { offset: start, next: start + Buffer.byteLength(text), size, text };
  }

  searchLog(id, q, max = 500) {
    const file = path.join(this.row(id).run_dir, 'log.txt');
    let text = '';
    try { text = fs.readFileSync(file, 'utf8'); } catch { return { lines: [], truncated: false }; }
    const needle = String(q).toLowerCase();
    const lines = [];
    let n = 0;
    for (const l of text.split('\n')) {
      n++;
      if (l.toLowerCase().includes(needle)) { lines.push([n, l.slice(0, 2000)]); if (lines.length >= max) return { lines, truncated: true }; }
    }
    return { lines, truncated: false };
  }

  artifacts(id) {
    const dir = path.join(this.row(id).run_dir, 'artifacts');
    const out = [];
    const walk = (d, rel) => {
      let ents = [];
      try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
      for (const e of ents) {
        const p = rel ? `${rel}/${e.name}` : e.name;
        if (e.isDirectory()) walk(path.join(d, e.name), p);
        else if (e.isFile()) {
          const st = fs.statSync(path.join(d, e.name));
          const partial = e.name.endsWith('.part');
          out.push({ path: partial ? p.slice(0, -5) : p, size: st.size, t: st.mtimeMs, uploading: partial });
        }
      }
    };
    walk(dir, '');
    return out.sort((a, b) => a.path.localeCompare(b.path));
  }

  // ---------- routers ----------
  // For the runner, the entry wrapper and the SDK inside the job (bearer: the run's token).
  runnerRouter() {
    const r = express.Router({ mergeParams: true });
    const auth = (req, res, next) => {
      try {
        const row = this.row(req.params.id);
        if (!tokenEq(row.run_token, bearer(req))) return res.status(401).json({ error: 'wrong token' });
        req.run = row;
        next();
      } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
    };
    const w = (fn) => (req, res) => Promise.resolve().then(() => fn(req, res)).catch((e) => { if (!res.headersSent) res.status(e.status || 500).json({ error: e.message }); });

    r.get('/run/:id/image', auth, w((req, res) => {
      const file = path.join(this.root, 'packages', req.run.package_id, 'image.tar.zst');
      if (!fs.existsSync(file)) throw httpErr(404, 'the package image is gone');
      res.setHeader('Content-Type', 'application/octet-stream');
      res.setHeader('Content-Length', fs.statSync(file).size);
      fs.createReadStream(file).pipe(res);
    }));
    // The package key, once per run (the runner hands it to the job on stdin).
    r.get('/run/:id/key', auth, w((req, res) => {
      const info = this.db.raw.prepare('UPDATE jobs SET key_served = 1 WHERE id = ? AND key_served = 0').run(req.run.id);
      if (!info.changes) throw httpErr(410, 'the key was already handed out for this run');
      const p = this.db.raw.prepare('SELECT secret_key FROM packages WHERE id = ?').get(req.run.package_id);
      res.type('text/plain').send(p?.secret_key ? `${p.secret_key}\n` : '\n');
    }));
    r.get('/run/:id/spec', auth, w((req, res) => {
      // imageId lets a runner reuse the package image when another run on the node already loaded it.
      const pkg = this.db.raw.prepare('SELECT p.meta FROM packages p JOIN jobs j ON j.package_id = p.id WHERE j.id = ?').get(req.run.id);
      let imageId = null;
      try { imageId = JSON.parse(pkg?.meta || '{}').imageId || null; } catch {}
      // Only what the runner and the job use: no name, project, package or node name, since anyone
      // who can read the token on the node (docker inspect) can call this.
      const j = this.runJson(req.run.id), sp = j.spec || {};
      const spec = Object.fromEntries(['ram_gb', 'tmpfs_gb', 'shm_gb', 'env', 'args', 'watch'].map((k) => [k, sp[k] ?? null]));
      res.json({ spec, config: { ...(sp.config || {}), ...(j.config || {}) }, imageId });
    }));
    r.post('/run/:id/config', auth, express.json({ limit: '1mb' }), w((req, res) => {
      const cur = this.runJson(req.run.id);
      const patch = { config: { ...(cur.config || {}), ...(req.body?.config || {}) } };
      if (req.body?.summary) patch.summary = { ...(cur.summary || {}), ...req.body.summary };
      this.writeRunJson(req.run.id, patch);
      this.changed(req.run.id, 'config');
      res.json({ ok: true });
    }));
    r.post('/run/:id/metrics', auth, express.json({ limit: '8mb' }), w((req, res) => {
      const rows = Array.isArray(req.body) ? req.body : [req.body];
      let text = '', last = null;
      for (const m of rows) {
        if (!m || typeof m.d !== 'object') continue;
        const d = {};
        for (const [k, v] of Object.entries(m.d)) if (typeof v === 'number' && Number.isFinite(v) && k.length <= 120) d[k] = v;
        const row = { s: Number.isFinite(m.s) ? m.s : null, t: Number(m.t) || Date.now(), d };
        text += JSON.stringify(row) + '\n';
        last = row;
      }
      if (text) this.append(req.run.id, 'metrics.jsonl', text);
      if (last) {
        const f = {};
        if (last.s != null) f.step = Math.round(last.s);
        const lk = Object.keys(last.d).find((k) => /(^|\/)loss$/.test(k)) || (('loss' in last.d) ? 'loss' : null);
        if (lk) f.loss = last.d[lk];
        if (Object.keys(f).length) this.db.raw.prepare(`UPDATE jobs SET ${Object.keys(f).map((k) => `${k} = @${k}`).join(', ')}, updated = @u WHERE id = @id`).run({ ...f, u: Date.now(), id: req.run.id });
        this.changed(req.run.id, 'metrics');
      }
      res.json({ ok: true });
    }));
    r.post('/run/:id/log', auth, express.text({ type: '*/*', limit: '16mb' }), w((req, res) => {
      const text = typeof req.body === 'string' ? req.body : '';
      if (text) { this.append(req.run.id, 'log.txt', text.endsWith('\n') ? text : `${text}\n`); this.changed(req.run.id, 'log'); }
      res.json({ ok: true });
    }));
    r.post('/run/:id/event', auth, express.json({ limit: '1mb' }), w((req, res) => {
      const b = req.body || {};
      const ev = {};
      for (const k of ['phase', 'verify', 'error', 'text']) if (b[k] != null) ev[k] = String(b[k]).slice(0, k === 'error' ? 20000 : 2000);
      if (!Object.keys(ev).length) throw httpErr(400, 'empty event');
      this.event(req.run.id, ev);
      this.onEvent?.(req.run.id, ev);
      res.json({ ok: true });
    }));
    // Uploads: media (small, one request) and artifacts (any size, in chunks, resumable).
    // GET ?kind&path -> {size} of what is there so far; PUT ?kind&path&offset[&done=1] appends.
    r.get('/run/:id/upload', auth, w((req, res) => {
      const { file } = this.uploadPath(req.run, req.query.kind, req.query.path);
      let size = 0, done = false;
      try { size = fs.statSync(`${file}.part`).size; } catch { try { size = fs.statSync(file).size; done = true; } catch {} }
      res.json({ size, done });
    }));
    r.put('/run/:id/upload', auth, w(async (req, res) => {
      const { file, kind, rel } = this.uploadPath(req.run, req.query.kind, req.query.path);
      const part = `${file}.part`;
      fs.mkdirSync(path.dirname(file), { recursive: true });
      let have = 0;
      try { have = fs.statSync(part).size; } catch {}
      const offset = Number(req.query.offset || 0);
      if (offset === 0 && have > 0) { fs.truncateSync(part, 0); have = 0; }
      if (offset !== have) { req.resume(); return res.status(409).json({ error: 'offset mismatch', size: have }); }
      await new Promise((resolve, reject) => {
        const out = fs.createWriteStream(part, { flags: 'a' });
        req.pipe(out);
        out.on('finish', resolve);
        out.on('error', reject);
        req.on('error', reject);
      });
      const size = fs.statSync(part).size;
      if (req.query.done === '1') {
        if (req.query.size != null && Number(req.query.size) !== size) return res.status(409).json({ error: 'size mismatch', size });
        fs.renameSync(part, file);
        if (kind === 'media') {
          const key = String(req.query.key || rel.split('/').slice(0, -1).join('/') || 'images').slice(0, 120);
          this.append(req.run.id, 'media.jsonl', JSON.stringify({ key, step: req.query.step != null && req.query.step !== '' ? Number(req.query.step) : null, file: rel, caption: req.query.caption ? String(req.query.caption).slice(0, 500) : null, t: Date.now() }) + '\n');
          this.changed(req.run.id, 'media');
        } else {
          this.append(req.run.id, 'artifacts.jsonl', JSON.stringify({ path: rel, size, t: Date.now() }) + '\n');
          this.event(req.run.id, { text: `artifact ${rel} (${size} bytes)` });
          this.changed(req.run.id, 'artifacts');
        }
      } else if (kind === 'artifacts') this.changed(req.run.id, 'artifacts');
      res.json({ size, done: req.query.done === '1' });
    }));
    // fleet job pack: the image, streamed in (bearer: the package's upload token).
    r.put('/package/:pkg/image', w(async (req, res) => {
      const p = this.db.raw.prepare('SELECT * FROM packages WHERE id = ?').get(String(req.params.pkg));
      if (!p || p.state !== 'uploading' || !tokenEq(p.upload_token, bearer(req))) return res.status(401).json({ error: 'wrong package or token' });
      const file = path.join(this.root, 'packages', p.id, 'image.tar.zst');
      await new Promise((resolve, reject) => {
        const out = fs.createWriteStream(`${file}.part`);
        req.pipe(out);
        out.on('finish', resolve);
        out.on('error', reject);
        req.on('error', reject);
      });
      fs.renameSync(`${file}.part`, file);
      res.json({ size: fs.statSync(file).size });
    }));
    // fleet job fetch / logs from any node (bearer: a read token from the fleet CLI request).
    r.get('/run-files/:id/*', w((req, res) => {
      const t = this.readTokens.get(sha(bearer(req) || ''));
      if (!t || t.id !== req.params.id || t.expires < Date.now()) return res.status(401).json({ error: 'wrong or expired token' });
      const rel = req.params[0] || '';
      if (rel === '' || rel === 'list') return res.json({ run: this.detail(req.params.id), artifacts: this.artifacts(req.params.id) });
      if (rel === 'log') return res.json(this.readLog(req.params.id, req.query.offset ?? null, 1024 * 1024));
      this.sendFile(res, this.row(req.params.id), safeRel(rel));
    }));
    return r;
  }

  readToken(id) {
    this.row(id);
    const token = crypto.randomBytes(24).toString('base64url');
    this.readTokens.set(sha(token), { id: String(id), expires: Date.now() + 6 * 3600_000 });
    for (const [k, v] of this.readTokens) if (v.expires < Date.now()) this.readTokens.delete(k);
    return { base: `/api/run-files/${id}/`, token };
  }

  uploadPath(run, kind, p) {
    if (kind !== 'media' && kind !== 'artifacts') throw httpErr(400, 'kind must be media or artifacts');
    const rel = safeRel(p);
    if (rel.endsWith('.part')) throw httpErr(400, 'bad path');
    return { kind, rel, file: path.join(run.run_dir, kind, rel) };
  }

  sendFile(res, row, rel) {
    const [kind, ...rest] = rel.split('/');
    if (!['media', 'artifacts'].includes(kind) || !rest.length) throw httpErr(404, 'not found');
    const file = path.join(row.run_dir, kind, ...rest);
    if (!fs.existsSync(file) || !fs.statSync(file).isFile()) throw httpErr(404, 'not found');
    const ext = path.extname(file).toLowerCase();
    const type = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif' }[ext];
    if (type && kind === 'media') { res.setHeader('Content-Type', type); res.setHeader('Cache-Control', 'private, max-age=86400'); }
    else res.setHeader('Content-Disposition', `attachment; filename="${path.basename(file).replace(/"/g, '')}"`);
    res.sendFile(file, { dotfiles: 'allow' });
  }

  detail(id) {
    const r = this.row(id);
    const rj = this.runJson(id);
    return {
      id: r.id, project: r.project, dir: r.run_dir, config: rj.config || {}, spec: rj.spec || {}, summary: rj.summary || {},
      metrics: this.summary(id), logSize: this.logSize(id),
    };
  }

  // For the signed-in web UI (mounted under the authenticated /api router).
  uiRouter() {
    const r = express.Router();
    const w = (fn) => (req, res) => Promise.resolve().then(() => fn(req, res)).catch((e) => { if (!res.headersSent) res.status(e.status || 500).json({ error: e.message }); });
    r.get('/runs/:id', w((req, res) => res.json({
      ...this.detail(req.params.id),
      events: this.readJsonl(req.params.id, 'events.jsonl'),
      media: this.readJsonl(req.params.id, 'media.jsonl').map(mediaStep),
      artifacts: this.artifacts(req.params.id),
    })));
    // ?ids=a,b&keys=loss,lr → { a: { loss: [[step, v, t]] }, ... }
    r.get('/run-metrics', w((req, res) => {
      const ids = String(req.query.ids || '').split(',').filter(Boolean).slice(0, 40);
      const keys = req.query.keys ? String(req.query.keys).split(',').filter(Boolean).slice(0, 40) : null;
      const out = {};
      for (const id of ids) {
        try {
          const s = this.series(id);
          out[id] = {};
          for (const k of keys || [...s.keys()].slice(0, 60)) out[id][k] = this.points(id, k);
        } catch {}
      }
      res.json(out);
    }));
    r.get('/runs/:id/log', w((req, res) => {
      if (req.query.q) return res.json(this.searchLog(req.params.id, req.query.q));
      res.json(this.readLog(req.params.id, req.query.offset ?? null, Math.min(Number(req.query.limit) || 256 * 1024, 2 * 1024 * 1024)));
    }));
    r.get('/runs/:id/file/*', w((req, res) => this.sendFile(res, this.row(req.params.id), safeRel(req.params[0]))));
    r.get('/packages', (req, res) => res.json(this.packages()));
    return r;
  }
}
