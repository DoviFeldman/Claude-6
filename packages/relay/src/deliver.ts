/**
 * Outbound delivery. Two modes:
 *  - smarthost: hand everything to a configured SMTP server (RELAY_SMTP_URL),
 *    the normal production setup where the relay's own MTA or provider does
 *    final delivery.
 *  - direct: resolve the recipient domain's MX and deliver straight to it on
 *    port 25. Zero extra moving parts; used by the docker e2e setup.
 */
import { resolveMx } from 'node:dns/promises';
import nodemailer from 'nodemailer';
import type SMTPTransport from 'nodemailer/lib/smtp-transport/index.js';

export interface OutboundMail {
  from: string;
  to: string;
  subject: string;
  text: string;
  headers?: Record<string, string>;
  messageId?: string;
  inReplyTo?: string;
  references?: string;
}

export type Deliver = (mail: OutboundMail) => Promise<void>;

export interface DkimConfig {
  domainName: string;
  keySelector: string;
  privateKey: string;
}

export function smarthostDeliver(smtpUrl: string, dkim?: DkimConfig): Deliver {
  const url = new URL(smtpUrl);
  // A password must only go to a server we have verified, over TLS.
  const strict = Boolean(url.username) && process.env.RELAY_ALLOW_INSECURE_SMTP !== '1';
  const options: SMTPTransport.Options = {
    host: url.hostname,
    port: url.port ? Number(url.port) : url.protocol === 'smtps:' ? 465 : 25,
    secure: url.protocol === 'smtps:',
    ...(url.username
      ? { auth: { user: decodeURIComponent(url.username), pass: decodeURIComponent(url.password) } }
      : {}),
    // Without a password: opportunistic STARTTLS with lax verification, the
    // standard posture for MTA-style hops (lab MTAs often have self-signed certs).
    requireTLS: strict && url.protocol !== 'smtps:',
    tls: { rejectUnauthorized: strict },
    ...(dkim ? { dkim } : {}),
  };
  const transport = nodemailer.createTransport(options);
  return async (mail) => {
    await transport.sendMail(mail);
  };
}

/**
 * Static routing: send mail for specific domains to fixed SMTP endpoints,
 * everything else to a fallback. For lab networks and self-contained
 * deployments where public MX lookups don't apply.
 * Route format: "alice.test=smtp://mail-a:3025,bob.test=smtp://mail-b:3025"
 */
export function routedDeliver(routesSpec: string, fallback: Deliver): Deliver {
  const routes = new Map<string, Deliver>();
  for (const entry of routesSpec.split(',')) {
    const trimmed = entry.trim();
    if (!trimmed) continue;
    const eq = trimmed.indexOf('=');
    if (eq === -1) throw new Error(`Bad route entry: ${trimmed}`);
    routes.set(trimmed.slice(0, eq).toLowerCase(), smarthostDeliver(trimmed.slice(eq + 1)));
  }
  return async (mail) => {
    const domain = mail.to.split('@')[1]?.toLowerCase();
    const route = domain ? routes.get(domain) : undefined;
    await (route ?? fallback)(mail);
  };
}

/** `heloName` should be the relay's public name; big providers reject a bare container id. */
export function directDeliver(dkim?: DkimConfig, heloName?: string): Deliver {
  return async (mail) => {
    const domain = mail.to.split('@')[1];
    if (!domain) throw new Error(`Invalid recipient: ${mail.to}`);
    const mxs = (await resolveMx(domain)).sort((a, b) => a.priority - b.priority);
    if (mxs.length === 0) throw new Error(`No MX records for ${domain}`);
    let lastError: unknown;
    for (const mx of mxs) {
      const options: SMTPTransport.Options = {
        host: mx.exchange,
        port: 25,
        secure: false,
        ...(heloName ? { name: heloName } : {}),
        // Opportunistic STARTTLS between MTAs; self-hosted boxes often have
        // self-signed certs, same policy as typical MTA-to-MTA delivery.
        tls: { rejectUnauthorized: false },
        ...(dkim ? { dkim } : {}),
      };
      const transport = nodemailer.createTransport(options);
      try {
        await transport.sendMail(mail);
        return;
      } catch (err) {
        lastError = err;
      } finally {
        transport.close();
      }
    }
    throw lastError instanceof Error ? lastError : new Error(`Delivery failed to ${mail.to}`);
  };
}
