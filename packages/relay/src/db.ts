import Database from 'better-sqlite3';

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
  `);

  const insert = db.prepare(
    'INSERT OR IGNORE INTO aliases (localpart, destination, owner_pubkey) VALUES (?, ?, ?)',
  );
  const get = db.prepare('SELECT * FROM aliases WHERE localpart = ?');
  const deactivate = db.prepare(
    'UPDATE aliases SET active = 0 WHERE localpart = ? AND owner_pubkey = ?',
  );
  const list = db.prepare('SELECT * FROM aliases WHERE owner_pubkey = ? ORDER BY created_at');

  return {
    createAlias: (localpart, destination, ownerPubkey) =>
      insert.run(localpart, destination, ownerPubkey).changes > 0,
    getAlias: (localpart) => get.get(localpart) as AliasRow | undefined,
    deactivateAlias: (localpart, ownerPubkey) => deactivate.run(localpart, ownerPubkey).changes > 0,
    listAliases: (ownerPubkey) => list.all(ownerPubkey) as AliasRow[],
    close: () => db.close(),
  };
}
