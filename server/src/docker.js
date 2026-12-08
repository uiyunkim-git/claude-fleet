// Minimal Docker Engine API client over the mounted unix socket, used for the
// control plane's self-update. No docker CLI is needed in the server image.
import http from 'node:http';
import fs from 'node:fs';

const SOCK = '/var/run/docker.sock';

export const dockerAvailable = () => { try { return fs.statSync(SOCK).isSocket(); } catch { return false; } };

function call(method, path, body) {
  return new Promise((resolve, reject) => {
    const req = http.request({ socketPath: SOCK, path: `/v1.43${path}`, method, headers: { 'content-type': 'application/json' } }, (res) => {
      let data = '';
      res.on('data', (c) => { data += c; });
      res.on('end', () => {
        if (res.statusCode >= 400) return reject(new Error(`docker ${method} ${path}: ${res.statusCode} ${data.slice(0, 300)}`));
        try { resolve(data ? JSON.parse(data) : null); } catch { resolve(data); }
      });
    });
    req.on('error', reject);
    req.setTimeout(600_000, () => req.destroy(new Error('docker API timeout')));
    req.end(body ? JSON.stringify(body) : undefined);
  });
}

async function pull(image) {
  const i = image.lastIndexOf(':');
  const [name, tag] = i > image.lastIndexOf('/') ? [image.slice(0, i), image.slice(i + 1)] : [image, 'latest'];
  const out = await call('POST', `/images/create?fromImage=${encodeURIComponent(name)}&tag=${encodeURIComponent(tag)}`);
  if (typeof out === 'string' && /"error"/.test(out)) throw new Error(`pull ${image} failed: ${out.slice(-300)}`);
}

// Recreate the compose project in `dir` from a short-lived helper container, so
// the container being replaced isn't the one doing the work.
export async function composeUpdate({ dir, helperImage, name, logFile = 'update.log' }) {
  await pull(helperImage);
  await call('DELETE', `/containers/${name}?force=true`).catch(() => {});
  const script = 'sleep 3; { date; docker compose pull && docker compose up -d --remove-orphans && docker image prune -f; echo "exit=$?"; } >> ' + logFile + ' 2>&1';
  const c = await call('POST', `/containers/create?name=${name}`, {
    Image: helperImage,
    Entrypoint: ['sh'],
    Cmd: ['-c', script],
    WorkingDir: dir,
    User: '0',
    HostConfig: { Binds: [`${SOCK}:${SOCK}`, `${dir}:${dir}`], AutoRemove: true },
  });
  await call('POST', `/containers/${c.Id}/start`);
  return c.Id;
}
