// Deleting a document on request (Enterprise PRD item 11, ADR-0008): its stored files in R2,
// then its rows (jobs, pages, artifacts, review items and the cache entry cascade from the
// document), and a certificate that says what went and what could not.
//
//   DELETE /v1/documents/:id   202 with the deletion; files and rows go right away
//   GET    /v1/deletions/:id   the request and, once done, its certificate
//
// A request is a `deletions` row (migration 0019) holding a plan: everything the files are
// keyed by, read before anything is removed. Each step can be repeated, so a request cut short
// by a deploy or an error stays `pending` and the hourly sweep finishes it. Files go before
// rows, so a request is never done while a file is left behind. Evidence packs under Object
// Lock retention cannot be deleted by anyone; the certificate lists them with the date each
// one expires. While a deletion is open, the same file cannot be uploaded again (409).
import { sealed, shredKeys } from './objectkeys.ts';
import { HttpError, json } from './api.ts';
import { type Principal, authenticate, requirePermission } from './auth.ts';
import { type Tx, withLookup, withTenant } from './db.ts';
import type { Env } from './env.ts';
import { ACTIVE_STATUSES } from './jobqueue.ts';
import { isUuid, jobPagesPrefix, originalKey } from './keys.ts';

/** Give up retrying in the sweep after this many attempts; the row keeps its last error. */
export const MAX_ATTEMPTS = 24;

export interface DeletionPlan {
  sha256: string;
  title: string | null;
  jobs: string[];
  evidence: { job_id: string; prefix: string; retain_until: string }[];
}

export interface DeletionRow extends Record<string, unknown> {
  id: string;
  tenant_id: string;
  kind: 'document';
  target_id: string;
  plan: DeletionPlan;
  status: 'pending' | 'done';
  attempts: number;
  last_error: string | null;
  requested_at: string;
  finished_at: string | null;
  certificate: Record<string, unknown> | null;
}

const COLUMNS = `id, tenant_id, kind, target_id, plan, status, attempts, last_error,
  requested_at, finished_at, certificate`;

export const isDeletionPath = (pathname: string): boolean =>
  /^\/v1\/documents\/[^/]+$/.test(pathname) ||
  /^\/v1\/deletions\/[^/]+$/.test(pathname);

export async function handleDeletions(
  request: Request,
  env: Env,
  ctx?: ExecutionContext
): Promise<Response> {
  const parts = new URL(request.url).pathname.split('/').filter(Boolean);
  const id = parts[2] ?? '';
  if (!isUuid(id)) throw new HttpError(404, 'NOT_FOUND', 'no such resource');
  const principal = await authenticate(request, env);
  if (parts[1] === 'documents') {
    if (request.method !== 'DELETE')
      throw new HttpError(405, 'METHOD_NOT_ALLOWED', 'use DELETE');
    requirePermission(principal, 'documents:delete');
    const deletion = await requestDocumentDeletion(env, principal, id);
    // Do the work now; the sweep finishes it if this is cut short.
    const work = runDeletion(env, principal.tenantId, deletion.id).catch(
      (error) => console.error('deletion failed', deletion.id, error)
    );
    if (ctx) ctx.waitUntil(work);
    else await work;
    return json({ deletion: present(deletion) }, 202);
  }
  if (request.method !== 'GET')
    throw new HttpError(405, 'METHOD_NOT_ALLOWED', 'use GET');
  requirePermission(principal, 'documents:delete');
  const row = await withTenant(env, principal.tenantId, (tx) =>
    getDeletion(tx, id)
  );
  if (!row) throw new HttpError(404, 'NOT_FOUND', 'no such deletion');
  return json({ deletion: present(row) });
}

export function present(row: DeletionRow): Record<string, unknown> {
  return {
    id: row.id,
    kind: row.kind,
    target_id: row.target_id,
    status: row.status,
    requested_at: row.requested_at,
    finished_at: row.finished_at,
    ...(row.status === 'pending' && row.last_error
      ? { last_error: row.last_error }
      : {}),
    certificate: row.certificate,
  };
}

async function getDeletion(
  tx: Tx,
  id: string
): Promise<DeletionRow | undefined> {
  const rows = await tx.query<DeletionRow>(
    `SELECT ${COLUMNS} FROM deletions WHERE id = $1`,
    [id]
  );
  return rows[0];
}

/** Record the request and its plan; an open request for the same document is returned as is. */
export async function requestDocumentDeletion(
  env: Env,
  principal: Principal,
  documentId: string
): Promise<DeletionRow> {
  return withTenant(env, principal.tenantId, async (tx) => {
    const open = await tx.query<DeletionRow>(
      `SELECT ${COLUMNS} FROM deletions
        WHERE kind = 'document' AND target_id = $1 AND status = 'pending'`,
      [documentId]
    );
    if (open[0]) return open[0];
    const docs = await tx.query<{ sha256: string; title: string | null }>(
      `SELECT sha256, title FROM documents WHERE id = $1 FOR UPDATE`,
      [documentId]
    );
    const doc = docs[0];
    if (!doc) throw new HttpError(404, 'NOT_FOUND', 'no such document');
    const jobs = await tx.query<{ id: string; status: string }>(
      `SELECT id, status FROM jobs WHERE document_id = $1`,
      [documentId]
    );
    const busy = jobs.filter(
      (job) =>
        job.status === 'waiting' ||
        (ACTIVE_STATUSES as readonly string[]).includes(job.status)
    );
    if (busy.length) {
      throw new HttpError(
        409,
        'DOCUMENT_BUSY',
        `a job for this document is still ${busy[0]?.status}; cancel it or wait for it to finish`
      );
    }
    const evidence = await tx.query<{
      job_id: string;
      evidence_prefix: string;
      retain_until: Date | string;
    }>(
      `SELECT job_id, evidence_prefix, retain_until FROM evidence_packs
        WHERE document_id = $1 ORDER BY created_at`,
      [documentId]
    );
    const plan: DeletionPlan = {
      sha256: doc.sha256.trim(),
      title: doc.title,
      jobs: jobs.map((job) => job.id),
      evidence: evidence.map((pack) => ({
        job_id: pack.job_id,
        prefix: pack.evidence_prefix,
        retain_until: new Date(pack.retain_until).toISOString(),
      })),
    };
    const rows = await tx.query<DeletionRow>(
      `INSERT INTO deletions (tenant_id, kind, target_id, plan, requested_by, requested_via)
       VALUES ($1, 'document', $2, $3, $4, $5) RETURNING ${COLUMNS}`,
      [
        principal.tenantId,
        documentId,
        JSON.stringify(plan),
        principal.userId,
        principal.kind === 'api_key' ? 'api' : 'dashboard',
      ]
    );
    return rows[0] as DeletionRow;
  });
}

/** Refuse an upload of the same file while its deletion is still open. */
export async function assertNotBeingDeleted(
  tx: Tx,
  sha256: string
): Promise<void> {
  const rows = await tx.query(
    `SELECT 1 FROM deletions
      WHERE status = 'pending' AND kind = 'document' AND plan->>'sha256' = $1`,
    [sha256]
  );
  if (rows.length) {
    throw new HttpError(
      409,
      'BEING_DELETED',
      'this file is being deleted from your account; try again in a few minutes'
    );
  }
}

/** Delete every object under `prefix`; the count removed. */
export async function deletePrefix(
  bucket: R2Bucket,
  prefix: string
): Promise<number> {
  let removed = 0;
  let cursor: string | undefined;
  do {
    const page = await bucket.list({ prefix, cursor, limit: 1000 });
    const keys = page.objects.map((object) => object.key);
    if (keys.length) {
      await bucket.delete(keys);
      removed += keys.length;
    }
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  return removed;
}

/** Remove the files, then the rows, then write the certificate. Safe to run again. */
export async function runDeletion(
  env: Env,
  tenantId: string,
  deletionId: string
): Promise<DeletionRow | undefined> {
  const row = await withTenant(env, tenantId, async (tx) => {
    const rows = await tx.query<DeletionRow>(
      `UPDATE deletions SET attempts = attempts + 1
        WHERE id = $1 AND status = 'pending' RETURNING ${COLUMNS}`,
      [deletionId]
    );
    return rows[0];
  });
  if (!row) return undefined;
  const { plan } = row;
  try {
    const original = originalKey(tenantId, plan.sha256);
    const hadOriginal =
      (await sealed(env, env.ORIGINALS).head(original)) !== null;
    await env.ORIGINALS.delete(original);
    // Every recipe's outputs, partial outputs included, sit under the file's own prefix.
    const artifacts = await deletePrefix(
      env.ARTIFACTS,
      `${tenantId}/artifacts/${plan.sha256}/`
    );
    let pages = 0;
    for (const jobId of plan.jobs) {
      pages += await deletePrefix(env.PAGES, jobPagesPrefix(tenantId, jobId));
    }
    // Crypto-shred: without their data keys, no copy of these objects can be read again.
    await shredKeys(
      env,
      tenantId,
      [original, ...plan.jobs.map((jobId) => jobPagesPrefix(tenantId, jobId))],
      [`${tenantId}/artifacts/${plan.sha256}/`]
    );
    return await withTenant(env, tenantId, async (tx) => {
      const counts = await rowCounts(tx, row.target_id);
      await tx.query(`DELETE FROM documents WHERE id = $1`, [row.target_id]);
      const certificate = {
        deletion_id: row.id,
        document_id: row.target_id,
        sha256: plan.sha256,
        title: plan.title,
        requested_at: new Date(row.requested_at).toISOString(),
        completed_at: new Date().toISOString(),
        files_removed: {
          original: hadOriginal ? 1 : 0,
          artifacts,
          working_pages: pages,
        },
        records_removed: counts,
        // Write-once evidence (S3 Object Lock): expires on its own at retain_until.
        evidence_retained: plan.evidence,
      };
      const done = await tx.query<DeletionRow>(
        `UPDATE deletions SET status = 'done', finished_at = now(), last_error = NULL,
                certificate = $2
          WHERE id = $1 RETURNING ${COLUMNS}`,
        [row.id, JSON.stringify(certificate)]
      );
      return done[0];
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await withTenant(env, tenantId, (tx) =>
      tx.query(`UPDATE deletions SET last_error = $2 WHERE id = $1`, [
        row.id,
        message.slice(0, 500),
      ])
    ).catch(() => undefined);
    throw error;
  }
}

async function rowCounts(
  tx: Tx,
  documentId: string
): Promise<Record<string, number>> {
  const rows = await tx.query<Record<string, string | number>>(
    `SELECT
       (SELECT count(*) FROM documents WHERE id = $1) AS documents,
       (SELECT count(*) FROM jobs WHERE document_id = $1) AS jobs,
       (SELECT count(*) FROM artifacts WHERE document_id = $1) AS artifacts,
       (SELECT count(*) FROM review_items WHERE document_id = $1) AS review_items,
       (SELECT count(*) FROM evidence_packs WHERE document_id = $1) AS evidence_records`,
    [documentId]
  );
  const counts: Record<string, number> = {};
  for (const [name, value] of Object.entries(rows[0] ?? {}))
    counts[name] = Number(value);
  return counts;
}

/** The hourly sweep: finish requests a deploy or an error left open. */
export async function sweepDeletions(env: Env): Promise<number> {
  const open = await withLookup(env, { 'app.pending_deletions': 'on' }, (tx) =>
    tx.query<{ id: string; tenant_id: string }>(
      `SELECT id, tenant_id FROM deletions
        WHERE status = 'pending' AND attempts < $1
          AND requested_at < now() - interval '5 minutes'
        ORDER BY requested_at LIMIT 100`,
      [MAX_ATTEMPTS]
    )
  );
  let finished = 0;
  for (const { id, tenant_id } of open) {
    try {
      if (await runDeletion(env, tenant_id, id)) finished += 1;
    } catch (error) {
      console.error('deletion sweep: failed', id, error);
    }
  }
  return finished;
}
