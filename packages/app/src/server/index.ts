/**
 * App entrypoint. Configuration via environment:
 *   APP_PORT       HTTP port (default 8787)
 *   APP_HOST       address to listen on (default 127.0.0.1: this machine only)
 *   APP_DATA_DIR   sqlite location (default ./data)
 *   APP_SETUP_CODE code needed to run first-time setup. Default: none on
 *                  localhost, otherwise random and printed below. "off"
 *                  disables it (only when nobody else can reach the port).
 *   APP_TRUST_PROXY=1            behind a reverse proxy that sets X-Forwarded-*
 *   APP_DEFAULT_RELAY_URL        relay address to suggest during setup
 *   APP_PICKUP_URL               reach the relay here when collecting messages
 *   APP_ALLOW_INSECURE_MAIL=1    accept self-signed or missing mail server TLS
 */
import { randomBytes } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openAppDb } from './db.js';
import { createAppServer } from './api.js';

const port = Number(process.env.APP_PORT ?? 8787);
const host = process.env.APP_HOST ?? '127.0.0.1';
const dataDir = process.env.APP_DATA_DIR ?? './data';
mkdirSync(dataDir, { recursive: true });

const here = dirname(fileURLToPath(import.meta.url));
const db = openAppDb(join(dataDir, 'app.sqlite'));
const localOnly = ['127.0.0.1', '::1', 'localhost'].includes(host);

function pickSetupCode(): string | null {
  const given = process.env.APP_SETUP_CODE;
  if (given === 'off') return null;
  if (given) return given;
  return localOnly ? null : randomBytes(5).toString('hex');
}
const setupCode = pickSetupCode();

const { app, bridge } = createAppServer({
  db,
  publicDir: join(here, '..', 'public'),
  setupCode,
  trustProxy: process.env.APP_TRUST_PROXY === '1',
  defaultRelayUrl: process.env.APP_DEFAULT_RELAY_URL,
});

bridge.start();
app
  .listen({ port, host })
  .then(() => {
    console.log(`[app] listening on http://${host}:${port}`);
    if (setupCode && !db.getSetting('lockedIdentity')) {
      console.log(`[app] first-time setup code: ${setupCode}`);
    }
  })
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    void Promise.allSettled([bridge.stop(), app.close()]).then(() => {
      db.close();
      process.exit(0);
    });
    setTimeout(() => process.exit(0), 3000).unref();
  });
}
