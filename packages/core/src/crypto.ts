/**
 * Crypto primitives for Enveloped, built on the audited @noble libraries
 * (pure TypeScript — runs identically in Node and browsers).
 *
 * An identity is a single Ed25519 keypair. It is used directly for
 * signatures (relay authentication) and converted to X25519 for message
 * encryption. One key to back up, both capabilities.
 *
 * Message encryption is a crypto_box-style construction:
 *   shared = X25519(senderPriv, recipientPub)
 *   key    = BLAKE2b-256(shared)
 *   sealed = nonce(24) || XChaCha20-Poly1305(key, nonce, plaintext)
 * Decryption requires the sender's public key, so it doubles as sender
 * authentication: a third party cannot forge a message that opens.
 *
 * All public-facing strings are base64url without padding.
 */
import {
  ed25519,
  x25519,
  edwardsToMontgomeryPub,
  edwardsToMontgomeryPriv,
} from '@noble/curves/ed25519';
import { xchacha20poly1305 } from '@noble/ciphers/chacha';
import { blake2b } from '@noble/hashes/blake2b';
import { randomBytes } from '@noble/hashes/utils';

export interface Identity {
  /** Ed25519 public key, base64url. This IS the user's identity. */
  publicKey: string;
  /** Ed25519 seed (32 bytes), base64url. Never leaves the owner's device unencrypted. */
  privateKey: string;
}

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

export function toB64(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i];
    const b1 = i + 1 < bytes.length ? bytes[i + 1] : undefined;
    const b2 = i + 2 < bytes.length ? bytes[i + 2] : undefined;
    out += B64[b0 >> 2];
    out += B64[((b0 & 3) << 4) | ((b1 ?? 0) >> 4)];
    if (b1 !== undefined) out += B64[((b1 & 15) << 2) | ((b2 ?? 0) >> 6)];
    if (b2 !== undefined) out += B64[b2 & 63];
  }
  return out;
}

export function fromB64(s: string): Uint8Array {
  const idx = (c: string): number => {
    const i = B64.indexOf(c);
    if (i === -1) throw new Error('invalid base64url');
    return i;
  };
  const bytes: number[] = [];
  for (let i = 0; i < s.length; i += 4) {
    const chunk = s.slice(i, i + 4);
    if (chunk.length === 1) throw new Error('invalid base64url length');
    const n0 = idx(chunk[0]);
    const n1 = idx(chunk[1]);
    bytes.push((n0 << 2) | (n1 >> 4));
    if (chunk.length > 2) {
      const n2 = idx(chunk[2]);
      bytes.push(((n1 & 15) << 4) | (n2 >> 2));
      if (chunk.length > 3) {
        const n3 = idx(chunk[3]);
        bytes.push(((n2 & 3) << 6) | n3);
      }
    }
  }
  return new Uint8Array(bytes);
}

const utf8 = {
  encode: (s: string): Uint8Array => new TextEncoder().encode(s),
  decode: (b: Uint8Array): string => new TextDecoder().decode(b),
};

export function generateIdentity(): Identity {
  const seed = randomBytes(32);
  return {
    publicKey: toB64(ed25519.getPublicKey(seed)),
    privateKey: toB64(seed),
  };
}

/**
 * Short fingerprint of a public key. Used as the "key hint" on the wire so a
 * recipient knows which contact's key to decrypt with, and in the UI as a
 * human-checkable safety number.
 */
export function keyFingerprint(publicKey: string): string {
  return toB64(blake2b(fromB64(publicKey), { dkLen: 16 }));
}

const NONCE_BYTES = 24;

function boxKey(myEdSeed: Uint8Array, theirEdPub: Uint8Array): Uint8Array {
  const mySk = edwardsToMontgomeryPriv(myEdSeed);
  const theirPk = edwardsToMontgomeryPub(theirEdPub);
  const shared = x25519.getSharedSecret(mySk, theirPk);
  return blake2b(shared, { dkLen: 32 });
}

/**
 * Encrypt from `sender` to the holder of `recipientPublicKey`.
 * Returns base64url(nonce || ciphertext).
 */
export function encryptTo(
  plaintext: Uint8Array | string,
  recipientPublicKey: string,
  sender: Identity,
): string {
  const msg = typeof plaintext === 'string' ? utf8.encode(plaintext) : plaintext;
  const key = boxKey(fromB64(sender.privateKey), fromB64(recipientPublicKey));
  const nonce = randomBytes(NONCE_BYTES);
  const ct = xchacha20poly1305(key, nonce).encrypt(msg);
  const out = new Uint8Array(nonce.length + ct.length);
  out.set(nonce, 0);
  out.set(ct, nonce.length);
  return toB64(out);
}

/**
 * Decrypt a message produced by `encryptTo`. Requires knowing the sender's
 * public key (decryption doubles as sender authentication). Throws if the
 * ciphertext was not produced by that sender for this recipient.
 */
export function decryptFrom(
  payload: string,
  senderPublicKey: string,
  recipient: Identity,
): Uint8Array {
  const raw = fromB64(payload);
  if (raw.length <= NONCE_BYTES) throw new Error('ciphertext too short');
  const nonce = raw.slice(0, NONCE_BYTES);
  const ct = raw.slice(NONCE_BYTES);
  const key = boxKey(fromB64(recipient.privateKey), fromB64(senderPublicKey));
  return xchacha20poly1305(key, nonce).decrypt(ct);
}

export function decryptFromToString(
  payload: string,
  senderPublicKey: string,
  recipient: Identity,
): string {
  return utf8.decode(decryptFrom(payload, senderPublicKey, recipient));
}

/** Detached Ed25519 signature over arbitrary bytes/string, base64url. */
export function sign(message: Uint8Array | string, identity: Identity): string {
  const msg = typeof message === 'string' ? utf8.encode(message) : message;
  return toB64(ed25519.sign(msg, fromB64(identity.privateKey)));
}

export function verify(message: Uint8Array | string, signature: string, publicKey: string): boolean {
  const msg = typeof message === 'string' ? utf8.encode(message) : message;
  try {
    return ed25519.verify(fromB64(signature), msg, fromB64(publicKey));
  } catch {
    return false;
  }
}

export function randomId(): string {
  return toB64(randomBytes(16));
}

/** Unbiased random integer in [0, max). */
export function randomInt(max: number): number {
  if (max <= 0 || max > 0xffffffff) throw new Error('bad range');
  const limit = Math.floor(0x100000000 / max) * max;
  for (;;) {
    const b = randomBytes(4);
    const n = ((b[0] << 24) | (b[1] << 16) | (b[2] << 8) | b[3]) >>> 0;
    if (n < limit) return n % max;
  }
}
