# Marketing site (`apps/marketing`)

The public site for makepdfaccessible.com: a Next.js 16 static export (`output: 'export'`) deployed as a Cloudflare Worker with static assets by `.github/workflows/marketing-site.yml`. Product requirements: `docs/MARKETING-SITE-PRD.md`; hosting decision: `docs/adr/0009-marketing-site-static-export-on-s3-cloudfront.md`; infrastructure: `infra/alchemy/stacks/marketing.ts` and `infra/alchemy/src/platform/marketing.ts` (ADR-0012, ADR-0013).

## Commands

```bash
pnpm --filter mpa-marketing dev          # http://localhost:3002
pnpm --filter mpa-marketing build        # writes out/
pnpm --filter mpa-marketing start        # serves out/ on :3100 (same layout CloudFront sees)
pnpm --filter mpa-marketing lint
pnpm --filter mpa-marketing type-check
pnpm --filter mpa-marketing check:copy   # banned-phrase check (src/ and out/)
pnpm --filter mpa-marketing test:a11y    # axe on every route + 404 + skip link (needs a build)
pnpm --filter mpa-marketing test:unit    # node:test unit tests in tests/unit (no build, no network)
SITE_URL=https://dev.makepdfaccessible.com pnpm --filter mpa-marketing smoke   # post-deploy smoke test
```

Set `PLAYWRIGHT_CHROMIUM_EXECUTABLE` to reuse a preinstalled Chromium instead of downloading one.

## Environment

| Variable                   | Purpose                                                          |
| -------------------------- | ---------------------------------------------------------------- |
| `NEXT_PUBLIC_API_BASE_URL` | Platform API used by the free report and PDF check forms         |
| `NEXT_PUBLIC_APP_URL`      | Dashboard link in the header                                     |
| `NEXT_PUBLIC_SITE_URL`     | Canonical base URL for metadata and the sitemap                  |
| `NEXT_PUBLIC_SITE_ENV`     | Environment the export was built for: `dev`, `staging` or `prod` |

Prod builds also take the Cloudflare Web Analytics token and the Search Console and Bing verification tokens (`NEXT_PUBLIC_CF_ANALYTICS_TOKEN`, `NEXT_PUBLIC_GOOGLE_SITE_VERIFICATION`, `NEXT_PUBLIC_BING_SITE_VERIFICATION`); each renders nothing when unset. Setup: [`docs/SEARCH-AND-ANALYTICS.md`](../../docs/SEARCH-AND-ANALYTICS.md).

In CI the `Resolve environment` step of `.github/workflows/marketing-site.yml` sets all four. Pushes and pull requests build for `prod`; a manual run builds for the environment it deploys to. Each URL comes from the first of these that is set:

1. The per-environment repository variable `MARKETING_SITE_URL_<ENV>`, `MARKETING_API_BASE_URL_<ENV>` or `MARKETING_APP_URL_<ENV>`, where `<ENV>` is `DEV`, `STAGING` or `PROD`.
2. The unsuffixed repository variable (`MARKETING_SITE_URL`, `MARKETING_API_BASE_URL`, `MARKETING_APP_URL`).
3. The default host: `https://makepdfaccessible.com`, `https://api.makepdfaccessible.com` and `https://dashboard.makepdfaccessible.com` for prod; `https://<env>.makepdfaccessible.com`, `https://api-<env>.makepdfaccessible.com` and `https://dashboard-<env>.makepdfaccessible.com` for dev and staging.

They are repository variables, not environment variables, because the build job runs without the `<env>-web` environment.

## Smoke test

`scripts/smoke-test.mjs` runs after every deploy, against the site URL CloudFront reports (with a leading `www.` removed). It fails unless `/`, `/pricing/` and `/free-report/` return 200; `/` sends `strict-transport-security`, `content-security-policy` and `x-frame-options: DENY`; and a random `/smoke-missing-<id>/` returns 404. When `EXPECT_WWW_REDIRECT` names a host (the deploy job sets `www.makepdfaccessible.com` for prod only), `https://<host>/pricing` must also return 301 with `location: https://<apex>/pricing/`, where `<apex>` is the host of `SITE_URL`. Redirects are never followed. `SMOKE_WWW_BASE_URL` exists for the unit tests only.

## Rules

- Every route lives in `src/content/routes.ts` (sitemap and accessibility test read it).
- Prices and dates live in `src/content/site.ts` and must match `docs/business/BUSINESS-PLAN.md`.
- Copy must not contain phrases from `src/content/banned-phrases.json`; the build fails otherwise.
- Colors are tokens in `src/app/globals.css` (light and dark); keep 4.5:1 text contrast.
