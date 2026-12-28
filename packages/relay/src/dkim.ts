/** The relay's DKIM signing key: created once and kept in the data directory. */
import { createPublicKey, generateKeyPairSync } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const DKIM_FILE = 'dkim-private.pem';
export const DEFAULT_SELECTOR = 'env';

export function loadDkimKey(dataDir: string): string | null {
  const path = join(dataDir, DKIM_FILE);
  return existsSync(path) ? readFileSync(path, 'utf8') : null;
}

export function ensureDkimKey(dataDir: string): string {
  const existing = loadDkimKey(dataDir);
  if (existing) return existing;
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  // wx: never replace a key whose public half may already be in DNS.
  writeFileSync(join(dataDir, DKIM_FILE), pem, { mode: 0o600, flag: 'wx' });
  return pem;
}

export function dkimPublicKey(privateKeyPem: string): string {
  return createPublicKey(privateKeyPem).export({ type: 'spki', format: 'der' }).toString('base64');
}
