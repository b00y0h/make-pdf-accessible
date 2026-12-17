// Usage meters (Enterprise Spec 4, step 14 "per-stage cost meters"): what each job used, by
// stage: pages, figures, QA elements, busy time and model tokens (services/db 0027).
//
// The event consumer (events.ts) meters every job event it stores for the first time, so a
// redelivered Queue message adds nothing. Rows are running totals per job, stage, meter and
// model.
//
//   GET /v1/usage?days=30     {from, to, jobs, totals[], by_day[]}            jobs:read
import { HttpError, json } from './api.ts';
import { authenticate, requirePermission } from './auth.ts';
import { type Tx, withTenant } from './db.ts';
import type { Env, JobEvent } from './env.ts';

export const METERS = [
  'pages',
  'figures',
  'qa_elements',
  'busy_ms',
  'input_tokens',
  'output_tokens',
] as const;
export type Meter = (typeof METERS)[number];

export interface MeterRow {
  tenantId: string;
  jobId: string;
  stage: string;
  meter: Meter;
  model: string;
  quantity: number;
}

export const isUsagePath = (pathname: string): boolean =>
  /^\/v1\/usage\/?$/.test(pathname);

/**
 * A step name as a stage: page steps lose their number ("page 3 describe" is describe),
 * words are joined with "_" ("export html" is export_html, "compare inhouse" is
 * compare_inhouse).
 */
export function stageOf(step: string | undefined | null): string {
  const name = (step ?? '')
    .toLowerCase()
    .replace(/^page \d+\s*/, '')
    .replace(/\s+failed$/, '')
    .trim();
  const stage = name
    .replace(/[^a-z]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 40);
  return stage || 'other';
}

const count = (value: unknown): number =>
  typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.round(value)
    : 0;

interface Tokens {
  input_tokens?: unknown;
  output_tokens?: unknown;
}

/** The meter rows one batch of new job events adds (zero quantities left out). */
export function metersFrom(events: readonly JobEvent[]): MeterRow[] {
  const rows = new Map<string, MeterRow>();
  const add = (
    e: JobEvent,
    stage: string,
    meter: Meter,
    quantity: number,
    model = ''
  ) => {
    if (quantity <= 0) return;
    const key = `${e.job_id}|${stage}|${meter}|${model}`;
    const row = rows.get(key);
    if (row) row.quantity += quantity;
    else
      rows.set(key, {
        tenantId: e.tenant_id,
        jobId: e.job_id,
        stage,
        meter,
        model,
        quantity,
      });
  };
  const tokens = (
    e: JobEvent,
    stage: string,
    usage: unknown,
    model: unknown
  ) => {
    if (!usage || typeof usage !== 'object') return;
    const t = usage as Tokens;
    const name = typeof model === 'string' && model ? model : 'unknown';
    add(e, stage, 'input_tokens', count(t.input_tokens), name);
    add(e, stage, 'output_tokens', count(t.output_tokens), name);
  };

  for (const e of events) {
    const detail = (e.detail ?? {}) as Record<string, unknown>;
    const busy = count(e.duration_ms);
    switch (e.type) {
      case 'step.finished':
      case 'step.failed':
        add(e, stageOf(e.step), 'busy_ms', busy);
        break;
      case 'page.tagged':
        add(e, 'tag', 'pages', 1);
        add(e, 'tag', 'busy_ms', busy);
        break;
      case 'page.attempt_failed':
        add(e, 'tag', 'busy_ms', busy);
        break;
      case 'page.ocr':
        add(e, 'ocr', 'pages', 1);
        add(e, 'ocr', 'busy_ms', busy);
        break;
      case 'page.ocr_failed':
        add(e, 'ocr', 'busy_ms', busy);
        break;
      case 'page.described': {
        const figures = Array.isArray(detail.figures) ? detail.figures : [];
        add(
          e,
          'describe',
          'figures',
          figures.filter(
            (f) => (f as { status?: unknown })?.status === 'described'
          ).length
        );
        add(e, 'describe', 'busy_ms', busy);
        tokens(e, 'describe', detail.usage, detail.model);
        break;
      }
      case 'page.describe_failed':
        add(e, 'describe', 'busy_ms', busy);
        break;
      case 'engine.compared':
      case 'engine.compare_failed':
        add(e, 'compare', 'busy_ms', busy);
        break;
      case 'qa.scored':
        add(e, 'qa', 'qa_elements', count(detail.elements));
        tokens(e, 'qa', detail.usage, detail.model);
        break;
      case 'job.completed':
      case 'job.partial':
        add(e, 'job', 'pages', count(detail.billable_pages));
        break;
    }
  }
  return [...rows.values()];
}

/** Add rows to the running totals, in the caller's tenant transaction. */
export async function recordMeters(
  tx: Tx,
  rows: readonly MeterRow[]
): Promise<void> {
  for (const r of rows) {
    await tx.query(
      `INSERT INTO usage_meters (tenant_id, job_id, stage, meter, model, quantity)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (job_id, stage, meter, model)
       DO UPDATE SET quantity = usage_meters.quantity + EXCLUDED.quantity,
                     updated_at = now()`,
      [r.tenantId, r.jobId, r.stage, r.meter, r.model, r.quantity]
    );
  }
}

export const MAX_DAYS = 400;

export function windowDays(params: URLSearchParams): number {
  const raw = params.get('days');
  if (raw === null) return 30;
  const days = Number(raw);
  if (!Number.isInteger(days) || days < 1 || days > MAX_DAYS)
    throw new HttpError(
      400,
      'INVALID_DAYS',
      `days is a whole number from 1 to ${MAX_DAYS}`
    );
  return days;
}

export async function handleUsage(
  request: Request,
  env: Env
): Promise<Response> {
  const principal = await authenticate(request, env);
  requirePermission(principal, 'jobs:read');
  if (request.method !== 'GET')
    throw new HttpError(405, 'METHOD_NOT_ALLOWED', 'use GET');
  const days = windowDays(new URL(request.url).searchParams);
  const to = new Date();
  const from = new Date(to.getTime() - days * 86_400_000);
  const [totals, byDay, jobs] = await withTenant(
    env,
    principal.tenantId,
    async (tx) => [
      await tx.query<{
        stage: string;
        meter: Meter;
        model: string;
        quantity: string;
      }>(
        `SELECT stage, meter, model, sum(quantity)::text AS quantity
           FROM usage_meters WHERE created_at >= $1
          GROUP BY stage, meter, model ORDER BY stage, meter, model`,
        [from.toISOString()]
      ),
      await tx.query<{ day: string; pages: string }>(
        `SELECT to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day,
                sum(quantity)::text AS pages
           FROM usage_meters
          WHERE created_at >= $1 AND stage = 'job' AND meter = 'pages'
          GROUP BY day ORDER BY day`,
        [from.toISOString()]
      ),
      await tx.query<{ jobs: number }>(
        `SELECT count(DISTINCT job_id)::int AS jobs
           FROM usage_meters WHERE created_at >= $1`,
        [from.toISOString()]
      ),
    ]
  );
  return json({
    from: from.toISOString(),
    to: to.toISOString(),
    days,
    jobs: jobs[0]?.jobs ?? 0,
    totals: totals.map((r) => ({ ...r, quantity: Number(r.quantity) })),
    by_day: byDay.map((r) => ({ day: r.day, pages: Number(r.pages) })),
  });
}
