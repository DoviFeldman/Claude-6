/**
 * Passphrase-protected storage of an identity's private key.
 *
 * The private key is encrypted with a key derived from the user's
 * passphrase/PIN via Argon2id. The resulting blob is safe to store on the
 * app backend or export as a backup file: without the passphrase it is just
 * noise.
 */
import { argon2id } from '@noble/hashes/argon2';
import { hkdf } from '@noble/hashes/hkdf';
import { sha256 } from '@noble/hashes/sha2';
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

/** The public inputs to the passphrase KDF; safe to hand out before login. */
export type KdfParams = Pick<LockedIdentity, 'salt' | 't' | 'm' | 'p'>;

export interface DerivedKeys {
  /** Opens the locked identity. Never leaves the browser. */
  unlockKey: Uint8Array;
  /**
   * Proves knowledge of the passphrase to the app backend. Derived one-way
   * from unlockKey, so the backend can check it without being able to open
   * the identity.
   */
  loginKey: string;
}

export function deriveKeys(passphrase: string, params: KdfParams): DerivedKeys {
  const unlockKey = deriveKey(passphrase, fromB64(params.salt), params.t, params.m, params.p);
  const loginKey = toB64(hkdf(sha256, unlockKey, undefined, 'enveloped/app-login/v1', 32));
  return { unlockKey, loginKey };
}

export function lockIdentity(identity: Identity, passphrase: string): LockedIdentity {
  return lockIdentityWithLogin(identity, passphrase).locked;
}

/** Lock an identity and also return the login key matching its passphrase. */
export function lockIdentityWithLogin(
  identity: Identity,
  passphrase: string,
): { locked: LockedIdentity; loginKey: string } {
  const salt = randomBytes(16);
  const { unlockKey: key, loginKey } = deriveKeys(passphrase, {
    salt: toB64(salt),
    t: KDF_T,
    m: KDF_M,
    p: KDF_P,
  });
  const nonce = randomBytes(24);
  const ct = xchacha20poly1305(key, nonce).encrypt(fromB64(identity.privateKey));
  key.fill(0);
  const locked: LockedIdentity = {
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
  return { locked, loginKey };
}

/** Throws if the passphrase is wrong or the blob is corrupted. */
export function unlockIdentity(locked: LockedIdentity, passphrase: string): Identity {
  return openLockedIdentity(locked, deriveKeys(passphrase, locked).unlockKey);
}

/** Like unlockIdentity, for callers that already derived the key. Wipes the key. */
export function openLockedIdentity(locked: LockedIdentity, key: Uint8Array): Identity {
  try {
    const sk = xchacha20poly1305(key, fromB64(locked.nonce)).decrypt(fromB64(locked.ciphertext));
    return { publicKey: locked.publicKey, privateKey: toB64(sk) };
  } finally {
    key.fill(0);
  }
}
