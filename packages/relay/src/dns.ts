/** The DNS records a relay needs, and whether the world can see them. */
import { Resolver } from 'node:dns/promises';

export interface DnsLookup {
  mx(name: string): Promise<string[]>;
  addresses(name: string): Promise<string[]>;
  txt(name: string): Promise<string[]>;
  ptr(ip: string): Promise<string[]>;
}

export interface RecordCheck {
  type: string;
  name: string;
  value: string;
  ok: boolean;
  /** What is wrong, when ok is false. */
  problem?: string;
}

/** Missing records are an answer; a resolver we can't reach is not. */
async function orEmpty<T>(lookup: Promise<T[]>): Promise<T[]> {
  try {
    return await lookup;
  } catch (err) {
    const code = (err as { code?: string }).code;
    if (code === 'ENOTFOUND' || code === 'ENODATA') return [];
    throw err;
  }
}

export function realLookup(): DnsLookup {
  const r = new Resolver({ timeout: 4000, tries: 2 });
  return {
    mx: async (n) => (await orEmpty(r.resolveMx(n))).map((m) => m.exchange),
    addresses: async (n) =>
      (await Promise.all([orEmpty(r.resolve4(n)), orEmpty(r.resolve6(n))])).flat(),
    txt: async (n) => (await orEmpty(r.resolveTxt(n))).map((parts) => parts.join('')),
    ptr: (ip) => orEmpty(r.reverse(ip)),
  };
}

const sameName = (a: string, b: string) =>
  a.replace(/\.$/, '').toLowerCase() === b.replace(/\.$/, '').toLowerCase();

export async function checkDns(
  opts: { domain: string; selector: string; dkimPublicKey: string },
  dns: DnsLookup,
): Promise<RecordCheck[]> {
  const { domain, selector, dkimPublicKey } = opts;
  const dkimName = `${selector}._domainkey.${domain}`;
  const [addresses, mx, txt, dkim, dmarc] = await Promise.all([
    dns.addresses(domain),
    dns.mx(domain),
    dns.txt(domain),
    dns.txt(dkimName),
    dns.txt(`_dmarc.${domain}`),
  ]);
  const ptrs = await Promise.all(addresses.map((ip) => dns.ptr(ip)));
  const badPtr = addresses.filter((_, i) => !ptrs[i].some((n) => sameName(n, domain)));

  const check = (type: string, name: string, value: string, problem: string | null) => ({
    type,
    name,
    value,
    ok: problem === null,
    ...(problem === null ? {} : { problem }),
  });

  const spf = txt.filter((t) => /^v=spf1(\s|$)/i.test(t));
  const spfProblem =
    spf.length === 0
      ? 'not found'
      : spf.length > 1
        ? 'more than one SPF record; only one is allowed'
        : /\s[~-]all$/i.test(spf[0].trim())
          ? null
          : `found "${spf[0]}", which should end in -all`;

  const published = dkim
    .map((t) => /(?:^|;)\s*p=([^;]*)/i.exec(t)?.[1].replace(/\s+/g, ''))
    .filter((p) => p !== undefined);

  return [
    check('A', domain, "this server's public IP address", addresses.length ? null : 'not found'),
    check(
      'MX',
      domain,
      `10 ${domain}`,
      mx.length === 0
        ? 'not found'
        : mx.some((m) => sameName(m, domain))
          ? null
          : `points to ${mx.join(', ')}`,
    ),
    check('TXT', domain, 'v=spf1 a -all', spfProblem),
    check(
      'TXT',
      dkimName,
      `v=DKIM1; k=rsa; p=${dkimPublicKey}`,
      published.length === 0
        ? 'not found'
        : published.includes(dkimPublicKey)
          ? null
          : "published key doesn't match this relay's key",
    ),
    check(
      'TXT',
      `_dmarc.${domain}`,
      'v=DMARC1; p=quarantine',
      dmarc.some((t) => /^v=DMARC1/i.test(t)) ? null : 'not found',
    ),
    check(
      'PTR',
      addresses.join(', ') || "this server's IP address",
      domain,
      addresses.length === 0
        ? 'add the A record first'
        : badPtr.length === 0
          ? null
          : `${badPtr.join(', ')} doesn't point back to ${domain}`,
    ),
  ];
}
