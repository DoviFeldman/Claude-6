/**
 * `node packages/relay/dist/setup-dns.js`: creates the DKIM key if there is
 * none, prints the DNS records this relay needs, and checks each one. Run it
 * again after changing DNS. Exits 1 while anything is missing.
 */
import { mkdirSync } from 'node:fs';
import { connect } from 'node:net';
import { DEFAULT_SELECTOR, dkimPublicKey, ensureDkimKey } from './dkim.js';
import { checkDns, realLookup } from './dns.js';

const domain = process.env.RELAY_DOMAIN?.toLowerCase();
if (!domain) {
  console.error('RELAY_DOMAIN is required');
  process.exit(1);
}
const dataDir = process.env.RELAY_DATA_DIR ?? './data';
mkdirSync(dataDir, { recursive: true });
const key = process.env.DKIM_PRIVATE_KEY || ensureDkimKey(dataDir);
const selector = process.env.DKIM_SELECTOR || DEFAULT_SELECTOR;

/** Many VPS providers block outgoing port 25 until asked. */
function canReachPort25(): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host: 'gmail-smtp-in.l.google.com', port: 25, timeout: 6000 });
    const done = (ok: boolean) => {
      socket.destroy();
      resolve(ok);
    };
    socket.once('connect', () => done(true));
    socket.once('timeout', () => done(false));
    socket.once('error', () => done(false));
  });
}

console.log(`DNS records for ${domain}\n`);
const [records, port25] = await Promise.all([
  checkDns({ domain, selector, dkimPublicKey: dkimPublicKey(key) }, realLookup()).catch((err) => {
    console.error(`DNS lookup failed: ${err}`);
    process.exit(1);
  }),
  process.env.RELAY_SMTP_URL ? null : canReachPort25(),
]);

for (const r of records) {
  console.log(`${r.ok ? '✓' : '✗'} ${r.type}  ${r.name}${r.problem ? `  (${r.problem})` : ''}`);
  console.log(`    ${r.value}\n`);
}
if (records.some((r) => r.type === 'PTR' && !r.ok)) {
  console.log('PTR (reverse DNS) is set at your hosting provider, not your domain registrar.\n');
}
if (process.env.RELAY_SMTP_URL) {
  console.log('You send through a smarthost: add its include: or ip4: to the SPF record too.\n');
}
if (port25 !== null) {
  console.log(
    port25
      ? '✓ Outgoing port 25 is open\n'
      : '✗ Outgoing port 25 looks blocked. Ask your hosting provider to open it, or set RELAY_SMTP_URL.\n',
  );
}
const ready = records.every((r) => r.ok) && port25 !== false;
console.log(ready ? 'All set.' : 'Fix the lines marked ✗, then run this again. DNS changes can take a while.');
process.exit(ready ? 0 : 1);
