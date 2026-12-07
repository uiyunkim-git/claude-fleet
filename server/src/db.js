import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';

export function openDb(dataDir) {
  fs.mkdirSync(dataDir, { recursive: true });
  const db = new Database(path.join(dataDir, 'fleet.db'));
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.exec(`
    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT
    );
    CREATE TABLE IF NOT EXISTS auth_sessions (
      token_hash TEXT PRIMARY KEY,
      created INTEGER NOT NULL,
      expires INTEGER NOT NULL,
      ua TEXT
    );
    CREATE TABLE IF NOT EXISTS enroll_tokens (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      token TEXT NOT NULL UNIQUE,
      created INTEGER NOT NULL,
      expires INTEGER,
      revoked INTEGER NOT NULL DEFAULT 0,
      uses INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS nodes (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      secret_hash TEXT NOT NULL,
      created INTEGER NOT NULL,
      last_seen INTEGER,
      info TEXT,
      sessions TEXT,
      enrolled_with TEXT
    );
    CREATE TABLE IF NOT EXISTS messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ts INTEGER NOT NULL,
      from_addr TEXT NOT NULL,
      to_addr TEXT NOT NULL,
      body TEXT NOT NULL,
      status TEXT NOT NULL,
      error TEXT
    );
    CREATE TABLE IF NOT EXISTS events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ts INTEGER NOT NULL,
      level TEXT NOT NULL,
      node_id TEXT,
      text TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS events_ts ON events(ts);
    CREATE INDEX IF NOT EXISTS messages_ts ON messages(ts);
  `);

  const getS = db.prepare('SELECT value FROM settings WHERE key = ?');
  const setS = db.prepare('INSERT INTO settings(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
  const delS = db.prepare('DELETE FROM settings WHERE key = ?');
  const insEvent = db.prepare('INSERT INTO events(ts, level, node_id, text) VALUES(?, ?, ?, ?)');

  return {
    raw: db,
    get(key, def = null) {
      const r = getS.get(key);
      return r ? r.value : def;
    },
    set(key, value) {
      if (value === null || value === undefined) delS.run(key);
      else setS.run(key, String(value));
    },
    event(level, nodeId, text) {
      insEvent.run(Date.now(), level, nodeId || null, text);
      // keep the log bounded
      if (Math.random() < 0.02) db.prepare('DELETE FROM events WHERE id < (SELECT MAX(id) - 5000 FROM events)').run();
    },
  };
}
