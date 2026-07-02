# Self-Hosting Guide

Two things can be hosted: **your app** (everyone runs one) and **a relay**
(anyone can run one for their community). You do *not* have to build a mail
server from scratch — the app speaks standard IMAP/SMTP to any mailbox.

## Hosting your app

The app is single-user. Its backend holds your mailbox credentials and your
ciphertext history, so treat it like your mailbox: bind it to localhost/VPN
or put it behind your reverse proxy's auth. HTTPS is required in practice
(browser crypto + clipboard need a secure context).

```bash
pnpm install && pnpm -r build
APP_PORT=8787 APP_DATA_DIR=/var/lib/enveloped node packages/app/dist/server/index.js
```

Point the onboarding wizard at your mailbox:

- Any existing self-hosted server works: Maddy (simple, single binary),
  Mailcow, Mailu, Postfix+Dovecot. So does a hosted mailbox — it only ever
  sees ciphertext, though self-hosting is the point of the exercise.
- The app needs IMAP (to watch for messages) and SMTP submission (only used
  for rare non-relay conversations).

Your mail server's usual deliverability rules apply to *it*, not to
Enveloped: your server mostly just *receives* forwarded mail from relays.
Almost all of your *sending* happens through relays, under their domains.

## Hosting a relay

A relay is a small service on a **neutral domain** — one that isn't "you".
Run it for your friends, your community, your readers. The more people share
a relay domain, the less any single alias says about anyone.

```bash
RELAY_DOMAIN=relay.example.net \
RELAY_HTTP_PORT=8825 \
RELAY_SMTP_PORT=25 \
RELAY_DATA_DIR=/var/lib/enveloped-relay \
DKIM_SELECTOR=env DKIM_PRIVATE_KEY="$(cat dkim-private.pem)" \
node packages/relay/dist/index.js
```

### DNS you need

| Record | Value | Why |
|---|---|---|
| `MX relay.example.net` | the relay host | inbound alias mail |
| `A/AAAA` + matching **rDNS/PTR** | the relay host | big providers drop mismatches |
| `TXT` SPF: `v=spf1 a -all` | | authorizes the relay to send as its domain |
| `TXT env._domainkey` | your DKIM public key | signs outbound alias mail |
| `TXT _dmarc`: `v=DMARC1; p=quarantine` | | completes the trust picture |

Generate a DKIM key with `openssl genrsa -out dkim-private.pem 2048` and
publish the public half. Port 25 outbound must be open (many VPSes block it
until asked). These four records are the difference between "delivered" and
"spam-foldered" — do all of them.

### Delivery modes

- Default: direct-to-MX (the relay resolves recipients' MX records itself).
- `RELAY_SMTP_URL=smtp://127.0.0.1:25` — hand everything to a local MTA or
  provider smarthost instead.
- `RELAY_ROUTES="alice.lan=smtp://10.0.0.5:25,…"` — pin domains to fixed
  endpoints for lab/private networks (see `deploy/e2e` for a working
  example).

### What a relay stores

One SQLite table: alias → destination + owner public key. No message
content is ever stored; mail streams through. Operators should still treat
the alias table as sensitive — it *is* the alias→mailbox mapping (see
THREAT-MODEL.md).

## Docker

`deploy/Dockerfile` builds the whole workspace; run
`node packages/relay/dist/index.js` or `node packages/app/dist/server/index.js`
as the container command (see `deploy/e2e/docker-compose.yml` for a complete
wired-together example with two mail servers and a relay).

## The full local demo

```bash
deploy/e2e/run-e2e.sh
```

spins up two GreenMail mail servers ("two self-hosted strangers"), one
relay, and two app instances in Docker, then drives both sides through
invite → chat → burn-and-rotate and asserts everything, including that
stored mail is ciphertext and burned aliases go dead.
