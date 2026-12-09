// GET /v1/audit: the tenant's audit log (migration 0021), newest first. Owners and admins
// (members:manage) read it; the rows are written by database triggers, never by this route.
//
//   ?limit=1-500 (default 100)  ?before=<ISO time> (page back from the last row's occurred_at)
//   ?action=<prefix> (for example `api_keys.` or `deletions.insert`)
import { HttpError, json } from './api.ts';
import { authenticate, requirePermission } from './auth.ts';
import { withTenant } from './db.ts';
import type { Env } from './env.ts';

export const isAuditPath = (pathname: string): boolean =>
  pathname === '/v1/audit';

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
  const query = parseAuditQuery(new URL(request.url).searchParams);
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
