import crypto from 'node:crypto';

export const randomToken = (bytes = 32) => crypto.randomBytes(bytes).toString('base64url');
export const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');

export function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(pw, salt, 64, { N: 16384, r: 8, p: 1 });
  return `scrypt$${salt.toString('base64')}$${hash.toString('base64')}`;
}

export function verifyPassword(pw, stored) {
  if (!stored || !stored.startsWith('scrypt$')) return false;
  const [, saltB64, hashB64] = stored.split('$');
  const expected = Buffer.from(hashB64, 'base64');
  const got = crypto.scryptSync(pw, Buffer.from(saltB64, 'base64'), expected.length, { N: 16384, r: 8, p: 1 });
  return crypto.timingSafeEqual(expected, got);
}

export function safeEqual(a, b) {
  const A = Buffer.from(String(a));
  const B = Buffer.from(String(b));
  return A.length === B.length && crypto.timingSafeEqual(A, B);
}

export function parseCookies(header) {
  const out = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

const SESSION_TTL = 30 * 24 * 3600 * 1000;
export const COOKIE = 'fleet_session';

export function createAuth(db) {
  const ins = db.raw.prepare('INSERT INTO auth_sessions(token_hash, created, expires, ua) VALUES(?, ?, ?, ?)');
  const get = db.raw.prepare('SELECT * FROM auth_sessions WHERE token_hash = ?');
  const del = db.raw.prepare('DELETE FROM auth_sessions WHERE token_hash = ?');
  const delAll = db.raw.prepare('DELETE FROM auth_sessions');
  const touch = db.raw.prepare('UPDATE auth_sessions SET expires = ? WHERE token_hash = ?');
  const purge = db.raw.prepare('DELETE FROM auth_sessions WHERE expires < ?');

  // Simple per-IP login throttling.
  const attempts = new Map();

  return {
    login(ip) {
      const now = Date.now();
      const a = attempts.get(ip) || { n: 0, until: 0 };
      if (a.until > now) return { ok: false, retryAfter: Math.ceil((a.until - now) / 1000) };
      return { ok: true };
    },
    failed(ip) {
      const a = attempts.get(ip) || { n: 0, until: 0 };
      a.n += 1;
      if (a.n >= 5) { a.until = Date.now() + Math.min(300, 2 ** (a.n - 4) * 5) * 1000; }
      attempts.set(ip, a);
    },
    succeeded(ip) { attempts.delete(ip); },
    issue(ua) {
      const token = randomToken();
      ins.run(sha256(token), Date.now(), Date.now() + SESSION_TTL, (ua || '').slice(0, 200));
      purge.run(Date.now());
      return token;
    },
    check(token) {
      if (!token) return false;
      const h = sha256(token);
      const row = get.get(h);
      if (!row || row.expires < Date.now()) return false;
      if (row.expires - Date.now() < SESSION_TTL / 2) touch.run(Date.now() + SESSION_TTL, h);
      return true;
    },
    revoke(token) { if (token) del.run(sha256(token)); },
    revokeAll() { delAll.run(); },
    cookie(token, secure) {
      return `${COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_TTL / 1000}${secure ? '; Secure' : ''}`;
    },
    clearCookie() { return `${COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`; },
  };
}
