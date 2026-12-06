// Security headers for the marketing site. The CloudFront response headers policy
// (static-site.ts) and the Worker's `_headers` rules (src/platform/marketing.ts) both come from
// here, so the Worker serves exactly what the CloudFront preview served (Deployment Spec 11).

export interface CspOptions {
  /** Origin of the platform API that browser code may call (CSP connect-src, form-action). */
  readonly apiOrigin?: string;
  readonly extraConnectSrc?: readonly string[];
  readonly extraFrameSrc?: readonly string[];
  readonly extraScriptSrc?: readonly string[];
}

/** The Content-Security-Policy generated from the site's origins. */
export const contentSecurityPolicy = (props: CspOptions) => {
  const api = props.apiOrigin ? [props.apiOrigin] : [];
  const connectSrc = ["'self'", ...api, ...(props.extraConnectSrc ?? [])].join(" ");
  const scriptSrc = ["'self'", "'unsafe-inline'", ...(props.extraScriptSrc ?? [])].join(" ");
  const frameSrc = props.extraFrameSrc?.length ? props.extraFrameSrc.join(" ") : "'none'";
  const formAction = ["'self'", ...api].join(" ");
  return [
    "default-src 'self'",
    `script-src ${scriptSrc}`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data:",
    "font-src 'self'",
    `connect-src ${connectSrc}`,
    `frame-src ${frameSrc}`,
    "object-src 'none'",
    "base-uri 'self'",
    `form-action ${formAction}`,
    "frame-ancestors 'none'",
    "upgrade-insecure-requests",
  ].join("; ");
};

export const PERMISSIONS_POLICY =
  "camera=(), microphone=(), geolocation=(), payment=(), usb=(), interest-cohort=()";
export const HSTS = "max-age=63072000; includeSubDomains; preload";

/** Every header the site sends, in the order the CloudFront policy lists them. */
export const securityHeaders = (csp: string): ReadonlyArray<readonly [string, string]> => [
  ["X-Content-Type-Options", "nosniff"],
  ["X-Frame-Options", "DENY"],
  ["Referrer-Policy", "strict-origin-when-cross-origin"],
  ["Strict-Transport-Security", HSTS],
  ["Content-Security-Policy", csp],
  ["X-XSS-Protection", "0"],
  ["Permissions-Policy", PERMISSIONS_POLICY],
  ["Cross-Origin-Opener-Policy", "same-origin"],
];

/**
 * The same headers as a Workers static assets `_headers` file: one rule for every path. Hashed
 * `/_next/static/` files also get a year of immutable caching, as CloudFront's managed
 * CachingOptimized policy gave them.
 */
export const headersFile = (csp: string) =>
  [
    "/*",
    ...securityHeaders(csp).map(([name, value]) => `  ${name}: ${value}`),
    "",
    "/_next/static/*",
    "  Cache-Control: public, max-age=31536000, immutable",
    "",
  ].join("\n");
