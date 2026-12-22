// The hub keeps one WebSocket per worker agent and any number of browser
// sockets, and relays terminal streams, RPCs and fleet CLI requests between them.
import crypto from 'node:crypto';
import { sha256, safeEqual, randomToken } from './auth.js';

const RPC_TIMEOUT = 30_000;
const UI_HIGH_WATER = 4 * 1024 * 1024; // bytes buffered on a browser socket before pausing a pty
const UI_LOW_WATER = 512 * 1024;

export class Hub {
  constructor(db, log) {
    this.db = db;
    this.log = log;
    this.agents = new Map(); // nodeId -> AgentConn
    this.uis = new Set();
    this.channels = new Map(); // global channel id -> { ui, uiCh, nodeId, paused }
    this.metrics = new Map(); // nodeId -> latest metrics
    this.history = new Map(); // nodeId -> recent aggregate samples
    this.updating = new Map(); // nodeId -> { phase: downloading|restarting|done|failed, startedAt, from, to, error, log }
    this._stateTimer = null;
    this.stmts = {
      node: db.raw.prepare('SELECT * FROM nodes WHERE id = ?'),
      nodes: db.raw.prepare('SELECT * FROM nodes ORDER BY name'),
      seen: db.raw.prepare('UPDATE nodes SET last_seen = ? WHERE id = ?'),
      info: db.raw.prepare('UPDATE nodes SET info = ?, last_seen = ? WHERE id = ?'),
      sessions: db.raw.prepare('UPDATE nodes SET sessions = ? WHERE id = ?'),
    };
    setInterval(() => this._flowControl(), 250).unref();
  }

  // ---------- node state ----------

  nodeView(row) {
    const conn = this.agents.get(row.id);
    return {
      id: row.id,
      name: row.name,
      created: row.created,
      lastSeen: conn ? Date.now() : row.last_seen,
      online: !!conn,
      info: row.info ? JSON.parse(row.info) : null,
      sessions: row.sessions ? JSON.parse(row.sessions) : [],
      metrics: conn ? this.metrics.get(row.id) || null : null,
      history: conn ? this.history.get(row.id) || [] : [],
      update: this.updating.get(row.id) || null,
    };
  }

  snapshot() {
    return this.stmts.nodes.all().map((r) => this.nodeView(r));
  }

  pushState() {
    if (this._stateTimer) return;
    this._stateTimer = setTimeout(() => {
      this._stateTimer = null;
      const msg = JSON.stringify({ t: 'state', nodes: this.snapshot() });
      for (const ui of this.uis) if (ui.ws.readyState === 1) ui.ws.send(msg);
    }, 300);
  }

  broadcast(obj) {
    const msg = JSON.stringify(obj);
    for (const ui of this.uis) if (ui.ws.readyState === 1) ui.ws.send(msg);
  }

  // ---------- agents ----------

  authenticateAgent(header) {
    const m = /^Bearer\s+([^:\s]+):(\S+)$/.exec(header || '');
    if (!m) return null;
    const row = this.stmts.node.get(m[1]);
    if (!row || !safeEqual(row.secret_hash, sha256(m[2]))) return null;
    return row;
  }

  attachAgent(ws, row, remote) {
    const prev = this.agents.get(row.id);
    if (prev) { try { prev.ws.close(4000, 'replaced'); } catch {} }
    const conn = { ws, nodeId: row.id, pending: new Map(), alive: true, remote };
    this.agents.set(row.id, conn);
    this.db.event('info', row.id, `${row.name} connected from ${remote}`);
    this.stmts.seen.run(Date.now(), row.id);

    ws.on('pong', () => { conn.alive = true; });
    ws.on('message', (data, isBinary) => {
      if (isBinary) return;
      let msg;
      try { msg = JSON.parse(data.toString()); } catch { return; }
      this._onAgentMessage(conn, msg).catch((e) => this.log('agent msg error', e));
    });
    ws.on('close', () => {
      const u = this.updating.get(row.id);
      if (u?.phase === 'downloading') { u.phase = 'restarting'; u.restartingAt = Date.now(); }
      if (this.agents.get(row.id) === conn) {
        this.agents.delete(row.id);
        this.metrics.delete(row.id);
        this.stmts.seen.run(Date.now(), row.id);
        this.db.event('warn', row.id, `${row.name} disconnected`);
        for (const [, p] of conn.pending) p.reject(new Error('node disconnected'));
        for (const [gch, c] of this.channels) {
          if (c.nodeId === row.id) {
            this._toUi(c.ui, { t: 'term_exit', ch: c.uiCh, reason: 'node disconnected' });
            this.channels.delete(gch);
          }
        }
        this.pushState();
      }
    });
    this.sendConfig(row.id);
    this.pushState();
  }

  sendConfig(nodeId) {
    const conn = this.agents.get(nodeId);
    if (!conn) return;
    const row = this.stmts.node.get(nodeId);
    conn.ws.send(JSON.stringify({
      t: 'config',
      config: {
        nodeName: row.name,
        githubToken: this.db.get('github_token_sessions', ''),
        gitName: this.db.get('git_name', ''),
        gitEmail: this.db.get('git_email', ''),
        claudeArgs: this.db.get('claude_extra_args', ''),
        claudeMd: this.db.get('fleet_claude_md', ''),
        drive: this.driveConfig(),
      },
    }));
  }

  // Every node's drive gets the same configuration: the drive password, the Tailscale key it
  // joins with, and one DFS link per node (by Tailscale IP, so clients need no MagicDNS).
  // A node keeps its link while it is offline; its folder just can't be opened until it's back.
  driveNodes() {
    return this.stmts.nodes.all().map((r) => {
      let info = {};
      try { info = JSON.parse(r.info || '{}'); } catch {}
      return { id: r.id, name: r.name, created: r.created, online: this.agents.has(r.id), tailscaleIp: info.tailscaleIp || null, drive: info.drive || null };
    });
  }

  driveConfig() {
    const password = this.db.get('drive_password', '');
    if (!password) return null;
    return {
      password,
      authkey: this.db.get('ts_authkey', ''),
      links: this.driveNodes().filter((n) => n.drive?.ip).map((n) => ({ name: n.name, host: n.drive.ip })),
    };
  }

  broadcastConfig() { for (const id of this.agents.keys()) this.sendConfig(id); }

  async _onAgentMessage(conn, msg) {
    switch (msg.t) {
      case 'hello': {
        // A freshly started agent may not know its drive's state yet: keep the last one.
        const prev = this.stmts.node.get(conn.nodeId);
        const info = { ...(msg.info || {}) };
        if (!info.drive) { try { info.drive = JSON.parse(prev?.info || '{}').drive || null; } catch {} }
        this.stmts.info.run(JSON.stringify(info), Date.now(), conn.nodeId);
        this._updateArrived(conn.nodeId, msg.info || {});
        this.pushState();
        break;
      }
      case 'metrics': {
        const m = { ...msg.m, ts: Date.now() };
        this.metrics.set(conn.nodeId, m);
        // Short aggregate history for trend lines: 120 samples × 5s = 10 minutes.
        const hist = this.history.get(conn.nodeId) || [];
        const g = m.gpus || [];
        hist.push({
          t: m.ts,
          cpu: m.cpu ?? 0,
          mem: m.mem?.total ? m.mem.used / m.mem.total * 100 : 0,
          gpu: g.length ? g.reduce((a, x) => a + (x.util || 0), 0) / g.length : null,
          vram: g.length ? g.reduce((a, x) => a + (x.memUsed || 0), 0) / Math.max(1, g.reduce((a, x) => a + (x.memTotal || 0), 0)) * 100 : null,
        });
        if (hist.length > 120) hist.splice(0, hist.length - 120);
        this.history.set(conn.nodeId, hist);
        this.stmts.seen.run(Date.now(), conn.nodeId);
        this.pushState();
        break;
      }
      case 'info': {
        const row = this.stmts.node.get(conn.nodeId);
        const old = row.info ? JSON.parse(row.info) : {};
        const info = { ...old, ...msg.info };
        this.stmts.info.run(JSON.stringify(info), Date.now(), conn.nodeId);
        // A drive that came up or moved changes everyone's links.
        if (msg.info?.drive && msg.info.drive.ip !== old.drive?.ip) {
          if (msg.info.drive.ip) this.db.event('info', conn.nodeId, `${row.name}: drive online at ${msg.info.drive.ip}`);
          this.broadcastConfig();
        }
        this.pushState();
        break;
      }
      case 'sessions':
        this.stmts.sessions.run(JSON.stringify(msg.list || []), conn.nodeId);
        this.pushState();
        break;
      case 'update_result': {
        const u = this.updating.get(conn.nodeId);
        if (!u || u.phase !== 'downloading') break;
        const row = this.stmts.node.get(conn.nodeId);
        if (msg.code === 0) {
          Object.assign(u, { phase: 'done', to: u.from, noop: true, endedAt: Date.now() });
          this.db.event('info', conn.nodeId, `${row.name}: agent already on the latest build; nothing to update`);
        } else {
          Object.assign(u, { phase: 'failed', endedAt: Date.now(), error: `The update helper exited with code ${msg.code}.`, log: msg.log || null });
          this.db.event('warn', conn.nodeId, `${row.name}: agent update failed (exit ${msg.code})`);
        }
        this.pushState();
        break;
      }
      case 'rpc_res': {
        const p = conn.pending.get(msg.id);
        if (!p) return;
        conn.pending.delete(msg.id);
        if (msg.ok) p.resolve(msg.result);
        else p.reject(Object.assign(new Error(msg.error || 'rpc failed'), { remote: true }));
        break;
      }
      case 'term_data':
      case 'term_exit': {
        const c = this.channels.get(msg.ch);
        if (!c) {
          if (msg.t === 'term_data') conn.ws.send(JSON.stringify({ t: 'term_close', ch: msg.ch }));
          return;
        }
        this._toUi(c.ui, { ...msg, ch: c.uiCh });
        if (msg.t === 'term_exit') this.channels.delete(msg.ch);
        break;
      }
      case 'req': {
        // requests initiated by an agent (fleet CLI inside a container)
        try {
          const result = await this._agentRequest(conn, msg.method, msg.params || {});
          conn.ws.send(JSON.stringify({ t: 'res', id: msg.id, ok: true, result }));
        } catch (e) {
          conn.ws.send(JSON.stringify({ t: 'res', id: msg.id, ok: false, error: e.message }));
        }
        break;
      }
      case 'jobs':
        this.jobs?.agentJobs(conn.nodeId, msg.list);
        break;
      case 'event':
        this.db.event(msg.level || 'info', conn.nodeId, String(msg.text || '').slice(0, 2000));
        this.broadcast({ t: 'event', nodeId: conn.nodeId, level: msg.level || 'info', text: msg.text, ts: Date.now() });
        break;
    }
  }

  async _agentRequest(conn, method, params) {
    const self = this.stmts.node.get(conn.nodeId);
    switch (method) {
      case 'fleet.serverUpdate':
        if (!this.serverUpdate) throw new Error('control plane self-update is not configured');
        return this.serverUpdate(`${self.name}/${params.from || '?'}`);
      case 'fleet.session': {
        // `fleet new|start|stop` from a session: create or run a session on any node.
        const action = String(params.action || '');
        if (!['create', 'start', 'stop', 'delete'].includes(action)) throw new Error(`unknown session action ${action}`);
        const rows = this.stmts.nodes.all();
        const args = params.args || {};
        let node;
        if (params.node) {
          node = rows.find((r) => r.name.toLowerCase() === String(params.node).toLowerCase());
          if (!node) throw new Error(`unknown node "${params.node}" (nodes: ${rows.map((r) => r.name).join(', ')})`);
        } else {
          // start/stop by session name alone: find the node that has it
          const has = rows.filter((r) => { try { return JSON.parse(r.sessions || '[]').some((s) => s.name === args.name); } catch { return false; } });
          if (has.length !== 1) throw new Error(has.length ? `${args.name} exists on ${has.map((r) => r.name).join(' and ')}; use <node>/<name>` : `no session named ${args.name}`);
          node = has[0];
        }
        if (action === 'delete' && node.id === conn.nodeId && args.name === params.from) throw new Error('a session cannot delete itself');
      if (action === 'create') args.createdBy = `${self.name}/${params.from || '?'}`;
      let result = await this.rpc(node.id, `session.${action}`, args, action === 'create' || action === 'delete' ? 300_000 : RPC_TIMEOUT);
      // A node nobody has signed in to Claude on runs sessions that never reach Remote Control,
      // so they never show up in ListAgents. Say so instead of leaving the caller waiting.
      let loggedIn = null;
      try { loggedIn = JSON.parse(node.info || '{}').claude?.loggedIn; } catch {}
      if ((action === 'create' || action === 'start') && loggedIn === false) {
        const warning = `${node.name} is not signed in to Claude, so ${args.name} won't appear in ListAgents. Ask the user to open ${node.name} in the web UI and use "Sign in to Claude", then restart the session (fleet stop/start).`;
        result = { ...(result && typeof result === 'object' ? result : { ok: result }), warning };
      }
        const text = `${self.name}/${params.from || '?'} ${{ create: 'created', start: 'started', stop: 'stopped', delete: 'deleted' }[action]} session ${node.name}/${args.name}${action === 'delete' && result?.folderDeleted ? ` and /workspace/${result.folder}` : ''}`;
        this.db.event('info', node.id, text);
        this.broadcast({ t: 'event', nodeId: node.id, level: 'info', text, ts: Date.now() });
        return result;
      }
      case 'fleet.job': {
        // `fleet job ...` from a session. Placing and starting happen here; the job's own server
        // (run by the submitting session) serves the work and reports progress.
        if (!this.jobs) throw new Error('jobs are not available');
        const by = `${self.name}/${params.from || '?'}`;
        switch (params.action) {
          case 'submit': return this.jobs.submit(params.spec, by);
          case 'list': return this.jobs.list(Number(params.limit) || 50);
          case 'show': return this.jobs.view(this.jobs.show(params.id));
          case 'cancel': return this.jobs.cancel(params.id, by);
          case 'report': return this.jobs.report(params.id, params.report || {});
          case 'nodes': return this.jobs.nodes();
          case 'pack-begin': return this.runs.packageBegin(params.name, by);
          case 'pack-finish': return this.runs.packageFinish(params.id, { key: params.key, meta: params.meta });
          case 'packages': return this.runs.packages();
          case 'fetch': return { ...this.runs.readToken(this.jobs.show(params.id).id) };
          default: throw new Error(`unknown job action ${params.action}`);
        }
      }
      default:
        throw new Error(`unknown method ${method}`);
    }
  }

  rpc(nodeId, method, params = {}, timeout = RPC_TIMEOUT) {
    const conn = this.agents.get(nodeId);
    if (!conn) return Promise.reject(Object.assign(new Error('node is offline'), { status: 409 }));
    const id = crypto.randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        conn.pending.delete(id);
        reject(Object.assign(new Error(`${method} timed out`), { status: 504 }));
      }, timeout);
      conn.pending.set(id, {
        resolve: (v) => { clearTimeout(timer); resolve(v); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
      conn.ws.send(JSON.stringify({ t: 'rpc', id, method, params }));
    });
  }

  disconnectNode(nodeId, reason = 'removed') {
    const conn = this.agents.get(nodeId);
    if (conn) {
      try { conn.ws.send(JSON.stringify({ t: 'revoked', reason })); } catch {}
      try { conn.ws.close(4001, reason); } catch {}
    }
  }

  // ---------- agent updates ----------
  // downloading (helper pulls the image while the agent still runs) →
  // restarting (agent container is being recreated, socket closed) →
  // done (agent came back on a new build) | failed.
  async startUpdate(nodeId) {
    const row = this.stmts.node.get(nodeId);
    if (!row) throw Object.assign(new Error('no such node'), { status: 404 });
    const cur = this.updating.get(nodeId);
    if (cur && (cur.phase === 'downloading' || cur.phase === 'restarting')) return cur;
    const busy = this.jobs?.busyOn(nodeId) || [];
    if (busy.length) throw Object.assign(new Error(`${row.name} is running job ${busy.map((j) => j.id).join(', ')}; an update would cut it off. Cancel it or wait until it ends.`), { status: 409 });
    const info = row.info ? JSON.parse(row.info) : {};
    const u = { phase: 'downloading', startedAt: Date.now(), from: info.build || null, to: null, error: null };
    this.updating.set(nodeId, u);
    this.pushState();
    try {
      await this.rpc(nodeId, 'node.update', {}, 60_000);
      this.db.event('info', nodeId, `${row.name}: agent update started (from ${(u.from || 'unknown build').slice(0, 7)})`);
    } catch (e) {
      Object.assign(u, { phase: 'failed', error: e.message, endedAt: Date.now() });
      this.db.event('warn', nodeId, `${row.name}: agent update failed to start: ${e.message}`);
      this.pushState();
      throw e;
    }
    return u;
  }

  _updateArrived(nodeId, info) {
    const u = this.updating.get(nodeId);
    if (!u || (u.phase !== 'restarting' && u.phase !== 'downloading')) return;
    const row = this.stmts.node.get(nodeId);
    if (u.phase === 'downloading') return; // a plain reconnect before the restart
    if (info.build && info.build !== u.from) {
      Object.assign(u, { phase: 'done', to: info.build, endedAt: Date.now() });
      this.db.event('info', nodeId, `${row.name}: agent updated ${(u.from || '?').slice(0, 7)} → ${info.build.slice(0, 7)}`);
      this.broadcast({ t: 'event', nodeId, level: 'info', text: `${row.name} updated to ${info.build.slice(0, 7)}`, ts: Date.now() });
    } else {
      Object.assign(u, { phase: 'failed', to: info.build || null, endedAt: Date.now(), error: 'The agent came back on the same build. Either no newer image was published yet, or the pull failed.', log: info.updateLog || null });
      this.db.event('warn', nodeId, `${row.name}: agent update did not change the build`);
    }
  }

  _updateWatchdog() {
    const now = Date.now();
    for (const [id, u] of this.updating) {
      if ((u.phase === 'downloading' || u.phase === 'restarting') && now - u.startedAt > 20 * 60_000) {
        Object.assign(u, { phase: 'failed', error: 'Timed out after 20 minutes. Check "fleet-worker logs" on the machine.', endedAt: now });
        this.db.event('warn', id, 'agent update timed out');
        this.pushState();
      }
      if ((u.phase === 'done' || u.phase === 'failed') && now - (u.endedAt || now) > 30 * 60_000) { this.updating.delete(id); this.pushState(); }
    }
  }

  heartbeat() {
    this._updateWatchdog();
    for (const conn of this.agents.values()) {
      if (!conn.alive) { conn.ws.terminate(); continue; }
      conn.alive = false;
      try { conn.ws.ping(); } catch {}
    }
    for (const ui of this.uis) {
      if (!ui.alive) { ui.ws.terminate(); continue; }
      ui.alive = false;
      try { ui.ws.ping(); } catch {}
    }
  }

  // ---------- browsers ----------

  attachUi(ws) {
    const ui = { ws, id: randomToken(6), alive: true };
    this.uis.add(ui);
    ws.on('pong', () => { ui.alive = true; });
    ws.send(JSON.stringify({ t: 'state', nodes: this.snapshot() }));
    ws.on('message', (data, isBinary) => {
      if (isBinary) return;
      let msg;
      try { msg = JSON.parse(data.toString()); } catch { return; }
      this._onUiMessage(ui, msg);
    });
    ws.on('close', () => {
      this.uis.delete(ui);
      for (const [gch, c] of this.channels) {
        if (c.ui === ui) {
          this.agents.get(c.nodeId)?.ws.send(JSON.stringify({ t: 'term_close', ch: gch }));
          this.channels.delete(gch);
        }
      }
    });
  }

  _toUi(ui, obj) {
    if (ui.ws.readyState === 1) ui.ws.send(JSON.stringify(obj));
  }

  _onUiMessage(ui, msg) {
    const gch = `${ui.id}:${msg.ch}`;
    switch (msg.t) {
      case 'term_open': {
        const conn = this.agents.get(msg.node);
        if (!conn) { this._toUi(ui, { t: 'term_exit', ch: msg.ch, reason: 'node is offline' }); return; }
        this.channels.set(gch, { ui, uiCh: msg.ch, nodeId: msg.node, paused: false });
        conn.ws.send(JSON.stringify({ t: 'term_open', ch: gch, target: msg.target, cols: msg.cols, rows: msg.rows }));
        break;
      }
      case 'term_in':
      case 'term_resize':
      case 'term_close': {
        const c = this.channels.get(gch);
        if (!c || c.ui !== ui) return;
        const conn = this.agents.get(c.nodeId);
        if (conn) conn.ws.send(JSON.stringify({ ...msg, ch: gch }));
        if (msg.t === 'term_close') this.channels.delete(gch);
        break;
      }
      case 'ping':
        this._toUi(ui, { t: 'pong' });
        break;
    }
  }

  // Pause pty output when a browser can't keep up, resume once it drains.
  _flowControl() {
    for (const [gch, c] of this.channels) {
      const buffered = c.ui.ws.bufferedAmount;
      const conn = this.agents.get(c.nodeId);
      if (!conn) continue;
      if (!c.paused && buffered > UI_HIGH_WATER) {
        c.paused = true;
        conn.ws.send(JSON.stringify({ t: 'term_pause', ch: gch }));
      } else if (c.paused && buffered < UI_LOW_WATER) {
        c.paused = false;
        conn.ws.send(JSON.stringify({ t: 'term_resume', ch: gch }));
      }
    }
  }
}
