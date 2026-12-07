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
  CONNECTOR_KINDS,
  CONNECTOR_KIND_LABELS,
  type ConnectorKind,
  integrationsApi,
  receiverUrlFor,
} from '@/lib/integrations';
import { SecretNotice } from './SecretNotice';

const SERVICE_URL = process.env.NEXT_PUBLIC_PIPELINE_URL || '';

const when = (value: string | null) =>
  value ? new Date(value).toLocaleString() : 'Never';

interface Created {
  name: string;
  kind: ConnectorKind;
  apiKey: string;
  webhook: { url: string; secret: string } | null;
}

/** CMS sites and API clients that publish fixed documents back, each with its own key. */
export function Connectors() {
  const kindId = useId();
  const siteId = useId();
  const nameId = useId();
  const hookId = useId();
  const queryClient = useQueryClient();
  const [kind, setKind] = useState<ConnectorKind>('wordpress');
  const [site, setSite] = useState('');
  const [name, setName] = useState('');
  const [withWebhook, setWithWebhook] = useState(true);
  const [created, setCreated] = useState<Created | null>(null);
  const [message, setMessage] = useState('');

  const connectors = useQuery({
    queryKey: ['connectors'],
    queryFn: integrationsApi.connectors,
  });

  const cms = kind === 'wordpress' || kind === 'drupal';

  const add = useMutation({
    mutationFn: async () => {
      const externalId = site.trim();
      if (!externalId)
        throw new Error(
          cms ? 'Enter the site address.' : 'Enter an identifier.'
        );
      const made = await integrationsApi.addConnector({
        kind,
        external_id: externalId,
        name: name.trim() || undefined,
      });
      let webhook: Created['webhook'] = null;
      if (cms && withWebhook) {
        const url = receiverUrlFor(kind, externalId);
        const endpoint = await integrationsApi.addEndpoint({
          url,
          events: ['job.completed', 'job.failed', 'job.partial'],
          description: `${CONNECTOR_KIND_LABELS[kind]}: ${name.trim() || externalId}`,
        });
        webhook = { url, secret: endpoint.secret };
      }
      return { made, webhook };
    },
    onSuccess: async ({ made, webhook }) => {
      setCreated({
        name: made.connector.name || made.connector.external_id,
        kind: made.connector.kind,
        apiKey: made.api_key,
        webhook,
      });
      setSite('');
      setName('');
      setMessage('');
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['connectors'] }),
        queryClient.invalidateQueries({ queryKey: ['webhook-endpoints'] }),
      ]);
    },
    onError: (error) => setMessage((error as Error).message),
  });

  const revoke = useMutation({
    mutationFn: integrationsApi.revokeConnector,
    onSuccess: () =>
      queryClient.invalidateQueries({ queryKey: ['connectors'] }),
    onError: (error) => setMessage((error as Error).message),
  });

  return (
    <section aria-labelledby="connectors-heading" className="space-y-4">
      <div>
        <h2 id="connectors-heading" className="text-xl font-semibold">
          Connected sites
        </h2>
        <p className="text-muted-foreground">
          A WordPress or Drupal site with our plugin sends its PDFs for fixing
          and publishes the results back: the tagged PDF in place, or a new page
          with a redirect from the old file. Each site gets its own key.
        </p>
      </div>

      {created && (
        <SecretNotice
          title={`Connected ${created.name}`}
          items={[
            { label: 'Connector key', value: created.apiKey },
            ...(created.webhook
              ? [{ label: 'Webhook secret', value: created.webhook.secret }]
              : []),
          ]}
          onDismiss={() => setCreated(null)}
        >
          {(created.kind === 'wordpress' || created.kind === 'drupal') && (
            <p>
              In the site&apos;s Make PDF Accessible settings, paste the
              connector key
              {created.webhook ? ' and the webhook secret' : ''}
              {SERVICE_URL ? (
                <>
                  , and set the service address to <code>{SERVICE_URL}</code>
                </>
              ) : null}
              .
              {created.webhook && (
                <>
                  {' '}
                  We will notify <code>{created.webhook.url}</code> when each
                  document is ready.
                </>
              )}
            </p>
          )}
        </SecretNotice>
      )}

      <form
        className="flex flex-wrap items-end gap-4 rounded-md border p-4"
        onSubmit={(event) => {
          event.preventDefault();
          add.mutate();
        }}
      >
        <div className="space-y-1">
          <Label htmlFor={kindId}>Type</Label>
          <select
            id={kindId}
            className="block h-10 rounded-md border bg-background px-3"
            value={kind}
            onChange={(e) => setKind(e.target.value as ConnectorKind)}
          >
            {CONNECTOR_KINDS.map((k) => (
              <option key={k} value={k}>
                {CONNECTOR_KIND_LABELS[k]}
              </option>
            ))}
          </select>
        </div>
        <div className="min-w-64 flex-1 space-y-1">
          <Label htmlFor={siteId}>{cms ? 'Site address' : 'Identifier'}</Label>
          <Input
            id={siteId}
            type={cms ? 'url' : 'text'}
            placeholder={cms ? 'https://www.example.edu' : 'my-integration'}
            value={site}
            onChange={(e) => setSite(e.target.value)}
            required
          />
        </div>
        <div className="space-y-1">
          <Label htmlFor={nameId}>Name (optional)</Label>
          <Input
            id={nameId}
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
        </div>
        {cms && (
          <div className="flex items-center gap-2 pb-2">
            <input
              id={hookId}
              type="checkbox"
              checked={withWebhook}
              onChange={(e) => setWithWebhook(e.target.checked)}
            />
            <Label htmlFor={hookId}>
              Notify the site when documents are ready
            </Label>
          </div>
        )}
        <Button type="submit" disabled={add.isPending}>
          {add.isPending ? 'Connecting…' : 'Connect'}
        </Button>
      </form>

      {message && (
        <p role="alert" className="text-destructive">
          {message}
        </p>
      )}

      {connectors.isError && (
        <p role="alert" className="text-destructive">
          {(connectors.error as Error).message}
        </p>
      )}

      {connectors.data && (
        <Table>
          <TableCaption>
            {connectors.data.length
              ? 'Sites and clients with a connector key'
              : 'Nothing connected yet'}
          </TableCaption>
          <TableHeader>
            <TableRow>
              <TableHead scope="col">Site</TableHead>
              <TableHead scope="col">Type</TableHead>
              <TableHead scope="col">Key</TableHead>
              <TableHead scope="col">Last used</TableHead>
              <TableHead scope="col">Status</TableHead>
              <TableHead scope="col">
                <span className="sr-only">Actions</span>
              </TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {connectors.data.map((c) => (
              <TableRow key={c.id}>
                <TableCell>
                  <div className="font-medium">{c.name || c.external_id}</div>
                  {c.name && (
                    <div className="text-xs text-muted-foreground">
                      {c.external_id}
                    </div>
                  )}
                </TableCell>
                <TableCell>{CONNECTOR_KIND_LABELS[c.kind] ?? c.kind}</TableCell>
                <TableCell>
                  <code>{c.key_prefix ? `${c.key_prefix}…` : '—'}</code>
                </TableCell>
                <TableCell>{when(c.key_last_used_at)}</TableCell>
                <TableCell>
                  {c.status === 'active' ? 'Active' : 'Revoked'}
                </TableCell>
                <TableCell className="text-right">
                  {c.status === 'active' && (
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      disabled={revoke.isPending}
                      onClick={() => {
                        if (
                          window.confirm(
                            `Revoke the key for ${c.name || c.external_id}? The site stops sending and publishing until it gets a new one.`
                          )
                        )
                          revoke.mutate(c.id);
                      }}
                    >
                      Revoke
                      <span className="sr-only">
                        {' '}
                        the key for {c.name || c.external_id}
                      </span>
                    </Button>
                  )}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}
    </section>
  );
}
