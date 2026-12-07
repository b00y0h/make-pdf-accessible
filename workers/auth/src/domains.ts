// Email domains a tenant claims (ADR-0007, research item 4). A DNS TXT record proves
// ownership before a domain routes sign-in to the tenant's identity provider, lets SSO users
// join the tenant, or blocks password sign-in when the tenant requires SSO. Consumer mail
// domains can never be claimed.

/** The TXT record name is `_mpa-verify.<domain>`; its value is the token we issued. */
export const VERIFY_LABEL = '_mpa-verify';

// Shared mailbox providers: anyone can get an address there, so no tenant may own one.
const CONSUMER = new Set([
  'gmail.com',
  'googlemail.com',
  'outlook.com',
  'hotmail.com',
  'live.com',
  'msn.com',
  'yahoo.com',
  'ymail.com',
  'aol.com',
  'icloud.com',
  'me.com',
  'mac.com',
  'proton.me',
  'protonmail.com',
  'gmx.com',
  'gmx.net',
  'mail.com',
  'zoho.com',
  'yandex.com',
  'fastmail.com',
  'hey.com',
  'qq.com',
  '163.com',
]);

// Reserved for testing (RFC 2606, RFC 6761): never resolvable, so safe to trust locally.
const TEST_SUFFIXES = ['.test', '.example', '.localhost', '.invalid'];
const TEST_EXACT = new Set([
  'example.com',
  'example.org',
  'example.net',
  'example.edu',
]);

const DOMAIN =
  /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/;

export function normalizeDomain(value: string): string | null {
  const domain = value.trim().toLowerCase().replace(/\.$/, '');
  if (domain.length > 253 || !DOMAIN.test(domain)) return null;
  return domain;
}

/** The domain part of an e-mail address, lower-cased, or null if it is not one. */
export function emailDomain(email: string): string | null {
  const at = email.lastIndexOf('@');
  if (at < 1) return null;
  return normalizeDomain(email.slice(at + 1));
}

export const isConsumerDomain = (domain: string): boolean =>
  CONSUMER.has(domain);

export const isTestDomain = (domain: string): boolean =>
  TEST_EXACT.has(domain) || TEST_SUFFIXES.some((s) => domain.endsWith(s));

export function newVerificationToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(18));
  return `mpa-verify=${btoa(String.fromCharCode(...bytes)).replace(/[+/=]/g, '')}`;
}

interface DohAnswer {
  type: number;
  data: string;
}

/** TXT strings of `name`, joined per record, from DNS over HTTPS. */
export async function resolveTxt(
  name: string,
  fetcher: typeof fetch = fetch
): Promise<string[]> {
  const url = `https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(name)}&type=TXT`;
  const response = await fetcher(url, {
    headers: { accept: 'application/dns-json' },
  });
  if (!response.ok)
    throw new Error(`DNS lookup failed with HTTP ${response.status}`);
  const body = (await response.json()) as {
    Status: number;
    Answer?: DohAnswer[];
  };
  if (body.Status !== 0) return [];
  return (body.Answer ?? [])
    .filter((a) => a.type === 16)
    .map((a) => parseTxtData(a.data));
}

/** `"part one" "part two"` → `part onepart two` (a TXT record split into strings). */
export function parseTxtData(data: string): string {
  const parts = [...data.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((m) =>
    (m[1] ?? '').replace(/\\(.)/g, '$1')
  );
  return parts.length ? parts.join('') : data;
}

export async function hasVerificationRecord(
  domain: string,
  token: string,
  fetcher: typeof fetch = fetch
): Promise<boolean> {
  const records = await resolveTxt(`${VERIFY_LABEL}.${domain}`, fetcher);
  return records.some((r) => r.trim() === token);
}
