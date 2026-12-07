import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export const log = (...a) => console.log(new Date().toISOString(), ...a);

export function run(cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    const child = execFile(cmd, args, { maxBuffer: 16 * 1024 * 1024, timeout: opts.timeout || 30_000, env: opts.env || process.env, cwd: opts.cwd }, (err, stdout, stderr) => {
      if (err && !opts.allowFail) {
        err.message = `${cmd} ${args.join(' ')}: ${(stderr || err.message).toString().trim()}`;
        return reject(err);
      }
      resolve({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, stdout: stdout.toString(), stderr: stderr.toString() });
    });
    if (opts.input !== undefined) { child.stdin.end(opts.input); }
  });
}

export function readJson(file, def) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return def; }
}

export function writeJsonAtomic(file, obj, mode = 0o600) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), { mode });
  fs.renameSync(tmp, file);
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Claude Code stores conversations under ~/.claude/projects/<cwd with non-alphanumerics replaced by '-'>
export const claudeProjectDir = (home, cwd) => path.join(home, '.claude', 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'));
