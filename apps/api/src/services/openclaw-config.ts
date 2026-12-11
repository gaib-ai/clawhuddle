import { PROVIDERS, providerForModel } from '@clawhuddle/shared';

// Channel plugins enabled on every gateway — exactly the channels this platform
// can hand a token to (see validChannels in routes/org/member-channels.ts).
//
// Everything else is deliberately left out. An enabled plugin is not free: only
// telegram and imessage ship inside OpenClaw, so the rest are downloaded from npm
// into the gateway's state on its first boot, and since 2026.7.1 that download is
// load-bearing — a configured plugin that fails to install stops startup
// migrations and the gateway refuses to come up at all (2026.6.11 only warned).
// Enabling a channel we cannot configure buys nothing and puts another package
// between a new gateway and starting.
//
// whatsapp is doubly excluded: it is the only channel sourced from ClawHub
// (`clawhub:@openclaw/whatsapp`) rather than npm, so it also drags a second
// registry into the boot path.
//
// Once installed, plugins are cached in the mounted state — later boots need no
// network at all. Adding to this list re-opens that window on every gateway.
//
// Since 2026.8.x a non-bundled plugin also needs capability consent before it
// may be enabled, and the gateway's own startup auto-install cannot grant it —
// it stops with 'Plugin "discord" requires capability consent' and refuses to
// report ready. docker/gateway/entrypoint.sh therefore pre-installs every
// enabled-but-missing plugin with `openclaw plugins install --accept-capabilities`
// before starting the gateway; anything added here is covered by that step.
const CHANNEL_PLUGINS = [
  'telegram',
  'discord',
  'slack',
];

// Plugins force-disabled on every gateway. Configs from older platform versions
// enabled every channel plugin, and the merge preserves user entries — so a
// harmful entry has to be actively overwritten, not just left out of the list.
//
// msteams: its bundled "feedback learnings" state migration is broken against
// core 2026.8.x (openclaw/openclaw#124535, fixed on main only) — it throws
// SessionStoreAgentIdRequiredError during startup migrations and the gateway
// then refuses to report ready, even when Teams was never configured. Remove
// once a release ships the fix (verify: gateway starts with msteams enabled).
const FORCE_DISABLED_PLUGINS = [
  'msteams',
  // imessage: macOS-only channel the platform cannot configure. Since 2026.8.x
  // the gateway auto-installs it when enabled and then hard-blocks startup on a
  // capability-consent prompt ("requires capability consent") no one can answer
  // in a headless container. Legacy configs enabled it.
  'imessage',
];

export interface SlackStreaming {
  mode: 'off' | 'partial' | 'block' | 'progress';
  progress?: {
    toolProgress?: boolean;
    commandText?: 'status' | 'raw';
    /** false = Block Kit session card instead of Slack's native task card. */
    nativeTaskCards?: boolean;
    style?: 'card' | 'compact';
  };
}

/**
 * Live progress for Slack replies. Platform default: mergeOpenClawConfig
 * writes it onto a member's existing Slack block on every redeploy while the
 * block still holds a value the platform wrote (see SLACK_STREAMING_HISTORY),
 * so a change here reaches every gateway. A value the member chose themselves
 * is kept (2026-11-04: a member wanted the quieter Block Kit card, because the
 * native card stays behind as "Completed" on turns the agent ends silently).
 *
 * `progress` (OpenClaw's default since 2026.8.1) streams one task card per
 * turn; `toolProgress: true` adds a row per tool call, and `commandText:
 * 'raw'` puts the actual shell command on the row instead of a bare `exec`
 * label (members asked to see what the agent is really running; 2026-10-22).
 * The generator used to force `off`, which hid 3–7 minute agentic turns
 * behind total silence.
 */
const SLACK_STREAMING: SlackStreaming = {
  mode: 'progress',
  progress: { toolProgress: true, commandText: 'raw' },
};

/**
 * Every `streaming` value the platform has written, current one included. An
 * existing block holding one of these (or none) is ours to update. The older
 * `{ mode: 'off' }` is left out on purpose: every Slack instance was moved off
 * it by 2026-10-23, so an `off` found now is the member's own choice.
 */
const SLACK_STREAMING_HISTORY: unknown[] = [
  { mode: 'progress', progress: { toolProgress: true, commandText: 'status' } },
  SLACK_STREAMING,
];

export type SlackReplyToMode = 'off' | 'first' | 'all';

/**
 * Where Slack replies go, per chat type. A platform default like `streaming`:
 * updated while absent or still the platform's value, kept once the member
 * changes it.
 *
 * Slack only draws its native agent status bar (the "Working…" card with one
 * row per tool call) inside a thread. With the default `off`, a DM or channel
 * turn gets OpenClaw's fallback instead: the tool rows arrive as a separate
 * message before the answer, which members read as the agent "shooting out
 * messages". `all` threads every reply under the triggering message, so the
 * status card renders in DMs, private groups and channels alike.
 */
const SLACK_REPLY_TO_MODE: Record<'direct' | 'group' | 'channel', SlackReplyToMode> = {
  direct: 'all',
  group: 'all',
  channel: 'all',
};

/**
 * Platform defaults for the turn pipeline, the DM session model and the secret
 * store. Tried on the tools gateway first (2026-10-23 to 2026-11-02), default
 * since 2026-11-02. mergeOpenClawConfig overlays each one key by key, so what
 * else a member keeps in the same block (`messages.groupChat.mentionPatterns`,
 * `secrets.egressProxy.allowedHosts`) stays theirs.
 */
const MESSAGES_DEFAULTS: NonNullable<OpenClawConfig['messages']> = {
  // Slack has no inbound quiet window of its own (Telegram: 300 ms), so every
  // short message started a turn and the next ones were steered into it.
  // Collect a burst for 3 s and answer it as one turn.
  inbound: { byChannel: { slack: 3000 } },
  queue: { mode: 'collect', debounceMsByChannel: { slack: 3000 } },
};
/** Each Slack peer gets its own DM session instead of one shared main session. */
const SESSION_DEFAULTS: NonNullable<OpenClawConfig['session']> = { dmScope: 'per-channel-peer' };
/**
 * Secret-store entries reach Gateway-hosted exec as sentinels; the egress proxy
 * swaps in the real value only on hosts bound with
 * `openclaw secrets store set NAME --allow-host <host>`. Without `allowedHosts`
 * HTTPS itself is unrestricted. Plain http:// to a non-loopback host is refused.
 */
const SECRETS_DEFAULTS: NonNullable<OpenClawConfig['secrets']> = { egressProxy: { enabled: true } };

/**
 * Platform instructions (Notion, Google, ...) live in a file of ours inside
 * the workspace, written by gateway.ts on every deploy and secret sync. The
 * bundled `bootstrap-extra-files` hook adds it to each new session's Project
 * Context next to the member's own AGENTS.md, which stays theirs. Path is
 * relative to the workspace; the hook only loads these basenames
 * (AGENTS.md, SOUL.md, ...), hence the name.
 */
export const PLATFORM_INSTRUCTIONS_PATH = '.clawhuddle/AGENTS.md';
const BOOTSTRAP_HOOK = 'bootstrap-extra-files';

/**
 * Who may reach a member's agent over Slack. The agent has a shell and the
 * member's credentials, so it must not take turns from anyone in the workspace
 * (Slack Connect guests included) or from other bots. These are OpenClaw's own
 * defaults: unknown DM senders get a pairing code the member approves
 * (`openclaw pairing approve slack <code>`, or POST /me/channels/slack/pair),
 * and channels are ignored until the member allowlists them by channel ID.
 */
const SLACK_ACCESS = {
  dmPolicy: 'pairing',
  groupPolicy: 'allowlist',
  allowBots: false,
} as const;

/**
 * Writes the platform's Slack presentation (progress card with tool rows,
 * every reply in a thread) onto a Slack block, key by key, while the key is
 * absent or still holds a value the platform wrote; one the member set is
 * theirs. Tokens, allowlists and accounts are never touched.
 *
 * Since 2026-11-28 this covers every Slack block, also one the member created
 * inside OpenClaw with their own tokens (before, only blocks whose token was
 * added in ClawHuddle, so those members got bare replies with the tool rows
 * as a separate message). A member who set the plain `replyToMode` has chosen
 * where replies go, so the per-chat-type default is not laid over it.
 */
function applySlackPresentationDefaults(slack: Record<string, unknown>): void {
  if (isPlatformValue(slack.streaming, SLACK_STREAMING_HISTORY)) {
    slack.streaming = structuredClone(SLACK_STREAMING);
  }
  const replyChosen = slack.replyToModeByChatType === undefined && slack.replyToMode !== undefined;
  if (!replyChosen && isPlatformValue(slack.replyToModeByChatType, [SLACK_REPLY_TO_MODE])) {
    slack.replyToModeByChatType = { ...SLACK_REPLY_TO_MODE };
  }
}

/**
 * Generators before 2026-10-21 wrote Slack wide open: any DM sender
 * (dmPolicy/dm.policy "open", allowFrom ["*"]), any channel, and other bots.
 * mergeOpenClawConfig leaves an existing channel block to the member, so those
 * gateways would stay open forever. A block that still carries exactly that
 * platform default is moved to SLACK_ACCESS; one the member changed is theirs.
 *
 * This is a one-time migration: gateway.ts asks for it only on a gateway's
 * first merge (org_members.slack_access_migrated_at), so a member who later
 * opens Slack on purpose — even to exactly the old default — keeps it.
 */
function lockDownLegacyOpenSlack(slack: Record<string, unknown>): void {
  const allowFrom = slack.allowFrom;
  const isLegacyDefault =
    slack.dmPolicy === 'open' &&
    Array.isArray(allowFrom) && allowFrom.length === 1 && allowFrom[0] === '*' &&
    slack.groupPolicy === 'open' &&
    slack.allowBots === true;
  if (!isLegacyDefault) return;

  Object.assign(slack, SLACK_ACCESS);
  delete slack.allowFrom;
  const dm = slack.dm;
  if (dm && typeof dm === 'object' && !Array.isArray(dm)) {
    delete (dm as Record<string, unknown>).policy;
    delete (dm as Record<string, unknown>).allowFrom;
  }
}

/**
 * An entry in agents.defaults.models. `agentRuntime` binds the model to an
 * OpenClaw agent runtime, which then serves it from its linked account instead
 * of from models.providers[...].models[].
 */
export interface ModelEntry {
  agentRuntime?: { id: string };
}

export interface ChannelTokens {
  telegram?: string;
  discord?: string;
  /** Slack needs two tokens: botToken (xoxb-…) and appToken (xapp-…) for Socket Mode / DMs. */
  slack?: { botToken: string; appToken?: string };
}

export interface OpenClawConfig {
  /**
   * Owned by OpenClaw's Doctor after first boot: it bumps lastTouchedVersion and
   * records which config migrations already ran. Since 2026.10.x the schema is
   * strict — a key it does not know (the old `lastTouchedAt`) makes the whole
   * file invalid, and a running gateway then refuses every config reload.
   */
  meta: {
    lastTouchedVersion: string;
    migrations?: Record<string, boolean>;
  };
  commands: {
    native: string;
    nativeSkills: string;
    config: boolean;
  };
  env?: Record<string, string>;
  models?: {
    providers: Record<string, {
      /** baseUrl/apiKey/api are required for custom (OpenAI-compatible) providers and
       *  omitted when only extending a built-in provider's model list (e.g. google). */
      baseUrl?: string;
      apiKey?: string;
      api?: string;
      models: {
        id: string;
        name: string;
        reasoning?: boolean;
        input?: string[];
        cost?: { input: number; output: number; cacheRead: number; cacheWrite: number };
        contextWindow: number;
        /** Effective context budget (≤ contextWindow). Drives OpenClaw's auto-compaction threshold (85%). */
        contextTokens?: number;
        maxTokens: number;
        compat?: { maxTokensField?: 'max_tokens' | 'max_completion_tokens' };
      }[];
    }>;
  };
  gateway: {
    mode: string;
    port: number;
    bind: string;
    controlUi: {
      enabled: boolean;
      allowedOrigins?: string[];
      dangerouslyAllowHostHeaderOriginFallback?: boolean;
    };
    auth: {
      mode: string;
      token: string;

    };
    trustedProxies?: string[];
  };
  agents?: {
    defaults: {
      model: { primary: string; fallbacks?: string[] };
      models: Record<string, ModelEntry>;
      /** 2026.10.x allowlist for `--model` overrides; Doctor derives it from `models` when missing. */
      modelPolicy?: { allow: string[] };
      thinkingDefault?: 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'adaptive';
      /** What progress rows say about a tool call: a human title only, or the title plus the raw call (paths, URLs, commands). */
      toolProgressDetail?: 'explain' | 'raw';
      /**
       * Only on a config OpenClaw 2026.11.5+ has not taken over yet (see
       * heartbeatConfigRetired); never in a fresh one. `agents.entries.<id>.heartbeat`
       * (member-owned) overrides per key.
       */
      heartbeat?: { isolatedSession?: boolean };
    };
    /** Keyed by agent id. A sole agent carries no `default` marker: the schema refuses one without surface owners. */
    entries?: Record<string, { reasoningDefault?: 'on' | 'off' | 'stream' }>;
  };
  channels?: Record<string, {
    enabled: boolean;
    botToken: string;
    mode?: string;
    appToken?: string;
    dmPolicy?: string;
    allowFrom?: string[];
    groupPolicy?: string;
    allowBots?: boolean;
    streaming?: SlackStreaming;
    replyToModeByChatType?: Partial<Record<'direct' | 'group' | 'channel', SlackReplyToMode>>;
    dm?: { enabled: boolean; policy?: string };
  }>;
  /** Turn pipeline: inbound quiet windows and the queue mode (docs/concepts/messages.md, queue.md). */
  messages?: {
    inbound?: { byChannel?: Record<string, number> };
    queue?: { mode?: 'steer' | 'followup' | 'collect' | 'steer-backlog' | 'interrupt' | 'queue'; debounceMsByChannel?: Record<string, number> };
  };
  session?: { dmScope?: 'main' | 'per-peer' | 'per-channel-peer' | 'per-account-channel-peer' };
  /** Bundled-skill settings; the platform only writes `apiKey` store refs, members own the rest. */
  skills?: {
    entries?: Record<string, { enabled?: boolean; apiKey?: { source: 'store'; provider: string; id: string } }>;
  };
  secrets?: { egressProxy?: { enabled: boolean; allowedHosts?: string[]; bypassHosts?: string[] } };
  /** Internal (directory-loaded) hooks. The platform only writes its `bootstrap-extra-files` path. */
  hooks?: {
    internal?: {
      enabled?: boolean;
      entries?: Record<string, { enabled?: boolean; paths?: string[]; patterns?: string[]; files?: string[] }>;
    };
  };
  plugins: {
    entries: Record<string, { enabled: boolean }>;
  };
}

/** What the platform writes into `agents.defaults.heartbeat` (OpenClaw before 2026.11.5 only). */
const PLATFORM_HEARTBEAT = { isolatedSession: true } as const;

/**
 * The OpenClaw version whose config format generateOpenClawConfig writes, and
 * the stamp a fresh config carries until Doctor takes `meta` over.
 *
 * A fresh config must already be valid for the image a new instance boots on.
 * Doctor cannot convert an older format there: on an instance with no plugins
 * installed yet it installs Slack and Discord first, then fails ("Plugin discord
 * Doctor source must be prepared before loading") and rolls its config fixes
 * back, so the gateway refuses the file on every boot (2026-12-01, the first
 * instance created on the 2026.11.10 image: `agents.list` and
 * `agents.defaults.heartbeat` left it in a restart loop). When the image moves
 * to a version with a new config format, change the generator and this stamp
 * together and boot a fresh instance before rolling out.
 */
export const FRESH_CONFIG_VERSION = '2026.11.10';

/**
 * OpenClaw 2026.11.5 moved the heartbeat to Automations: Doctor converts
 * `agents.defaults.heartbeat` into a job at the first boot on that version and
 * removes the key, and from then on the config schema refuses it. Doctor stamps
 * `meta.lastTouchedVersion` in the same run, so that is how we tell an instance
 * that has made the move from one that still needs the key.
 */
export function heartbeatConfigRetired(config: Record<string, unknown>): boolean {
  const version = (config.meta as { lastTouchedVersion?: unknown } | undefined)?.lastTouchedVersion;
  const m = typeof version === 'string' ? /^(\d+)\.(\d+)\.(\d+)/.exec(version) : null;
  if (!m) return false;
  const [year, minor, patch] = [Number(m[1]), Number(m[2]), Number(m[3])];
  if (year !== 2026) return year > 2026;
  return minor > 11 || (minor === 11 && patch >= 5);
}

/**
 * The model an instance starts on when nothing is pinned: google/gemini-3.8-flash
 * (Gemini 4 Argon until 2026-10-28; Gemini 4 Hydrogen for a few hours on
 * 2026-11-27) — NOT the first active provider — so instances behave
 * consistently no matter which keys happen to exist.
 */
export const DEFAULT_PRIMARY = 'google/gemini-3.8-flash';

/**
 * Target token count where auto-compaction fires on 1M-window models.
 * OpenClaw triggers compaction at min(contextTokens - reserveTokensFloor,
 * floor(contextTokens * 0.85)) with a 20k default reserve floor, so setting
 * contextTokens = ceil(400_000 / 0.85) = 470_589 fires auto-compaction right
 * at 400k tokens instead of ~891k (85% of 1M). Smaller-window models keep
 * their natural contextWindow. Hermes uses AUTO_COMPACT_TOKENS directly via
 * compression.threshold_tokens.
 */
export const AUTO_COMPACT_TOKENS = 400_000;
export const DEFAULT_CONTEXT_TOKENS = Math.ceil(AUTO_COMPACT_TOKENS / 0.85);

type Provider = (typeof PROVIDERS)[number];

/**
 * Default model selection, shared by both runtimes' config generators:
 *  - A pinned model names its provider through the catalog; it only counts
 *    when that provider is active for this member.
 *  - Else a pinned provider (Admin → API Keys, My API Keys, or an older
 *    instance pin) the member has a key for: that provider's model, honoring
 *    the per-key model override.
 *  - Else DEFAULT_PRIMARY.
 * The other active providers' models are the fallbacks.
 */
export function resolvePrimaryModel(options: {
  activeProviderIds?: string[];
  modelOverrides?: Record<string, string>;
  primaryProviderId?: string;
  primaryModel?: string;
}): {
  primary: string;
  /** The provider the pin resolved to; undefined when the primary is DEFAULT_PRIMARY by default. */
  pinned: Provider | undefined;
  fallbacks: string[];
  activeProviders: Provider[];
  resolveModel: (p: Provider) => string;
} {
  const overrides = options.modelOverrides ?? {};
  const resolveModel = (p: Provider) => overrides[p.id] || p.defaultModel;

  const activeProviders = (options.activeProviderIds ?? [])
    .map((id) => PROVIDERS.find((p) => p.id === id))
    .filter((p) => p && (p.kind ?? 'model') === 'model') as Provider[];

  const modelProvider = options.primaryModel ? providerForModel(options.primaryModel) : undefined;
  const pinnedByModel = modelProvider && activeProviders.includes(modelProvider) ? modelProvider : undefined;
  const pinned = pinnedByModel
    ?? (options.primaryProviderId ? activeProviders.find((p) => p.id === options.primaryProviderId) : undefined);

  const primary = pinnedByModel ? options.primaryModel! : pinned ? resolveModel(pinned) : DEFAULT_PRIMARY;
  const fallbacks = activeProviders
    .filter((p) => p !== pinned)
    .map(resolveModel)
    .filter((m) => m !== primary);

  return { primary, pinned, fallbacks, activeProviders, resolveModel };
}

export function generateOpenClawConfig(options: {
  port: number;
  token: string;
  enabledChannels?: string[];
  activeProviderIds?: string[];
  /** Per-provider model overrides from DB (provider id -> model id) */
  modelOverrides?: Record<string, string>;
  channelTokens?: ChannelTokens;
  /** Explicit allowed origins for Control UI (e.g. ["https://claw-xx.example.com"]) */
  allowedOrigins?: string[];
  /** Use Host-header fallback for origin check (local dev only) */
  useHostHeaderFallback?: boolean;
  /** Claw-proxy configuration (custom provider for Claude Max subscriptions) */
  clawProxy?: { baseUrl: string; apiKey: string };
  /** Token Kiosk configuration (custom provider; OpenAI-compatible gateway) */
  tokenKiosk?: { baseUrl: string; apiKey: string };
  /**
   * Provider id pinned by the org as the primary model. If set AND the user has a key
   * for it, that provider becomes agents.defaults.model.primary; otherwise falls back
   * to the natural (alphabetical) order of activeProviderIds.
   */
  primaryProviderId?: string;
  /**
   * Full model ref (from the shared catalog) pinned as the primary. Wins over
   * primaryProviderId when the member has a key for the model's provider;
   * otherwise ignored, so an instance never ends up on a model it cannot reach.
   */
  primaryModel?: string;
  /**
   * Secret-store entries that are PRESENT in this instance's store, with the
   * bundled skill to point at each. Only present ones: OpenClaw refuses to
   * start or reload on a store ref it cannot resolve, so the ref is written
   * once the entry is in (see ensureGatewaySecrets in gateway.ts).
   */
  secretRefs?: { skill: string; name: string }[];
}): OpenClawConfig {
  const { port, token } = options;
  const channels = options.enabledChannels ?? CHANNEL_PLUGINS;

  const pluginEntries: Record<string, { enabled: boolean }> = {};
  for (const ch of channels) {
    pluginEntries[ch] = { enabled: true };
  }
  // Generated entries win in mergeOpenClawConfig, so this overwrites a legacy
  // enabled:true from configs written by older platform versions.
  for (const pluginId of FORCE_DISABLED_PLUGINS) {
    pluginEntries[pluginId] = { enabled: false };
  }

  const config: OpenClawConfig = {
    // Fresh config only; mergeOpenClawConfig keeps whatever Doctor has recorded.
    meta: {
      lastTouchedVersion: FRESH_CONFIG_VERSION,
    },
    commands: {
      native: 'auto',
      nativeSkills: 'auto',
      config: true,
    },
    gateway: {
      mode: 'local',
      port,
      bind: 'loopback',
      // allowInsecureAuth was dropped from the schema in 2026.10.x (Doctor
      // deleted it on every gateway); the Control UI is served over TLS anyway.
      controlUi: {
        enabled: true,
        ...(options.allowedOrigins?.length ? { allowedOrigins: options.allowedOrigins } : {}),
        ...(options.useHostHeaderFallback ? { dangerouslyAllowHostHeaderOriginFallback: true } : {}),
      },
      auth: {
        mode: 'token',
        token,

      },
      trustedProxies: [
          // Local / private ranges
          '127.0.0.0/8',
          '10.0.0.0/8',
          '172.16.0.0/12',
          '192.168.0.0/16',
          // Cloudflare IPv4 — https://www.cloudflare.com/ips-v4/
          '173.245.48.0/20',
          '103.21.244.0/22',
          '103.22.200.0/22',
          '103.31.4.0/22',
          '141.101.64.0/18',
          '108.162.192.0/18',
          '190.93.240.0/20',
          '188.114.96.0/20',
          '197.234.240.0/22',
          '198.41.128.0/17',
          '162.158.0.0/15',
          '172.64.0.0/13',
          '131.0.72.0/22',
          '104.16.0.0/13',
          '104.24.0.0/14',
        ],
    },
    plugins: {
      entries: pluginEntries,
    },
  };

  // Register custom OpenClaw providers (claw-proxy, Token Kiosk)
  const customProviders: NonNullable<OpenClawConfig['models']>['providers'] = {};
  if (options.clawProxy) {
    customProviders.claw = {
      baseUrl: options.clawProxy.baseUrl,
      apiKey: options.clawProxy.apiKey,
      api: 'openai-completions',
      models: [
        { id: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6', reasoning: true, input: ['text', 'image'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 1000000, maxTokens: 32000 },
        { id: 'claude-opus-4-6', name: 'Claude Opus 4.6', reasoning: true, input: ['text', 'image'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 1000000, maxTokens: 32000 },
        { id: 'claude-sonnet-4', name: 'Claude Sonnet 4', reasoning: true, input: ['text', 'image'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 200000, maxTokens: 16000 },
        { id: 'claude-opus-4', name: 'Claude Opus 4', reasoning: true, input: ['text', 'image'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 200000, maxTokens: 32000 },
        { id: 'claude-haiku-4', name: 'Claude Haiku 4', input: ['text', 'image'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 200000, maxTokens: 16000 },
      ],
    };
  }
  if (options.tokenKiosk) {
    // Model ids keep the kiosk's own <provider>/<model> prefix — the gateway
    // routes on it, so OpenClaw refs look like tokenkiosk/azure/gpt-5.5.
    // compat.maxTokensField: the kiosk ignores the value of the modern
    // `max_completion_tokens` field and clamps completions to 1024 tokens,
    // which truncates any long reply (finish_reason=length → OpenClaw drops
    // the turn as non_deliverable_terminal_turn). Legacy `max_tokens` is
    // honored correctly, so force it until the kiosk is fixed.
    const kioskCompat = { maxTokensField: 'max_tokens' as const };
    customProviders.tokenkiosk = {
      baseUrl: options.tokenKiosk.baseUrl,
      apiKey: options.tokenKiosk.apiKey,
      api: 'openai-completions',
      models: [
        { id: 'azure/gpt-5.5', name: 'Azure GPT-5.5', reasoning: true, input: ['text', 'image'], cost: { input: 5, output: 30, cacheRead: 0, cacheWrite: 0 }, contextWindow: 1050000, maxTokens: 32000, compat: kioskCompat },
        { id: 'azure/gpt-5.6-sol', name: 'Azure GPT-5.6 Sol', reasoning: true, input: ['text', 'image'], cost: { input: 5, output: 30, cacheRead: 0, cacheWrite: 0 }, contextWindow: 1050000, maxTokens: 32000, compat: kioskCompat },
        { id: 'bedrock/kimi-k2.5', name: 'AWS Bedrock Kimi K2.5', input: ['text'], cost: { input: 0.72, output: 3.6, cacheRead: 0, cacheWrite: 0 }, contextWindow: 256000, maxTokens: 16000, compat: kioskCompat },
        { id: 'bedrock/kimi-k2-thinking', name: 'AWS Bedrock Kimi K2 Thinking', reasoning: true, input: ['text'], cost: { input: 0.73, output: 3.03, cacheRead: 0, cacheWrite: 0 }, contextWindow: 256000, maxTokens: 16000, compat: kioskCompat },
        // The kiosk's rolling alias (unprefixed; the kiosk's catalog no longer
        // lists <provider>/<model> ids, though the prefixed forms still route).
        // Tracks the newest Opus — 5.5 as of 2026-10-14; 1M context, $4/$20 per 1M.
        { id: 'claude-opus-latest', name: 'Claude Opus (latest)', reasoning: true, input: ['text', 'image'], cost: { input: 4, output: 20, cacheRead: 0, cacheWrite: 0 }, contextWindow: 1000000, maxTokens: 32000, compat: kioskCompat },
        // Rolling alias for the newest Sonnet (5.5 as of 2026-10-30; the kiosk
        // catalog lists 1M context, 8192 max completion, $2/$10 per 1M).
        { id: 'claude-sonnet-latest', name: 'Claude Sonnet (latest)', reasoning: true, input: ['text', 'image'], cost: { input: 2, output: 10, cacheRead: 0, cacheWrite: 0 }, contextWindow: 1000000, maxTokens: 8192, compat: kioskCompat },
        // Pinned Sonnet 5 (offered in the pick-list instead of the rolling alias
        // since 2026-11-04): 1M context, 8192 max completion, $3/$15 per 1M per
        // the kiosk catalog.
        { id: 'claude-sonnet-5', name: 'Claude Sonnet 5', reasoning: true, input: ['text', 'image'], cost: { input: 3, output: 15, cacheRead: 0, cacheWrite: 0 }, contextWindow: 1000000, maxTokens: 8192, compat: kioskCompat },
        // MiniMax M3.1 Flash: text only, 1M context, 8192 max completion,
        // $0.15/$0.60 per 1M per the kiosk catalog (2026-10-30). The free
        // promotion id `minimax-m3.1-flash:free` (2026-10-21) was retired by the
        // kiosk on 2026-10-30 and now answers 400 UNKNOWN_MODEL.
        { id: 'minimax-m3.1-flash', name: 'MiniMax M3.1 Flash', input: ['text'], cost: { input: 0.15, output: 0.6, cacheRead: 0, cacheWrite: 0 }, contextWindow: 1000000, maxTokens: 8192, compat: kioskCompat },
        // DeepSeek V4 Flash (the kiosk default since 2026-12-07), by its pinned
        // OpenRouter id. Catalog: 1M context, 8192 max completion, $0.09/$0.18
        // per 1M. Checked that day: tool calls and `reasoning_effort` work,
        // image input is refused ("No endpoints found that support image input").
        { id: 'openrouter/deepseek/deepseek-v4-flash', name: 'DeepSeek V4 Flash', reasoning: true, input: ['text'], cost: { input: 0.09, output: 0.18, cacheRead: 0, cacheWrite: 0 }, contextWindow: 1048576, maxTokens: 8192, compat: kioskCompat },
        // The kiosk's "Auto Mode (balanced)": each request is graded by
        // difficulty and routed to a model of that tier; the response's `model`
        // stays `auto`. Catalog (2026-12-07): 1M context, 8192 max completion,
        // $1.50/$6 per 1M (a flat list price, so OpenClaw's cost is an estimate).
        // Checked the same day: it spends reasoning tokens, takes
        // `reasoning_effort` and answers about an image.
        { id: 'auto', name: 'Auto (Token Kiosk)', reasoning: true, input: ['text', 'image'], cost: { input: 1.5, output: 6, cacheRead: 0, cacheWrite: 0 }, contextWindow: 1000000, maxTokens: 8192, compat: kioskCompat },
      ],
    };
  }
  // Google: the models we offer are declared under the built-in provider. OpenClaw's catalog did not know gemini-4-argon or
  // gemini-3.8-flash on 2026.10.x (referencing them failed with "Unknown
  // model"); 2026.11.2 lists all of these, but an instance's catalog can be
  // older than the Gemini API, so the declaration stays. Declaring only
  // `models` extends the catalog; auth still comes from the google auth
  // profile. Emitted unconditionally because DEFAULT_PRIMARY below is a google
  // model even for members without a google key — a missing declaration would
  // turn "no credentials" into the misleading "Unknown model".
  // Limits from the Gemini API ListModels response (2026-11-27): 1M in for
  // all; 64k out for Hydrogen, Neon and 3.8 Flash, 32k out for Argon.
  customProviders.google = {
    models: [
      { id: 'gemini-3.8-flash', name: 'Gemini 3.8 Flash', reasoning: true, input: ['text', 'image'], contextWindow: 1048576, maxTokens: 65536 },
      { id: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen', reasoning: true, input: ['text', 'image'], contextWindow: 1048576, maxTokens: 65536 },
      { id: 'gemini-4-neon', name: 'Gemini 4 Neon', reasoning: true, input: ['text', 'image'], contextWindow: 1048576, maxTokens: 65536 },
      { id: 'gemini-4-argon', name: 'Gemini 4 Argon', reasoning: true, input: ['text', 'image'], contextWindow: 1048576, maxTokens: 32768 },
    ],
  };
  for (const provider of Object.values(customProviders)) {
    for (const model of provider.models) {
      if (model.contextWindow > DEFAULT_CONTEXT_TOKENS && model.contextTokens === undefined) {
        model.contextTokens = DEFAULT_CONTEXT_TOKENS;
      }
    }
  }
  if (Object.keys(customProviders).length > 0) {
    config.models = { providers: customProviders };
  }

  const { primary, pinned, fallbacks, activeProviders, resolveModel } = resolvePrimaryModel(options);

  // A provider whose models come from an agent runtime must say so here.
  // Enabling its plugin takes those models out of the built-in catalog, and
  // an entry left empty sends OpenClaw looking in models.providers[...],
  // where it finds nothing and fails every turn with "Unknown model".
  const entryFor = (p: (typeof PROVIDERS)[number]): ModelEntry =>
    p.agentRuntime ? { agentRuntime: { id: p.agentRuntime } } : {};

  // Load every catalog model of each provider the member has a key for, not
  // just the primary and fallbacks: Doctor derives modelPolicy.allow from this
  // map, so this is what members can switch between inside OpenClaw (/model,
  // Control UI). The key's override is included too in case it is off-catalog.
  // So is a retired model that used to be a provider's default
  // (`formerDefaults`; none today): automations and sessions created under it
  // carry their own copy of the ref, and a ref missing from the allowlist
  // fails every run ("automation model override … rejected by
  // agents.defaults.modelPolicy.allow"; 2026-11-27, when Gemini 3.8 Flash was
  // taken off the list for a few hours). Other retired models stay declared
  // but off the list.
  const models: Record<string, ModelEntry> = { [primary]: pinned ? entryFor(pinned) : {} };
  for (const p of activeProviders) {
    for (const m of [...(p.models ?? []).map((m) => m.id), resolveModel(p), ...(p.formerDefaults ?? [])]) {
      if (!(m in models)) models[m] = entryFor(p);
    }
  }

  config.agents = {
    defaults: {
      model: { primary, ...(fallbacks.length > 0 ? { fallbacks } : {}) },
      models,
      // Same list Doctor would derive from `models`; emitting it ourselves keeps
      // a hot-reloaded config identical to a freshly migrated one.
      modelPolicy: { allow: Object.keys(models) },
      // Chat turns are agentic loops of 20–40 model calls; at `medium` each
      // call cost ~9 s on gemini-4-argon (2026-10-16 profiling of a member's
      // Slack replies). `low` keeps tool use intact and trims every step.
      // Automations that need deeper reasoning set their own level
      // (`openclaw automations edit <id> --thinking medium`), which lives in
      // the automation store and wins over this default.
      thinkingDefault: 'low',
      // Progress rows name the actual call (file path, URL, shell command)
      // next to the human title, instead of a bare "exec". Members asked for
      // it in Slack (2026-10-22); the Control UI shows the same rows.
      toolProgressDetail: 'raw',
      // No heartbeat key: since OpenClaw 2026.11.5 the heartbeat is an
      // automation and the schema refuses the key. A new instance therefore
      // starts without a scheduled check-in (OpenClaw only provisions its
      // "Proactive check" in its own interactive setup); the member adds one
      // under Automations. mergeOpenClawConfig still writes the key for a
      // config an older OpenClaw last touched.
    },
    entries: { main: { reasoningDefault: 'off' } },
  };

  if (options.secretRefs?.length) {
    const entries: NonNullable<NonNullable<OpenClawConfig['skills']>['entries']> = {};
    for (const { skill, name } of options.secretRefs) {
      entries[skill] = { apiKey: { source: 'store', provider: 'default', id: name } };
    }
    config.skills = { entries };
  }

  config.messages = JSON.parse(JSON.stringify(MESSAGES_DEFAULTS));
  config.session = JSON.parse(JSON.stringify(SESSION_DEFAULTS));
  config.secrets = JSON.parse(JSON.stringify(SECRETS_DEFAULTS));
  // A named entry with no master flag is an allowlist of one: no other bundled
  // hook (boot-md, session-memory, ...) is switched on by this.
  config.hooks = { internal: { entries: { [BOOTSTRAP_HOOK]: { enabled: true, paths: [PLATFORM_INSTRUCTIONS_PATH] } } } };

  // Configure channel tokens (e.g. Telegram bot token)
  const ct = options.channelTokens;
  if (ct) {
    const channelsCfg: NonNullable<OpenClawConfig['channels']> = {};
    if (ct.telegram) {
      channelsCfg.telegram = { enabled: true, botToken: ct.telegram, dmPolicy: 'pairing' };
    }
    if (ct.discord) {
      channelsCfg.discord = { enabled: true, botToken: ct.discord };
    }
    if (ct.slack?.botToken) {
      // Slack DMs require Socket Mode (botToken + appToken).
      channelsCfg.slack = {
        enabled: true,
        mode: 'socket',
        botToken: ct.slack.botToken,
        ...(ct.slack.appToken ? { appToken: ct.slack.appToken } : {}),
        ...SLACK_ACCESS,
        streaming: SLACK_STREAMING,
        replyToModeByChatType: SLACK_REPLY_TO_MODE,
      };
    }
    if (Object.keys(channelsCfg).length > 0) {
      config.channels = channelsCfg;
    }
  }

  return config;
}

/**
 * Merge platform-managed fields into an existing OpenClaw config,
 * preserving any user customizations (custom agent settings, extra fields, etc.).
 */
export function mergeOpenClawConfig(
  existing: Record<string, unknown>,
  options: Parameters<typeof generateOpenClawConfig>[0],
  { lockDownLegacySlack = true }: { lockDownLegacySlack?: boolean } = {},
): OpenClawConfig {
  const generated = generateOpenClawConfig(options);

  // Deep clone existing to avoid mutation
  const merged = JSON.parse(JSON.stringify(existing)) as Record<string, unknown>;

  // meta: Doctor owns it once the gateway has booted (lastTouchedVersion and
  // the migrations ledger). Overwriting it re-ran every config migration on
  // each redeploy; keep it, and only strip keys the 2026.10.x schema rejects.
  const existingMeta = merged.meta;
  if (existingMeta && typeof existingMeta === 'object' && typeof (existingMeta as Record<string, unknown>).lastTouchedVersion === 'string') {
    const { lastTouchedAt: _dropped, ...kept } = existingMeta as Record<string, unknown>;
    merged.meta = kept;
  } else {
    merged.meta = generated.meta;
  }

  // Platform-managed: gateway auth, port, bind, controlUi, trustedProxies
  // (preserve any user-added gateway fields like custom mode settings)
  if (typeof merged.gateway !== 'object' || merged.gateway === null) {
    merged.gateway = {};
  }
  const gw = merged.gateway as Record<string, unknown>;
  gw.mode = generated.gateway.mode;
  gw.auth = generated.gateway.auth;
  gw.port = generated.gateway.port;
  gw.bind = generated.gateway.bind;
  gw.controlUi = generated.gateway.controlUi;
  gw.trustedProxies = generated.gateway.trustedProxies;

  // Platform-managed: models.providers (custom providers: claw-proxy, Token Kiosk; google model declarations)
  if (generated.models) {
    merged.models = generated.models;
  } else {
    delete merged.models;
  }

  // Clean up legacy env.OPENAI_BASE_URL if present
  if (merged.env && typeof merged.env === 'object') {
    delete (merged.env as Record<string, unknown>).OPENAI_BASE_URL;
    if (Object.keys(merged.env as object).length === 0) delete merged.env;
  }

  // Platform-managed: agents.defaults.model + agents.defaults.models
  if (generated.agents) {
    if (typeof merged.agents !== 'object' || merged.agents === null) {
      merged.agents = {};
    }
    const prevDefaults = (merged.agents as Record<string, unknown>).defaults as Record<string, unknown> | undefined;
    const prevHeartbeat = prevDefaults?.heartbeat;
    const defaults: Record<string, unknown> = { ...generated.agents.defaults };
    const memberHeartbeat = prevHeartbeat && typeof prevHeartbeat === 'object' && !Array.isArray(prevHeartbeat);
    if (heartbeatConfigRetired(existing)) {
      // This OpenClaw refuses the key ("agents.defaults: Unrecognized key:
      // heartbeat": config reloads and most CLI commands stop working), so the
      // platform's own block goes. Anything else still there is a setting Doctor
      // could not convert and reports at boot; it stays as found for the member.
      delete defaults.heartbeat;
      if (memberHeartbeat && JSON.stringify(prevHeartbeat) !== JSON.stringify(PLATFORM_HEARTBEAT)) {
        defaults.heartbeat = prevHeartbeat;
      }
    } else {
      // An OpenClaw before 2026.11.5 last touched this config. It runs the
      // 30-min heartbeat in the agent's main session by default, replaying its
      // whole history every tick (2026-10-20: a 386k-token session, up to 294 s
      // a run), so the platform asks for a fresh session per run. Doctor turns
      // the key into the "heartbeat-main" job at the first 11.5+ boot.
      // agents.defaults.heartbeat predates the platform writing it (members set
      // e.g. `every: '0m'` there), so the member's keys win and the platform's
      // isolatedSession only fills in what is missing.
      defaults.heartbeat = { ...PLATFORM_HEARTBEAT, ...(memberHeartbeat ? (prevHeartbeat as object) : {}) };
    }
    // agents.defaults.systemAgent is OpenClaw's own: on an instance with more
    // than one agent it names the agent that owns operations without an
    // explicit one (Doctor writes it at boot). Dropping it makes those refuse
    // with "Multiple agents are configured … no explicit owner" until the next
    // restart (2026-11-27, Kony's instance after an org-level model change).
    if (prevDefaults?.systemAgent !== undefined) defaults.systemAgent = prevDefaults.systemAgent;
    (merged.agents as Record<string, unknown>).defaults = defaults;
  } else if (merged.agents && typeof merged.agents === 'object') {
    // No active providers — clear managed defaults but preserve other agent settings
    delete (merged.agents as Record<string, unknown>).defaults;
  }

  // Channels: initialize missing channels from generated, but preserve any
  // existing user customization (multi-account structures, group allowlists,
  // custom tokens, etc.). Once a channel exists in user config, the user owns it.
  // Never delete user's channels — they may have added accounts manually.
  if (generated.channels) {
    if (typeof merged.channels !== 'object' || merged.channels === null) {
      merged.channels = {};
    }
    const mergedChannels = merged.channels as Record<string, unknown>;
    for (const [channelId, channelCfg] of Object.entries(generated.channels)) {
      if (!(channelId in mergedChannels)) mergedChannels[channelId] = channelCfg;
    }
  }

  // Both run whether or not the Slack token is one ClawHuddle holds: a block the
  // member set up inside OpenClaw answers on Slack just the same, and removing
  // a token here leaves the block (and its tokens) in place.
  const slack = (merged.channels as Record<string, unknown> | undefined)?.slack;
  if (slack && typeof slack === 'object' && !Array.isArray(slack)) {
    applySlackPresentationDefaults(slack as Record<string, unknown>);
    if (lockDownLegacySlack) lockDownLegacyOpenSlack(slack as Record<string, unknown>);
  }

  // Platform defaults for the turn pipeline, DM sessions and the secret store
  // ride on top of whatever else the member keeps in those blocks.
  overlayBlock(merged, 'messages', generated.messages);
  overlayBlock(merged, 'session', generated.session);
  overlayBlock(merged, 'secrets', generated.secrets);
  addPlatformInstructionsHook(merged);
  // Skill store refs: only the apiKey leaf of the named skills is ours; a ref
  // we no longer emit (entry gone from the store) is removed so the gateway
  // does not fail its next reload on it.
  overlayBlock(merged, 'skills', generated.skills);
  if (options.secretRefs) {
    const managedNames = new Set(PROVIDERS.flatMap((p) => (p.secret ? [p.secret.name] : [])));
    const skillEntries = ((merged.skills as Record<string, unknown> | undefined)?.entries ?? {}) as Record<string, Record<string, unknown>>;
    for (const [skill, entry] of Object.entries(skillEntries)) {
      const ref = entry?.apiKey as { source?: string; id?: string } | undefined;
      if (ref?.source === 'store' && ref.id && managedNames.has(ref.id) && !generated.skills?.entries?.[skill]) delete entry.apiKey;
    }
  }

  // Plugins: merge entries so user-added plugins (e.g. openai, anthropic)
  // are preserved. For platform-managed entries, shallow-merge so any extra
  // fields the user added on the same entry are kept.
  if (typeof merged.plugins !== 'object' || merged.plugins === null) {
    merged.plugins = { entries: {} };
  }
  const mergedPlugins = merged.plugins as { entries?: Record<string, { enabled: boolean }> };
  if (typeof mergedPlugins.entries !== 'object' || mergedPlugins.entries === null) {
    mergedPlugins.entries = {};
  }
  for (const [pluginId, pluginCfg] of Object.entries(generated.plugins.entries)) {
    mergedPlugins.entries[pluginId] = { ...(mergedPlugins.entries[pluginId] ?? {}), ...pluginCfg };
  }

  return merged as unknown as OpenClawConfig;
}

/**
 * Make sure the member's hooks config loads our instructions file, without
 * taking anything of theirs away:
 *  - hooks switched off (`internal.enabled: false`) or our hook disabled by
 *    them (`enabled: false`): left as is;
 *  - master flag on with no named entries is open-ended discovery of every
 *    bundled hook, and adding the first named entry would narrow it to ours,
 *    so it is left as is too;
 *  - otherwise our path joins whichever list the entry already uses (the hook
 *    reads `paths`, else `patterns`, else `files`; they are not merged).
 */
function addPlatformInstructionsHook(merged: Record<string, unknown>): void {
  const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
  if (merged.hooks !== undefined && !isObj(merged.hooks)) return;
  const hooks = (merged.hooks ?? {}) as Record<string, unknown>;
  if (hooks.internal !== undefined && !isObj(hooks.internal)) return;
  const internal = (hooks.internal ?? {}) as Record<string, unknown>;
  if (internal.enabled === false) return;
  if (internal.entries !== undefined && !isObj(internal.entries)) return;
  const entries = (internal.entries ?? {}) as Record<string, unknown>;
  const extraDirs = isObj(internal.load) && Array.isArray(internal.load.extraDirs) ? internal.load.extraDirs : [];
  const named = Object.values(entries).filter((e) => !(isObj(e) && e.enabled === false));
  if (internal.enabled === true && named.length === 0 && extraDirs.length === 0) return;
  const current = entries[BOOTSTRAP_HOOK];
  if (current !== undefined && !isObj(current)) return;
  const entry = { ...((current ?? {}) as Record<string, unknown>) };
  if (entry.enabled === false) return;
  entry.enabled = true;
  const listKey = (['paths', 'patterns', 'files'] as const).find((k) => Array.isArray(entry[k]) && (entry[k] as unknown[]).length > 0) ?? 'paths';
  const list = Array.isArray(entry[listKey]) ? (entry[listKey] as unknown[]) : [];
  if (!list.includes(PLATFORM_INSTRUCTIONS_PATH)) entry[listKey] = [...list, PLATFORM_INSTRUCTIONS_PATH];
  merged.hooks = { ...hooks, internal: { ...internal, entries: { ...entries, [BOOTSTRAP_HOOK]: entry } } };
}

/** True when `value` is unset or equals (key order aside) one of the values the platform has written. */
function isPlatformValue(value: unknown, written: unknown[]): boolean {
  if (value === undefined) return true;
  const key = canonicalJson(value);
  return written.some((w) => canonicalJson(w) === key);
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

/** Writes every leaf of `managed` into `target[key]`, keeping the member's other keys at each level. */
function overlayBlock(target: Record<string, unknown>, key: string, managed: unknown): void {
  if (!managed || typeof managed !== 'object' || Array.isArray(managed)) return;
  const current = target[key];
  const base = current && typeof current === 'object' && !Array.isArray(current) ? (current as Record<string, unknown>) : {};
  target[key] = deepOverlay(base, managed as Record<string, unknown>);
}

function deepOverlay(base: Record<string, unknown>, managed: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...base };
  for (const [k, v] of Object.entries(managed)) {
    const cur = out[k];
    const bothObjects =
      v && typeof v === 'object' && !Array.isArray(v) && cur && typeof cur === 'object' && !Array.isArray(cur);
    out[k] = bothObjects ? deepOverlay(cur as Record<string, unknown>, v as Record<string, unknown>) : v;
  }
  return out;
}
