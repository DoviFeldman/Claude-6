import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { DKIM_FILE, dkimPublicKey, ensureDkimKey, loadDkimKey } from '../src/dkim.js';
import { checkDns, type DnsLookup } from '../src/dns.js';

describe('relay setup', () => {
  it('creates one private DKIM key and keeps it', () => {
    const dir = mkdtempSync(join(tmpdir(), 'relay-'));
    try {
      expect(loadDkimKey(dir)).toBeNull();
      const key = ensureDkimKey(dir);
      expect(ensureDkimKey(dir)).toBe(key);
      expect(statSync(join(dir, DKIM_FILE)).mode & 0o077).toBe(0);
      expect(dkimPublicKey(key)).toMatch(/^MII/);
    } finally {
      rmSync(dir, { recursive: true });
    }
  });

  const good: DnsLookup = {
    addresses: async () => ['192.0.2.1'],
    mx: async () => ['Relay.test.'],
    ptr: async () => ['relay.test'],
    txt: async (n) =>
      n.startsWith('_dmarc')
        ? ['v=DMARC1; p=quarantine']
        : n.includes('_domainkey')
          ? ['v=DKIM1; k=rsa; p=KEY']
          : ['some-verification', 'v=spf1 a -all'],
  };
  const opts = { domain: 'relay.test', selector: 'env', dkimPublicKey: 'KEY' };

  it('passes a complete setup', async () => {
    expect((await checkDns(opts, good)).filter((r) => !r.ok)).toEqual([]);
  });

  it('flags missing and mismatched records', async () => {
    const none = async () => [];
    const empty = await checkDns(opts, { addresses: none, mx: none, ptr: none, txt: none });
    expect(empty.every((r) => !r.ok)).toBe(true);
    const wrongKey = await checkDns({ ...opts, dkimPublicKey: 'OTHER' }, good);
    expect(wrongKey.filter((r) => !r.ok).map((r) => r.name)).toEqual(['env._domainkey.relay.test']);
  });
});
