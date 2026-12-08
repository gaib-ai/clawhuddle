import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

describe('sendInvitationEmail (vuln-0024)', () => {
  const originalKey = process.env.RESEND_API_KEY;
  const originalEnv = process.env.NODE_ENV;
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    vi.resetModules();
  });

  afterEach(() => {
    if (originalKey === undefined) delete process.env.RESEND_API_KEY;
    else process.env.RESEND_API_KEY = originalKey;
    if (originalEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = originalEnv;
    globalThis.fetch = originalFetch;
  });

  it('HTML-encodes organization name, inviter name, and role while providing a plain-text alternative', async () => {
    process.env.RESEND_API_KEY = 're_test_key';
    const captured: any[] = [];
    globalThis.fetch = (async (_url: any, init: any) => {
      captured.push(JSON.parse(init.body));
      return new Response(JSON.stringify({ id: 'email-1' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as any;

    const { sendInvitationEmail, escapeHtml } = await import('./email.js');
    const maliciousOrg = 'Research <a href="https://evil.invalid/phish">Click here</a> & Support\r\nInjected';
    const maliciousInviter = `Owner <strong onclick="alert('x')">Admin</strong>`;

    await sendInvitationEmail({
      to: 'invitee@example.test',
      orgName: maliciousOrg,
      invitedByName: maliciousInviter,
      role: 'member<script>',
      token: 'a'.repeat(64),
    });

    expect(captured).toHaveLength(1);
    const payload = captured[0];
    // Raw HTML tags must never appear in the HTML body
    expect(payload.html).not.toContain('<a href="https://evil.invalid/phish">');
    expect(payload.html).not.toContain('<strong onclick=');
    expect(payload.html).not.toContain('<script>');
    // Escaped entities must appear as literal text
    expect(payload.html).toContain(escapeHtml(maliciousOrg));
    expect(payload.html).toContain(escapeHtml(maliciousInviter));
    expect(payload.html).toContain('member&lt;script&gt;');
    // Subject has no CR/LF injection
    expect(payload.subject).not.toMatch(/[\r\n]/);
    // Plain-text fallback is included alongside HTML
    expect(typeof payload.text).toBe('string');
    expect(payload.text).toContain('Accept invitation:');
    expect(payload.text).toContain('a'.repeat(64));
  });

  it('keeps ordinary organization names readable', async () => {
    process.env.RESEND_API_KEY = 're_test_key';
    const captured: any[] = [];
    globalThis.fetch = (async (_url: any, init: any) => {
      captured.push(JSON.parse(init.body));
      return new Response(JSON.stringify({ id: 'email-2' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as any;

    const { sendInvitationEmail } = await import('./email.js');
    await sendInvitationEmail({
      to: 'invitee@example.test',
      orgName: 'Acme Labs',
      invitedByName: 'Alice',
      role: 'member',
      token: 'b'.repeat(64),
    });

    expect(captured[0].subject).toBe('Join Acme Labs on ClawHuddle');
    expect(captured[0].html).toContain('Acme Labs');
    expect(captured[0].html).toContain('Alice');
  });

  it('does not log raw invitation tokens when RESEND_API_KEY is unset outside development', async () => {
    delete process.env.RESEND_API_KEY;
    process.env.NODE_ENV = 'production';
    const spy = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const { sendInvitationEmail } = await import('./email.js');
      const secretToken = 'secret_invite_token_value_12345';
      await sendInvitationEmail({
        to: 'invitee@example.test',
        orgName: 'Acme',
        invitedByName: 'Alice',
        role: 'member',
        token: secretToken,
      });
      const logged = spy.mock.calls.flat().join('\n');
      expect(logged).not.toContain(secretToken);
    } finally {
      spy.mockRestore();
    }
  });
});
