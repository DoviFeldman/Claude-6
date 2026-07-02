/**
 * The envelope is the JSON structure that gets encrypted. Everything a
 * contact's app needs — message text, attachments, control actions like
 * alias rotation — travels inside it. Mail servers only ever see the
 * ciphertext of this.
 */
import {
  decryptFromToString,
  encryptTo,
  keyFingerprint,
  randomId,
  type Identity,
} from './crypto.js';

export type Envelope = TextEnvelope | ControlEnvelope;

export interface TextEnvelope {
  v: 1;
  id: string;
  type: 'text';
  sentAt: string; // ISO 8601
  body: string;
  replyTo?: string;
}

export type ControlAction = AddressChangeAction | HandshakeAction;

/**
 * "Same key, new address": sender has rotated the alias this contact should
 * use from now on. Authenticity comes from the box construction itself —
 * only the holder of the sender's key could have produced the envelope.
 */
export interface AddressChangeAction {
  action: 'address-change';
  newAddress: string;
}

/**
 * Sent when accepting an invite: tells the inviter our public key, display
 * name, and the alias we set up for them.
 */
export interface HandshakeAction {
  action: 'handshake';
  publicKey: string;
  name: string;
  address: string;
}

export interface ControlEnvelope {
  v: 1;
  id: string;
  type: 'control';
  sentAt: string;
  control: ControlAction;
}

export function makeTextEnvelope(body: string, replyTo?: string): TextEnvelope {
  return {
    v: 1,
    id: randomId(),
    type: 'text',
    sentAt: new Date().toISOString(),
    body,
    ...(replyTo ? { replyTo } : {}),
  };
}

export function makeControlEnvelope(control: ControlAction): ControlEnvelope {
  return {
    v: 1,
    id: randomId(),
    type: 'control',
    sentAt: new Date().toISOString(),
    control,
  };
}

/**
 * The wire payload is what goes into the email body. It is deliberately
 * minimal: a version marker, a hint of which sender key was used (so the
 * recipient knows which contact to try), and the ciphertext.
 */
export interface WirePayload {
  enveloped: 1;
  /** Fingerprint of the sender's public key. */
  from: string;
  /** base64url(nonce || ciphertext) of the JSON envelope. */
  data: string;
  /**
   * Full sender public key, included only on handshake messages (replies to
   * invites), where the recipient doesn't know the sender's key yet.
   * Trust-on-first-use: decryption authenticates the payload against this
   * key, proving the sender holds it.
   */
  senderKey?: string;
}

export const WIRE_HEADER = 'X-Enveloped';
export const WIRE_HEADER_VALUE = 'v1';
export const WIRE_SUBJECT = 'Encrypted message';

export function sealEnvelope(
  envelope: Envelope,
  recipientPublicKey: string,
  sender: Identity,
  opts?: { includeSenderKey?: boolean },
): WirePayload {
  return {
    enveloped: 1,
    from: keyFingerprint(sender.publicKey),
    data: encryptTo(JSON.stringify(envelope), recipientPublicKey, sender),
    ...(opts?.includeSenderKey ? { senderKey: sender.publicKey } : {}),
  };
}

function isEnvelope(x: unknown): x is Envelope {
  if (typeof x !== 'object' || x === null) return false;
  const e = x as Record<string, unknown>;
  return e.v === 1 && typeof e.id === 'string' && (e.type === 'text' || e.type === 'control');
}

/**
 * Open a wire payload with a known sender key. Throws if the ciphertext
 * doesn't verify against that sender (wrong contact or tampering).
 */
export function openEnvelope(
  payload: WirePayload,
  senderPublicKey: string,
  recipient: Identity,
): Envelope {
  const json = decryptFromToString(payload.data, senderPublicKey, recipient);
  const parsed: unknown = JSON.parse(json);
  if (!isEnvelope(parsed)) throw new Error('Decrypted payload is not a valid envelope');
  return parsed;
}

export function serializeWirePayload(payload: WirePayload): string {
  return JSON.stringify(payload);
}

export function parseWirePayload(text: string): WirePayload | null {
  try {
    const parsed: unknown = JSON.parse(text.trim());
    if (typeof parsed !== 'object' || parsed === null) return null;
    const p = parsed as Record<string, unknown>;
    if (p.enveloped !== 1 || typeof p.from !== 'string' || typeof p.data !== 'string') return null;
    return {
      enveloped: 1,
      from: p.from,
      data: p.data,
      ...(typeof p.senderKey === 'string' ? { senderKey: p.senderKey } : {}),
    };
  } catch {
    return null;
  }
}
