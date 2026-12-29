/**
 * Unpacks nothing, assumes nothing: starts a built folder the way a person
 * would (its start script, demo mode) and has the two people chat.
 *   node bundle/smoke.mjs path/to/enveloped
 */
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import {
  RELAY_AUTH_HEADER,
  generateIdentity,
  lockIdentityWithLogin,
  makeControlEnvelope,
  makeRelayAuthHeader,
  makeTextEnvelope,
  openEnvelope,
  sealEnvelope,
  serializeWirePayload,
} from '../packages/core/dist/index.js';

const folder = resolve(process.argv[2] ?? 'out/enveloped');
const windows = process.platform === 'win32';
const RELAY = 'http://127.0.0.1:8825';
// An empty PATH proves the folder doesn't lean on anything installed here.
const env = windows
  ? { SystemRoot: process.env.SystemRoot, PATH: join(process.env.SystemRoot, 'System32'), CI: '1' }
  : { PATH: '/usr/bin:/bin' };
const child = windows
  ? spawn('cmd', ['/c', join(folder, 'start.bat'), '--demo', '--no-open'], { env, stdio: ['ignore', 'inherit', 'inherit'] })
  : spawn(join(folder, 'start.sh'), ['--demo', '--no-open'], { env, stdio: ['ignore', 'inherit', 'inherit'] });

async function until(label, fn) {
  for (let i = 0; i < 150; i++) {
    const r = await fn().catch(() => null);
    if (r) return r;
    await new Promise((r2) => setTimeout(r2, 200));
  }
  throw new Error(`Timed out: ${label}`);
}

async function person(name, base) {
  await until(`${name} up`, async () => (await fetch(`${base}/healthz`)).ok);
  const id = generateIdentity();
  const { locked, loginKey } = lockIdentityWithLogin(id, 'pin');
  let cookie = '';
  const call = async (method, path, body) => {
    const res = await fetch(base + path, {
      method,
      headers: { cookie, ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body && JSON.stringify(body),
    });
    if (res.headers.get('set-cookie')) cookie = res.headers.get('set-cookie').split(';')[0];
    assert.ok(res.ok, `${method} ${path}: ${res.status}`);
    return res.json();
  };
  const relay = async (path, body) => {
    const raw = JSON.stringify(body);
    const res = await fetch(RELAY + path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', [RELAY_AUTH_HEADER]: makeRelayAuthHeader(id, 'POST', path, raw) },
      body: raw,
    });
    assert.ok(res.ok, `relay ${path}: ${res.status}`);
    return res.json();
  };
  assert.equal((await call('GET', '/api/state')).defaultRelayUrl, RELAY);
  await call('POST', '/api/setup', { profile: { name, defaultRelayUrl: RELAY }, lockedIdentity: locked, loginKey, mailbox: null });
  const { mailboxAddress } = await call('GET', '/api/state');
  const alias = await relay('/api/aliases', { destination: mailboxAddress });
  const send = (to, env, key, opts) =>
    relay('/api/send', { fromLocalpart: alias.localpart, to, payload: serializeWirePayload(sealEnvelope(env, key, id, opts)) });
  return { id, call, alias, send };
}

try {
  await until('relay up', async () => (await fetch(`${RELAY}/healthz`)).ok);
  const [a, b] = [await person('Alice', 'http://127.0.0.1:8787'), await person('Bob', 'http://127.0.0.1:8788')];
  const contact = (o) => ({ pubkey: o.id.publicKey, name: 'x', theirAddress: o.alias.address });
  const seenByB = await b.call('POST', '/api/contacts', contact(a));
  await b.send(
    a.alias.address,
    makeControlEnvelope({ action: 'handshake', publicKey: b.id.publicKey, name: 'Bob', address: b.alias.address }),
    a.id.publicKey,
    { includeSenderKey: true },
  );
  const [pending] = await until('handshake', async () => {
    const { pending: p } = await a.call('GET', '/api/pending');
    return p.length ? p : null;
  });
  assert.equal(pending.receivedAlias, a.alias.address);
  const seenByA = await a.call('POST', '/api/contacts', contact(b));
  for (const [from, to, at] of [[a, b, seenByB.id], [b, a, seenByA.id]]) {
    const text = makeTextEnvelope(`hello ${at} ${Math.random()}`);
    const start = Date.now();
    await from.send(to.alias.address, text, to.id.publicKey);
    const [m] = await until('message', async () => {
      const { messages } = await to.call('GET', `/api/contacts/${at}/messages`);
      return messages.length ? messages : null;
    });
    assert.equal(openEnvelope(m.payload, from.id.publicKey, to.id).body, text.body);
    console.log(`  ✓ delivered and decrypted in ${Date.now() - start} ms`);
  }
  console.log('SMOKE TEST PASSED');
  process.exitCode = 0;
} catch (err) {
  console.error(err);
  process.exitCode = 1;
} finally {
  if (windows) spawnSync('taskkill', ['/pid', String(child.pid), '/t', '/f']);
  else child.kill();
}
