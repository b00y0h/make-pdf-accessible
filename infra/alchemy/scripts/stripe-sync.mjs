// Makes a Stripe account match the price list (pricing review, 2026-12-07; BUSINESS-PLAN
// section 5) and points a webhook at this stage's pipeline Worker. Safe to run on every
// deploy: products have fixed ids, prices are found by lookup key, the meter by event name.
//
//   STRIPE_SECRET_KEY=sk_test_... node scripts/stripe-sync.mjs --stage dev \
//     --webhook https://pdf-accessibility-dev-pipeline.<subdomain>.workers.dev/v1/billing/webhook
//
// A price whose amount or interval changed gets a new price that takes over the lookup key;
// the old one stays for existing subscriptions. Stripe shows a webhook's signing secret only
// when it is created, so the endpoint is re-created on each run and the new secret goes to
// $GITHUB_ENV as STRIPE_WEBHOOK_SECRET (masked) for the Alchemy deploy that follows. Never
// printed otherwise. Live keys are refused unless --live is given.
import { appendFileSync } from 'node:fs';

const API = 'https://api.stripe.com';
export const METER_EVENT = 'pages_processed';
export const WEBHOOK_EVENTS = [
  'checkout.session.completed',
  'customer.subscription.created',
  'customer.subscription.updated',
  'customer.subscription.deleted',
];

const month = { interval: 'month' };
const year = { interval: 'year' };
const meteredMonth = { interval: 'month', metered: true };
const meteredYear = { interval: 'year', metered: true };

/** Product id -> name and prices (lookup key, cents, recurring or one-time). */
export const CATALOGUE = [
  {
    id: 'mpa_starter',
    name: 'Starter',
    prices: [
      ['starter_monthly', 14_900, month],
      ['starter_yearly', 149_000, year],
    ],
  },
  {
    id: 'mpa_starter_overage',
    name: 'Starter overage (per page)',
    prices: [
      ['starter_overage', 95, meteredMonth],
      ['starter_overage_yearly', 95, meteredYear],
    ],
  },
  {
    id: 'mpa_team',
    name: 'Team',
    prices: [
      ['team_monthly', 55_000, month],
      ['team_yearly', 600_000, year],
    ],
  },
  {
    id: 'mpa_team_overage',
    name: 'Team overage (per page)',
    prices: [
      ['team_overage', 90, meteredMonth],
      ['team_overage_yearly', 90, meteredYear],
    ],
  },
  {
    id: 'mpa_campus',
    name: 'Campus',
    prices: [['campus_yearly', 3_000_000, year]],
  },
  {
    id: 'mpa_campus_overage',
    name: 'Campus overage (per page)',
    prices: [['campus_overage', 55, meteredMonth]],
  },
  // Quoted per deal: a product, no list price.
  { id: 'mpa_enterprise', name: 'Enterprise', prices: [] },
  {
    id: 'mpa_page_packs',
    name: 'Page pack',
    prices: [
      ['pack_1000', 90_000, null],
      ['pack_5000', 400_000, null],
      ['pack_25000', 1_750_000, null],
    ],
  },
  {
    id: 'mpa_review_flagged',
    name: 'Flagged review (per page)',
    prices: [
      ['review_flagged_std', 350, null],
      ['review_flagged_express', 525, null],
      ['review_flagged_nextday', 700, null],
    ],
  },
  {
    id: 'mpa_review_full',
    name: 'Full review (per page)',
    prices: [
      ['review_full_std', 700, null],
      ['review_full_express', 1_050, null],
      ['review_full_nextday', 1_400, null],
    ],
  },
  {
    id: 'mpa_review_complex',
    name: 'Complex review (per page)',
    prices: [
      ['review_complex_std', 1_500, null],
      ['review_complex_express', 2_250, null],
      ['review_complex_nextday', 3_000, null],
    ],
  },
  {
    // Starts one job that is waiting for a free slot under the plan's concurrent-job limit
    // (workers/pipeline jobqueue.ts). Its pages are billed as usual.
    id: 'mpa_run_now',
    name: 'Run a waiting job now',
    prices: [['run_now_job', 900, null]],
  },
  {
    id: 'mpa_extra_domain',
    name: 'Extra domain',
    prices: [['extra_domain_yearly', 60_000, year]],
  },
  {
    id: 'mpa_inventory_engagement',
    name: 'Inventory engagement',
    prices: [
      ['inventory_domain', 250_000, null],
      ['inventory_small', 75_000, null],
    ],
  },
  {
    id: 'mpa_enterprise_onboarding',
    name: 'Enterprise onboarding',
    prices: [['enterprise_onboarding', 1_500_000, null]],
  },
  {
    id: 'mpa_dedicated_deployment',
    name: 'Dedicated deployment',
    prices: [['dedicated_deployment_yearly', 4_000_000, year]],
  },
];

export function formEncode(params, prefix = '') {
  const pairs = [];
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null) continue;
    const name = prefix ? `${prefix}[${key}]` : key;
    if (Array.isArray(value)) {
      value.forEach((item, index) => {
        if (item !== null && typeof item === 'object') {
          pairs.push(formEncode(item, `${name}[${index}]`));
        } else {
          pairs.push(
            `${encodeURIComponent(`${name}[${index}]`)}=${encodeURIComponent(String(item))}`
          );
        }
      });
    } else if (typeof value === 'object') {
      pairs.push(formEncode(value, name));
    } else {
      pairs.push(
        `${encodeURIComponent(name)}=${encodeURIComponent(String(value))}`
      );
    }
  }
  return pairs.filter(Boolean).join('&');
}

function client(key, fetcher = fetch) {
  return async (method, path, params = {}) => {
    const body = formEncode(params);
    const url =
      method === 'GET' && body ? `${API}${path}?${body}` : `${API}${path}`;
    const res = await fetcher(url, {
      method,
      headers: {
        authorization: `Bearer ${key}`,
        ...(method === 'GET'
          ? {}
          : { 'content-type': 'application/x-www-form-urlencoded' }),
      },
      body: method === 'GET' ? undefined : body,
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) {
      const error = new Error(
        `${method} ${path}: ${res.status} ${json.error?.message ?? ''}`
      );
      error.status = res.status;
      throw error;
    }
    return json;
  };
}

/** True when an existing price already says what the catalogue says. */
export function priceMatches(price, cents, recurring) {
  if (price.unit_amount !== cents || price.currency !== 'usd') return false;
  if (!recurring) return price.type === 'one_time';
  return (
    price.type === 'recurring' &&
    price.recurring?.interval === recurring.interval &&
    (price.recurring?.usage_type === 'metered') === Boolean(recurring.metered)
  );
}

async function ensureMeter(call) {
  const meters = await call('GET', '/v1/billing/meters', {
    status: 'active',
    limit: 100,
  });
  const found = meters.data.find((m) => m.event_name === METER_EVENT);
  if (found) return found.id;
  const meter = await call('POST', '/v1/billing/meters', {
    display_name: 'Pages processed past the plan allowance',
    event_name: METER_EVENT,
    default_aggregation: { formula: 'sum' },
    customer_mapping: {
      type: 'by_id',
      event_payload_key: 'stripe_customer_id',
    },
    value_settings: { event_payload_key: 'value' },
  });
  console.log(`created meter ${meter.id}`);
  return meter.id;
}

async function ensureProduct(call, product) {
  try {
    const existing = await call('GET', `/v1/products/${product.id}`);
    if (existing.name !== product.name || !existing.active) {
      await call('POST', `/v1/products/${product.id}`, {
        name: product.name,
        active: 'true',
      });
    }
  } catch (error) {
    if (error.status !== 404) throw error;
    await call('POST', '/v1/products', { id: product.id, name: product.name });
    console.log(`created product ${product.id}`);
  }
}

async function ensurePrices(call, product, meterId) {
  if (!product.prices.length) return;
  const keys = product.prices.map(([key]) => key);
  const found = await call('GET', '/v1/prices', {
    lookup_keys: keys,
    limit: 100,
  });
  const byKey = new Map(found.data.map((p) => [p.lookup_key, p]));
  for (const [key, cents, recurring] of product.prices) {
    const existing = byKey.get(key);
    if (existing && existing.active && priceMatches(existing, cents, recurring))
      continue;
    await call('POST', '/v1/prices', {
      product: product.id,
      currency: 'usd',
      unit_amount: cents,
      lookup_key: key,
      transfer_lookup_key: 'true',
      ...(recurring
        ? {
            recurring: {
              interval: recurring.interval,
              ...(recurring.metered
                ? { usage_type: 'metered', meter: meterId }
                : {}),
            },
          }
        : {}),
    });
    console.log(`${existing ? 'replaced' : 'created'} price ${key}`);
  }
}

async function replaceWebhook(call, stage, url) {
  const endpoints = await call('GET', '/v1/webhook_endpoints', { limit: 100 });
  for (const endpoint of endpoints.data) {
    if (endpoint.metadata?.mpa_stage === stage) {
      await call('DELETE', `/v1/webhook_endpoints/${endpoint.id}`);
    }
  }
  const created = await call('POST', '/v1/webhook_endpoints', {
    url,
    enabled_events: WEBHOOK_EVENTS,
    description: `Make PDF Accessible pipeline (${stage})`,
    metadata: { mpa_stage: stage },
  });
  console.log(`webhook endpoint ${created.id} -> ${url}`);
  return created.secret;
}

function args(argv) {
  const out = { live: false };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--stage') out.stage = argv[++i];
    else if (argv[i] === '--webhook') out.webhook = argv[++i];
    else if (argv[i] === '--live') out.live = true;
  }
  return out;
}

export async function main(argv = process.argv.slice(2), env = process.env) {
  const { stage, webhook, live } = args(argv);
  const key = env.STRIPE_SECRET_KEY?.trim();
  if (!key) throw new Error('STRIPE_SECRET_KEY is not set');
  if (!stage) throw new Error('--stage is required');
  if (key.startsWith('sk_live_') && !live)
    throw new Error('a live key needs --live');
  const call = client(key);
  const meterId = await ensureMeter(call);
  for (const product of CATALOGUE) {
    await ensureProduct(call, product);
    await ensurePrices(call, product, meterId);
  }
  if (webhook) {
    const secret = await replaceWebhook(call, stage, webhook);
    if (env.GITHUB_ENV) {
      console.log(`::add-mask::${secret}`);
      appendFileSync(env.GITHUB_ENV, `STRIPE_WEBHOOK_SECRET=${secret}\n`);
    } else {
      console.log(
        'signing secret not saved: set GITHUB_ENV, or create the endpoint by hand'
      );
    }
  }
  console.log('stripe catalogue in sync');
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((error) => {
    console.error(error.message);
    process.exit(1);
  });
}
