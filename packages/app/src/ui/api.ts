/**
 * Browser-side API clients: the app's own backend, and relay servers.
 * Relay requests are signed here because the identity key exists only in
 * the browser.
 */
import {
  RELAY_AUTH_HEADER,
  makeRelayAuthHeader,
  type Identity,
  type LockedIdentity,
  type WirePayload,
} from '@enveloped/core';

export interface Profile {
  name: string;
  defaultRelayUrl: string;
}

export interface AppState {
  setup: boolean;
  lockedIdentity: LockedIdentity | null;
  profile: Profile | null;
  mailboxAddress: string | null;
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

async function backend<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(path, {
    method,
    headers: body !== undefined ? { 'content-type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`${method} ${path} failed (${res.status}): ${text}`);
  }
  return (await res.json()) as T;
}

export const api = {
  state: () => backend<AppState>('GET', '/api/state'),
  setup: (payload: unknown) => backend<{ ok: true }>('POST', '/api/setup', payload),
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
    ws.onclose = () => {
      if (!closed) setTimeout(connect, 3000);
    };
  };
  connect();
  return () => {
    closed = true;
    ws?.close();
  };
}
