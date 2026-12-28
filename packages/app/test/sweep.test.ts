import { describe, expect, it } from 'vitest';
import { generateIdentity, makeTextEnvelope, sealEnvelope, serializeWirePayload } from '@enveloped/core';
import { openAppDb } from '../src/server/db.js';
import { MailBridge } from '../src/server/mail.js';

/** Just enough of ImapFlow for a sweep, with a real mutex and slow fetches. */
function fakeClient(mail: Array<{ uid: number; raw: string }>, uidValidity = 1n) {
  let tail = Promise.resolve();
  const calls = { full: [] as number[], idle: 0 };
  return {
    calls,
    mailbox: { uidValidity },
    async getMailboxLock() {
      const before = tail;
      let release!: () => void;
      tail = new Promise((r) => (release = r));
      await before;
      return { release };
    },
    async *fetch(range: string) {
      const from = Number(range.split(':')[0]);
      for (const m of mail.filter((x) => x.uid >= from)) {
        await new Promise((r) => setTimeout(r, 2));
        const header = m.raw.includes('X-Enveloped') ? 'X-Enveloped: v1\r\n' : '\r\n';
        yield { uid: m.uid, headers: Buffer.from(header) };
      }
    },
    async fetchOne(uid: string) {
      calls.full.push(Number(uid));
      return { source: Buffer.from(mail.find((m) => m.uid === Number(uid))!.raw) };
    },
    async idle() {
      calls.idle++;
    },
  };
}

function setup() {
  const db = openAppDb(':memory:');
  const server = { host: 'h', port: 993, secure: true, user: 'u', pass: 'p' };
  db.setSetting('mailbox', JSON.stringify({ address: 'a@b.test', imap: server, smtp: server }));
  const me = generateIdentity();
  const bob = generateIdentity();
  const contact = db.upsertContact({ pubkey: bob.publicKey, name: 'Bob', theirAddress: 'b@r.test' });
  const ours = (uid: number) => ({
    uid,
    raw: `Message-ID: <${uid}@r.test>\r\nX-Enveloped: v1\r\n\r\n${serializeWirePayload(
      sealEnvelope(makeTextEnvelope(`m${uid}`), me.publicKey, bob),
    )}`,
  });
  const plain = (uid: number) => ({ uid, raw: 'Subject: hi\r\n\r\nhello' });
  const bridge = new MailBridge(db, () => undefined, () => undefined);
  const use = (client: unknown) => ((bridge as unknown as { client: unknown }).client = client);
  return { db, contact, bridge, ours, plain, use };
}

describe('sweep', () => {
  it('handles each message once when sweeps overlap, and downloads only our mail', async () => {
    const { db, contact, bridge, ours, plain, use } = setup();
    const client = fakeClient([plain(1), ours(2), plain(3), ours(4), plain(5)]);
    use(client);
    await Promise.all([bridge.sweep(), bridge.sweep(), bridge.sweep()]);
    expect(client.calls.full).toEqual([2, 4]);
    expect(client.calls.idle).toBeGreaterThan(0);
    expect(db.listMessages(contact.id)).toHaveLength(2);
  });

  it('starts over when the mailbox is rebuilt, without duplicating', async () => {
    const { db, contact, bridge, ours, use } = setup();
    use(fakeClient([ours(8), ours(9)], 1n));
    await bridge.sweep();
    const kept = { ...ours(9), uid: 1 };
    use(fakeClient([kept, ours(2)], 2n));
    await bridge.sweep();
    expect(db.listMessages(contact.id)).toHaveLength(3);
  });
});
