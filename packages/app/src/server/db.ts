import Database from 'better-sqlite3';
import { keyFingerprint } from '@enveloped/core';

/** Bounds what strangers who learn an alias can make us store. */
const MAX_UNMATCHED = 2000;

export interface ContactRow {
  id: number;
  pubkey: string;
  name: string;
  their_address: string;
  our_alias_localpart: string | null;
  our_alias_address: string | null;
  relay_url: string | null;
  created_at: string;
}

export interface MessageRow {
  id: number;
  contact_id: number;
  direction: 'in' | 'out';
  /** Serialized WirePayload — always ciphertext, decrypted only in the browser. */
  payload: string;
  message_id: string | null;
  created_at: string;
}

export interface PendingRow {
  id: number;
  payload: string;
  received_alias: string | null;
  created_at: string;
}

export interface AppDb {
  getSetting(key: string): string | undefined;
  setSetting(key: string, value: string): void;
  listContacts(): ContactRow[];
  getContact(id: number): ContactRow | undefined;
  getContactByPubkey(pubkey: string): ContactRow | undefined;
  upsertContact(c: {
    pubkey: string;
    name: string;
    theirAddress: string;
    ourAliasLocalpart?: string | null;
    ourAliasAddress?: string | null;
    relayUrl?: string | null;
  }): ContactRow;
  updateContact(
    id: number,
    fields: Partial<{
      name: string;
      theirAddress: string;
      ourAliasLocalpart: string | null;
      ourAliasAddress: string | null;
      relayUrl: string | null;
    }>,
  ): boolean;
  listMessages(contactId: number): MessageRow[];
  insertMessage(m: {
    contactId: number;
    direction: 'in' | 'out';
    payload: string;
    messageId?: string | null;
  }): boolean;
  listPending(): PendingRow[];
  insertPending(payload: string, receivedAlias: string | null, messageId: string | null): boolean;
  deletePending(id: number): boolean;
  /**
   * Hold a message whose sender isn't a contact yet. It moves into the
   * conversation as soon as a contact with that key fingerprint exists.
   */
  insertUnmatched(senderFingerprint: string, payload: string, messageId: string | null): boolean;
  close(): void;
}

export function openAppDb(path: string): AppDb {
  const db = new Database(path);
  db.pragma('journal_mode = WAL');
  db.exec(`
    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS contacts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      pubkey TEXT UNIQUE NOT NULL,
      name TEXT NOT NULL,
      their_address TEXT NOT NULL,
      our_alias_localpart TEXT,
      our_alias_address TEXT,
      relay_url TEXT,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
    );
    CREATE TABLE IF NOT EXISTS messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      contact_id INTEGER NOT NULL REFERENCES contacts(id),
      direction TEXT NOT NULL CHECK (direction IN ('in','out')),
      payload TEXT NOT NULL,
      message_id TEXT,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_messages_mid ON messages(message_id) WHERE message_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_messages_contact ON messages(contact_id);
    CREATE TABLE IF NOT EXISTS pending (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      payload TEXT NOT NULL,
      received_alias TEXT,
      message_id TEXT UNIQUE,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
    );
    CREATE TABLE IF NOT EXISTS unmatched (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      sender_fp TEXT NOT NULL,
      payload TEXT NOT NULL,
      message_id TEXT UNIQUE,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
    );
    CREATE INDEX IF NOT EXISTS idx_unmatched_fp ON unmatched(sender_fp);
  `);

  const stmts = {
    getSetting: db.prepare('SELECT value FROM settings WHERE key = ?'),
    setSetting: db.prepare(
      'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    ),
    listContacts: db.prepare('SELECT * FROM contacts ORDER BY created_at'),
    getContact: db.prepare('SELECT * FROM contacts WHERE id = ?'),
    getContactByPubkey: db.prepare('SELECT * FROM contacts WHERE pubkey = ?'),
    insertContact: db.prepare(`
      INSERT INTO contacts (pubkey, name, their_address, our_alias_localpart, our_alias_address, relay_url)
      VALUES (@pubkey, @name, @theirAddress, @ourAliasLocalpart, @ourAliasAddress, @relayUrl)
      ON CONFLICT(pubkey) DO UPDATE SET
        name = excluded.name,
        their_address = excluded.their_address,
        our_alias_localpart = COALESCE(excluded.our_alias_localpart, contacts.our_alias_localpart),
        our_alias_address = COALESCE(excluded.our_alias_address, contacts.our_alias_address),
        relay_url = COALESCE(excluded.relay_url, contacts.relay_url)
    `),
    listMessages: db.prepare('SELECT * FROM messages WHERE contact_id = ? ORDER BY id'),
    insertMessage: db.prepare(
      'INSERT OR IGNORE INTO messages (contact_id, direction, payload, message_id) VALUES (?, ?, ?, ?)',
    ),
    listPending: db.prepare('SELECT id, payload, received_alias, created_at FROM pending ORDER BY id'),
    insertPending: db.prepare(
      'INSERT OR IGNORE INTO pending (payload, received_alias, message_id) VALUES (?, ?, ?)',
    ),
    deletePending: db.prepare('DELETE FROM pending WHERE id = ?'),
    insertUnmatched: db.prepare(
      'INSERT OR IGNORE INTO unmatched (sender_fp, payload, message_id) VALUES (?, ?, ?)',
    ),
    trimUnmatched: db.prepare(
      'DELETE FROM unmatched WHERE id NOT IN (SELECT id FROM unmatched ORDER BY id DESC LIMIT ?)',
    ),
    claimUnmatched: db.prepare(`
      INSERT OR IGNORE INTO messages (contact_id, direction, payload, message_id, created_at)
      SELECT ?, 'in', payload, message_id, created_at FROM unmatched WHERE sender_fp = ? ORDER BY id
    `),
    clearUnmatched: db.prepare('DELETE FROM unmatched WHERE sender_fp = ?'),
  };

  const claimUnmatched = db.transaction((contactId: number, fingerprint: string) => {
    stmts.claimUnmatched.run(contactId, fingerprint);
    stmts.clearUnmatched.run(fingerprint);
  });

  return {
    getSetting: (key) => (stmts.getSetting.get(key) as { value: string } | undefined)?.value,
    setSetting: (key, value) => {
      stmts.setSetting.run(key, value);
    },
    listContacts: () => stmts.listContacts.all() as ContactRow[],
    getContact: (id) => stmts.getContact.get(id) as ContactRow | undefined,
    getContactByPubkey: (pk) => stmts.getContactByPubkey.get(pk) as ContactRow | undefined,
    upsertContact: (c) => {
      stmts.insertContact.run({
        pubkey: c.pubkey,
        name: c.name,
        theirAddress: c.theirAddress,
        ourAliasLocalpart: c.ourAliasLocalpart ?? null,
        ourAliasAddress: c.ourAliasAddress ?? null,
        relayUrl: c.relayUrl ?? null,
      });
      const contact = stmts.getContactByPubkey.get(c.pubkey) as ContactRow;
      claimUnmatched(contact.id, keyFingerprint(c.pubkey));
      return contact;
    },
    updateContact: (id, fields) => {
      const map: Record<string, string> = {
        name: 'name',
        theirAddress: 'their_address',
        ourAliasLocalpart: 'our_alias_localpart',
        ourAliasAddress: 'our_alias_address',
        relayUrl: 'relay_url',
      };
      const sets: string[] = [];
      const values: unknown[] = [];
      for (const [k, col] of Object.entries(map)) {
        if (k in fields) {
          sets.push(`${col} = ?`);
          values.push((fields as Record<string, unknown>)[k]);
        }
      }
      if (sets.length === 0) return false;
      values.push(id);
      return db.prepare(`UPDATE contacts SET ${sets.join(', ')} WHERE id = ?`).run(...values).changes > 0;
    },
    listMessages: (contactId) => stmts.listMessages.all(contactId) as MessageRow[],
    insertMessage: (m) =>
      stmts.insertMessage.run(m.contactId, m.direction, m.payload, m.messageId ?? null).changes > 0,
    listPending: () => stmts.listPending.all() as PendingRow[],
    insertPending: (payload, receivedAlias, messageId) =>
      stmts.insertPending.run(payload, receivedAlias, messageId).changes > 0,
    insertUnmatched: (senderFingerprint, payload, messageId) => {
      const added = stmts.insertUnmatched.run(senderFingerprint, payload, messageId).changes > 0;
      if (added) stmts.trimUnmatched.run(MAX_UNMATCHED);
      return added;
    },
    deletePending: (id) => stmts.deletePending.run(id).changes > 0,
    close: () => db.close(),
  };
}
