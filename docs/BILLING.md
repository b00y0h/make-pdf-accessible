# Billing: self-serve Starter checkout

Starter ($149 a month or $1,490 a year, 1,500 pages a year, $0.95 a page after that) is sold
through Stripe Checkout. Team, Campus and Enterprise are sold by invoice for now. Prices come
from the pricing review of 2026-12-07 (BUSINESS-PLAN section 5).

## How a purchase works

1. The marketing site's Starter button links to the pipeline Worker:
   `GET /v1/billing/start?plan=starter&interval=month` (or `year`). It answers 303 to a Stripe
   Checkout page. The buyer enters a card and an organization name.
2. Stripe sends `checkout.session.completed` to `POST /v1/billing/webhook`. The Worker checks
   the signature and creates the tenant on plan `starter` with no members. It stores the
   SHA-256 of the Checkout Session id as a one-time claim token (`billing_accounts`, migration
   0012).
3. Stripe returns the buyer to `/v1/billing/welcome?session_id=...`, which links to the auth
   Worker's `/billing/claim?session_id=...`. There they sign in or create an account. The auth
   Worker makes them the tenant's owner and clears the token.
4. `customer.subscription.*` events keep the plan in step with Stripe. Past due keeps Starter
   and marks the tenant `past_due`. Cancelled or unpaid drops the tenant to `free`.

The owner can see the plan and usage at `GET /v1/billing`, and gets a Stripe customer portal
link (card, invoices, cancel) from `POST /v1/billing/portal`. Both need `billing:manage`
(owner or billing role).

## Upgrading an account that already exists

Someone who already has a free account (for example from a claimed free crawl, see
[FREE-CRAWL.md](FREE-CRAWL.md)) upgrades from the dashboard: the Overview's plan offer and
Settings > Plan and usage call `POST /v1/billing/upgrade {plan?, interval?}` (`billing:manage`),
which answers with a Stripe Checkout link. Its session names the tenant in
`client_reference_id` and `metadata.tenant_id`, so `checkout.session.completed` attaches the
subscription to that tenant instead of creating a new one, and Checkout returns to
`/settings/billing?upgrade=done`. A tenant that already has a live subscription gets 409 (use
the portal); a plan sold by invoice gets 409 too.

## Usage and overage

When a job finishes, its delivered pages count against the plan's yearly allowance, once per
job (`billing_usage`). The allowance year starts from the purchase, whether billing is monthly
or yearly. Pages past the allowance go to the Stripe meter `pages_processed`, through a
`billing.report` message on the job-events Queue. The meter event's identifier is the job id,
so a retry counts once. Cache hits are not counted.

Stripe wants one billing interval per subscription, so the yearly plan has its own yearly
metered price, `starter_overage_yearly`, beside the monthly `starter_overage`.

## Jobs waiting their turn, and running one now

Each plan runs a set number of jobs at once (`plan_limits.concurrent_jobs`, migration 0016:
free 1, Starter 3, Team 10, Campus 25, Enterprise 50). A job uploaded past that is accepted
and stored as `waiting` instead of being refused (decided 2026-12-09), and starts by itself,
oldest first, when a running job finishes. The hourly cron starts any a missed event left
behind. A job running for more than a day stops holding a slot.

The customer is told at once: the upload answers `202` with `status: "waiting"` and a
`waiting` object (`position`, `concurrent_jobs`, a plain-language `message` and
`run_now_url`); `GET /v1/jobs/:id` shows the current position; webhook endpoints get a
`job.waiting` event (in the default event list for new endpoints). The tenant's owners, admins
and billing members (else the buyer) get an email, at most one an hour however many jobs wait
(`workers/pipeline/src/notify.ts`, `tenant_notices`, migration 0018). Email goes through the
Cloudflare Email Sending binding from `notices@mail.makepdfaccessible.com`, in prod only: the
nonprod account has no sending domain, so dev and staging log the notice instead. The email's
link is `GET /v1/jobs/:id/run-now`, which sends a signed-out reader to sign in first and then
on to Checkout.

`POST /v1/jobs/:id/run-now` answers a Stripe Checkout link for the one-time price
`run_now_job` ($9, product `mpa_run_now` in `stripe-sync.mjs`). When
`checkout.session.completed` arrives with `metadata.kind = run_now`, the job is marked paid
(`jobs.run_now_paid_at`, `run_now_payment`) and starts at once, whatever the limit. Its pages
are billed as usual. The buyer lands on `/v1/billing/run-now/done`.

## Setup per environment

- GitHub secret `STRIPE_SECRET_KEY` on `<env>-infrastructure` (test key outside prod).
- Each pipeline deploy (Infrastructure CI) runs `infra/alchemy/scripts/stripe-sync.mjs`. It
  creates the products, prices (by lookup key) and meter, and re-creates this stage's webhook
  endpoint. The new signing secret reaches the Worker as `STRIPE_WEBHOOK_SECRET` and is never
  logged. A smoke step then checks that the Starter button redirects to Stripe.
- With no key, billing is off and its routes answer 503.
- Local runs use a fake Stripe (`tests/test_billing_local.py`, `make local-e2e`).

Test purchases on dev use Stripe's test card 4242 4242 4242 4242 with any future date and CVC.
