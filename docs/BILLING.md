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

## Usage and overage

When a job finishes, its delivered pages count against the plan's yearly allowance, once per
job (`billing_usage`). The allowance year starts from the purchase, whether billing is monthly
or yearly. Pages past the allowance go to the Stripe meter `pages_processed`, through a
`billing.report` message on the job-events Queue. The meter event's identifier is the job id,
so a retry counts once. Cache hits are not counted.

Stripe wants one billing interval per subscription, so the yearly plan has its own yearly
metered price, `starter_overage_yearly`, beside the monthly `starter_overage`.

## Setup per environment

- GitHub secret `STRIPE_SECRET_KEY` on `<env>-infrastructure` (test key outside prod).
- Each pipeline deploy (Infrastructure CI) runs `infra/alchemy/scripts/stripe-sync.mjs`. It
  creates the products, prices (by lookup key) and meter, and re-creates this stage's webhook
  endpoint. The new signing secret reaches the Worker as `STRIPE_WEBHOOK_SECRET` and is never
  logged. A smoke step then checks that the Starter button redirects to Stripe.
- With no key, billing is off and its routes answer 503.
- Local runs use a fake Stripe (`tests/test_billing_local.py`, `make local-e2e`).

Test purchases on dev use Stripe's test card 4242 4242 4242 4242 with any future date and CVC.
