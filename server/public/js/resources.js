// Resource views: a detailed panel for the node page and a compact summary for cards.
import { h, bytes, ago, duration } from './lib.js';

const NS = 'http://www.w3.org/2000/svg';
const pct = (a, b) => (b ? (a / b) * 100 : 0);
const round = (x) => Math.round(x ?? 0);

// Tiny trend line (0..max), filled underneath.
export function sparkline(values, { max = 100, w = 120, h: ht = 28, title } = {}) {
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('viewBox', `0 0 ${w} ${ht}`);
  svg.setAttribute('preserveAspectRatio', 'none');
  svg.setAttribute('class', 'spark');
  if (title) { const t = document.createElementNS(NS, 'title'); t.textContent = title; svg.append(t); }
  const vals = values.filter((v) => v !== null && v !== undefined);
  if (vals.length < 2) return svg;
  const step = w / (vals.length - 1);
  const pts = vals.map((v, i) => [i * step, ht - 1 - (Math.min(max, Math.max(0, v)) / max) * (ht - 2)]);
  const line = pts.map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`).join(' ');
  const area = document.createElementNS(NS, 'polygon');
  area.setAttribute('points', `0,${ht} ${line} ${w},${ht}`);
  area.setAttribute('class', 'spark-area');
  const pl = document.createElementNS(NS, 'polyline');
  pl.setAttribute('points', line);
  pl.setAttribute('class', 'spark-line');
  svg.append(area, pl);
  return svg;
}

// Colors mean risk, not load: a GPU at 100% is doing its job; VRAM at 99% or 90°C is not.
const vramLevel = (p) => (p >= 95 ? 'err' : p >= 85 ? 'warn' : '');
const tempLevel = (t) => (t >= 88 ? 'err' : t >= 80 ? 'warn' : '');
const fillLevel = (p) => (p >= 95 ? 'err' : p >= 85 ? 'warn' : '');

function bar(p, cls = '') {
  return h('div.rbar', h('i', { class: cls, style: { width: `${Math.min(100, Math.max(0, p))}%` } }));
}

function gpuModel(gpus) {
  const names = [...new Set(gpus.map((g) => g.name.replace(/^NVIDIA\s+/, '')))];
  return names.join(', ');
}

function gpuSummary(gpus) {
  const busy = gpus.filter((g) => (g.util ?? 0) >= 10).length;
  const used = gpus.reduce((a, g) => a + (g.memUsed || 0), 0);
  const total = gpus.reduce((a, g) => a + (g.memTotal || 0), 0);
  const power = gpus.reduce((a, g) => a + (g.power || 0), 0);
  const limit = gpus.reduce((a, g) => a + (g.powerLimit || 0), 0);
  return { busy, used, total, power, limit, avg: gpus.reduce((a, g) => a + (g.util || 0), 0) / Math.max(1, gpus.length) };
}

function tile(label, value, sub, series, level) {
  return h('div.rtile',
    h('div.rtile-top', h('span.rtile-label', label), h('span.rtile-value', { class: level || '' }, value)),
    h('div.rtile-sub', sub),
    series ? sparkline(series, { title: `${label}, last 10 minutes` }) : h('div.spark-pad'));
}

export function resourcesPanel(n) {
  const m = n.metrics;
  if (!n.online) return h('div.faint', `Offline · last seen ${ago(n.lastSeen)}`);
  if (!m) return h('div.faint', 'Waiting for the first sample…');
  const hist = n.history || [];
  const memP = pct(m.mem.used, m.mem.total);
  const diskP = m.disk ? pct(m.disk.used, m.disk.total) : null;
  const gpus = m.gpus || [];
  const out = h('div.res',
    h('div.rtiles',
      tile('CPU', `${round(m.cpu)}%`, `load ${m.load[0]} · ${n.info?.cpus ?? '?'} threads`, hist.map((x) => x.cpu)),
      tile('Memory', `${round(memP)}%`, `${bytes(m.mem.used, 0)} of ${bytes(m.mem.total, 0)}`, hist.map((x) => x.mem), fillLevel(memP)),
      diskP !== null && tile('Disk', `${round(diskP)}%`, `${bytes(m.disk.total - m.disk.used, 1)} free of ${bytes(m.disk.total, 0)}`, null, fillLevel(diskP))));

  if (gpus.length) {
    const s = gpuSummary(gpus);
    out.append(
      h('div.gpu-head',
        h('div', h('b', `${gpus.length}× ${gpuModel(gpus)}`),
          h('div.faint.small', `${s.busy} of ${gpus.length} busy · VRAM ${bytes(s.used, 0)} of ${bytes(s.total, 0)}${s.power ? ` · ${round(s.power)} W${s.limit ? ` of ${round(s.limit)} W` : ''}` : ''}`)),
        sparkline(hist.map((x) => x.gpu), { w: 140, title: 'Average GPU utilization, last 10 minutes' })),
      h('div.gpu-table',
        h('div.gpu-row.gpu-th', h('span', 'GPU'), h('span', 'Utilization'), h('span', 'Memory'), h('span.r', 'Temp'), h('span.r.hide-sm', 'Power')),
        gpus.map((g) => {
          const vp = pct(g.memUsed, g.memTotal);
          return h('div.gpu-row', { title: `${g.name} · ${g.uuid || ''}` },
            h('span.gidx', g.index),
            h('span.gcell', bar(g.util ?? 0, 'acc'), h('span.gv', `${round(g.util)}%`)),
            h('span.gcell', bar(vp, vramLevel(vp)), h('span.gv', `${bytes(g.memUsed, 0)} / ${bytes(g.memTotal, 0)}`)),
            h('span.r', { class: tempLevel(g.temp) }, g.temp != null ? `${g.temp}°` : '—'),
            h('span.r.hide-sm.faint', g.power != null ? `${round(g.power)} W` : '—'));
        })));
  }
  out.append(h('div.faint.small', { style: { marginTop: '12px' } }, `Up ${duration(m.uptime)} · load ${m.load.join(' / ')}`));
  return out;
}

// Compact version for node cards on the overview / nodes pages.
export function resourcesCompact(n) {
  const m = n.metrics;
  if (!n.online) return h('div.faint.small', `Offline · last seen ${ago(n.lastSeen)}`);
  if (!m) return h('div.faint.small', 'Waiting for metrics…');
  const memP = pct(m.mem.used, m.mem.total);
  const diskP = m.disk ? pct(m.disk.used, m.disk.total) : 0;
  const gpus = m.gpus || [];
  const line = (label, p, text, cls) => h('div.cline', h('span.k', label), bar(p, cls), h('span.v', text));
  const out = h('div',
    line('CPU', m.cpu ?? 0, `${round(m.cpu)}%`, 'acc'),
    line('Memory', memP, `${bytes(m.mem.used, 0)} / ${bytes(m.mem.total, 0)}`, fillLevel(memP)),
    m.disk && line('Disk', diskP, `${round(diskP)}%`, fillLevel(diskP)));
  if (gpus.length) {
    const s = gpuSummary(gpus);
    out.append(h('div.gstrip-wrap',
      h('div.gstrip-label', h('span', `${gpus.length}× ${gpuModel(gpus)}`), h('span.faint', `${s.busy} busy · VRAM ${round(pct(s.used, s.total))}%`)),
      h('div.gstrip', { style: { gridTemplateColumns: `repeat(${Math.min(gpus.length, 8)}, minmax(0, 1fr))` } }, gpus.map((g) => {
        const vp = pct(g.memUsed, g.memTotal);
        return h('div.gcellc', { title: `GPU ${g.index}: ${round(g.util)}% util · ${bytes(g.memUsed, 0)} / ${bytes(g.memTotal, 0)} · ${g.temp ?? '–'}°C` },
          bar(g.util ?? 0, 'acc'), bar(vp, vramLevel(vp) || 'mem'));
      }))));
  }
  return out;
}
