import Database from 'better-sqlite3';
import type { HeldMessage } from '@enveloped/core';

/** Limits on what one uncollected box, or all of them together, can use. */
const MAX_BOX_MESSAGES = 2000;
const MAX_BOX_BYTES = 50 * 1024 * 1024;
const MAX_TOTAL_BYTES = 5 * 1024 * 1024 * 1024;
const HOLD_DAYS = 60;

export interface AliasRow {
  localpart: string;
  destination: string;
  owner_pubkey: string;
  active: number;
  created_at: string;
}

export interface RelayDb {
  createAlias(localpart: string, destination: string, ownerPubkey: string): boolean;
  getAlias(localpart: string): AliasRow | undefined;
  deactivateAlias(localpart: string, ownerPubkey: string): boolean;
  listAliases(ownerPubkey: string): AliasRow[];
  /** Returns false when the box is full. */
  holdMessage(box: string, m: Omit<HeldMessage, 'id'>): boolean;
  listHeld(box: string): HeldMessage[];
  dropHeld(box: string, id: number): void;
  close(): void;
}

export function openRelayDb(path: string): RelayDb {
  const db = new Database(path);
  db.pragma('journal_mode = WAL');
  db.exec(`
    CREATE TABLE IF NOT EXISTS aliases (
      localpart TEXT PRIMARY KEY,
      destination TEXT NOT NULL,
      owner_pubkey TEXT NOT NULL,
      active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
    );
    CREATE INDEX IF NOT EXISTS idx_aliases_owner ON aliases(owner_pubkey);
    CREATE TABLE IF NOT EXISTS held (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      box TEXT NOT NULL,
      alias TEXT NOT NULL,
      payload TEXT NOT NULL,
      message_id TEXT,
      size INTEGER NOT NULL,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
    );
    CREATE INDEX IF NOT EXISTS idx_held_box ON held(box, id);
  `);

  const insert = db.prepare(
    'INSERT OR IGNORE INTO aliases (localpart, destination, owner_pubkey) VALUES (?, ?, ?)',
  );
  const get = db.prepare('SELECT * FROM aliases WHERE localpart = ?');
  const deactivate = db.prepare(
    'UPDATE aliases SET active = 0 WHERE localpart = ? AND owner_pubkey = ?',
  );
  const list = db.prepare('SELECT * FROM aliases WHERE owner_pubkey = ? ORDER BY created_at');

  const held = {
    insert: db.prepare(
      'INSERT INTO held (box, alias, payload, message_id, size) VALUES (?, ?, ?, ?, ?)',
    ),
    usage: db.prepare('SELECT COUNT(*) AS n, COALESCE(SUM(size), 0) AS bytes FROM held WHERE box = ?'),
    total: db.prepare('SELECT COALESCE(SUM(size), 0) AS bytes FROM held'),
    // Bounded, so collecting a large backlog takes several small answers.
    list: db.prepare(
      'SELECT id, alias, payload, message_id AS messageId FROM held WHERE box = ? ORDER BY id LIMIT 50',
    ),
    drop: db.prepare('DELETE FROM held WHERE box = ? AND id = ?'),
    expire: db.prepare(
      `DELETE FROM held WHERE created_at < strftime('%Y-%m-%dT%H:%M:%fZ','now','-${HOLD_DAYS} days')`,
    ),
  };

  return {
    holdMessage: (box, m) => {
      held.expire.run();
      const size = Buffer.byteLength(m.payload);
      const used = held.usage.get(box) as { n: number; bytes: number };
      const total = held.total.get() as { bytes: number };
      if (
        used.n >= MAX_BOX_MESSAGES ||
        used.bytes + size > MAX_BOX_BYTES ||
        total.bytes + size > MAX_TOTAL_BYTES
      ) {
        return false;
      }
      held.insert.run(box, m.alias, m.payload, m.messageId, size);
      return true;
    },
    listHeld: (box) => held.list.all(box) as HeldMessage[],
    dropHeld: (box, id) => {
      held.drop.run(box, id);
    },
    createAlias: (localpart, destination, ownerPubkey) =>
      insert.run(localpart, destination, ownerPubkey).changes > 0,
    getAlias: (localpart) => get.get(localpart) as AliasRow | undefined,
    deactivateAlias: (localpart, ownerPubkey) => deactivate.run(localpart, ownerPubkey).changes > 0,
    listAliases: (ownerPubkey) => list.all(ownerPubkey) as AliasRow[],
    close: () => db.close(),
  };
}
