import { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { getDb } from '../../db/index.js';
import { canManageGatewaysOf, requireRole } from '../../middleware/auth.js';
import {
  createGateway,
  deployGateway,
  stopGateway,
  startGateway,
  restartGateway,
  removeGateway,
  getGatewayStatus,
  getOrgContainerIds,
  approvePairing,
  listPairingRequests,
  listDeviceRequests,
  approveDeviceRequest,
  rejectDeviceRequest,
  decideBrowserPair,
  collectDeviceRequests,
  syncGatewayConfig,
  getGoogleAccounts,
  startGoogleSignIn,
  finishGoogleSignIn,
  removeGoogleAccount,
  GatewayLimitError,
  UnsafeGatewayPathError,
} from '../../services/gateway.js';
import {
  containerNameFor,
  effectiveGatewayLimit,
  findGatewayRow,
  listMemberGateways,
  orgAllowsHermes,
  listOrgGateways,
  setGatewayState,
  summarizeGateway,
  type GatewayRow,
} from '../../services/gateway-store.js';
import {
  PROVIDER_IDS,
  MODEL_IDS,
  USAGE_RANGES,
  isGatewayRuntime,
  type CreateGatewayRequest,
  type GatewayAccess,
  type GatewayRuntime,
  type UpdateGatewayRequest,
} from '@clawhuddle/shared';
import { RedeployInProgressError, getRedeployAll, startRedeployAll } from '../../services/redeploy-all.js';
import { getGatewayUsage, getUsageSnapshot, isUsageSnapshotRunning, takeUsageSnapshot } from '../../services/usage.js';

declare module 'fastify' {
  interface FastifyRequest {
    /** Set by requireGatewayAccess: the instance :gatewayId names. */
    gateway?: GatewayRow;
  }
}

const MAX_LABEL_LENGTH = 60;
const CHANNELS = ['telegram', 'discord', 'slack'];

/** Error message for an invalid label, or null. */
function labelProblem(label: unknown): string | null {
  if (label === undefined || label === null) return null;
  if (typeof label !== 'string') return 'Label must be a string';
  if (label.length > MAX_LABEL_LENGTH) return `Label must be at most ${MAX_LABEL_LENGTH} characters`;
  if (/[\u0000-\u001f\u007f]/.test(label)) return 'Label must be a single line of text';
  return null;
}

/**
 * The runtime a create request asks for (default OpenClaw), or the reply to
 * send instead: an unknown value, or Hermes in an org that has not turned it on.
 */
function runtimeFor(orgId: string, value: unknown, reply: FastifyReply): GatewayRuntime | null {
  if (value === undefined || value === null) return 'openclaw';
  if (!isGatewayRuntime(value)) {
    reply.status(400).send({ error: 'validation', message: `Unknown runtime: ${String(value)}` });
    return null;
  }
  if (value === 'hermes' && !orgAllowsHermes(orgId)) {
    reply.status(403).send({ error: 'runtime_disabled', message: 'Hermes instances are not enabled for this organization' });
    return null;
  }
  return value;
}

function maskToken(token: string): string {
  if (token.length <= 10) return '***';
  return token.slice(0, 6) + '...' + token.slice(-4);
}

/**
 * Loads :gatewayId onto request.gateway. A member may act on their own
 * instances; owners and admins on anyone's, maintainers on plain members' —
 * except that, as for role changes, an admin cannot `release` (open) an
 * owner's gateway, and a maintainer cannot `remove` anyone's but their own.
 */
function requireGatewayAccess(opts: { release?: boolean; ownOnly?: boolean; remove?: boolean } = {}) {
  return async (request: FastifyRequest, reply: FastifyReply) => {
    const { gatewayId } = request.params as { gatewayId: string };
    const row = findGatewayRow(request.orgId!, gatewayId);
    if (!row) {
      return reply.status(404).send({ error: 'not_found', message: 'Gateway not found' });
    }
    const me = request.orgMember!;
    if (row.member_id !== me.id) {
      if (opts.ownOnly) {
        return reply.status(403).send({ error: 'forbidden', message: 'Only the instance’s own member can do this' });
      }
      if (!canManageGatewaysOf(me.role, row.member_role)) {
        return reply.status(403).send({ error: 'forbidden', message: 'Insufficient permissions' });
      }
      if (opts.remove && me.role === 'maintainer') {
        return reply.status(403).send({ error: 'forbidden', message: 'Maintainers can only remove their own instances' });
      }
      if (opts.release && row.member_role === 'owner' && me.role !== 'owner') {
        return reply.status(403).send({ error: 'forbidden', message: "Only owners can open an owner's gateway" });
      }
    }
    request.gateway = row;
  };
}

function sendGatewayError(reply: FastifyReply, err: any) {
  if (err instanceof GatewayLimitError) {
    return reply.status(403).send({ error: err.code, message: err.message, limit: err.limit, current: err.current });
  }
  if (err instanceof UnsafeGatewayPathError) {
    return reply.status(400).send({ error: err.code, message: 'Instance contains an unsafe file path' });
  }
  // Never leak raw host filesystem paths or process PIDs from Node errno errors.
  if (err && typeof err === 'object' && typeof err.syscall === 'string' && typeof err.code === 'string') {
    return reply.status(400).send({ error: 'gateway_error', message: 'Instance filesystem operation failed' });
  }
  return reply.status(400).send({ error: 'gateway_error', message: err.message });
}

export async function orgGatewayRoutes(app: FastifyInstance) {
  app.decorateRequest('gateway', undefined);

  // Every instance in the org (admin+ only). Tokens are never part of a list;
  // an admin gets one at a time from GET .../gateways/:gatewayId/access.
  app.get(
    '/api/orgs/:orgId/gateways',
    { preHandler: requireRole('owner', 'admin') },
    async (request) => {
      const orgId = request.orgId!;
      const db = getDb();
      const users = new Map(
        (db
          .prepare('SELECT om.id AS member_id, u.email, u.name FROM org_members om JOIN users u ON u.id = om.user_id WHERE om.org_id = ?')
          .all(orgId) as { member_id: string; email: string; name: string | null }[]).map((u) => [u.member_id, u]),
      );
      const containerIds = await getOrgContainerIds(orgId);
      const data = listOrgGateways(orgId).map((g) => ({
        ...summarizeGateway(g),
        email: users.get(g.member_id)?.email,
        name: users.get(g.member_id)?.name ?? null,
        container_id: containerIds.get(containerNameFor(g)) ?? null,
      }));
      return { data };
    },
  );

  // Own instances, with the bearer token the Control UI needs, and the limit.
  app.get('/api/orgs/:orgId/me/gateways', async (request) => {
    const me = request.orgMember!;
    const { limit, current } = effectiveGatewayLimit(request.orgId!, me.id);
    return { data: listMemberGateways(me.id), limit, current };
  });

  // Browsers and devices waiting to be let into one of my instances' Control UI:
  // device requests (which the instance's own loop usually approves first) and
  // browsers showing a pairing code (which nothing approves by itself).
  app.get('/api/orgs/:orgId/me/device-requests', async (request) => {
    return collectDeviceRequests(listMemberGateways(request.orgMember!.id));
  });

  // Same across the whole org (admin+), each request tagged with its member.
  app.get(
    '/api/orgs/:orgId/device-requests',
    { preHandler: requireRole('owner', 'admin') },
    async (request) => {
      const orgId = request.orgId!;
      const users = new Map(
        (getDb()
          .prepare('SELECT om.id AS member_id, u.email, u.name FROM org_members om JOIN users u ON u.id = om.user_id WHERE om.org_id = ?')
          .all(orgId) as { member_id: string; email: string; name: string | null }[]).map((u) => [u.member_id, u]),
      );
      return collectDeviceRequests(listOrgGateways(orgId), (g) => ({
        ...summarizeGateway(g),
        email: users.get(g.member_id)?.email,
        name: users.get(g.member_id)?.name ?? null,
      }));
    },
  );

  // Member self-service: add an instance (within the limit) and deploy it
  app.post<{ Body: CreateGatewayRequest }>(
    '/api/orgs/:orgId/me/gateways',
    async (request, reply) => {
      const labelError = labelProblem(request.body?.label);
      if (labelError) return reply.status(400).send({ error: 'validation', message: labelError });
      const runtime = runtimeFor(request.orgId!, request.body?.runtime, reply);
      if (!runtime) return reply;
      try {
        const result = await createGateway(request.orgId!, request.orgMember!.id, { label: request.body?.label?.trim() || null, runtime });
        return reply.status(201).send({ data: result });
      } catch (err: any) {
        return sendGatewayError(reply, err);
      }
    },
  );

  // Add an instance for a member (admin+, or a maintainer for a plain member);
  // same limit as self-service
  app.post<{ Params: { orgId: string; memberId: string }; Body: CreateGatewayRequest }>(
    '/api/orgs/:orgId/gateways/members/:memberId',
    { preHandler: requireRole('owner', 'admin', 'maintainer') },
    async (request, reply) => {
      const { orgId, memberId } = request.params;
      const member = getDb()
        .prepare('SELECT id, role FROM org_members WHERE id = ? AND org_id = ?')
        .get(memberId, orgId) as { id: string; role: string } | undefined;
      if (!member) {
        return reply.status(404).send({ error: 'not_found', message: 'Member not found' });
      }
      const me = request.orgMember!;
      if (member.id !== me.id && !canManageGatewaysOf(me.role, member.role)) {
        return reply.status(403).send({ error: 'forbidden', message: 'Insufficient permissions' });
      }
      const labelError = labelProblem(request.body?.label);
      if (labelError) return reply.status(400).send({ error: 'validation', message: labelError });
      const runtime = runtimeFor(orgId, request.body?.runtime, reply);
      if (!runtime) return reply;
      try {
        const result = await createGateway(orgId, memberId, { label: request.body?.label?.trim() || null, runtime });
        return reply.status(201).send({ data: result });
      } catch (err: any) {
        return sendGatewayError(reply, err);
      }
    },
  );

  // Redeploy every instance in the org, or every instance of one runtime. A
  // background run, a few at a time (services/redeploy-all.ts); GET follows it.
  app.post<{ Params: { orgId: string }; Body: { runtime?: string | null } | undefined }>(
    '/api/orgs/:orgId/gateways/redeploy-all',
    { preHandler: requireRole('owner', 'admin') },
    async (request, reply) => {
      const runtime = request.body?.runtime ?? null;
      if (runtime !== null && !isGatewayRuntime(runtime)) {
        return reply.status(400).send({ error: 'validation', message: 'runtime must be openclaw or hermes' });
      }
      try {
        const { run } = startRedeployAll(request.params.orgId, runtime);
        request.log.info({ orgId: request.params.orgId, runtime, instances: run.items.length, by: request.currentUser!.id }, 'redeploy all started');
        return reply.status(202).send({ data: run });
      } catch (err: any) {
        if (err instanceof RedeployInProgressError) {
          return reply.status(409).send({ error: 'redeploy_in_progress', message: err.message, data: err.run });
        }
        return sendGatewayError(reply, err);
      }
    },
  );

  app.get<{ Params: { orgId: string } }>(
    '/api/orgs/:orgId/gateways/redeploy-all',
    { preHandler: requireRole('owner', 'admin') },
    async (request) => ({ data: getRedeployAll(request.params.orgId) }),
  );

  // --- per-instance routes: own instance, or admin+ ---------------------------

  type GatewayParams = { Params: { orgId: string; gatewayId: string } };
  const own = { preHandler: requireGatewayAccess() };

  app.get<GatewayParams>('/api/orgs/:orgId/gateways/:gatewayId/status', own, async (request, reply) => {
    try {
      return { data: await getGatewayStatus(request.orgId!, request.gateway!.id) };
    } catch (err: any) {
      return sendGatewayError(reply, err);
    }
  });

  // restart = reboot the container as is; redeploy = rebuild it from the
  // current platform config (keys, skills, channels, model).
  for (const [action, run] of [
    ['start', startGateway],
    ['stop', stopGateway],
    ['restart', restartGateway],
    ['redeploy', deployGateway],
  ] as const) {
    app.post<GatewayParams>(`/api/orgs/:orgId/gateways/:gatewayId/${action}`, own, async (request, reply) => {
      try {
        return { data: await run(request.orgId!, request.gateway!.id) };
      } catch (err: any) {
        return sendGatewayError(reply, err);
      }
    });
  }

  app.delete<GatewayParams>('/api/orgs/:orgId/gateways/:gatewayId', { preHandler: requireGatewayAccess({ remove: true }) }, async (request, reply) => {
    try {
      return { data: await removeGateway(request.orgId!, request.gateway!.id) };
    } catch (err: any) {
      return sendGatewayError(reply, err);
    }
  });

  // Label and per-instance primary-provider pin (null = follow the member/org)
  app.patch<GatewayParams & { Body: UpdateGatewayRequest }>(
    '/api/orgs/:orgId/gateways/:gatewayId',
    own,
    async (request, reply) => {
      const body = request.body || {};
      const patch: { label?: string | null; primary_provider?: string | null; primary_model?: string | null } = {};
      if ('label' in body) {
        const labelError = labelProblem(body.label);
        if (labelError) return reply.status(400).send({ error: 'validation', message: labelError });
        patch.label = body.label?.trim() || null;
      }
      if ('primary_provider' in body) {
        const next = body.primary_provider ?? null;
        if (next !== null && !PROVIDER_IDS.includes(next)) {
          return reply.status(400).send({ error: 'validation', message: `Unknown provider: ${next}` });
        }
        patch.primary_provider = next;
      }
      if ('primary_model' in body) {
        const next = body.primary_model ?? null;
        if (next !== null && !MODEL_IDS.includes(next)) {
          return reply.status(400).send({ error: 'validation', message: `Unknown model: ${next}` });
        }
        patch.primary_model = next;
        // A model names its provider, so the older provider pin would only
        // shadow it on clear; drop it unless this request sets it explicitly.
        if (!('primary_provider' in body)) patch.primary_provider = null;
      }
      if (Object.keys(patch).length === 0) {
        return reply.status(400).send({ error: 'validation', message: 'No updatable fields provided' });
      }

      const prev = {
        label: request.gateway!.label,
        primary_provider: request.gateway!.primary_provider,
        primary_model: request.gateway!.primary_model,
      };
      setGatewayState(request.gateway!.id, patch);
      // The primary provider is baked into agents.defaults at config-generation
      // time; rewrite the file now, the change takes effect on the next restart.
      if ('primary_provider' in patch || 'primary_model' in patch) {
        try {
          syncGatewayConfig(request.orgId!, request.gateway!.id);
        } catch (err) {
          setGatewayState(request.gateway!.id, prev);
          request.log.warn({ err, orgId: request.orgId, gatewayId: request.gateway!.id }, 'gateway config sync refused');
          return sendGatewayError(reply, err);
        }
      }

      return { data: summarizeGateway(findGatewayRow(request.orgId!, request.gateway!.id)!) };
    },
  );

  // Hand an admin the credentials to open an instance's Control UI. Gateway
  // tokens are never part of a list; they are only released here, one instance
  // at a time, on an explicit request that is logged. Admins can't open an
  // owner's gateway (same rule as role changes); owners can open any;
  // maintainers only plain members' (requireGatewayAccess).
  app.get<GatewayParams>(
    '/api/orgs/:orgId/gateways/:gatewayId/access',
    { preHandler: [requireRole('owner', 'admin', 'maintainer'), requireGatewayAccess({ release: true })] },
    async (request, reply) => {
      const g = request.gateway!;
      request.log.info(
        { orgId: request.orgId, gatewayId: g.id, memberId: g.member_id, targetUserId: g.user_id, adminUserId: request.currentUser!.id },
        'admin opened member gateway',
      );
      reply.header('Cache-Control', 'no-store');
      const data: GatewayAccess = {
        runtime: g.runtime,
        gateway_token: g.token,
        gateway_subdomain: g.subdomain,
        gateway_port: g.port,
      };
      // A Hermes dashboard has a sign-in page: the token is its password, this the name.
      if (g.runtime === 'hermes') data.dashboard_username = g.subdomain;
      return { data };
    },
  );

  // --- channels: bot tokens are per instance ----------------------------------

  app.get<GatewayParams>('/api/orgs/:orgId/gateways/:gatewayId/channels', own, async (request) => {
    const rows = getDb()
      .prepare('SELECT channel, bot_token, created_at, updated_at FROM gateway_channels WHERE gateway_id = ?')
      .all(request.gateway!.id) as { channel: string; bot_token: string; created_at: string; updated_at: string }[];
    return {
      data: rows.map((r) => ({
        channel: r.channel,
        configured: true,
        masked_token: maskToken(r.bot_token),
        updated_at: r.updated_at,
      })),
    };
  });

  // Redeploys the instance if it is up, so the token change takes effect.
  // Failures are swallowed: the token itself was saved.
  const redeployIfUp = async (orgId: string, g: GatewayRow) => {
    if (g.status !== 'running' && g.status !== 'deploying') return;
    try {
      await deployGateway(orgId, g.id);
    } catch {
      // Redeploy failed, but the channel change was saved
    }
  };

  app.put<GatewayParams & { Params: { channel: string }; Body: { bot_token: string; app_token?: string } }>(
    '/api/orgs/:orgId/gateways/:gatewayId/channels/:channel',
    own,
    async (request, reply) => {
      const { channel } = request.params;
      const { bot_token, app_token } = request.body || ({} as { bot_token?: string; app_token?: string });

      if (!bot_token || !bot_token.trim()) {
        return reply.status(400).send({ error: 'validation', message: 'bot_token is required' });
      }
      if (!CHANNELS.includes(channel)) {
        return reply.status(400).send({ error: 'validation', message: `Invalid channel: ${channel}` });
      }
      // Slack DMs require Socket Mode, which needs an app-level token (xapp-…) too.
      if (channel === 'slack' && (!app_token || !app_token.trim())) {
        return reply.status(400).send({
          error: 'validation',
          message: 'Slack requires app_token (xapp-…) for Socket Mode / DMs',
        });
      }
      const appToken = channel === 'slack' ? app_token!.trim() : null;

      getDb().prepare(
        `INSERT INTO gateway_channels (gateway_id, channel, bot_token, app_token, updated_at)
         VALUES (?, ?, ?, ?, datetime('now'))
         ON CONFLICT(gateway_id, channel) DO UPDATE SET bot_token = ?, app_token = ?, updated_at = datetime('now')`,
      ).run(request.gateway!.id, channel, bot_token.trim(), appToken, bot_token.trim(), appToken);

      await redeployIfUp(request.orgId!, request.gateway!);
      return { data: { channel, configured: true } };
    },
  );

  app.delete<GatewayParams & { Params: { channel: string } }>(
    '/api/orgs/:orgId/gateways/:gatewayId/channels/:channel',
    own,
    async (request, reply) => {
      const { channel } = request.params;
      const result = getDb()
        .prepare('DELETE FROM gateway_channels WHERE gateway_id = ? AND channel = ?')
        .run(request.gateway!.id, channel);
      if (result.changes === 0) {
        return reply.status(404).send({ error: 'not_found', message: 'Channel not configured' });
      }
      await redeployIfUp(request.orgId!, request.gateway!);
      return { data: { channel, configured: false } };
    },
  );

  app.post<GatewayParams & { Params: { channel: string }; Body: { code: string } }>(
    '/api/orgs/:orgId/gateways/:gatewayId/channels/:channel/pair',
    own,
    async (request, reply) => {
      const { channel } = request.params;
      const code = request.body?.code;
      if (!code || !code.trim()) {
        return reply.status(400).send({ error: 'validation', message: 'Pairing code is required' });
      }
      if (!CHANNELS.includes(channel)) {
        return reply.status(400).send({ error: 'validation', message: `Invalid channel: ${channel}` });
      }
      // The code ends up as an argument of a CLI run in the instance.
      if (!/^[A-Za-z0-9-]{4,32}$/.test(code.trim())) {
        return reply.status(400).send({ error: 'validation', message: 'That does not look like a pairing code' });
      }
      try {
        const output = await approvePairing(request.orgId!, request.gateway!.id, channel, code.trim());
        return { data: { channel, approved: true, output } };
      } catch (err: any) {
        return reply.status(400).send({ error: 'pairing_error', message: err.message });
      }
    },
  );

  app.get<GatewayParams & { Params: { channel: string } }>(
    '/api/orgs/:orgId/gateways/:gatewayId/channels/:channel/pair',
    own,
    async (request, reply) => {
      const { channel } = request.params;
      if (!CHANNELS.includes(channel)) {
        return reply.status(400).send({ error: 'validation', message: `Invalid channel: ${channel}` });
      }
      try {
        const output = await listPairingRequests(request.orgId!, request.gateway!.id, channel);
        return { data: { channel, output } };
      } catch (err: any) {
        return reply.status(400).send({ error: 'pairing_error', message: err.message });
      }
    },
  );

  // ── Device pairing: who may open this instance's Control UI ──

  app.get<GatewayParams>('/api/orgs/:orgId/gateways/:gatewayId/devices', own, async (request, reply) => {
    try {
      return { data: await listDeviceRequests(request.orgId!, request.gateway!.id) };
    } catch (err: any) {
      return reply.status(400).send({ error: 'device_error', message: err.message });
    }
  });

  for (const action of ['approve', 'reject'] as const) {
    app.post<GatewayParams & { Params: { requestId: string } }>(
      `/api/orgs/:orgId/gateways/:gatewayId/devices/:requestId/${action}`,
      own,
      async (request, reply) => {
        const { requestId } = request.params;
        const g = request.gateway!;
        try {
          const run = action === 'approve' ? approveDeviceRequest : rejectDeviceRequest;
          await run(request.orgId!, g.id, requestId);
        } catch (err: any) {
          return reply.status(400).send({ error: 'device_error', message: err.message });
        }
        request.log.info(
          { orgId: request.orgId, gatewayId: g.id, memberId: g.member_id, requestId, by: request.orgMember!.id },
          `device pairing ${action}d`,
        );
        return { data: { requestId, [action === 'approve' ? 'approved' : 'rejected']: true } };
      },
    );
  }

  // A browser showing a pairing code on the instance's sign-in page. Approving
  // makes it an administrator of the instance, so the approval carries the code
  // typed from that browser (never sent by the API); a rejection needs none.
  // Approving is a way into the instance, so it follows the rule for opening
  // one: an admin cannot approve a browser on an owner's instance.
  for (const action of ['approve', 'reject'] as const) {
    app.post<GatewayParams & { Params: { requestId: string }; Body: { code?: unknown } | undefined }>(
      `/api/orgs/:orgId/gateways/:gatewayId/browser-pairs/:requestId/${action}`,
      action === 'approve' ? { preHandler: requireGatewayAccess({ release: true }) } : own,
      async (request, reply) => {
        const { requestId } = request.params;
        const g = request.gateway!;
        const code = typeof request.body?.code === 'string' ? request.body.code : undefined;
        let deviceId: string | undefined;
        try {
          ({ deviceId } = await decideBrowserPair(request.orgId!, g.id, requestId, action, code));
        } catch (err: any) {
          return reply.status(400).send({ error: 'device_error', message: err.message });
        }
        request.log.info(
          { orgId: request.orgId, gatewayId: g.id, memberId: g.member_id, requestId, deviceId, by: request.orgMember!.id },
          `browser pairing ${action}d`,
        );
        return { data: { requestId, [action === 'approve' ? 'approved' : 'rejected']: true } };
      },
    );
  }

  // LLM usage (tokens, list-price cost estimate) from OpenClaw's own session
  // accounting: aggregates by model, channel and day, no content. Own instance
  // or admin+; the admin Usage page asks for each running instance in turn.
  app.get<GatewayParams & { Querystring: { days?: string; refresh?: string } }>(
    '/api/orgs/:orgId/gateways/:gatewayId/usage',
    own,
    async (request, reply) => {
      const days = Number(request.query.days ?? 30);
      if (!(USAGE_RANGES as readonly number[]).includes(days)) {
        return reply.status(400).send({ error: 'validation', message: `days must be one of ${USAGE_RANGES.join(', ')}` });
      }
      const g = request.gateway!;
      if (g.status !== 'running') {
        return reply.status(409).send({ error: 'not_running', message: 'Instance is not running' });
      }
      try {
        return { data: await getGatewayUsage(g, days, { refresh: request.query.refresh === '1' }) };
      } catch (err: any) {
        request.log.warn({ gatewayId: g.id, err: err?.message }, 'usage read failed');
        return reply.status(502).send({ error: 'usage_unavailable', message: err?.message || 'Could not read usage' });
      }
    },
  );

  // Admin → Usage reads the org's latest nightly snapshot (services/usage.ts)
  // instead of asking every instance live. POST takes a new one now, in the
  // background (a CLI run per instance and scope); the page polls GET.
  app.get(
    '/api/orgs/:orgId/usage/snapshot',
    { preHandler: requireRole('owner', 'admin') },
    async (request) => ({ data: getUsageSnapshot(request.orgId!), running: isUsageSnapshotRunning(request.orgId!) }),
  );

  app.post(
    '/api/orgs/:orgId/usage/snapshot',
    { preHandler: requireRole('owner', 'admin') },
    async (request, reply) => {
      const orgId = request.orgId!;
      if (!isUsageSnapshotRunning(orgId)) {
        request.log.info({ orgId, by: request.orgMember!.id }, 'usage snapshot requested');
        takeUsageSnapshot(orgId).catch((err) => request.log.warn({ orgId, err: err?.message }, 'usage snapshot failed'));
      }
      return reply.status(202).send({ running: true });
    },
  );

  // Google sign-in for gog. Anyone who may see the instance sees which accounts
  // are connected; only its own member can connect or disconnect one, because
  // whatever Google account is signed in to the browser is the one that gets
  // linked.
  app.get(
    '/api/orgs/:orgId/gateways/:gatewayId/google',
    { preHandler: requireGatewayAccess() },
    async (request, reply) => {
      try {
        return { data: await getGoogleAccounts(request.orgId!, request.gateway!.id) };
      } catch (err: any) {
        return sendGatewayError(reply, err);
      }
    },
  );

  app.post<{ Body: { email?: string } }>(
    '/api/orgs/:orgId/gateways/:gatewayId/google/start',
    { preHandler: requireGatewayAccess({ ownOnly: true }) },
    async (request, reply) => {
      try {
        return { data: await startGoogleSignIn(request.orgId!, request.gateway!.id, String(request.body?.email ?? '')) };
      } catch (err: any) {
        return sendGatewayError(reply, err);
      }
    },
  );

  app.post<{ Body: { email?: string; url?: string } }>(
    '/api/orgs/:orgId/gateways/:gatewayId/google/finish',
    { preHandler: requireGatewayAccess({ ownOnly: true }) },
    async (request, reply) => {
      try {
        const { email, url } = request.body ?? {};
        return { data: await finishGoogleSignIn(request.orgId!, request.gateway!.id, String(email ?? ''), String(url ?? '')) };
      } catch (err: any) {
        return sendGatewayError(reply, err);
      }
    },
  );

  app.delete<{ Params: { email: string } }>(
    '/api/orgs/:orgId/gateways/:gatewayId/google/accounts/:email',
    { preHandler: requireGatewayAccess({ ownOnly: true }) },
    async (request, reply) => {
      try {
        return { data: await removeGoogleAccount(request.orgId!, request.gateway!.id, request.params.email) };
      } catch (err: any) {
        return sendGatewayError(reply, err);
      }
    },
  );
}
