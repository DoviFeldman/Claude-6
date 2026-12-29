/**
 * Pickup boxes: an app without an email account lets its relay hold messages
 * until it collects them.
 *
 * The app makes up a random token. Its box address is the token's hash, so
 * the address can be used as an alias destination like any mailbox, while
 * only the token's owner can empty the box. ".invalid" never resolves
 * (RFC 2606), so nothing can be mailed there by accident.
 */
import { sha256 } from '@noble/hashes/sha2';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils';

export const PICKUP_DOMAIN = 'pickup.invalid';

export function pickupBox(token: string): string {
  return bytesToHex(sha256(utf8ToBytes(token)));
}

export function pickupAddress(token: string): string {
  return `${pickupBox(token)}@${PICKUP_DOMAIN}`;
}

export interface HeldMessage {
  id: number;
  /** The alias it was sent to. */
  alias: string;
  /** Serialized WirePayload: ciphertext. */
  payload: string;
  messageId: string | null;
}
