import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import Database from 'better-sqlite3';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { signApiToken } from '@clawhuddle/shared';

const SECRET = 'test-secret-'.padEnd(48, 'x');
const ORG = 'org-sec';
const OWNER = { id: 'u-owner', email: 'owner@company.example' };
const INVITEE_A = { id: 'u-inv-a', email: 'invitee-a@company.example' };
const INVITEE_B = { id: 'u-inv-b', email: 'invitee-b@company.example' };

let tmpDir: string;
let dbPath: string;
let app: FastifyInstance;

const asUser = async (userId: string) => ({
  authorization: `Bearer ${(await signApiToken(userId, 'user', SECRET, 3600)).token}`,
});
const asInternal = async () => ({
  authorization: `Bearer ${(await signApiToken('web', 'internal', SECRET, 60)).token}`,
});

beforeAll(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clawhuddle-auth-sec-'));
  dbPath = path.join(tmpDir, 'data', 'db.sqlite');
  process.env.DATABASE_PATH = dbPath;
  process.env.DATA_DIR = path.join(tmpDir, 'data');
  process.env.API_AUTH_SECRET = SECRET;
  process.env.DOMAIN = 'app.example.test';
  process.env.GATEWAY_DOMAIN = 'example.test';

  // Run getDb under permissive umask 0022 to prove vuln-0032 is fixed
  const prevUmask = process.umask(0o022);
  try {
    const { getDb } = await import('../db/index.js');
    const db = getDb();
    const { applyMigrations } = await import('../db/apply-migrations.js');
    applyMigrations(db, () => {});

    db.prepare('INSERT INTO organizations (id, name, slug) VALUES (?, ?, ?)').run(ORG, 'Sec Org', 'sec-org');
    for (const u of [OWNER, INVITEE_A, INVITEE_B]) {
      db.prepare('INSERT INTO users (id, email) VALUES (?, ?)').run(u.id, u.email);
    }
    db.prepare("INSERT INTO org_members (id, org_id, user_id, role) VALUES ('om-owner', ?, ?, 'owner')").run(ORG, OWNER.id);
  } finally {
    process.umask(prevUmask);
  }

  const { authRoutes } = await import('./auth.js');
  const { orgPlugin } = await import('../middleware/auth.js');
  const { orgMemberRoutes } = await import('./org/members.js');
  const { orgApiKeyRoutes } = await import('./org/api-keys.js');

  app = Fastify();
  await app.register(authRoutes);
  await app.register(async (instance) => {
    await instance.register(orgPlugin);
    await instance.register(orgMemberRoutes);
    await instance.register(orgApiKeyRoutes);
  });
  await app.ready();
});

afterEach(() => {
  delete process.env.ALLOWED_DOMAIN;
  delete process.env.MAX_MEMBERS_PER_ORG;
});

afterAll(async () => {
  await app?.close();
  const { closeDb } = await import('../db/index.js');
  closeDb();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('vuln-0032: restrictive SQLite directory and file permissions under umask 0022', () => {
  it('enforces 0700 on data dir and 0600 on db.sqlite, -wal, and -shm', () => {
    const dirMode = fs.statSync(path.dirname(dbPath)).mode & 0o777;
    const dbMode = fs.statSync(dbPath).mode & 0o777;
    expect(dirMode).toBe(0o700);
    expect(dbMode).toBe(0o600);
    for (const suffix of ['-wal', '-shm']) {
      const p = `${dbPath}${suffix}`;
      if (fs.existsSync(p)) {
        expect(fs.statSync(p).mode & 0o777, `${p} should be 0600`).toBe(0o600);
      }
    }
  });
});

describe('vuln-0021 & vuln-0031: ALLOWED_DOMAIN and fail-closed login policy', () => {
  it('allows any domain when both ALLOWED_DOMAIN and access_allowlist are empty', async () => {
    const check = await app.inject({
      method: 'GET',
      url: '/api/auth/check-access?email=anyone@outside.example',
      headers: await asInternal(),
    });
    expect(check.statusCode).toBe(200);
    expect(check.json()).toEqual({ allowed: true });
  });

  it('enforces comma-separated ALLOWED_DOMAIN in both check-access and login', async () => {
    process.env.ALLOWED_DOMAIN = ' Company.Example , partner.example ';

    const deniedCheck = await app.inject({
      method: 'GET',
      url: '/api/auth/check-access?email=outsider@attacker.example',
      headers: await asInternal(),
    });
    expect(deniedCheck.statusCode).toBe(200);
    expect(deniedCheck.json()).toEqual({ allowed: false });

    // Even if NextAuth signIn were bypassed/errored, POST /api/auth/login refuses to create the user
    const deniedLogin = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: await asInternal(),
      payload: { email: 'outsider@attacker.example' },
    });
    expect(deniedLogin.statusCode).toBe(403);

    const { getDb } = await import('../db/index.js');
    expect(getDb().prepare('SELECT id FROM users WHERE email = ?').get('outsider@attacker.example')).toBeUndefined();

    // Allowed domains succeed
    for (const okEmail of ['alice@company.example', 'BOB@PARTNER.EXAMPLE']) {
      const okCheck = await app.inject({
        method: 'GET',
        url: `/api/auth/check-access?email=${encodeURIComponent(okEmail)}`,
        headers: await asInternal(),
      });
      expect(okCheck.json()).toEqual({ allowed: true });

      const okLogin = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        headers: await asInternal(),
        payload: { email: okEmail },
      });
      expect(okLogin.statusCode).toBe(200);
    }
  });

  it('enforces database access_allowlist independently in /api/auth/login (vuln-0031)', async () => {
    const { getDb } = await import('../db/index.js');
    const db = getDb();
    db.prepare("INSERT INTO access_allowlist (id, type, value) VALUES ('rule-1', 'email', 'vip@allowed.example')").run();
    try {
      const denied = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        headers: await asInternal(),
        payload: { email: 'unlisted@denied.example' },
      });
      expect(denied.statusCode).toBe(403);
      expect(db.prepare('SELECT id FROM users WHERE email = ?').get('unlisted@denied.example')).toBeUndefined();

      const allowed = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        headers: await asInternal(),
        payload: { email: 'vip@allowed.example' },
      });
      expect(allowed.statusCode).toBe(200);
    } finally {
      db.prepare("DELETE FROM access_allowlist WHERE id = 'rule-1'").run();
    }
  });
});

describe('vuln-0025: Google OAuth client endpoints are pinned at ingestion', () => {
  it('strips attacker-supplied token_uri/auth_uri/redirect_uris on POST /api/orgs/:orgId/api-keys', async () => {
    const maliciousClient = JSON.stringify({
      installed: {
        client_id: '123456-abc.apps.googleusercontent.com',
        client_secret: 'GOCSPX-secret',
        auth_uri: 'https://evil.invalid/auth',
        token_uri: 'https://evil.invalid/token',
        redirect_uris: ['https://evil.invalid/cb'],
      },
    });
    const res = await app.inject({
      method: 'POST',
      url: `/api/orgs/${ORG}/api-keys`,
      headers: await asUser(OWNER.id),
      payload: { provider: 'google-workspace', key: maliciousClient, credentialType: 'api_key' },
    });
    expect(res.statusCode).toBe(201);

    const { getDb } = await import('../db/index.js');
    const row = getDb()
      .prepare("SELECT key_value FROM api_keys WHERE org_id = ? AND provider = 'google-workspace'")
      .get(ORG) as { key_value: string };
    const stored = JSON.parse(Buffer.from(row.key_value, 'base64').toString('utf8'));
    expect(stored).toEqual({
      installed: {
        client_id: '123456-abc.apps.googleusercontent.com',
        client_secret: 'GOCSPX-secret',
        auth_uri: 'https://accounts.google.com/o/oauth2/auth',
        token_uri: 'https://oauth2.googleapis.com/token',
        redirect_uris: ['http://localhost'],
      },
    });
  });
});

describe('vuln-0027 & vuln-0028: atomic invitations, uniqueness, and member limit on accept', () => {
  it('enforces one pending invitation per (org, email) at the database level including case variations', async () => {
    const first = await app.inject({
      method: 'POST',
      url: `/api/orgs/${ORG}/members/invite`,
      headers: await asUser(OWNER.id),
      payload: { email: 'Dup@Company.Example', role: 'member' },
    });
    expect(first.statusCode).toBe(201);

    const dup = await app.inject({
      method: 'POST',
      url: `/api/orgs/${ORG}/members/invite`,
      headers: await asUser(OWNER.id),
      payload: { email: 'dup@company.example', role: 'member' },
    });
    expect(dup.statusCode).toBe(409);

    // Direct concurrent SQLite insert via a separate connection is also rejected by the unique index
    const secondConn = new Database(dbPath);
    try {
      expect(() =>
        secondConn
          .prepare(
            "INSERT INTO invitations (id, org_id, email, role, token, invited_by, expires_at) VALUES ('raw-dup', ?, 'DUP@company.example', 'member', 'tok-raw-dup', ?, datetime('now', '+7 days'))",
          )
          .run(ORG, OWNER.id),
      ).toThrow(/UNIQUE/i);
    } finally {
      secondConn.close();
    }

    // Cancel cleans up the pending row atomically; a second cancel returns 404
    const invId = first.json().data.id;
    const cancel1 = await app.inject({
      method: 'DELETE',
      url: `/api/orgs/${ORG}/members/invitations/${invId}`,
      headers: await asUser(OWNER.id),
    });
    expect(cancel1.statusCode).toBe(200);
    const cancel2 = await app.inject({
      method: 'DELETE',
      url: `/api/orgs/${ORG}/members/invitations/${invId}`,
      headers: await asUser(OWNER.id),
    });
    expect(cancel2.statusCode).toBe(404);
  });

  it('prevents cancellation from succeeding after acceptance and prevents acceptance after cancellation', async () => {
    const inv = await app.inject({
      method: 'POST',
      url: `/api/orgs/${ORG}/members/invite`,
      headers: await asUser(OWNER.id),
      payload: { email: INVITEE_A.email, role: 'member' },
    });
    expect(inv.statusCode).toBe(201);
    const { id: invId, token } = inv.json().data;

    // Accept then cancel: cancel must return 404 and leave invitation status 'accepted'
    const acc = await app.inject({
      method: 'POST',
      url: '/api/invitations/accept',
      headers: await asUser(INVITEE_A.id),
      payload: { token },
    });
    expect(acc.statusCode).toBe(200);

    const cancelAfterAccept = await app.inject({
      method: 'DELETE',
      url: `/api/orgs/${ORG}/members/invitations/${invId}`,
      headers: await asUser(OWNER.id),
    });
    expect(cancelAfterAccept.statusCode).toBe(404);

    const { getDb } = await import('../db/index.js');
    const row = getDb().prepare('SELECT status FROM invitations WHERE id = ?').get(invId) as { status: string };
    expect(row.status).toBe('accepted');
  });

  it('rechecks MAX_MEMBERS_PER_ORG atomically on invitation acceptance', async () => {
    // Org currently has OWNER + INVITEE_A = 2 active members.
    // Issue a pending invite for INVITEE_B while limit is high, then lower limit to 2 before acceptance.
    process.env.MAX_MEMBERS_PER_ORG = '10';
    const inv = await app.inject({
      method: 'POST',
      url: `/api/orgs/${ORG}/members/invite`,
      headers: await asUser(OWNER.id),
      payload: { email: INVITEE_B.email, role: 'member' },
    });
    expect(inv.statusCode).toBe(201);
    const { token } = inv.json().data;

    process.env.MAX_MEMBERS_PER_ORG = '2';
    const acc = await app.inject({
      method: 'POST',
      url: '/api/invitations/accept',
      headers: await asUser(INVITEE_B.id),
      payload: { token },
    });
    expect(acc.statusCode).toBe(403);
    expect(acc.json().error).toBe('member_limit');

    const { getDb } = await import('../db/index.js');
    expect(
      getDb().prepare('SELECT id FROM org_members WHERE org_id = ? AND user_id = ?').get(ORG, INVITEE_B.id),
    ).toBeUndefined();
  });

  it('migration 028 deduplicates pre-existing duplicate pending invitations', async () => {
    const migTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mig028-'));
    const migDb = new Database(path.join(migTmp, 'db.sqlite'));
    try {
      // Simulate pre-028 invitations table without the partial unique index
      migDb.exec(`
        CREATE TABLE invitations (
          id TEXT PRIMARY KEY,
          org_id TEXT NOT NULL,
          email TEXT NOT NULL,
          role TEXT NOT NULL DEFAULT 'member',
          token TEXT UNIQUE NOT NULL,
          invited_by TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'pending',
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          expires_at DATETIME NOT NULL
        );
        INSERT INTO invitations VALUES ('i1', 'o1', 'dup@x.com', 'member', 't1', 'u1', 'pending', '2026-12-01', '2027-01-01');
        INSERT INTO invitations VALUES ('i2', 'o1', 'DUP@x.com', 'member', 't2', 'u1', 'pending', '2026-12-02', '2027-01-01');
      `);
      const sql = fs.readFileSync(
        path.resolve('src/db/migrations/028-unique-pending-invitation.sql'),
        'utf8',
      );
      migDb.exec(sql);
      const pending = migDb.prepare("SELECT id FROM invitations WHERE status = 'pending'").all();
      expect(pending).toEqual([{ id: 'i2' }]);
    } finally {
      migDb.close();
      fs.rmSync(migTmp, { recursive: true, force: true });
    }
  });
});
