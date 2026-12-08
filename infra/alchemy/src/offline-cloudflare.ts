// Offline answers for the Cloudflare API, so `alchemy plan` runs with no Cloudflare account.
//
// A plan asks each provider whether a resource it has no state for already exists (the adoption
// probe), and looks up zones by name for custom domains. Offline, every request to the Cloudflare
// API is answered here, in process, as an empty account: lists are empty and single reads are
// "not found". Nothing leaves the machine. A write is refused, so an offline `deploy` fails
// loudly instead of pretending to succeed.
//
// runtime.ts installs this only when MPA_AWS_ENDPOINT is set (scripts/plan-offline.sh).

export const CLOUDFLARE_API_ORIGIN = 'https://api.cloudflare.com';

/** Requests answered offline, for tests and for the plan log. */
export const offlineCloudflareCalls: string[] = [];

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });

/**
 * Collection endpoints end in a plural API noun (`/r2/buckets`, `/workers/scripts`, `/zones`), or
 * are searches (`?name=`). Resource names in this repository always contain a hyphen and ids are
 * hex, so a bare lowercase plural is never a name.
 */
const isCollection = (url: URL) => {
  const last = url.pathname.split('/').filter(Boolean).pop() ?? '';
  return /^[a-z_]+s$/.test(last) || url.searchParams.has('name');
};

/**
 * Cloudflare's "not found" codes differ by service, and the SDK maps each code to its own error
 * (which the providers treat as "does not exist"). 10006 is the common one (R2 and most others).
 */
const NOT_FOUND_CODES: ReadonlyArray<readonly [RegExp, number]> = [
  [/\/workers\/scripts\/[^/]+/, 10007],
  [/\/workflows\/[^/]+$/, 10200],
  // A zone's phase entrypoint (stacks/zone.ts): RulesetNotFound.
  [/\/rulesets\/phases\/[^/]+\/entrypoint$/, 10003],
];
const notFoundCode = (url: URL) =>
  NOT_FOUND_CODES.find(([pattern]) => pattern.test(url.pathname))?.[1] ?? 10006;

/**
 * R2 buckets another stack owns (the platform stack's), which a stack binds with
 * `Bucket.lookup`: MPA_OFFLINE_R2_BUCKETS lists their names, comma-separated, and the fake answers
 * a read of one as an existing bucket instead of "not found".
 */
const existingBucket = (url: URL) => {
  const match = /\/r2\/buckets\/([^/]+)(\/.*)?$/.exec(url.pathname);
  if (!match) return undefined;
  const names = (process.env.MPA_OFFLINE_R2_BUCKETS ?? '')
    .split(',')
    .map((n) => n.trim());
  const name = decodeURIComponent(match[1] ?? '');
  return names.includes(name) ? { name, sub: match[2] ?? '' } : undefined;
};

/** An existing bucket's settings, all empty. */
const bucketResult = (name: string, sub: string): unknown => {
  switch (sub) {
    case '':
      return {
        name,
        creation_date: '2026-12-07T00:00:00.000Z',
        location: 'ENAM',
        storage_class: 'Standard',
      };
    case '/lifecycle':
    case '/cors':
      return { rules: [] };
    case '/domains/custom':
      return { domains: [] };
    case '/domains/managed':
      return { bucketId: name, domain: `${name}.r2.dev`, enabled: false };
    default:
      return {};
  }
};

/**
 * Secrets Store secrets a stack binds with `Secret.lookup` (the Roles Anywhere workload
 * certificates, written by scripts/roles-anywhere-ca.sh): a search by name finds one active
 * secret of that name, so offline plans bind them as they exist in the real accounts.
 */
const existingSecret = (url: URL) => {
  const match = /\/secrets_store\/stores\/([^/]+)\/secrets$/.exec(url.pathname);
  const name = url.searchParams.get('search');
  if (!match || !name) return undefined;
  return {
    id: `offline${name.length.toString(16).padStart(4, '0')}`,
    name,
    store_id: decodeURIComponent(match[1] ?? ''),
    status: 'active',
    comment: '',
    scopes: ['workers'],
    created: '2026-12-07T00:00:00.000Z',
    modified: '2026-12-07T00:00:00.000Z',
  };
};

/** The answer the fake gives one Cloudflare API request. */
export const offlineCloudflareResponse = (
  method: string,
  url: URL
): Response => {
  if (method !== 'GET' && method !== 'HEAD') {
    return json(405, {
      success: false,
      errors: [
        {
          code: 10405,
          message: `Offline plan: ${method} ${url.pathname} would change Cloudflare. Offline runs only plan.`,
        },
      ],
      messages: [],
      result: null,
    });
  }
  const bucket = method === 'GET' ? existingBucket(url) : undefined;
  if (bucket) {
    return json(200, {
      success: true,
      errors: [],
      messages: [],
      result: bucketResult(bucket.name, bucket.sub),
    });
  }
  const secret = method === 'GET' ? existingSecret(url) : undefined;
  if (secret) {
    return json(200, {
      success: true,
      errors: [],
      messages: [],
      result: [secret],
      result_info: {
        page: 1,
        per_page: 50,
        count: 1,
        total_count: 1,
        total_pages: 1,
      },
    });
  }
  if (isCollection(url)) {
    return json(200, {
      success: true,
      errors: [],
      messages: [],
      result: [],
      result_info: {
        page: 1,
        per_page: 50,
        count: 0,
        total_count: 0,
        total_pages: 0,
      },
    });
  }
  return json(404, {
    success: false,
    errors: [
      {
        code: notFoundCode(url),
        message: 'Not found (offline plan: the account is empty)',
      },
    ],
    messages: [],
    result: null,
  });
};

/** Route every fetch to the Cloudflare API to the offline answers; other requests pass through. */
export const installOfflineCloudflare = () => {
  const original = globalThis.fetch;
  if ((original as { offlineCloudflare?: boolean }).offlineCloudflare) return;
  const offlineFetch = async (
    input: string | URL | Request,
    init?: RequestInit
  ) => {
    const request = input instanceof Request ? input : undefined;
    const url = new URL(request ? request.url : input.toString());
    if (
      url.origin !== CLOUDFLARE_API_ORIGIN &&
      !url.hostname.endsWith('.r2.cloudflarestorage.com')
    ) {
      return original(input, init);
    }
    const method = (init?.method ?? request?.method ?? 'GET').toUpperCase();
    offlineCloudflareCalls.push(`${method} ${url.pathname}${url.search}`);
    if (process.env.MPA_OFFLINE_CLOUDFLARE_DEBUG) {
      console.error(
        `[offline cloudflare] ${method} ${url.pathname}${url.search}`
      );
    }
    return offlineCloudflareResponse(method, url);
  };
  Object.assign(offlineFetch, { offlineCloudflare: true });
  globalThis.fetch = offlineFetch as typeof fetch;
};
