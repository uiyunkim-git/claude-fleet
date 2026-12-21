// The node's drive: a sibling container (claude-fleet-drive) that shares the host workspace
// over SMB on the tailnet under its own Tailscale name, fleet-drive-<node>. Every drive also
// serves a "fleet" share whose folders are DFS links to each node's drive, so a client mounts
// one drive and still reads and writes every node directly.
//
// The agent owns the container: it creates it (and recreates it when its image or settings
// change), hands it the configuration from the control plane (password, Tailscale key, links)
// with `docker exec`, and reports its status. It runs apart from the agent, so updating the
// agent doesn't drop the drive.
import fs from 'node:fs';
import crypto from 'node:crypto';
import { log, run } from './util.js';

const NAME = 'claude-fleet-drive';
const DEFAULT_IMAGE = 'ghcr.io/uiyunkim-git/claude-fleet-drive:latest';

export class Drive {
  constructor({ getConfig, onStatus }) {
    this.getConfig = getConfig;
    this.onStatus = onStatus;
    this.status = null;
    this.applied = null;   // conf JSON last handed to the container
    this.pulled = null;    // image pulled since this agent started
    this.busy = false;
  }

  available() {
    if (!fs.existsSync('/var/run/docker.sock')) return 'this node was installed without host Docker (--no-host-docker)';
    if (!process.env.FLEET_HOST_WORKSPACE || !process.env.FLEET_INSTALL_DIR) return 'this node was installed by an older install.sh; re-run it to enable the drive';
    return null;
  }

  setStatus(s) {
    const next = { ...s, at: Date.now() };
    const changed = JSON.stringify({ ...this.status, at: 0 }) !== JSON.stringify({ ...next, at: 0 });
    this.status = next;
    if (changed) this.onStatus(next);
  }

  async reconcile() {
    if (this.busy) return;
    this.busy = true;
    try { await this._reconcile(); } catch (e) {
      log(`drive: ${e.message}`);
      this.setStatus({ state: 'error', message: e.message.split('\n')[0].slice(0, 300) });
    } finally { this.busy = false; }
  }

  async _reconcile() {
    const cfg = this.getConfig();
    const d = cfg.drive;
    const why = this.available();
    if (why) return this.setStatus({ state: 'unavailable', message: why });
    if (!d?.password) return this.setStatus({ state: 'off', message: 'waiting for the control plane' });
    if (!d.authkey) return this.setStatus({ state: 'error', message: 'no Tailscale auth key in Settings' });

    const image = d.image || DEFAULT_IMAGE;
    if (this.pulled !== image) {
      const r = await run('docker', ['pull', '-q', image], { allowFail: true, timeout: 600_000 });
      if (r.code === 0) this.pulled = image;
      else log(`drive: pull ${image} failed: ${r.stderr.trim().slice(0, 200)}`);
    }
    const imageId = (await run('docker', ['image', 'inspect', '-f', '{{.Id}}', image], { allowFail: true })).stdout.trim();
    if (!imageId) throw new Error(`drive image ${image} is not available`);

    const host = `fleet-drive-${cfg.nodeName}`.toLowerCase().replace(/[^a-z0-9-]/g, '-').slice(0, 63);
    const spec = {
      image: imageId,
      workspace: process.env.FLEET_HOST_WORKSPACE,
      state: `${process.env.FLEET_INSTALL_DIR}/drive`,
      puid: process.env.PUID || '1000',
      pgid: process.env.PGID || '1000',
      host,
      port: 41642,
      mounts: 1,
    };
    const hash = crypto.createHash('sha256').update(JSON.stringify(spec)).digest('hex').slice(0, 16);
    const cur = await run('docker', ['inspect', '-f', '{{index .Config.Labels "fleet.drive.spec"}} {{.State.Running}}', NAME], { allowFail: true });
    const [curHash, running] = cur.stdout.trim().split(' ');
    if (cur.code !== 0 || curHash !== hash) {
      log(`drive: ${cur.code === 0 ? 'recreating' : 'creating'} ${NAME} as ${host}`);
      await run('docker', ['rm', '-f', NAME], { allowFail: true });
      await run('docker', ['run', '-d', '--name', NAME, '--hostname', host,
        '--restart', 'unless-stopped',
        '--cap-add', 'NET_ADMIN', '--cap-add', 'NET_RAW', '--device', '/dev/net/tun',
        // SYS_ADMIN and DAC_READ_SEARCH (mount.cifs keeps it), and no AppArmor profile (it forbids
        // mount), for the "nodes" share's mounts.
        '--cap-add', 'SYS_ADMIN', '--cap-add', 'DAC_READ_SEARCH', '--security-opt', 'apparmor=unconfined',
        '-v', `${spec.workspace}:/workspace`, '-v', `${spec.state}:/drive`,
        '-e', `PUID=${spec.puid}`, '-e', `PGID=${spec.pgid}`, '-e', `TS_HOSTNAME=${host}`, '-e', `TS_PORT=${spec.port}`,
        '-p', `${spec.port}:${spec.port}/udp`,
        '--label', `fleet.drive.spec=${hash}`,
        '--log-opt', 'max-size=10m', '--log-opt', 'max-file=3',
        image], { timeout: 120_000 });
      this.applied = null;
    } else if (running !== 'true') {
      await run('docker', ['start', NAME], { allowFail: true });
    }

    const conf = JSON.stringify({ password: d.password, authkey: d.authkey, links: d.links || [] });
    if (conf !== this.applied) {
      await run('docker', ['exec', '-i', NAME, 'fleet-drive-apply'], { input: conf, timeout: 30_000 });
      this.applied = conf;
    }
    const st = await run('docker', ['exec', NAME, 'cat', '/run/fleet-drive/status.json'], { allowFail: true });
    let s = {};
    try { s = JSON.parse(st.stdout); } catch {}
    this.setStatus({ state: s.state || 'starting', message: s.message || '', ip: s.ip || null, host: s.host || null, links: s.links ?? null });
  }
}
