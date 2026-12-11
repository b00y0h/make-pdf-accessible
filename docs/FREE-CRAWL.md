# Free website crawl: from the marketing site to a paid plan

The free website report on the marketing site (`/free-report/` and the home page) starts a
real crawl, invites the visitor to create an account to watch it, and offers a paid plan once
the crawl has shown what needs work.

## The journey

1. **Marketing form** (`apps/marketing` `SiteReportForm`). The lead still goes to
   `POST /v1/public/site-report` on the API (CRM, lead alert). Where the app is live (the
   build's `NEXT_PUBLIC_CHECKOUT_BASE_URL`, the pipeline Worker's origin), the form then calls
   `POST /v1/public/free-crawls` there and shows **Create your free account and watch the
   crawl**. Without it (prod today) the form behaves as before.
2. **Crawl** (`workers/pipeline` `freecrawl.ts`). The visitor has no account, so the crawl runs
   in a tenant of its own (plan `free`, no members) with the ordinary crawl Workflow and the
   free plan's caps (`plan_limits`). Limits: one free crawl per site a day, three a day per
   visitor (a salted hash of the IP, never the address), plus the public links' burst limiter.
   CORS allows only `MARKETING_ORIGINS` (any localhost when `ENVIRONMENT=local`).
3. **Invitation.** The answer and an e-mail to the address given carry the claim link,
   `/free-crawl/claim?token=…`. The token is an HMAC of the free crawl's id under
   `WEBHOOK_KEK`, so it is never stored (`free_crawls` keeps its SHA-256) and the crawl's last
   Workflow step (`free crawl ready`) can e-mail the same link with what was found. E-mail goes
   out only where `EMAIL` is bound (prod); elsewhere it is logged.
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

- Database: migration `0027_free_crawls` (`free_crawls`, `memberships.preferred_at`). Run it
  before deploying the Workers.
- Pipeline Worker: `MARKETING_ORIGINS` (set by `infra/alchemy`), `WEBHOOK_KEK` (already there).
- Marketing site: its CSP allows the app origin (`connect-src`), and the build needs
  `NEXT_PUBLIC_CHECKOUT_BASE_URL` (repo variable `MARKETING_CHECKOUT_BASE_URL[_ENV]`).

## Not yet

- Unclaimed free-crawl tenants are not deleted after their claim expires; that needs a tenant
  deletion path.
- The free plan's crawl cap (`plan_limits.crawl_max_pages`) is what a free crawl gets; the form
  still says "up to 5,000 PDFs".
