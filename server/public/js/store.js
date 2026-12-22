// Live fleet state over one WebSocket, plus terminal channel multiplexing.
const listeners = new Set();
const channels = new Map();
let ws = null;
let chSeq = 1;
let retry = 500;
let pingTimer = null;

export const store = {
  nodes: [],
  connected: false,
  loaded: false,
  node(id) { return this.nodes.find((n) => n.id === id || n.name === id); },
  sessions() {
    return this.nodes.flatMap((n) => n.sessions.map((s) => ({ ...s, node: n })));
  },
};

export function subscribe(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}
const emit = (kind, data) => { for (const fn of listeners) { try { fn(kind, data); } catch (e) { console.error(e); } } };

export function connect() {
  if (ws && ws.readyState <= 1) return;
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  ws = new WebSocket(`${proto}://${location.host}/ws/ui`);
  ws.onopen = () => {
    store.connected = true;
    retry = 500;
    emit('conn');
    clearInterval(pingTimer);
    pingTimer = setInterval(() => send({ t: 'ping' }), 25_000);
    for (const ch of channels.values()) ch.onReconnect?.();
  };
  ws.onmessage = (ev) => {
    let msg;
    try { msg = JSON.parse(ev.data); } catch { return; }
    switch (msg.t) {
      case 'state':
        store.nodes = msg.nodes;
        store.loaded = true;
        emit('state');
        break;
      case 'term_data': channels.get(msg.ch)?.onData(msg.d); break;
      case 'term_exit': channels.get(msg.ch)?.onExit(msg); break;
      case 'event': emit('event', msg); break;
      case 'jobs': emit('jobs'); break;
      case 'run': emit('run', msg); break;
    }
  };
  ws.onclose = (ev) => {
    store.connected = false;
    clearInterval(pingTimer);
    emit('conn');
    for (const ch of channels.values()) ch.onDisconnect?.();
    if (ev.code === 1008 || ev.code === 4401) return;
    setTimeout(async () => {
      const me = await fetch('/api/me').then((r) => r.json()).catch(() => null);
      if (me && !me.authed) { location.hash = '#/login'; return; }
      connect();
    }, retry);
    retry = Math.min(retry * 2, 8000);
  };
}

export function disconnect() {
  if (ws) { ws.onclose = null; ws.close(); ws = null; }
  store.connected = false;
}

function send(obj) {
  if (ws && ws.readyState === 1) { ws.send(JSON.stringify(obj)); return true; }
  return false;
}

// Open a terminal channel. handlers: onData(str), onExit(msg), onReconnect(), onDisconnect()
export function openChannel(node, target, cols, rows, handlers) {
  const ch = String(chSeq++);
  channels.set(ch, handlers);
  const open = () => send({ t: 'term_open', ch, node, target, cols, rows });
  open();
  return {
    ch,
    write: (d) => send({ t: 'term_in', ch, d }),
    resize: (c, r) => send({ t: 'term_resize', ch, cols: c, rows: r }),
    reopen: (c, r) => { cols = c; rows = r; send({ t: 'term_open', ch, node, target, cols, rows }); },
    close: () => { send({ t: 'term_close', ch }); channels.delete(ch); },
  };
}
