# Self-Hosting Guide

Two things can be hosted: **your app** (everyone runs one) and **a relay**
(anyone can run one for their community). You do *not* have to build a mail
server from scratch — the app speaks standard IMAP/SMTP to any mailbox.

## Everything in one folder

The [all-in-one download](../README.md#quick-start-one-folder-nothing-to-install)
contains the app, the relay and an HTTPS server. Fill in a domain and it hosts
all three on that one domain; leave it empty and it runs only your app. The
rest of this guide is for running the parts separately.

## Hosting your app

```bash
docker compose up -d        # then open http://localhost:8787
```

Only this computer can connect. Your identity, history and mailbox password
live in the `app-data` volume: back it up, and note that
`docker compose down -v` deletes it.

### Reaching it from anywhere (HTTPS)

Point a domain at the server, open ports 80 and 443, then:

```bash
echo "APP_DOMAIN=chat.example.com" > .env
docker compose -f docker-compose.yml -f docker-compose.https.yml up -d
docker compose logs app     # shows the setup code
```

Certificates are obtained and renewed automatically. First-time setup asks
for the setup code, so nobody else can claim your app before you do. The code
changes each time the app restarts, until setup is done.

### Without Docker

```bash
pnpm install && pnpm -r build
APP_DATA_DIR=/var/lib/enveloped node packages/app/dist/server/index.js
```

| Variable | Default | |
|---|---|---|
| `APP_PORT` | `8787` | |
| `APP_HOST` | `127.0.0.1` | Address to listen on. Use a reverse proxy with HTTPS for anything else. |
| `APP_DATA_DIR` | `./data` | |
| `APP_SETUP_CODE` | random unless on localhost | Printed at startup. `off` disables it. |
| `APP_TRUST_PROXY` | | `1` behind a reverse proxy that sets `X-Forwarded-*`. |
| `APP_ALLOW_INSECURE_MAIL` | | `1` accepts self-signed or missing encryption on your mail server. |

### Login

Your passphrase is also your login. The browser derives a separate login key
from it, so the server never sees the passphrase or anything that can open
your identity. Setup can only run once; to start over, delete the data
directory or volume, which destroys your identity and history.

### Upgrading from a version without login

- The next time you unlock, login is switched on. Do this soon after upgrading.
- Messages that older versions skipped are picked up again if they are still
  in your inbox.
- The app now listens on localhost only. Set `APP_HOST` if you relied on
  reaching it from other machines.
- Mail servers now need a valid certificate. If yours is self-signed, set
  `APP_ALLOW_INSECURE_MAIL=1`.
- The Docker image no longer runs as root. If you mounted a data volume, run
  once: `docker run --rm -u root -v YOUR_VOLUME:/data IMAGE chown -R node:node /data`

### Where messages arrive

**Built in** (the default) needs nothing: your relay holds your encrypted
messages until your app collects them, for up to 60 days.

**Your own email account** keeps messages in a mailbox you control instead:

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

You need a server with a public IP address, a domain for it, and ports 25, 80
and 443 open.

```bash
cd deploy/relay
echo "RELAY_DOMAIN=relay.example.net" > .env
docker compose run --rm relay node packages/relay/dist/setup-dns.js
docker compose up -d
```

`setup-dns` creates the relay's DKIM key, prints the exact DNS records to add,
and checks each of them, along with whether outgoing port 25 is open. Run it
again after changing DNS until everything has a ✓. If the relay was already
running when the key was created, restart it.

### DNS you need

| Record | Value | Why |
|---|---|---|
| `A/AAAA relay.example.net` | the relay host | where the relay is |
| matching **PTR** (reverse DNS) | `relay.example.net` | big providers drop mismatches; set it at your hosting provider |
| `MX relay.example.net` | `10 relay.example.net` | inbound alias mail |
| `TXT` SPF | `v=spf1 a -all` | authorizes the relay to send as its domain |
| `TXT env._domainkey` | your DKIM public key | signs outbound alias mail |
| `TXT _dmarc` | `v=DMARC1; p=quarantine` | completes the trust picture |

Many hosting providers block outgoing port 25 until you ask. These records are
the difference between "delivered" and "spam-foldered", so do all of them.

Anyone who can reach a relay can create aliases on it and send mail through
it. There are no accounts or sending limits yet, so share its address with
people you trust.

### Without Docker

```bash
export RELAY_DOMAIN=relay.example.net RELAY_DATA_DIR=/var/lib/enveloped-relay
node packages/relay/dist/setup-dns.js
RELAY_SMTP_PORT=25 node packages/relay/dist/index.js   # HTTP API on port 8825
```

Put a reverse proxy with HTTPS in front of port 8825.

### Delivery modes

- Default: direct-to-MX (the relay resolves recipients' MX records itself).
- `RELAY_SMTP_URL=smtp://127.0.0.1:25` — hand everything to a local MTA or
  provider smarthost instead. If the URL contains a password, the server must
  offer TLS with a valid certificate (`RELAY_ALLOW_INSECURE_SMTP=1` to override).
- `RELAY_ROUTES="alice.lan=smtp://10.0.0.5:25,…"` — pin domains to fixed
  endpoints for lab/private networks (see `deploy/e2e` for a working
  example).

### What a relay stores

In SQLite: alias → destination + owner public key, and for people using the
built-in mailbox, encrypted messages until they are collected (at most 60 days,
50 MB per person, 5 GB in all). Mail for everyone else streams through. Operators should still treat
the alias table as sensitive — it *is* the alias→mailbox mapping (see
THREAT-MODEL.md).

## The full local demo

```bash
deploy/e2e/run-e2e.sh
```

spins up two GreenMail mail servers ("two self-hosted strangers"), one
relay, and two app instances in Docker, then drives both sides through
invite → chat → burn-and-rotate and asserts everything, including that
stored mail is ciphertext and burned aliases go dead.
