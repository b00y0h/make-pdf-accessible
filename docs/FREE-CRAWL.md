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

## Prospect crawls (an operator crawls for a prospect)

The same flow, started by us for a prospect who has not heard of us yet (Bob, 2026-12-17:
"a temp account so they can log in with their email and see the list of URLs and PDFs we
crawled, so they can purchase right away").

1. **Start** (dashboard **Admin > Prospects**, or `POST /v1/prospects {email, site_url,
   max_pages?}` on the pipeline Worker, `workers/pipeline` `prospects.ts`). Platform operators
   only: the Worker asks the auth Worker's `GET /v1/admin/me` (`PLATFORM_ADMIN_EMAILS`,
   verified address, two-step sign-in on). The crawl is a `free_crawls` row with
   `source = 'operator'` and `created_by`, recorded already verified, in a tenant of its own
   with the ordinary crawl Workflow (so it resumes across deploys), with up to
   `max_pages` pages (10,000 by default, at most 50,000). No Turnstile and no daily caps;
   asking again for the same address and site returns the crawl already there.
2. **Nothing is sent to the prospect by us.** When the crawl finishes, the results notice goes
   to the operator who started it, with the counts and the prospect's **sign-in link**. The
   Prospects screen lists every prospect crawl with its status, counts, whether the prospect
   has signed in, and a **Copy sign-in link** button. Put that link in your own e-mail.
3. **Sign in by e-mail link.** The link opens `/sign-in?link=1&email=…`: the address is filled
   in and the button reads **E-mail me a sign-in link** (nothing is sent until it is pressed,
   because mail scanners open links). The auth Worker e-mails a one-time link
   (`/sign-in/link`, a page with a **Sign in** button, for the same reason) that works for 15
   minutes. Signing in with it proves the address, so it makes them the owner of every
   verified, unclaimed, unexpired free crawl recorded for that address (`emaillink.ts`
   `claimByEmail`), without the empty workspace a sign-up normally gets, and they land on the
   crawl on the Overview.
4. **See and buy.** The Overview shows the crawl, and once triage has found work, the offer:
   **Upgrade to Starter** (checkout) and **Ask for a Backlog Sprint quote** (an e-mail to
   hello@, answered with a Stripe invoice), with a link to the Inventory, which lists every
   PDF with the page it is linked from. The same offer sits above the Inventory list.

A prospect has 90 days to sign in (`PROSPECT_DAYS`); then the crawl and its tenant go (below).

### Who can get a sign-in link

Anyone may ask; a link only goes to an address with a crawl waiting for it, or to an existing
account. Never to an account with two-step sign-in on (the link would skip the second step),
never to an address whose organization requires single sign-on, and at most three links an
address in 15 minutes. Everyone sees the same "check your e-mail", so the form reveals no
accounts and cannot mail strangers. A password sign-up proves nothing about the address, so it
claims nothing by address (the claim link still works). Self-service free crawls are claimed
by e-mail link too, with the address the visitor verified.

### Operator keys (starting prospect crawls without a browser)

A script or agent can call `POST /v1/prospects` and `GET /v1/prospects` with an operator key
instead of a signed-in session: `Authorization: Bearer mpa_op_...` (or `X-Operator-Key`). Only
the key's SHA-256 is configured, in `operatorKeys` for the environment in
`infra/alchemy/src/config.ts`, as `<hash>=<address>`; the address is recorded as the crawl's
operator and gets its results notices. A pipeline deploy applies a change; removing the line
revokes the key.

Make a key on your own machine. This copies the key to the clipboard and prints only its hash,
so the key never appears on screen:

```bash
key="mpa_op_$(openssl rand -hex 32)"; printf %s "$key" | pbcopy; printf %s "$key" | shasum -a 256 | cut -d' ' -f1; unset key
```

Paste the key where the caller keeps secrets (for a cloud agent, its environment's network
secrets for `app.makepdfaccessible.com`, as the `Authorization` header value `Bearer <key>`),
and put the printed hash in `operatorKeys`.

## Clean-up

The hourly cron (`sweepFreeCrawls`) deletes requests nobody verified after two days, and the
tenant of every free crawl nobody claimed before it expired (30 days for the marketing form, 90
for a prospect), with its site, crawls and inventory (`purge_unclaimed_free_crawl`, services/db
0029). The database refuses a tenant someone joined, that has a billing account or documents,
or that has a crawl queued or running, so a deploy or the sweep never cuts a crawl short.

## Setup

- Database: migrations `0028_free_crawls` (`free_crawls`, `free_crawl_days`,
  `memberships.preferred_at`) and `0029_prospect_crawls` (prospect columns, claim by
  e-mail, clean-up). Run them before deploying the Workers.
- Auth Worker: `EMAIL` and `EMAIL_FROM` (Alchemy binds them where `customerEmail` is set,
  prod today). Elsewhere sign-in links are only logged, with the address only locally, so
  locally the link is in the auth Worker's log.
- Pipeline Worker: `MARKETING_ORIGINS`, `TURNSTILE_SITE_KEY` and `TURNSTILE_SECRET_KEY`, all set
  by `infra/alchemy` (the pipeline stack creates a managed Turnstile widget per environment for
  the marketing hostnames; the deploy token needs **Account > Turnstile > Edit**), and
  `WEBHOOK_KEK` (already there). A deployed Worker without the Turnstile secret refuses free
  crawls (503); locally the check is skipped.
- Marketing site: its CSP allows the app origin (`connect-src`) and
  `https://challenges.cloudflare.com` (`script-src`, `frame-src`), and the build needs
  `NEXT_PUBLIC_CHECKOUT_BASE_URL` (repo variable `MARKETING_CHECKOUT_BASE_URL[_ENV]`).

## Not yet

- An operator cannot yet extend a prospect's 90 days, or attach a crawl run elsewhere (for
  example on a laptop with `mpa_crawler`) to a prospect: start the prospect crawl here
  instead.
- Sign-in links go out only where the auth Worker has a sender (prod). Someone who signs in
  only by link has no password, so turning on two-step sign-in (which asks for the password)
  needs one set first; the free and Starter plans do not require it.
