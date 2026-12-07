import type { MetadataRoute } from 'next';
import { SITE } from '@/content/site';

export const dynamic = 'force-static';

// Production allows everything and points crawlers at the sitemap. Every other environment
// (the dev preview, staging) disallows everything and lists no sitemap.
export default function robots(): MetadataRoute.Robots {
  if (!SITE.indexable) {
    return { rules: { userAgent: '*', disallow: '/' } };
  }
  return {
    rules: { userAgent: '*', allow: '/' },
    sitemap: `${SITE.url}/sitemap.xml`,
  };
}
