// Site analytics and search-engine verification, configured at build time.
//
// Analytics is Cloudflare Web Analytics: cookieless, no personal data, no consent banner needed
// (MARKETING-SITE-PRD principle 8). The beacon loads only when NEXT_PUBLIC_CF_ANALYTICS_TOKEN is
// set, which CI does for prod only (.github/workflows/marketing-site.yml), so dev and staging
// exports send nothing. The token is public: it ends up in every page anyway.
//
// Erasable TypeScript only and no `@/` imports: tests/unit/analytics.test.mjs loads this file
// with `node --experimental-strip-types`.

// Cloudflare tokens are 32 hex characters; Search Console HTML-tag tokens are URL-safe base64.
const CF_TOKEN_PATTERN = /^[a-f0-9]{32}$/;
const GOOGLE_VERIFICATION_PATTERN = /^[A-Za-z0-9_-]{20,100}$/;
const BING_VERIFICATION_PATTERN = /^[A-F0-9]{32}$/;

/** The Web Analytics site token, or '' when unset or malformed (it is inlined into the page). */
export function cfAnalyticsTokenFrom(value: string | undefined): string {
  const token = (value ?? '').trim().toLowerCase();
  return CF_TOKEN_PATTERN.test(token) ? token : '';
}

/** The Search Console HTML-tag token, or '' when unset or malformed. */
export function googleVerificationFrom(value: string | undefined): string {
  const token = (value ?? '').trim();
  return GOOGLE_VERIFICATION_PATTERN.test(token) ? token : '';
}

/** The Bing Webmaster Tools `msvalidate.01` token, or '' when unset or malformed. */
export function bingVerificationFrom(value: string | undefined): string {
  const token = (value ?? '').trim().toUpperCase();
  return BING_VERIFICATION_PATTERN.test(token) ? token : '';
}

/**
 * The inline script that adds the beacon, but only on the canonical host. CI builds the prod
 * export for every pull request, and its accessibility and Lighthouse runs load it on localhost;
 * this keeps those visits (and any preview host) out of the numbers. '' for a bad token or URL.
 */
export function cfBeaconLoader(token: string, siteUrl: string): string {
  if (!cfAnalyticsTokenFrom(token)) return '';
  let host: string;
  try {
    host = new URL(siteUrl).hostname;
  } catch {
    return '';
  }
  const config = JSON.stringify(JSON.stringify({ token }));
  return [
    `if(location.hostname===${JSON.stringify(host)}){(function(){`,
    "var s=document.createElement('script');s.defer=true;",
    "s.src='https://static.cloudflareinsights.com/beacon.min.js';",
    `s.setAttribute('data-cf-beacon',${config});`,
    'document.body.appendChild(s);})();}',
  ].join('');
}

export const CF_ANALYTICS_TOKEN = cfAnalyticsTokenFrom(
  process.env.NEXT_PUBLIC_CF_ANALYTICS_TOKEN
);
export const GOOGLE_SITE_VERIFICATION = googleVerificationFrom(
  process.env.NEXT_PUBLIC_GOOGLE_SITE_VERIFICATION
);
export const BING_SITE_VERIFICATION = bingVerificationFrom(
  process.env.NEXT_PUBLIC_BING_SITE_VERIFICATION
);

/** Next.js `metadata.verification` for whichever tokens are set (undefined when none). */
export function verificationMetadata(google: string, bing: string) {
  if (!google && !bing) return undefined;
  return {
    ...(google ? { google } : {}),
    ...(bing ? { other: { 'msvalidate.01': bing } } : {}),
  };
}
