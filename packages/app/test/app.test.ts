import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  generateIdentity,
  makeControlEnvelope,
  makeTextEnvelope,
  openEnvelope,
  sealEnvelope,
  serializeWirePayload,
} from '@enveloped/core';
import type { FastifyInstance } from 'fastify';
import { openAppDb, type AppDb } from '../src/server/db.js';
import { createAppServer } from '../src/server/api.js';
import { MailBridge } from '../src/server/mail.js';

let db: AppDb;
let app: FastifyInstance;
let bridge: MailBridge;
let events: string[];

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
      payload: {
        profile: { name: 'Alice', defaultRelayUrl: 'http://relay.test' },
        lockedIdentity: { v: 1, publicKey: 'pk' },
        mailbox: {
          address: 'alice@alice-server.test',
          imap: { host: 'h', port: 993, secure: true, user: 'u', pass: 'p' },
          smtp: { host: 'h', port: 465, secure: true, user: 'u', pass: 'p' },
        },
      },
    });
    expect(res.statusCode).toBe(200);

    res = await app.inject({ method: 'GET', url: '/api/state' });
    const state = res.json();
    expect(state.setup).toBe(true);
    expect(state.mailboxAddress).toBe('alice@alice-server.test');
    // The mailbox password is never echoed back to the browser.
    expect(JSON.stringify(state)).not.toContain('"pass"');
  });

  it('creates contacts and stores/lists ciphertext messages', async () => {
    const bob = generateIdentity();
    const create = await app.inject({
      method: 'POST',
      url: '/api/contacts',
      payload: { pubkey: bob.publicKey, name: 'Bob', theirAddress: 'bob-alias@relay.test' },
    });
    expect(create.statusCode).toBe(200);
    const contact = create.json();
    expect(contact.fingerprint).toBeTruthy();

    const store = await app.inject({
      method: 'POST',
      url: '/api/messages',
      payload: { contactId: contact.id, payloadSelf: '{"enveloped":1,"from":"x","data":"y"}' },
    });
    expect(store.statusCode).toBe(200);

    const list = await app.inject({ method: 'GET', url: `/api/contacts/${contact.id}/messages` });
    const { messages } = list.json();
    expect(messages).toHaveLength(1);
    expect(messages[0].direction).toBe('out');
    expect(messages[0].payload.data).toBe('y');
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
