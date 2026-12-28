/**
 * End-to-end proof of the headline claim: two strangers on two separate
 * self-hosted mail servers exchange end-to-end encrypted messages through
 * disposable aliases, then rotate an alias without breaking the thread.
 *
 * This script plays BOTH users' browsers: identities live here, ciphertext
 * lives everywhere else. Run via ./run-e2e.sh (services must be up).
 */
import {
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
  RELAY_AUTH_HEADER,
} from '../../packages/core/dist/index.js';

const RELAY = 'http://localhost:18825';
const APP_ALICE = 'http://localhost:18791';
const APP_BOB = 'http://localhost:18792';

let failures = 0;
function assert(cond, label) {
  if (cond) {
    console.log(`  ✓ ${label}`);
  } else {
    failures++;
    console.error(`  ✗ FAIL: ${label}`);
  }
}

const cookies = new Map();

async function http(base, method, path, body) {
  const res = await fetch(base + path, {
    method,
    headers: {
      ...(cookies.has(base) ? { cookie: cookies.get(base) } : {}),
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const setCookie = res.headers.get('set-cookie');
  if (setCookie) cookies.set(base, setCookie.split(';')[0]);
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${base}${path} -> ${res.status}: ${text}`);
  return text ? JSON.parse(text) : null;
}

async function relayCall(identity, method, path, body) {
  const raw = body === undefined ? '' : JSON.stringify(body);
  const res = await fetch(RELAY + path, {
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

async function waitFor(label, fn, timeoutMs = 60000) {
  const start = Date.now();
  for (;;) {
    const result = await fn().catch(() => null);
    if (result) return result;
    if (Date.now() - start > timeoutMs) throw new Error(`Timed out waiting for: ${label}`);
    await new Promise((r) => setTimeout(r, 1500));
  }
}

async function waitUp(base, label) {
  await waitFor(`${label} up`, async () => {
    const res = await fetch(`${base}/api/state`).catch(() => null);
    return res?.ok ? true : null;
  });
  console.log(`  ✓ ${label} is up`);
}

console.log('— Booting —');
await waitUp(APP_ALICE, 'app-alice');
await waitUp(APP_BOB, 'app-bob');
await waitFor('relay up', async () => {
  const res = await fetch(`${RELAY}/healthz`).catch(() => null);
  return res?.ok ? true : null;
});
console.log('  ✓ relay is up');

console.log('— Onboarding both users —');
const alice = generateIdentity();
const bob = generateIdentity();

function mailbox(address, host) {
  return {
    address,
    imap: { host, port: 3143, secure: false, user: address, pass: 'pass' },
    smtp: { host, port: 3025, secure: false, user: address, pass: 'pass' },
    allowInsecure: true, // GreenMail speaks plaintext
  };
}

const aliceLock = lockIdentityWithLogin(alice, 'alice-pin');
const bobLock = lockIdentityWithLogin(bob, 'bob-pin');
const tested = await http(APP_ALICE, 'POST', '/api/test-mailbox', mailbox('alice@alice-server.test', 'mail-alice'));
assert(tested.imap.ok && tested.smtp.ok, 'connection test passes for a working mailbox');
const strict = await http(APP_ALICE, 'POST', '/api/test-mailbox', {
  ...mailbox('alice@alice-server.test', 'mail-alice'),
  allowInsecure: false,
});
assert(!strict.imap.ok && !strict.smtp.ok, 'an unencrypted mail server is refused by default');

await http(APP_ALICE, 'POST', '/api/setup', {
  profile: { name: 'Alice', defaultRelayUrl: RELAY },
  lockedIdentity: aliceLock.locked,
  loginKey: aliceLock.loginKey,
  mailbox: mailbox('alice@alice-server.test', 'mail-alice'),
});
await http(APP_BOB, 'POST', '/api/setup', {
  profile: { name: 'Bob', defaultRelayUrl: RELAY },
  lockedIdentity: bobLock.locked,
  loginKey: bobLock.loginKey,
  mailbox: mailbox('bob@bob-server.test', 'mail-bob'),
});
console.log('  ✓ both apps configured against their own mail servers');
const stranger = await fetch(`${APP_ALICE}/api/contacts`);
assert(stranger.status === 401, 'the app refuses requests without a login');
const takeover = await fetch(`${APP_ALICE}/api/setup`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: '{}',
});
assert(takeover.status === 409, 'setup cannot be run again');

console.log('— Alice creates an invite —');
const aliceAlias = (await relayCall(alice, 'POST', '/api/aliases', {
  destination: 'alice@alice-server.test',
})).json;
const invite = encodeInvite({
  v: 1,
  publicKey: alice.publicKey,
  address: aliceAlias.address,
  name: 'Alice',
});
assert(!invite.includes('alice-server'), 'invite leaks no real address or domain');

console.log('— Bob accepts the invite —');
const parsedInvite = decodeInvite(invite);
const bobAlias = (await relayCall(bob, 'POST', '/api/aliases', {
  destination: 'bob@bob-server.test',
})).json;
const bobContact = await http(APP_BOB, 'POST', '/api/contacts', {
  pubkey: parsedInvite.publicKey,
  name: parsedInvite.name,
  theirAddress: parsedInvite.address,
  ourAliasLocalpart: bobAlias.localpart,
  ourAliasAddress: bobAlias.address,
  relayUrl: RELAY,
});
const handshake = makeControlEnvelope({
  action: 'handshake',
  publicKey: bob.publicKey,
  name: 'Bob',
  address: bobAlias.address,
});
await relayCall(bob, 'POST', '/api/send', {
  fromLocalpart: bobAlias.localpart,
  to: parsedInvite.address,
  payload: serializeWirePayload(sealEnvelope(handshake, parsedInvite.publicKey, bob, { includeSenderKey: true })),
});

console.log('— Handshake travels: relay → alice mail server → alice app —');
const pendingItem = await waitFor('handshake to reach alice', async () => {
  await http(APP_ALICE, 'POST', '/api/sync');
  const { pending } = await http(APP_ALICE, 'GET', '/api/pending');
  return pending.length > 0 ? pending[0] : null;
});
const hsEnv = openEnvelope(pendingItem.payload, pendingItem.payload.senderKey, alice);
assert(hsEnv.type === 'control' && hsEnv.control.action === 'handshake', 'handshake decrypts for alice');
assert(hsEnv.control.publicKey === bob.publicKey, 'handshake carries bob\'s real key');
assert(pendingItem.receivedAlias === aliceAlias.address, 'app knows which alias received it');

// Alice's browser hasn't processed the handshake yet; Bob is already writing.
const early = makeTextEnvelope('sent before you knew me');
await relayCall(bob, 'POST', '/api/send', {
  fromLocalpart: bobAlias.localpart,
  to: parsedInvite.address,
  payload: serializeWirePayload(sealEnvelope(early, alice.publicKey, bob)),
});
await new Promise((r) => setTimeout(r, 2000));
await http(APP_ALICE, 'POST', '/api/sync');

const aliceContact = await http(APP_ALICE, 'POST', '/api/contacts', {
  pubkey: hsEnv.control.publicKey,
  name: hsEnv.control.name,
  theirAddress: hsEnv.control.address,
  ourAliasLocalpart: aliceAlias.localpart,
  ourAliasAddress: aliceAlias.address,
  relayUrl: RELAY,
});
await http(APP_ALICE, 'DELETE', `/api/pending/${pendingItem.id}`);
const first = (await http(APP_ALICE, 'GET', `/api/contacts/${aliceContact.id}/messages`)).messages;
assert(
  first.length === 1 && openEnvelope(first[0].payload, bob.publicKey, alice).body === early.body,
  'a message that arrived before the contact existed is kept',
);

console.log('— Alice → Bob, encrypted, via aliases —');
const msg1 = makeTextEnvelope('hey bob! only you can read this.');
await relayCall(alice, 'POST', '/api/send', {
  fromLocalpart: aliceAlias.localpart,
  to: bobAlias.address,
  payload: serializeWirePayload(sealEnvelope(msg1, bob.publicKey, alice)),
});
await http(APP_ALICE, 'POST', '/api/messages', {
  contactId: aliceContact.id,
  payloadSelf: serializeWirePayload(sealEnvelope(msg1, alice.publicKey, alice)),
});

const bobInbox = await waitFor('message to reach bob', async () => {
  await http(APP_BOB, 'POST', '/api/sync');
  const { messages } = await http(APP_BOB, 'GET', `/api/contacts/${bobContact.id}/messages`);
  return messages.some((m) => m.direction === 'in') ? messages : null;
});
const received = bobInbox.find((m) => m.direction === 'in');
assert(!JSON.stringify(received.payload).includes('only you can read'), 'stored payload is ciphertext');
const opened = openEnvelope(received.payload, alice.publicKey, bob);
assert(opened.type === 'text' && opened.body === msg1.body, 'bob decrypts alice\'s message');

console.log('— Bob → Alice reply —');
const msg2 = makeTextEnvelope('got it. replying through my own alias.');
await relayCall(bob, 'POST', '/api/send', {
  fromLocalpart: bobAlias.localpart,
  to: aliceAlias.address,
  payload: serializeWirePayload(sealEnvelope(msg2, alice.publicKey, bob)),
});
const aliceInbox = await waitFor('reply to reach alice', async () => {
  await http(APP_ALICE, 'POST', '/api/sync');
  const { messages } = await http(APP_ALICE, 'GET', `/api/contacts/${aliceContact.id}/messages`);
  return messages.filter((m) => m.direction === 'in').length > 1 ? messages : null;
});
const reply = aliceInbox.filter((m) => m.direction === 'in')[1];
assert(
  openEnvelope(reply.payload, bob.publicKey, alice).body === msg2.body,
  'alice decrypts bob\'s reply',
);

console.log('— Bob burns his alias and rotates —');
const bobAlias2 = (await relayCall(bob, 'POST', '/api/aliases', {
  destination: 'bob@bob-server.test',
})).json;
const rotate = makeControlEnvelope({ action: 'address-change', newAddress: bobAlias2.address });
await relayCall(bob, 'POST', '/api/send', {
  fromLocalpart: bobAlias2.localpart,
  to: aliceAlias.address,
  payload: serializeWirePayload(sealEnvelope(rotate, alice.publicKey, bob)),
});
await relayCall(bob, 'DELETE', `/api/aliases/${bobAlias.localpart}`);

const rotateMsg = await waitFor('rotation notice to reach alice', async () => {
  await http(APP_ALICE, 'POST', '/api/sync');
  const { messages } = await http(APP_ALICE, 'GET', `/api/contacts/${aliceContact.id}/messages`);
  for (const m of messages.filter((x) => x.direction === 'in')) {
    const env = openEnvelope(m.payload, bob.publicKey, alice);
    if (env.type === 'control' && env.control.action === 'address-change') return env;
  }
  return null;
});
assert(rotateMsg.control.newAddress === bobAlias2.address, 'alice learns bob\'s new alias (same key)');
await http(APP_ALICE, 'PATCH', `/api/contacts/${aliceContact.id}`, {
  theirAddress: rotateMsg.control.newAddress,
});

const dead = await relayCall(alice, 'POST', '/api/send', {
  fromLocalpart: aliceAlias.localpart,
  to: bobAlias.address,
  payload: 'x',
});
assert(dead.status >= 400, 'burned alias is really dead (send to it fails)');

const eve = generateIdentity();
const steal = await relayCall(eve, 'POST', '/api/send', {
  fromLocalpart: aliceAlias.localpart,
  to: bobAlias2.address,
  payload: 'x',
});
assert(steal.status === 403, "a stranger cannot send from alice's alias");

console.log('— Alice messages bob at the rotated alias —');
const msg3 = makeTextEnvelope('still works after the rotation!');
await relayCall(alice, 'POST', '/api/send', {
  fromLocalpart: aliceAlias.localpart,
  to: bobAlias2.address,
  payload: serializeWirePayload(sealEnvelope(msg3, bob.publicKey, alice)),
});
const afterRotate = await waitFor('post-rotation message to reach bob', async () => {
  await http(APP_BOB, 'POST', '/api/sync');
  const { messages } = await http(APP_BOB, 'GET', `/api/contacts/${bobContact.id}/messages`);
  const ins = messages.filter((m) => m.direction === 'in');
  for (const m of ins) {
    const env = openEnvelope(m.payload, alice.publicKey, bob);
    if (env.type === 'text' && env.body === msg3.body) return env;
  }
  return null;
});
assert(afterRotate.body === msg3.body, 'conversation survives the alias rotation');

console.log('');
if (failures > 0) {
  console.error(`E2E FAILED: ${failures} assertion(s) failed.`);
  process.exit(1);
}
console.log('E2E PASSED — two self-hosted servers, one relay, aliases only, ciphertext everywhere.');
