/**
 * Invite links: the whole key-exchange story in one URL.
 *
 * An invite carries the inviter's public key, a fresh alias address to reach
 * them at, and a display name. Handed over out-of-band (QR, another chat, in
 * person). Accepting one gives the acceptor everything needed to send the
 * first (already encrypted) message.
 */
export interface Invite {
  v: 1;
  /** Inviter's Ed25519 public key, base64url. */
  publicKey: string;
  /** Alias email address to contact the inviter at. */
  address: string;
  /** Inviter's chosen display name. */
  name: string;
}

export const INVITE_PREFIX = 'enveloped:invite:';

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

// Runs in both Node and browsers, so no Buffer here.
function b64urlEncode(s: string): string {
  const bytes = new TextEncoder().encode(s);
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

function b64urlDecode(s: string): string {
  const idx = (c: string): number => {
    const i = B64.indexOf(c);
    if (i === -1) throw new Error('invalid base64url');
    return i;
  };
  const bytes: number[] = [];
  for (let i = 0; i < s.length; i += 4) {
    const chunk = s.slice(i, i + 4);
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
  return new TextDecoder().decode(new Uint8Array(bytes));
}

export function encodeInvite(invite: Invite): string {
  return INVITE_PREFIX + b64urlEncode(JSON.stringify(invite));
}

/** Accepts the bare token, the enveloped:invite: form, or a URL with the token in its fragment. */
export function decodeInvite(text: string): Invite | null {
  let token = text.trim();
  const hashIdx = token.indexOf('#');
  if (hashIdx !== -1) token = token.slice(hashIdx + 1);
  if (token.startsWith(INVITE_PREFIX)) token = token.slice(INVITE_PREFIX.length);
  try {
    const parsed: unknown = JSON.parse(b64urlDecode(token));
    if (typeof parsed !== 'object' || parsed === null) return null;
    const p = parsed as Record<string, unknown>;
    if (
      p.v !== 1 ||
      typeof p.publicKey !== 'string' ||
      typeof p.address !== 'string' ||
      typeof p.name !== 'string'
    ) {
      return null;
    }
    return { v: 1, publicKey: p.publicKey, address: p.address, name: p.name };
  } catch {
    return null;
  }
}
