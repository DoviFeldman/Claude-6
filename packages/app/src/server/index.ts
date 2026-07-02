/**
 * App entrypoint. Configuration via environment:
 *   APP_PORT       HTTP port (default 8787)
 *   APP_DATA_DIR   sqlite location (default ./data)
 *
 * Serve this only to yourself: bind it to localhost, a VPN, or put it
 * behind your reverse proxy's auth. It is a single-user application.
 */
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openAppDb } from './db.js';
import { createAppServer } from './api.js';

const port = Number(process.env.APP_PORT ?? 8787);
const dataDir = process.env.APP_DATA_DIR ?? './data';
mkdirSync(dataDir, { recursive: true });

const here = dirname(fileURLToPath(import.meta.url));
const db = openAppDb(join(dataDir, 'app.sqlite'));
const { app, bridge } = createAppServer({ db, publicDir: join(here, '..', 'public') });

bridge.start();
app
  .listen({ port, host: '0.0.0.0' })
  .then(() => console.log(`[app] listening on :${port}`))
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
