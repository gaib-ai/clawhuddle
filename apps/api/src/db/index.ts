import Database from 'better-sqlite3';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';

let db: Database.Database | undefined;

function chmodIfPresent(target: string, mode: number): void {
  try {
    fs.chmodSync(target, mode);
  } catch (err: any) {
    if (err?.code !== 'ENOENT') throw err;
  }
}

function isSharedSystemDir(dir: string): boolean {
  const resolved = path.resolve(dir);
  const shared = new Set([
    path.resolve('/'),
    path.resolve('/tmp'),
    path.resolve('/var/tmp'),
    path.resolve(os.tmpdir()),
  ]);
  return shared.has(resolved);
}

/**
 * Enforces owner-only permissions on the SQLite database artifacts (0600) and,
 * when not inside a shared system temp root, its parent directory (0700).
 */
export function hardenDatabasePermissions(dbPath: string): void {
  if (!dbPath || dbPath === ':memory:') return;
  const dir = path.dirname(dbPath);
  if (!isSharedSystemDir(dir)) {
    chmodIfPresent(dir, 0o700);
  }
  chmodIfPresent(dbPath, 0o600);
  chmodIfPresent(`${dbPath}-wal`, 0o600);
  chmodIfPresent(`${dbPath}-shm`, 0o600);
}

export function getDb(): Database.Database {
  if (!db) {
    const dbPath = process.env.DATABASE_PATH || './data/db.sqlite';
    const dir = path.dirname(dbPath);
    const prevUmask = process.umask(0o077);
    try {
      if (dbPath !== ':memory:' && !fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      }
      db = new Database(dbPath);
      db.pragma('journal_mode = WAL');
      db.pragma('busy_timeout = 5000');
      db.pragma('foreign_keys = ON');
      hardenDatabasePermissions(dbPath);
    } finally {
      process.umask(prevUmask);
    }
  }
  return db;
}

export function closeDb(): void {
  if (db) {
    db.close();
    db = undefined;
  }
}
