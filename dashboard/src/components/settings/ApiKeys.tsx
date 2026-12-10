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
import { SecretNotice } from '@/components/integrations/SecretNotice';
import { KEY_SCOPE_LABELS, type ApiKey, accountApi } from '@/lib/account';
import { ErrorText, NotAllowed } from './Section';
import { useTenant } from './useTenant';

const DEFAULT_SCOPES = [
  'jobs:read',
  'jobs:write',
  'documents:read',
  'evidence:read',
];
const EXPIRY_CHOICES = [
  { value: '', label: 'Never' },
  { value: '30', label: 'In 30 days' },
  { value: '90', label: 'In 90 days' },
  { value: '365', label: 'In a year' },
];

const when = (value: string | null) =>
  value ? new Date(value).toLocaleDateString() : '—';

function keyState(key: ApiKey): string {
  if (key.revoked_at) return `Revoked ${when(key.revoked_at)}`;
  if (key.expires_at && new Date(key.expires_at) < new Date())
    return `Expired ${when(key.expires_at)}`;
  return key.expires_at ? `Active until ${when(key.expires_at)}` : 'Active';
}

/** Keys for the person's own scripts: `Authorization: Bearer mpa_...`. */
export function ApiKeys() {
  const nameId = useId();
  const expiryId = useId();
  const queryClient = useQueryClient();
  const tenant = useTenant();
  const allowed = tenant.can('connectors:manage');
  const [name, setName] = useState('');
  const [expiry, setExpiry] = useState('');
  const [scopes, setScopes] = useState<string[]>(DEFAULT_SCOPES);
  const [created, setCreated] = useState<{ name: string; key: string } | null>(
    null
  );
  const [message, setMessage] = useState('');

  const keys = useQuery({
    queryKey: ['api-keys'],
    queryFn: accountApi.apiKeys,
    enabled: allowed,
  });
  const refresh = () =>
    queryClient.invalidateQueries({ queryKey: ['api-keys'] });

  const create = useMutation({
    mutationFn: () =>
      accountApi.createApiKey({
        name,
        scopes,
        ...(expiry ? { expires_in_days: Number(expiry) } : {}),
      }),
    onSuccess: (result) => {
      setCreated({ name: result.api_key.name, key: result.key });
      setName('');
      setMessage('');
      refresh();
    },
  });
  const revoke = useMutation({
    mutationFn: accountApi.revokeApiKey,
    onSuccess: (result) => {
      setMessage(`Revoked ${result.api_key.name}. It stopped working at once.`);
      refresh();
    },
  });

  if (tenant.isPending) return <p>Loading…</p>;
  if (!allowed) return <NotAllowed what="API keys" />;

  const offered = keys.data?.scopes ?? Object.keys(KEY_SCOPE_LABELS);

  return (
    <div className="space-y-6">
      {created && (
        <SecretNotice
          title={`API key ${created.name}`}
          items={[{ label: 'API key', value: created.key }]}
          onDismiss={() => setCreated(null)}
        >
          <p>
            Send it as{' '}
            <code className="rounded bg-background px-1">
              Authorization: Bearer {created.key.slice(0, 8)}…
            </code>{' '}
            to the jobs API.
          </p>
        </SecretNotice>
      )}

      <form
        className="max-w-xl space-y-4 rounded-md border p-4"
        onSubmit={(event) => {
          event.preventDefault();
          create.mutate();
        }}
      >
        <h3 className="font-semibold">Make a key</h3>
        <div className="space-y-1">
          <Label htmlFor={nameId}>Name</Label>
          <Input
            id={nameId}
            value={name}
            required
            maxLength={100}
            placeholder="For example: Nightly upload script"
            onChange={(event) => setName(event.target.value)}
          />
        </div>
        <fieldset className="space-y-2">
          <legend className="text-sm font-medium">What it may do</legend>
          {offered.map((scope) => (
            <label key={scope} className="flex items-center gap-2 text-sm">
              <input
                type="checkbox"
                checked={scopes.includes(scope)}
                onChange={(event) =>
                  setScopes((current) =>
                    event.target.checked
                      ? [...current, scope]
                      : current.filter((s) => s !== scope)
                  )
                }
              />
              {KEY_SCOPE_LABELS[scope] ?? scope}
            </label>
          ))}
        </fieldset>
        <div className="space-y-1">
          <Label htmlFor={expiryId}>Expires</Label>
          <select
            id={expiryId}
            className="block h-9 rounded-md border bg-background px-2 text-sm"
            value={expiry}
            onChange={(event) => setExpiry(event.target.value)}
          >
            {EXPIRY_CHOICES.map((choice) => (
              <option key={choice.value} value={choice.value}>
                {choice.label}
              </option>
            ))}
          </select>
        </div>
        <ErrorText error={create.error} />
        <Button
          type="submit"
          disabled={!name.trim() || !scopes.length || create.isPending}
        >
          {create.isPending ? 'Making the key…' : 'Make key'}
        </Button>
      </form>

      <p role="status" aria-live="polite" className="text-sm">
        {message}
      </p>
      <ErrorText error={keys.error ?? revoke.error} />

      {keys.data && (
        <Table>
          <TableCaption>
            {keys.data.keys.length
              ? 'Your organization’s API keys. Keys made by a WordPress or Drupal connection are under Integrations.'
              : 'No API keys yet.'}
          </TableCaption>
          <TableHeader>
            <TableRow>
              <TableHead scope="col">Name</TableHead>
              <TableHead scope="col">Starts with</TableHead>
              <TableHead scope="col">May</TableHead>
              <TableHead scope="col">Last used</TableHead>
              <TableHead scope="col">State</TableHead>
              <TableHead scope="col">
                <span className="sr-only">Actions</span>
              </TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {keys.data.keys.map((key) => (
              <TableRow key={key.id}>
                <TableCell>{key.name}</TableCell>
                <TableCell>
                  <code>{key.prefix}…</code>
                </TableCell>
                <TableCell className="text-xs">
                  {key.scopes.map((s) => KEY_SCOPE_LABELS[s] ?? s).join('; ') ||
                    'Run jobs and read results'}
                </TableCell>
                <TableCell>{when(key.last_used_at)}</TableCell>
                <TableCell>{keyState(key)}</TableCell>
                <TableCell className="text-right">
                  {!key.revoked_at && (
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      disabled={revoke.isPending}
                      onClick={() => {
                        if (
                          window.confirm(
                            `Revoke ${key.name}? Anything using it stops working at once.`
                          )
                        )
                          revoke.mutate(key.id);
                      }}
                    >
                      Revoke<span className="sr-only"> {key.name}</span>
                    </Button>
                  )}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}
    </div>
  );
}
