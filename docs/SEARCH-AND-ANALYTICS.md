# Search Console, Bing Webmaster Tools and Cloudflare Web Analytics

How makepdfaccessible.com is verified with search engines and measured. Analytics is
Cloudflare Web Analytics: cookieless and free of personal data, so the site needs no cookie
banner ([MARKETING-SITE-PRD](MARKETING-SITE-PRD.md) principle 8). There is no Google Analytics
and no Google Tag Manager.

Every value below is public (it ends up in the page or in DNS), so it is a GitHub **repository
variable**, not a secret. CI reads them for **prod builds only**; dev and staging exports carry no
analytics and claim no verification. The variables take effect on the next deploy from `main`.

| Repository variable                  | Build variable                         | What it does                                   |
| ------------------------------------ | -------------------------------------- | ---------------------------------------------- |
| `MARKETING_CF_ANALYTICS_TOKEN`       | `NEXT_PUBLIC_CF_ANALYTICS_TOKEN`       | Loads the Cloudflare Web Analytics beacon      |
| `MARKETING_GOOGLE_SITE_VERIFICATION` | `NEXT_PUBLIC_GOOGLE_SITE_VERIFICATION` | `google-site-verification` meta tag (fallback) |
| `MARKETING_BING_SITE_VERIFICATION`   | `NEXT_PUBLIC_BING_SITE_VERIFICATION`   | `msvalidate.01` meta tag (fallback)            |

`sitemap.xml` and `robots.txt` are generated from `apps/marketing/src/content/routes.ts`
(`src/app/sitemap.ts`, `src/app/robots.ts`); only prod is indexable.

## 1. Google Search Console (DNS record, preferred)

A Domain property covers the apex, `www` and every subdomain, and needs no code.

1. Open [Search Console](https://search.google.com/search-console), choose **Add property**,
   then **Domain**, and enter `makepdfaccessible.com`.
2. Google shows a `google-site-verification=...` TXT record. The zone is in the **prod**
   Cloudflare account: either accept Google's **Verify with Cloudflare** option, or add the
   record yourself under **DNS > Records > Add record**: type `TXT`, name `@`, content the full
   `google-site-verification=...` value.
3. Back in Search Console, choose **Verify**. DNS can take a few minutes.
4. Under **Sitemaps**, submit `https://makepdfaccessible.com/sitemap.xml`.

Leave the TXT record in place: removing it un-verifies the property.

**Fallback (meta tag).** If DNS is not an option, add a **URL prefix** property for
`https://makepdfaccessible.com/`, pick **HTML tag**, and copy only the `content="..."` value into
the `MARKETING_GOOGLE_SITE_VERIFICATION` repository variable. Verify after the next deploy.

## 2. Bing Webmaster Tools (also covers DuckDuckGo and Yahoo)

1. Open [Bing Webmaster Tools](https://www.bing.com/webmasters) and choose **Import from Google
   Search Console** once step 1 is verified. Bing copies the site and its sitemap.
2. Without the import, add the site and verify with the DNS CNAME Bing gives, or put the
   `msvalidate.01` meta tag's `content` value in `MARKETING_BING_SITE_VERIFICATION`.

## 3. Cloudflare Web Analytics

1. In the **prod** Cloudflare account, open **Analytics & Logs > Web Analytics** and choose
   **Add a site**. Enter `makepdfaccessible.com`.
2. If Cloudflare offers **automatic setup**, turn it off: the site loads the beacon itself, so
   automatic injection would count every visit twice.
3. Copy the token from the JS snippet (`data-cf-beacon='{"token": "..."}'`) into the
   `MARKETING_CF_ANALYTICS_TOKEN` repository variable.

The beacon loads only on the canonical host (`NEXT_PUBLIC_SITE_URL`), so CI's accessibility and
Lighthouse runs and any preview host never show up in the numbers. Prod's CSP allows
`https://static.cloudflareinsights.com` (script) and `https://cloudflareinsights.com` (reports);
see `CLOUDFLARE_WEB_ANALYTICS_CSP` in `infra/alchemy/src/config.ts`.

## Conversions

Cloudflare Web Analytics records page views and Core Web Vitals, not custom events. Form
conversions (free site report, PDF check, pilot and contact requests) are counted from the
records the platform API already keeps for each submission (`/v1/public/site-report`,
`/v1/public/pdf-check`, `/v1/public/leads`), which also keeps personal data out of analytics.
