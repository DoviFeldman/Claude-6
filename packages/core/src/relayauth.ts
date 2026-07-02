/**
 * Request authentication for the relay's HTTP API.
 *
 * There are no accounts or passwords on a relay. A request is authorized by
 * a detached Ed25519 signature over `timestamp.method.path.body` made with
 * the identity key that owns (or is registering) the alias. The timestamp
 * bounds replay.
 */
import { sign, verify, type Identity } from './crypto.js';

export const RELAY_AUTH_HEADER = 'x-enveloped-auth';
export const RELAY_AUTH_MAX_SKEW_MS = 5 * 60 * 1000;

export interface RelayAuth {
  publicKey: string;
  timestamp: number; // ms since epoch
  signature: string;
}

function signedString(timestamp: number, method: string, path: string, body: string): string {
  return `${timestamp}.${method.toUpperCase()}.${path}.${body}`;
}

export function makeRelayAuthHeader(
  identity: Identity,
  method: string,
  path: string,
  body: string,
  timestamp: number = Date.now(),
): string {
  const signature = sign(signedString(timestamp, method, path, body), identity);
  const auth: RelayAuth = { publicKey: identity.publicKey, timestamp, signature };
  return JSON.stringify(auth);
}

export function verifyRelayAuthHeader(
  header: string,
  method: string,
  path: string,
  body: string,
  now: number = Date.now(),
): RelayAuth | null {
  let auth: RelayAuth;
  try {
    const parsed: unknown = JSON.parse(header);
    if (typeof parsed !== 'object' || parsed === null) return null;
    const p = parsed as Record<string, unknown>;
    if (
      typeof p.publicKey !== 'string' ||
      typeof p.timestamp !== 'number' ||
      typeof p.signature !== 'string'
    ) {
      return null;
    }
    auth = { publicKey: p.publicKey, timestamp: p.timestamp, signature: p.signature };
  } catch {
    return null;
  }
  if (Math.abs(now - auth.timestamp) > RELAY_AUTH_MAX_SKEW_MS) return null;
  const ok = verify(signedString(auth.timestamp, method, path, body), auth.signature, auth.publicKey);
  return ok ? auth : null;
}
