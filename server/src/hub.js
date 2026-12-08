// The hub keeps one WebSocket per worker agent and any number of browser
// sockets, and relays terminal streams, RPCs and fleet messages between them.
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
    this._stateTimer = null;
    this.stmts = {
      node: db.raw.prepare('SELECT * FROM nodes WHERE id = ?'),
      nodes: db.raw.prepare('SELECT * FROM nodes ORDER BY name'),
      seen: db.raw.prepare('UPDATE nodes SET last_seen = ? WHERE id = ?'),
      info: db.raw.prepare('UPDATE nodes SET info = ?, last_seen = ? WHERE id = ?'),
      sessions: db.raw.prepare('UPDATE nodes SET sessions = ? WHERE id = ?'),
      insMsg: db.raw.prepare('INSERT INTO messages(ts, from_addr, to_addr, body, status, error) VALUES(?, ?, ?, ?, ?, ?)'),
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
      },
    }));
  }

  broadcastConfig() { for (const id of this.agents.keys()) this.sendConfig(id); }

  async _onAgentMessage(conn, msg) {
    switch (msg.t) {
      case 'hello': {
        this.stmts.info.run(JSON.stringify(msg.info || {}), Date.now(), conn.nodeId);
        this.pushState();
        break;
      }
      case 'metrics':
        this.metrics.set(conn.nodeId, { ...msg.m, ts: Date.now() });
        this.stmts.seen.run(Date.now(), conn.nodeId);
        this.pushState();
        break;
      case 'info': {
        const row = this.stmts.node.get(conn.nodeId);
        const info = { ...(row.info ? JSON.parse(row.info) : {}), ...msg.info };
        this.stmts.info.run(JSON.stringify(info), Date.now(), conn.nodeId);
        this.pushState();
        break;
      }
      case 'sessions':
        this.stmts.sessions.run(JSON.stringify(msg.list || []), conn.nodeId);
        this.pushState();
        break;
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
      case 'event':
        this.db.event(msg.level || 'info', conn.nodeId, String(msg.text || '').slice(0, 2000));
        this.broadcast({ t: 'event', nodeId: conn.nodeId, level: msg.level || 'info', text: msg.text, ts: Date.now() });
        break;
    }
  }

  async _agentRequest(conn, method, params) {
    const self = this.stmts.node.get(conn.nodeId);
    switch (method) {
      case 'fleet.list':
        return this.snapshot().map((n) => ({
          node: n.name,
          online: n.online,
          gpus: n.info?.gpus?.map((g) => g.name) || [],
          sessions: n.sessions.map((s) => ({ name: s.name, folder: s.folder, running: s.running, state: s.state })),
        }));
      case 'fleet.send': {
        const from = `${self.name}/${params.from || '?'}`;
        return this.sendMessage(from, params.to, params.body);
      }
      case 'fleet.serverUpdate':
        if (!this.serverUpdate) throw new Error('control plane self-update is not configured');
        return this.serverUpdate(`${self.name}/${params.from || '?'}`);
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

  resolveNode(nameOrId) {
    const rows = this.stmts.nodes.all();
    return rows.find((r) => r.id === nameOrId) || rows.find((r) => r.name === nameOrId)
      || rows.find((r) => r.name.toLowerCase() === String(nameOrId).toLowerCase());
  }

  async sendMessage(from, to, body) {
    body = String(body || '').trim();
    if (!body) throw new Error('empty message');
    if (body.length > 20000) throw new Error('message too long (max 20000 chars)');
    const m = /^([^/\s]+)\/([^/\s]+)$/.exec(String(to || ''));
    if (!m) throw new Error('address must be <node>/<session>');
    const node = this.resolveNode(m[1]);
    let status = 'delivered';
    let error = null;
    try {
      if (!node) throw new Error(`unknown node ${m[1]}`);
      const text = `[fleet message from ${from}]\n${body}\n(reply with: fleet send ${from} "<message>")`;
      await this.rpc(node.id, 'session.send', { name: m[2], text, enter: true });
    } catch (e) {
      status = 'failed';
      error = e.message;
    }
    const info = this.stmts.insMsg.run(Date.now(), from, to, body, status, error);
    const msg = { id: Number(info.lastInsertRowid), ts: Date.now(), from_addr: from, to_addr: to, body, status, error };
    this.broadcast({ t: 'message', msg });
    if (status === 'failed') throw new Error(error);
    return msg;
  }

  disconnectNode(nodeId, reason = 'removed') {
    const conn = this.agents.get(nodeId);
    if (conn) {
      try { conn.ws.send(JSON.stringify({ t: 'revoked', reason })); } catch {}
      try { conn.ws.close(4001, reason); } catch {}
    }
  }

  heartbeat() {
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
