// The marketing site on a Cloudflare Worker with static assets (ADR-0009 as amended by ADR-0013,
// Deployment Spec 11). It replaced the S3 and CloudFront preview (retired 7 December 2026) and
// serves the same thing: the `apps/marketing` static export, with the same security headers,
// trailing-slash redirects, 404 page and www redirect.
//
// The Worker is assets-only: no script runs, Cloudflare's asset layer serves every request.
//   - `force-trailing-slash`: /pricing redirects to /pricing/, which serves pricing/index.html
//     (what the CloudFront viewer-request function did)
//   - `404-page`: unknown paths get 404.html with status 404 (the distribution's error response)
//   - `_headers`: the security headers of the CloudFront response headers policy, generated per
//     environment because the CSP names the environment's API origin
//   - prod's `www` host 301-redirects to the apex through a zone redirect rule
import { existsSync } from 'node:fs';
import * as Cloudflare from '@alchemy.run/cloudflare';
import * as Effect from 'effect/Effect';
import {
  apiOrigin,
  domainsFor,
  type EnvironmentConfig,
  namePrefix,
  pipelinePublicUrl,
  publicUploadOrigin,
  ROOT_DOMAIN,
} from '../config.ts';
import {
  contentSecurityPolicy,
  headersFile,
} from '../constructs/security-headers.ts';

/** Pinned so a deploy never changes runtime behaviour by itself. */
export const COMPATIBILITY_DATE = '2026-12-01';

export const marketingCsp = (env: EnvironmentConfig) =>
  contentSecurityPolicy({
    apiOrigin: apiOrigin(env),
    // The free PDF check PUTs the file straight to R2 with a URL the API presigned; the free
    // report starts its crawl on the app (workers/pipeline freecrawl.ts).
    extraConnectSrc: [
      publicUploadOrigin(env),
      ...(pipelinePublicUrl(env) ? [pipelinePublicUrl(env)] : []),
      ...env.marketingCsp.connectSrc,
    ],
    // The free report's form shows a Turnstile widget (pipeline.ts): its script and frame.
    extraFrameSrc: [TURNSTILE_ORIGIN, ...env.marketingCsp.frameSrc],
    extraScriptSrc: [TURNSTILE_ORIGIN, ...env.marketingCsp.scriptSrc],
  });

export const TURNSTILE_ORIGIN = 'https://challenges.cloudflare.com';

/**
 * The Worker's custom domain: the canonical host, plus the hosts that redirect to it. A custom
 * domain must be in a zone of the Worker's own Cloudflare account, and makepdfaccessible.com lives
 * in the prod account, so dev and staging serve on workers.dev until they get a zone of their own
 * in the nonprod account.
 */
export const marketingDomain = (env: EnvironmentConfig) => {
  if (env.account !== 'prod') return undefined;
  const domains = domainsFor(env);
  return {
    name: domains.root,
    redirects: [...domains.marketingRedirectHosts],
    // Every host is a name in the one zone, which must be on Cloudflare first (owner step 2).
    zoneName: ROOT_DOMAIN,
  };
};

export const MarketingSite = (env: EnvironmentConfig, siteDirectory: string) =>
  Effect.gen(function* () {
    if (!existsSync(`${siteDirectory}/index.html`)) {
      return yield* Effect.die(
        new Error(
          `No static export at ${siteDirectory}. Build it first: pnpm --filter mpa-marketing build (from the repository root).`
        )
      );
    }
    return yield* Cloudflare.Worker('MarketingSite', {
      name: `${namePrefix(env)}-marketing`,
      assets: {
        directory: siteDirectory,
        htmlHandling: 'force-trailing-slash',
        notFoundHandling: '404-page',
        headers: headersFile(marketingCsp(env)),
      },
      domain: marketingDomain(env),
      // Non-production serves on workers.dev (see marketingDomain).
      workersDev: env.name !== 'prod',
      compatibility: { date: COMPATIBILITY_DATE },
      observability: {
        enabled: true,
        logs: { enabled: true, invocationLogs: true },
      },
    });
  });
