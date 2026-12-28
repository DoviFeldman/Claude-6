/**
 * How we talk to the user's own mail server: connection options, the setup
 * wizard's connection test, and errors a person can act on.
 */
import { ImapFlow, type ImapFlowOptions } from 'imapflow';
import nodemailer from 'nodemailer';
import type SMTPTransport from 'nodemailer/lib/smtp-transport/index.js';
import type { MailboxConfig } from './mail.js';

const TEST_TIMEOUT_MS = 10_000;

function insecureAllowed(cfg: MailboxConfig): boolean {
  return cfg.allowInsecure === true || process.env.APP_ALLOW_INSECURE_MAIL === '1';
}

/**
 * By default the mailbox password only travels over TLS with a verified
 * certificate: implicit TLS, or STARTTLS that must succeed.
 */
export function imapOptions(cfg: MailboxConfig): ImapFlowOptions {
  const insecure = insecureAllowed(cfg);
  return {
    host: cfg.imap.host,
    port: cfg.imap.port,
    secure: cfg.imap.secure,
    ...(!cfg.imap.secure && !insecure ? { doSTARTTLS: true } : {}),
    auth: { user: cfg.imap.user, pass: cfg.imap.pass },
    logger: false,
    tls: { rejectUnauthorized: !insecure },
  };
}

export function smtpOptions(cfg: MailboxConfig): SMTPTransport.Options {
  const insecure = insecureAllowed(cfg);
  return {
    host: cfg.smtp.host,
    port: cfg.smtp.port,
    secure: cfg.smtp.secure,
    requireTLS: !cfg.smtp.secure && !insecure,
    auth: { user: cfg.smtp.user, pass: cfg.smtp.pass },
    tls: { rejectUnauthorized: !insecure },
  };
}

export function describeMailError(err: unknown, host: string): string {
  const e = (err ?? {}) as {
    code?: string;
    message?: string;
    authenticationFailed?: boolean;
    responseText?: string;
  };
  const text = `${e.code ?? ''} ${e.message ?? String(err)}`;
  if (e.authenticationFailed || /EAUTH/.test(text)) {
    return `${host} rejected the username or password. Some providers need an app password here.`;
  }
  if (/ENOTFOUND|EAI_AGAIN|EDNS/.test(text)) return `No server found at "${host}". Check the name.`;
  if (/ECONNREFUSED/.test(text)) return `${host} refused the connection. Check the port.`;
  if (/self.signed|unable to verify|unable to get (local )?issuer|SELF_SIGNED|UNABLE_TO/i.test(text)) {
    return `${host} uses a certificate that isn't trusted (probably self-signed).`;
  }
  if (/ALTNAME|does not match certificate/i.test(text)) {
    return `The certificate at ${host} is for a different server name.`;
  }
  if (/CERT_HAS_EXPIRED|certificate has expired/i.test(text)) {
    return `The certificate at ${host} has expired.`;
  }
  if (/STARTTLS/i.test(text)) return `${host} doesn't offer encryption on this port.`;
  if (/WRONG_VERSION_NUMBER|wrong version number|packet length too long/i.test(text)) {
    return `${host} doesn't use TLS on this port. Check the port.`;
  }
  if (/ETIMEDOUT|ETIMEOUT|CONNECT_TIMEOUT|GREETING_TIMEOUT|GREEETING_TIMEOUT|timed? ?out|Greeting never/i.test(text)) {
    return `${host} didn't answer in time. Check the port and any firewall.`;
  }
  return `Could not connect to ${host}: ${e.responseText || e.message || String(err)}`;
}

export interface MailboxTestResult {
  imap: { ok: boolean; error?: string };
  smtp: { ok: boolean; error?: string };
}

export async function testMailbox(cfg: MailboxConfig): Promise<MailboxTestResult> {
  const testImap = async () => {
    const client = new ImapFlow({
      ...imapOptions(cfg),
      connectionTimeout: TEST_TIMEOUT_MS,
      greetingTimeout: TEST_TIMEOUT_MS,
    });
    client.on('error', () => undefined);
    try {
      await client.connect();
      await client.mailboxOpen('INBOX', { readOnly: true });
      await client.logout();
      return { ok: true };
    } catch (err) {
      client.close();
      return { ok: false, error: describeMailError(err, cfg.imap.host) };
    }
  };
  const testSmtp = async () => {
    const transport = nodemailer.createTransport({
      ...smtpOptions(cfg),
      connectionTimeout: TEST_TIMEOUT_MS,
      greetingTimeout: TEST_TIMEOUT_MS,
      socketTimeout: TEST_TIMEOUT_MS,
    });
    try {
      await transport.verify();
      return { ok: true };
    } catch (err) {
      return { ok: false, error: describeMailError(err, cfg.smtp.host) };
    } finally {
      transport.close();
    }
  };
  const [imap, smtp] = await Promise.all([testImap(), testSmtp()]);
  return { imap, smtp };
}
