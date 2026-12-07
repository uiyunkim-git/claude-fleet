import fs from 'node:fs';
import os from 'node:os';
import { run } from './util.js';

let lastCpu = null;
function cpuPercent() {
  const line = fs.readFileSync('/proc/stat', 'utf8').split('\n')[0].trim().split(/\s+/).slice(1).map(Number);
  const idle = line[3] + (line[4] || 0);
  const total = line.reduce((a, b) => a + b, 0);
  let pct = null;
  if (lastCpu) {
    const dt = total - lastCpu.total;
    pct = dt > 0 ? Math.round((1 - (idle - lastCpu.idle) / dt) * 1000) / 10 : 0;
  }
  lastCpu = { idle, total };
  return pct;
}

function memInfo() {
  const m = {};
  for (const l of fs.readFileSync('/proc/meminfo', 'utf8').split('\n')) {
    const [k, v] = l.split(':');
    if (v) m[k] = parseInt(v, 10) * 1024;
  }
  return { total: m.MemTotal, used: m.MemTotal - (m.MemAvailable ?? m.MemFree) };
}

let hasNvidia = null;
export async function gpuStats() {
  if (hasNvidia === false) return [];
  const r = await run('nvidia-smi', [
    '--query-gpu=index,name,utilization.gpu,memory.used,memory.total,temperature.gpu,power.draw,power.limit,uuid',
    '--format=csv,noheader,nounits',
  ], { allowFail: true, timeout: 10_000 }).catch(() => ({ code: 127, stdout: '' }));
  if (r.code !== 0) { if (hasNvidia === null) hasNvidia = false; return []; }
  hasNvidia = true;
  const num = (s) => { const n = parseFloat(s); return Number.isFinite(n) ? n : null; };
  return r.stdout.trim().split('\n').filter(Boolean).map((l) => {
    const [index, name, util, memUsed, memTotal, temp, power, powerLimit, uuid] = l.split(',').map((s) => s.trim());
    return {
      index: Number(index), name, util: num(util), memUsed: num(memUsed) * 1048576, memTotal: num(memTotal) * 1048576,
      temp: num(temp), power: num(power), powerLimit: num(powerLimit), uuid,
    };
  });
}

export async function collect(workspace) {
  const mem = memInfo();
  let disk = null;
  try {
    const s = fs.statfsSync(workspace);
    disk = { total: s.blocks * s.bsize, used: (s.blocks - s.bavail) * s.bsize };
  } catch {}
  return {
    cpu: cpuPercent(),
    load: os.loadavg().map((x) => Math.round(x * 100) / 100),
    mem,
    disk,
    gpus: await gpuStats(),
    uptime: os.uptime(),
  };
}

export function tailscaleIp() {
  for (const [, addrs] of Object.entries(os.networkInterfaces())) {
    for (const a of addrs || []) {
      if (a.family === 'IPv4' && /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(a.address)) return a.address;
    }
  }
  return null;
}
