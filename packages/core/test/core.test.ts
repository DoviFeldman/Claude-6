import { describe, expect, it } from 'vitest';
import {
  decodeInvite,
  decryptFromToString,
  encodeInvite,
  encryptTo,
  generateIdentity,
  keyFingerprint,
  lockIdentity,
  makeControlEnvelope,
  makeRelayAuthHeader,
  makeTextEnvelope,
  openEnvelope,
  parseWirePayload,
  randomAliasLocalPart,
  sealEnvelope,
  serializeWirePayload,
  sign,
  deriveKeys,
  fromB64,
  lockIdentityWithLogin,
  openLockedIdentity,
  unlockIdentity,
  verify,
  verifyRelayAuthHeader,
} from '../src/index.js';

describe('identity + encryption', () => {
  it('round-trips a message between two identities', () => {
    const alice = generateIdentity();
    const bob = generateIdentity();
    const ct = encryptTo('hello bob', bob.publicKey, alice);
    expect(ct).not.toContain('hello');
    expect(decryptFromToString(ct, alice.publicKey, bob)).toBe('hello bob');
  });

  it('rejects decryption with the wrong sender key (spoof protection)', () => {
    const alice = generateIdentity();
    const bob = generateIdentity();
    const mallory = generateIdentity();
    const ct = encryptTo('hello bob', bob.publicKey, alice);
    expect(() => decryptFromToString(ct, mallory.publicKey, bob)).toThrow();
  });

  it('rejects decryption by a non-recipient', () => {
    const alice = generateIdentity();
    const bob = generateIdentity();
    const eve = generateIdentity();
    const ct = encryptTo('secret', bob.publicKey, alice);
    expect(() => decryptFromToString(ct, alice.publicKey, eve)).toThrow();
  });

  it('signs and verifies', () => {
    const alice = generateIdentity();
    const sig = sign('claim', alice);
    expect(verify('claim', sig, alice.publicKey)).toBe(true);
    expect(verify('other claim', sig, alice.publicKey)).toBe(false);
  });

  it('produces stable fingerprints', () => {
    const alice = generateIdentity();
    const bob = generateIdentity();
    expect(keyFingerprint(alice.publicKey)).toBe(keyFingerprint(alice.publicKey));
    expect(keyFingerprint(alice.publicKey)).not.toBe(keyFingerprint(bob.publicKey));
  });
});

describe('keystore', () => {
  it('derives a login key that proves the passphrase but does not open the identity', () => {
    const id = generateIdentity();
    const { locked, loginKey } = lockIdentityWithLogin(id, 'correct horse battery');
    const { salt, t, m, p } = locked;
    const keys = deriveKeys('correct horse battery', { salt, t, m, p });
    expect(keys.loginKey).toBe(loginKey);
    expect(() => openLockedIdentity(locked, fromB64(loginKey))).toThrow();
    expect(openLockedIdentity(locked, keys.unlockKey)).toEqual(id);
  });

  it('locks and unlocks with the right passphrase', () => {
    const id = generateIdentity();
    const locked = lockIdentity(id, 'correct horse battery');
    expect(JSON.stringify(locked)).not.toContain(id.privateKey);
    expect(unlockIdentity(locked, 'correct horse battery')).toEqual(id);
  });

  it('refuses the wrong passphrase', () => {
    const id = generateIdentity();
    const locked = lockIdentity(id, 'right');
    expect(() => unlockIdentity(locked, 'wrong')).toThrow();
  });
});

describe('envelopes + wire format', () => {
  it('seals and opens a text envelope', () => {
    const alice = generateIdentity();
    const bob = generateIdentity();
    const env = makeTextEnvelope('hey, this rides inside an email');
    const wire = sealEnvelope(env, bob.publicKey, alice);
    expect(wire.from).toBe(keyFingerprint(alice.publicKey));

    const text = serializeWirePayload(wire);
    expect(text).not.toContain('rides inside');

    const parsed = parseWirePayload(text);
    expect(parsed).not.toBeNull();
    expect(openEnvelope(parsed!, alice.publicKey, bob)).toEqual(env);
  });

  it('seals and opens a control envelope (alias rotation)', () => {
    const alice = generateIdentity();
    const bob = generateIdentity();
    const env = makeControlEnvelope({
      action: 'address-change',
      newAddress: 'new-alias@relay.example',
    });
    const wire = sealEnvelope(env, bob.publicKey, alice);
    const opened = openEnvelope(wire, alice.publicKey, bob);
    if (opened.type === 'control' && opened.control.action === 'address-change') {
      expect(opened.control.newAddress).toBe('new-alias@relay.example');
    } else {
      throw new Error('wrong envelope contents');
    }
  });

  it('carries the sender key on handshake payloads (trust-on-first-use)', () => {
    const alice = generateIdentity();
    const bob = generateIdentity(); // bob is the inviter; alice replies to his invite
    const env = makeControlEnvelope({
      action: 'handshake',
      publicKey: alice.publicKey,
      name: 'Alice',
      address: 'amber-wren-1@relay.example',
    });
    const wire = sealEnvelope(env, bob.publicKey, alice, { includeSenderKey: true });
    const parsed = parseWirePayload(serializeWirePayload(wire));
    expect(parsed?.senderKey).toBe(alice.publicKey);
    // Bob doesn't know alice's key; he uses the one in the payload.
    const opened = openEnvelope(parsed!, parsed!.senderKey!, bob);
    expect(opened).toEqual(env);
  });

  it('ignores non-enveloped email bodies', () => {
    expect(parseWirePayload('just a normal email')).toBeNull();
    expect(parseWirePayload('{"some":"json"}')).toBeNull();
  });
});

describe('invites', () => {
  it('encodes and decodes', () => {
    const alice = generateIdentity();
    const invite = {
      v: 1 as const,
      publicKey: alice.publicKey,
      address: 'amber-wren-4821@relay.example',
      name: 'Alice',
    };
    const token = encodeInvite(invite);
    expect(decodeInvite(token)).toEqual(invite);
    expect(decodeInvite(`https://app.example/accept#${token}`)).toEqual(invite);
    expect(decodeInvite('garbage')).toBeNull();
  });
});

describe('aliases', () => {
  it('generates word-word-number local parts', () => {
    const a = randomAliasLocalPart();
    expect(a).toMatch(/^[a-z]+-[a-z]+-\d{1,4}$/);
    expect(a).not.toBe(randomAliasLocalPart());
  });
});

describe('relay auth', () => {
  it('accepts a valid signed request and rejects tampering', () => {
    const alice = generateIdentity();
    const body = JSON.stringify({ alias: 'x' });
    const header = makeRelayAuthHeader(alice, 'POST', '/api/aliases', body);
    const ok = verifyRelayAuthHeader(header, 'POST', '/api/aliases', body);
    expect(ok?.publicKey).toBe(alice.publicKey);
    expect(verifyRelayAuthHeader(header, 'POST', '/api/aliases', '{"alias":"y"}')).toBeNull();
    expect(verifyRelayAuthHeader(header, 'DELETE', '/api/aliases', body)).toBeNull();
  });

  it('rejects stale timestamps (replay protection)', () => {
    const alice = generateIdentity();
    const old = Date.now() - 10 * 60 * 1000;
    const header = makeRelayAuthHeader(alice, 'POST', '/p', '', old);
    expect(verifyRelayAuthHeader(header, 'POST', '/p', '')).toBeNull();
  });
});
