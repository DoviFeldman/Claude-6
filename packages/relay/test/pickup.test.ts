import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { WIRE_HEADER, pickupAddress, pickupBox } from '@enveloped/core';
import { openRelayDb, type RelayDb } from '../src/db.js';
import type { OutboundMail } from '../src/deliver.js';
import { holdingDeliver } from '../src/pickup.js';
import { createRelayApp } from '../src/relay.js';
import { forwardRawMessage } from '../src/smtp.js';

const token = 'a'.repeat(43);
const other = 'b'.repeat(43);
let db: RelayDb;
let app: FastifyInstance;
let mailed: OutboundMail[];
let deliver: (m: OutboundMail) => Promise<void>;

beforeEach(() => {
  db = openRelayDb(':memory:');
  mailed = [];
  deliver = holdingDeliver(db, async (m) => void mailed.push(m));
  app = createRelayApp({ domain: 'relay.test', db, deliver });
});
afterEach(async () => {
  await app.close();
  db.close();
});

const mail = (text: string, headers: Record<string, string> = { [WIRE_HEADER]: 'v1' }) =>
  deliver({ from: 'f@relay.test', to: pickupAddress(token), subject: 's', text, headers });
const collect = (t: string, ack: number[] = []) =>
  app.inject({ method: 'POST', url: '/api/pickup', headers: { authorization: `Bearer ${t}` }, payload: { ack } });

describe('pickup boxes', () => {
  it('holds mail sent to an alias until it is acknowledged', async () => {
    db.createAlias('amber-1', pickupAddress(token), 'pk');
    const raw = 'Message-ID: <m1@x.test>\r\nX-Enveloped: v1\r\n\r\ncipher';
    await forwardRawMessage(raw, ['amber-1'], { domain: 'relay.test', db, deliver });
    expect(mailed).toEqual([]);
    const { messages } = (await collect(token)).json();
    expect(messages).toMatchObject([
      { alias: 'amber-1@relay.test', payload: 'cipher', messageId: '<m1@x.test>' },
    ]);
    // Not acknowledged, e.g. the app crashed: offered again.
    expect((await collect(token)).json().messages).toHaveLength(1);
    await mail('second');
    const after = (await collect(token, [messages[0].id])).json().messages;
    expect(after.map((m: { payload: string }) => m.payload)).toEqual(['second']);
  });

  it('answers a waiting app as soon as something arrives', async () => {
    const waiting = collect(token);
    await new Promise((r) => setTimeout(r, 50));
    const start = Date.now();
    await mail('now');
    expect((await waiting).json().messages).toHaveLength(1);
    expect(Date.now() - start).toBeLessThan(1000);
  });

  it('keeps boxes private to their token', async () => {
    await mail('secret');
    const { id } = db.listHeld(pickupBox(token))[0];
    db.holdMessage(pickupBox(other), { alias: '', payload: 'theirs', messageId: null });
    expect((await collect(other, [id])).json().messages).toMatchObject([{ payload: 'theirs' }]);
    expect(db.listHeld(pickupBox(token))).toHaveLength(1);
    expect((await collect('short')).statusCode).toBe(401);
    expect((await app.inject({ method: 'POST', url: '/api/pickup' })).statusCode).toBe(401);
  });

  it('drops ordinary mail, refuses overfull boxes, and mails everyone else', async () => {
    await mail('spam', {});
    expect(db.listHeld(pickupBox(token))).toHaveLength(0);
    const big = 'x'.repeat(30 * 1024 * 1024);
    await mail(big);
    await expect(mail(big)).rejects.toThrow(/uncollected/);
    await deliver({ from: 'f@r', to: 'me@mail.test', subject: 's', text: 't' });
    expect(mailed).toHaveLength(1);
  });
});
