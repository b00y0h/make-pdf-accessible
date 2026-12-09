// The Accessible Link (Pipeline Spec 7, Platform PRD goal 7): a stable public URL for an
// inventoried PDF that serves its remediated version, remediating on first request.
//
//   GET /v1/links/:tenant_id/:sha256      public; no key or session
//
// - A finished remediation of those bytes (artifact_index, default profile) is streamed
//   from R2 inline, with a short public cache lifetime.
// - Otherwise an accessible "preparing" page answers 202 while a job runs. The first
//   request starts the job: the Worker fetches the document from the address the inventory
//   recorded, and only remediates it if its bytes still hash to the link's sha256. When the
//   source changed, the page says so and nothing is started (the next crawl records the new
//   bytes, which get a new link); earlier remediations stay served from their own links.
//
// Which version: the document's latest triage decision picks the profile. A document triaged
// convert_html is served as its HTML page (html_first); everything else as the tagged PDF
// (pdf_ua1_standard). An html_first job also keeps the tagged PDF it built the page from, so
// `?format=pdf` serves that one instead.
//
// Only documents in the tenant's inventory can be remediated this way, each at most once per
// recipe, which bounds what a stranger hitting the link can cost. Unknown links are 404.
import { sealed } from './objectkeys.ts';
import { HttpError, outputFile, submitJob } from './api.ts';
import { withTenant } from './db.ts';
import type { Env } from './env.ts';
import { isUuid } from './keys.ts';
import {
  computeRecipe,
  recipeInputsFor,
  sha256Hex,
  type Profile,
} from './recipe.ts';
import { findCachedArtifact } from './store.ts';

export const LINK_PROFILE: Profile = 'pdf_ua1_standard';
export const LINK_HTML_PROFILE: Profile = 'html_first';

/** The profile a link remediates with, from the item's latest triage decision. */
export const linkProfile = (decision: string | null): Profile =>
  decision === 'convert_html' ? LINK_HTML_PROFILE : LINK_PROFILE;

export type LinkFormat = 'auto' | 'pdf';

/** `?format=pdf` asks for the tagged PDF even when the page is HTML. */
export const linkFormat = (url: URL): LinkFormat =>
  url.searchParams.get('format') === 'pdf' ? 'pdf' : 'auto';
/** The preparing page asks the browser to look again after this many seconds (spec: >= 10). */
export const REFRESH_SECONDS = 15;
const ACTIVE = [
  'waiting',
  'queued',
  'splitting',
  'processing_pages',
  'merging',
  'validating',
  'qa',
  'evidence',
];

export interface LinkRoute {
  tenantId: string;
  sha256: string;
}

export function matchLinkRoute(pathname: string): LinkRoute | null {
  const m = /^\/v1\/links\/([^/]+)\/([^/]+)\/?$/.exec(pathname);
  if (!m) return null;
  const tenantId = m[1]!.toLowerCase();
  const sha256 = m[2]!.toLowerCase();
  if (!isUuid(tenantId) || !/^[0-9a-f]{64}$/.test(sha256)) return null;
  return { tenantId, sha256 };
}

export const isLinkPath = (pathname: string): boolean =>
  pathname.startsWith('/v1/links/');

const escapeHtml = (text: string) =>
  text.replace(
    /[&<>"']/g,
    (c) =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[
        c
      ]!
  );

export type PageState = 'preparing' | 'changed' | 'failed' | 'not_found';

const MESSAGES: Record<PageState, { title: string; body: string }> = {
  preparing: {
    title: 'Preparing the accessible version',
    body: 'We are making an accessible version of this document. This usually takes a minute or two. This page checks again by itself, or you can reload it.',
  },
  changed: {
    title: 'This document has changed',
    body: 'The document at this address is no longer the version this link was made for. An accessible version of the new one will be available from the site once it has been checked again.',
  },
  failed: {
    title: 'The accessible version is not available',
    body: 'We could not make an accessible version of this document. The original is still available from the link below.',
  },
  not_found: {
    title: 'Link not found',
    body: 'There is no document for this link.',
  },
};

/** The page people see while they wait, or when there is nothing to serve. */
export function statusPage(state: PageState, source?: string | null): string {
  const { title, body } = MESSAGES[state];
  const refresh =
    state === 'preparing'
      ? `<meta http-equiv="refresh" content="${REFRESH_SECONDS}">`
      : '';
  const original = source
    ? `<p><a href="${escapeHtml(source)}">Open the original document</a></p>`
    : '';
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
${refresh}
<title>${escapeHtml(title)}</title>
<style>
  body { font: 1.125rem/1.6 system-ui, sans-serif; max-width: 40rem; margin: 4rem auto; padding: 0 1.25rem; color: #1a1a1a; background: #fff; }
  h1 { font-size: 1.6rem; line-height: 1.25; }
  a { color: #0b4f9c; }
  a:focus-visible { outline: 3px solid #0b4f9c; outline-offset: 2px; }
  @media (prefers-color-scheme: dark) { body { color: #f2f2f2; background: #121212; } a { color: #8cc4ff; } a:focus-visible { outline-color: #8cc4ff; } }
</style>
</head>
<body>
<main>
<h1>${escapeHtml(title)}</h1>
<p role="status" aria-live="polite">${escapeHtml(body)}</p>
${original}
</main>
</body>
</html>`;
}

const page = (state: PageState, status: number, source?: string | null) =>
  new Response(statusPage(state, source), {
    status,
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      ...(state === 'preparing'
        ? { 'retry-after': String(REFRESH_SECONDS) }
        : {}),
    },
  });

interface LinkState {
  url: string | null;
  title: string | null;
  profile: Profile;
  artifactPrefix: string | null;
  activeJob: string | null;
  lastFailed: boolean;
}

async function lookUp(env: Env, route: LinkRoute): Promise<LinkState> {
  return withTenant(env, route.tenantId, async (tx) => {
    const items = await tx.query<{
      url: string;
      title: string | null;
      decision: string | null;
    }>(
      `SELECT i.url, i.title, d.decision FROM inventory_items i
         LEFT JOIN LATERAL (
           SELECT decision FROM triage_decisions t
            WHERE t.inventory_item_id = i.id
            ORDER BY t.decided_at DESC, t.id DESC LIMIT 1) d ON true
        WHERE i.sha256 = $1 AND i.removed_at IS NULL
        ORDER BY i.last_seen_at DESC LIMIT 1`,
      [route.sha256]
    );
    const item = items[0];
    const profile = linkProfile(item?.decision ?? null);
    const recipe = await computeRecipe(recipeInputsFor(env, profile));
    const cached = await findCachedArtifact(
      tx,
      route.tenantId,
      route.sha256,
      recipe
    );
    const jobs = await tx.query<{ id: string; status: string }>(
      `SELECT id, status FROM jobs WHERE source_sha256 = $1 AND recipe = $2
        ORDER BY created_at DESC LIMIT 1`,
      [route.sha256, recipe]
    );
    const job = jobs[0];
    return {
      url: item?.url ?? null,
      title: item?.title ?? null,
      profile,
      artifactPrefix: cached?.artifact_prefix ?? null,
      activeJob: job && ACTIVE.includes(job.status) ? job.id : null,
      lastFailed: job?.status === 'failed',
    };
  });
}

/** Security headers for a served HTML page: it is ours, so nothing runs and nothing loads. */
export const HTML_PAGE_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

async function serveArtifact(
  env: Env,
  prefix: string,
  file: 'output.pdf' | 'output.html',
  sha256: string,
  title: string | null,
  request: Request
): Promise<Response> {
  const object = await sealed(env, env.ARTIFACTS).get(`${prefix}${file}`);
  if (!object) return page('failed', 503);
  const etag = object.httpEtag;
  if (request.headers.get('if-none-match') === etag)
    return new Response(null, { status: 304, headers: { etag } });
  const name = (title || sha256.slice(0, 12))
    .replace(/[^\w .-]+/g, '_')
    .slice(0, 100);
  const html = file === 'output.html';
  return new Response(request.method === 'HEAD' ? null : object.body, {
    headers: {
      'content-type': html ? 'text/html; charset=utf-8' : 'application/pdf',
      ...(html
        ? { 'content-security-policy': HTML_PAGE_CSP }
        : { 'content-disposition': `inline; filename="${name}.pdf"` }),
      'cache-control': 'public, max-age=300',
      vary: 'accept-encoding',
      etag,
      'x-content-type-options': 'nosniff',
    },
  });
}

/** Fetch the source; null when it cannot be fetched or is too large. */
async function fetchSource(env: Env, url: string): Promise<Uint8Array | null> {
  const max = Number(env.MAX_UPLOAD_BYTES ?? 100 * 1024 * 1024);
  let response: Response;
  try {
    response = await fetch(url, {
      redirect: 'follow',
      headers: { 'user-agent': 'MakePDFAccessible-Link/1.0' },
    });
  } catch {
    return null;
  }
  if (!response.ok) return null;
  if (Number(response.headers.get('content-length') ?? 0) > max) return null;
  const bytes = new Uint8Array(await response.arrayBuffer());
  return bytes.byteLength > max ? null : bytes;
}

/**
 * Whether the client may have another link response: LINK_LIMITER counts requests per
 * client IP (CF-Connecting-IP, set by Cloudflare). No binding or no IP means no limit.
 */
export async function linkAllowed(
  request: Request,
  env: Pick<Env, 'LINK_LIMITER'>
): Promise<boolean> {
  const ip = request.headers.get('cf-connecting-ip');
  if (!env.LINK_LIMITER || !ip) return true;
  try {
    return (await env.LINK_LIMITER.limit({ key: `link:${ip}` })).success;
  } catch (error) {
    // A limiter fault must not take the links down.
    console.error('link rate limit failed', error);
    return true;
  }
}

export async function handleLink(
  request: Request,
  env: Env
): Promise<Response> {
  if (request.method !== 'GET' && request.method !== 'HEAD')
    throw new HttpError(405, 'METHOD_NOT_ALLOWED', 'links answer GET');
  if (!(await linkAllowed(request, env))) {
    return new Response('Too many requests. Try again in a minute.', {
      status: 429,
      headers: {
        'content-type': 'text/plain; charset=utf-8',
        'retry-after': '60',
        'cache-control': 'no-store',
      },
    });
  }
  const url = new URL(request.url);
  const route = matchLinkRoute(url.pathname);
  if (!route) return page('not_found', 404);

  const state = await lookUp(env, route);
  const file =
    linkFormat(url) === 'pdf' ? 'output.pdf' : outputFile(state.profile);
  if (state.artifactPrefix)
    return serveArtifact(
      env,
      state.artifactPrefix,
      file,
      route.sha256,
      state.title,
      request
    );
  if (!state.url) return page('not_found', 404);
  if (state.activeJob) return page('preparing', 202, state.url);
  if (state.lastFailed) return page('failed', 200, state.url);
  if (request.method === 'HEAD') return page('preparing', 202, state.url);

  const bytes = await fetchSource(env, state.url);
  if (!bytes) return page('failed', 502, state.url);
  if ((await sha256Hex(bytes)) !== route.sha256)
    return page('changed', 409, state.url);
  try {
    const { job, cacheHit } = await submitJob(env, {
      tenantId: route.tenantId,
      bytes,
      title: state.title,
      profile: state.profile,
      fields: new URLSearchParams(),
      requestedVia: 'accessible_link',
      requestedBy: null,
    });
    if (cacheHit && job.output_key) {
      const prefix = job.output_key.replace(/output\.(pdf|html)$/, '');
      return serveArtifact(
        env,
        prefix,
        file,
        route.sha256,
        state.title,
        request
      );
    }
  } catch (error) {
    if (error instanceof HttpError && error.status === 422)
      return page('failed', 200, state.url);
    throw error;
  }
  return page('preparing', 202, state.url);
}
