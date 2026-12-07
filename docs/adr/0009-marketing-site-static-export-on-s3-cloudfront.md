# ADR-0009: Marketing site as a static Next.js export served by Cloudflare Workers static assets, deployed by GitHub Actions

- **Status:** Accepted
- **Date:** 2026-09-28 (accepted 2026-10-10; amended 2026-12-06: served by Cloudflare Workers static assets)
- **Deciders:** Founder (product and engineering)
- **Scope:** makepdfaccessible.com marketing site hosting and delivery
- **Related:** `docs/MARKETING-SITE-PRD.md`, `docs/AWS-DEPLOYMENT-SPECS.md` (Specs 3, 5, 6, 9 and 11), ADR-0010, ADR-0013

## Context

The company wants the whole product, including the front-facing marketing site, on AWS. The existing `web/` app is a Next.js server-rendered application that the web-ci workflow deploys by copying a standalone build into an S3 bucket (which cannot execute it) and discovering the bucket by name. Terraform already reserves a marketing CloudFront distribution but points it at the web app's bucket. The site is content: pages, forms that call the platform API, downloads. It must be fast, accessible, cheap, and deployable by a small team without a server to patch.

Constraints: no server runtime to operate; forms need an API (which exists); preview builds for pull requests; WAF and security headers; the DNS provider is DNSimple.

## Decision

We will build the marketing site as a separate workspace app (`apps/marketing`) with Next.js `output: 'export'` and serve the exported files from a Cloudflare Worker with static assets (ADR-0013), on custom domains in the `makepdfaccessible.com` zone, which moves from DNSimple to Cloudflare. Directory-index handling and the `www` redirect are Workers static-asset settings and a redirect rule; security headers come from a `_headers` file in the export; the Cloudflare WAF managed rules replace AWS WAF. The Worker is declared in Alchemy (`@alchemy.run/cloudflare`). A GitHub Actions workflow builds, runs accessibility and content checks and deploys with a Cloudflare API token scoped to the site's Worker, held in the `<env>-web` GitHub environment. Pull requests get preview versions of the Worker. Forms call the platform API; there is no server-side code in the site.

## Alternatives Considered

- **AWS Amplify Hosting** — Simple, but a second deployment system with its own build image, less control over CloudFront behaviors and WAF, and preview environments that duplicate what GitHub Actions already does.
- **OpenNext on Lambda@Edge/Lambda** — Enables server rendering and API routes, but adds a runtime, cold starts and cost for a site that needs none of it.
- **Vercel** — Excellent DX, but it adds a vendor to the compliance program that the rest of the platform does not use.
- **S3 and CloudFront with Origin Access Control and a CloudFront Function (this ADR's decision until 2026-12-06)** — Built and previewing in the dev account; retired because the platform's web tier moved to Cloudflare (ADR-0013) and Cloudflare serves static assets with no bucket, distribution or invalidation to manage.
- **Reuse `web/` and its workflow** — The app is a demo, not a marketing site, and its deploy path is broken for server-rendered output.

## Consequences

**Positive**

- Near-zero hosting cost (static asset requests are free on Workers), no servers to patch, global caching, security headers and WAF managed as code, a preview URL per pull request.

**Negative / Trade-offs**

- No server-side rendering or incremental regeneration; dynamic content (accuracy numbers, countdown) is client-rendered or rebuilt on a schedule.
- Next.js static export forbids some features (image optimization, middleware, server actions); MDX content requires a build.

**Neutral / Follow-ups**

- If a headless CMS is adopted, add a scheduled rebuild workflow rather than a server.
- Deploys need the `<env>-web` GitHub environment, holding a Cloudflare API token scoped to the marketing Worker and the account id (`docs/AWS-DEPLOYMENT-SPECS.md` Spec 11).
- `.github/workflows/web-ci.yml` also deploys into the same `<env>-web` environment, assuming the `AWS_WEB_DEPLOY_ROLE_ARN` secret (the platform stack's `githubWebDeployRoleArn` output, `infra/alchemy/README.md`) with its own `WEB_S3_BUCKET` and `WEB_CLOUDFRONT_DISTRIBUTION_ID` variables, until Spec 6 retires `web/` and `web-ci.yml`.
- Until it is retired per Spec 11, non-production previews come from a separate stack, `infra/alchemy/stacks/marketing-preview.ts` (Spec 9; a Terraform root, `infra/terraform/marketing-preview`, before ADR-0012). It has its own deploy role, trusted only by the `<env>-web` environment, and uses the same `StaticSite` construct without a custom domain, certificate, WAF or log bucket, so it is served on its `https://<id>.cloudfront.net` address. `marketing-site.yml` can deploy any branch to dev or staging through a manual `workflow_dispatch` run; production deploys only from `main`. The stack is configured for dev today. The preview has no platform API, so its forms show an error on submit.
- Move the `makepdfaccessible.com` zone from DNSimple to Cloudflare before the production deploy (owner action); the registrar can stay.
- Retire the CloudFront dev preview, its bucket and the `StaticSite` construct in `infra/alchemy` once the Workers site serves dev. Until then the site is the `StaticSite` construct in `infra/alchemy/stacks/platform.ts` (ADR-0012), which replaced the Terraform `static-site` module.

## Amendments

- 2026-12-06 (ADR-0013): The site is served by a Cloudflare Worker with static assets instead of S3 and CloudFront, with Cloudflare's WAF, a `_headers` file and the DNS zone on Cloudflare. The title was "Marketing site as a static Next.js export on S3 and CloudFront, deployed by GitHub Actions through OIDC". The static export, checks and form flow are unchanged. The Context still says the company wanted everything on AWS, because that was the requirement when this was decided.
