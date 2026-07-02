/**
 * Relay entrypoint. Configuration via environment:
 *   RELAY_DOMAIN       (required) the public alias domain, e.g. relaymail.net
 *   RELAY_HTTP_PORT    HTTP API port (default 8825)
 *   RELAY_SMTP_PORT    inbound SMTP port (default 2525; 25 behind a proxy/NAT)
 *   RELAY_DATA_DIR     where the sqlite database lives (default ./data)
 *   RELAY_SMTP_URL     optional smarthost URL (smtp://host:port); if unset,
 *                      delivers directly to recipient MX servers
 *   DKIM_SELECTOR + DKIM_PRIVATE_KEY   optional DKIM signing
 */
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { openRelayDb } from './db.js';
import { directDeliver, routedDeliver, smarthostDeliver, type DkimConfig } from './deliver.js';
import { createRelayApp } from './relay.js';
import { createInboundServer } from './smtp.js';

const domain = process.env.RELAY_DOMAIN;
if (!domain) {
  console.error('RELAY_DOMAIN is required');
  process.exit(1);
}

const httpPort = Number(process.env.RELAY_HTTP_PORT ?? 8825);
const smtpPort = Number(process.env.RELAY_SMTP_PORT ?? 2525);
const dataDir = process.env.RELAY_DATA_DIR ?? './data';
mkdirSync(dataDir, { recursive: true });

const dkim: DkimConfig | undefined =
  process.env.DKIM_SELECTOR && process.env.DKIM_PRIVATE_KEY
    ? {
        domainName: domain,
        keySelector: process.env.DKIM_SELECTOR,
        privateKey: process.env.DKIM_PRIVATE_KEY,
      }
    : undefined;

const db = openRelayDb(join(dataDir, 'relay.sqlite'));
const baseDeliver = process.env.RELAY_SMTP_URL
  ? smarthostDeliver(process.env.RELAY_SMTP_URL, dkim)
  : directDeliver(dkim);
// RELAY_ROUTES pins specific recipient domains to fixed SMTP endpoints
// (lab networks, private federations); everything else uses baseDeliver.
const deliver = process.env.RELAY_ROUTES
  ? routedDeliver(process.env.RELAY_ROUTES, baseDeliver)
  : baseDeliver;

const app = createRelayApp({ domain, db, deliver });
const inbound = createInboundServer({ domain, db, deliver });

inbound.listen(smtpPort, () => {
  console.log(`[relay] inbound SMTP on :${smtpPort} for @${domain}`);
});
app
  .listen({ port: httpPort, host: '0.0.0.0' })
  .then(() => console.log(`[relay] HTTP API on :${httpPort}`))
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
