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
import { randomBytes } from 'node:crypto';
import { keyFingerprint, pickupAddress } from '@enveloped/core';
import { MailBridge, type DeliveryConfig, type MailboxConfig } from './mail.js';
import { Auth, isLoginKey } from './auth.js';
import { testMailbox } from './connection.js';
import { discoverMailbox } from './discover.js';

export interface AppServerConfig {
  db: AppDb;
  /** Absolute path to the built web UI, or null to skip static serving (tests). */
  publicDir: string | null;
  /** Injectable for tests; defaults to a real MailBridge. */
  bridge?: MailBridge;
  /** One-time code required to run setup, or null when only this machine can reach us. */
  setupCode?: string | null;
  /** Trust X-Forwarded-* from the reverse proxy in front of us. */
  trustProxy?: boolean;
  /** Relay address to suggest during setup. */
  defaultRelayUrl?: string;
}

/** Reachable without a session. Everything else under /api/ needs one. */
const PUBLIC_ROUTES = new Set(['/api/state', '/api/setup', '/api/login']);
/** Used by the wizard: setup code before setup, session afterwards. */
const WIZARD_ROUTES = new Set(['/api/test-mailbox', '/api/discover-mailbox']);

function isServer(x: unknown): boolean {
  const s = x as Record<string, unknown> | null | undefined;
  return (
    typeof s === 'object' &&
    s !== null &&
    typeof s.host === 'string' &&
    s.host !== '' &&
    Number.isInteger(s.port) &&
    (s.port as number) > 0 &&
    (s.port as number) < 65536 &&
    typeof s.secure === 'boolean' &&
    typeof s.user === 'string' &&
    typeof s.pass === 'string'
  );
}

function isMailbox(x: unknown): x is MailboxConfig {
  const m = x as Record<string, unknown> | null | undefined;
  return (
    typeof m === 'object' &&
    m !== null &&
    typeof m.address === 'string' &&
    m.address.includes('@') &&
    isServer(m.imap) &&
    isServer(m.smtp)
  );
}

function isLockedIdentity(x: unknown): boolean {
  const l = x as Record<string, unknown> | null | undefined;
  return (
    typeof l === 'object' &&
    l !== null &&
    ['publicKey', 'salt', 'nonce', 'ciphertext'].every((k) => typeof l[k] === 'string') &&
    ['t', 'm', 'p'].every((k) => typeof l[k] === 'number')
  );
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
  const app = Fastify({ logger: false, trustProxy: config.trustProxy ?? false });
  const auth = new Auth(db, config.setupCode ?? null);
  const sockets = new Set<WebSocket>();
  const broadcast = (event: { type: string }) => {
    const data = JSON.stringify(event);
    for (const ws of sockets) {
      if (ws.readyState === ws.OPEN) ws.send(data);
    }
  };
  const bridge = config.bridge ?? new MailBridge(db, broadcast);

  // Match on the route pattern, not the raw URL, so encoded paths can't slip by.
  app.addHook('onRequest', async (req, reply) => {
    const route = req.routeOptions.url ?? '';
    if (!route.startsWith('/api/') || PUBLIC_ROUTES.has(route)) return;
    if (auth.isAuthenticated(req)) return;
    if (WIZARD_ROUTES.has(route) && !auth.isSetUp()) {
      if (auth.isThrottled(req.ip)) return reply.code(429).send({ error: 'too many attempts' });
      if (auth.checkSetupCode(req.headers['x-setup-code'])) return;
      auth.recordFailure(req.ip);
      return reply.code(403).send({ error: 'wrong setup code' });
    }
    return reply.code(401).send({ error: 'not logged in' });
  });

  void app.register(websocket);
  void app.register(async (scope) => {
    scope.get('/api/events', { websocket: true }, (socket) => {
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
    });
  });

  app.get('/healthz', async () => ({ ok: true }));

  app.get('/api/state', async (req) => {
    const setup = auth.isSetUp();
    const authenticated = auth.isAuthenticated(req);
    const locked = db.getSetting('lockedIdentity');
    const lockedIdentity = locked ? JSON.parse(locked) : null;
    if (!authenticated) {
      const loginUpgrade = auth.needsLoginUpgrade();
      return {
        setup,
        authenticated,
        setupCodeRequired: !setup && auth.setupCodeRequired,
        loginUpgrade,
        defaultRelayUrl: setup ? null : (config.defaultRelayUrl ?? null),
        kdf: lockedIdentity && {
          salt: lockedIdentity.salt,
          t: lockedIdentity.t,
          m: lockedIdentity.m,
          p: lockedIdentity.p,
        },
        // Only an install that has never had login still needs this up front.
        lockedIdentity: loginUpgrade ? lockedIdentity : null,
        profile: null,
        mailboxAddress: null,
        mail: null,
      };
    }
    const profile = db.getSetting('profile');
    const mailboxRaw = db.getSetting('mailbox');
    return {
      setup,
      authenticated,
      setupCodeRequired: false,
      loginUpgrade: false,
      kdf: null,
      lockedIdentity,
      profile: profile ? JSON.parse(profile) : null,
      mailboxAddress: mailboxRaw ? (JSON.parse(mailboxRaw) as DeliveryConfig).address : null,
      mail: bridge.getStatus(),
    };
  });

  app.post('/api/setup', async (req, reply) => {
    // Never overwrite an identity: doing so would destroy the only copy.
    if (auth.isSetUp()) return reply.code(409).send({ error: 'already set up' });
    if (auth.isThrottled(req.ip)) return reply.code(429).send({ error: 'too many attempts' });
    if (!auth.checkSetupCode(req.headers['x-setup-code'])) {
      auth.recordFailure(req.ip);
      return reply.code(403).send({ error: 'wrong setup code' });
    }
    const body = (req.body ?? {}) as {
      profile?: { name?: unknown; defaultRelayUrl?: unknown };
      lockedIdentity?: unknown;
      loginKey?: unknown;
      mailbox?: unknown;
    };
    if (
      typeof body.profile?.name !== 'string' ||
      !isLockedIdentity(body.lockedIdentity) ||
      !isLoginKey(body.loginKey) ||
      !(body.mailbox === null || isMailbox(body.mailbox))
    ) {
      return reply
        .code(400)
        .send({ error: 'profile.name, lockedIdentity, loginKey, mailbox required' });
    }
    // No mailbox given: have the relay hold our messages instead.
    let delivery: DeliveryConfig;
    if (body.mailbox) {
      delivery = body.mailbox;
    } else {
      const relayUrl = body.profile.defaultRelayUrl;
      if (typeof relayUrl !== 'string' || !/^https?:\/\//.test(relayUrl)) {
        return reply.code(400).send({ error: 'relay URL required' });
      }
      const token = randomBytes(32).toString('base64url');
      delivery = { address: pickupAddress(token), pickup: { relayUrl, token } };
    }
    db.setSetting('profile', JSON.stringify(body.profile));
    db.setSetting('mailbox', JSON.stringify(delivery));
    auth.enableLogin(body.loginKey);
    // Last, because this is what marks the instance as set up.
    db.setSetting('lockedIdentity', JSON.stringify(body.lockedIdentity));
    auth.startSession(req, reply);
    await bridge.restart();
    return { ok: true };
  });

  app.post('/api/login', async (req, reply) => {
    if (auth.isThrottled(req.ip)) return reply.code(429).send({ error: 'too many attempts' });
    const body = (req.body ?? {}) as { loginKey?: unknown; proof?: unknown };
    if (!isLoginKey(body.loginKey) || !auth.checkLogin(body.loginKey, body.proof)) {
      auth.recordFailure(req.ip);
      return reply.code(401).send({ error: 'wrong passphrase' });
    }
    auth.startSession(req, reply);
    return { ok: true };
  });

  /** Try the given mailbox settings without saving them. */
  app.post('/api/test-mailbox', async (req, reply) => {
    if (!isMailbox(req.body)) return reply.code(400).send({ error: 'complete mailbox required' });
    return testMailbox(req.body);
  });

  app.post('/api/discover-mailbox', async (req) => {
    const { address } = (req.body ?? {}) as { address?: unknown };
    return { settings: typeof address === 'string' ? await discoverMailbox(address) : null };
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
