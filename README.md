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

## Quick start

```bash
pnpm install
pnpm -r build

# the relay (on a machine with a neutral domain pointed at it)
RELAY_DOMAIN=relay.example.net node packages/relay/dist/index.js

# your app (next to your mailbox credentials, for your eyes only)
node packages/app/dist/server/index.js   # then open http://localhost:8787
```

The app's onboarding wizard walks through: display name → passphrase (encrypts your key; unrecoverable by design) → your mailbox's IMAP/SMTP details → relay URL. Then hit **Invite**, hand the link to a friend over any channel you trust, and you're chatting.

Works with any standard mail server — your own (Maddy, Mailcow, Postfix…) or even a hosted mailbox, since it only ever stores ciphertext. See [docs/SELF-HOSTING.md](docs/SELF-HOSTING.md).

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
