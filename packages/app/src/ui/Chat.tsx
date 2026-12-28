import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  decodeInvite,
  encodeInvite,
  keyFingerprint,
  makeControlEnvelope,
  makeTextEnvelope,
  openEnvelope,
  sealEnvelope,
  serializeWirePayload,
  type Envelope,
  type Identity,
} from '@enveloped/core';
import {
  api,
  burnAlias,
  registerAlias,
  relaySend,
  subscribeEvents,
  type ApiMessage,
  type AppState,
  type Contact,
  type MailStatus,
} from './api.js';

interface Props {
  state: AppState;
  identity: Identity;
}

interface DecryptedMessage {
  id: number;
  direction: 'in' | 'out';
  envelope: Envelope | null;
  createdAt: string;
}

export function Chat({ state, identity }: Props) {
  const [contacts, setContacts] = useState<Contact[]>([]);
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [messages, setMessages] = useState<ApiMessage[]>([]);
  const [draft, setDraft] = useState('');
  const [modal, setModal] = useState<'invite' | 'accept' | null>(null);
  const [banner, setBanner] = useState('');
  const [mail, setMail] = useState<MailStatus | null>(state.mail);
  const scrollRef = useRef<HTMLDivElement>(null);

  const selected = contacts.find((c) => c.id === selectedId) ?? null;
  const relayUrl = state.profile?.defaultRelayUrl ?? '';

  const refreshContacts = useCallback(async () => {
    const { contacts } = await api.contacts();
    setContacts(contacts);
  }, []);

  const refreshMail = useCallback(async () => {
    setMail((await api.state()).mail);
  }, []);

  const refreshMessages = useCallback(async () => {
    if (selectedId === null) return;
    const { messages } = await api.messages(selectedId);
    setMessages(messages);
  }, [selectedId]);

  /**
   * Invite acceptances land as "pending" payloads (unknown sender key).
   * Decrypt them here; a valid handshake becomes a contact automatically.
   */
  const processPending = useCallback(async () => {
    const { pending } = await api.pending();
    let added = false;
    for (const p of pending) {
      try {
        if (!p.payload.senderKey) continue;
        const env = openEnvelope(p.payload, p.payload.senderKey, identity);
        if (
          env.type === 'control' &&
          env.control.action === 'handshake' &&
          env.control.publicKey === p.payload.senderKey
        ) {
          await api.createContact({
            pubkey: env.control.publicKey,
            name: env.control.name,
            theirAddress: env.control.address,
            ...(p.receivedAlias
              ? {
                  ourAliasAddress: p.receivedAlias,
                  ourAliasLocalpart: p.receivedAlias.split('@')[0],
                }
              : {}),
            ...(relayUrl ? { relayUrl } : {}),
          });
          added = true;
        }
        await api.deletePending(p.id);
      } catch {
        // Not for us / corrupted — leave it; it can be inspected later.
      }
    }
    if (added) await refreshContacts();
  }, [identity, relayUrl, refreshContacts]);

  useEffect(() => {
    void refreshContacts();
    void processPending();
    void refreshMail();
    const unsubscribe = subscribeEvents((type) => {
      if (type === 'message') void refreshMessages();
      if (type === 'contacts') void refreshContacts();
      if (type === 'pending') void processPending();
      if (type === 'status') void refreshMail();
    });
    return unsubscribe;
  }, [refreshContacts, refreshMessages, processPending, refreshMail]);

  useEffect(() => {
    void refreshMessages();
  }, [refreshMessages]);

  const decrypted: DecryptedMessage[] = useMemo(() => {
    if (!selected) return [];
    return messages.map((m) => {
      try {
        const senderKey = m.direction === 'in' ? selected.pubkey : identity.publicKey;
        return { ...m, envelope: openEnvelope(m.payload, senderKey, identity) };
      } catch {
        return { ...m, envelope: null };
      }
    });
  }, [messages, selected, identity]);

  // A contact can rotate their alias; the signed-and-encrypted address-change
  // control message updates where our replies go.
  useEffect(() => {
    if (!selected) return;
    const changes = decrypted.filter(
      (m): m is DecryptedMessage & { envelope: Envelope } =>
        m.direction === 'in' &&
        m.envelope?.type === 'control' &&
        m.envelope.control.action === 'address-change',
    );
    const latest = changes[changes.length - 1];
    if (latest && latest.envelope.type === 'control' && latest.envelope.control.action === 'address-change') {
      const newAddress = latest.envelope.control.newAddress;
      if (newAddress && newAddress !== selected.theirAddress) {
        void api.updateContact(selected.id, { theirAddress: newAddress }).then(refreshContacts);
      }
    }
  }, [decrypted, selected, refreshContacts]);

  useEffect(() => {
    scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight });
  }, [decrypted.length, selectedId]);

  const send = async () => {
    if (!selected || !draft.trim()) return;
    const text = draft.trim();
    setDraft('');
    const env = makeTextEnvelope(text);
    const wireOut = serializeWirePayload(sealEnvelope(env, selected.pubkey, identity));
    const wireSelf = serializeWirePayload(sealEnvelope(env, identity.publicKey, identity));
    try {
      if (selected.ourAliasLocalpart && selected.relayUrl) {
        await relaySend(selected.relayUrl, identity, {
          fromLocalpart: selected.ourAliasLocalpart,
          to: selected.theirAddress,
          payload: wireOut,
        });
        await api.storeSent(selected.id, wireSelf);
      } else {
        await api.sendDirect(selected.id, wireOut, wireSelf);
      }
      await refreshMessages();
    } catch (err) {
      setBanner(`Send failed: ${err}`);
      setDraft(text);
    }
  };

  const rotateAlias = async () => {
    if (!selected || !selected.relayUrl || !state.mailboxAddress) return;
    try {
      const fresh = await registerAlias(selected.relayUrl, identity, state.mailboxAddress);
      const env = makeControlEnvelope({ action: 'address-change', newAddress: fresh.address });
      const wire = serializeWirePayload(sealEnvelope(env, selected.pubkey, identity));
      await relaySend(selected.relayUrl, identity, {
        fromLocalpart: fresh.localpart,
        to: selected.theirAddress,
        payload: wire,
      });
      const old = selected.ourAliasLocalpart;
      await api.updateContact(selected.id, {
        ourAliasLocalpart: fresh.localpart,
        ourAliasAddress: fresh.address,
      });
      if (old) {
        await burnAlias(selected.relayUrl, identity, old).catch(() => undefined);
      }
      await refreshContacts();
      setBanner(`Alias rotated. ${selected.name} now reaches you at ${fresh.address}; the old alias is dead.`);
    } catch (err) {
      setBanner(`Rotation failed: ${err}`);
    }
  };

  return (
    <div className="layout">
      <aside className="sidebar">
        <div className="sidebar-header">
          <div className="me">
            {state.profile?.name}
            <small title="Your public identity fingerprint — compare it with contacts out-of-band.">
              🔑 {keyFingerprint(identity.publicKey)}
            </small>
          </div>
        </div>
        <div className="contact-list">
          {contacts.map((c) => (
            <div
              key={c.id}
              className={`contact-item ${c.id === selectedId ? 'active' : ''}`}
              onClick={() => setSelectedId(c.id)}
            >
              <div className="name">{c.name}</div>
              <div className="sub">{c.theirAddress}</div>
            </div>
          ))}
          {contacts.length === 0 && (
            <div className="contact-item" style={{ cursor: 'default', color: 'var(--text-dim)' }}>
              No conversations yet. Invite someone below.
            </div>
          )}
        </div>
        <div className="sidebar-footer">
          <button onClick={() => setModal('invite')}>Invite</button>
          <button onClick={() => setModal('accept')}>Accept invite</button>
        </div>
      </aside>

      <main className="main">
        {mail?.state === 'error' && (
          <div className="mail-error" role="alert">
            New messages can't arrive: {mail.error}
          </div>
        )}
        {banner && (
          <div className="chat-header" style={{ background: 'var(--accent-soft)' }}>
            <span style={{ fontSize: 13.5 }}>{banner}</span>
            <button className="subtle" onClick={() => setBanner('')}>
              ✕
            </button>
          </div>
        )}
        {selected ? (
          <>
            <header className="chat-header">
              <div className="who">
                <div className="name">
                  {selected.name}
                  <span className="badge" title="All messages are end-to-end encrypted.">
                    E2E
                  </span>
                </div>
                <div className="alias">
                  they reach you at <code>{selected.ourAliasAddress ?? 'your real address (no alias!)'}</code>
                  {' · '}fingerprint <code>{selected.fingerprint}</code>
                </div>
              </div>
              {selected.relayUrl && (
                <button
                  onClick={rotateAlias}
                  title="Get a fresh alias for this contact and kill the old one. They're notified automatically."
                >
                  🔥 Burn &amp; rotate alias
                </button>
              )}
            </header>
            <div className="messages" ref={scrollRef}>
              {decrypted.map((m) => {
                if (!m.envelope) {
                  return (
                    <div key={m.id} className="bubble system">
                      Message could not be decrypted.
                    </div>
                  );
                }
                if (m.envelope.type === 'control') {
                  return (
                    <div key={m.id} className="bubble system">
                      {m.envelope.control.action === 'address-change'
                        ? m.direction === 'in'
                          ? `${selected.name} rotated their alias.`
                          : 'You rotated your alias.'
                        : `${selected.name} joined the conversation.`}
                    </div>
                  );
                }
                return (
                  <div key={m.id} className={`bubble ${m.direction}`}>
                    {m.envelope.body}
                    <time>{new Date(m.envelope.sentAt).toLocaleString()}</time>
                  </div>
                );
              })}
            </div>
            <div className="composer">
              <textarea
                value={draft}
                placeholder="Type a message…"
                onChange={(e) => setDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.shiftKey) {
                    e.preventDefault();
                    void send();
                  }
                }}
              />
              <button className="primary" onClick={() => void send()} disabled={!draft.trim()}>
                Send
              </button>
            </div>
          </>
        ) : (
          <div className="empty-state">
            <div style={{ fontSize: 40 }}>✉️</div>
            <div>Pick a conversation, or invite someone.</div>
          </div>
        )}
      </main>

      {modal === 'invite' && (
        <InviteModal state={state} identity={identity} onClose={() => setModal(null)} />
      )}
      {modal === 'accept' && (
        <AcceptModal
          state={state}
          identity={identity}
          onClose={() => setModal(null)}
          onAccepted={async (c) => {
            setModal(null);
            await refreshContacts();
            setSelectedId(c.id);
          }}
        />
      )}
    </div>
  );
}

function InviteModal({
  state,
  identity,
  onClose,
}: {
  state: AppState;
  identity: Identity;
  onClose: () => void;
}) {
  const [token, setToken] = useState('');
  const [error, setError] = useState('');
  const relayUrl = state.profile?.defaultRelayUrl ?? '';

  useEffect(() => {
    (async () => {
      try {
        if (!state.mailboxAddress) throw new Error('mailbox not configured');
        // A fresh alias per invite: the person you hand this to only ever
        // learns this alias, never your real address or domain.
        const alias = await registerAlias(relayUrl, identity, state.mailboxAddress);
        setToken(
          encodeInvite({
            v: 1,
            publicKey: identity.publicKey,
            address: alias.address,
            name: state.profile?.name ?? '',
          }),
        );
      } catch (err) {
        setError(String(err));
      }
    })();
  }, [relayUrl, identity, state]);

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal" onClick={(e) => e.stopPropagation()}>
        <h2>Invite someone</h2>
        <p className="hint">
          Share this invite over any channel you trust (in person is best). It contains your
          public key and a fresh alias — not your real address. When they accept, the
          conversation appears here automatically.
        </p>
        {error ? (
          <p className="error">{error}</p>
        ) : token ? (
          <>
            <div className="token-box">{token}</div>
            <div className="actions" style={{ display: 'flex', gap: 10, justifyContent: 'flex-end' }}>
              <button onClick={() => void navigator.clipboard.writeText(token)}>Copy</button>
              <button className="primary" onClick={onClose}>
                Done
              </button>
            </div>
          </>
        ) : (
          <p className="hint">Creating a fresh alias…</p>
        )}
      </div>
    </div>
  );
}

function AcceptModal({
  state,
  identity,
  onClose,
  onAccepted,
}: {
  state: AppState;
  identity: Identity;
  onClose: () => void;
  onAccepted: (c: Contact) => Promise<void>;
}) {
  const [input, setInput] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const relayUrl = state.profile?.defaultRelayUrl ?? '';

  const accept = async () => {
    setBusy(true);
    setError('');
    try {
      const invite = decodeInvite(input);
      if (!invite) throw new Error('That does not look like an Enveloped invite.');
      if (invite.publicKey === identity.publicKey) throw new Error('That is your own invite.');
      if (!state.mailboxAddress) throw new Error('mailbox not configured');
      // Set up our own alias for this contact, then handshake: they learn
      // our key, name, and alias — nothing else.
      const alias = await registerAlias(relayUrl, identity, state.mailboxAddress);
      const contact = await api.createContact({
        pubkey: invite.publicKey,
        name: invite.name,
        theirAddress: invite.address,
        ourAliasLocalpart: alias.localpart,
        ourAliasAddress: alias.address,
        relayUrl,
      });
      const env = makeControlEnvelope({
        action: 'handshake',
        publicKey: identity.publicKey,
        name: state.profile?.name ?? '',
        address: alias.address,
      });
      const wire = serializeWirePayload(
        sealEnvelope(env, invite.publicKey, identity, { includeSenderKey: true }),
      );
      await relaySend(relayUrl, identity, {
        fromLocalpart: alias.localpart,
        to: invite.address,
        payload: wire,
      });
      await onAccepted(contact);
    } catch (err) {
      setError(String(err));
      setBusy(false);
    }
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal" onClick={(e) => e.stopPropagation()}>
        <h2>Accept an invite</h2>
        <p className="hint">Paste the invite you received.</p>
        <textarea
          rows={4}
          value={input}
          autoFocus
          onChange={(e) => setInput(e.target.value)}
          style={{ fontFamily: 'monospace', fontSize: 12 }}
        />
        {error && <p className="error">{error}</p>}
        <div className="actions" style={{ display: 'flex', gap: 10, justifyContent: 'flex-end', marginTop: 14 }}>
          <button onClick={onClose}>Cancel</button>
          <button className="primary" disabled={!input.trim() || busy} onClick={() => void accept()}>
            {busy ? 'Connecting…' : 'Accept'}
          </button>
        </div>
      </div>
    </div>
  );
}
