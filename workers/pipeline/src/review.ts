// The review queue (Remediation Pipeline PRD Feature 6, Pipeline Spec 6): machine output a
// person must approve, edit or reject before a document is final. The describe step writes
// alt text items and the OCR step writes weak-OCR pages (remediate.ts, store.ts
// replaceReviewItems); this is where people read and resolve them.
//
//   GET  /v1/review                 ?status=open|resolved|all&kind=&job_id=&cursor=&limit=
//                                   items, newest job first, with the job's title  jobs:read
//   GET  /v1/review/summary         open items by kind, and jobs with open items    jobs:read
//   POST /v1/review/:id             {action: approve|edit|reject, alt?, decorative?, note?}
//                                                                                  review:write
//
// Machine alt text is never final until a person approves it (legal review register L10).
// Alt text is approved or edited, not rejected: a figure needs words or a decorative mark.
// When the last open item of a document's current job is answered, the document moves from
// `remediated` to `verified` and a review run of the `remediate` Workflow starts: it writes
// the edited alt text into the delivered PDF, checks it again and signs a new revision of
// the evidence pack (remediate.ts reviewRun).
import { HttpError, json } from './api.ts';
import { authenticate, requirePermission } from './auth.ts';
import { type Tx, withTenant } from './db.ts';
import type { Env } from './env.ts';
import { isUuid } from './keys.ts';
import type { RemediateParams } from './remediate.ts';
import type { Tier } from './env.ts';

export const REVIEW_ACTIONS = ['approve', 'edit', 'reject'] as const;
export type ReviewAction = (typeof REVIEW_ACTIONS)[number];
const STATUS_FOR: Record<ReviewAction, string> = {
  approve: 'approved',
  edit: 'edited',
  reject: 'rejected',
};
const KINDS = [
  'alt_text',
  'reading_order',
  'heading_level',
  'table_header',
  'list_structure',
  'language',
  'link_text',
  'ocr_page',
];
const MAX_ALT = 2000;
const MAX_LIMIT = 200;

export const isReviewPath = (pathname: string): boolean =>
  /^\/v1\/review(\/|$)/.test(pathname);

/** The page an element is on, from refs like `page:3` or `page:3/figure:2`. */
export function pageOf(elementRef: string): number | null {
  const match = /^page:(\d+)(?:\/|$)/.exec(elementRef);
  return match ? Number(match[1]) : null;
}

export interface Resolution {
  status: string;
  resolution: Record<string, unknown>;
}

/** What a person's answer records, or an error saying why it is refused. */
export function resolve(
  kind: string,
  body: Record<string, unknown>
): Resolution {
  const action = body.action;
  if (!(REVIEW_ACTIONS as readonly unknown[]).includes(action))
    throw new HttpError(
      400,
      'INVALID_ACTION',
      `action is ${REVIEW_ACTIONS.join(', ')}`
    );
  const note =
    typeof body.note === 'string' && body.note.trim()
      ? body.note.trim().slice(0, 1000)
      : null;
  if (action === 'reject' && kind === 'alt_text')
    throw new HttpError(
      400,
      'INVALID_ACTION',
      'alt text is approved or edited: write better words, or mark the image decorative'
    );
  const resolution: Record<string, unknown> = { action };
  if (note) resolution.note = note;
  if (action === 'edit') {
    if (kind !== 'alt_text')
      throw new HttpError(
        400,
        'INVALID_ACTION',
        'only alt text can be edited here; approve or reject this item'
      );
    const decorative = body.decorative === true;
    const alt = typeof body.alt === 'string' ? body.alt.trim() : '';
    if (!decorative && !alt)
      throw new HttpError(
        400,
        'ALT_REQUIRED',
        'write the alt text, or mark the image decorative'
      );
    if (alt.length > MAX_ALT)
      throw new HttpError(
        400,
        'ALT_TOO_LONG',
        `alt text is at most ${MAX_ALT} characters`
      );
    resolution.alt = decorative ? '' : alt;
    resolution.decorative = decorative;
  }
  return { status: STATUS_FOR[action as ReviewAction], resolution };
}

const ITEM_COLUMNS = `r.id, r.job_id, r.document_id, r.element_ref, r.kind, r.proposed,
  r.confidence, r.status, r.resolution, r.resolved_at, r.created_at,
  d.title AS document_title, u.email AS resolved_by_email`;

function present(row: Record<string, unknown>) {
  return {
    ...row,
    confidence: row.confidence === null ? null : Number(row.confidence),
    page: pageOf(String(row.element_ref)),
  };
}

async function list(env: Env, tenantId: string, params: URLSearchParams) {
  const status = params.get('status') ?? 'open';
  if (!['open', 'resolved', 'all'].includes(status))
    throw new HttpError(
      400,
      'INVALID_STATUS',
      'status is open, resolved or all'
    );
  const kind = params.get('kind');
  if (kind && !KINDS.includes(kind))
    throw new HttpError(400, 'INVALID_KIND', `kind is ${KINDS.join(', ')}`);
  const jobId = params.get('job_id');
  if (jobId && !isUuid(jobId))
    throw new HttpError(400, 'INVALID_JOB', 'job_id is a UUID');
  const limit = Math.min(
    MAX_LIMIT,
    Math.max(1, Number(params.get('limit')) || 50)
  );
  const cursor = Math.max(0, Number(params.get('cursor')) || 0);
  const rows = await withTenant(env, tenantId, (tx) =>
    tx.query(
      `SELECT ${ITEM_COLUMNS}
         FROM review_items r
         JOIN documents d ON d.id = r.document_id
         JOIN jobs j ON j.id = r.job_id
         LEFT JOIN users u ON u.id = r.resolved_by
        WHERE ($1 = 'all' OR ($1 = 'open') = (r.status = 'open'))
          AND ($2::text IS NULL OR r.kind = $2)
          AND ($3::uuid IS NULL OR r.job_id = $3)
        ORDER BY j.created_at DESC, r.job_id, r.confidence NULLS FIRST, r.element_ref
        LIMIT $4 OFFSET $5`,
      [status, kind, jobId, limit + 1, cursor]
    )
  );
  const more = rows.length > limit;
  return json({
    items: rows.slice(0, limit).map(present),
    next_cursor: more ? String(cursor + limit) : null,
  });
}

async function summary(env: Env, tenantId: string) {
  const [byKind, jobs] = await withTenant(env, tenantId, async (tx) => [
    await tx.query<{ kind: string; open: number }>(
      `SELECT kind, count(*)::int AS open FROM review_items
        WHERE status = 'open' GROUP BY kind ORDER BY kind`
    ),
    await tx.query(
      `SELECT r.job_id, d.title AS document_title, count(*)::int AS open
         FROM review_items r JOIN documents d ON d.id = r.document_id
        WHERE r.status = 'open'
        GROUP BY r.job_id, d.title
        ORDER BY max(r.created_at) DESC
        LIMIT 100`
    ),
  ]);
  const by_kind = Object.fromEntries(byKind.map((r) => [r.kind, r.open]));
  const open = byKind.reduce((n, r) => n + r.open, 0);
  return json({ open, by_kind, jobs });
}

/** After a resolution: a document whose current job has nothing open is verified. */
async function markVerified(tx: Tx, jobId: string): Promise<boolean> {
  const rows = await tx.query<{ id: string }>(
    `UPDATE documents d SET status = 'verified', updated_at = now()
      WHERE d.current_job_id = $1 AND d.status = 'remediated'
        AND NOT EXISTS (SELECT 1 FROM review_items
                         WHERE job_id = $1 AND status = 'open')
      RETURNING d.id`,
    [jobId]
  );
  return rows.length > 0;
}

async function answer(
  env: Env,
  tenantId: string,
  userId: string | null,
  id: string,
  body: Record<string, unknown>
) {
  const result = await withTenant(env, tenantId, async (tx) => {
    const found = await tx.query<{ kind: string; job_id: string }>(
      'SELECT kind, job_id FROM review_items WHERE id = $1 FOR UPDATE',
      [id]
    );
    const item = found[0];
    if (!item) throw new HttpError(404, 'NOT_FOUND', 'no such review item');
    const { status, resolution } = resolve(item.kind, body);
    await tx.query(
      `UPDATE review_items
          SET status = $2, resolution = $3, resolved_by = $4, resolved_at = now()
        WHERE id = $1`,
      [id, status, JSON.stringify(resolution), userId]
    );
    const verified = await markVerified(tx, item.job_id);
    const remaining = await tx.query<{ open: number }>(
      `SELECT count(*)::int AS open FROM review_items
        WHERE job_id = $1 AND status = 'open'`,
      [item.job_id]
    );
    const rows = await tx.query(
      `SELECT ${ITEM_COLUMNS}
         FROM review_items r JOIN documents d ON d.id = r.document_id
         LEFT JOIN users u ON u.id = r.resolved_by
        WHERE r.id = $1`,
      [id]
    );
    const open = remaining[0]?.open ?? 0;
    return {
      jobId: item.job_id,
      review: open === 0 ? await reviewParams(tx, tenantId, item.job_id) : null,
      body: {
        item: present(rows[0]!),
        job_open: open,
        document_verified: verified,
      },
    };
  });
  let reviewRun: string | null = null;
  if (result.review) reviewRun = await startReviewRun(env, result.review);
  return json({ ...result.body, review_run: reviewRun });
}

/** The params of a review run, when the job has finished; null while it runs. */
export async function reviewParams(
  tx: Tx,
  tenantId: string,
  jobId: string
): Promise<RemediateParams | null> {
  const rows = await tx.query<{
    document_id: string;
    source_sha256: string;
    recipe: string;
    profile: RemediateParams['profile'];
    status: string;
    title: string | null;
    plan: Tier;
    revision: number | null;
  }>(
    `SELECT j.document_id, j.source_sha256, j.recipe, j.profile, j.status, d.title,
            t.plan, (SELECT max(revision) FROM evidence_packs e WHERE e.job_id = j.id) AS revision
       FROM jobs j JOIN documents d ON d.id = j.document_id JOIN tenants t ON t.id = j.tenant_id
      WHERE j.id = $1`,
    [jobId]
  );
  const job = rows[0];
  if (!job || (job.status !== 'completed' && job.status !== 'partial'))
    return null;
  return {
    jobId,
    tenantId,
    documentId: job.document_id,
    sha256: job.source_sha256.trim(),
    recipe: job.recipe.trim(),
    profile: job.profile,
    tier: job.plan,
    title: job.title,
    lang: null,
    review: { revision: Number(job.revision ?? 1) + 1 },
  };
}

/**
 * Start a review run. Each start gets its own instance, so a person who answers an item
 * again later starts another; the run skips a revision that is already written.
 */
export async function startReviewRun(
  env: Env,
  params: RemediateParams
): Promise<string | null> {
  const id = `review-${params.jobId}-${params.review!.revision}-${Date.now().toString(36)}`;
  try {
    return (await env.REMEDIATE.create({ id, params })).id;
  } catch (error) {
    // The answer is saved either way; the job keeps its first file until a run succeeds.
    console.error('review run did not start', params.jobId, error);
    return null;
  }
}

async function readBody(request: Request): Promise<Record<string, unknown>> {
  try {
    const value: unknown = await request.json();
    if (value && typeof value === 'object' && !Array.isArray(value))
      return value as Record<string, unknown>;
  } catch {
    // fall through
  }
  throw new HttpError(400, 'INVALID_BODY', 'send a JSON object');
}

export async function handleReview(
  request: Request,
  env: Env
): Promise<Response> {
  const principal = await authenticate(request, env);
  const url = new URL(request.url);
  const parts = url.pathname.split('/').filter(Boolean);
  const method = request.method;

  if (parts.length === 2 && method === 'GET') {
    requirePermission(principal, 'jobs:read');
    return list(env, principal.tenantId, url.searchParams);
  }
  if (parts.length === 3 && parts[2] === 'summary' && method === 'GET') {
    requirePermission(principal, 'jobs:read');
    return summary(env, principal.tenantId);
  }
  const id = parts[2];
  if (parts.length === 3 && method === 'POST' && id && isUuid(id)) {
    if (!principal.permissions.includes('review:write'))
      throw new HttpError(
        403,
        'FORBIDDEN',
        'your role cannot review items (needs review:write)'
      );
    return answer(
      env,
      principal.tenantId,
      principal.userId,
      id,
      await readBody(request)
    );
  }
  throw new HttpError(404, 'NOT_FOUND', 'no such route');
}
