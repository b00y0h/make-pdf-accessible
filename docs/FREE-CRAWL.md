# Free website crawl: from the marketing site to a paid plan

The free website report on the marketing site (`/free-report/` and the home page) starts a
real crawl, invites the visitor to create an account to watch it, and offers a paid plan once
the crawl has shown what needs work.

## The journey

1. **Marketing form** (`apps/marketing` `SiteReportForm`). Where the app is live (the build's
   `NEXT_PUBLIC_CHECKOUT_BASE_URL`, the pipeline Worker's origin), the form's first focus loads
   `FreeCrawl.tsx`, which reads `GET /v1/public/free-crawls/config` for the Turnstile site key
   and loads the widget (so pages carry none of this code until then), and sends
   `POST /v1/public/free-crawls` with its token. Errors (bad e-mail, limits) show on the form.
   The lead then goes to `POST /v1/public/site-report` on the API (CRM, lead alert), and the
   form says **Check your e-mail to start the crawl**. Without the app URL (prod today) the
   form only sends the lead, as before.
2. **Request, not crawl** (`workers/pipeline` `freecrawl.ts`). Nothing is crawled for a bot or
   a fake address (Bob, 2026-12-11). The Worker checks, in order: the Turnstile token with
   Cloudflare's siteverify (action `free-crawl`); the e-mail, refusing disposable domains
   (`disposable-domains.ts`, from the CC0 disposable-email-domains list; refresh with
   `node scripts/update-disposable-domains.mjs`); one started free crawl per site a day; three
   requests a day per visitor (a salted hash of the IP, never the address); and the daily cap.
   It records the request with no tenant and e-mails a verification link,
   `/free-crawl/verify?token=…` (only its SHA-256 is stored; it works for 24 hours). Where no
   e-mail can be sent outside prod, the answer carries `verify_url` so the flow can be tried.
   CORS allows only `MARKETING_ORIGINS` (any localhost when `ENVIRONMENT=local`).
3. **Start.** The link opens a page with a **Start the crawl** button (a button, because mail
   scanners open links). Pressing it locks the request, checks the site limit and the daily cap
   again (`free_crawl_days`: 200 free crawls a day across all sites, `FREE_CRAWLS_PER_DAY`;
   past it the visitor is asked to email us), creates a tenant of its own (plan `free`, no
   members), the site and the crawl, with the free-crawl page cap `FREE_CRAWL_MAX_PAGES`
   (10,000, `limits.ts`, kept when the crawl resumes after a deploy). It then sends the visitor
   to the claim link, `/free-crawl/claim?token=…`, and e-mails the same link. A second press
   goes to the same claim link and starts nothing new. The claim token is an HMAC of the free
   crawl's id under `WEBHOOK_KEK`, so it is never stored (`free_crawls` keeps its SHA-256) and
   the crawl's last Workflow step (`free crawl ready`) can e-mail the same link with what was
   found. E-mail goes out only where `EMAIL` is bound (prod); elsewhere it is logged.
4. **Claim** (`workers/auth` `freecrawl.ts`). Signed out, the page sends the visitor to create
   an account (`/sign-in?mode=signup`) and back. Claiming makes them the tenant's owner and
   sets `memberships.preferred_at`, so they sign in to it rather than the empty workspace
   sign-up gave them. The link works once, for 30 days. Nothing moves between tenants, so a
   crawl claimed halfway carries on.
5. **Dashboard.** The Overview shows running crawls live (`LiveCrawl`, polling
   `GET /v1/crawls/:id` every 3 seconds: pages read, PDFs found, links checked and a rough
   time to go) and, after a claim, a welcome. When the crawl ends the site summary and triage
   refresh.
6. **Plan offer.** On the free plan, once triage has found documents to fix, convert or review,
   the Overview shows how many, their pages, the estimate and what the free plan does not
   cover, with **Upgrade to Starter** (`POST /v1/billing/upgrade`, see [BILLING.md](BILLING.md)).

## Setup

- Database: migration `0027_free_crawls` (`free_crawls`, `free_crawl_days`,
  `memberships.preferred_at`). Run it
  before deploying the Workers.
- Pipeline Worker: `MARKETING_ORIGINS`, `TURNSTILE_SITE_KEY` and `TURNSTILE_SECRET_KEY`, all set
  by `infra/alchemy` (the pipeline stack creates a managed Turnstile widget per environment for
  the marketing hostnames; the deploy token needs **Account > Turnstile > Edit**), and
  `WEBHOOK_KEK` (already there). A deployed Worker without the Turnstile secret refuses free
  crawls (503); locally the check is skipped.
- Marketing site: its CSP allows the app origin (`connect-src`) and
  `https://challenges.cloudflare.com` (`script-src`, `frame-src`), and the build needs
  `NEXT_PUBLIC_CHECKOUT_BASE_URL` (repo variable `MARKETING_CHECKOUT_BASE_URL[_ENV]`).

## Not yet

- Unclaimed free-crawl tenants are not deleted after their claim expires; that needs a tenant
  deletion path.
- Requests that are never verified stay in `free_crawls` (no tenant, no crawl); a clean-up
  could delete them after a day.
