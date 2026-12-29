/**
 * The relay's HTTP API: alias registration and outbound sending.
 *
 * Authorization is keypair-based (no accounts): every request carries a
 * signed X-Enveloped-Auth header (see @enveloped/core relayauth). An alias
 * belongs to the public key that registered it, and only that key can send
 * from it or deactivate it.
 */
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import cors from '@fastify/cors';
import {
  RELAY_AUTH_HEADER,
  WIRE_HEADER,
  WIRE_HEADER_VALUE,
  WIRE_SUBJECT,
  randomAliasLocalPart,
  verifyRelayAuthHeader,
  type RelayAuth,
} from '@enveloped/core';
import type { RelayDb } from './db.js';
import type { Deliver } from './deliver.js';
import { registerPickup } from './pickup.js';

export interface RelayConfig {
  domain: string;
  db: RelayDb;
  deliver: Deliver;
}

const LOCALPART_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

interface RawBodyRequest extends FastifyRequest {
  rawBody?: string;
}

async function authenticate(req: RawBodyRequest): Promise<RelayAuth | null> {
  const header = req.headers[RELAY_AUTH_HEADER];
  if (typeof header !== 'string') return null;
  const path = req.url.split('?')[0];
  return verifyRelayAuthHeader(header, req.method, path, req.rawBody ?? '');
}

export function createRelayApp(config: RelayConfig): FastifyInstance {
  const { domain, db, deliver } = config;
  const app = Fastify({ logger: false });

  // The Enveloped app calls this API straight from the browser (that's where
  // the signing key lives), so cross-origin requests are the normal case.
  // Auth is per-request signatures, not cookies, so a permissive origin is safe.
  void app.register(cors, {
    origin: true,
    allowedHeaders: ['content-type', RELAY_AUTH_HEADER],
    methods: ['GET', 'POST', 'DELETE'],
  });

  // Keep the exact raw body around: signatures are made over the raw string.
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (req, body, done) => {
    (req as unknown as RawBodyRequest).rawBody = body as string;
    if (body === '' || body === undefined) {
      done(null, {});
      return;
    }
    try {
      done(null, JSON.parse(body as string));
    } catch (err) {
      done(err as Error);
    }
  });

  app.get('/healthz', async () => ({ ok: true, domain, pickup: true }));

  registerPickup(app, db);

  app.post('/api/aliases', async (req, reply) => {
    const auth = await authenticate(req as RawBodyRequest);
    if (!auth) return reply.code(401).send({ error: 'unauthorized' });
    const body = req.body as { destination?: unknown; localpart?: unknown };
    const destination = typeof body.destination === 'string' ? body.destination.toLowerCase() : '';
    if (!EMAIL_RE.test(destination)) {
      return reply.code(400).send({ error: 'invalid destination' });
    }
    if (destination.endsWith(`@${domain}`)) {
      return reply.code(400).send({ error: 'destination cannot be on the relay domain' });
    }

    if (body.localpart !== undefined) {
      const localpart = String(body.localpart).toLowerCase();
      if (!LOCALPART_RE.test(localpart)) {
        return reply.code(400).send({ error: 'invalid localpart' });
      }
      if (!db.createAlias(localpart, destination, auth.publicKey)) {
        return reply.code(409).send({ error: 'alias already taken' });
      }
      return { localpart, address: `${localpart}@${domain}` };
    }

    for (let attempt = 0; attempt < 10; attempt++) {
      const localpart = randomAliasLocalPart();
      if (db.createAlias(localpart, destination, auth.publicKey)) {
        return { localpart, address: `${localpart}@${domain}` };
      }
    }
    return reply.code(503).send({ error: 'could not allocate alias' });
  });

  app.get('/api/aliases', async (req, reply) => {
    const auth = await authenticate(req as RawBodyRequest);
    if (!auth) return reply.code(401).send({ error: 'unauthorized' });
    return {
      aliases: db.listAliases(auth.publicKey).map((a) => ({
        localpart: a.localpart,
        address: `${a.localpart}@${domain}`,
        destination: a.destination,
        active: a.active === 1,
        createdAt: a.created_at,
      })),
    };
  });

  app.delete('/api/aliases/:localpart', async (req, reply) => {
    const auth = await authenticate(req as RawBodyRequest);
    if (!auth) return reply.code(401).send({ error: 'unauthorized' });
    const { localpart } = req.params as { localpart: string };
    if (!db.deactivateAlias(localpart.toLowerCase(), auth.publicKey)) {
      return reply.code(404).send({ error: 'alias not found' });
    }
    return { ok: true };
  });

  /**
   * Outbound sending as an alias. The relay builds a fresh MIME message —
   * the sender's real address, server, and headers never appear anywhere in
   * what leaves here. Payload is opaque ciphertext to us.
   */
  app.post('/api/send', async (req, reply) => {
    const auth = await authenticate(req as RawBodyRequest);
    if (!auth) return reply.code(401).send({ error: 'unauthorized' });
    const body = req.body as {
      fromLocalpart?: unknown;
      to?: unknown;
      payload?: unknown;
      messageId?: unknown;
      inReplyTo?: unknown;
      references?: unknown;
    };
    const fromLocalpart = typeof body.fromLocalpart === 'string' ? body.fromLocalpart.toLowerCase() : '';
    const to = typeof body.to === 'string' ? body.to.toLowerCase() : '';
    const payload = typeof body.payload === 'string' ? body.payload : '';
    if (!fromLocalpart || !EMAIL_RE.test(to) || !payload) {
      return reply.code(400).send({ error: 'fromLocalpart, to, payload required' });
    }
    const alias = db.getAlias(fromLocalpart);
    if (!alias || alias.active !== 1 || alias.owner_pubkey !== auth.publicKey) {
      return reply.code(403).send({ error: 'not your alias' });
    }
    try {
      await deliver({
        from: `${fromLocalpart}@${domain}`,
        to,
        subject: WIRE_SUBJECT,
        text: payload,
        headers: { [WIRE_HEADER]: WIRE_HEADER_VALUE },
        ...(typeof body.messageId === 'string' ? { messageId: body.messageId } : {}),
        ...(typeof body.inReplyTo === 'string' ? { inReplyTo: body.inReplyTo } : {}),
        ...(typeof body.references === 'string' ? { references: body.references } : {}),
      });
    } catch (err) {
      req.log?.error?.(err);
      return reply.code(502).send({ error: 'delivery failed' });
    }
    return { ok: true };
  });

  return app;
}
