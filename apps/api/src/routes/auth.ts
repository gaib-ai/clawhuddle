import { FastifyInstance } from 'fastify';
import type Database from 'better-sqlite3';
import { getDb } from '../db/index.js';
import { v4 as uuid } from 'uuid';
import { DEFAULT_MAX_MEMBERS, type AcceptInviteRequest } from '@clawhuddle/shared';
import { authPlugin, requireInternal } from '../middleware/auth.js';
import { ROLES } from './org/members.js';

export function parseAllowedDomains(raw: string | undefined = process.env.ALLOWED_DOMAIN): string[] {
  if (!raw) return [];
  return raw
    .split(',')
    .map((d) => d.trim().toLowerCase().replace(/^@/, ''))
    .filter((d) => d.length > 0);
}

/**
 * Shared server-side sign-in access policy combining `ALLOWED_DOMAIN` and
 * database `access_allowlist` rows. When neither is configured, registration
 * is intentionally open.
 */
export function isEmailAllowed(db: Database.Database, email: string): boolean {
  const normalizedEmail = email.toLowerCase().trim();
  const parts = normalizedEmail.split('@');
  if (parts.length !== 2 || !parts[0] || !parts[1] || /\s/.test(normalizedEmail)) {
    return false;
  }
  const domain = parts[1];

  const envDomains = parseAllowedDomains();
  const rules = db.prepare('SELECT type, value FROM access_allowlist').all() as { type: string; value: string }[];

  // No rules and no ALLOWED_DOMAIN = open registration
  if (rules.length === 0 && envDomains.length === 0) {
    return true;
  }

  if (envDomains.includes(domain)) {
    return true;
  }

  return rules.some((rule) => {
    const val = rule.value.toLowerCase().trim();
    if (rule.type === 'email') return val === normalizedEmail;
    if (rule.type === 'domain') return domain === val;
    return false;
  });
}

export async function authRoutes(app: FastifyInstance) {
  // Check if an email is allowed to sign in (internal — called by NextAuth signIn callback)
  app.get<{ Querystring: { email: string } }>(
    '/api/auth/check-access',
    { preHandler: requireInternal },
    async (request, reply) => {
      const { email } = request.query;
      if (!email) {
        return reply.status(400).send({ error: 'validation', message: 'email is required' });
      }

      const db = getDb();
      return { allowed: isEmailAllowed(db, email) };
    }
  );

  // Called by NextAuth on login to sync user (internal — it returns any user's id by email)
  app.post<{ Body: { email: string; name?: string; avatar_url?: string } }>(
    '/api/auth/login',
    { preHandler: requireInternal },
    async (request, reply) => {
      const { email, name, avatar_url } = request.body;
      if (!email) {
        return reply.status(400).send({ error: 'validation', message: 'email is required' });
      }

      const db = getDb();
      if (!isEmailAllowed(db, email)) {
        return reply.status(403).send({ error: 'forbidden', message: 'Access denied' });
      }

      let user = db.prepare('SELECT * FROM users WHERE email = ?').get(email) as any;

      if (!user) {
        // Auto-create user on first login
        const id = uuid();

        db.prepare(
          'INSERT INTO users (id, email, name, avatar_url) VALUES (?, ?, ?, ?)'
        ).run(id, email, name || null, avatar_url || null);

        user = db.prepare('SELECT * FROM users WHERE id = ?').get(id);
      } else {
        // Update last login and optionally name/avatar
        const updates: string[] = ['last_login = CURRENT_TIMESTAMP'];
        const values: any[] = [];

        if (name && !user.name) {
          updates.push('name = ?');
          values.push(name);
        }
        if (avatar_url && !user.avatar_url) {
          updates.push('avatar_url = ?');
          values.push(avatar_url);
        }

        values.push(user.id);
        db.prepare(`UPDATE users SET ${updates.join(', ')} WHERE id = ?`).run(...values);
        user = db.prepare('SELECT * FROM users WHERE id = ?').get(user.id);
      }

      if (user.status === 'disabled') {
        return reply.status(403).send({ error: 'forbidden', message: 'Account is disabled' });
      }

      return { data: user };
    }
  );

  // View invitation details (public — no auth needed so invitees can see before signing in)
  app.get<{ Params: { token: string } }>('/api/invitations/:token', async (request, reply) => {
    const { token } = request.params;
    const db = getDb();

    const invitation = db.prepare(
      `SELECT i.*, o.name as org_name, u.name as invited_by_name
       FROM invitations i
       JOIN organizations o ON o.id = i.org_id
       JOIN users u ON u.id = i.invited_by
       WHERE i.token = ? AND i.status = 'pending'`
    ).get(token) as any;

    if (!invitation) {
      return reply.status(404).send({ error: 'not_found', message: 'Invitation not found' });
    }

    if (new Date(invitation.expires_at) < new Date()) {
      return reply.status(410).send({ error: 'expired', message: 'Invitation has expired' });
    }

    return {
      data: {
        id: invitation.id,
        org_name: invitation.org_name,
        email: invitation.email,
        role: invitation.role,
        invited_by_name: invitation.invited_by_name,
        expires_at: invitation.expires_at,
      },
    };
  });

  // Routes for a signed-in user (bearer API token required)
  await app.register(async function authedRoutes(authed) {
    await authed.register(authPlugin);

    // Get current user info + org list
    authed.get('/api/auth/me', async (request) => {
      const user = request.currentUser!;
      const userId = user.id;

      const db = getDb();

      const orgs = db.prepare(
        `SELECT o.id, o.name, o.slug, o.tier, o.created_at, om.role as member_role
         FROM organizations o
         JOIN org_members om ON om.org_id = o.id
         WHERE om.user_id = ? AND om.status = 'active'
         ORDER BY o.name`
      ).all(userId);

      return { data: { ...user, orgs } };
    });

    // Accept invitation by token
    authed.post<{ Body: AcceptInviteRequest }>(
      '/api/invitations/accept',
      async (request, reply) => {
        const user = request.currentUser!;
        const userId = user.id;

        const { token } = request.body;
        if (!token) {
          return reply.status(400).send({ error: 'validation', message: 'token is required' });
        }

        const db = getDb();
        const limit = Number(process.env.MAX_MEMBERS_PER_ORG) || DEFAULT_MAX_MEMBERS;

        type AcceptOutcome = { status: number; body: Record<string, unknown> };

        const acceptTx = db.transaction((): AcceptOutcome => {
          const invitation = db.prepare(
            "SELECT * FROM invitations WHERE token = ? AND status = 'pending'"
          ).get(token) as any;

          if (!invitation) {
            return { status: 404, body: { error: 'not_found', message: 'Invitation not found or already used' } };
          }

          if (new Date(invitation.expires_at) < new Date()) {
            db.prepare("UPDATE invitations SET status = 'expired' WHERE id = ? AND status = 'pending'").run(invitation.id);
            return { status: 410, body: { error: 'expired', message: 'Invitation has expired' } };
          }

          if (invitation.email.toLowerCase() !== user.email.toLowerCase()) {
            return { status: 403, body: { error: 'forbidden', message: 'Invitation is for a different email' } };
          }

          // Re-check the invite now, not just when it was sent: invitations from
          // before roles were validated can carry any role (including owner from an
          // admin), and the inviter may since have been demoted or removed. The
          // inviter must still be allowed to send this invite: an active owner or
          // admin, and an owner for owner invites.
          const inviter = db.prepare(
            "SELECT role FROM org_members WHERE org_id = ? AND user_id = ? AND status = 'active'"
          ).get(invitation.org_id, invitation.invited_by) as { role: string } | undefined;
          const inviterCanInvite =
            inviter?.role === 'owner' || (inviter?.role === 'admin' && invitation.role !== 'owner');
          if (!ROLES.includes(invitation.role) || !inviterCanInvite) {
            db.prepare("UPDATE invitations SET status = 'expired' WHERE id = ? AND status = 'pending'").run(invitation.id);
            return {
              status: 403,
              body: {
                error: 'forbidden',
                message: 'This invitation is no longer valid. Ask an owner of the organization to invite you again.',
              },
            };
          }

          // Check if already a member
          const existing = db.prepare(
            'SELECT id FROM org_members WHERE org_id = ? AND user_id = ?'
          ).get(invitation.org_id, userId);

          if (existing) {
            db.prepare("UPDATE invitations SET status = 'accepted' WHERE id = ? AND status = 'pending'").run(invitation.id);
            return { status: 200, body: { data: { org_id: invitation.org_id, already_member: true } } };
          }

          // Recheck active member limit atomically so previously over-issued invitations cannot exceed the cap.
          const { count: activeCount } = db.prepare(
            'SELECT COUNT(*) as count FROM org_members WHERE org_id = ?'
          ).get(invitation.org_id) as { count: number };
          if (activeCount >= limit) {
            return {
              status: 403,
              body: {
                error: 'member_limit',
                message: `Member limit reached (${activeCount}/${limit}). Adjust MAX_MEMBERS_PER_ORG to increase.`,
                limit,
                current: activeCount,
              },
            };
          }

          // Atomically claim the pending invitation before inserting the membership.
          const claimed = db.prepare(
            "UPDATE invitations SET status = 'accepted' WHERE id = ? AND status = 'pending'"
          ).run(invitation.id);
          if (claimed.changes !== 1) {
            return { status: 404, body: { error: 'not_found', message: 'Invitation not found or already used' } };
          }

          // Create membership
          const memberId = uuid();
          db.prepare(
            'INSERT INTO org_members (id, org_id, user_id, role) VALUES (?, ?, ?, ?)'
          ).run(memberId, invitation.org_id, userId, invitation.role);

          return { status: 200, body: { data: { org_id: invitation.org_id, member_id: memberId } } };
        });

        const outcome = acceptTx.immediate();
        if (outcome.status === 200) {
          return outcome.body;
        }
        return reply.status(outcome.status).send(outcome.body);
      }
    );
  });
}
