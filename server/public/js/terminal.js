import { h, icon, modal } from './lib.js';
import { openChannel, store } from './store.js';

const THEME = {
  background: '#0d1014', foreground: '#d7dde4', cursor: '#e88d6f', cursorAccent: '#0d1014',
  selectionBackground: 'rgba(217,119,87,0.35)',
  black: '#1c2128', red: '#ef6b62', green: '#4cc38a', yellow: '#e5b454', blue: '#64a0f0', magenta: '#c08de8', cyan: '#4fc3c9', white: '#c9d1d9',
  brightBlack: '#5c6570', brightRed: '#ff8a80', brightGreen: '#6fdaa4', brightYellow: '#f2cb72', brightBlue: '#8bb9ff', brightMagenta: '#d6abff', brightCyan: '#74dbe0', brightWhite: '#f0f3f6',
};

// A browser terminal attached to a tmux session on a worker. Survives
// websocket drops, node restarts and session restarts by re-attaching.
export class TerminalView {
  constructor(host, { node, target, onTitle, autoReconnect = true }) {
    this.host = host;
    this.node = node;
    this.target = target;
    this.autoReconnect = autoReconnect;
    this.disposed = false;
    this.wrap = host.parentElement;
    this.overlay = null;

    const fontSize = Number(localStorage.getItem('fleet.fontSize')) || (innerWidth < 700 ? 12 : 13.5);
    this.term = new window.Terminal({
      fontFamily: '"JetBrains Mono", "SF Mono", "Cascadia Code", Menlo, Consolas, "D2Coding", "Noto Sans Mono CJK KR", monospace',
      fontSize,
      lineHeight: 1.15,
      cursorBlink: true,
      allowProposedApi: true,
      scrollback: 5000,
      theme: THEME,
      macOptionIsMeta: true,
      rightClickSelectsWord: true,
      drawBoldTextInBrightColors: false,
    });
    this.fit = new window.FitAddon.FitAddon();
    this.term.loadAddon(this.fit);
    this.term.loadAddon(new window.WebLinksAddon.WebLinksAddon((e, uri) => window.open(uri, '_blank', 'noopener')));
    try {
      const u = new window.Unicode11Addon.Unicode11Addon();
      this.term.loadAddon(u);
      this.term.unicode.activeVersion = '11';
    } catch {}
    this.term.open(host);
    try {
      const gl = new window.WebglAddon.WebglAddon();
      gl.onContextLoss(() => gl.dispose());
      this.term.loadAddon(gl);
    } catch {}
    if (onTitle) this.term.onTitleChange(onTitle);

    this.term.attachCustomKeyEventHandler((e) => {
      if (e.type !== 'keydown') return true;
      // Shift+Enter inserts a newline in Claude Code's prompt instead of submitting.
      if (e.key === 'Enter' && e.shiftKey && !e.ctrlKey && !e.altKey) { this.chan?.write('\x1b\r'); return false; }
      const mod = e.ctrlKey || e.metaKey;
      if (mod && (e.key === 'c' || e.key === 'C') && this.term.hasSelection() && (e.shiftKey || e.metaKey || e.ctrlKey)) {
        navigator.clipboard?.writeText(this.term.getSelection());
        this.term.clearSelection();
        return false;
      }
      if (mod && (e.key === 'v' || e.key === 'V')) return false; // let the browser fire a paste event
      return true;
    });
    this.term.onData((d) => this.chan?.write(d));
    this.term.onBinary((d) => this.chan?.write(d));

    this.fitNow();
    this.ro = new ResizeObserver(() => this.scheduleFit());
    this.ro.observe(host);
    this.connect();
  }

  fitNow() {
    try { this.fit.fit(); } catch {}
  }

  scheduleFit() {
    clearTimeout(this._fitT);
    this._fitT = setTimeout(() => {
      if (this.disposed) return;
      this.fitNow();
      if (this.chan && (this.term.cols !== this._lc || this.term.rows !== this._lr)) {
        this._lc = this.term.cols; this._lr = this.term.rows;
        this.chan.resize(this.term.cols, this.term.rows);
      }
    }, 60);
  }

  connect() {
    if (this.disposed) return;
    this.hideOverlay();
    this.fitNow();
    this._lc = this.term.cols; this._lr = this.term.rows;
    let gotData = false;
    this.chan = openChannel(this.node, this.target, this.term.cols, this.term.rows, {
      onData: (d) => {
        if (!gotData) { gotData = true; this.term.reset(); this.hideOverlay(); }
        this.term.write(d);
      },
      onExit: (msg) => this.onEnded(msg?.reason),
      onDisconnect: () => this.showOverlay('Connection lost', 'Reconnecting to the fleet server…', true),
      onReconnect: () => { this.chan?.close(); this.connect(); },
    });
    this.loadingTimer = setTimeout(() => { if (!gotData) this.showOverlay('Attaching…', 'Waiting for the session to start.', true); }, 700);
  }

  onEnded(reason) {
    clearTimeout(this.loadingTimer);
    if (this.disposed) return;
    this.chan = null;
    if (!this.autoReconnect) { this.showOverlay('Terminal closed', reason || 'The process exited.', false); return; }
    const node = store.node(this.node);
    if (!node?.online) {
      this.showOverlay('Node offline', `${node?.name || 'The node'} is not connected. Re-attaching when it comes back.`, true);
      this.waitForNode();
      return;
    }
    this.showOverlay('Session restarted', reason || 'Re-attaching…', true);
    clearTimeout(this.retryT);
    this.retryT = setTimeout(() => this.connect(), 1500);
  }

  waitForNode() {
    clearTimeout(this.retryT);
    this.retryT = setTimeout(() => {
      if (this.disposed) return;
      if (store.node(this.node)?.online) this.connect(); else this.waitForNode();
    }, 2000);
  }

  showOverlay(title, text, spinning) {
    this.hideOverlay();
    this.overlay = h('div.term-overlay', h('div.box',
      spinning ? h('span.spinner', { style: { width: '22px', height: '22px', marginBottom: '12px' } }) : null,
      h('h2', title), h('p', text),
      !spinning && h('button.btn', { onclick: () => this.connect() }, icon('refresh'), 'Reconnect')));
    this.wrap.append(this.overlay);
  }

  hideOverlay() { this.overlay?.remove(); this.overlay = null; }

  send(data) { this.chan?.write(data); this.term.focus(); }
  focus() { this.term.focus(); }

  setFontSize(delta) {
    const s = Math.max(9, Math.min(24, this.term.options.fontSize + delta));
    this.term.options.fontSize = s;
    localStorage.setItem('fleet.fontSize', s);
    this.scheduleFit();
  }

  dispose() {
    this.disposed = true;
    clearTimeout(this.retryT);
    clearTimeout(this.loadingTimer);
    this.ro.disconnect();
    this.chan?.close();
    this.term.dispose();
    this.hideOverlay();
  }
}

// Extra keys for touch devices, where Esc/Tab/arrows/ctrl are hard to type.
export function keybar(tv) {
  const keys = [
    ['Esc', '\x1b'], ['Tab', '\t'], ['⇧Tab', '\x1b[Z'], ['↑', '\x1b[A'], ['↓', '\x1b[B'], ['←', '\x1b[D'], ['→', '\x1b[C'],
    ['^C', '\x03'], ['^D', '\x04'], ['^R', '\x12'], ['⏎', '\r'], ['newline', '\x1b\r'], ['/', '/'],
  ];
  const paste = h('button', { type: 'button', onclick: () => pasteDialog(tv) }, 'Paste');
  return h('div.keybar', paste, keys.map(([label, seq]) => h('button', {
    type: 'button',
    onmousedown: (e) => e.preventDefault(),
    onclick: () => tv.send(seq),
  }, label)));
}

// Phones can't paste into xterm's hidden textarea, and the clipboard API needs
// HTTPS. A regular textarea accepts a long-press paste everywhere.
export function pasteDialog(tv) {
  const ta = h('textarea.input', { rows: 4, placeholder: 'Long-press here and paste', autocapitalize: 'off', autocorrect: 'off', spellcheck: false });
  modal({
    title: 'Paste into terminal',
    body: h('div', ta, h('label.check', { style: { marginTop: '10px' } }, h('input', { type: 'checkbox', id: 'paste-enter' }), h('span', 'Press Enter after pasting'))),
    actions: [
      { label: 'Cancel' },
      {
        label: 'Paste', kind: 'primary',
        run: async () => {
          if (!ta.value) return false;
          tv.send(`\x1b[200~${ta.value}\x1b[201~`);
          if (document.getElementById('paste-enter')?.checked) setTimeout(() => tv.send('\r'), 150);
        },
      },
    ],
  });
}
