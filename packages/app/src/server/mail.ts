/**
 * The mail bridge: connects to the user's own mailbox over IMAP, watches for
 * Enveloped messages, and files their ciphertext into the local database.
 * Also does direct SMTP submission for conversations that don't go through
 * a relay.
 *
 * The bridge never decrypts anything — it cannot; the keys live in the
 * browser. It only recognizes the wire format and routes ciphertext.
 */
import { ImapFlow } from 'imapflow';
import { simpleParser } from 'mailparser';
import nodemailer from 'nodemailer';
import {
  WIRE_HEADER,
  WIRE_HEADER_VALUE,
  WIRE_SUBJECT,
  keyFingerprint,
  parseWirePayload,
  serializeWirePayload,
} from '@enveloped/core';
import type { AppDb } from './db.js';

export interface MailboxConfig {
  /** The account's real address. Kept private; only used for direct sends and alias destinations. */
  address: string;
  imap: { host: string; port: number; secure: boolean; user: string; pass: string };
  smtp: { host: string; port: number; secure: boolean; user: string; pass: string };
}

export type BridgeNotify = (event: { type: 'message' | 'pending' }) => void;

const ALIAS_HEADER = 'x-enveloped-alias';
const LAST_UID_KEY = 'lastUid';

export class MailBridge {
  private client: ImapFlow | null = null;
  private stopped = false;
  private running = false;

  constructor(
    private db: AppDb,
    private notify: BridgeNotify,
    private log: (msg: string) => void = console.log,
  ) {}

  private config(): MailboxConfig | null {
    const raw = this.db.getSetting('mailbox');
    return raw ? (JSON.parse(raw) as MailboxConfig) : null;
  }

  start(): void {
    if (this.running) return;
    const cfg = this.config();
    if (!cfg) return;
    this.stopped = false;
    this.running = true;
    void this.runLoop(cfg);
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.running = false;
    const c = this.client;
    this.client = null;
    if (c) {
      try {
        await c.logout();
      } catch {
        /* connection may already be gone */
      }
    }
  }

  async restart(): Promise<void> {
    await this.stop();
    this.start();
  }

  private async runLoop(cfg: MailboxConfig): Promise<void> {
    while (!this.stopped) {
      try {
        const client = new ImapFlow({
          host: cfg.imap.host,
          port: cfg.imap.port,
          secure: cfg.imap.secure,
          auth: { user: cfg.imap.user, pass: cfg.imap.pass },
          logger: false,
          tls: { rejectUnauthorized: false },
        });
        this.client = client;
        client.on('exists', () => {
          void this.sweep().catch((err) => this.log(`[bridge] sweep error: ${err}`));
        });
        await client.connect();
        await client.mailboxOpen('INBOX');
        this.log('[bridge] connected to mailbox');
        await this.sweep();
        // ImapFlow idles automatically while the mailbox is open; hold here
        // until the connection drops or we're stopped.
        await new Promise<void>((resolve) => {
          client.on('close', () => resolve());
          client.on('error', () => resolve());
        });
      } catch (err) {
        this.log(`[bridge] connection error: ${err}`);
      }
      this.client = null;
      if (!this.stopped) {
        await new Promise((r) => setTimeout(r, 5000));
      }
    }
    this.running = false;
  }

  /** Process every message newer than the last seen UID. */
  async sweep(): Promise<void> {
    const client = this.client;
    if (!client) return;
    const lastUid = Number(this.db.getSetting(LAST_UID_KEY) ?? 0);
    let maxUid = lastUid;
    const lock = await client.getMailboxLock('INBOX');
    try {
      for await (const msg of client.fetch(
        { uid: `${lastUid + 1}:*` },
        { uid: true, source: true },
        { uid: true },
      )) {
        if (msg.uid <= lastUid) continue; // n:* can echo the last message back
        if (msg.source) await this.ingest(msg.source);
        if (msg.uid > maxUid) maxUid = msg.uid;
      }
    } finally {
      lock.release();
    }
    if (maxUid > lastUid) this.db.setSetting(LAST_UID_KEY, String(maxUid));
  }

  /** Parse one raw RFC822 message and file it if it's an Enveloped payload. */
  async ingest(raw: Buffer | string): Promise<void> {
    const parsed = await simpleParser(raw);
    if (!parsed.headers.has(WIRE_HEADER.toLowerCase())) return;
    const payload = parseWirePayload(parsed.text ?? '');
    if (!payload) return;
    const messageId = parsed.messageId ?? null;

    const contact = this.db
      .listContacts()
      .find((c) => keyFingerprint(c.pubkey) === payload.from);
    if (contact) {
      if (
        this.db.insertMessage({
          contactId: contact.id,
          direction: 'in',
          payload: serializeWirePayload(payload),
          messageId,
        })
      ) {
        this.notify({ type: 'message' });
      }
      return;
    }
    if (payload.senderKey) {
      const aliasHeader = parsed.headers.get(ALIAS_HEADER);
      const receivedAlias = typeof aliasHeader === 'string' ? aliasHeader : null;
      if (this.db.insertPending(serializeWirePayload(payload), receivedAlias, messageId)) {
        this.notify({ type: 'pending' });
      }
    }
    // Unknown sender without a key: nothing we can do with it; leave it in the mailbox.
  }

  /** Direct SMTP send from the user's real address (non-relay conversations). */
  async sendDirect(opts: { to: string; payload: string; inReplyTo?: string }): Promise<void> {
    const cfg = this.config();
    if (!cfg) throw new Error('mailbox not configured');
    const transport = nodemailer.createTransport({
      host: cfg.smtp.host,
      port: cfg.smtp.port,
      secure: cfg.smtp.secure,
      auth: { user: cfg.smtp.user, pass: cfg.smtp.pass },
      tls: { rejectUnauthorized: false },
    });
    try {
      await transport.sendMail({
        from: cfg.address,
        to: opts.to,
        subject: WIRE_SUBJECT,
        text: opts.payload,
        headers: { [WIRE_HEADER]: WIRE_HEADER_VALUE },
        ...(opts.inReplyTo ? { inReplyTo: opts.inReplyTo } : {}),
      });
    } finally {
      transport.close();
    }
  }
}
