import { SITE } from '@/content/site';
import { CF_ANALYTICS_TOKEN, cfBeaconLoader } from '@/lib/analytics';

// Cloudflare Web Analytics (cookieless). Renders nothing unless NEXT_PUBLIC_CF_ANALYTICS_TOKEN
// is set, and the beacon loads only on the canonical host (cfBeaconLoader). The CSP allows the
// script and its reports where infra/alchemy/src/config.ts lists Cloudflare's origins (prod).
export function CloudflareAnalytics() {
  const loader = cfBeaconLoader(CF_ANALYTICS_TOKEN, SITE.url);
  if (!loader) return null;
  return (
    <script
      id="cf-web-analytics"
      dangerouslySetInnerHTML={{ __html: loader }}
    />
  );
}
