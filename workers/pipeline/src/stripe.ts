// A small Stripe client for the Worker: form-encoded requests over fetch, and webhook
// signature checks. No SDK: the Worker needs five endpoints, and the SDK's Node shims add
// weight and startup time for nothing.
export const STRIPE_API = 'https://api.stripe.com';

export type Params = Record<string, unknown>;

/** Stripe's form encoding: nested objects as a[b], arrays as a[0]. Undefined is left out. */
export function formEncode(params: Params): string {
  const pairs: string[] = [];
  const add = (key: string, value: unknown) => {
    if (value === undefined || value === null) return;
    if (Array.isArray(value)) {
      value.forEach((item, index) => add(`${key}[${index}]`, item));
    } else if (typeof value === 'object') {
      for (const [inner, item] of Object.entries(value as Params)) {
        add(`${key}[${inner}]`, item);
      }
    } else {
      pairs.push(
        `${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`
      );
    }
  };
  for (const [key, value] of Object.entries(params)) add(key, value);
  return pairs.join('&');
}

export class StripeError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string
  ) {
    super(message);
  }
}

export interface StripeOptions {
  /** Makes a retried POST a no-op at Stripe (24 hours). */
  idempotencyKey?: string;
  fetcher?: typeof fetch;
  /** Another API host: a fake Stripe in local end-to-end tests. */
  apiBase?: string;
}

export async function stripe<T = Record<string, unknown>>(
  secretKey: string,
  method: 'GET' | 'POST' | 'DELETE',
  path: string,
  params: Params = {},
  options: StripeOptions = {}
): Promise<T> {
  const body = formEncode(params);
  const url =
    method === 'GET' && body
      ? `${options.apiBase ?? STRIPE_API}${path}?${body}`
      : `${options.apiBase ?? STRIPE_API}${path}`;
  const headers: Record<string, string> = {
    authorization: `Bearer ${secretKey}`,
  };
  if (method !== 'GET') {
    headers['content-type'] = 'application/x-www-form-urlencoded';
  }
  if (options.idempotencyKey) {
    headers['idempotency-key'] = options.idempotencyKey;
  }
  const res = await (options.fetcher ?? fetch)(url, {
    method,
    headers,
    body: method === 'GET' ? undefined : body,
  });
  const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) {
    const error = (json.error ?? {}) as Record<string, unknown>;
    throw new StripeError(
      res.status,
      String(error.code ?? error.type ?? 'stripe_error'),
      String(error.message ?? `Stripe answered ${res.status}`)
    );
  }
  return json as T;
}

const hex = (bytes: ArrayBuffer) =>
  [...new Uint8Array(bytes)]
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');

function sameText(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** The v1 signature Stripe puts in `Stripe-Signature` for a payload at time `t`. */
export async function stripeSignature(
  secret: string,
  timestamp: number,
  payload: string
): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  return hex(
    await crypto.subtle.sign(
      'HMAC',
      key,
      new TextEncoder().encode(`${timestamp}.${payload}`)
    )
  );
}

/**
 * Checks a webhook's `Stripe-Signature` header (t=..., v1=...): one v1 must match and t must
 * be within `toleranceSeconds` of now, which stops a captured delivery being replayed later.
 */
export async function verifyStripeSignature(
  payload: string,
  header: string | null,
  secret: string,
  nowSeconds = Math.floor(Date.now() / 1000),
  toleranceSeconds = 300
): Promise<boolean> {
  if (!header) return false;
  let timestamp = NaN;
  const signatures: string[] = [];
  for (const part of header.split(',')) {
    const [key, value] = part.split('=', 2).map((s) => s.trim());
    if (key === 't') timestamp = Number(value);
    if (key === 'v1' && value) signatures.push(value);
  }
  if (!Number.isInteger(timestamp) || !signatures.length) return false;
  if (Math.abs(nowSeconds - timestamp) > toleranceSeconds) return false;
  const expected = await stripeSignature(secret, timestamp, payload);
  return signatures.some((signature) => sameText(signature, expected));
}
