/**
 * Relay entrypoint. Configuration via environment:
 *   RELAY_DOMAIN       (required) the public alias domain, e.g. relaymail.net
 *   RELAY_HTTP_PORT    HTTP API port (default 8825)
 *   RELAY_HTTP_HOST    HTTP API address (default 0.0.0.0)
 *   RELAY_SMTP_PORT    inbound SMTP port (default 2525; 25 behind a proxy/NAT)
 *   RELAY_DATA_DIR     where the sqlite database lives (default ./data)
 *   RELAY_SMTP_URL     optional smarthost URL (smtp://host:port); if unset,
 *                      delivers directly to recipient MX servers
 *                      (a URL with a password requires verified TLS unless
 *                      RELAY_ALLOW_INSECURE_SMTP=1)
 *   DKIM_SELECTOR      default "env"
 *   DKIM_PRIVATE_KEY   PEM; default is dkim-private.pem in the data directory,
 *                      which setup-dns creates
 */
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { openRelayDb } from './db.js';
import { directDeliver, routedDeliver, smarthostDeliver, type DkimConfig } from './deliver.js';
import { DEFAULT_SELECTOR, loadDkimKey } from './dkim.js';
import { holdingDeliver } from './pickup.js';
import { createRelayApp } from './relay.js';
import { createInboundServer } from './smtp.js';

const domain = process.env.RELAY_DOMAIN?.toLowerCase();
if (!domain) {
  console.error('RELAY_DOMAIN is required');
  process.exit(1);
}

const httpPort = Number(process.env.RELAY_HTTP_PORT ?? 8825);
const smtpPort = Number(process.env.RELAY_SMTP_PORT ?? 2525);
const dataDir = process.env.RELAY_DATA_DIR ?? './data';
mkdirSync(dataDir, { recursive: true });

const dkimKey = process.env.DKIM_PRIVATE_KEY || loadDkimKey(dataDir);
const dkim: DkimConfig | undefined = dkimKey
  ? {
      domainName: domain,
      keySelector: process.env.DKIM_SELECTOR || DEFAULT_SELECTOR,
      privateKey: dkimKey,
    }
  : undefined;
if (!dkim) {
  console.warn('[relay] no DKIM key: mail will likely land in spam. Run setup-dns, then restart.');
}

const db = openRelayDb(join(dataDir, 'relay.sqlite'));
const baseDeliver = process.env.RELAY_SMTP_URL
  ? smarthostDeliver(process.env.RELAY_SMTP_URL, dkim)
  : directDeliver(dkim, domain);
// RELAY_ROUTES pins specific recipient domains to fixed SMTP endpoints
// (lab networks, private federations); everything else uses baseDeliver.
// Mail between two aliases on this relay loops straight back into our own
// inbound listener, without depending on public DNS or reaching ourselves
// from outside.
const deliver = holdingDeliver(
  db,
  routedDeliver(
    `${domain}=smtp://127.0.0.1:${smtpPort},${process.env.RELAY_ROUTES ?? ''}`,
    baseDeliver,
  ),
);

const app = createRelayApp({ domain, db, deliver });
const inbound = createInboundServer({ domain, db, deliver });

inbound.on('error', (err: NodeJS.ErrnoException) => {
  console.error(`[relay] SMTP error: ${err.message}`);
  // Can't listen: a relay that receives nothing is worse than one that stops.
  if (err.syscall === 'listen') process.exit(1);
});
inbound.listen(smtpPort, () => {
  console.log(`[relay] inbound SMTP on :${smtpPort} for @${domain}`);
});
app
  .listen({ port: httpPort, host: process.env.RELAY_HTTP_HOST ?? '0.0.0.0' })
  .then(() => console.log(`[relay] HTTP API on :${httpPort}`))
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    inbound.close();
    void app.close().finally(() => {
      db.close();
      process.exit(0);
    });
    setTimeout(() => process.exit(0), 3000).unref();
  });
}
