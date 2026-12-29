/**
 * Browser-side API clients: the app's own backend, and relay servers.
 * Relay requests are signed here because the identity key exists only in
 * the browser.
 */
import {
  RELAY_AUTH_HEADER,
  makeRelayAuthHeader,
  type Identity,
  type KdfParams,
  type LockedIdentity,
  type WirePayload,
} from '@enveloped/core';

export interface Profile {
  name: string;
  defaultRelayUrl: string;
}

export interface AppState {
  setup: boolean;
  authenticated: boolean;
  setupCodeRequired: boolean;
  /** Set up before login existed; the next unlock turns it on. */
  loginUpgrade: boolean;
  /** Suggested relay, during setup. */
  defaultRelayUrl?: string | null;
  /** Passphrase KDF inputs, present while logged out. */
  kdf: KdfParams | null;
  lockedIdentity: LockedIdentity | null;
  profile: Profile | null;
  mailboxAddress: string | null;
  mail: MailStatus | null;
}

export interface MailStatus {
  state: 'idle' | 'connecting' | 'connected' | 'error';
  error?: string;
}

export interface MailServer {
  host: string;
  port: number;
  secure: boolean;
  user: string;
  pass: string;
}

export interface Mailbox {
  address: string;
  imap: MailServer;
  smtp: MailServer;
  allowInsecure: boolean;
}

export interface MailboxTestResult {
  imap: { ok: boolean; error?: string };
  smtp: { ok: boolean; error?: string };
}

export interface MailSettings {
  imap: { host: string; port: number };
  smtp: { host: string; port: number };
  source: 'provider' | 'srv' | 'guess';
  hint?: string;
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

let sessionLost: () => void = () => undefined;
/** Called when the backend no longer accepts our session, e.g. after it restarted. */
export function onSessionLost(handler: () => void): void {
  sessionLost = handler;
}

export interface Contact {
  id: number;
  pubkey: string;
  fingerprint: string;
  name: string;
  theirAddress: string;
  ourAliasLocalpart: string | null;
  ourAliasAddress: string | null;
  relayUrl: string | null;
  createdAt: string;
}

export interface ApiMessage {
  id: number;
  direction: 'in' | 'out';
  payload: WirePayload;
  createdAt: string;
}

export interface PendingItem {
  id: number;
  payload: WirePayload;
  receivedAlias: string | null;
  createdAt: string;
}

async function backend<T>(
  method: string,
  path: string,
  body?: unknown,
  extraHeaders?: Record<string, string>,
): Promise<T> {
  const res = await fetch(path, {
    method,
    headers: {
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...extraHeaders,
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) {
    const text = await res.text();
    if (res.status === 401 && path !== '/api/login') sessionLost();
    throw new ApiError(res.status, `${method} ${path} failed (${res.status}): ${text}`);
  }
  return (await res.json()) as T;
}

const setupHeader = (code: string) => (code ? { 'x-setup-code': code } : undefined);

export const api = {
  state: () => backend<AppState>('GET', '/api/state'),
  setup: (payload: unknown, setupCode: string) =>
    backend<{ ok: true }>('POST', '/api/setup', payload, setupHeader(setupCode)),
  login: (loginKey: string, proof?: string) =>
    backend<{ ok: true }>('POST', '/api/login', { loginKey, ...(proof ? { proof } : {}) }),
  testMailbox: (mailbox: Mailbox, setupCode: string) =>
    backend<MailboxTestResult>('POST', '/api/test-mailbox', mailbox, setupHeader(setupCode)),
  discoverMailbox: (address: string, setupCode: string) =>
    backend<{ settings: MailSettings | null }>(
      'POST',
      '/api/discover-mailbox',
      { address },
      setupHeader(setupCode),
    ),
  contacts: () => backend<{ contacts: Contact[] }>('GET', '/api/contacts'),
  createContact: (c: {
    pubkey: string;
    name: string;
    theirAddress: string;
    ourAliasLocalpart?: string;
    ourAliasAddress?: string;
    relayUrl?: string;
  }) => backend<Contact>('POST', '/api/contacts', c),
  updateContact: (id: number, fields: Record<string, unknown>) =>
    backend<Contact>('PATCH', `/api/contacts/${id}`, fields),
  messages: (contactId: number) =>
    backend<{ messages: ApiMessage[] }>('GET', `/api/contacts/${contactId}/messages`),
  storeSent: (contactId: number, payloadSelf: string) =>
    backend<{ ok: true }>('POST', '/api/messages', { contactId, payloadSelf }),
  sendDirect: (contactId: number, payloadRecipient: string, payloadSelf: string) =>
    backend<{ ok: true }>('POST', '/api/send-direct', { contactId, payloadRecipient, payloadSelf }),
  pending: () => backend<{ pending: PendingItem[] }>('GET', '/api/pending'),
  deletePending: (id: number) => backend<{ ok: true }>('DELETE', `/api/pending/${id}`),
  sync: () => backend<{ ok: true }>('POST', '/api/sync'),
};

export async function relayRequest<T>(
  relayUrl: string,
  identity: Identity,
  method: 'GET' | 'POST' | 'DELETE',
  path: string,
  body?: unknown,
): Promise<T> {
  const raw = body === undefined ? '' : JSON.stringify(body);
  const headers: Record<string, string> = {
    [RELAY_AUTH_HEADER]: makeRelayAuthHeader(identity, method, path, raw),
  };
  if (body !== undefined) headers['content-type'] = 'application/json';
  const res = await fetch(relayUrl.replace(/\/+$/, '') + path, {
    method,
    headers,
    body: body === undefined ? undefined : raw,
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`relay ${method} ${path} failed (${res.status}): ${text}`);
  }
  return (await res.json()) as T;
}

/** Check that a URL really is a relay we can reach from this browser. */
export async function checkRelay(relayUrl: string, needsPickup: boolean): Promise<void> {
  let body: { ok?: unknown; domain?: unknown; pickup?: unknown };
  try {
    const res = await fetch(`${relayUrl}/healthz`, { signal: AbortSignal.timeout(10_000) });
    body = (await res.json()) as typeof body;
  } catch {
    throw new Error(`No relay answered at ${relayUrl}. Check the address.`);
  }
  if (body.ok !== true || typeof body.domain !== 'string') {
    throw new Error(`${relayUrl} is not an Enveloped relay.`);
  }
  if (needsPickup && body.pickup !== true) {
    throw new Error('This relay is an older version that cannot hold messages. Use your own email account, or ask its owner to update.');
  }
}

export interface RelayAlias {
  localpart: string;
  address: string;
}

export function registerAlias(
  relayUrl: string,
  identity: Identity,
  destination: string,
): Promise<RelayAlias> {
  return relayRequest<RelayAlias>(relayUrl, identity, 'POST', '/api/aliases', { destination });
}

export function burnAlias(relayUrl: string, identity: Identity, localpart: string): Promise<void> {
  return relayRequest<void>(relayUrl, identity, 'DELETE', `/api/aliases/${localpart}`);
}

export function relaySend(
  relayUrl: string,
  identity: Identity,
  opts: { fromLocalpart: string; to: string; payload: string },
): Promise<{ ok: true }> {
  return relayRequest<{ ok: true }>(relayUrl, identity, 'POST', '/api/send', opts);
}

export function subscribeEvents(onEvent: (type: string) => void): () => void {
  let ws: WebSocket | null = null;
  let closed = false;
  let dropped = false;
  const connect = () => {
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    ws = new WebSocket(`${proto}://${location.host}/api/events`);
    ws.onmessage = (ev) => {
      try {
        const data = JSON.parse(ev.data as string) as { type?: string };
        if (data.type) onEvent(data.type);
      } catch {
        /* ignore malformed events */
      }
    };
    ws.onopen = () => {
      // Catch up on anything that happened while we were disconnected.
      if (dropped) for (const type of ['contacts', 'pending', 'message', 'status']) onEvent(type);
      dropped = false;
    };
    ws.onclose = () => {
      if (closed) return;
      dropped = true;
      // A socket can't tell us why it was refused; an API call can, and
      // reports a lost session on the way.
      void api.contacts().catch(() => undefined);
      setTimeout(connect, 3000);
    };
  };
  connect();
  return () => {
    closed = true;
    ws?.close();
  };
}
