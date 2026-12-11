// Self-service plans through Stripe (BUSINESS-PLAN section 5; pricing review 2026-12-07).
//
//   GET  /v1/billing/start?plan=starter&interval=month|year   public: 303 to Stripe Checkout
//   GET  /v1/billing/welcome?session_id=cs_...                public: "paid, now sign in"
//   POST /v1/billing/webhook                                  Stripe events (signed)
//   GET  /v1/billing                                          the tenant's plan and usage
//   POST /v1/billing/portal                                   a Stripe customer portal link
//   POST /v1/billing/upgrade {plan?, interval?}               signed in, billing:manage: a
//                                                             Checkout link that puts the
//                                                             caller's own tenant on a plan
//   GET  /v1/billing/run-now/done?job=...                     public: after paying to run a
//                                                             waiting job now (jobqueue.ts)
//
// An existing tenant (a free account, often a claimed free crawl: freecrawl.ts) upgrades
// through /upgrade instead: its Checkout Session names the tenant in client_reference_id and
// metadata, and the webhook attaches the subscription to that tenant rather than creating one.
//
// The marketing site's Starter button links to /start. Stripe Checkout takes the payment
// before the buyer has an account, so the webhook creates the tenant (plan `starter`, no
// members) and keeps the SHA-256 of the Checkout Session id; the buyer then signs in on the
// auth Worker and claims it with that id (workers/auth billing.ts, services/db 0012).
//
// Usage: a completed job's billable pages count against the plan's yearly allowance
// (billing_usage, once per job); pages past it go to the Stripe meter `pages_processed`
// through a `billing.report` message on the job-events Queue, retried until Stripe has it.
// Prices are found by lookup key (scripts: infra/alchemy/scripts/stripe-sync.mjs).
import { HttpError, json } from './api.ts';
import { authenticate, requirePermission } from './auth.ts';
import { type Tx, withLookup, withTenant } from './db.ts';
import type { Env, Tier } from './env.ts';
import { pagesUsed } from './allowance.ts';
import { runPaidJob, waitingJob } from './jobqueue.ts';
import { isUuid } from './keys.ts';
import { planLimits } from './limits.ts';
import { linkAllowed } from './links.ts';
import {
  type Params,
  StripeError,
  stripe,
  verifyStripeSignature,
} from './stripe.ts';

export const METER_EVENT = 'pages_processed';

/** The one-time price of running a waiting job at once (stripe-sync.mjs mpa_run_now). */
export const RUN_NOW_PRICE = 'run_now_job';

export type Interval = 'month' | 'year';

export interface PlanPrices {
  tier: Tier;
  /** Lookup keys of the plan's own price, by billing interval. */
  base: Record<Interval, string>;
  /** Lookup keys of its metered overage price: Stripe wants one interval per subscription. */
  overage: Record<Interval, string>;
}

/** Plans sold through Checkout. Team, Campus and Enterprise are sold by invoice for now. */
export const SELF_SERVE: Record<string, PlanPrices> = {
  starter: {
    tier: 'starter',
    base: { month: 'starter_monthly', year: 'starter_yearly' },
    overage: { month: 'starter_overage', year: 'starter_overage_yearly' },
  },
};

/** The plan a price lookup key belongs to, from either its base or its overage price. */
export function planForLookupKey(
  key: string | null | undefined
): PlanPrices | null {
  if (!key) return null;
  for (const plan of Object.values(SELF_SERVE)) {
    if (
      Object.values(plan.base).includes(key) ||
      Object.values(plan.overage).includes(key)
    ) {
      return plan;
    }
  }
  return null;
}

export const isBillingPath = (pathname: string): boolean =>
  pathname === '/v1/billing' || pathname.startsWith('/v1/billing/');

export type StripeCall = <T = Record<string, unknown>>(
  method: 'GET' | 'POST' | 'DELETE',
  path: string,
  params?: Params
) => Promise<T>;

/** Stripe calls with this environment's key (a fake Stripe in local end-to-end tests). */
function stripeApi(env: Env): StripeCall {
  const key = stripeKey(env);
  const apiBase =
    env.ENVIRONMENT === 'local' && env.STRIPE_API_BASE
      ? env.STRIPE_API_BASE
      : undefined;
  return (method, path, params) =>
    stripe(key, method, path, params, { apiBase });
}

function stripeKey(env: Env): string {
  if (!env.STRIPE_SECRET_KEY) {
    throw new HttpError(
      503,
      'BILLING_DISABLED',
      'billing is not set up in this environment'
    );
  }
  return env.STRIPE_SECRET_KEY;
}

const baseUrl = (env: Env, request: Request): string =>
  (env.PUBLIC_URL || new URL(request.url).origin).replace(/\/$/, '');

// Price ids by lookup key, per isolate: prices are immutable, so a cached id stays right.
const priceIds = new Map<string, string>();

export async function priceIdsFor(
  call: StripeCall,
  lookupKeys: string[]
): Promise<Record<string, string>> {
  const missing = lookupKeys.filter((k) => !priceIds.has(k));
  if (missing.length) {
    const found = await call<{ data: { id: string; lookup_key: string }[] }>(
      'GET',
      '/v1/prices',
      { lookup_keys: missing, active: 'true', limit: 100 }
    );
    for (const price of found.data) priceIds.set(price.lookup_key, price.id);
  }
  const result: Record<string, string> = {};
  for (const k of lookupKeys) {
    const id = priceIds.get(k);
    if (!id) {
      throw new HttpError(
        503,
        'PRICE_MISSING',
        `no active Stripe price with lookup key ${k}`
      );
    }
    result[k] = id;
  }
  return result;
}

/** The Checkout Session parameters for a self-serve plan. */
export function checkoutParams(
  plan: PlanPrices,
  planName: string,
  interval: Interval,
  prices: Record<string, string>,
  base: string,
  cancelUrl: string
) {
  return {
    mode: 'subscription',
    line_items: [
      { price: prices[plan.base[interval]], quantity: 1 },
      // Metered: no quantity; the meter decides what is billed.
      { price: prices[plan.overage[interval]] },
    ],
    success_url: `${base}/v1/billing/welcome?session_id={CHECKOUT_SESSION_ID}`,
    cancel_url: cancelUrl,
    allow_promotion_codes: 'true',
    billing_address_collection: 'auto',
    custom_fields: [
      {
        key: 'organization',
        label: { type: 'custom', custom: 'Organization name' },
        type: 'text',
        text: { minimum_length: 2, maximum_length: 120 },
      },
    ],
    metadata: { plan: planName, interval },
    subscription_data: { metadata: { plan: planName } },
  };
}

/**
 * The Checkout Session parameters for upgrading tenant `tenantId`, already set up: no
 * organization field, back to the dashboard's billing page afterwards.
 */
export function upgradeParams(
  plan: PlanPrices,
  planName: string,
  interval: Interval,
  prices: Record<string, string>,
  tenantId: string,
  returnUrl: string,
  customer: string | null
) {
  // The tenant exists already, so Checkout asks for no organization name.
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  const { custom_fields: _ignored, ...params } = checkoutParams(
    plan,
    planName,
    interval,
    prices,
    '',
    `${returnUrl}?upgrade=cancelled`
  );
  return {
    ...params,
    success_url: `${returnUrl}?upgrade=done`,
    client_reference_id: tenantId,
    ...(customer ? { customer } : {}),
    metadata: { plan: planName, interval, tenant_id: tenantId },
    subscription_data: { metadata: { plan: planName, tenant_id: tenantId } },
  };
}

/** Subscription statuses that still hold a plan: change it in the portal, not a new one. */
const LIVE_SUBSCRIPTION = new Set(['active', 'trialing', 'past_due', 'unpaid']);

async function upgrade(request: Request, env: Env): Promise<Response> {
  const call = stripeApi(env);
  const principal = await authenticate(request, env);
  requirePermission(principal, 'billing:manage');
  const body = (await request.json().catch(() => ({}))) as Record<
    string,
    unknown
  >;
  const planName = typeof body.plan === 'string' ? body.plan : 'starter';
  const plan = SELF_SERVE[planName];
  if (!plan) {
    throw new HttpError(
      400,
      'UNKNOWN_PLAN',
      `${planName} is not sold online; contact sales`
    );
  }
  const interval = (
    typeof body.interval === 'string' ? body.interval : 'month'
  ) as Interval;
  if (interval !== 'month' && interval !== 'year') {
    throw new HttpError(400, 'INVALID_INTERVAL', 'interval: month or year');
  }
  const rows = await withTenant(env, principal.tenantId, (tx) =>
    tx.query<{
      plan: string;
      stripe_customer_id: string | null;
      status: string | null;
    }>(
      `SELECT t.plan, b.stripe_customer_id, b.status
         FROM tenants t LEFT JOIN billing_accounts b ON b.tenant_id = t.id
        WHERE t.id = $1`,
      [principal.tenantId]
    )
  );
  const row = rows[0];
  if (!row) throw new HttpError(404, 'NOT_FOUND', 'no such tenant');
  if (row.stripe_customer_id && LIVE_SUBSCRIPTION.has(row.status ?? '')) {
    throw new HttpError(
      409,
      'ALREADY_SUBSCRIBED',
      'this organization already has a plan; change it from the billing portal'
    );
  }
  if (row.plan !== 'free' && !row.stripe_customer_id) {
    throw new HttpError(
      409,
      'INVOICED',
      'this organization is billed by invoice; contact us to change its plan'
    );
  }
  const prices = await priceIdsFor(call, [
    plan.base[interval],
    plan.overage[interval],
  ]);
  const session = await call<{ url: string }>(
    'POST',
    '/v1/checkout/sessions',
    upgradeParams(
      plan,
      planName,
      interval,
      prices,
      principal.tenantId,
      `${baseUrl(env, request)}/settings/billing`,
      row.stripe_customer_id
    )
  );
  return json({ url: session.url });
}

async function start(request: Request, env: Env): Promise<Response> {
  const call = stripeApi(env);
  if (!(await linkAllowed(request, env))) {
    throw new HttpError(429, 'RATE_LIMITED', 'too many requests');
  }
  const url = new URL(request.url);
  const planName = url.searchParams.get('plan') ?? 'starter';
  const plan = SELF_SERVE[planName];
  if (!plan) {
    throw new HttpError(
      400,
      'UNKNOWN_PLAN',
      `${planName} is not sold online; contact sales`
    );
  }
  const interval = (url.searchParams.get('interval') ?? 'month') as Interval;
  if (interval !== 'month' && interval !== 'year') {
    throw new HttpError(400, 'INVALID_INTERVAL', 'interval: month or year');
  }
  const prices = await priceIdsFor(call, [
    plan.base[interval],
    plan.overage[interval],
  ]);
  const base = baseUrl(env, request);
  const session = await call<{ url: string }>(
    'POST',
    '/v1/checkout/sessions',
    checkoutParams(
      plan,
      planName,
      interval,
      prices,
      base,
      env.BILLING_CANCEL_URL || `${base}/v1/billing/welcome`
    )
  );
  return new Response(null, {
    status: 303,
    headers: { location: session.url, 'cache-control': 'no-store' },
  });
}

const esc = (s: string) =>
  s.replace(
    /[&<>"]/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!
  );

/** After Checkout: tell the buyer what happens next, and send them to claim the tenant. */
export function welcomePage(
  authUrl: string | undefined,
  sessionId: string | null
): string {
  const paid = Boolean(sessionId);
  const next =
    paid && authUrl
      ? `<p>Next, sign in or create your account. You will be the owner of your organization.</p>
<p><a href="${esc(`${authUrl.replace(/\/$/, '')}/billing/claim?session_id=${encodeURIComponent(sessionId!)}`)}">Set up my account</a></p>`
      : paid
        ? '<p>Your payment went through. We will e-mail you how to sign in.</p>'
        : '<p>No payment was taken. <a href="https://makepdfaccessible.com/pricing/">Back to pricing</a></p>';
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>${paid ? 'Thank you' : 'Checkout cancelled'} · Make PDF Accessible</title>
<style>:root{color-scheme:light dark;font-family:system-ui,sans-serif}body{max-width:30rem;margin:4rem auto;padding:0 1rem;line-height:1.5}</style>
</head><body><main>
<h1>${paid ? 'Thank you for subscribing' : 'Checkout cancelled'}</h1>
${next}
</main></body></html>`;
}

function welcome(request: Request, env: Env): Response {
  const sessionId = new URL(request.url).searchParams.get('session_id');
  const valid =
    sessionId && /^cs_(test|live)_[A-Za-z0-9]{10,200}$/.test(sessionId);
  return new Response(welcomePage(env.AUTH_URL, valid ? sessionId : null), {
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'content-security-policy':
        "default-src 'none'; style-src 'unsafe-inline'",
    },
  });
}

// ---------------------------------------------------------------------------
// Webhook
// ---------------------------------------------------------------------------

interface StripeEvent {
  id: string;
  type: string;
  data: { object: Record<string, unknown> };
}

interface Subscription {
  id: string;
  customer: string;
  status: string;
  cancel_at_period_end?: boolean;
  current_period_end?: number;
  metadata?: Record<string, string>;
  items?: {
    data: {
      current_period_end?: number;
      price: {
        lookup_key?: string | null;
        recurring?: { usage_type?: string };
      };
    }[];
  };
}

/** The base price's lookup key and period end (newer API versions keep it on the items). */
export function subscriptionSummary(sub: Subscription): {
  lookupKey: string | null;
  periodEnd: string | null;
} {
  const items = sub.items?.data ?? [];
  const base =
    items.find((i) => i.price.recurring?.usage_type !== 'metered') ?? items[0];
  const end = sub.current_period_end ?? base?.current_period_end;
  return {
    lookupKey: base?.price.lookup_key ?? null,
    periodEnd: end ? new Date(end * 1000).toISOString() : null,
  };
}

/** Our plan and tenant status for a Stripe subscription status. */
export function tenantStateFor(
  status: string,
  plan: PlanPrices | null
): { plan: Tier; status: 'active' | 'past_due' | 'trial' } {
  if (!plan) return { plan: 'free', status: 'active' };
  switch (status) {
    case 'active':
    case 'trialing':
      return { plan: plan.tier, status: 'active' };
    case 'past_due':
      return { plan: plan.tier, status: 'past_due' };
    case 'incomplete':
      return { plan: 'free', status: 'trial' };
    default:
      // canceled, unpaid, incomplete_expired, paused: back to the free plan.
      return { plan: 'free', status: 'active' };
  }
}

export function slugFor(name: string, suffix: string): string {
  const stem = name
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
    .replace(/-+$/, '');
  return `${stem || 'org'}-${suffix}`;
}

async function tenantForCustomer(
  env: Env,
  customer: string
): Promise<string | null> {
  const rows = await withLookup(
    env,
    { 'app.stripe_customer_id': customer },
    (tx) =>
      tx.query<{ tenant_id: string }>('SELECT tenant_id FROM billing_accounts')
  );
  return rows[0]?.tenant_id ?? null;
}

async function applySubscription(
  tx: Tx,
  tenantId: string,
  sub: Subscription
): Promise<void> {
  const { lookupKey, periodEnd } = subscriptionSummary(sub);
  const plan = planForLookupKey(lookupKey);
  const state = tenantStateFor(sub.status, plan);
  await tx.query(
    `UPDATE billing_accounts
        SET stripe_subscription_id = $2, lookup_key = $3, status = $4,
            current_period_end = $5, cancel_at_period_end = $6,
            allowance_pages = $7
      WHERE tenant_id = $1`,
    [
      tenantId,
      sub.id,
      lookupKey,
      sub.status,
      periodEnd,
      Boolean(sub.cancel_at_period_end),
      // Pages included per year, whichever interval is billed (plan_limits).
      plan ? (await planLimits(tx, plan.tier)).includedPages : 0,
    ]
  );
  await tx.query(
    `UPDATE tenants SET plan = $2, status = $3, stripe_customer_id = $4,
            stripe_subscription_id = $5
      WHERE id = $1`,
    [tenantId, state.plan, state.status, sub.customer, sub.id]
  );
}

/**
 * The tenant an upgrade's Checkout Session names (upgradeParams). Only this Worker creates
 * sessions with that metadata, and the webhook is signed, so the id can be trusted.
 */
export function upgradeTenantOf(
  session: Record<string, unknown>
): string | null {
  const metadata = (session.metadata ?? {}) as Record<string, string>;
  const id = metadata.tenant_id ?? session.client_reference_id;
  return typeof id === 'string' && isUuid(id) ? id : null;
}

/** checkout.session.completed for an upgrade: the subscription joins the tenant it names. */
async function attach(
  env: Env,
  call: StripeCall,
  tenantId: string,
  customer: string,
  subscriptionId: string,
  session: Record<string, unknown>
): Promise<string | null> {
  const sub = await call<Subscription>(
    'GET',
    `/v1/subscriptions/${encodeURIComponent(subscriptionId)}`
  );
  const details = (session.customer_details ?? {}) as { email?: string };
  return withTenant(env, tenantId, async (tx) => {
    const found = await tx.query('SELECT 1 FROM tenants WHERE id = $1', [
      tenantId,
    ]);
    if (!found.length) {
      console.error('upgrade for a tenant that is gone', tenantId);
      return null;
    }
    // A tenant that had a plan before keeps one billing account: the new customer and
    // subscription replace the old ones, and the allowance year starts again.
    await tx.query(
      `INSERT INTO billing_accounts (tenant_id, stripe_customer_id, buyer_email, claimed_at)
       VALUES ($1, $2, $3, now())
       ON CONFLICT (tenant_id) DO UPDATE
         SET stripe_customer_id = EXCLUDED.stripe_customer_id,
             stripe_subscription_id = NULL, allowance_start = now(), pages_used = 0`,
      [tenantId, customer, details.email ?? null]
    );
    await applySubscription(tx, tenantId, sub);
    return tenantId;
  });
}

/** checkout.session.completed: create the tenant the buyer paid for (once per customer). */
async function provision(
  env: Env,
  call: StripeCall,
  session: Record<string, unknown>
): Promise<string | null> {
  if (session.mode !== 'subscription') return null;
  const customer = typeof session.customer === 'string' ? session.customer : '';
  const subscriptionId =
    typeof session.subscription === 'string' ? session.subscription : '';
  if (!customer || !subscriptionId) return null;
  const named = upgradeTenantOf(session);
  if (named) return attach(env, call, named, customer, subscriptionId, session);
  const existing = await tenantForCustomer(env, customer);
  if (existing) return existing;

  const sub = await call<Subscription>(
    'GET',
    `/v1/subscriptions/${encodeURIComponent(subscriptionId)}`
  );
  const fields = (session.custom_fields ?? []) as {
    key: string;
    text?: { value?: string | null };
  }[];
  const details = (session.customer_details ?? {}) as {
    email?: string;
    name?: string;
  };
  const name =
    fields.find((f) => f.key === 'organization')?.text?.value?.trim() ||
    details.name?.trim() ||
    'My organization';
  const tenantId = crypto.randomUUID();
  await withTenant(env, tenantId, async (tx) => {
    await tx.query(
      `INSERT INTO tenants (id, slug, name, plan, status)
       VALUES ($1, $2, $3, 'free', 'trial')`,
      [tenantId, slugFor(name, tenantId.slice(0, 8)), name.slice(0, 120)]
    );
    await tx.query(
      `INSERT INTO billing_accounts (tenant_id, stripe_customer_id, claim_token_sha256,
                                     buyer_email)
       VALUES ($1, $2, sha256(convert_to($3, 'UTF8')), $4)`,
      [tenantId, customer, String(session.id), details.email ?? null]
    );
    await applySubscription(tx, tenantId, sub);
  });
  return tenantId;
}

/** The Checkout Session parameters for paying to run waiting job `jobId` now. */
export function runNowParams(
  tenantId: string,
  jobId: string,
  priceId: string,
  base: string,
  customer: string | null
) {
  const done = `${base}/v1/billing/run-now/done?job=${encodeURIComponent(jobId)}`;
  return {
    mode: 'payment',
    line_items: [{ price: priceId, quantity: 1 }],
    success_url: done,
    cancel_url: `${done}&cancelled=1`,
    ...(customer ? { customer } : { customer_creation: 'always' }),
    metadata: { kind: 'run_now', tenant_id: tenantId, job_id: jobId },
    payment_intent_data: {
      metadata: { kind: 'run_now', tenant_id: tenantId, job_id: jobId },
    },
  };
}

/** POST /v1/jobs/:id/run-now: a Checkout link that, once paid, starts the waiting job. */
export async function runNowCheckout(
  request: Request,
  env: Env,
  tenantId: string,
  jobId: string
): Promise<Response> {
  return json({
    checkout_url: await runNowCheckoutUrl(request, env, tenantId, jobId),
  });
}

/** The Checkout page for paying to run waiting job `jobId` now. */
export async function runNowCheckoutUrl(
  request: Request,
  env: Env,
  tenantId: string,
  jobId: string
): Promise<string> {
  await waitingJob(env, tenantId, jobId);
  const call = stripeApi(env);
  try {
    const prices = await priceIdsFor(call, [RUN_NOW_PRICE]);
    const rows = await withTenant(env, tenantId, (tx) =>
      tx.query<{ stripe_customer_id: string }>(
        'SELECT stripe_customer_id FROM billing_accounts WHERE tenant_id = $1',
        [tenantId]
      )
    );
    const session = await call<{ id: string; url: string }>(
      'POST',
      '/v1/checkout/sessions',
      runNowParams(
        tenantId,
        jobId,
        prices[RUN_NOW_PRICE]!,
        baseUrl(env, request),
        rows[0]?.stripe_customer_id ?? null
      )
    );
    return session.url;
  } catch (error) {
    if (error instanceof StripeError) {
      console.error('stripe error', error.status, error.code, error.message);
      throw new HttpError(502, 'STRIPE_ERROR', 'the payment service failed');
    }
    throw error;
  }
}

/** checkout.session.completed for a "run now" payment: start the job. */
async function runNowPaid(
  env: Env,
  session: Record<string, unknown>
): Promise<Response> {
  const meta = (session.metadata ?? {}) as Record<string, string>;
  const tenantId = meta.tenant_id ?? '';
  const jobId = meta.job_id ?? '';
  if (
    !isUuid(tenantId) ||
    !isUuid(jobId) ||
    session.payment_status !== 'paid'
  ) {
    return json({ received: true, ignored: 'run_now' });
  }
  const payment =
    typeof session.payment_intent === 'string'
      ? session.payment_intent
      : String(session.id);
  const started = await runPaidJob(env, tenantId, jobId, payment);
  return json({ received: true, job_id: jobId, started });
}

export function runNowDonePage(cancelled: boolean): string {
  const title = cancelled ? 'Payment cancelled' : 'Your job is starting';
  const body = cancelled
    ? '<p>No payment was taken. The job keeps its place in line and starts when a running job finishes.</p>'
    : '<p>Thank you. Your payment went through and the job is starting now. You can close this page.</p>';
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>${title} · Make PDF Accessible</title>
<style>:root{color-scheme:light dark;font-family:system-ui,sans-serif}body{max-width:30rem;margin:4rem auto;padding:0 1rem;line-height:1.5}</style>
</head><body><main>
<h1>${title}</h1>
${body}
</main></body></html>`;
}

function runNowDone(request: Request): Response {
  const cancelled = new URL(request.url).searchParams.has('cancelled');
  return new Response(runNowDonePage(cancelled), {
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'content-security-policy':
        "default-src 'none'; style-src 'unsafe-inline'",
    },
  });
}

async function webhook(request: Request, env: Env): Promise<Response> {
  const call = stripeApi(env);
  if (!env.STRIPE_WEBHOOK_SECRET) {
    throw new HttpError(503, 'BILLING_DISABLED', 'no webhook secret');
  }
  const payload = await request.text();
  const signed = await verifyStripeSignature(
    payload,
    request.headers.get('stripe-signature'),
    env.STRIPE_WEBHOOK_SECRET
  );
  if (!signed) throw new HttpError(400, 'BAD_SIGNATURE', 'signature mismatch');
  const event = JSON.parse(payload) as StripeEvent;
  const object = event.data.object;
  switch (event.type) {
    case 'checkout.session.completed': {
      if (
        (object.metadata as Record<string, string> | undefined)?.kind ===
        'run_now'
      ) {
        return runNowPaid(env, object);
      }
      const tenantId = await provision(env, call, object);
      return json({ received: true, tenant_id: tenantId });
    }
    case 'customer.subscription.created':
    case 'customer.subscription.updated':
    case 'customer.subscription.deleted': {
      const sub = object as unknown as Subscription;
      const tenantId = await tenantForCustomer(env, sub.customer);
      // Before checkout.session.completed, no tenant yet: provisioning reads the
      // subscription itself, so nothing is lost.
      if (tenantId) {
        // Events can arrive out of order: apply what Stripe says now.
        const current = await call<Subscription>(
          'GET',
          `/v1/subscriptions/${encodeURIComponent(sub.id)}`
        );
        await withTenant(env, tenantId, (tx) =>
          applySubscription(tx, tenantId, current)
        );
      }
      return json({ received: true, tenant_id: tenantId });
    }
    default:
      return json({ received: true, ignored: event.type });
  }
}

// ---------------------------------------------------------------------------
// The tenant's view
// ---------------------------------------------------------------------------

interface AccountRow extends Record<string, unknown> {
  stripe_customer_id: string;
  lookup_key: string | null;
  status: string;
  current_period_end: string | null;
  cancel_at_period_end: boolean;
  allowance_pages: number;
  allowance_start: string;
  pages_used: number;
}

async function account(request: Request, env: Env): Promise<Response> {
  const principal = await authenticate(request, env);
  requirePermission(principal, 'billing:manage');
  const rows = await withTenant(env, principal.tenantId, (tx) =>
    tx.query<AccountRow & { plan: string }>(
      `SELECT t.plan, b.stripe_customer_id, b.lookup_key, b.status,
              b.current_period_end, b.cancel_at_period_end, b.allowance_pages,
              b.allowance_start, b.pages_used
         FROM tenants t LEFT JOIN billing_accounts b ON b.tenant_id = t.id
        WHERE t.id = $1`,
      [principal.tenantId]
    )
  );
  const row = rows[0];
  if (!row) throw new HttpError(404, 'NOT_FOUND', 'no such tenant');
  // Without a subscription, a plan whose pages are included once (free) still has a cap the
  // dashboard shows: the same count allowance.ts enforces.
  const { limits, used } = await withTenant(
    env,
    principal.tenantId,
    async (tx) => {
      const limits = await planLimits(tx, row.plan);
      const used =
        !row.stripe_customer_id && limits.includedPer === 'once'
          ? await pagesUsed(tx)
          : null;
      return { limits, used };
    }
  );
  return json({
    plan: row.plan,
    subscription: row.stripe_customer_id
      ? {
          price: row.lookup_key,
          status: row.status,
          current_period_end: row.current_period_end,
          cancel_at_period_end: row.cancel_at_period_end,
        }
      : null,
    usage: row.stripe_customer_id
      ? {
          allowance_pages: row.allowance_pages,
          pages_used: row.pages_used,
          pages_left: Math.max(0, row.allowance_pages - row.pages_used),
          year_started: row.allowance_start,
        }
      : used !== null
        ? {
            allowance_pages: limits.includedPages,
            pages_used: used,
            pages_left: Math.max(0, limits.includedPages - used),
            year_started: null,
          }
        : null,
    included_pages: limits.includedPages,
    included_per: limits.includedPer,
  });
}

async function portal(request: Request, env: Env): Promise<Response> {
  const call = stripeApi(env);
  const principal = await authenticate(request, env);
  requirePermission(principal, 'billing:manage');
  const rows = await withTenant(env, principal.tenantId, (tx) =>
    tx.query<{ stripe_customer_id: string }>(
      'SELECT stripe_customer_id FROM billing_accounts WHERE tenant_id = $1',
      [principal.tenantId]
    )
  );
  const customer = rows[0]?.stripe_customer_id;
  if (!customer) {
    throw new HttpError(
      404,
      'NO_SUBSCRIPTION',
      'this tenant has no self-serve subscription'
    );
  }
  const session = await call<{ url: string }>(
    'POST',
    '/v1/billing_portal/sessions',
    {
      customer,
      return_url: `${(env.AUTH_URL || baseUrl(env, request)).replace(/\/$/, '')}/account`,
    }
  );
  return json({ url: session.url });
}

export async function handleBilling(
  request: Request,
  env: Env
): Promise<Response> {
  const { pathname } = new URL(request.url);
  try {
    if (pathname === '/v1/billing/start' && request.method === 'GET') {
      return await start(request, env);
    }
    if (pathname === '/v1/billing/welcome' && request.method === 'GET') {
      return welcome(request, env);
    }
    if (pathname === '/v1/billing/run-now/done' && request.method === 'GET') {
      return runNowDone(request);
    }
    if (pathname === '/v1/billing/webhook' && request.method === 'POST') {
      return await webhook(request, env);
    }
    if (pathname === '/v1/billing' && request.method === 'GET') {
      return await account(request, env);
    }
    if (pathname === '/v1/billing/portal' && request.method === 'POST') {
      return await portal(request, env);
    }
    if (pathname === '/v1/billing/upgrade' && request.method === 'POST') {
      return await upgrade(request, env);
    }
  } catch (error) {
    if (error instanceof StripeError) {
      console.error('stripe error', error.status, error.code, error.message);
      throw new HttpError(502, 'STRIPE_ERROR', 'the payment service failed');
    }
    throw error;
  }
  throw new HttpError(404, 'NOT_FOUND', 'no such route');
}

// ---------------------------------------------------------------------------
// Usage
// ---------------------------------------------------------------------------

/** Pages past the allowance that `pages` more would add, given `used` so far. */
export function overageOf(
  allowance: number,
  used: number,
  pages: number
): number {
  return Math.max(0, used + pages - allowance) - Math.max(0, used - allowance);
}

/**
 * Count a finished job's pages against the tenant's allowance, once per job. Returns true
 * when it left overage that still has to reach Stripe. Tenants without a billing account
 * (free, or sold by invoice) record nothing.
 */
export async function recordUsage(
  tx: Tx,
  tenantId: string,
  jobId: string,
  pages: number
): Promise<boolean> {
  if (!Number.isInteger(pages) || pages <= 0) return false;
  // A new allowance year starts every 12 months from the first.
  const accounts = await tx.query<{
    allowance_pages: number;
    pages_used: number;
  }>(
    `UPDATE billing_accounts
        SET pages_used = CASE WHEN allowance_start + interval '1 year' <= now()
                              THEN 0 ELSE pages_used END,
            allowance_start = allowance_start + make_interval(years =>
              GREATEST(0, date_part('year', age(now(), allowance_start))::int))
      WHERE tenant_id = $1
      RETURNING allowance_pages, pages_used`,
    [tenantId]
  );
  const acct = accounts[0];
  if (!acct) return false;
  const overage = overageOf(acct.allowance_pages, acct.pages_used, pages);
  const inserted = await tx.query<{ overage_pages: number }>(
    `INSERT INTO billing_usage (job_id, tenant_id, pages, overage_pages)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (job_id) DO NOTHING
     RETURNING overage_pages`,
    [jobId, tenantId, pages, overage]
  );
  if (inserted.length) {
    await tx.query(
      'UPDATE billing_accounts SET pages_used = pages_used + $2 WHERE tenant_id = $1',
      [tenantId, pages]
    );
    return overage > 0;
  }
  // Counted already; it may still be waiting for Stripe.
  const earlier = await tx.query<{ pending: boolean }>(
    `SELECT overage_pages > 0 AND reported_at IS NULL AS pending
       FROM billing_usage WHERE job_id = $1`,
    [jobId]
  );
  return Boolean(earlier[0]?.pending);
}

/** A `billing.report` message: send one job's overage to the Stripe meter. */
export async function reportUsage(
  env: Env,
  tenantId: string,
  jobId: string
): Promise<void> {
  const rows = await withTenant(env, tenantId, (tx) =>
    tx.query<{
      overage_pages: number;
      stripe_customer_id: string;
      created_at: Date;
    }>(
      `SELECT u.overage_pages, b.stripe_customer_id, u.created_at
         FROM billing_usage u JOIN billing_accounts b ON b.tenant_id = u.tenant_id
        WHERE u.job_id = $1 AND u.reported_at IS NULL AND u.overage_pages > 0`,
      [jobId]
    )
  );
  const row = rows[0];
  if (!row) return;
  // Stripe drops a second event with the same identifier (24 hours), so a retry after a
  // lost answer counts once.
  await stripeApi(env)('POST', '/v1/billing/meter_events', {
    event_name: METER_EVENT,
    identifier: `job-${jobId}`,
    timestamp: Math.floor(new Date(row.created_at).getTime() / 1000),
    payload: {
      stripe_customer_id: row.stripe_customer_id,
      value: row.overage_pages,
    },
  });
  await withTenant(env, tenantId, (tx) =>
    tx.query('UPDATE billing_usage SET reported_at = now() WHERE job_id = $1', [
      jobId,
    ])
  );
}
