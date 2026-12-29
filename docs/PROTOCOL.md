# The Enveloped Protocol

Version 1. Everything here is implemented in `packages/core` and exercised by
its tests; this document is the narrative version.

## Identity

An identity is one Ed25519 keypair, generated in the browser at onboarding.

- The **public key** (base64url) *is* the user. Contacts store it; every
  address is disposable but the key is forever (until the user makes a new
  identity).
- The **private key** is a 32-byte seed. It never leaves the owner's device
  unencrypted. At rest it is sealed with a key derived from the user's
  passphrase via **Argon2id** (t=3, m=64 MiB, p=1) and stored as a
  `LockedIdentity` JSON blob — safe to keep on the app backend or export as a
  backup file.
- The same keypair signs (relay authentication) and encrypts (messages, via
  Ed25519→X25519 conversion). One thing to back up.
- The **fingerprint** (BLAKE2b-128 of the public key, base64url) appears on
  the wire as a routing hint and in the UI as a human-comparable safety
  number.

## Message encryption

A crypto_box-style construction from the audited `@noble` libraries:

```
shared  = X25519(sender_private, recipient_public)     # keys converted from Ed25519
key     = BLAKE2b-256(shared)
sealed  = nonce(24) || XChaCha20-Poly1305(key, nonce, plaintext)
```

Decryption requires knowing the *sender's* public key, so opening a message
authenticates it: a third party cannot forge a message that decrypts. The
sender also seals a second copy to their own key for sent-message history.

## Envelopes

The plaintext that gets sealed is a JSON **envelope**:

```jsonc
{ "v": 1, "id": "…", "type": "text", "sentAt": "ISO-8601", "body": "…", "replyTo": "…?" }
```

or a **control** envelope, `{ "type": "control", "control": … }`, where the
control action is one of:

- `handshake` — sent when accepting an invite: `{ publicKey, name, address }`.
- `address-change` — "same key, new address": `{ newAddress }`. Receivers
  update where they send; nothing else about the conversation changes. This
  is what makes burning an alias free.

Control messages need no separate signature: the box construction already
proves they came from the contact's key.

## Wire format (the actual email)

An Enveloped email has header `X-Enveloped: v1`, the fixed subject
`Encrypted message`, and a body that is one JSON object:

```jsonc
{
  "enveloped": 1,
  "from": "<sender key fingerprint>",   // which contact key to open with
  "data": "<base64url nonce||ciphertext>",
  "senderKey": "<full public key>"      // ONLY on handshakes (see below)
}
```

Threading rides on standard `Message-ID`/`In-Reply-To` headers. Everything a
mail server sees: two aliases, a constant subject, a timestamp, ciphertext.

`senderKey` exists because an invite acceptance arrives from a key the
inviter doesn't know yet. It is trust-on-first-use, but not blind: the
payload only decrypts if the sender really holds that key, and the handshake
answers an invite the recipient created on purpose.

## Invites

Key exchange without key servers. An invite is
`enveloped:invite:` + base64url of:

```jsonc
{ "v": 1, "publicKey": "…", "address": "fresh-alias@relay", "name": "…" }
```

Handed over out-of-band (in person, another messenger). Accepting one gives
the acceptor everything needed to send the first — already encrypted —
message. Each invite carries a *fresh* alias, so even the invite leaks no
stable address.

## Aliases and the relay

Aliases are random `word-word-NNNN` local parts on a relay's neutral domain
(never user-chosen — a chosen name is a fingerprint). Per contact, by
default. The relay:

- **Inbound**: accepts mail for `alias@relaydomain`, rebuilds it from its own
  domain (`forwarder@relaydomain`, adds `X-Enveloped-Alias` so the app knows
  which alias was hit), and forwards to the owner's real mailbox. Rebuilding
  (rather than relaying) keeps SPF/DKIM aligned and strips the sender's
  `Received` chain.
- **Outbound**: `POST /api/send` constructs a *fresh* message
  `From: alias@relaydomain` — the owner's real address, server, and headers
  never exist in it. This is why sending goes through the relay: mail sent
  from your own server necessarily names your own server.
- **Auth**: no accounts. `X-Enveloped-Auth` carries
  `{publicKey, timestamp, signature}` where the signature is Ed25519 over
  `timestamp.METHOD.path.body`; ±5 minutes replay window. An alias belongs to
  the key that registered it; only that key can send from it or burn it.

The app never trusts email `From:` headers for identity — the fingerprint
inside the encrypted payload decides which contact a message belongs to.

## Pickup boxes

An app without an email account has its relay hold its messages. It makes up a
random 32-byte token (base64url) and uses `hex(sha256(token))@pickup.invalid`
as its alias destination. The relay keeps Enveloped mail for such a
destination instead of sending it.

`POST /api/pickup` with `Authorization: Bearer <token>` and `{"ack": [ids]}`
deletes the acknowledged messages, then answers
`{"messages": [{id, alias, payload, messageId}]}`, waiting up to 25 seconds for
one to arrive unless `"wait": false`. Unacknowledged messages are offered
again, so apps must ignore repeated Message-IDs. Relays that support this
report `"pickup": true` from `/healthz`.
