import { h, mount, icon, api, toast } from './lib.js';
import { store, subscribe, connect, disconnect } from './store.js';
import * as V from './views.js';
import * as R from './runs.js';
import { upd, loadUpdates, onConnectionChange, nodesBehind, serverBehind } from './updates.js';

const app = document.getElementById('app');
let current = null; // { el, update, dispose }
let shell = null;

const routes = [
  [/^\/?$/, () => V.overview()],
  [/^\/sessions$/, () => V.sessions()],
  [/^\/s\/([^/]+)\/([^/]+)$/, (m) => V.sessionView(m[1], decodeURIComponent(m[2]))],
  [/^\/nodes$/, () => V.nodes()],
  [/^\/jobs$/, () => V.jobs()],
  [/^\/jobs\/p\/(.+)$/, (m) => R.projectView(decodeURIComponent(m[1]))],
  [/^\/jobs\/([0-9a-f]{8})$/, (m) => R.runView(m[1])],
  [/^\/n\/([^/]+)$/, (m) => V.nodeView(m[1])],
  [/^\/n\/([^/]+)\/login$/, (m) => V.loginView(m[1])],
  [/^\/n\/([^/]+)\/(shell|login-term)$/, (m) => V.auxTerminal(m[1], m[2] === 'login-term' ? 'login' : m[2])],
  [/^\/add$/, () => V.addWorker()],
  [/^\/settings$/, () => V.settings()],
];

function buildShell() {
  const navLink = (href, ico, label, countId) => h('a', { href, 'data-nav': href }, icon(ico, 16), label, countId && h('span.count', { id: countId }));
  const nodesNav = h('div.nav-nodes');
  const conn = h('span.dot');
  const connText = h('span', 'Connecting…');
  const sidebar = h('aside.sidebar',
    h('div.brand', h('div.brand-mark', icon('terminal', 16)), h('div', 'Claude Fleet', h('small', 'Agent control plane')),
      h('button.btn.ghost.icon.nav-close', { 'aria-label': 'Close menu', onclick: () => closeDrawer() }, '✕')),
    h('nav.nav',
      navLink('#/', 'grid', 'Overview'),
      navLink('#/sessions', 'terminal', 'Sessions', 'nav-sessions'),
      navLink('#/nodes', 'server', 'Nodes', 'nav-nodes'),
      navLink('#/jobs', 'cpu', 'Jobs'),
      navLink('#/add', 'plus', 'Add worker'),
      navLink('#/settings', 'settings', 'Settings')),
    h('div.nav-section', 'Nodes'),
    nodesNav,
    h('div.sidebar-foot', conn, connText, h('span.spacer'),
      !/ClaudeFleetApp/.test(navigator.userAgent) && h('a.btn.ghost.sm.icon', { href: '/download/android', title: 'Get the Android app' }, icon('download')),
      h('button.btn.ghost.sm.icon', { title: 'Sign out', onclick: async () => { await api('/logout', { method: 'POST' }).catch(() => {}); disconnect(); location.hash = '#/login'; } }, icon('logout'))));
  const main = h('main.main');
  const topbar = h('div.topbar',
    h('button.btn.ghost.icon', { onclick: () => openDrawer(), 'aria-label': 'Menu' }, icon('menu', 18)),
    h('b', 'Claude Fleet'));
  const outlet = h('div', { style: { flex: '1', minHeight: '0', display: 'flex', flexDirection: 'column' } });
  main.append(topbar, outlet);
  const backdrop = h('div.nav-backdrop', { onclick: () => closeDrawer() });
  const root = h('div.shell', sidebar, backdrop, main);

  // Mobile drawer. Opening pushes a history entry so the phone's Back button
  // (and the Android app's) closes it; tapping outside, ✕, Esc or swiping left too.
  const isOpen = () => root.classList.contains('nav-open');
  function openDrawer() {
    if (isOpen()) return;
    root.classList.add('nav-open');
    history.pushState({ fleetDrawer: true }, '');
  }
  function closeDrawer(thenHash) {
    if (!isOpen()) { if (thenHash) location.hash = thenHash; return; }
    root.classList.remove('nav-open');
    if (history.state?.fleetDrawer) {
      if (thenHash) addEventListener('popstate', () => { location.hash = thenHash; }, { once: true });
      history.back();
    } else if (thenHash) location.hash = thenHash;
  }
  addEventListener('popstate', () => { if (isOpen()) root.classList.remove('nav-open'); });
  addEventListener('keydown', (e) => { if (e.key === 'Escape' && isOpen()) closeDrawer(); });
  sidebar.addEventListener('click', (e) => {
    const a = e.target.closest('a[href^="#"]');
    if (!a || !isOpen()) return;
    e.preventDefault();
    closeDrawer(a.getAttribute('href'));
  });
  let touchX = null;
  sidebar.addEventListener('touchstart', (e) => { touchX = e.touches[0].clientX; }, { passive: true });
  sidebar.addEventListener('touchmove', (e) => {
    if (touchX !== null && e.touches[0].clientX - touchX < -60) { touchX = null; closeDrawer(); }
  }, { passive: true });

  const updateNav = () => {
    const hash = location.hash || '#/';
    for (const a of sidebar.querySelectorAll('[data-nav]')) {
      const href = a.getAttribute('data-nav');
      a.classList.toggle('active', href === '#/' ? hash === '#/' || hash === '#' : hash.startsWith(href) || (href === '#/sessions' && hash.startsWith('#/s/')) || (href === '#/nodes' && hash.startsWith('#/n/')));
    }
    const all = store.sessions();
    const sc = sidebar.querySelector('#nav-sessions');
    if (sc) sc.textContent = all.length ? `${all.filter((s) => s.running).length}/${all.length}` : '';
    const nc = sidebar.querySelector('#nav-nodes');
    if (nc) nc.replaceChildren(store.nodes.length ? `${store.nodes.filter((n) => n.online).length}/${store.nodes.length}` : '', nodesBehind().length ? h('span.upd-dot', { title: 'Updates available' }) : '');
    const sl = sidebar.querySelector('[data-nav="#/settings"]');
    sl?.querySelector('.upd-dot')?.remove();
    if (sl && serverBehind()) sl.append(h('span.upd-dot', { title: 'Control plane update available', style: { marginLeft: 'auto' } }));
    mount(nodesNav, store.nodes.map((n) => h('a.nav-node', {
      href: `#/n/${n.id}`, class: hash.startsWith(`#/n/${n.id}`) ? 'active' : '',
    }, h('span.dot', { class: n.online ? 'ok' : '' }), h('span.ellipsis', n.name), h('span.sub', n.sessions.length ? String(n.sessions.length) : ''))),
    !store.nodes.length && store.loaded ? h('div.faint.small', { style: { padding: '4px 10px' } }, 'No nodes yet') : null);
    conn.className = `dot ${store.connected ? 'ok' : 'warn'}`;
    connText.textContent = store.connected ? 'Live' : 'Reconnecting…';
  };
  return { root, outlet, updateNav };
}

async function route() {
  const path = (location.hash || '#/').slice(1) || '/';
  if (path === '/login') return showLogin();
  const me = await fetch('/api/me').then((r) => r.json()).catch(() => ({ authed: false }));
  if (!me.authed) { location.hash = '#/login'; return; }
  if (!shell) {
    shell = buildShell();
    mount(app, shell.root);
    connect();
    loadUpdates().catch(() => {});
  }
  current?.dispose?.();
  current = null;
  for (const [re, make] of routes) {
    const m = re.exec(path);
    if (m) { current = make(m); break; }
  }
  if (!current) current = V.notFound();
  mount(shell.outlet, current.el);
  shell.updateNav();
  current.update?.('state');
  if (!current.el.classList.contains('term-page')) current.el.scrollTop = 0;
}

// Refresh version info when an agent finishes updating, and re-render on new data.
const lastPhase = new Map();
upd.onChange = () => { if (shell) { shell.updateNav(); current?.update?.('updates'); } };
subscribe((kind, data) => {
  if (!shell) return;
  if (kind === 'conn') onConnectionChange();
  if (kind === 'state') {
    for (const n of store.nodes) {
      const p = n.update?.phase || null;
      if (lastPhase.has(n.id) && lastPhase.get(n.id) !== p && (p === 'done' || p === 'failed')) {
        toast(p === 'failed' ? `${n.name}: agent update failed` : n.update.noop ? `${n.name}: already on the latest build` : `${n.name}: agent updated to ${n.update.to?.slice(0, 7)}`, p === 'done' ? 'ok' : 'err', 8000);
        loadUpdates(true).catch(() => {});
      }
      lastPhase.set(n.id, p);
    }
  }
  shell.updateNav();
  current?.update?.(kind, data);
  if (kind === 'event' && data.level === 'warn') toast(data.text, 'err');
});

async function showLogin() {
  current?.dispose?.();
  current = null;
  if (shell) { disconnect(); shell = null; }
  const me = await fetch('/api/me').then((r) => r.json()).catch(() => ({}));
  if (me.authed) { location.hash = '#/'; return; }
  const setup = me.setup;
  const pw = h('input.input', { type: 'password', autocomplete: setup ? 'new-password' : 'current-password', placeholder: setup ? 'Choose an admin password (10+ chars)' : 'Admin password', required: true });
  const err = h('div.small', { style: { color: 'var(--err)', minHeight: '20px', marginTop: '8px' } });
  const btn = h('button.btn.primary', { type: 'submit', style: { width: '100%', marginTop: '6px' } }, setup ? 'Create admin password' : 'Sign in');
  const form = h('form', {
    onsubmit: async (e) => {
      e.preventDefault();
      err.textContent = '';
      btn.disabled = true;
      try {
        await api(setup ? '/setup' : '/login', { method: 'POST', body: { password: pw.value } });
        location.hash = '#/';
      } catch (e2) { err.textContent = e2.message; pw.select(); } finally { btn.disabled = false; }
    },
  }, h('div.field', h('label', 'Password'), pw), err, btn);
  mount(app, h('div.auth-wrap', h('div.card.auth-card',
    h('div.brand', h('div.brand-mark', icon('terminal', 16)), h('div', 'Claude Fleet', h('small', setup ? 'First-time setup' : 'Sign in to the control plane'))),
    form)));
  setTimeout(() => pw.focus(), 20);
}

addEventListener('hashchange', route);
route();
