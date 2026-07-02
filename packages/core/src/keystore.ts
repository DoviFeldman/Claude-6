/**
 * Passphrase-protected storage of an identity's private key.
 *
 * The private key is encrypted with a key derived from the user's
 * passphrase/PIN via Argon2id. The resulting blob is safe to store on the
 * app backend or export as a backup file: without the passphrase it is just
 * noise.
 */
import { argon2id } from '@noble/hashes/argon2';
import { xchacha20poly1305 } from '@noble/ciphers/chacha';
import { randomBytes } from '@noble/hashes/utils';
import { fromB64, toB64, type Identity } from './crypto.js';

export interface LockedIdentity {
  v: 1;
  /** Ed25519 public key, base64url (public — kept for convenience). */
  publicKey: string;
  kdf: 'argon2id';
  salt: string;
  /** Argon2id time cost (iterations). */
  t: number;
  /** Argon2id memory cost in KiB. */
  m: number;
  /** Argon2id parallelism. */
  p: number;
  nonce: string;
  /** XChaCha20-Poly1305(privateKey) under the derived key, base64url. */
  ciphertext: string;
}

// 64 MiB / 3 passes: noticeable but tolerable on a phone, expensive to brute-force.
const KDF_T = 3;
const KDF_M = 65536;
const KDF_P = 1;

function deriveKey(passphrase: string, salt: Uint8Array, t: number, m: number, p: number): Uint8Array {
  return argon2id(passphrase, salt, { t, m, p, dkLen: 32 });
}

export function lockIdentity(identity: Identity, passphrase: string): LockedIdentity {
  const salt = randomBytes(16);
  const key = deriveKey(passphrase, salt, KDF_T, KDF_M, KDF_P);
  const nonce = randomBytes(24);
  const ct = xchacha20poly1305(key, nonce).encrypt(fromB64(identity.privateKey));
  key.fill(0);
  return {
    v: 1,
    publicKey: identity.publicKey,
    kdf: 'argon2id',
    salt: toB64(salt),
    t: KDF_T,
    m: KDF_M,
    p: KDF_P,
    nonce: toB64(nonce),
    ciphertext: toB64(ct),
  };
}

/** Throws if the passphrase is wrong or the blob is corrupted. */
export function unlockIdentity(locked: LockedIdentity, passphrase: string): Identity {
  const key = deriveKey(passphrase, fromB64(locked.salt), locked.t, locked.m, locked.p);
  try {
    const sk = xchacha20poly1305(key, fromB64(locked.nonce)).decrypt(fromB64(locked.ciphertext));
    return { publicKey: locked.publicKey, privateKey: toB64(sk) };
  } finally {
    key.fill(0);
  }
}
