/**
 * Runs two copies of a built folder as two separate servers, each with its own
 * domain, and has their owners chat. Every message crosses from one mail
 * server to the other over SMTP, and every request goes through HTTPS.
 *   node bundle/smoke.mjs path/to/enveloped
 */
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:https';
import { tmpdir } from 'node:os';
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
const work = mkdtempSync(join(tmpdir(), 'enveloped-'));
// Two servers on one machine: own ports, and a fixed route in place of DNS.
const servers = [
  { domain: 'one.localhost', base: 21000 },
  { domain: 'two.localhost', base: 22000 },
];
const children = servers.map((server, i) => {
  const { domain, base } = server;
  const other = servers[1 - i];
  server.dir = join(work, String(i));
  cpSync(folder, server.dir, { recursive: true });
  writeFileSync(join(server.dir, 'settings.txt'), `DOMAIN=${domain}\n`);
  const env = {
    // Nothing else on the PATH: the folder must not lean on installed tools.
    ...(windows
      ? { SystemRoot: process.env.SystemRoot, PATH: join(process.env.SystemRoot, 'System32'), CI: '1' }
      : { PATH: '/usr/bin:/bin' }),
    SMTP_PORT: String(base + 25),
    HTTP_PORT: String(base + 80),
    HTTPS_PORT: String(base + 443),
    APP_PORT: String(base + 87),
    RELAY_PORT: String(base + 88),
    RELAY_ROUTES: `${other.domain}=smtp://127.0.0.1:${other.base + 25}`,
  };
  const [cmd, args] = windows
    ? ['cmd', ['/c', join(server.dir, 'start.bat')]]
    : [join(server.dir, 'start.sh'), []];
  return spawn(cmd, args, { env, stdio: ['ignore', 'inherit', 'inherit'] });
});

/** HTTPS to one server, trusting only the certificate it made for itself. */
function call(server, method, path, { headers = {}, raw } = {}) {
  const ca = join(server.dir, 'data/caddy/pki/authorities/local/root.crt');
  if (!existsSync(ca)) return Promise.reject(new Error('no certificate yet'));
  return new Promise((ok, fail) => {
    const req = request(
      {
        host: '127.0.0.1',
        port: server.base + 443,
        servername: server.domain,
        ca: readFileSync(ca),
        method,
        path,
        headers: { host: server.domain, ...(raw ? { 'content-type': 'application/json' } : {}), ...headers },
      },
      (res) => {
        let text = '';
        res.on('data', (d) => (text += d));
        res.on('end', () =>
          res.statusCode === 200
            ? ok({ body: JSON.parse(text), headers: res.headers })
            : fail(new Error(`${method} ${path}: ${res.statusCode} ${text}`)),
        );
      },
    );
    req.on('error', fail);
    req.end(raw);
  });
}

async function until(label, fn) {
  for (let i = 0; i < 150; i++) {
    const r = await fn().catch(() => null);
    if (r) return r;
    await new Promise((r2) => setTimeout(r2, 200));
  }
  throw new Error(`Timed out: ${label}`);
}

async function person(name, server) {
  await until(`${server.domain} up`, async () => (await call(server, 'GET', '/healthz')).body.pickup);
  await until(`${server.domain} app up`, () => call(server, 'GET', '/api/state'));
  const id = generateIdentity();
  const { locked, loginKey } = lockIdentityWithLogin(id, 'pin');
  let cookie = '';
  const api = async (method, path, body, extra) => {
    const res = await call(server, method, path, { headers: { cookie, ...extra }, raw: body && JSON.stringify(body) });
    if (res.headers['set-cookie']) cookie = res.headers['set-cookie'][0].split(';')[0];
    return res.body;
  };
  const relay = async (path, body) => {
    const raw = JSON.stringify(body);
    return (await call(server, 'POST', path, { headers: { [RELAY_AUTH_HEADER]: makeRelayAuthHeader(id, 'POST', path, raw) }, raw })).body;
  };
  const { defaultRelayUrl } = await api('GET', '/api/state');
  assert.equal(defaultRelayUrl, `https://${server.domain}:${server.base + 443}`);
  const setup = { profile: { name, defaultRelayUrl }, lockedIdentity: locked, loginKey, mailbox: null };
  await assert.rejects(api('POST', '/api/setup', setup), /40[13]/, 'setup must need the code');
  const setupCode = readFileSync(join(server.dir, 'data/setup-code.txt'), 'utf8');
  await api('POST', '/api/setup', setup, { 'x-setup-code': setupCode });
  const { mailboxAddress } = await api('GET', '/api/state');
  const alias = await relay('/api/aliases', { destination: mailboxAddress });
  assert.ok(alias.address.endsWith(`@${server.domain}`));
  const send = (to, env, key, opts) =>
    relay('/api/send', { fromLocalpart: alias.localpart, to, payload: serializeWirePayload(sealEnvelope(env, key, id, opts)) });
  return { id, call: api, alias, send };
}

try {
  const [a, b] = [await person('Alice', servers[0]), await person('Bob', servers[1])];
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
    console.log(`  ✓ emailed to ${to.alias.address.split('@')[1]}, delivered and decrypted in ${Date.now() - start} ms`);
  }
  console.log('SMOKE TEST PASSED');
  process.exitCode = 0;
} catch (err) {
  console.error(err);
  process.exitCode = 1;
} finally {
  for (const child of children) {
    if (windows) spawnSync('taskkill', ['/pid', String(child.pid), '/t', '/f']);
    else child.kill();
  }
  await new Promise((r) => setTimeout(r, 3000));
  rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
}
