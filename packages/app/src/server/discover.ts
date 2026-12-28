/**
 * Guess IMAP/SMTP settings from an email address: known providers, then the
 * domain's own SRV records (RFC 6186), then conventional host names. Only DNS
 * is used; nobody else's autoconfig service learns which domain you use.
 */
import { resolve4, resolve6, resolveSrv } from 'node:dns/promises';

export interface MailSettings {
  imap: { host: string; port: number };
  smtp: { host: string; port: number };
  source: 'provider' | 'srv' | 'guess';
  hint?: string;
}

const APP_PASSWORD = 'This provider needs an app password, not your normal one.';
const provider = (imap: string, smtp: string, hint?: string, smtpPort = 465): MailSettings => ({
  imap: { host: imap, port: 993 },
  smtp: { host: smtp, port: smtpPort },
  source: 'provider',
  ...(hint ? { hint } : {}),
});

const gmail = provider('imap.gmail.com', 'smtp.gmail.com', APP_PASSWORD);
const icloud = provider('imap.mail.me.com', 'smtp.mail.me.com', APP_PASSWORD, 587);
const yahoo = provider('imap.mail.yahoo.com', 'smtp.mail.yahoo.com', APP_PASSWORD);
const fastmail = provider('imap.fastmail.com', 'smtp.fastmail.com', APP_PASSWORD);
const microsoft = provider(
  'outlook.office365.com',
  'smtp-mail.outlook.com',
  'Microsoft has turned off password sign-in for mail apps, so this mailbox will probably not work.',
  587,
);

const PROVIDERS: Record<string, MailSettings> = {
  'gmail.com': gmail,
  'googlemail.com': gmail,
  'icloud.com': icloud,
  'me.com': icloud,
  'mac.com': icloud,
  'yahoo.com': yahoo,
  'fastmail.com': fastmail,
  'outlook.com': microsoft,
  'hotmail.com': microsoft,
  'live.com': microsoft,
};

export interface Dns {
  srv(name: string): Promise<Array<{ name: string; port: number; priority: number }>>;
  exists(host: string): Promise<boolean>;
}

const realDns: Dns = {
  srv: (name) => resolveSrv(name).catch(() => []),
  exists: async (host) => {
    const [a, aaaa] = await Promise.all([
      resolve4(host).catch(() => []),
      resolve6(host).catch(() => []),
    ]);
    return a.length + aaaa.length > 0;
  },
};

export async function discoverMailbox(
  address: string,
  dns: Dns = realDns,
): Promise<MailSettings | null> {
  const domain = address.split('@')[1]?.trim().toLowerCase();
  if (!domain || !/^[a-z0-9.-]+\.[a-z0-9-]+$/.test(domain)) return null;
  if (Object.hasOwn(PROVIDERS, domain)) return PROVIDERS[domain];

  // A target of "." means "service not offered" (RFC 2782).
  const best = async (service: string) =>
    (await dns.srv(`${service}._tcp.${domain}`))
      .filter((r) => r.name && r.name !== '.')
      .sort((a, b) => a.priority - b.priority)[0];
  const [imaps, submissions, submission] = await Promise.all([
    best('_imaps'),
    best('_submissions'),
    best('_submission'),
  ]);
  const smtpSrv = submissions ?? submission;
  if (imaps && smtpSrv) {
    return {
      imap: { host: imaps.name, port: imaps.port },
      smtp: { host: smtpSrv.name, port: smtpSrv.port },
      source: 'srv',
    };
  }

  const firstExisting = async (hosts: string[]) => {
    const found = await Promise.all(hosts.map((h) => dns.exists(h)));
    return hosts.find((_, i) => found[i]);
  };
  const [imapHost, smtpHost] = await Promise.all([
    firstExisting([`imap.${domain}`, `mail.${domain}`]),
    firstExisting([`smtp.${domain}`, `mail.${domain}`]),
  ]);
  if (!imapHost || !smtpHost) return null;
  return {
    imap: { host: imapHost, port: 993 },
    smtp: { host: smtpHost, port: 465 },
    source: 'guess',
  };
}
