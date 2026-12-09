/**
 * Webhooks and connectors (Integrations PRD), read and changed through the
 * pipeline Worker's /v1/webhooks and /v1/connectors routes (workers/pipeline
 * src/webhooks.ts and src/connectors.ts) via this app's proxy.
 */
import { call } from '@/lib/inventory';

export const WEBHOOK_EVENTS = [
  'job.waiting',
  'job.completed',
  'job.failed',
  'job.partial',
  'publication.verified',
  'inventory.drift',
] as const;
export type WebhookEvent = (typeof WEBHOOK_EVENTS)[number];

export const WEBHOOK_EVENT_LABELS: Record<WebhookEvent, string> = {
  'job.waiting': 'A document is waiting its turn (with a link to run it now)',
  'job.completed': 'A document finished',
  'job.failed': 'A document failed',
  'job.partial': 'A document finished with issues to review',
  'publication.verified': 'A published fix was checked live',
  'inventory.drift': 'A re-crawl found new, changed or removed documents',
};

export interface WebhookEndpoint {
  id: string;
  url: string;
  description: string | null;
  events: WebhookEvent[];
  secret_hint: string;
  active: boolean;
  created_at: string;
  updated_at: string;
}

export interface WebhookDelivery {
  id: string;
  endpoint_id: string;
  event_id: string;
  event: string;
  status: 'pending' | 'delivered' | 'failed';
  attempts: number;
  last_status: number | null;
  last_error: string | null;
  last_attempt_at: string | null;
  next_attempt_at: string | null;
  delivered_at: string | null;
  created_at: string;
}

/** What one delivery attempt did (a test or a replay). */
export interface AttemptOutcome {
  id: string;
  status: WebhookDelivery['status'];
  attempts: number;
}

export const CONNECTOR_KINDS = ['wordpress', 'drupal', 'lti', 'api'] as const;
export type ConnectorKind = (typeof CONNECTOR_KINDS)[number];

export const CONNECTOR_KIND_LABELS: Record<ConnectorKind, string> = {
  wordpress: 'WordPress site',
  drupal: 'Drupal site',
  lti: 'LMS (LTI)',
  api: 'API client',
};

export interface Connector {
  id: string;
  kind: ConnectorKind;
  external_id: string;
  name: string | null;
  site_id: string | null;
  status: 'active' | 'revoked';
  created_at: string;
  last_seen_at: string | null;
  key_prefix: string | null;
  key_last_used_at: string | null;
}

export const integrationsApi = {
  endpoints: () =>
    call<{ endpoints: WebhookEndpoint[] }>('/v1/webhooks/endpoints').then(
      (b) => b.endpoints
    ),
  addEndpoint: (body: {
    url: string;
    events: WebhookEvent[];
    description?: string;
  }) =>
    call<{ endpoint: WebhookEndpoint; secret: string }>(
      '/v1/webhooks/endpoints',
      { method: 'POST', body: JSON.stringify(body) }
    ),
  updateEndpoint: (
    id: string,
    changes: Partial<Pick<WebhookEndpoint, 'events' | 'active' | 'description'>>
  ) =>
    call<{ endpoint: WebhookEndpoint }>(`/v1/webhooks/endpoints/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(changes),
    }).then((b) => b.endpoint),
  removeEndpoint: (id: string) =>
    call<unknown>(`/v1/webhooks/endpoints/${id}`, { method: 'DELETE' }),
  rotateSecret: (id: string) =>
    call<{ endpoint: WebhookEndpoint; secret: string }>(
      `/v1/webhooks/endpoints/${id}/rotate`,
      { method: 'POST' }
    ),
  sendTest: (id: string) =>
    call<{ delivery: AttemptOutcome | null }>(
      `/v1/webhooks/endpoints/${id}/test`,
      { method: 'POST' }
    ).then((b) => b.delivery),
  deliveries: (endpointId: string) =>
    call<{ deliveries: WebhookDelivery[] }>(
      `/v1/webhooks/deliveries?endpoint_id=${endpointId}&limit=20`
    ).then((b) => b.deliveries),
  replay: (deliveryId: string) =>
    call<{ delivery: AttemptOutcome | null }>(
      `/v1/webhooks/deliveries/${deliveryId}/replay`,
      { method: 'POST' }
    ).then((b) => b.delivery),

  connectors: () =>
    call<{ connectors: Connector[] }>('/v1/connectors').then(
      (b) => b.connectors
    ),
  addConnector: (body: {
    kind: ConnectorKind;
    external_id: string;
    name?: string;
  }) =>
    call<{ connector: Connector; api_key: string }>('/v1/connectors', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  revokeConnector: (id: string) =>
    call<{ connector: Connector }>(`/v1/connectors/${id}/revoke`, {
      method: 'POST',
    }).then((b) => b.connector),
};

/** Where a CMS connector's own webhook receiver lives, to prefill the endpoint form. */
export function receiverUrlFor(kind: ConnectorKind, siteUrl: string): string {
  const base = siteUrl.replace(/\/+$/, '');
  if (kind === 'wordpress')
    return `${base}/wp-json/make-pdf-accessible/v1/webhook`;
  if (kind === 'drupal') return `${base}/mpa-accessible-docs/webhook`;
  return '';
}
