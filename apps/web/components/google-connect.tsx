'use client';

import { useCallback, useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { useSession } from 'next-auth/react';
import { useToast } from '@/components/ui/toast';
import { useConfirm } from '@/components/ui/confirm-dialog';

type OrgFetch = <T>(path: string, options?: RequestInit) => Promise<T>;

type Readiness = 'ready' | 'pending' | 'restart' | 'no-client' | 'keyring';
interface GoogleInfo {
  readiness: Readiness;
  accounts: { email: string; services: string[] }[];
}

/**
 * Google sign-in for the instance (Gmail, Calendar, Drive …): gog on OpenClaw,
 * the google-workspace skill on Hermes. The client is a Desktop OAuth client,
 * so Google can only send the browser back to a loopback address that does not
 * load; the member copies that address here and the API finishes the sign-in
 * inside the instance. `singleAccount`: the instance holds one Google account
 * (Hermes), so connecting again replaces it.
 */
export function GoogleConnect({ gatewayId, orgFetch, singleAccount = false }: { gatewayId: string; orgFetch: OrgFetch; singleAccount?: boolean }) {
  const { data: session } = useSession();
  const { toast } = useToast();
  const { confirm } = useConfirm();
  const [info, setInfo] = useState<GoogleInfo | null>(null);
  const [step, setStep] = useState<'idle' | 'email' | 'paste'>('idle');
  const [email, setEmail] = useState('');
  const [redirect, setRedirect] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const base = `/gateways/${gatewayId}/google`;

  const load = useCallback(async () => {
    try {
      const res = await orgFetch<{ data: GoogleInfo }>(base);
      setInfo(res.data);
    } catch {
      setInfo(null);
    }
  }, [orgFetch, base]);

  useEffect(() => { void load(); }, [load]);

  // The client is being installed right now; check again shortly.
  useEffect(() => {
    if (info?.readiness !== 'pending') return;
    const id = setInterval(() => { void load(); }, 10000);
    return () => clearInterval(id);
  }, [info?.readiness, load]);

  const closeModal = useCallback(() => {
    if (busy) return;
    setStep('idle');
    setError('');
  }, [busy]);

  useEffect(() => {
    if (step === 'idle') return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') closeModal();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [step, closeModal]);

  if (!info || info.readiness === 'no-client') return null;

  const begin = () => {
    setEmail(session?.user?.email ?? '');
    setRedirect('');
    setError('');
    setStep('email');
  };

  const openGoogle = async () => {
    // Open the tab inside the click so popup blockers allow it, then point it at Google.
    const tab = window.open('', '_blank');
    setBusy(true);
    setError('');
    try {
      const res = await orgFetch<{ data: { authUrl: string } }>(`${base}/start`, {
        method: 'POST',
        body: JSON.stringify({ email: email.trim() }),
      });
      if (tab) {
        tab.opener = null;
        tab.location.href = res.data.authUrl;
      } else {
        window.open(res.data.authUrl, '_blank', 'noopener');
      }
      setStep('paste');
    } catch (err: any) {
      tab?.close();
      setError(err.message || 'Could not start Google sign-in');
    } finally {
      setBusy(false);
    }
  };

  const finish = async () => {
    setBusy(true);
    setError('');
    try {
      const res = await orgFetch<{ data: GoogleInfo }>(`${base}/finish`, {
        method: 'POST',
        body: JSON.stringify({ email: email.trim(), url: redirect.trim() }),
      });
      setInfo(res.data);
      setStep('idle');
      toast(`${email.trim()} connected. Your assistant can use it right away.`, 'success');
    } catch (err: any) {
      setError(err.message || 'Could not finish Google sign-in');
    } finally {
      setBusy(false);
    }
  };

  const disconnect = async (account: string) => {
    const ok = await confirm({
      title: 'Disconnect Google account',
      description: `Remove ${account} from this instance? Your assistant loses access to its Gmail, Calendar and Drive until you connect it again.`,
      confirmLabel: 'Disconnect',
      danger: true,
    });
    if (!ok) return;
    setBusy(true);
    try {
      const res = await orgFetch<{ data: GoogleInfo }>(`${base}/accounts/${encodeURIComponent(account)}`, { method: 'DELETE' });
      setInfo(res.data);
      toast(`${account} disconnected`, 'success');
    } catch (err: any) {
      toast(err.message || 'Could not disconnect', 'error');
    } finally {
      setBusy(false);
    }
  };

  const muted = { color: 'var(--text-tertiary)' };
  const loopbackHost = singleAccount ? 'http://localhost' : 'http://127.0.0.1';
  const loopbackPlaceholder = singleAccount
    ? 'http://localhost:1/?state=…&code=…'
    : 'http://127.0.0.1:…/oauth2/callback?state=…&code=…';

  const smallBtn = (label: string, onClick: () => void, disabled = false, primary = false) => (
    <button
      onClick={onClick}
      disabled={disabled || busy}
      className="px-3 py-2.5 sm:py-1.5 rounded-md text-xs font-medium transition-colors disabled:opacity-50 shrink-0 max-sm:flex-1"
      style={primary
        ? { background: 'var(--accent)', color: 'var(--text-inverse)' }
        : { background: 'var(--bg-secondary)', color: 'var(--text-secondary)', border: '1px solid var(--border-primary)' }}
    >
      {label}
    </button>
  );

  const modal = step !== 'idle' && typeof document !== 'undefined' ? createPortal(
    <>
      <div
        style={{
          position: 'fixed',
          inset: 0,
          zIndex: 9998,
          background: 'rgba(0, 0, 0, 0.6)',
          backdropFilter: 'blur(4px)',
          animation: 'fade-in 0.15s ease-out',
        }}
        onClick={closeModal}
      />
      <div
        className="modal-frame"
        style={{
          position: 'fixed',
          inset: 0,
          zIndex: 9999,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          overflowY: 'auto',
          pointerEvents: 'none',
        }}
      >
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="google-connect-modal-title"
          className="modal-card"
          style={{
            background: 'var(--bg-secondary)',
            border: '1px solid var(--border-primary)',
            borderRadius: 14,
            boxShadow: '0 16px 48px rgba(0, 0, 0, 0.6)',
            width: '100%',
            maxWidth: 460,
            margin: 'auto',
            pointerEvents: 'auto',
            animation: 'dialog-enter 0.2s ease-out',
          }}
        >
          <div className="flex items-start justify-between gap-3 mb-3">
            <div>
              <div className="flex items-center gap-2 mb-1">
                <span
                  className="text-[11px] font-medium px-2 py-0.5 rounded-full"
                  style={{ background: 'var(--accent-muted)', color: 'var(--accent-text)' }}
                >
                  Step {step === 'email' ? '1' : '2'} of 2
                </span>
              </div>
              <h3
                id="google-connect-modal-title"
                className="text-base font-semibold"
                style={{ color: 'var(--text-primary)' }}
              >
                {step === 'email' ? 'Connect Google account' : 'Paste the redirect URL'}
              </h3>
            </div>
            <button
              onClick={closeModal}
              disabled={busy}
              className="text-xl leading-none w-9 h-9 -mr-2 -mt-1 flex items-center justify-center rounded-md shrink-0 disabled:opacity-50"
              style={{ color: 'var(--text-tertiary)' }}
              aria-label="Close"
            >
              &times;
            </button>
          </div>

          {step === 'email' ? (
            <>
              <p className="text-xs leading-relaxed mb-4" style={{ color: 'var(--text-secondary)' }}>
                Which Google account should your assistant use? Sign in with the same account in the Google tab that opens next.
              </p>

              <label className="block mb-4">
                <span className="block text-xs font-medium mb-1.5" style={{ color: 'var(--text-secondary)' }}>
                  Google email
                </span>
                <input
                  autoFocus
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  onKeyDown={(e) => { if (e.key === 'Enter' && email.trim() && !busy) void openGoogle(); }}
                  type="email"
                  placeholder="you@company.com"
                  className="w-full px-3 py-2.5 text-sm rounded-lg"
                />
              </label>

              <div
                className="rounded-lg p-3 mb-5 text-xs leading-relaxed"
                style={{
                  background: 'var(--bg-tertiary)',
                  border: '1px solid var(--border-subtle)',
                  color: 'var(--text-secondary)',
                }}
              >
                <span className="font-medium" style={{ color: 'var(--text-primary)' }}>Heads up:</span>{' '}
                After approving in Google, the tab will end on a <code className="font-mono text-[11px] px-1 py-0.5 rounded" style={{ background: 'var(--bg-secondary)', color: 'var(--text-primary)' }}>{loopbackHost}</code> page
                that says &ldquo;This site can&rsquo;t be reached&rdquo;. That is normal &mdash; you&rsquo;ll paste that URL in the next step.
              </div>

              {error && <p className="text-xs mb-4" style={{ color: 'var(--red)' }}>{error}</p>}

              <div className="flex gap-2 justify-end">
                <button
                  onClick={closeModal}
                  disabled={busy}
                  className="max-sm:flex-1 px-4 py-2.5 sm:py-2 rounded-lg text-xs font-medium transition-colors disabled:opacity-50"
                  style={{ background: 'var(--bg-tertiary)', color: 'var(--text-secondary)', border: '1px solid var(--border-primary)' }}
                >
                  Cancel
                </button>
                <button
                  onClick={openGoogle}
                  disabled={!email.trim() || busy}
                  className="max-sm:flex-1 px-4 py-2.5 sm:py-2 rounded-lg text-xs font-medium transition-colors disabled:opacity-50"
                  style={{ background: 'var(--accent)', color: 'var(--text-inverse)' }}
                >
                  {busy ? 'Opening…' : 'Open Google sign-in'}
                </button>
              </div>
            </>
          ) : (
            <>
              <div
                className="rounded-xl p-3.5 mb-4"
                style={{
                  background: 'var(--yellow-muted)',
                  border: '1px solid rgba(251, 191, 36, 0.28)',
                }}
              >
                <div className="flex items-start gap-2.5">
                  <svg
                    className="w-4 h-4 mt-0.5 shrink-0"
                    style={{ color: 'var(--yellow)' }}
                    viewBox="0 0 20 20"
                    fill="currentColor"
                    aria-hidden="true"
                  >
                    <path
                      fillRule="evenodd"
                      d="M18 10a8 8 0 11-16 0 8 8 0 0116 0zm-7-4a1 1 0 11-2 0 1 1 0 012 0zM9 9a.75.75 0 000 1.5h.253a.25.25 0 01.244.304l-.459 2.066A1.75 1.75 0 0010.747 15H11a.75.75 0 000-1.5h-.253a.25.25 0 01-.244-.304l.459-2.066A1.75 1.75 0 009.253 9H9z"
                      clipRule="evenodd"
                    />
                  </svg>
                  <div className="min-w-0">
                    <p className="text-xs font-semibold mb-1.5" style={{ color: 'var(--text-primary)' }}>
                      Seeing <code className="font-mono">{loopbackHost}</code> (&ldquo;This site can&rsquo;t be reached&rdquo;) is normal
                    </p>
                    <ol className="text-xs leading-relaxed space-y-1 list-decimal list-inside" style={{ color: 'var(--text-secondary)' }}>
                      <li>
                        Approve access for <span className="font-medium" style={{ color: 'var(--text-primary)' }}>{email.trim()}</span> in the Google tab.
                      </li>
                      <li>
                        Google will land on a page that won&rsquo;t load starting with <code className="font-mono text-[11px]" style={{ color: 'var(--text-primary)' }}>{loopbackHost}</code> &mdash; that&rsquo;s expected.
                      </li>
                      <li>
                        Copy the <strong style={{ color: 'var(--text-primary)' }}>full URL</strong> from that tab&rsquo;s address bar, paste it below, and close that tab.
                      </li>
                    </ol>
                  </div>
                </div>
              </div>

              <p className="sm:hidden text-[11px] leading-relaxed mb-3" style={{ color: 'var(--text-tertiary)' }}>
                On iPhone: in that tab, tap the address bar, tap the address again, choose Select All, then Copy, and switch back here.
              </p>

              <label className="block mb-4">
                <span className="block text-xs font-medium mb-1.5" style={{ color: 'var(--text-secondary)' }}>
                  Redirect URL
                </span>
                <input
                  autoFocus
                  value={redirect}
                  onChange={(e) => setRedirect(e.target.value)}
                  onKeyDown={(e) => { if (e.key === 'Enter' && redirect.trim() && !busy) void finish(); }}
                  type="url"
                  placeholder={loopbackPlaceholder}
                  className="w-full px-3 py-2.5 text-xs rounded-lg"
                  style={{ fontFamily: 'var(--font-geist-mono), ui-monospace, monospace' }}
                />
              </label>

              {error && <p className="text-xs mb-4" style={{ color: 'var(--red)' }}>{error}</p>}

              <div className="flex items-center justify-between gap-2">
                <button
                  onClick={() => { setError(''); setStep('email'); }}
                  disabled={busy}
                  className="text-xs py-2 disabled:opacity-50 transition-colors"
                  style={{ color: 'var(--text-tertiary)' }}
                  onMouseEnter={(e) => { e.currentTarget.style.color = 'var(--text-primary)'; }}
                  onMouseLeave={(e) => { e.currentTarget.style.color = 'var(--text-tertiary)'; }}
                >
                  &larr; Back
                </button>
                <div className="flex gap-2">
                  <button
                    onClick={closeModal}
                    disabled={busy}
                    className="px-4 py-2.5 sm:py-2 rounded-lg text-xs font-medium transition-colors disabled:opacity-50"
                    style={{ background: 'var(--bg-tertiary)', color: 'var(--text-secondary)', border: '1px solid var(--border-primary)' }}
                  >
                    Cancel
                  </button>
                  <button
                    onClick={finish}
                    disabled={!redirect.trim() || busy}
                    className="px-4 py-2.5 sm:py-2 rounded-lg text-xs font-medium transition-colors disabled:opacity-50"
                    style={{ background: 'var(--accent)', color: 'var(--text-inverse)' }}
                  >
                    {busy ? 'Connecting…' : 'Finish'}
                  </button>
                </div>
              </div>
            </>
          )}
        </div>
      </div>
    </>,
    document.body,
  ) : null;

  return (
    <div className="mt-4 pt-3" style={{ borderTop: '1px solid var(--border-subtle)' }}>
      <div className="flex items-center justify-between gap-3">
        <span className="text-xs" style={muted}>Google account</span>
        {info.readiness === 'ready' && smallBtn(
          !info.accounts.length ? 'Connect Google' : singleAccount ? 'Replace account' : 'Connect another',
          begin, false, !info.accounts.length,
        )}
      </div>

      {info.readiness === 'restart' && (
        <p className="text-[11px] mt-1" style={muted}>
          Restart this instance to turn on Google sign-in (Gmail, Calendar, Drive, Docs).
        </p>
      )}
      {info.readiness === 'pending' && (
        <p className="text-[11px] mt-1" style={muted}>Setting up Google sign-in…</p>
      )}
      {info.readiness === 'keyring' && (
        <p className="text-[11px] mt-1" style={muted}>
          This instance has its own gog setup without a keyring password, so it cannot store a sign-in. Ask an admin to finish it.
        </p>
      )}

      {info.readiness === 'ready' && info.accounts.length > 0 && (
        <div className="mt-2 space-y-1">
          {info.accounts.map((a) => (
            <div key={a.email} className="flex items-center justify-between gap-3 text-xs">
              <span className="truncate" style={{ color: 'var(--text-secondary)' }}>
                {a.email}
                <span style={muted}> · {a.services.join(', ')}</span>
              </span>
              <button
                onClick={() => disconnect(a.email)}
                disabled={busy}
                className="py-1.5 sm:py-0 text-[11px] disabled:opacity-50 shrink-0"
                style={{ color: 'var(--text-tertiary)' }}
                onMouseEnter={(e) => { e.currentTarget.style.color = 'var(--red)'; }}
                onMouseLeave={(e) => { e.currentTarget.style.color = 'var(--text-tertiary)'; }}
              >
                Disconnect
              </button>
            </div>
          ))}
        </div>
      )}

      {modal}
    </div>
  );
}
