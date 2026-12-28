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
import { describeMailError, imapOptions, smtpOptions } from './connection.js';

export interface MailboxConfig {
  /** The account's real address. Kept private; only used for direct sends and alias destinations. */
  address: string;
  imap: { host: string; port: number; secure: boolean; user: string; pass: string };
  smtp: { host: string; port: number; secure: boolean; user: string; pass: string };
  /** Accept self-signed certificates and unencrypted connections. Off unless the user opts in. */
  allowInsecure?: boolean;
}

export type BridgeNotify = (event: { type: 'message' | 'pending' | 'status' }) => void;

export interface BridgeStatus {
  state: 'idle' | 'connecting' | 'connected' | 'error';
  error?: string;
}

const ALIAS_HEADER = 'x-enveloped-alias';
const CURSOR_KEY = 'mailCursor';
const RETRY_MS = 5000;

/** Where we've read up to. UIDs only mean something within one mailbox + UIDVALIDITY. */
interface Cursor {
  mailbox: string;
  uidValidity: string;
  lastUid: number;
}

function mailboxId(cfg: MailboxConfig): string {
  return `${cfg.imap.user}@${cfg.imap.host}:${cfg.imap.port}`;
}

export class MailBridge {
  private client: ImapFlow | null = null;
  /** Identifies the current run loop; bumping it retires any older one. */
  private generation = 0;
  private running = false;
  private status: BridgeStatus = { state: 'idle' };

  constructor(
    private db: AppDb,
    private notify: BridgeNotify,
    private log: (msg: string) => void = console.log,
  ) {}

  private config(): MailboxConfig | null {
    const raw = this.db.getSetting('mailbox');
    return raw ? (JSON.parse(raw) as MailboxConfig) : null;
  }

  getStatus(): BridgeStatus {
    return this.status;
  }

  private setStatus(status: BridgeStatus): void {
    const changed = status.state !== this.status.state || status.error !== this.status.error;
    this.status = status;
    if (changed) this.notify({ type: 'status' });
  }

  start(): void {
    if (this.running) return;
    const cfg = this.config();
    if (!cfg) return;
    this.running = true;
    void this.runLoop(cfg, ++this.generation);
  }

  async stop(): Promise<void> {
    this.generation++;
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

  private async runLoop(cfg: MailboxConfig, generation: number): Promise<void> {
    const current = () => generation === this.generation;
    while (current()) {
      let client: ImapFlow | null = null;
      try {
        // Keep showing the last error while retrying, rather than flickering.
        if (this.status.state !== 'error') this.setStatus({ state: 'connecting' });
        client = new ImapFlow(imapOptions(cfg));
        // Listen before connecting: a drop during connect or the first sweep
        // must neither crash the process nor leave us waiting forever.
        const dropped = new Promise<void>((resolve) => {
          client!.on('close', () => resolve());
          client!.on('error', () => resolve());
        });
        client.on('exists', () => {
          void this.sweep().catch((err) => this.log(`[bridge] sweep error: ${err}`));
        });
        await client.connect();
        await client.mailboxOpen('INBOX');
        if (!current()) {
          await client.logout().catch(() => undefined);
          return;
        }
        this.client = client;
        this.log('[bridge] connected to mailbox');
        this.setStatus({ state: 'connected' });
        await this.sweep();
        await dropped;
        if (current()) this.setStatus({ state: 'connecting' });
      } catch (err) {
        client?.close();
        if (current()) {
          let error = describeMailError(err, cfg.imap.host);
          if (/certificate|encryption/.test(error)) {
            error +=
              ' If this mail server is on your own network, you can allow that by restarting the app with APP_ALLOW_INSECURE_MAIL=1.';
          }
          this.log(`[bridge] connection error: ${error}`);
          this.setStatus({ state: 'error', error });
        }
      }
      if (!current()) return;
      this.client = null;
      await new Promise((r) => setTimeout(r, RETRY_MS));
    }
  }

  /** Process every message newer than the last seen UID. */
  async sweep(): Promise<void> {
    const client = this.client;
    const cfg = this.config();
    if (!client || !cfg) return;
    const lock = await client.getMailboxLock('INBOX');
    try {
      // Read the cursor only once we hold the lock: overlapping sweeps would
      // otherwise start from the same stale position and file mail twice.
      const cursor = this.loadCursor(
        mailboxId(cfg),
        String(client.mailbox ? client.mailbox.uidValidity : ''),
      );
      // Headers first, so a mailbox full of ordinary mail is never downloaded.
      const found: Array<{ uid: number; ours: boolean }> = [];
      for await (const msg of client.fetch(
        `${cursor.lastUid + 1}:*`,
        { uid: true, headers: [WIRE_HEADER] },
        { uid: true },
      )) {
        if (msg.uid <= cursor.lastUid) continue; // n:* can echo the last message back
        const ours = (msg.headers?.toString() ?? '').toLowerCase().includes(WIRE_HEADER.toLowerCase());
        found.push({ uid: msg.uid, ours });
      }
      found.sort((a, b) => a.uid - b.uid);
      for (const { uid, ours } of found) {
        if (ours) {
          const msg = await client.fetchOne(String(uid), { source: true }, { uid: true });
          if (msg && msg.source) await this.ingest(msg.source);
          this.saveCursor({ ...cursor, lastUid: uid });
        }
      }
      const last = found[found.length - 1];
      if (last) this.saveCursor({ ...cursor, lastUid: last.uid });
    } finally {
      lock.release();
    }
    // ImapFlow only starts listening after 15 idle seconds; do it right away
    // so replies in an active chat show up immediately.
    void client.idle().catch(() => undefined);
  }

  /**
   * No matching cursor means a different mailbox, a rebuilt one, or an
   * upgrade from a version that skipped some messages: rescan from the start.
   * Message-IDs keep that from duplicating anything.
   */
  private loadCursor(mailbox: string, uidValidity: string): Cursor {
    const raw = this.db.getSetting(CURSOR_KEY);
    const saved = raw ? (JSON.parse(raw) as Cursor) : null;
    if (saved && saved.mailbox === mailbox && saved.uidValidity === uidValidity) return saved;
    return { mailbox, uidValidity, lastUid: 0 };
  }

  private saveCursor(cursor: Cursor): void {
    this.db.setSetting(CURSOR_KEY, JSON.stringify(cursor));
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
    if (payload.senderKey) {
      // A handshake. Once its sender is a contact it has done its job.
      if (contact) return;
      const aliasHeader = parsed.headers.get(ALIAS_HEADER);
      const receivedAlias = typeof aliasHeader === 'string' ? aliasHeader : null;
      if (this.db.insertPending(serializeWirePayload(payload), receivedAlias, messageId)) {
        this.notify({ type: 'pending' });
      }
      return;
    }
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
    // Not a contact yet: usually someone who accepted our invite while no
    // browser was open to process their handshake. Hold on to it.
    this.db.insertUnmatched(payload.from, serializeWirePayload(payload), messageId);
  }

  /** Direct SMTP send from the user's real address (non-relay conversations). */
  async sendDirect(opts: { to: string; payload: string; inReplyTo?: string }): Promise<void> {
    const cfg = this.config();
    if (!cfg) throw new Error('mailbox not configured');
    const transport = nodemailer.createTransport(smtpOptions(cfg));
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
