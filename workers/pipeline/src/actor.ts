// Who a request acts for, for the audit log (migration 0021). The fetch handler opens a scope
// per request; authenticate() records the principal in it; withTenant() passes it to Postgres
// as `app.actor`, where the audit trigger reads it. Work outside a request (the cron sweeps,
// Workflows, queue consumers) has no actor and is recorded as 'system'.
import { AsyncLocalStorage } from 'node:async_hooks';

interface Scope {
  actor?: string;
}

const scopes = new AsyncLocalStorage<Scope>();

export function withRequestScope<T>(fn: () => Promise<T>): Promise<T> {
  return scopes.run({}, fn);
}

export function setActor(principal: {
  userId: string | null;
  apiKeyId?: string;
}): void {
  const scope = scopes.getStore();
  if (!scope) return;
  if (principal.userId) scope.actor = `user:${principal.userId}`;
  else if (principal.apiKeyId) scope.actor = `api_key:${principal.apiKeyId}`;
}

export const currentActor = (): string | undefined => scopes.getStore()?.actor;
