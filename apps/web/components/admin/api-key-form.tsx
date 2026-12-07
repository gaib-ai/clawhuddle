'use client';

import { useState } from 'react';
import { useToast } from '@/components/ui/toast';
import { PROVIDERS, modelDescription, parseGoogleOAuthClient, type CredentialType, type ModelOption, type SecretStatusEntry, type SecretInjectionState } from '@clawhuddle/shared';
import { gatewayLabel } from '@/lib/gateway-url';

type FetchFn = <T>(path: string, options?: RequestInit) => Promise<T>;

export interface ApiKeyDisplay {
  id: string;
  provider: string;
  key_masked: string;
  is_company_default: boolean;
  credential_type?: CredentialType;
  default_model?: string | null;
  priority?: number;
}

export interface ProviderSummary {
  provider: string;
  has_org_default: boolean;
  has_personal_override: boolean;
  source: 'user' | 'org' | 'none';
}

interface Props {
  initialKeys: ApiKeyDisplay[];
  fetchFn: FetchFn;
  /**
   * 'org' (default) manages the organization-wide default keys (admin only).
   * 'user' manages the current member's personal overrides.
   */
  scope?: 'org' | 'user';
  /** When scope='user', summary from /me/api-keys/summary used to render source badges. */
  summary?: ProviderSummary[];
  /** When scope='user', called after a successful mutation so the page can refresh the summary. */
  onMutate?: () => void | Promise<void>;
  /** Override the request base path (e.g. '/members/<id>/api-keys' for admin-managed member keys). */
  basePathOverride?: string;
  /** Show providers even when personalOverridable===false (admin path; members can't self-set these). */
  includeRestricted?: boolean;
  /** Per-instance state of secret-kind keys (from `…/api-keys/secret-status`); rendered on those providers' cards. */
  secretStatus?: SecretStatusEntry[];
}

const CRED_TYPE_LABEL: Record<CredentialType, string> = {
  api_key: 'API Key',
  token: 'Setup Token',
  oauth: 'OAuth Token',
};

function SourceBadge({ source }: { source: 'user' | 'org' | 'none' }) {
  const config = {
    user: { label: 'Personal override', bg: 'rgba(34,197,94,0.15)', color: '#22c55e' },
    org: { label: 'Using org default', bg: 'var(--bg-tertiary)', color: 'var(--text-tertiary)' },
    none: { label: 'Not configured', bg: 'rgba(239,68,68,0.12)', color: '#ef4444' },
  }[source];
  return (
    <span
      className="text-[10px] font-medium px-1.5 py-0.5 rounded"
      style={{ background: config.bg, color: config.color }}
    >
      {config.label}
    </span>
  );
}

/** Badge for one instance on a secret-kind provider's card. */
function SecretStateBadge({ state, running }: { state: SecretInjectionState; running: boolean }) {
  const config = {
    injected: { label: 'In secret store', bg: 'rgba(34,197,94,0.15)', color: '#22c55e' },
    pending: running
      ? { label: 'Injecting…', bg: 'rgba(59,130,246,0.15)', color: '#3b82f6' }
      : { label: 'Injects on next start', bg: 'var(--bg-tertiary)', color: 'var(--text-tertiary)' },
    restart: { label: 'Applies on next restart', bg: 'var(--bg-tertiary)', color: 'var(--text-tertiary)' },
    member: { label: 'Member’s own entry', bg: 'var(--bg-tertiary)', color: 'var(--text-secondary)' },
    none: { label: 'No key', bg: 'rgba(239,68,68,0.12)', color: '#ef4444' },
  }[state];
  return (
    <span
      className="text-[10px] font-medium px-1.5 py-0.5 rounded whitespace-nowrap"
      style={{ background: config.bg, color: config.color }}
    >
      {config.label}
    </span>
  );
}

function getAvailableTabs(provider: (typeof PROVIDERS)[number]): CredentialType[] {
  // OAuth-only providers (no envVar) only show oauth tab
  if (provider.supportsOAuth && !provider.envVar) return ['oauth'];
  const tabs: CredentialType[] = ['api_key'];
  if (provider.supportsSetupToken) tabs.push('token');
  if (provider.supportsOAuth) tabs.push('oauth');
  return tabs;
}

export function ApiKeyForm({ initialKeys, fetchFn, scope = 'org', summary, onMutate, basePathOverride, includeRestricted, secretStatus }: Props) {
  const { toast } = useToast();
  const isUserScope = scope === 'user';
  // User-scope hits /me/api-keys; org-scope hits /api-keys. Single source of truth.
  const basePath = basePathOverride ?? (isUserScope ? '/me/api-keys' : '/api-keys');
  const visibleProviders =
    isUserScope && !includeRestricted
      ? PROVIDERS.filter((p) => p.personalOverridable !== false)
      : PROVIDERS;
  const summaryByProvider = new Map((summary ?? []).map((s) => [s.provider, s] as const));
  const [keys, setKeys] = useState(initialKeys);
  const [inputs, setInputs] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState(false);
  const [credTabs, setCredTabs] = useState<Record<string, CredentialType>>({});
  const [selectedModels, setSelectedModels] = useState<Record<string, string>>(() => {
    // Initialize from existing keys
    const init: Record<string, string> = {};
    for (const k of initialKeys) {
      if (k.default_model) init[k.provider] = k.default_model;
    }
    return init;
  });

  const refresh = async () => {
    const res = await fetchFn<{ data: ApiKeyDisplay[] }>(basePath);
    setKeys(res.data);
    if (onMutate) await onMutate();
  };

  const saveKey = async (provider: string) => {
    const key = inputs[provider]?.trim();
    if (!key) return;
    const providerConfig = PROVIDERS.find((p) => p.id === provider);
    const tabs = providerConfig ? getAvailableTabs(providerConfig) : ['api_key' as const];
    const credentialType: CredentialType = credTabs[provider] ?? tabs[0];

    if (providerConfig?.kind === 'oauth-client' && !parseGoogleOAuthClient(key)) {
      toast('Paste the whole client_secret_….json from Google Cloud Console', 'error');
      return;
    }

    // Validate OAuth JSON before sending
    if (credentialType === 'oauth') {
      try {
        const parsed = JSON.parse(key);
        // Codex auth.json nests tokens under "tokens"
        const tokens = parsed.tokens ?? parsed;
        if (!tokens.access_token || !tokens.refresh_token) {
          toast('Invalid auth.json — must contain access_token and refresh_token', 'error');
          return;
        }
      } catch {
        toast('Invalid JSON — paste the full contents of auth.json', 'error');
        return;
      }
    }

    setSaving(true);
    try {
      const providerCfg = PROVIDERS.find((p) => p.id === provider);
      // Personal keys carry no model override: members pick a model per
      // instance on Home, and the org key's override keeps applying otherwise.
      const defaultModel = !isUserScope && providerCfg?.models ? (selectedModels[provider] || providerCfg.defaultModel) : undefined;
      await fetchFn(basePath, {
        method: 'POST',
        body: JSON.stringify({ provider, key, credentialType, defaultModel }),
      });
      setInputs((prev) => ({ ...prev, [provider]: '' }));
      await refresh();
      const label = providerConfig?.label ?? provider;
      toast(`${label} ${CRED_TYPE_LABEL[credentialType]?.toLowerCase() ?? 'key'} saved`, 'success');
    } catch (err: any) {
      toast(err.message, 'error');
    } finally {
      setSaving(false);
    }
  };

  const deleteKey = async (keyId: string, providerLabel: string) => {
    setSaving(true);
    try {
      await fetchFn(`${basePath}/${keyId}`, { method: 'DELETE' });
      await refresh();
      toast(`${providerLabel} key deleted`, 'success');
    } catch (err: any) {
      toast(err.message, 'error');
    } finally {
      setSaving(false);
    }
  };

  const reorderKeys = async (provider: string, keyIds: string[]) => {
    try {
      await fetchFn(`${basePath}/reorder`, {
        method: 'PUT',
        body: JSON.stringify({ provider, keyIds }),
      });
      await refresh();
      toast('Priority updated', 'success');
    } catch (err: any) {
      toast(err.message, 'error');
    }
  };

  const moveKey = (provider: string, existingKeys: ApiKeyDisplay[], index: number, direction: 'up' | 'down') => {
    const newKeys = [...existingKeys];
    const swapIdx = direction === 'up' ? index - 1 : index + 1;
    if (swapIdx < 0 || swapIdx >= newKeys.length) return;
    [newKeys[index], newKeys[swapIdx]] = [newKeys[swapIdx], newKeys[index]];
    reorderKeys(provider, newKeys.map((k) => k.id));
  };

  const updateModel = async (keyId: string, provider: string, model: string) => {
    setSelectedModels((prev) => ({ ...prev, [provider]: model }));
    try {
      await fetchFn(`${basePath}/${keyId}`, {
        method: 'PATCH',
        body: JSON.stringify({ defaultModel: model }),
      });
      await refresh();
      toast('Default model updated', 'success');
    } catch (err: any) {
      toast(err.message, 'error');
    }
  };

  const keysForProvider = (provider: string) =>
    keys.filter((k) => k.provider === provider).sort((a, b) => (a.priority ?? 0) - (b.priority ?? 0));

  return (
    <div className="space-y-6 max-w-lg">
      {visibleProviders.map((providerConfig) => {
        const { id, label, placeholder, defaultModel, models, supportsSetupToken, setupTokenInstructions, supportsOAuth, oauthInstructions, secret } = providerConfig;
        const isSecret = providerConfig.kind === 'secret' && !!secret;
        const isOAuthClient = providerConfig.kind === 'oauth-client';
        const showsInstanceStatus = isSecret || isOAuthClient;
        const tabs = getAvailableTabs(providerConfig);
        const activeTab = credTabs[id] ?? tabs[0];
        const firstExisting = keysForProvider(id)[0];
        const currentModel = selectedModels[id] || firstExisting?.default_model || defaultModel;
        const providerSummary = summaryByProvider.get(id);
        const source: ProviderSummary['source'] = providerSummary?.source ?? (firstExisting ? 'user' : 'none');
        return (
          <div
            key={id}
            className="p-5 rounded-xl"
            style={{
              background: 'var(--bg-primary)',
              border: '1px solid var(--border-subtle)',
            }}
          >
            <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 mb-1">
              <div className="flex items-center gap-2">
                <h3
                  className="text-sm font-semibold"
                  style={{ color: 'var(--text-primary)' }}
                >
                  {label}
                </h3>
                {isUserScope && <SourceBadge source={source} />}
              </div>
              {isOAuthClient ? (
                <span className="text-[11px]" style={{ color: 'var(--text-tertiary)' }}>
                  gog CLI · org-wide
                </span>
              ) : isSecret ? (
                <span className="text-[11px]" style={{ color: 'var(--text-tertiary)' }}>
                  Secret store · <code className="font-mono">{secret!.name}</code>
                </span>
              ) : isUserScope ? null : models ? (
                <select
                  value={currentModel}
                  onChange={(e) => {
                    const val = e.target.value;
                    const firstKey = keysForProvider(id)[0];
                    if (firstKey) {
                      updateModel(firstKey.id, id, val);
                    } else {
                      setSelectedModels((prev) => ({ ...prev, [id]: val }));
                    }
                  }}
                  className="text-[11px] font-mono px-2 py-0.5 rounded"
                  style={{
                    background: 'var(--bg-tertiary)',
                    color: 'var(--text-secondary)',
                    border: '1px solid var(--border-subtle)',
                  }}
                >
                  {models.map((m) => (
                    <option key={m.id} value={m.id}>{m.label}</option>
                  ))}
                </select>
              ) : (
                <span
                  className="text-[11px] font-mono"
                  style={{ color: 'var(--text-tertiary)' }}
                >
                  {defaultModel}
                </span>
              )}
            </div>

            {!isUserScope && models && modelDescription(currentModel) && (
              <p className="text-xs mb-3" style={{ color: 'var(--text-tertiary)' }}>{modelDescription(currentModel)}</p>
            )}

            {isOAuthClient && (
              <p className="text-xs mb-3" style={{ color: 'var(--text-tertiary)' }}>
                Not a model key. Paste the OAuth client JSON (<code className="font-mono">client_secret_….json</code>)
                from Google Cloud Console. Every instance whose member has not set up gog with a client of their own
                gets it: the keyring password is added to the instance’s env file before it boots, then
                {' '}<code className="font-mono">gog auth credentials set</code> installs the client, with the secret kept
                in gog’s encrypted keyring. New instances get it on their first boot; existing ones at their next
                restart or redeploy. Members still sign in themselves with{' '}
                <code className="font-mono">gog auth add &lt;email&gt;</code>.
              </p>
            )}

            {isSecret && (
              <p className="text-xs mb-3" style={{ color: 'var(--text-tertiary)' }}>
                Not a model key. The token is written into each instance’s OpenClaw secret store as{' '}
                <code className="font-mono">{secret!.name}</code> and released only on requests to{' '}
                {secret!.allowedHosts.join(', ')}; the instance config holds a reference, never the value.
                Running instances pick it up within a minute, new instances on their first boot.
                An instance whose member added their own entry under that name keeps it.
                {isUserScope && !basePathOverride && ' A personal token here replaces the org one on your instances only.'}
              </p>
            )}

            {(() => {
              const providerKeys = keysForProvider(id);
              // Multi-key provider (Anthropic): show list
              if (id === 'anthropic' && providerKeys.length > 0) {
                return (
                  <div className="space-y-1 mb-3">
                    {providerKeys.map((k, idx) => (
                      <div key={k.id} className="flex items-center gap-2">
                        <span className="text-[10px] text-right w-4" style={{ color: 'var(--text-tertiary)' }}>
                          {idx + 1}.
                        </span>
                        <span
                          className="text-[10px] font-medium px-1.5 py-0.5 rounded"
                          style={{
                            background: k.credential_type === 'api_key' ? 'var(--bg-tertiary)' : 'var(--accent-muted, rgba(99,102,241,0.15))',
                            color: k.credential_type === 'api_key' ? 'var(--text-tertiary)' : 'var(--accent)',
                          }}
                        >
                          {CRED_TYPE_LABEL[k.credential_type ?? 'api_key']}
                        </span>
                        <code
                          className="px-1.5 py-0.5 rounded text-[11px] font-mono"
                          style={{ background: 'var(--bg-tertiary)', color: 'var(--text-secondary)' }}
                        >
                          {k.key_masked}
                        </code>
                        <div className="flex gap-0.5 ml-auto">
                          <button
                            onClick={() => moveKey(id, providerKeys, idx, 'up')}
                            disabled={idx === 0 || saving}
                            className="text-xs px-1 py-0.5 rounded disabled:opacity-30"
                            style={{ color: 'var(--text-tertiary)' }}
                            title="Move up (higher priority)"
                          >
                            ↑
                          </button>
                          <button
                            onClick={() => moveKey(id, providerKeys, idx, 'down')}
                            disabled={idx === providerKeys.length - 1 || saving}
                            className="text-xs px-1 py-0.5 rounded disabled:opacity-30"
                            style={{ color: 'var(--text-tertiary)' }}
                            title="Move down (lower priority)"
                          >
                            ↓
                          </button>
                          <button
                            onClick={() => deleteKey(k.id, label)}
                            disabled={saving}
                            className="text-xs px-2 py-0.5 rounded transition-colors disabled:opacity-50"
                            style={{ color: 'var(--text-tertiary)' }}
                            onMouseEnter={(e) => { e.currentTarget.style.color = 'var(--error, #ef4444)'; }}
                            onMouseLeave={(e) => { e.currentTarget.style.color = 'var(--text-tertiary)'; }}
                          >
                            Delete
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>
                );
              }
              // Single-key providers: existing behavior
              const existing = providerKeys[0];
              if (!existing) return null;
              return (
                <div className="flex flex-wrap items-center gap-2 mb-3">
                  <span
                    className="text-[10px] font-medium px-1.5 py-0.5 rounded"
                    style={{
                      background: existing.credential_type === 'api_key' ? 'var(--bg-tertiary)' : 'var(--accent-muted, rgba(99,102,241,0.15))',
                      color: existing.credential_type === 'api_key' ? 'var(--text-tertiary)' : 'var(--accent)',
                    }}
                  >
                    {CRED_TYPE_LABEL[existing.credential_type ?? 'api_key']}
                  </span>
                  <p className="text-xs" style={{ color: 'var(--text-tertiary)' }}>
                    <code
                      className="px-1.5 py-0.5 rounded text-[11px] font-mono"
                      style={{ background: 'var(--bg-tertiary)', color: 'var(--text-secondary)' }}
                    >
                      {existing.key_masked}
                    </code>
                  </p>
                  <button
                    onClick={() => deleteKey(existing.id, label)}
                    disabled={saving}
                    className="text-xs px-2 py-0.5 rounded transition-colors disabled:opacity-50"
                    style={{ color: 'var(--text-tertiary)' }}
                    onMouseEnter={(e) => { e.currentTarget.style.color = 'var(--error, #ef4444)'; }}
                    onMouseLeave={(e) => { e.currentTarget.style.color = 'var(--text-tertiary)'; }}
                  >
                    Delete
                  </button>
                </div>
              );
            })()}

            {showsInstanceStatus && secretStatus && secretStatus.length > 0 && (
              <div className="mb-3 rounded-lg overflow-hidden" style={{ border: '1px solid var(--border-subtle)' }}>
                {secretStatus.map((e, i) => {
                  const who = e.name || e.email;
                  return (
                    <div
                      key={e.gateway_id}
                      className="flex items-center justify-between gap-3 px-3 py-1.5 text-xs"
                      style={{ borderTop: i === 0 ? 'none' : '1px solid var(--border-subtle)', color: 'var(--text-secondary)' }}
                    >
                      <span className="truncate">
                        {who ? <>{who} · </> : null}
                        {gatewayLabel(e)}
                        <span style={{ color: 'var(--text-tertiary)' }}> · {e.status ?? 'not deployed'}</span>
                      </span>
                      <SecretStateBadge state={e.secrets[id] ?? 'none'} running={e.status === 'running'} />
                    </div>
                  );
                })}
              </div>
            )}

            {isUserScope && source === 'org' && (
              <p className="text-[11px] mb-3" style={{ color: 'var(--text-tertiary)' }}>
                {basePathOverride
                  ? 'This member is using the organization default. Adding a key here overrides it for this member only.'
                  : 'Your instances are currently using the organization default. Add a key below to override it for your account only.'}
              </p>
            )}
            {isUserScope && source === 'none' && (
              <p className="text-[11px] mb-3" style={{ color: 'var(--text-tertiary)' }}>
                {basePathOverride
                  ? 'No org default for this provider. Add a key to enable it on this member’s instances.'
                  : 'No org default for this provider. Add a personal key to enable it on your instances.'}
              </p>
            )}

            {tabs.length > 1 && (
              <div className="flex gap-1 mb-3">
                {tabs.map((tab) => (
                  <button
                    key={tab}
                    onClick={() => setCredTabs((prev) => ({ ...prev, [id]: tab }))}
                    className="px-3 py-1 text-xs font-medium rounded-md transition-all"
                    style={{
                      background: activeTab === tab ? 'var(--accent)' : 'transparent',
                      color: activeTab === tab ? 'var(--text-inverse)' : 'var(--text-tertiary)',
                      border: activeTab === tab ? 'none' : '1px solid var(--border-subtle)',
                    }}
                  >
                    {CRED_TYPE_LABEL[tab]}
                  </button>
                ))}
              </div>
            )}

            {activeTab === 'token' && setupTokenInstructions && (
              <p className="text-xs mb-2" style={{ color: 'var(--text-tertiary)' }}>
                {setupTokenInstructions}
              </p>
            )}

            {activeTab === 'oauth' && oauthInstructions && (
              <p className="text-xs mb-2" style={{ color: 'var(--text-tertiary)' }}>
                {oauthInstructions}
              </p>
            )}

            <div className="flex gap-2">
              {activeTab === 'oauth' || isOAuthClient ? (
                <textarea
                  value={inputs[id] ?? ''}
                  onChange={(e) => setInputs((prev) => ({ ...prev, [id]: e.target.value }))}
                  placeholder={isOAuthClient ? placeholder : '{"access_token": "...", "refresh_token": "...", "expires_at": "..."}'}
                  rows={3}
                  className="flex-1 min-w-0 px-3 py-2 text-xs font-mono rounded-lg resize-none"
                />
              ) : (
                <input
                  type="password"
                  value={inputs[id] ?? ''}
                  onChange={(e) => setInputs((prev) => ({ ...prev, [id]: e.target.value }))}
                  placeholder={
                    activeTab === 'token' ? 'Paste setup token...' : placeholder
                  }
                  className="flex-1 min-w-0 px-3 py-2 text-sm rounded-lg"
                />
              )}
              <button
                onClick={() => saveKey(id)}
                disabled={saving}
                className="px-4 py-2.5 sm:py-2 rounded-lg text-sm font-medium transition-all disabled:opacity-50 self-end"
                style={{
                  background: 'var(--accent)',
                  color: 'var(--text-inverse)',
                }}
                onMouseEnter={(e) => { e.currentTarget.style.background = 'var(--accent-hover)'; }}
                onMouseLeave={(e) => { e.currentTarget.style.background = 'var(--accent)'; }}
              >
                Save
              </button>
            </div>
          </div>
        );
      })}
    </div>
  );
}
