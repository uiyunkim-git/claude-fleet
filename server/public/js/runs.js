// Runs in the web UI: one run's page (charts, images, logs, artifacts, details) and a project's
// comparison view (several runs' metrics overlaid). Data comes from runs.js on the server; the
// hub's {t:'run', id, what} messages say when something new arrived.
import { h, mount, icon, api, busy, confirmDialog, ago, duration } from './lib.js';

const TERMINAL = ['done', 'failed', 'cancelled'];
export const RUN_STATE = {
  queued: ['', 'Queued', ''], starting: ['info', 'Starting', 'warn'], running: ['accent', 'Running', 'working'],
  cancelling: ['warn', 'Cancelling', 'warn'], done: ['ok', 'Done', 'ok'], failed: ['err', 'Failed', 'err'], cancelled: ['', 'Cancelled', ''],
};
export const PHASE = { transfer: 'Loading image', run: 'Running', collect: 'Collecting results', cleanup: 'Cleaning up' };

// Categorical series colors (validated: dark on the panel color, light on white). Fixed order by run.
const SERIES = {
  dark: ['#338ced', '#e76624', '#00a888', '#d28e05', '#e24d8b', '#0aac23', '#9887ef', '#eb6263'],
  light: ['#257de0', '#f47230', '#00b894', '#f2a600', '#ee7fac', '#008a17', '#6a4ce2', '#ec4647'],
};
const isLight = () => getComputedStyle(document.documentElement).colorScheme.trim() === 'light';
export const seriesColor = (i) => (isLight() ? SERIES.light : SERIES.dark)[i % 8];

const bytes = (b) => (b == null ? '—' : b >= 1e9 ? `${(b / 1e9).toFixed(2)} GB` : b >= 1e6 ? `${(b / 1e6).toFixed(1)} MB` : b >= 1e3 ? `${(b / 1e3).toFixed(0)} kB` : `${b} B`);
// Axis labels: three significant digits, short exponents (7.5e-4).
const fmtTick = (v) => {
  if (!Number.isFinite(v)) return '';
  const a = Math.abs(v);
  if (a !== 0 && (a < 1e-3 || a >= 1e6)) return v.toExponential(2).replace(/\.?0+e/, 'e').replace('e+', 'e');
  return String(Number(v.toPrecision(3)));
};
const fmtNum = (v) => {
  if (v == null || !Number.isFinite(v)) return '—';
  const a = Math.abs(v);
  if (a !== 0 && (a < 1e-3 || a >= 1e6)) return v.toExponential(3);
  return String(Number(v.toPrecision(5)));
};
const fileUrl = (id, rel) => `/api/runs/${id}/file/${rel.split('/').map(encodeURIComponent).join('/')}`;
const page = (...c) => h('div.page', ...c);
const wantText = (j) => `${j.want?.gpus ?? '?'} GPU${j.want?.vram_gb ? ` × ${j.want.vram_gb} GB` : ''}${j.want?.node ? ` on ${j.want.node}` : ''}`;

// ---------- line chart ----------
const SVGNS = 'http://www.w3.org/2000/svg';
function s(tag, attrs = {}, ...kids) {
  const el = document.createElementNS(SVGNS, tag);
  for (const [k, v] of Object.entries(attrs)) if (v != null) el.setAttribute(k, v);
  for (const c of kids.flat()) if (c != null) el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  return el;
}
function niceTicks(lo, hi, n = 4) {
  if (!(hi > lo)) { const d = Math.abs(lo) || 1; lo -= d / 2; hi += d / 2; }
  const raw = (hi - lo) / n, mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((x) => raw <= x) || 10 * mag;
  const out = [];
  for (let v = Math.floor(lo / step + 1e-9) * step; v < hi + step * 0.999; v += step) out.push(Number(v.toPrecision(12)));
  return out;
}
const ema = (pts, a) => {
  if (!a) return pts;
  let m = null;
  return pts.map(([x, y]) => { m = m == null ? y : a * m + (1 - a) * y; return [x, m]; });
};

// series: [{ name, color, points: [[step, value]] }]. opts: { smooth, logY }
export function lineChart(title, series, opts = {}) {
  const box = h('div.chart');
  const tip = h('div.chart-tip');
  const head = h('div.chart-title', title);
  const plot = h('div.chart-plot');
  box.append(head, plot, tip);
  const H = 190, M = { l: 52, r: 12, t: 10, b: 24 };
  const draw = () => {
    const W = Math.max(220, plot.clientWidth || 300);
    const logY = !!opts.logY && series.every((sr) => sr.points.every((p) => p[1] > 0));
    const ty = (v) => (logY ? Math.log10(v) : v);
    const data = series.map((sr) => ({ ...sr, pts: ema(sr.points, opts.smooth || 0), raw: sr.points }));
    const all = data.flatMap((d) => d.pts);
    if (!all.length) { mount(plot, h('div.faint.small', { style: { padding: '30px 0', textAlign: 'center' } }, 'No points yet')); return; }
    let x0 = Math.min(...all.map((p) => p[0])), x1 = Math.max(...all.map((p) => p[0]));
    let y0 = Math.min(...all.map((p) => ty(p[1]))), y1 = Math.max(...all.map((p) => ty(p[1])));
    if (x1 === x0) { x0 -= 1; x1 += 1; }
    const yt = niceTicks(y0, y1);
    y0 = Math.min(y0, yt[0]); y1 = Math.max(y1, yt[yt.length - 1]);
    if (y1 === y0) { y0 -= 1; y1 += 1; }
    const X = (v) => M.l + ((v - x0) / (x1 - x0)) * (W - M.l - M.r);
    const Y = (v) => M.t + (1 - (ty(v) - y0) / (y1 - y0)) * (H - M.t - M.b);
    const Yt = (t) => M.t + (1 - (t - y0) / (y1 - y0)) * (H - M.t - M.b);
    const svg = s('svg', { width: W, height: H, class: 'chart-svg' });
    for (const t of yt) {
      svg.append(s('line', { x1: M.l, x2: W - M.r, y1: Yt(t), y2: Yt(t), class: 'grid' }));
      svg.append(s('text', { x: M.l - 6, y: Yt(t) + 4, 'text-anchor': 'end', class: 'tick' }, fmtTick(logY ? 10 ** t : t)));
    }
    for (const t of niceTicks(x0, x1, Math.max(2, Math.floor(W / 110)))) {
      if (t < x0 || t > x1) continue;
      svg.append(s('text', { x: X(t), y: H - 6, 'text-anchor': 'middle', class: 'tick' }, fmtTick(t)));
    }
    for (const d of data) {
      if (!d.pts.length) continue;
      if (opts.smooth) svg.append(s('path', { d: d.raw.map((p, i) => `${i ? 'L' : 'M'}${X(p[0]).toFixed(1)},${Y(p[1]).toFixed(1)}`).join(''), class: 'line raw', stroke: d.color }));
      svg.append(s('path', { d: d.pts.map((p, i) => `${i ? 'L' : 'M'}${X(p[0]).toFixed(1)},${Y(p[1]).toFixed(1)}`).join(''), class: 'line', stroke: d.color }));
      if (d.pts.length === 1) svg.append(s('circle', { cx: X(d.pts[0][0]), cy: Y(d.pts[0][1]), r: 4, fill: d.color }));
    }
    const cross = s('line', { y1: M.t, y2: H - M.b, class: 'cross', visibility: 'hidden' });
    const dots = s('g');
    svg.append(cross, dots);
    // Hover: crosshair at the nearest step, every series' value there.
    const hit = s('rect', { x: M.l, y: 0, width: W - M.l - M.r, height: H, fill: 'transparent' });
    svg.append(hit);
    const nearest = (pts, x) => {
      let lo = 0, hi = pts.length - 1;
      while (hi - lo > 1) { const m = (lo + hi) >> 1; if (pts[m][0] < x) lo = m; else hi = m; }
      return Math.abs(pts[lo][0] - x) <= Math.abs(pts[hi][0] - x) ? pts[lo] : pts[hi];
    };
    const move = (ev) => {
      const r = svg.getBoundingClientRect();
      const px = Math.min(Math.max(ev.clientX - r.left, M.l), W - M.r);
      const xv = x0 + ((px - M.l) / (W - M.l - M.r)) * (x1 - x0);
      const rows = data.filter((d) => d.pts.length).map((d) => ({ d, p: nearest(d.pts, xv) }));
      if (!rows.length) return;
      const step = rows[0].p[0];
      cross.setAttribute('x1', X(step)); cross.setAttribute('x2', X(step)); cross.setAttribute('visibility', 'visible');
      dots.replaceChildren(...rows.map(({ d, p }) => s('circle', { cx: X(p[0]), cy: Y(p[1]), r: 4, fill: d.color, class: 'dot' })));
      mount(tip, h('div.faint.small', `step ${fmtNum(step)}`),
        rows.sort((a, b) => b.p[1] - a.p[1]).map(({ d, p }) => h('div.tip-row', h('span.swatch', { style: { background: d.color } }), h('span.grow.ellipsis', d.name), h('b', fmtNum(p[1])))));
      tip.style.display = 'block';
      const left = X(step) + 14, tw = tip.offsetWidth;
      tip.style.left = `${left + tw > W ? Math.max(0, X(step) - tw - 14) : left}px`;
    };
    const leave = () => { cross.setAttribute('visibility', 'hidden'); dots.replaceChildren(); tip.style.display = 'none'; };
    hit.addEventListener('pointermove', move);
    hit.addEventListener('pointerdown', move);
    hit.addEventListener('pointerleave', leave);
    mount(plot, svg);
  };
  const ro = new ResizeObserver(() => draw());
  ro.observe(plot);
  requestAnimationFrame(draw);
  return box;
}

// Charts for several runs: one per metric key, each run in its color. runs: [{ id, name }].
export function chartGrid(runs, { onState } = {}) {
  let smooth = Number(localStorage.getItem('fleet.smooth') || 0);
  let logY = localStorage.getItem('fleet.logY') === '1';
  let filter = '';
  let data = {};
  const grid = h('div.chart-grid');
  const legend = h('div.chart-legend');
  const smoothSel = h('select.input', { style: { width: 'auto' }, onchange: () => { smooth = Number(smoothSel.value); localStorage.setItem('fleet.smooth', smooth); render(); } },
    [[0, 'No smoothing'], [0.6, 'Smooth 0.6'], [0.9, 'Smooth 0.9'], [0.99, 'Smooth 0.99']].map(([v, l]) => h('option', { value: v, selected: v === smooth }, l)));
  const logBox = h('label.row.small', { style: { gap: '6px' } }, h('input', { type: 'checkbox', checked: logY, onchange: (e) => { logY = e.target.checked; localStorage.setItem('fleet.logY', logY ? '1' : '0'); render(); } }), 'Log scale');
  const search = h('input.input', { placeholder: 'Filter metrics…', style: { maxWidth: '200px' }, oninput: () => { filter = search.value.toLowerCase(); render(); } });
  const el = h('div', h('div.row.wrap', { style: { gap: '10px', marginBottom: '12px' } }, search, smoothSel, logBox), legend, grid);
  const render = () => {
    const color = new Map(runs.map((r, i) => [r.id, seriesColor(i)]));
    mount(legend, runs.length > 1 ? runs.map((r) => h('span.legend-item', h('span.swatch', { style: { background: color.get(r.id) } }), r.name)) : null);
    const keys = [...new Set(runs.flatMap((r) => Object.keys(data[r.id] || {})))].sort().filter((k) => !filter || k.toLowerCase().includes(filter));
    if (!keys.length) return mount(grid, h('p.muted', Object.keys(data).length ? 'No metrics match.' : 'No metrics yet. The job sends them with fleetlog.log({...}) or through a watched log file.'));
    mount(grid, keys.map((k) => lineChart(k, runs.map((r) => ({ name: r.name, color: color.get(r.id), points: (data[r.id]?.[k] || []).map((p) => [p[0], p[1]]) })), { smooth, logY })));
  };
  const load = async () => {
    if (!runs.length) { data = {}; return render(); }
    data = await api(`/run-metrics?ids=${runs.map((r) => r.id).join(',')}`).catch(() => data);
    render();
    onState?.(data);
  };
  load();
  return { el, load, setRuns: (r) => { runs = r; load(); } };
}

// ---------- one run ----------
export function runView(id) {
  let job = null, det = null, tab = localStorage.getItem('fleet.runTab') || 'charts';
  const head = h('div');
  const tabs = h('div.seg', { style: { marginBottom: '14px' } });
  const body = h('div');
  const el = page(head, tabs, body);
  let charts = null, logs = null, timer = null;

  const loadJob = async () => {
    const r = await api('/jobs');
    job = r.jobs.find((j) => j.id === id) || null;
    det = await api(`/runs/${id}`).catch((e) => { if (!job) throw e; return null; });
  };

  const renderHead = () => {
    if (!job) return mount(head, h('div.page-head', h('div.grow', h('h1', 'Run not found'), h('p', h('a', { href: '#/jobs' }, 'Back to Jobs')))));
    const [badge, label] = RUN_STATE[job.state] || ['', job.state];
    const active = !TERMINAL.includes(job.state);
    const cancel = active && job.state !== 'cancelling' && h('button.btn.sm', { onclick: async (e) => {
      if (!await confirmDialog({ title: `Cancel ${job.name}?`, text: job.state === 'queued' ? 'It hasn\u2019t started; it is removed from the queue.' : 'The job is stopped. It gets a minute to upload what it has, then everything it put on the node is removed.', confirm: 'Cancel run', danger: true })) return;
      await busy(e.target.closest('button'), () => api(`/jobs/${id}/cancel`, { method: 'POST' }), 'Cancelling').catch(() => {});
      refresh();
    } }, 'Cancel');
    const took = job.started ? duration(Math.round(((job.ended || Date.now()) - job.started) / 1000)) : null;
    mount(head,
      h('div.page-head',
        h('div.grow', { style: { minWidth: 0 } },
          h('div.faint.small', h('a', { href: '#/jobs' }, 'Jobs'), ' / ', h('a', { href: `#/jobs/p/${encodeURIComponent(job.project || 'default')}` }, job.project || 'default')),
          h('h1', { style: { overflowWrap: 'anywhere' } }, job.name, ' ', h('code.faint.small', job.id)),
          h('p', { style: { overflowWrap: 'anywhere' } },
            job.node ? `${job.node.name} · GPU ${(job.gpus || []).join(', ') || 'none'}` : TERMINAL.includes(job.state) ? 'never placed' : `waiting for ${wantText(job)}`,
            job.package ? ` · package ${job.package}` : '',
            took ? ` · ${job.ended ? 'took' : 'running for'} ${took}` : ` · submitted ${ago(job.submitted)}`)),
        h('div.btn-row', h('span.badge', { class: badge }, label, active && job.phase && job.phase !== 'run' && job.state === 'running' ? ` · ${PHASE[job.phase] || job.phase}` : ''), cancel)),
      job.error && h('div.card', { style: { marginBottom: '14px', borderColor: 'var(--err)' } }, h('div.card-body',
        h('div.small', { style: { color: 'var(--err)', fontWeight: 600, marginBottom: '6px' } }, 'Error'),
        h('pre.log', { style: { maxHeight: '260px', margin: 0 } }, job.error))));
  };

  const renderTabs = () => mount(tabs, [['charts', 'Charts'], ['images', 'Images'], ['logs', 'Logs'], ['artifacts', 'Artifacts'], ['details', 'Details']].map(([k, l]) =>
    h('button', { class: tab === k ? 'on' : '', onclick: () => { tab = k; localStorage.setItem('fleet.runTab', k); renderTabs(); renderBody(); } }, l,
      k === 'images' && det?.media?.length ? h('span.faint', ` ${det.media.length}`) : null,
      k === 'artifacts' && det?.artifacts?.length ? h('span.faint', ` ${det.artifacts.length}`) : null)));

  const renderBody = () => {
    logs?.stop(); logs = null; charts = null;
    if (!job || !det) return mount(body, job ? h('p.muted', 'This run has no stored results.') : null);
    if (tab === 'charts') { charts = chartGrid([{ id, name: job.name }]); mount(body, h('div.card', h('div.card-body', charts.el))); }
    if (tab === 'images') mount(body, gallery(id, det.media));
    if (tab === 'logs') { logs = logView(id, () => job && !TERMINAL.includes(job.state)); mount(body, logs.el); }
    if (tab === 'artifacts') mount(body, artifactList(id, det.artifacts, job));
    if (tab === 'details') mount(body, details(job, det));
  };

  const refresh = async (what) => {
    try { await loadJob(); } catch (e) { mount(body, h('p', e.message)); return; }
    renderHead(); renderTabs();
    if (!what || what === 'state') renderBody();
    else if (what === 'metrics' && charts) charts.load();
    else if ((what === 'media' && tab === 'images') || (what === 'artifacts' && tab === 'artifacts') || ((what === 'events' || what === 'config') && tab === 'details')) renderBody();
  };
  refresh();
  timer = setInterval(() => { if (job && !TERMINAL.includes(job.state)) { loadJob().then(() => { renderHead(); }).catch(() => {}); } }, 15_000);
  let pend = new Set(), pt = null;
  const update = (kind, data) => {
    if (kind === 'jobs') { pend.add('job'); }
    else if (kind === 'run' && data?.id === id) pend.add(data.what);
    else return;
    clearTimeout(pt);
    pt = setTimeout(async () => {
      const w = [...pend]; pend = new Set();
      if (w.includes('log') && logs) logs.poll();
      const rest = w.filter((x) => x !== 'log');
      if (!rest.length) return;
      await loadJob().catch(() => {});
      renderHead(); renderTabs();
      if (rest.includes('metrics') && charts) charts.load();
      if ((rest.includes('media') && tab === 'images') || (rest.includes('artifacts') && tab === 'artifacts') || ((rest.includes('events') || rest.includes('config') || rest.includes('job')) && tab === 'details')) renderBody();
    }, 400);
  };
  return { el, update, dispose: () => { clearInterval(timer); clearTimeout(pt); logs?.stop(); } };
}

function gallery(id, media) {
  if (!media?.length) return h('div.card', h('div.card-body', h('p.muted', 'No images yet. The job sends them with fleetlog.image(key, file, step) or from a watched folder.')));
  const keys = [...new Set(media.map((m) => m.key))].sort();
  let key = keys.includes(localStorage.getItem('fleet.mediaKey')) ? localStorage.getItem('fleet.mediaKey') : keys[0];
  const wrap = h('div');
  const render = () => {
    const items = media.filter((m) => m.key === key);
    const steps = [...new Set(items.map((m) => m.step ?? -1))].sort((a, b) => a - b);
    let idx = steps.length - 1;
    const grid = h('div.gallery');
    const lab = h('span.small.nowrap');
    const show = () => {
      const st = steps[idx];
      lab.textContent = st === -1 ? 'no step' : `step ${st}  (${idx + 1} of ${steps.length})`;
      mount(grid, items.filter((m) => (m.step ?? -1) === st).map((m) => h('a.shot', { href: fileUrl(id, `media/${m.file}`), target: '_blank', rel: 'noopener' },
        h('img', { src: fileUrl(id, `media/${m.file}`), loading: 'lazy', alt: m.caption || m.file }),
        m.caption && h('div.faint.small.ellipsis', m.caption))));
    };
    const slider = h('input', { type: 'range', min: 0, max: Math.max(0, steps.length - 1), value: idx, style: { flex: '1', minWidth: '120px' }, oninput: (e) => { idx = Number(e.target.value); show(); } });
    show();
    mount(wrap,
      h('div.row.wrap', { style: { gap: '10px', marginBottom: '12px' } },
        keys.length > 1 && h('select.input', { style: { width: 'auto' }, onchange: (e) => { key = e.target.value; localStorage.setItem('fleet.mediaKey', key); render(); } }, keys.map((k) => h('option', { value: k, selected: k === key }, k))),
        steps.length > 1 && slider, lab),
      grid);
  };
  render();
  return h('div.card', h('div.card-body', wrap));
}

function logView(id, isLive) {
  const pre = h('pre.runlog');
  const status = h('span.faint.small');
  const results = h('div');
  let follow = true, next = null, first = null, stopped = false, loading = false;
  const followBox = h('label.row.small', { style: { gap: '6px' } }, h('input', { type: 'checkbox', checked: true, onchange: (e) => { follow = e.target.checked; if (follow) pre.scrollTop = pre.scrollHeight; } }), 'Follow');
  let qTimer = null;
  const search = h('input.input', { placeholder: 'Search the whole log…', style: { maxWidth: '260px' }, oninput: () => {
    clearTimeout(qTimer);
    qTimer = setTimeout(async () => {
      const q = search.value.trim();
      if (!q) { mount(results); pre.style.display = ''; return; }
      const r = await api(`/runs/${id}/log?q=${encodeURIComponent(q)}`).catch(() => ({ lines: [] }));
      pre.style.display = 'none';
      mount(results, h('div.faint.small', { style: { margin: '4px 0 8px' } }, `${r.lines.length}${r.truncated ? '+' : ''} matching line${r.lines.length === 1 ? '' : 's'}`),
        h('pre.runlog', r.lines.map(([n, l]) => h('div', h('span.faint', `${String(n).padStart(6)}  `), l))));
    }, 300);
  } });
  const earlier = h('button.btn.sm.ghost', { style: { display: 'none' }, onclick: async () => {
    const r = await api(`/runs/${id}/log?offset=${Math.max(0, first - 256 * 1024)}&limit=${first - Math.max(0, first - 256 * 1024)}`);
    const h0 = pre.scrollHeight;
    pre.prepend(document.createTextNode(r.text));
    first = r.offset;
    earlier.style.display = first > 0 ? '' : 'none';
    pre.scrollTop += pre.scrollHeight - h0;
  } }, 'Load earlier');
  const append = (text) => {
    if (!text) return;
    const atEnd = pre.scrollTop + pre.clientHeight >= pre.scrollHeight - 30;
    pre.append(document.createTextNode(text));
    // Keep the page light: drop the oldest text past ~2 MB.
    while (pre.childNodes.length > 1 && pre.textContent.length > 2_000_000) { first += new TextEncoder().encode(pre.firstChild.textContent).length; pre.firstChild.remove(); earlier.style.display = ''; }
    if (follow && atEnd) pre.scrollTop = pre.scrollHeight;
  };
  const poll = async () => {
    if (stopped || loading) return;
    loading = true;
    try {
      const r = await api(`/runs/${id}/log${next == null ? '' : `?offset=${next}`}`);
      if (next == null) { first = r.offset; earlier.style.display = first > 0 ? '' : 'none'; pre.replaceChildren(); }
      append(r.text);
      next = r.next;
      status.textContent = `${bytes(r.size)}${isLive() ? ' · live' : ''}`;
      if (!pre.textContent) pre.textContent = isLive() ? 'Waiting for output…' : 'No output.';
      if (follow) pre.scrollTop = pre.scrollHeight;
      if (r.next < r.size) setTimeout(() => { loading = false; poll(); }, 0);
    } catch {} finally { loading = false; }
  };
  poll();
  const t = setInterval(() => { if (isLive()) poll(); }, 3000);
  const el = h('div.card', h('div.card-body',
    h('div.row.wrap', { style: { gap: '10px', marginBottom: '10px' } }, search, followBox, earlier, h('span.spacer'), status),
    results, pre));
  return { el, poll, stop: () => { stopped = true; clearInterval(t); } };
}

function artifactList(id, list, job) {
  if (!list?.length) return h('div.card', h('div.card-body', h('p.muted', 'No artifacts yet. The job uploads them with fleetlog.artifact(name, path) or from a watched folder.')));
  const groups = new Map();
  for (const a of list) { const g = a.path.includes('/') ? a.path.split('/')[0] : ''; if (!groups.has(g)) groups.set(g, []); groups.get(g).push(a); }
  return h('div.card', h('div.card-body',
    h('p.faint.small', { style: { marginTop: 0, overflowWrap: 'anywhere' } }, `On the control plane's machine in ${job?.runDir || ''}/artifacts. From a session: fleet job fetch ${id} [path].`),
    [...groups].map(([g, items]) => h('div', { style: { marginBottom: '10px' } },
      g && h('div.small', { style: { fontWeight: 600, margin: '8px 0 4px' } }, g, h('span.faint', ` · ${items.length} file${items.length === 1 ? '' : 's'} · ${bytes(items.reduce((a, b) => a + b.size, 0))}`)),
      items.map((a) => h('div.row', { style: { padding: '5px 0', borderBottom: '1px solid var(--border)', gap: '10px' } },
        h('span.grow.mono', { style: { minWidth: 0, overflowWrap: 'anywhere' } }, g ? a.path.slice(g.length + 1) : a.path),
        h('span.faint.small.nowrap', a.uploading ? `uploading · ${bytes(a.size)}` : bytes(a.size)),
        !a.uploading && h('a.btn.sm.ghost.icon', { href: fileUrl(id, `artifacts/${a.path}`), title: 'Download' }, icon('download'))))))));
}

function details(job, det) {
  const kv = (k, v) => h('div', h('span.faint', k), h('span', { style: { overflowWrap: 'anywhere' } }, v));
  const ev = det.events || [];
  const cfg = det.config || {};
  const sum = det.summary || {};
  return h('div.grid', { style: { gridTemplateColumns: 'repeat(auto-fit, minmax(300px, 1fr))', gap: '14px' } },
    h('div.card', h('div.card-head', h('h2', 'Timeline')), h('div.card-body',
      ev.length ? ev.map((e) => h('div.row', { style: { gap: '10px', padding: '4px 0', alignItems: 'flex-start' } },
        h('span.faint.small.nowrap', new Date(e.t).toLocaleTimeString()),
        h('span.small', { style: { overflowWrap: 'anywhere', minWidth: 0, color: e.error ? 'var(--err)' : '' } },
          e.phase ? (PHASE[e.phase] || RUN_STATE[e.phase]?.[1] || e.phase) : e.verify ? `Cleanup check: ${e.verify}` : e.error ? e.error.split('\n')[0] : e.text))) : h('p.muted', 'Nothing yet.'),
      job.verify && h('p.small', { style: { marginBottom: 0 } }, 'Left on the node after cleanup: ', h('b', job.verify)))),
    h('div.card', h('div.card-head', h('h2', 'Config')), h('div.card-body',
      Object.keys(cfg).length ? h('div.kv', Object.entries(cfg).map(([k, v]) => kv(k, typeof v === 'object' ? JSON.stringify(v) : String(v)))) : h('p.muted', 'No config.'),
      Object.keys(sum).length > 0 && h('div', h('h3.small', { style: { margin: '14px 0 6px' } }, 'Summary'), h('div.kv', Object.entries(sum).map(([k, v]) => kv(k, typeof v === 'number' ? fmtNum(v) : String(v))))))),
    h('div.card', h('div.card-head', h('h2', 'Run')), h('div.card-body', h('div.kv',
      kv('Run', job.id), kv('Project', job.project || '—'), kv('Package', job.package || '—'),
      kv('Node', job.node ? `${job.node.name}, GPU ${(job.gpus || []).join(', ') || 'none'}` : '—'),
      kv('Asked for', `${wantText(job)}${job.want?.ram_gb ? `, ${job.want.ram_gb} GB RAM` : ''}${job.spec?.tmpfs_gb != null ? `, ${job.spec.tmpfs_gb} GB /work` : ''}`),
      job.spec?.args?.length > 0 && kv('Args', job.spec.args.join(' ')),
      job.spec?.env && Object.keys(job.spec.env).length > 0 && kv('Env', Object.entries(job.spec.env).map(([k, v]) => `${k}=${v}`).join(' ')),
      job.spec?.watch && kv('Watch', JSON.stringify(job.spec.watch)),
      kv('Submitted', `${new Date(job.submitted).toLocaleString()} by ${job.submittedBy || '?'}`),
      job.exitCode != null && kv('Exit code', String(job.exitCode)),
      kv('Stored in', job.runDir || '—')))));
}

// ---------- a project: its runs, metrics overlaid ----------
export function projectView(project) {
  const listEl = h('div.list');
  const chartsCard = h('div.card-body');
  const el = page(
    h('div.page-head', h('div.grow', h('div.faint.small', h('a', { href: '#/jobs' }, 'Jobs')), h('h1', project), h('p', 'Pick runs to overlay their metrics (up to 8).'))),
    h('div.card', { style: { marginBottom: '14px' } }, listEl),
    h('div.card', chartsCard));
  let jobs = [], chosen = null, grid = null;
  const saved = () => { try { return JSON.parse(localStorage.getItem(`fleet.cmp.${project}`) || 'null'); } catch { return null; } };
  const renderList = () => {
    const color = new Map([...chosen].map((id, i) => [id, seriesColor(i)]));
    mount(listEl, jobs.length ? jobs.map((j) => {
      const on = chosen.has(j.id);
      const [, label, dot] = RUN_STATE[j.state] || ['', j.state, ''];
      return h('div.list-item',
        h('input', { type: 'checkbox', checked: on, disabled: !on && chosen.size >= 8, onchange: (e) => {
          if (e.target.checked) chosen.add(j.id); else chosen.delete(j.id);
          localStorage.setItem(`fleet.cmp.${project}`, JSON.stringify([...chosen]));
          renderList(); grid.setRuns(order());
        } }),
        h('span.swatch', { style: { background: on ? color.get(j.id) : 'transparent', border: on ? '0' : '1px solid var(--border-2)' } }),
        h('div.main-col',
          h('div.title', h('a.ellipsis', { href: `#/jobs/${j.id}` }, j.name), h('code.faint.small.nowrap', j.id)),
          h('div.sub.ellipsis', [label, j.node ? `${j.node.name}` : '', j.step != null ? `step ${j.step}` : '', j.loss != null ? `loss ${fmtNum(j.loss)}` : '', Object.entries(j.config || {}).slice(0, 4).map(([k, v]) => `${k}=${typeof v === 'object' ? JSON.stringify(v) : v}`).join(' ')].filter(Boolean).join(' · '))),
        h('span.dot', { class: dot }));
    }) : h('div.card-body', h('p.muted', 'No runs in this project.')));
  };
  const order = () => jobs.filter((j) => chosen.has(j.id)).map((j) => ({ id: j.id, name: j.name }));
  const load = async () => {
    const r = await api('/jobs');
    jobs = r.jobs.filter((j) => (j.project || 'default') === project && j.runDir);
    if (!chosen) {
      const s = saved();
      chosen = new Set((s || jobs.slice(0, 8).map((j) => j.id)).filter((id) => jobs.some((j) => j.id === id)).slice(0, 8));
    }
    renderList();
    if (!grid) { grid = chartGrid(order()); mount(chartsCard, grid.el); } else grid.load();
  };
  load().catch((e) => mount(listEl, h('div.card-body', h('p', e.message))));
  let t = null;
  const update = (kind, data) => {
    if (kind === 'jobs' || (kind === 'run' && data?.what === 'metrics' && chosen?.has(data.id))) { clearTimeout(t); t = setTimeout(() => load().catch(() => {}), 800); }
  };
  return { el, update, dispose: () => clearTimeout(t) };
}
