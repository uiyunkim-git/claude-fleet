// Job runners: containers on the host's Docker that run one fleet run with bin/fleet-runner
// (see the server's jobs.js and runs.js). They run apart from the agent, so updating or restarting the agent
// doesn't stop them, and with logging off, so nothing the job prints is kept on this node.
import crypto from 'node:crypto';
import { run as run_ } from './util.js';

const SELF = process.env.FLEET_AGENT_CONTAINER || 'claude-fleet-agent';
const LABEL = 'fleet.job';

// The runner and the job's containers need the tailnet: the host network where the agent uses
// it, or the Tailscale sidecar's network where the host itself isn't on the tailnet.
async function network() {
  const mode = (await run_('docker', ['inspect', '-f', '{{.HostConfig.NetworkMode}}', SELF])).stdout.trim();
  const m = /^container:(.+)$/.exec(mode);
  if (!m) return mode || 'host';
  const name = (await run_('docker', ['inspect', '-f', '{{.Name}}', m[1]])).stdout.trim().replace(/^\//, '');
  return `container:${name || m[1]}`;
}

export async function startJob({ id, gpus, run }) {
  if (!/^[0-9a-f]{8}$/.test(String(id))) throw new Error('bad job id');
  // The server hands out a path; this node reaches the server at FLEET_SERVER (its tailnet address).
  if (run && /^\/api\/run\/[0-9a-f]+\/$/.test(String(run.url))) run = { ...run, url: (process.env.FLEET_SERVER || '').replace(/\/$/, '') + run.url };
  if (!run || !/^https?:\/\/[^\s'"]+\/$/.test(String(run.url)) || !run.token) throw new Error('bad run');
  const gpuList = (gpus || []).map(Number).filter(Number.isInteger).join(',');
  const image = (await run_('docker', ['inspect', '-f', '{{.Image}}', SELF])).stdout.trim();
  const net = await network();
  const container = `c${crypto.randomBytes(6).toString('hex')}`;
  // The runner (bin/fleet-runner, in this image) streams the package in, runs it and cleans up.
  await run_('docker', ['run', '-d', '--name', container, '--label', `${LABEL}=${id}`,
    '--log-driver', 'none', '--network', net, '--user', '0', '--init',
    '-v', '/var/run/docker.sock:/var/run/docker.sock',
    '-e', `FLEET_RUN_ID=${id}`, '-e', `FLEET_RUN_URL=${run.url}`, '-e', `FLEET_RUN_TOKEN=${run.token}`,
    '-e', `FLEET_JOB_GPUS=${gpuList}`, '-e', `FLEET_JOB_NETWORK=${net}`,
    '--entrypoint', '/usr/local/bin/fleet-runner', image], { timeout: 60_000 });
  return { container, network: net };
}

export async function stopJob({ container }) {
  if (!/^c[0-9a-f]{12}$/.test(String(container))) throw new Error('bad container');
  await run_('docker', ['stop', '-t', '120', container], { allowFail: true, timeout: 140_000 });
  return { ok: true };
}

export async function removeJob({ container }) {
  if (!/^c[0-9a-f]{12}$/.test(String(container))) throw new Error('bad container');
  await run_('docker', ['rm', '-f', container], { allowFail: true });
  return { ok: true };
}

export async function listJobs() {
  const r = await run_('docker', ['ps', '-a', '--filter', `label=${LABEL}`, '--format', `{{.Names}}\t{{.Label "${LABEL}"}}`], { allowFail: true });
  if (r.code !== 0) return null;
  const rows = r.stdout.trim().split('\n').filter(Boolean).map((l) => l.split('\t'));
  if (!rows.length) return [];
  const st = await run_('docker', ['inspect', '-f', '{{.Name}}\t{{.State.Running}}\t{{.State.ExitCode}}', ...rows.map((x) => x[0])], { allowFail: true });
  const state = new Map(st.stdout.trim().split('\n').filter(Boolean).map((l) => { const [n, running, code] = l.split('\t'); return [n.replace(/^\//, ''), { running: running === 'true', exitCode: Number(code) }]; }));
  return rows.map(([container, id]) => ({ id, container, ...(state.get(container) || { running: false, exitCode: null }) }));
}

export async function runningJobs() {
  return ((await listJobs()) || []).filter((j) => j.running);
}

// Leftovers of runs whose runner is gone (the node rebooted or lost power mid-run, so the runner
// never cleaned up): the job's container (label fleet.run) and its image (tag w<hex>:x). Run at
// start-up and now and then; touches nothing a live runner still uses.
export async function sweep() {
  const live = new Set(((await listJobs()) || []).filter((j) => j.running).map((j) => j.id));
  const r = await run_('docker', ['ps', '-a', '--filter', 'label=fleet.run', '--format', '{{.ID}}\t{{.Label "fleet.run"}}'], { allowFail: true });
  if (r.code !== 0) return { containers: 0, images: 0 };
  const dead = r.stdout.trim().split('\n').filter(Boolean).map((l) => l.split('\t')).filter(([, id]) => !live.has(id)).map(([c]) => c);
  if (dead.length) await run_('docker', ['rm', '-f', ...dead], { allowFail: true, timeout: 120_000 });
  // Images only while no runner is live: a runner tags its image a moment before it creates the container.
  if (live.size) return { containers: dead.length, images: 0 };
  const im = await run_('docker', ['images', '--format', '{{.Repository}}:{{.Tag}}'], { allowFail: true });
  const tags = im.stdout.trim().split('\n').filter((t) => /^w[0-9a-f]{12}:x$/.test(t));
  let images = 0;
  for (const t of tags) if ((await run_('docker', ['rmi', t], { allowFail: true, timeout: 300_000 })).code === 0) images++;
  return { containers: dead.length, images };
}
