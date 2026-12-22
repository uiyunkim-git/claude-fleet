// Job runners: containers on the host's Docker that run a job's own run_job.sh (see the
// server's jobs.js). They run apart from the agent, so updating or restarting the agent
// doesn't stop them, and with logging off, so nothing the job prints is kept on this node.
import crypto from 'node:crypto';
import { run } from './util.js';

const SELF = process.env.FLEET_AGENT_CONTAINER || 'claude-fleet-agent';
const LABEL = 'fleet.job';

// The runner and the job's containers need the tailnet: the host network where the agent uses
// it, or the Tailscale sidecar's network where the host itself isn't on the tailnet.
async function network() {
  const mode = (await run('docker', ['inspect', '-f', '{{.HostConfig.NetworkMode}}', SELF])).stdout.trim();
  const m = /^container:(.+)$/.exec(mode);
  if (!m) return mode || 'host';
  const name = (await run('docker', ['inspect', '-f', '{{.Name}}', m[1]])).stdout.trim().replace(/^\//, '');
  return `container:${name || m[1]}`;
}

export async function startJob({ id, url, gpus }) {
  if (!/^[0-9a-f]{8}$/.test(String(id))) throw new Error('bad job id');
  if (!/^https?:\/\/[^\s'"]+\/$/.test(String(url))) throw new Error('bad job url');
  const gpuList = (gpus || []).map(Number).filter(Number.isInteger).join(',');
  const image = (await run('docker', ['inspect', '-f', '{{.Image}}', SELF])).stdout.trim();
  const net = await network();
  const container = `fj-${crypto.randomBytes(6).toString('hex')}`;
  // run_job.sh is fetched into the runner's /dev/shm (memory), never onto this node's disk.
  const script = 'set -eu; curl -fsS --retry 5 --retry-all-errors --max-time 120 "${FLEET_JOB_URL}run_job.sh" -o /dev/shm/run_job.sh && exec bash /dev/shm/run_job.sh';
  await run('docker', ['run', '-d', '--name', container, '--label', `${LABEL}=${id}`,
    '--log-driver', 'none', '--network', net, '--user', '0', '--init',
    '-v', '/var/run/docker.sock:/var/run/docker.sock',
    '-e', `FLEET_JOB_ID=${id}`, '-e', `FLEET_JOB_URL=${url}`, '-e', `FLEET_JOB_GPUS=${gpuList}`, '-e', `FLEET_JOB_NETWORK=${net}`,
    '--entrypoint', 'bash', image, '-c', script], { timeout: 60_000 });
  return { container, network: net };
}

export async function stopJob({ container }) {
  if (!/^fj-[0-9a-f]{12}$/.test(String(container))) throw new Error('bad container');
  await run('docker', ['stop', '-t', '120', container], { allowFail: true, timeout: 140_000 });
  return { ok: true };
}

export async function removeJob({ container }) {
  if (!/^fj-[0-9a-f]{12}$/.test(String(container))) throw new Error('bad container');
  await run('docker', ['rm', '-f', container], { allowFail: true });
  return { ok: true };
}

export async function listJobs() {
  const r = await run('docker', ['ps', '-a', '--filter', `label=${LABEL}`, '--format', `{{.Names}}\t{{.Label "${LABEL}"}}`], { allowFail: true });
  if (r.code !== 0) return null;
  const rows = r.stdout.trim().split('\n').filter(Boolean).map((l) => l.split('\t'));
  if (!rows.length) return [];
  const st = await run('docker', ['inspect', '-f', '{{.Name}}\t{{.State.Running}}\t{{.State.ExitCode}}', ...rows.map((x) => x[0])], { allowFail: true });
  const state = new Map(st.stdout.trim().split('\n').filter(Boolean).map((l) => { const [n, running, code] = l.split('\t'); return [n.replace(/^\//, ''), { running: running === 'true', exitCode: Number(code) }]; }));
  return rows.map(([container, id]) => ({ id, container, ...(state.get(container) || { running: false, exitCode: null }) }));
}

export async function runningJobs() {
  return ((await listJobs()) || []).filter((j) => j.running);
}
