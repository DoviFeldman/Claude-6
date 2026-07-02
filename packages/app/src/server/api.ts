/**
 * The app backend's HTTP/WebSocket API, consumed only by its own web UI.
 *
 * Everything message-shaped that passes through here is ciphertext: the
 * browser seals envelopes before POSTing and opens them after GETing. The
 * backend's jobs are storage, the IMAP/SMTP bridge, and change notifications.
 */
import Fastify, { type FastifyInstance } from 'fastify';
import fastifyStatic from '@fastify/static';
import websocket from '@fastify/websocket';
import type { WebSocket } from 'ws';
import type { AppDb, ContactRow } from './db.js';
import { keyFingerprint } from '@enveloped/core';
import { MailBridge, type MailboxConfig } from './mail.js';

export interface AppServerConfig {
  db: AppDb;
  /** Absolute path to the built web UI, or null to skip static serving (tests). */
  publicDir: string | null;
  /** Injectable for tests; defaults to a real MailBridge. */
  bridge?: MailBridge;
}

function contactJson(c: ContactRow) {
  return {
    id: c.id,
    pubkey: c.pubkey,
    fingerprint: keyFingerprint(c.pubkey),
    name: c.name,
    theirAddress: c.their_address,
    ourAliasLocalpart: c.our_alias_localpart,
    ourAliasAddress: c.our_alias_address,
    relayUrl: c.relay_url,
    createdAt: c.created_at,
  };
}

export function createAppServer(config: AppServerConfig): {
  app: FastifyInstance;
  bridge: MailBridge;
} {
  const { db } = config;
  const app = Fastify({ logger: false });
  const sockets = new Set<WebSocket>();
  const broadcast = (event: { type: string }) => {
    const data = JSON.stringify(event);
    for (const ws of sockets) {
      if (ws.readyState === ws.OPEN) ws.send(data);
    }
  };
  const bridge = config.bridge ?? new MailBridge(db, broadcast);

  void app.register(websocket);
  void app.register(async (scope) => {
    scope.get('/api/events', { websocket: true }, (socket) => {
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
    });
  });

  app.get('/api/state', async () => {
    const locked = db.getSetting('lockedIdentity');
    const profile = db.getSetting('profile');
    const mailboxRaw = db.getSetting('mailbox');
    const mailbox = mailboxRaw ? (JSON.parse(mailboxRaw) as MailboxConfig) : null;
    return {
      setup: Boolean(locked && mailbox),
      lockedIdentity: locked ? JSON.parse(locked) : null,
      profile: profile ? JSON.parse(profile) : null,
      mailboxAddress: mailbox?.address ?? null,
    };
  });

  app.post('/api/setup', async (req, reply) => {
    const body = req.body as {
      profile?: { name?: unknown; defaultRelayUrl?: unknown };
      lockedIdentity?: unknown;
      mailbox?: unknown;
    };
    if (!body.lockedIdentity || !body.mailbox || typeof body.profile?.name !== 'string') {
      return reply.code(400).send({ error: 'profile.name, lockedIdentity, mailbox required' });
    }
    db.setSetting('profile', JSON.stringify(body.profile));
    db.setSetting('lockedIdentity', JSON.stringify(body.lockedIdentity));
    db.setSetting('mailbox', JSON.stringify(body.mailbox));
    await bridge.restart();
    return { ok: true };
  });

  app.get('/api/contacts', async () => ({
    contacts: db.listContacts().map(contactJson),
  }));

  app.post('/api/contacts', async (req, reply) => {
    const b = req.body as Record<string, unknown>;
    if (
      typeof b.pubkey !== 'string' ||
      typeof b.name !== 'string' ||
      typeof b.theirAddress !== 'string'
    ) {
      return reply.code(400).send({ error: 'pubkey, name, theirAddress required' });
    }
    const contact = db.upsertContact({
      pubkey: b.pubkey,
      name: b.name,
      theirAddress: b.theirAddress,
      ourAliasLocalpart: typeof b.ourAliasLocalpart === 'string' ? b.ourAliasLocalpart : null,
      ourAliasAddress: typeof b.ourAliasAddress === 'string' ? b.ourAliasAddress : null,
      relayUrl: typeof b.relayUrl === 'string' ? b.relayUrl : null,
    });
    broadcast({ type: 'contacts' });
    return contactJson(contact);
  });

  app.patch('/api/contacts/:id', async (req, reply) => {
    const id = Number((req.params as { id: string }).id);
    const b = req.body as Record<string, unknown>;
    const fields: Record<string, unknown> = {};
    for (const k of ['name', 'theirAddress', 'ourAliasLocalpart', 'ourAliasAddress', 'relayUrl']) {
      if (k in b) fields[k] = b[k];
    }
    if (!db.updateContact(id, fields)) {
      return reply.code(404).send({ error: 'contact not found or no fields' });
    }
    broadcast({ type: 'contacts' });
    const contact = db.getContact(id);
    return contact ? contactJson(contact) : reply.code(404).send({ error: 'contact not found' });
  });

  app.get('/api/contacts/:id/messages', async (req, reply) => {
    const id = Number((req.params as { id: string }).id);
    if (!db.getContact(id)) return reply.code(404).send({ error: 'contact not found' });
    return {
      messages: db.listMessages(id).map((m) => ({
        id: m.id,
        direction: m.direction,
        payload: JSON.parse(m.payload),
        createdAt: m.created_at,
      })),
    };
  });

  /** Store the self-encrypted copy of a message the browser already sent via a relay. */
  app.post('/api/messages', async (req, reply) => {
    const b = req.body as { contactId?: unknown; payloadSelf?: unknown };
    const contactId = Number(b.contactId);
    if (!db.getContact(contactId) || typeof b.payloadSelf !== 'string') {
      return reply.code(400).send({ error: 'contactId and payloadSelf required' });
    }
    db.insertMessage({ contactId, direction: 'out', payload: b.payloadSelf });
    broadcast({ type: 'message' });
    return { ok: true };
  });

  /** Fallback path: send from the real mailbox over SMTP (no relay involved). */
  app.post('/api/send-direct', async (req, reply) => {
    const b = req.body as { contactId?: unknown; payloadRecipient?: unknown; payloadSelf?: unknown };
    const contactId = Number(b.contactId);
    const contact = db.getContact(contactId);
    if (!contact || typeof b.payloadRecipient !== 'string' || typeof b.payloadSelf !== 'string') {
      return reply.code(400).send({ error: 'contactId, payloadRecipient, payloadSelf required' });
    }
    try {
      await bridge.sendDirect({ to: contact.their_address, payload: b.payloadRecipient });
    } catch (err) {
      return reply.code(502).send({ error: `send failed: ${err}` });
    }
    db.insertMessage({ contactId, direction: 'out', payload: b.payloadSelf });
    broadcast({ type: 'message' });
    return { ok: true };
  });

  app.get('/api/pending', async () => ({
    pending: db.listPending().map((p) => ({
      id: p.id,
      payload: JSON.parse(p.payload),
      receivedAlias: p.received_alias,
      createdAt: p.created_at,
    })),
  }));

  app.delete('/api/pending/:id', async (req, reply) => {
    const id = Number((req.params as { id: string }).id);
    if (!db.deletePending(id)) return reply.code(404).send({ error: 'not found' });
    return { ok: true };
  });

  /** Force an immediate mailbox sweep (used by tests and a UI refresh button). */
  app.post('/api/sync', async () => {
    await bridge.sweep();
    return { ok: true };
  });

  if (config.publicDir) {
    void app.register(fastifyStatic, { root: config.publicDir });
    app.setNotFoundHandler((req, reply) => {
      if (req.url.startsWith('/api/')) {
        void reply.code(404).send({ error: 'not found' });
      } else {
        void reply.sendFile('index.html');
      }
    });
  }

  return { app, bridge };
}
