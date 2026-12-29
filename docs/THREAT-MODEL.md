# Threat Model

What Enveloped protects, from whom, and — just as important — what it
doesn't. No security tool is honest without the second list.

## Protected

**Message content, everywhere.**
Messages are sealed in the sender's browser and opened in the recipient's.
Every machine in between — both mail servers, every relay, every network hop,
even the app's own backend on the user's own server — stores and moves only
ciphertext. A full disk image of your mail server yields nothing readable.

**Sender/recipient correlation by outsiders.**
Each contact reaches you at a different random alias on a relay domain. An
adversary who obtains ten people's mailboxes sees ten different addresses,
not one shared correspondent. Your own domain (a name tag if you self-host)
never appears in any message you exchange.

**Address permanence.**
Burning an alias is one click; a signed, encrypted `address-change` tells the
affected contact "same key, new address." Someone who learns one of your
aliases holds a key to a door you can brick instantly.

**Impersonation.**
Messages only decrypt against the true sender's key; the relay only accepts
sends from the key that owns the alias. Spoofed `From:` headers are ignored —
identity is cryptographic, never header-based.

**Your app.**
Nothing but the unlock screen is reachable without your passphrase. The server
only ever receives a login key derived one-way from it, stores just a hash of
that, and limits guessing. Your mailbox password is stored on the server
unencrypted, because it has to collect mail while you are away, and is only
sent to a mail server with a valid certificate unless you opt out.

**Your identity key at rest.**
Argon2id-hardened passphrase encryption. Stealing the app's database yields
ciphertext messages plus a locked key blob.

## NOT protected — read this part

**The relay operator knows alias → real address.**
Forwarding requires knowing where to forward. A relay operator (or someone
who seizes the relay) learns which real mailboxes its aliases serve — the
*who*, never the *what*. Mitigations, in increasing strength: use a relay run
by someone you trust; spread contacts across multiple relays so no single
operator sees your whole graph; run a relay for your own circle. Hiding the
graph from the forwarder itself requires mixnets (Tor-grade machinery),
which Enveloped deliberately trades away for simplicity and auditability.

**What the built-in mailbox changes.**
Without an email account, the relay never learns a real address, but it does
see the IP address your app collects from, and holds your ciphertext until
then. With your own email account it is the other way around.

**Traffic metadata.**
Timing, frequency, and approximate size of messages are visible to servers
on the path, like any store-and-forward system. A global observer can do
traffic analysis. Enveloped does not pad, delay, or batch.

**A compromised endpoint.**
If someone controls your browser or device, they have your keys and your
plaintext. E2EE ends at the ends.

**Weak passphrases, lost passphrases.**
Argon2id slows brute force; it cannot save "1234". And there is no recovery:
lose the passphrase, lose the identity. That's a feature with a sharp edge.

**Contacts before they join.**
Both parties need Enveloped. There is no encrypted mail to a bare Gmail
account — no keys, no crypto. (True of every E2EE system; stated anyway.)

**Forward secrecy.**
V1 uses long-term keys per contact pair: someone who records ciphertext for
years and *then* steals your private key can read the backlog. Signal-style
ratcheting is the known fix and a candidate for v2; it was traded for v1
simplicity, knowingly.

## Summary

Enveloped gives you: unreadable content everywhere, unlinkable addresses,
instantly disposable identities-per-contact, on infrastructure you own.
It gives you pseudonymity with a small, explicit trust surface (your chosen
relays) — not anonymity against a global adversary. Pick relays the way you
pick friends.
