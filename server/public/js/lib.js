// Small DOM + UI toolkit (no framework).

export function h(tag, props, ...children) {
  const [name, ...classes] = tag.split('.');
  const el = document.createElement(name || 'div');
  if (classes.length) el.className = classes.join(' ');
  if (props !== null && props !== undefined && (typeof props !== 'object' || props instanceof Node || Array.isArray(props))) {
    children.unshift(props);
    props = null;
  }
  for (const [k, v] of Object.entries(props || {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') el.className = [el.className, v].filter(Boolean).join(' ');
    else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
    else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v);
    else if (k === 'html') el.innerHTML = v;
    else if (k in el && k !== 'list' && k !== 'form') { try { el[k] = v; } catch { el.setAttribute(k, v); } }
    else el.setAttribute(k, v === true ? '' : v);
  }
  append(el, children);
  return el;
}

function append(el, children) {
  for (const c of children.flat(Infinity)) {
    if (c === null || c === undefined || c === false || c === true) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
}

export function mount(el, ...children) {
  el.replaceChildren();
  append(el, children);
  return el;
}

// ---------- icons (lucide-style strokes) ----------
const P = {
  grid: 'M3 3h7v7H3zM14 3h7v7h-7zM14 14h7v7h-7zM3 14h7v7H3z',
  terminal: 'M4 17l6-5-6-5M12 19h8',
  server: 'M2 5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v4a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2zM2 15a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v4a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2zM6 7h.01M6 17h.01',
  message: 'M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z',
  plus: 'M12 5v14M5 12h14',
  settings: 'M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06A1.65 1.65 0 0 0 4.68 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.68a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z',
  play: 'M6 4l14 8-14 8z',
  stop: 'M6 6h12v12H6z',
  restart: 'M3 12a9 9 0 1 0 3-6.7L3 8M3 3v5h5',
  trash: 'M3 6h18M8 6V4h8v2M19 6l-1 14H6L5 6',
  copy: 'M9 9h11v11H9zM5 15H4V4h11v1',
  check: 'M20 6L9 17l-5-5',
  external: 'M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6M15 3h6v6M10 14L21 3',
  more: 'M12 6h.01M12 12h.01M12 18h.01',
  send: 'M22 2L11 13M22 2l-7 20-4-9-9-4z',
  folder: 'M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z',
  git: 'M6 3v12M18 9a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM6 21a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM18 9a9 9 0 0 1-9 9',
  menu: 'M3 6h18M3 12h18M3 18h18',
  logout: 'M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4M16 17l5-5-5-5M21 12H9',
  key: 'M21 2l-2 2m-7.6 7.6a5.5 5.5 0 1 1-7.78 7.78 5.5 5.5 0 0 1 7.78-7.78zM15.5 7.5l3 3L22 7l-3-3',
  cpu: 'M4 4h16v16H4zM9 9h6v6H9zM9 1v3M15 1v3M9 20v3M15 20v3M20 9h3M20 14h3M1 9h3M1 14h3',
  maximize: 'M8 3H5a2 2 0 0 0-2 2v3M21 8V5a2 2 0 0 0-2-2h-3M3 16v3a2 2 0 0 0 2 2h3M16 21h3a2 2 0 0 0 2-2v-3',
  refresh: 'M23 4v6h-6M1 20v-6h6M3.5 9a9 9 0 0 1 14.8-3.4L23 10M1 14l4.7 4.4A9 9 0 0 0 20.5 15',
  user: 'M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2M12 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8z',
  activity: 'M22 12h-4l-3 9L9 3l-3 9H2',
  edit: 'M12 20h9M16.5 3.5a2.1 2.1 0 1 1 3 3L7 19l-4 1 1-4z',
  download: 'M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4M7 10l5 5 5-5M12 15V3',
};
export function icon(name, size = 15) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', size);
  svg.setAttribute('height', size);
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '2');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  const p = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  p.setAttribute('d', P[name] || '');
  svg.append(p);
  return svg;
}

// ---------- formatting ----------
export function bytes(n, digits = 1) {
  if (n === null || n === undefined || !Number.isFinite(n)) return '—';
  const u = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
  let i = 0;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return `${n.toFixed(i === 0 ? 0 : digits)} ${u[i]}`;
}
export function ago(ts) {
  if (!ts) return 'never';
  const s = Math.round((Date.now() - ts) / 1000);
  if (s < 5) return 'just now';
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}
export function duration(sec) {
  if (!sec) return '—';
  const d = Math.floor(sec / 86400), hh = Math.floor((sec % 86400) / 3600), m = Math.floor((sec % 3600) / 60);
  return d ? `${d}d ${hh}h` : hh ? `${hh}h ${m}m` : `${m}m`;
}
export const pct = (a, b) => (b ? Math.round((a / b) * 100) : 0);
export const clock = (ts) => new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
export const datetime = (ts) => new Date(ts).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });

export function meter(label, value, max, text) {
  const p = max ? Math.min(100, (value / max) * 100) : 0;
  return h('div.meter', h('span.k', label), h('div.bar', h('i', { class: p > 85 ? 'high' : p > 65 ? 'mid' : '', style: { width: `${p}%` } })), h('span.v', text));
}

// ---------- API ----------
export async function api(path, { method = 'GET', body } = {}) {
  const res = await fetch(`/api${path}`, {
    method,
    headers: { 'content-type': 'application/json', 'x-fleet': '1' },
    body: body === undefined ? undefined : JSON.stringify(body),
    credentials: 'same-origin',
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && path !== '/login') { location.hash = '#/login'; }
  if (!res.ok) throw new Error(data.error || `request failed (${res.status})`);
  return data;
}

export function rpc(nodeId, method, params) {
  return api(`/nodes/${nodeId}/rpc`, { method: 'POST', body: { method, params } }).then((r) => r.result);
}

// ---------- toasts ----------
export function toast(text, kind = 'ok', ms = 3500) {
  const el = h('div.toast', { class: kind }, h('span.dot'), h('div', text));
  document.getElementById('toasts').append(el);
  setTimeout(() => { el.style.transition = 'opacity .2s'; el.style.opacity = '0'; setTimeout(() => el.remove(), 220); }, ms);
}

// Run an async action on a button: spinner while running, toast on error.
export async function busy(btn, fn, okText) {
  const prev = [...btn.childNodes];
  btn.disabled = true;
  btn.replaceChildren(h('span.spinner'), ...(btn.classList.contains('icon') ? [] : [prev.filter((n) => n.nodeType === 3).map((n) => n.textContent).join('').trim() || '']));
  try {
    const r = await fn();
    if (okText) toast(okText);
    return r;
  } catch (e) {
    toast(e.message, 'err', 6000);
    throw e;
  } finally {
    btn.disabled = false;
    btn.replaceChildren(...prev);
  }
}

// ---------- modal ----------
export function modal({ title, text, body, actions = [], onClose, wide }) {
  const back = h('div.modal-back');
  const close = (v) => { back.remove(); document.removeEventListener('keydown', esc); onClose?.(v); };
  const esc = (e) => { if (e.key === 'Escape') close(); };
  document.addEventListener('keydown', esc);
  back.addEventListener('mousedown', (e) => { if (e.target === back) close(); });
  const m = h('div.modal', { role: 'dialog', 'aria-modal': 'true', style: wide ? { width: 'min(760px, 100%)' } : null },
    h('div.modal-head', h('h1', title), text && h('p', text)),
    body && h('div.modal-body', body),
    actions.length > 0 && h('div.modal-foot', actions.map((a) => {
      const b = h('button.btn', { class: a.kind || '', type: a.submit ? 'submit' : 'button' }, a.label);
      b.addEventListener('click', async () => {
        if (!a.run) return close(a.value);
        try { const v = await busy(b, a.run); if (v !== false) close(v); } catch {}
      });
      return b;
    })));
  back.append(m);
  document.body.append(back);
  setTimeout(() => m.querySelector('input:not([type=checkbox]), textarea, select')?.focus(), 30);
  return { close, el: m };
}

export function confirmDialog({ title, text, confirm = 'Confirm', danger }) {
  return new Promise((resolve) => {
    modal({
      title, text,
      actions: [
        { label: 'Cancel', value: false },
        { label: confirm, kind: danger ? 'danger' : 'primary', value: true },
      ],
      onClose: (v) => resolve(!!v),
    });
  });
}

// ---------- popup menu ----------
export function popupMenu(anchor, items) {
  document.querySelectorAll('.menu').forEach((m) => m.remove());
  const r = anchor.getBoundingClientRect();
  const menu = h('div.menu', items.map((it) => it === '-' ? h('div.sep') : h('button', {
    class: it.danger ? 'danger' : '',
    onclick: () => { menu.remove(); it.run(); },
  }, it.icon && icon(it.icon), it.label)));
  document.body.append(menu);
  const mw = menu.offsetWidth, mh = menu.offsetHeight;
  menu.style.left = `${Math.max(8, Math.min(innerWidth - mw - 8, r.right - mw))}px`;
  menu.style.top = `${r.bottom + mh + 6 > innerHeight ? r.top - mh - 6 : r.bottom + 6}px`;
  setTimeout(() => {
    const off = (e) => { if (!menu.contains(e.target)) { menu.remove(); document.removeEventListener('mousedown', off); } };
    document.addEventListener('mousedown', off);
  });
}

export async function copyText(text, btn) {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const ta = h('textarea', { value: text, style: { position: 'fixed', opacity: '0' } });
    document.body.append(ta); ta.select(); document.execCommand('copy'); ta.remove();
  }
  if (btn) {
    const prev = [...btn.childNodes];
    btn.replaceChildren(icon('check'), btn.classList.contains('icon') ? '' : 'Copied');
    setTimeout(() => btn.replaceChildren(...prev), 1400);
  } else toast('Copied to clipboard');
}

export function stateBadge(s) {
  if (!s) return null;
  const map = { working: ['accent', 'Working'], waiting: ['warn', 'Needs input'], idle: ['ok', 'Idle'], stopped: ['', 'Stopped'], starting: ['info', 'Starting'] };
  const [k, t] = map[s.state] || ['', s.state];
  return h('span.badge', { class: k }, h('span.dot', { class: s.state === 'working' ? 'working' : s.state === 'idle' ? 'ok' : s.state === 'waiting' ? 'warn' : '' }), t);
}

export function stateDot(s) {
  return h('span.dot', { class: s.state === 'working' ? 'working' : s.state === 'idle' ? 'ok' : s.state === 'waiting' || s.state === 'starting' ? 'warn' : '', title: s.state });
}
