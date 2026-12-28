import { afterEach, describe, expect, it } from 'vitest';
import type { AddressInfo } from 'node:net';
import { SMTPServer } from 'smtp-server';
import { describeMailError, imapOptions, smtpOptions, testMailbox } from '../src/server/connection.js';
import { discoverMailbox, type Dns } from '../src/server/discover.js';
import type { MailboxConfig } from '../src/server/mail.js';

const cfg = (over: Partial<MailboxConfig> = {}, smtpPort = 1): MailboxConfig => ({
  address: 'a@b.test',
  imap: { host: '127.0.0.1', port: 1, secure: false, user: 'u', pass: 'p' },
  smtp: { host: '127.0.0.1', port: smtpPort, secure: false, user: 'u', pass: 'p' },
  ...over,
});

let server: SMTPServer | null = null;
afterEach(async () => {
  await new Promise<void>((r) => (server ? server.close(() => r()) : r()));
  server = null;
});

describe('mail server security', () => {
  it('requires verified TLS unless the user opts out', () => {
    expect(imapOptions(cfg())).toMatchObject({ doSTARTTLS: true, tls: { rejectUnauthorized: true } });
    expect(smtpOptions(cfg())).toMatchObject({ requireTLS: true, tls: { rejectUnauthorized: true } });
    const lax = cfg({ allowInsecure: true });
    expect(imapOptions(lax)).not.toHaveProperty('doSTARTTLS');
    expect(smtpOptions(lax)).toMatchObject({ requireTLS: false, tls: { rejectUnauthorized: false } });
  });

  it('never sends the password to a server with an untrusted certificate', async () => {
    const seen: string[] = [];
    // smtp-server's built-in certificate is self-signed.
    server = new SMTPServer({
      onAuth(auth, _session, cb) {
        seen.push(auth.password ?? '');
        cb(null, { user: 'u' });
      },
    });
    const port = await new Promise<number>((resolve) => {
      const s = server!.listen(0, '127.0.0.1', () => resolve((s.address() as AddressInfo).port));
    });
    const strict = await testMailbox(cfg({}, port));
    expect(strict.smtp.ok).toBe(false);
    expect(strict.smtp.error).toMatch(/certificate/);
    expect(seen).toEqual([]);
    expect(strict.imap.error).toMatch(/refused the connection/);

    const lax = await testMailbox(cfg({ allowInsecure: true }, port));
    expect(lax.smtp).toEqual({ ok: true });
    expect(seen).toEqual(['p']);
  });

  it('explains common failures', () => {
    expect(describeMailError({ code: 'ENOTFOUND' }, 'h')).toMatch(/No server found/);
    expect(describeMailError({ code: 'EAUTH', message: 'x' }, 'h')).toMatch(/password/);
    expect(describeMailError({ authenticationFailed: true }, 'h')).toMatch(/password/);
  });
});

describe('mailbox discovery', () => {
  const dns = (srv: Record<string, { name: string; port: number }>, hosts: string[] = []): Dns => ({
    srv: async (n) => (srv[n] ? [{ ...srv[n], priority: 0 }] : []),
    exists: async (h) => hosts.includes(h),
  });

  it('knows big providers, then SRV records, then usual names', async () => {
    expect((await discoverMailbox('me@Gmail.com', dns({})))?.hint).toMatch(/app password/);
    expect(
      await discoverMailbox(
        'me@x.test',
        dns({
          '_imaps._tcp.x.test': { name: 'in.x.test', port: 993 },
          '_submission._tcp.x.test': { name: 'out.x.test', port: 587 },
        }),
      ),
    ).toMatchObject({ imap: { host: 'in.x.test' }, smtp: { host: 'out.x.test', port: 587 }, source: 'srv' });
    expect(await discoverMailbox('me@x.test', dns({}, ['mail.x.test']))).toMatchObject({
      imap: { host: 'mail.x.test', port: 993 },
      source: 'guess',
    });
    expect(await discoverMailbox('me@x.test', dns({}))).toBeNull();
    expect(await discoverMailbox('nonsense', dns({}))).toBeNull();
  });
});
