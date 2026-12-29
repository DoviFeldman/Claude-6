import { randomBytes } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  generateIdentity,
  makeControlEnvelope,
  makeRelayAuthHeader,
  makeTextEnvelope,
  openEnvelope,
  pickupAddress,
  sealEnvelope,
  serializeWirePayload,
} from '@enveloped/core';
import Fastify, { type FastifyInstance } from 'fastify';
import { openAppDb, type AppDb } from '../src/server/db.js';
import { createAppServer } from '../src/server/api.js';
import { MailBridge } from '../src/server/mail.js';

let db: AppDb;
let app: FastifyInstance;
let bridge: MailBridge;
let events: string[];

const loginKey = randomBytes(32).toString('base64url');
const setupPayload = (publicKey = 'pk') => ({
  profile: { name: 'Alice', defaultRelayUrl: 'http://relay.test' },
  lockedIdentity: { v: 1, publicKey, kdf: 'argon2id', salt: 's', t: 1, m: 1, p: 1, nonce: 'n', ciphertext: 'c' },
  loginKey,
  mailbox: {
    address: 'alice@alice-server.test',
    imap: { host: '127.0.0.1', port: 1, secure: true, user: 'u', pass: 'p' },
    smtp: { host: '127.0.0.1', port: 1, secure: true, user: 'u', pass: 'p' },
  },
});
const cookieOf = (res: { headers: Record<string, unknown> }) =>
  String(res.headers['set-cookie']).split(';')[0];
async function setUp(): Promise<string> {
  const res = await app.inject({ method: 'POST', url: '/api/setup', payload: setupPayload() });
  expect(res.statusCode).toBe(200);
  return cookieOf(res);
}

beforeEach(() => {
  db = openAppDb(':memory:');
  events = [];
  bridge = new MailBridge(db, (e) => events.push(e.type), () => undefined);
  ({ app } = createAppServer({ db, publicDir: null, bridge }));
});

afterEach(async () => {
  await app.close();
  await bridge.stop();
  db.close();
});

function rawEmail(payload: string, opts?: { alias?: string; messageId?: string }): string {
  return [
    'From: forwarder@relay.test',
    'To: me@my-server.test',
    'Subject: Encrypted message',
    `Message-ID: <${opts?.messageId ?? 'mid-1'}@relay.test>`,
    'X-Enveloped: v1',
    ...(opts?.alias ? [`X-Enveloped-Alias: ${opts.alias}`] : []),
    '',
    payload,
  ].join('\r\n');
}

describe('app API', () => {
  it('reports unconfigured state, then configured after setup', async () => {
    let res = await app.inject({ method: 'GET', url: '/api/state' });
    expect(res.json().setup).toBe(false);

    res = await app.inject({
      method: 'POST',
      url: '/api/setup',
      payload: setupPayload(),
    });
    expect(res.statusCode).toBe(200);

    res = await app.inject({
      method: 'GET',
      url: '/api/state',
      headers: { cookie: cookieOf(res) },
    });
    const state = res.json();
    expect(state.setup).toBe(true);
    expect(state.mailboxAddress).toBe('alice@alice-server.test');
    // The mailbox password is never echoed back to the browser.
    expect(JSON.stringify(state)).not.toContain('"pass"');
  });

  it('creates contacts and stores/lists ciphertext messages', async () => {
    const headers = { cookie: await setUp() };
    const bob = generateIdentity();
    const create = await app.inject({
      headers,
      method: 'POST',
      url: '/api/contacts',
      payload: { pubkey: bob.publicKey, name: 'Bob', theirAddress: 'bob-alias@relay.test' },
    });
    expect(create.statusCode).toBe(200);
    const contact = create.json();
    expect(contact.fingerprint).toBeTruthy();

    const store = await app.inject({
      headers,
      method: 'POST',
      url: '/api/messages',
      payload: { contactId: contact.id, payloadSelf: '{"enveloped":1,"from":"x","data":"y"}' },
    });
    expect(store.statusCode).toBe(200);

    const list = await app.inject({
      headers,
      method: 'GET',
      url: `/api/contacts/${contact.id}/messages`,
    });
    const { messages } = list.json();
    expect(messages).toHaveLength(1);
    expect(messages[0].direction).toBe('out');
    expect(messages[0].payload.data).toBe('y');
  });
});

describe('access control', () => {
  it('refuses everything private without a session', async () => {
    await setUp();
    const routes: Array<['GET' | 'POST' | 'DELETE' | 'PATCH', string]> = [
      ['GET', '/api/contacts'],
      ['GET', '/%61pi/contacts'],
      ['POST', '/api/contacts'],
      ['PATCH', '/api/contacts/1'],
      ['GET', '/api/contacts/1/messages'],
      ['POST', '/api/messages'],
      ['POST', '/api/send-direct'],
      ['GET', '/api/pending'],
      ['DELETE', '/api/pending/1'],
      ['POST', '/api/sync'],
      ['POST', '/api/test-mailbox'],
      ['POST', '/api/discover-mailbox'],
      ['GET', '/api/events'],
    ];
    for (const [method, url] of routes) {
      expect((await app.inject({ method, url })).statusCode, `${method} ${url}`).toBe(401);
    }
    const state = (await app.inject({ method: 'GET', url: '/api/state' })).json();
    expect(state).toMatchObject({ setup: true, lockedIdentity: null, profile: null, mailboxAddress: null });
  });

  it('never lets setup run twice', async () => {
    await setUp();
    const before = db.getSetting('lockedIdentity');
    const again = await app.inject({
      method: 'POST',
      url: '/api/setup',
      payload: setupPayload('intruder'),
    });
    expect(again.statusCode).toBe(409);
    expect(db.getSetting('lockedIdentity')).toBe(before);
  });

  it('logs in with the right key only, and throttles guessing', async () => {
    await setUp();
    const login = (key: string) =>
      app.inject({ method: 'POST', url: '/api/login', payload: { loginKey: key } });
    const good = await login(loginKey);
    expect(good.statusCode).toBe(200);
    const contacts = await app.inject({
      method: 'GET',
      url: '/api/contacts',
      headers: { cookie: cookieOf(good) },
    });
    expect(contacts.statusCode).toBe(200);
    for (let i = 0; i < 10; i++) {
      expect((await login(randomBytes(32).toString('base64url'))).statusCode).toBe(401);
    }
    expect((await login(loginKey)).statusCode).toBe(429);
  });

  it('requires the setup code when one is configured', async () => {
    const guarded = createAppServer({ db, publicDir: null, bridge, setupCode: 'abc123' }).app;
    const attempt = (code?: string) =>
      guarded.inject({
        method: 'POST',
        url: '/api/setup',
        payload: setupPayload(),
        headers: code ? { 'x-setup-code': code } : {},
      });
    expect((await attempt()).statusCode).toBe(403);
    expect((await attempt('nope')).statusCode).toBe(403);
    expect(
      (await guarded.inject({ method: 'POST', url: '/api/test-mailbox', payload: {} })).statusCode,
    ).toBe(403);
    expect((await attempt('abc123')).statusCode).toBe(200);
    await guarded.close();
  });

  it('turns login on for installs that predate it, only for the key owner', async () => {
    const owner = generateIdentity();
    db.setSetting('lockedIdentity', JSON.stringify(setupPayload(owner.publicKey).lockedIdentity));
    db.setSetting('mailbox', JSON.stringify(setupPayload().mailbox));
    const login = (proof?: string) =>
      app.inject({ method: 'POST', url: '/api/login', payload: { loginKey, proof } });
    expect((await login()).statusCode).toBe(401);
    const forged = makeRelayAuthHeader(generateIdentity(), 'POST', '/api/login', loginKey);
    expect((await login(forged)).statusCode).toBe(401);
    const proof = makeRelayAuthHeader(owner, 'POST', '/api/login', loginKey);
    expect((await login(proof)).statusCode).toBe(200);
    expect((await login()).statusCode).toBe(200);
    const state = (await app.inject({ method: 'GET', url: '/api/state' })).json();
    expect(state).toMatchObject({ loginUpgrade: false, lockedIdentity: null });
  });
});

describe('built-in mailbox', () => {
  it('collects from the relay, stores, then acknowledges', async () => {
    const me = generateIdentity();
    const bob = generateIdentity();
    const contact = db.upsertContact({ pubkey: bob.publicKey, name: 'Bob', theirAddress: 'b@r.test' });
    const payload = serializeWirePayload(sealEnvelope(makeTextEnvelope('held'), me.publicKey, bob));
    const requests: Array<{ auth?: string; ack: number[] }> = [];
    const relay = Fastify();
    relay.post('/api/pickup', async (req) => {
      requests.push({ auth: req.headers.authorization, ack: (req.body as { ack: number[] }).ack });
      if (requests.length > 2) await new Promise((r) => setTimeout(r, 200));
      return { messages: requests.length === 1 ? [{ id: 7, alias: '', payload, messageId: 'x' }] : [] };
    });
    const relayUrl = await relay.listen({ port: 0, host: '127.0.0.1' });
    const res = await app.inject({
      method: 'POST',
      url: '/api/setup',
      payload: { ...setupPayload(), profile: { name: 'Me', defaultRelayUrl: relayUrl }, mailbox: null },
    });
    expect(res.statusCode).toBe(200);
    const state = await app.inject({ method: 'GET', url: '/api/state', headers: { cookie: cookieOf(res) } });
    const token = JSON.parse(db.getSetting('mailbox')!).pickup.token;
    expect(state.json().mailboxAddress).toBe(pickupAddress(token));
    expect(state.body).not.toContain(token);
    for (let i = 0; i < 50 && requests.length < 2; i++) await new Promise((r) => setTimeout(r, 20));
    expect(requests[0]).toEqual({ auth: `Bearer ${token}`, ack: [] });
    expect(requests[1].ack).toEqual([7]);
    expect(db.listMessages(contact.id)).toHaveLength(1);
    expect(bridge.getStatus().state).toBe('connected');
    await bridge.stop();
    await relay.close();
  });
});

describe('inbound ingest', () => {
  it('files a message from a known contact and dedupes by Message-ID', async () => {
    const me = generateIdentity();
    const bob = generateIdentity();
    const contact = db.upsertContact({
      pubkey: bob.publicKey,
      name: 'Bob',
      theirAddress: 'bob-alias@relay.test',
    });

    const env = makeTextEnvelope('hi from bob');
    const wire = serializeWirePayload(sealEnvelope(env, me.publicKey, bob));
    await bridge.ingest(rawEmail(wire));
    await bridge.ingest(rawEmail(wire)); // same Message-ID again

    const messages = db.listMessages(contact.id);
    expect(messages).toHaveLength(1);
    expect(messages[0].direction).toBe('in');
    expect(events).toEqual(['message']);

    // And the stored ciphertext actually opens to the original text.
    const opened = openEnvelope(JSON.parse(messages[0].payload), bob.publicKey, me);
    expect(opened.type === 'text' && opened.body).toBe('hi from bob');
  });

  it('files a handshake from an unknown sender as pending, with the receiving alias', async () => {
    const me = generateIdentity();
    const stranger = generateIdentity();
    const env = makeControlEnvelope({
      action: 'handshake',
      publicKey: stranger.publicKey,
      name: 'Carol',
      address: 'carol-alias@other-relay.test',
    });
    const wire = serializeWirePayload(
      sealEnvelope(env, me.publicKey, stranger, { includeSenderKey: true }),
    );
    await bridge.ingest(rawEmail(wire, { alias: 'amber-wren-1@relay.test', messageId: 'hs-1' }));

    const pending = db.listPending();
    expect(pending).toHaveLength(1);
    expect(pending[0].received_alias).toBe('amber-wren-1@relay.test');
    expect(events).toEqual(['pending']);
  });

  it('keeps messages that arrive before their sender is a contact', async () => {
    const me = generateIdentity();
    const bob = generateIdentity();
    const send = (body: string, messageId: string) =>
      bridge.ingest(
        rawEmail(serializeWirePayload(sealEnvelope(makeTextEnvelope(body), me.publicKey, bob)), {
          messageId,
        }),
      );
    await send('one', 'm1');
    await send('two', 'm2');
    await send('two', 'm2');

    const contact = db.upsertContact({
      pubkey: bob.publicKey,
      name: 'Bob',
      theirAddress: 'bob-alias@relay.test',
    });
    await send('three', 'm3');
    const bodies = db.listMessages(contact.id).map((m) => {
      const env = openEnvelope(JSON.parse(m.payload), bob.publicKey, me);
      return env.type === 'text' && env.body;
    });
    expect(bodies).toEqual(['one', 'two', 'three']);
  });

  it('does not file a handshake again once its sender is a contact', async () => {
    const me = generateIdentity();
    const bob = generateIdentity();
    const env = makeControlEnvelope({
      action: 'handshake',
      publicKey: bob.publicKey,
      name: 'Bob',
      address: 'b@relay.test',
    });
    const raw = rawEmail(
      serializeWirePayload(sealEnvelope(env, me.publicKey, bob, { includeSenderKey: true })),
    );
    await bridge.ingest(raw);
    const contact = db.upsertContact({ pubkey: bob.publicKey, name: 'Bob', theirAddress: 'b@relay.test' });
    db.deletePending(db.listPending()[0].id);
    await bridge.ingest(raw);
    expect(db.listMessages(contact.id)).toHaveLength(0);
    expect(db.listPending()).toHaveLength(0);
  });

  it('ignores ordinary email', async () => {
    await bridge.ingest(
      ['From: spammer@example.com', 'To: me@my-server.test', 'Subject: buy stuff', '', 'hello'].join(
        '\r\n',
      ),
    );
    expect(db.listPending()).toHaveLength(0);
    expect(events).toHaveLength(0);
  });
});
