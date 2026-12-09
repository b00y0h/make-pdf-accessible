// GET /v1/audit: the tenant's audit log (migration 0021), newest first. Owners and admins
// (members:manage) read it; the rows are written by database triggers, never by this route.
//
//   ?limit=1-500 (default 100)  ?before=<ISO time> (page back from the last row's occurred_at)
//   ?action=<prefix> (for example `api_keys.` or `deletions.insert`)
//
// GET /v1/audit/exports: the monthly exports to the Object Lock bucket (auditexport.ts).
// GET /v1/audit/exports/YYYY-MM: 15-minute download links for one month's parts, manifest and
// signature.
import { HttpError, json } from './api.ts';
import { authenticate, requirePermission } from './auth.ts';
import { withTenant } from './db.ts';
import type { Env } from './env.ts';
import { callPipeline, ensureOk } from './pipeline.ts';

const EXPORT_PATH = /^\/v1\/audit\/exports(?:\/(\d{4}-(?:0[1-9]|1[0-2])))?$/;

export const isAuditPath = (pathname: string): boolean =>
  pathname === '/v1/audit' || EXPORT_PATH.test(pathname);

export interface AuditQuery {
  limit: number;
  before: string | null;
  action: string | null;
}

export function parseAuditQuery(params: URLSearchParams): AuditQuery {
  const rawLimit = params.get('limit');
  const limit = rawLimit === null ? 100 : Number(rawLimit);
  if (!Number.isInteger(limit) || limit < 1 || limit > 500) {
    throw new HttpError(400, 'INVALID_LIMIT', 'limit must be 1 to 500');
  }
  const before = params.get('before');
  if (before !== null && Number.isNaN(Date.parse(before))) {
    throw new HttpError(
      400,
      'INVALID_BEFORE',
      'before must be an ISO 8601 time'
    );
  }
  const action = params.get('action');
  if (action !== null && !/^[a-z_]+(\.[a-z_]*)?$/.test(action)) {
    throw new HttpError(
      400,
      'INVALID_ACTION',
      'action is a table name, optionally with .insert, .update or .delete'
    );
  }
  return { limit, before, action };
}

export async function handleAudit(
  request: Request,
  env: Env
): Promise<Response> {
  if (request.method !== 'GET')
    throw new HttpError(405, 'METHOD_NOT_ALLOWED', 'use GET');
  const url = new URL(request.url);
  const exportMatch = EXPORT_PATH.exec(url.pathname);
  if (exportMatch) {
    const principal = await authenticate(request, env);
    requirePermission(principal, 'members:manage');
    return exportMatch[1]
      ? exportLinks(env, principal.tenantId, exportMatch[1])
      : listExports(env, principal.tenantId);
  }
  const query = parseAuditQuery(url.searchParams);
  const principal = await authenticate(request, env);
  requirePermission(principal, 'members:manage');
  const rows = await withTenant(env, principal.tenantId, (tx) =>
    tx.query<{ occurred_at: Date | string } & Record<string, unknown>>(
      `SELECT id, occurred_at, actor, action, target_table, target_id, before, after
         FROM audit_log
        WHERE ($1::timestamptz IS NULL OR occurred_at < $1::timestamptz)
          AND ($2::text IS NULL OR left(action, length($2)) = $2)
        ORDER BY occurred_at DESC, id
        LIMIT $3`,
      [query.before, query.action, query.limit]
    )
  );
  const entries = rows.map((row) => ({
    ...row,
    occurred_at: new Date(row.occurred_at).toISOString(),
  }));
  const last = entries.at(-1);
  return json({
    entries,
    next_before:
      entries.length === query.limit && last ? last.occurred_at : null,
  });
}

type ExportRow = {
  month: string;
  status: string;
  row_count: number;
  part_count: number;
  manifest_sha256: string | null;
  retain_until: Date | string | null;
  finished_at: Date | string | null;
};

const iso = (value: Date | string | null): string | null =>
  value === null ? null : new Date(value).toISOString();

async function listExports(env: Env, tenantId: string): Promise<Response> {
  const rows = await withTenant(env, tenantId, (tx) =>
    tx.query<ExportRow>(
      `SELECT to_char(month, 'YYYY-MM') AS month, status, row_count, part_count,
              manifest_sha256, retain_until, finished_at
         FROM audit_exports ORDER BY month DESC LIMIT 120`
    )
  );
  return json({
    exports: rows.map((row) => ({
      ...row,
      retain_until: iso(row.retain_until),
      finished_at: iso(row.finished_at),
    })),
  });
}

async function exportLinks(
  env: Env,
  tenantId: string,
  month: string
): Promise<Response> {
  const [row] = await withTenant(env, tenantId, (tx) =>
    tx.query<{ status: string; part_count: number }>(
      `SELECT status, part_count FROM audit_exports
        WHERE month = to_date($1, 'YYYY-MM')`,
      [month]
    )
  );
  if (!row || row.status !== 'done' || row.part_count === 0) {
    throw new HttpError(404, 'NOT_FOUND', `no finished export for ${month}`);
  }
  const response = await ensureOk(
    await callPipeline(env, '/audit/export/urls', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ tenant_id: tenantId, month }),
    }),
    'audit export links'
  );
  return json({ month, ...((await response.json()) as object) });
}
