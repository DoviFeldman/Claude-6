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
  const transport = nodemailer.createTransport(smtpUrl, dkim ? { dkim } : undefined);
  return async (mail) => {
    await transport.sendMail(mail);
  };
}

export function directDeliver(dkim?: DkimConfig): Deliver {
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
