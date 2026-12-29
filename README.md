# Enveloped

**End-to-end encrypted messaging that travels over email — with disposable aliases so no address ties to your identity. Self-hosted, chat UI, no email UI in sight.**

Two people, each running their own mail server, chat through a modern messaging interface. Every message is encrypted in the browser before it ever becomes an email; every conversation runs through disposable aliases on a neutral relay domain, never your own. Burn an alias any time — your contacts' apps follow you to the new one automatically, because your identity is your key, not your address.

```
Alice's browser ──(encrypts)──> Alice's relay alias ──SMTP──> Bob's relay alias ──> Bob's mailbox
     🔑 keys live here                 amber-wren-42@relay.net              (stores only ciphertext)
```

## Why email underneath?

Email is the only messaging substrate that is truly federated, self-hostable, and won't disappear when a company does. Enveloped uses it strictly as a dumb pipe: mail servers see ciphertext and aliases, nothing else. The chat experience — conversations, bubbles, invites — lives entirely in the app.

## The pieces

| Package | What it is |
|---|---|
| `packages/core` | The protocol: Ed25519 identities, XChaCha20-Poly1305 message sealing, envelopes, invite links, passphrase-locked keys. Pure TypeScript, same code in Node and browsers. |
| `packages/app` | Your self-hosted client: a small backend that bridges your own IMAP/SMTP mailbox, and a chat web UI where all encryption happens. |
| `packages/relay` | The alias service: small, self-hostable, runs on a neutral domain. Forwards inbound mail for aliases, sends outbound mail *as* the alias, so your real address and server never appear. No accounts — aliases are owned by keys. |

## How the privacy works (honestly)

- **Content**: encrypted browser-to-browser with keys derived from each person's identity keypair. Mail servers, relay operators, and network observers see ciphertext.
- **Identity**: contacts know you by your public key. Addresses are throwaway. Each contact gets a *different* alias for you by default, so ten people's mailboxes can't be correlated to reveal they all talk to one person.
- **Your domain**: aliases live on the relay's neutral domain, never on your own — a self-hoster's domain is a name tag, so it stays out of every message.
- **What we don't claim**: the relay operator can see which alias forwards to which real address (choose relays you trust, spread contacts across several, or host one for your circle). Email metadata (timing, sizes) exists like in any store-and-forward system. This is strong pseudonymity, not Tor. Both parties need Enveloped — you can't E2E-encrypt to someone with no keys. See [docs/THREAT-MODEL.md](docs/THREAT-MODEL.md).

## Quick start: your own server in one folder

One download with everything in it: the chat app, a real mail server, and automatic HTTPS. It sends and receives email itself, so you don't need Gmail or any other mail account.

You need a server that is always on with a public IP address, a domain or subdomain, and ports 25, 80 and 443 open (many hosting companies open outgoing port 25 only when asked). On the server:

```bash
curl -L https://github.com/DoviFeldman/claude-6/releases/latest/download/enveloped-linux-x64.tar.gz | tar xz
cd enveloped && sudo ./start.sh
```

Type your domain, add the DNS records it lists, and open your site. It checks the records for you and keeps running after reboots.

Everyone runs their own server, and the servers email each other the encrypted messages. Other downloads: [Linux on ARM](https://github.com/DoviFeldman/claude-6/releases/latest/download/enveloped-linux-arm64.tar.gz), [Windows](https://github.com/DoviFeldman/claude-6/releases/latest/download/enveloped-windows.zip), [Mac (Apple silicon)](https://github.com/DoviFeldman/claude-6/releases/latest/download/enveloped-mac-apple-silicon.tar.gz), [Mac (Intel)](https://github.com/DoviFeldman/claude-6/releases/latest/download/enveloped-mac-intel.tar.gz). `START-HERE.txt` in the folder has the details, including how to use Docker instead.

To build it yourself: `pnpm install && pnpm -r build && node bundle/build.mjs`.

## With Docker, from this repository

You need [Docker](https://docs.docker.com/get-docker/), and the address of a relay (a friend's, or [your own](docs/SELF-HOSTING.md#hosting-a-relay)).

```bash
git clone https://github.com/DoviFeldman/claude-6 && cd claude-6
docker compose up -d        # then open http://localhost:8787
```

The setup wizard asks for a display name and passphrase, where to receive messages, and the relay. The built-in option needs no email account. If you use your own, it fills in the mail server settings where it can, and tests them. Then hit **Invite**, hand the invite to a friend over any channel you trust, and you're chatting.

Your passphrase is also your login, and it cannot be recovered.

- **Use it from anywhere, over HTTPS:** [docs/SELF-HOSTING.md](docs/SELF-HOSTING.md#reaching-it-from-anywhere-https)
- **Host a relay:** [docs/SELF-HOSTING.md](docs/SELF-HOSTING.md#hosting-a-relay)
- **Without Docker** (Node 20+ and pnpm): `pnpm install && pnpm -r build && node packages/app/dist/server/index.js`

Your own email account can be any standard mail server — your own (Maddy, Mailcow, Postfix…) or even a hosted mailbox, since it only ever stores ciphertext. See [docs/SELF-HOSTING.md](docs/SELF-HOSTING.md).

## Verifying it works

```bash
pnpm -r test            # unit + integration + in-process end-to-end
deploy/e2e/run-e2e.sh   # full-fidelity: docker network with two mail servers,
                        # one relay, two apps, real IMAP — drives both sides
```

The e2e proves the headline claim end to end: two strangers on separate self-hosted servers exchange encrypted messages through aliases, rotate an alias mid-conversation, and the thread survives while the burned alias goes dead.

## Docs

- [docs/PROTOCOL.md](docs/PROTOCOL.md) — wire format, envelopes, invites, relay auth
- [docs/THREAT-MODEL.md](docs/THREAT-MODEL.md) — what's protected, from whom, and what isn't
- [docs/SELF-HOSTING.md](docs/SELF-HOSTING.md) — running the app and a relay, DNS you'll need

## License

MIT
