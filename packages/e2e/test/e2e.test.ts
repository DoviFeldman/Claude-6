/**
 * End-to-end, in-process: Alice and Bob each have their own "self-hosted
 * mail server" (a real SMTP listener), their own app instance, and share one
 * alias relay. Every hop between components is a real SMTP or HTTP exchange
 * over localhost sockets; this test plays the two browsers, which is where
 * all keys live and all encryption happens.
 *
 * The only shortcut vs. production: instead of the app polling its mailbox
 * over IMAP, each mail server hands received raw messages straight to that
 * app's bridge parser — the identical code path a fetched message takes.
 * (deploy/e2e has the full-fidelity docker version with real IMAP.)
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SMTPServer } from 'smtp-server';
import type { AddressInfo } from 'node:net';
import {
  RELAY_AUTH_HEADER,
  decodeInvite,
  encodeInvite,
  generateIdentity,
  lockIdentityWithLogin,
  makeControlEnvelope,
  makeRelayAuthHeader,
  makeTextEnvelope,
  openEnvelope,
  sealEnvelope,
  serializeWirePayload,
  type Identity,
  type WirePayload,
} from '@enveloped/core';
import { openRelayDb } from '@enveloped/relay/db';
import { createRelayApp } from '@enveloped/relay/relay';
import { createInboundServer } from '@enveloped/relay/smtp';
import { routedDeliver } from '@enveloped/relay/deliver';
import { openAppDb, type AppDb } from '@enveloped/app/db';
import { createAppServer } from '@enveloped/app/api';
import { MailBridge } from '@enveloped/app/mail';

const RELAY_DOMAIN = 'relay.test';

/** A MailBridge that never opens IMAP; messages are pushed in by the mail server. */
class PushBridge extends MailBridge {
  override start(): void {}
  override async sweep(): Promise<void> {}
}

interface Person {
  name: string;
  identity: Identity;
  realAddress: string;
  db: AppDb;
  appUrl: string;
  bridge: PushBridge;
  cookie: string;
}

function listen(server: SMTPServer): Promise<number> {
  return new Promise((resolve) => {
    const s = server.listen(0, '127.0.0.1', () => {
      resolve((s.address() as AddressInfo).port);
    });
  });
}

/** A person's "self-hosted mail server": accepts SMTP, pushes to their app bridge. */
function personalMailServer(getBridge: () => PushBridge): SMTPServer {
  return new SMTPServer({
    disabledCommands: ['AUTH', 'STARTTLS'],
    onData(stream, _session, callback) {
      const chunks: Buffer[] = [];
      stream.on('data', (c: Buffer) => chunks.push(c));
      stream.on('end', () => {
        getBridge()
          .ingest(Buffer.concat(chunks))
          .then(() => callback())
          .catch((err) => callback(err as Error));
      });
    },
  });
}

const cleanup: Array<() => Promise<void> | void> = [];
let relayUrl: string;
let alice: Person;
let bob: Person;

async function relayCall(
  identity: Identity,
  method: 'GET' | 'POST' | 'DELETE',
  path: string,
  body?: unknown,
): Promise<{ status: number; json: any }> {
  const raw = body === undefined ? '' : JSON.stringify(body);
  const res = await fetch(relayUrl + path, {
    method,
    headers: {
      [RELAY_AUTH_HEADER]: makeRelayAuthHeader(identity, method, path, raw),
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    body: body === undefined ? undefined : raw,
  });
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : null };
}

async function appCall(person: Person, method: string, path: string, body?: unknown): Promise<any> {
  const res = await fetch(person.appUrl + path, {
    method,
    headers: {
      cookie: person.cookie,
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) throw new Error(`${method} ${path} -> ${res.status}: ${await res.text()}`);
  return res.json();
}

async function eventually<T>(label: string, fn: () => Promise<T | null>): Promise<T> {
  for (let i = 0; i < 40; i++) {
    const r = await fn().catch(() => null);
    if (r) return r;
    await new Promise((res) => setTimeout(res, 100));
  }
  throw new Error(`Timed out: ${label}`);
}

beforeAll(async () => {
  // Two personal mail servers.
  const bridges: Record<string, PushBridge> = {};
  const mailAlice = personalMailServer(() => bridges.alice);
  const mailBob = personalMailServer(() => bridges.bob);
  const alicePort = await listen(mailAlice);
  const bobPort = await listen(mailBob);
  cleanup.push(() => new Promise((r) => mailAlice.close(() => r())));
  cleanup.push(() => new Promise((r) => mailBob.close(() => r())));

  // The relay, with static routes standing in for MX lookups. Mail to the
  // relay's own domain loops back into its inbound listener (that's how two
  // users of the same relay reach each other).
  const relayDb = openRelayDb(':memory:');
  cleanup.push(() => relayDb.close());
  let relaySmtpPort = 0;
  const deliver = routedDeliver(
    [
      `alice-server.test=smtp://127.0.0.1:${alicePort}`,
      `bob-server.test=smtp://127.0.0.1:${bobPort}`,
    ].join(','),
    async (mail) => {
      // relay.test route resolved lazily: the port only exists after listen.
      const { smarthostDeliver } = await import('@enveloped/relay/deliver');
      await smarthostDeliver(`smtp://127.0.0.1:${relaySmtpPort}`)(mail);
    },
  );
  const relayApp = createRelayApp({ domain: RELAY_DOMAIN, db: relayDb, deliver });
  const relayInbound = createInboundServer({ domain: RELAY_DOMAIN, db: relayDb, deliver });
  relaySmtpPort = await listen(relayInbound);
  relayUrl = await relayApp.listen({ port: 0, host: '127.0.0.1' });
  cleanup.push(() => relayApp.close());
  cleanup.push(() => new Promise((r) => relayInbound.close(() => r())));

  // Two app instances.
  async function makePerson(name: string, realAddress: string): Promise<Person> {
    const db = openAppDb(':memory:');
    const bridge = new PushBridge(db, () => undefined, () => undefined);
    const { app } = createAppServer({ db, publicDir: null, bridge });
    const appUrl = await app.listen({ port: 0, host: '127.0.0.1' });
    cleanup.push(() => app.close());
    cleanup.push(() => db.close());
    const identity = generateIdentity();
    return { name, identity, realAddress, db, appUrl, bridge, cookie: '' };
  }
  alice = await makePerson('Alice', 'alice@alice-server.test');
  bob = await makePerson('Bob', 'bob@bob-server.test');
  bridges.alice = alice.bridge;
  bridges.bob = bob.bridge;

  // Contacts/pending land via bridge.ingest inside the SMTP handlers.
  for (const p of [alice, bob]) {
    const { locked, loginKey } = lockIdentityWithLogin(p.identity, 'pin');
    const server = { host: 'unused', port: 1, secure: false, user: '', pass: '' };
    const res = await fetch(`${p.appUrl}/api/setup`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        profile: { name: p.name, defaultRelayUrl: relayUrl },
        lockedIdentity: locked,
        loginKey,
        mailbox: { address: p.realAddress, imap: server, smtp: server },
      }),
    });
    expect(res.status).toBe(200);
    p.cookie = res.headers.get('set-cookie')!.split(';')[0];
  }
}, 30000);

afterAll(async () => {
  for (const fn of cleanup.reverse()) await fn();
});

describe('two self-hosted users, one relay', () => {
  let aliceAlias: { localpart: string; address: string };
  let bobAlias: { localpart: string; address: string };
  let bobAlias2: { localpart: string; address: string };
  let aliceContactId: number;
  let bobContactId: number;

  it('alice creates an invite that leaks nothing about her server', async () => {
    const res = await relayCall(alice.identity, 'POST', '/api/aliases', {
      destination: alice.realAddress,
    });
    expect(res.status).toBe(200);
    aliceAlias = res.json;
    const invite = encodeInvite({
      v: 1,
      publicKey: alice.identity.publicKey,
      address: aliceAlias.address,
      name: 'Alice',
    });
    expect(invite).not.toContain('alice-server');
    expect(decodeInvite(invite)?.address).toBe(aliceAlias.address);
  });

  it('bob accepts: handshake crosses relay + alice\'s mail server, encrypted', async () => {
    bobAlias = (
      await relayCall(bob.identity, 'POST', '/api/aliases', { destination: bob.realAddress })
    ).json;
    const contact = await appCall(bob, 'POST', '/api/contacts', {
      pubkey: alice.identity.publicKey,
      name: 'Alice',
      theirAddress: aliceAlias.address,
      ourAliasLocalpart: bobAlias.localpart,
      ourAliasAddress: bobAlias.address,
      relayUrl,
    });
    bobContactId = contact.id;

    const handshake = makeControlEnvelope({
      action: 'handshake',
      publicKey: bob.identity.publicKey,
      name: 'Bob',
      address: bobAlias.address,
    });
    const sendRes = await relayCall(bob.identity, 'POST', '/api/send', {
      fromLocalpart: bobAlias.localpart,
      to: aliceAlias.address,
      payload: serializeWirePayload(
        sealEnvelope(handshake, alice.identity.publicKey, bob.identity, { includeSenderKey: true }),
      ),
    });
    expect(sendRes.status).toBe(200);

    const pending = await eventually('handshake reaches alice', async () => {
      const { pending } = await appCall(alice, 'GET', '/api/pending');
      return pending.length > 0 ? pending[0] : null;
    });
    const payload = pending.payload as WirePayload;
    expect(payload.senderKey).toBe(bob.identity.publicKey);
    expect(pending.receivedAlias).toBe(aliceAlias.address);

    const env = openEnvelope(payload, payload.senderKey!, alice.identity);
    if (env.type !== 'control' || env.control.action !== 'handshake') throw new Error('bad handshake');
    expect(env.control.address).toBe(bobAlias.address);

    const aliceContact = await appCall(alice, 'POST', '/api/contacts', {
      pubkey: env.control.publicKey,
      name: env.control.name,
      theirAddress: env.control.address,
      ourAliasLocalpart: aliceAlias.localpart,
      ourAliasAddress: aliceAlias.address,
      relayUrl,
    });
    aliceContactId = aliceContact.id;
    await appCall(alice, 'DELETE', `/api/pending/${pending.id}`);
  });

  it('messages flow both ways through aliases and decrypt only for the right person', async () => {
    const msg = makeTextEnvelope('hey bob! only you can read this.');
    await relayCall(alice.identity, 'POST', '/api/send', {
      fromLocalpart: aliceAlias.localpart,
      to: bobAlias.address,
      payload: serializeWirePayload(sealEnvelope(msg, bob.identity.publicKey, alice.identity)),
    });

    const inbound = await eventually('message reaches bob', async () => {
      const { messages } = await appCall(bob, 'GET', `/api/contacts/${bobContactId}/messages`);
      const m = messages.find((x: { direction: string }) => x.direction === 'in');
      return m ?? null;
    });
    // What bob's server stored is ciphertext…
    expect(JSON.stringify(inbound.payload)).not.toContain('only you can read');
    // …but bob's key opens it.
    const opened = openEnvelope(inbound.payload, alice.identity.publicKey, bob.identity);
    expect(opened.type === 'text' && opened.body).toBe(msg.body);
    // A third party's key does not.
    const eve = generateIdentity();
    expect(() => openEnvelope(inbound.payload, alice.identity.publicKey, eve)).toThrow();

    const replyEnv = makeTextEnvelope('replying through my own alias');
    await relayCall(bob.identity, 'POST', '/api/send', {
      fromLocalpart: bobAlias.localpart,
      to: aliceAlias.address,
      payload: serializeWirePayload(sealEnvelope(replyEnv, alice.identity.publicKey, bob.identity)),
    });
    const reply = await eventually('reply reaches alice', async () => {
      const { messages } = await appCall(alice, 'GET', `/api/contacts/${aliceContactId}/messages`);
      return messages.find((x: { direction: string }) => x.direction === 'in') ?? null;
    });
    expect(
      openEnvelope(reply.payload, bob.identity.publicKey, alice.identity).type === 'text' &&
        (openEnvelope(reply.payload, bob.identity.publicKey, alice.identity) as { body?: string })
          .body,
    ).toBe(replyEnv.body);
  });

  it('bob burns his alias, rotates, and the conversation survives', async () => {
    bobAlias2 = (
      await relayCall(bob.identity, 'POST', '/api/aliases', { destination: bob.realAddress })
    ).json;
    const rotate = makeControlEnvelope({ action: 'address-change', newAddress: bobAlias2.address });
    await relayCall(bob.identity, 'POST', '/api/send', {
      fromLocalpart: bobAlias2.localpart,
      to: aliceAlias.address,
      payload: serializeWirePayload(sealEnvelope(rotate, alice.identity.publicKey, bob.identity)),
    });
    expect((await relayCall(bob.identity, 'DELETE', `/api/aliases/${bobAlias.localpart}`)).status).toBe(200);

    const notice = await eventually('rotation notice reaches alice', async () => {
      const { messages } = await appCall(alice, 'GET', `/api/contacts/${aliceContactId}/messages`);
      for (const m of messages.filter((x: { direction: string }) => x.direction === 'in')) {
        const env = openEnvelope(m.payload, bob.identity.publicKey, alice.identity);
        if (env.type === 'control' && env.control.action === 'address-change') return env.control;
      }
      return null;
    });
    expect(notice.newAddress).toBe(bobAlias2.address);
    await appCall(alice, 'PATCH', `/api/contacts/${aliceContactId}`, {
      theirAddress: notice.newAddress,
    });

    // The burned alias is dead for delivery…
    const dead = await relayCall(alice.identity, 'POST', '/api/send', {
      fromLocalpart: aliceAlias.localpart,
      to: bobAlias.address,
      payload: '{"enveloped":1,"from":"x","data":"y"}',
    });
    expect(dead.status).toBeGreaterThanOrEqual(400);
    // …and nobody else can ever send from alice's alias.
    const eve = generateIdentity();
    const steal = await relayCall(eve, 'POST', '/api/send', {
      fromLocalpart: aliceAlias.localpart,
      to: bobAlias2.address,
      payload: '{"enveloped":1,"from":"x","data":"y"}',
    });
    expect(steal.status).toBe(403);

    const after = makeTextEnvelope('still works after the rotation!');
    await relayCall(alice.identity, 'POST', '/api/send', {
      fromLocalpart: aliceAlias.localpart,
      to: bobAlias2.address,
      payload: serializeWirePayload(sealEnvelope(after, bob.identity.publicKey, alice.identity)),
    });
    const got = await eventually('post-rotation message reaches bob', async () => {
      const { messages } = await appCall(bob, 'GET', `/api/contacts/${bobContactId}/messages`);
      for (const m of messages.filter((x: { direction: string }) => x.direction === 'in')) {
        const env = openEnvelope(m.payload, alice.identity.publicKey, bob.identity);
        if (env.type === 'text' && env.body === after.body) return env;
      }
      return null;
    });
    expect(got.body).toBe(after.body);
  });
});
