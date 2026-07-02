import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  RELAY_AUTH_HEADER,
  WIRE_HEADER,
  generateIdentity,
  makeRelayAuthHeader,
  type Identity,
} from '@enveloped/core';
import type { FastifyInstance } from 'fastify';
import { openRelayDb, type RelayDb } from '../src/db.js';
import { createRelayApp } from '../src/relay.js';
import { forwardRawMessage } from '../src/smtp.js';
import type { OutboundMail } from '../src/deliver.js';

const DOMAIN = 'relay.test';

let db: RelayDb;
let app: FastifyInstance;
let sent: OutboundMail[];

beforeEach(() => {
  db = openRelayDb(':memory:');
  sent = [];
  app = createRelayApp({
    domain: DOMAIN,
    db,
    deliver: async (mail) => {
      sent.push(mail);
    },
  });
});

afterEach(async () => {
  await app.close();
  db.close();
});

function signedInject(
  identity: Identity,
  method: 'POST' | 'GET' | 'DELETE',
  path: string,
  body?: unknown,
) {
  const raw = body === undefined ? '' : JSON.stringify(body);
  const headers: Record<string, string> = {
    [RELAY_AUTH_HEADER]: makeRelayAuthHeader(identity, method, path, raw),
  };
  if (body !== undefined) headers['content-type'] = 'application/json';
  return app.inject({ method, url: path, headers, ...(body !== undefined ? { payload: raw } : {}) });
}

describe('alias API', () => {
  it('rejects unauthenticated requests', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/aliases',
      headers: { 'content-type': 'application/json' },
      payload: JSON.stringify({ destination: 'me@my-server.test' }),
    });
    expect(res.statusCode).toBe(401);
  });

  it('registers a random alias and lists it', async () => {
    const alice = generateIdentity();
    const res = await signedInject(alice, 'POST', '/api/aliases', {
      destination: 'alice@alice-server.test',
    });
    expect(res.statusCode).toBe(200);
    const { localpart, address } = res.json() as { localpart: string; address: string };
    expect(address).toBe(`${localpart}@${DOMAIN}`);
    expect(localpart).toMatch(/^[a-z]+-[a-z]+-\d{1,4}$/);

    const list = await signedInject(alice, 'GET', '/api/aliases');
    const { aliases } = list.json() as { aliases: Array<{ address: string; active: boolean }> };
    expect(aliases).toHaveLength(1);
    expect(aliases[0].address).toBe(address);
    expect(aliases[0].active).toBe(true);
  });

  it('refuses a destination on the relay domain itself', async () => {
    const alice = generateIdentity();
    const res = await signedInject(alice, 'POST', '/api/aliases', {
      destination: `me@${DOMAIN}`,
    });
    expect(res.statusCode).toBe(400);
  });

  it('only the owner can deactivate an alias', async () => {
    const alice = generateIdentity();
    const eve = generateIdentity();
    const res = await signedInject(alice, 'POST', '/api/aliases', {
      destination: 'alice@alice-server.test',
      localpart: 'amber-wren-1',
    });
    expect(res.statusCode).toBe(200);

    const evil = await signedInject(eve, 'DELETE', '/api/aliases/amber-wren-1');
    expect(evil.statusCode).toBe(404);
    expect(db.getAlias('amber-wren-1')?.active).toBe(1);

    const ok = await signedInject(alice, 'DELETE', '/api/aliases/amber-wren-1');
    expect(ok.statusCode).toBe(200);
    expect(db.getAlias('amber-wren-1')?.active).toBe(0);
  });
});

describe('outbound send', () => {
  it('sends from an owned alias with no trace of the real sender', async () => {
    const alice = generateIdentity();
    await signedInject(alice, 'POST', '/api/aliases', {
      destination: 'alice@alice-server.test',
      localpart: 'amber-wren-1',
    });
    const res = await signedInject(alice, 'POST', '/api/send', {
      fromLocalpart: 'amber-wren-1',
      to: 'bob-alias@other-relay.test',
      payload: '{"enveloped":1,"from":"fp","data":"ciphertext"}',
    });
    expect(res.statusCode).toBe(200);
    expect(sent).toHaveLength(1);
    expect(sent[0].from).toBe(`amber-wren-1@${DOMAIN}`);
    expect(sent[0].to).toBe('bob-alias@other-relay.test');
    expect(JSON.stringify(sent[0])).not.toContain('alice@alice-server.test');
    expect(sent[0].headers?.[WIRE_HEADER]).toBe('v1');
  });

  it("refuses to send from someone else's alias", async () => {
    const alice = generateIdentity();
    const eve = generateIdentity();
    await signedInject(alice, 'POST', '/api/aliases', {
      destination: 'alice@alice-server.test',
      localpart: 'amber-wren-1',
    });
    const res = await signedInject(eve, 'POST', '/api/send', {
      fromLocalpart: 'amber-wren-1',
      to: 'x@y.test',
      payload: 'p',
    });
    expect(res.statusCode).toBe(403);
    expect(sent).toHaveLength(0);
  });

  it('refuses to send from a deactivated (burned) alias', async () => {
    const alice = generateIdentity();
    await signedInject(alice, 'POST', '/api/aliases', {
      destination: 'alice@alice-server.test',
      localpart: 'amber-wren-1',
    });
    await signedInject(alice, 'DELETE', '/api/aliases/amber-wren-1');
    const res = await signedInject(alice, 'POST', '/api/send', {
      fromLocalpart: 'amber-wren-1',
      to: 'x@y.test',
      payload: 'p',
    });
    expect(res.statusCode).toBe(403);
  });
});

describe('inbound forwarding', () => {
  const raw = [
    'From: someone-alias@other-relay.test',
    'To: amber-wren-1@relay.test',
    'Subject: Encrypted message',
    'Message-ID: <abc@other-relay.test>',
    'X-Enveloped: v1',
    'Received: from secret-origin.example (10.0.0.1)',
    '',
    '{"enveloped":1,"from":"fp","data":"ciphertext"}',
  ].join('\r\n');

  it('forwards to the alias destination, rebuilt from our domain', async () => {
    const alice = generateIdentity();
    db.createAlias('amber-wren-1', 'alice@alice-server.test', alice.publicKey);
    await forwardRawMessage(raw, ['amber-wren-1'], {
      domain: DOMAIN,
      db,
      deliver: async (m) => {
        sent.push(m);
      },
    });
    expect(sent).toHaveLength(1);
    expect(sent[0].to).toBe('alice@alice-server.test');
    expect(sent[0].from).toBe(`forwarder@${DOMAIN}`);
    expect(sent[0].text.trim()).toBe('{"enveloped":1,"from":"fp","data":"ciphertext"}');
    expect(sent[0].headers?.[WIRE_HEADER]).toBe('v1');
    expect(sent[0].messageId).toBe('<abc@other-relay.test>');
    expect(JSON.stringify(sent[0])).not.toContain('secret-origin');
  });

  it('drops mail for burned aliases', async () => {
    const alice = generateIdentity();
    db.createAlias('amber-wren-1', 'alice@alice-server.test', alice.publicKey);
    db.deactivateAlias('amber-wren-1', alice.publicKey);
    await forwardRawMessage(raw, ['amber-wren-1'], {
      domain: DOMAIN,
      db,
      deliver: async (m) => {
        sent.push(m);
      },
    });
    expect(sent).toHaveLength(0);
  });
});
