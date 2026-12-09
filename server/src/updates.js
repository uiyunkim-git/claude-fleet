// Update status: compares the commit each image was built from (FLEET_BUILD_SHA)
// with the newest commit that has published images on GitHub, and Claude Code
// versions with the latest npm release. Results are cached for a few minutes.
const TTL = 2 * 60_000;

export function createUpdates(db, log) {
  let cache = null;
  let cachedAt = 0;
  let inflight = null;
  const compares = new Map();

  const repo = () => db.get('repo', 'uiyunkim-git/claude-fleet');

  async function gh(path) {
    const token = db.get('github_token_sessions');
    const r = await fetch(`https://api.github.com${path}`, {
      headers: { accept: 'application/vnd.github+json', 'user-agent': 'claude-fleet', ...(token ? { authorization: `Bearer ${token}` } : {}) },
      signal: AbortSignal.timeout(15_000),
    });
    if (!r.ok) throw new Error(`GitHub ${path}: ${r.status}`);
    return r.json();
  }

  async function refresh() {
    const out = { latest: null, claudeLatest: null, checkedAt: Date.now(), error: null };
    try {
      const runs = await gh(`/repos/${repo()}/actions/workflows/images.yml/runs?branch=main&status=success&per_page=1`);
      const run = runs.workflow_runs?.[0];
      if (run) {
        out.latest = {
          sha: run.head_sha,
          short: run.head_sha.slice(0, 7),
          date: run.updated_at,
          message: (run.head_commit?.message || '').split('\n')[0],
        };
      }
    } catch (e) { out.error = e.message; }
    try {
      const r = await fetch('https://registry.npmjs.org/@anthropic-ai/claude-code/latest', { signal: AbortSignal.timeout(15_000) });
      if (r.ok) out.claudeLatest = (await r.json()).version;
    } catch {}
    cache = out;
    cachedAt = Date.now();
    return out;
  }

  async function status(force = false) {
    if (!force && cache && Date.now() - cachedAt < TTL) return cache;
    inflight = inflight || refresh().finally(() => { inflight = null; });
    return inflight;
  }

  // How far `sha` is behind the latest published build, with the new commits. CI rebuilds every
  // image on every push, so a build only counts as behind when the newer commits change files
  // that go into this image (`paths`: path prefixes); otherwise it is current in all but name.
  async function behind(sha, paths = null) {
    const latest = cache?.latest;
    if (!sha) return { state: 'unknown' };
    if (!latest) return { state: 'unknown', build: sha.slice(0, 7) };
    if (sha === latest.sha) return { state: 'current', build: sha.slice(0, 7) };
    const key = `${sha}...${latest.sha}:${paths ? paths.join(',') : '*'}`;
    if (!compares.has(key)) {
      try {
        const c = await gh(`/repos/${repo()}/compare/${sha}...${latest.sha}`);
        const files = (c.files || []).map((f) => f.filename);
        // The compare API lists at most 300 files; with more, assume this image changed.
        const touches = !paths || files.length >= 300 || files.some((f) => paths.some((p) => f === p || f.startsWith(p)));
        compares.set(key, {
          state: c.status === 'behind' || c.status === 'identical' || !touches ? 'current' : 'behind',
          build: sha.slice(0, 7),
          count: c.ahead_by,
          commits: (c.commits || []).slice(-20).reverse().map((x) => ({
            sha: x.sha.slice(0, 7),
            message: x.commit.message.split('\n')[0],
            date: x.commit.author?.date,
          })),
        });
      } catch (e) {
        log(`update compare failed: ${e.message}`);
        return { state: 'behind', build: sha.slice(0, 7), count: null, commits: [] };
      }
      if (compares.size > 200) compares.delete(compares.keys().next().value);
    }
    return compares.get(key);
  }

  return { status, behind };
}

export const semverLess = (a, b) => {
  const pa = String(a || '').split('.').map(Number);
  const pb = String(b || '').split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    if ((pa[i] || 0) < (pb[i] || 0)) return true;
    if ((pa[i] || 0) > (pb[i] || 0)) return false;
  }
  return false;
};
