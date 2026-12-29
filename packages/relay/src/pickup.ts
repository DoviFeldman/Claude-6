/**
 * Pickup boxes: hold encrypted messages for apps that have no mailbox of
 * their own. One endpoint: acknowledge what you have stored, then wait for
 * more. See core/pickup for how boxes are addressed.
 */
import { EventEmitter } from 'node:events';
import type { FastifyInstance } from 'fastify';
import { PICKUP_DOMAIN, WIRE_HEADER, pickupBox } from '@enveloped/core';
import type { RelayDb } from './db.js';
import type { Deliver } from './deliver.js';

const WAIT_MS = 25_000;
const MAX_WAITING = 2000;
const arrivals = new EventEmitter().setMaxListeners(0);

/** Wrap a deliverer so mail for pickup boxes is held here instead of sent. */
export function holdingDeliver(db: RelayDb, next: Deliver): Deliver {
  return async (mail) => {
    const [box, domain] = mail.to.toLowerCase().split('@');
    if (domain !== PICKUP_DOMAIN) return next(mail);
    // Only our own encrypted messages: a box is not a general mailbox.
    if (!mail.headers?.[WIRE_HEADER]) return;
    const held = db.holdMessage(box, {
      alias: mail.headers['X-Enveloped-Alias'] ?? '',
      payload: mail.text,
      messageId: mail.messageId ?? null,
    });
    // The sender must hear about this rather than believe it arrived.
    if (!held) throw new Error('recipient has too many uncollected messages');
    arrivals.emit(box);
  };
}

export function registerPickup(app: FastifyInstance, db: RelayDb): void {
  let waiting = 0;
  app.post('/api/pickup', async (req, reply) => {
    const token = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(req.headers.authorization ?? '')?.[1];
    if (!token) return reply.code(401).send({ error: 'unauthorized' });
    const box = pickupBox(token);
    const { ack, wait } = (req.body ?? {}) as { ack?: unknown; wait?: unknown };
    if (Array.isArray(ack)) {
      for (const id of ack) if (Number.isInteger(id)) db.dropHeld(box, id as number);
    }
    let messages = db.listHeld(box);
    if (messages.length === 0 && wait !== false && waiting < MAX_WAITING) {
      waiting++;
      await new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(timer);
          arrivals.off(box, done);
          reply.raw.off('close', done);
          resolve();
        };
        const timer = setTimeout(done, WAIT_MS);
        arrivals.once(box, done);
        reply.raw.once('close', done);
      });
      waiting--;
      messages = db.listHeld(box);
    }
    return { messages };
  });
}
