/**
 * Inbound SMTP: mail arriving for alias@relaydomain gets forwarded to the
 * alias owner's real mailbox.
 *
 * Forwarding rebuilds the message instead of relaying it verbatim:
 *  - From becomes forwarder@relaydomain (SPF/DKIM stay aligned with our
 *    domain — no SRS/DMARC breakage).
 *  - Only the Enveloped payload, threading headers, and subject survive.
 * The app never trusts From for identity anyway: the sender is identified
 *  by the key fingerprint inside the encrypted payload.
 */
import { SMTPServer } from 'smtp-server';
import { simpleParser } from 'mailparser';
import { WIRE_HEADER, WIRE_HEADER_VALUE } from '@enveloped/core';
import type { RelayDb } from './db.js';
import type { Deliver, OutboundMail } from './deliver.js';

export interface InboundConfig {
  domain: string;
  db: RelayDb;
  deliver: Deliver;
  maxMessageBytes?: number;
}

export const FORWARDER_LOCALPART = 'forwarder';
const ALIAS_HEADER = 'X-Enveloped-Alias';

/** Exported separately so tests can exercise forwarding without sockets. */
export async function forwardRawMessage(
  raw: Buffer | string,
  rcptLocalparts: string[],
  config: InboundConfig,
): Promise<void> {
  const { domain, db, deliver } = config;
  const parsed = await simpleParser(raw);
  const wireHeader = parsed.headers.get(WIRE_HEADER.toLowerCase());
  const mail: Omit<OutboundMail, 'to' | 'headers'> = {
    from: `${FORWARDER_LOCALPART}@${domain}`,
    subject: parsed.subject ?? 'Forwarded message',
    text: parsed.text ?? '',
    ...(parsed.messageId ? { messageId: parsed.messageId } : {}),
    ...(parsed.inReplyTo ? { inReplyTo: parsed.inReplyTo } : {}),
  };
  for (const localpart of rcptLocalparts) {
    const alias = db.getAlias(localpart);
    if (!alias || alias.active !== 1) continue;
    await deliver({
      ...mail,
      to: alias.destination,
      headers: {
        [ALIAS_HEADER]: `${localpart}@${domain}`,
        ...(wireHeader ? { [WIRE_HEADER]: WIRE_HEADER_VALUE } : {}),
      },
    });
  }
}

export function createInboundServer(config: InboundConfig): SMTPServer {
  const { domain, db } = config;
  return new SMTPServer({
    disabledCommands: ['AUTH'],
    authOptional: true,
    size: config.maxMessageBytes ?? 5 * 1024 * 1024,
    onRcptTo(address, _session, callback) {
      const [localpart, rcptDomain] = address.address.toLowerCase().split('@');
      if (rcptDomain !== domain) {
        return callback(Object.assign(new Error('Relay access denied'), { responseCode: 550 }));
      }
      const alias = db.getAlias(localpart);
      if (!alias || alias.active !== 1) {
        return callback(Object.assign(new Error('No such alias'), { responseCode: 550 }));
      }
      callback();
    },
    onData(stream, session, callback) {
      const chunks: Buffer[] = [];
      stream.on('data', (c: Buffer) => chunks.push(c));
      stream.on('end', () => {
        const localparts = session.envelope.rcptTo.map(
          (r) => r.address.toLowerCase().split('@')[0],
        );
        forwardRawMessage(Buffer.concat(chunks), localparts, config)
          .then(() => callback())
          .catch((err) => callback(err instanceof Error ? err : new Error(String(err))));
      });
      stream.on('error', (err) => callback(err));
    },
  });
}
