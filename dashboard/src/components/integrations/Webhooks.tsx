'use client';

import React, { useId, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Table,
  TableBody,
  TableCaption,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import {
  WEBHOOK_EVENTS,
  WEBHOOK_EVENT_LABELS,
  type WebhookEndpoint,
  type WebhookEvent,
  integrationsApi,
} from '@/lib/integrations';
import { SecretNotice } from './SecretNotice';

const when = (value: string | null) =>
  value ? new Date(value).toLocaleString() : '—';

const STATUS_LABELS = {
  pending: 'Retrying',
  delivered: 'Delivered',
  failed: 'Gave up',
} as const;

function Deliveries({ endpoint }: { endpoint: WebhookEndpoint }) {
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  const deliveries = useQuery({
    queryKey: ['webhook-deliveries', endpoint.id],
    queryFn: () => integrationsApi.deliveries(endpoint.id),
    enabled: open,
    refetchInterval: open ? 10_000 : false,
  });
  const replay = useMutation({
    mutationFn: integrationsApi.replay,
    onSuccess: () =>
      queryClient.invalidateQueries({
        queryKey: ['webhook-deliveries', endpoint.id],
      }),
  });

  return (
    <details
      className="mt-2"
      onToggle={(e) => setOpen((e.target as HTMLDetailsElement).open)}
    >
      <summary className="cursor-pointer text-sm">Recent deliveries</summary>
      {deliveries.isError && (
        <p role="alert" className="text-destructive">
          {(deliveries.error as Error).message}
        </p>
      )}
      {deliveries.data && (
        <Table>
          <TableCaption>
            {deliveries.data.length
              ? `The last ${deliveries.data.length} deliveries to ${endpoint.url}`
              : 'No deliveries yet'}
          </TableCaption>
          <TableHeader>
            <TableRow>
              <TableHead scope="col">Event</TableHead>
              <TableHead scope="col">Status</TableHead>
              <TableHead scope="col">Tries</TableHead>
              <TableHead scope="col">Last answer</TableHead>
              <TableHead scope="col">Last try</TableHead>
              <TableHead scope="col">
                <span className="sr-only">Actions</span>
              </TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {deliveries.data.map((d) => (
              <TableRow key={d.id}>
                <TableCell>{d.event}</TableCell>
                <TableCell>{STATUS_LABELS[d.status] ?? d.status}</TableCell>
                <TableCell>{d.attempts}</TableCell>
                <TableCell>
                  {d.last_status ?? '—'}
                  {d.last_error && (
                    <div className="text-xs text-muted-foreground">
                      {d.last_error}
                    </div>
                  )}
                </TableCell>
                <TableCell>{when(d.last_attempt_at)}</TableCell>
                <TableCell className="text-right">
                  {d.status !== 'delivered' && (
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      disabled={replay.isPending}
                      onClick={() => replay.mutate(d.id)}
                    >
                      Send again
                      <span className="sr-only"> ({d.event})</span>
                    </Button>
                  )}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}
    </details>
  );
}

/** Signed webhook endpoints: where we POST job and publication events. */
export function Webhooks() {
  const urlId = useId();
  const descriptionId = useId();
  const queryClient = useQueryClient();
  const [url, setUrl] = useState('');
  const [description, setDescription] = useState('');
  const [events, setEvents] = useState<WebhookEvent[]>([
    'job.completed',
    'job.failed',
  ]);
  const [secret, setSecret] = useState<{ url: string; value: string } | null>(
    null
  );
  const [message, setMessage] = useState('');

  const endpoints = useQuery({
    queryKey: ['webhook-endpoints'],
    queryFn: integrationsApi.endpoints,
  });
  const refresh = () =>
    queryClient.invalidateQueries({ queryKey: ['webhook-endpoints'] });
  const fail = (error: unknown) => setMessage((error as Error).message);

  const add = useMutation({
    mutationFn: () =>
      integrationsApi.addEndpoint({
        url: url.trim(),
        events,
        description: description.trim() || undefined,
      }),
    onSuccess: async (made) => {
      setSecret({ url: made.endpoint.url, value: made.secret });
      setUrl('');
      setDescription('');
      setMessage('');
      await refresh();
    },
    onError: fail,
  });
  const rotate = useMutation({
    mutationFn: integrationsApi.rotateSecret,
    onSuccess: async (made) => {
      setSecret({ url: made.endpoint.url, value: made.secret });
      await refresh();
    },
    onError: fail,
  });
  const update = useMutation({
    mutationFn: (args: { id: string; active: boolean }) =>
      integrationsApi.updateEndpoint(args.id, { active: args.active }),
    onSuccess: refresh,
    onError: fail,
  });
  const remove = useMutation({
    mutationFn: integrationsApi.removeEndpoint,
    onSuccess: refresh,
    onError: fail,
  });
  const test = useMutation({
    mutationFn: async (id: string) => ({
      id,
      delivery: await integrationsApi.sendTest(id),
    }),
    onSuccess: ({ id, delivery }) => {
      setMessage(
        delivery?.status === 'delivered'
          ? 'The test event was delivered.'
          : 'The test event was not accepted yet; see recent deliveries for the answer.'
      );
      return queryClient.invalidateQueries({
        queryKey: ['webhook-deliveries', id],
      });
    },
    onError: fail,
  });

  return (
    <section aria-labelledby="webhooks-heading" className="space-y-4">
      <div>
        <h2 id="webhooks-heading" className="text-xl font-semibold">
          Webhooks
        </h2>
        <p className="text-muted-foreground">
          We POST an event to each address when a document finishes, fails or is
          checked live after publishing. Every request is signed with the
          endpoint&apos;s secret (the <code>X-MPA-Signature</code> header); a
          failed delivery is retried for about a day.
        </p>
      </div>

      {secret && (
        <SecretNotice
          title={`Signing secret for ${secret.url}`}
          items={[{ label: 'Webhook secret', value: secret.value }]}
          onDismiss={() => setSecret(null)}
        />
      )}

      <form
        className="space-y-4 rounded-md border p-4"
        onSubmit={(event) => {
          event.preventDefault();
          if (!events.length) {
            setMessage('Choose at least one event.');
            return;
          }
          add.mutate();
        }}
      >
        <div className="flex flex-wrap items-end gap-4">
          <div className="min-w-72 flex-1 space-y-1">
            <Label htmlFor={urlId}>Endpoint address</Label>
            <Input
              id={urlId}
              type="url"
              placeholder="https://example.edu/hooks/make-pdf-accessible"
              value={url}
              onChange={(e) => setUrl(e.target.value)}
              required
            />
          </div>
          <div className="space-y-1">
            <Label htmlFor={descriptionId}>Description (optional)</Label>
            <Input
              id={descriptionId}
              value={description}
              onChange={(e) => setDescription(e.target.value)}
            />
          </div>
        </div>
        <fieldset>
          <legend className="text-sm font-medium">Events</legend>
          <div className="mt-2 flex flex-wrap gap-4">
            {WEBHOOK_EVENTS.map((event) => (
              <label key={event} className="flex items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  checked={events.includes(event)}
                  onChange={(e) =>
                    setEvents((current) =>
                      e.target.checked
                        ? [...current, event]
                        : current.filter((x) => x !== event)
                    )
                  }
                />
                {WEBHOOK_EVENT_LABELS[event]}
              </label>
            ))}
          </div>
        </fieldset>
        <Button type="submit" disabled={add.isPending}>
          {add.isPending ? 'Adding…' : 'Add endpoint'}
        </Button>
      </form>

      {message && (
        <p role="alert" aria-live="polite">
          {message}
        </p>
      )}
      {endpoints.isError && (
        <p role="alert" className="text-destructive">
          {(endpoints.error as Error).message}
        </p>
      )}

      {endpoints.data && !endpoints.data.length && (
        <p className="text-muted-foreground">No endpoints yet.</p>
      )}
      <ul className="space-y-3">
        {endpoints.data?.map((endpoint) => (
          <li key={endpoint.id} className="rounded-md border p-4">
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div>
                <p className="break-all font-medium">{endpoint.url}</p>
                {endpoint.description && (
                  <p className="text-sm text-muted-foreground">
                    {endpoint.description}
                  </p>
                )}
                <p className="text-sm">
                  {endpoint.active ? 'Active' : 'Paused'} ·{' '}
                  {endpoint.events
                    .map((e) => WEBHOOK_EVENT_LABELS[e] ?? e)
                    .join(', ')}{' '}
                  · secret ends <code>{endpoint.secret_hint}</code>
                </p>
              </div>
              <div
                className="flex flex-wrap gap-2"
                role="group"
                aria-label={`Actions for ${endpoint.url}`}
              >
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={test.isPending || !endpoint.active}
                  onClick={() => test.mutate(endpoint.id)}
                >
                  Send a test
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={update.isPending}
                  onClick={() =>
                    update.mutate({ id: endpoint.id, active: !endpoint.active })
                  }
                >
                  {endpoint.active ? 'Pause' : 'Resume'}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={rotate.isPending}
                  onClick={() => {
                    if (
                      window.confirm(
                        'Make a new secret? The old one stops working at once, so update the receiver straight away.'
                      )
                    )
                      rotate.mutate(endpoint.id);
                  }}
                >
                  New secret
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={remove.isPending}
                  onClick={() => {
                    if (window.confirm(`Delete the endpoint ${endpoint.url}?`))
                      remove.mutate(endpoint.id);
                  }}
                >
                  Delete
                </Button>
              </div>
            </div>
            <Deliveries endpoint={endpoint} />
          </li>
        ))}
      </ul>
    </section>
  );
}
