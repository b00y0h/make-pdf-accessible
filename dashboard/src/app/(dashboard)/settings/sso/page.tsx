'use client';

import React, { useId, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { ErrorText, NotAllowed, Section } from '@/components/settings/Section';
import { useTenant } from '@/components/settings/useTenant';
import { ApiError } from '@/lib/inventory';
import {
  type Domain,
  type NewSsoConnection,
  type Role,
  type SsoConnection,
  accountApi,
} from '@/lib/account';

const JIT_ROLES: Role[] = ['viewer', 'reviewer', 'editor', 'admin'];

function Copyable({ label, value }: { label: string; value: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="flex flex-wrap items-center gap-2">
      <dt className="w-40 font-medium">{label}</dt>
      <dd className="flex items-center gap-2">
        <code className="break-all rounded bg-muted px-2 py-1 text-xs">
          {value}
        </code>
        <Button
          type="button"
          size="sm"
          variant="outline"
          onClick={async () => {
            await navigator.clipboard.writeText(value);
            setCopied(true);
          }}
        >
          {copied ? 'Copied' : 'Copy'}
          <span className="sr-only"> {label}</span>
        </Button>
      </dd>
    </div>
  );
}

function DomainRow({
  domain,
  connections,
  onVerify,
  onRoute,
  onRemove,
  busy,
}: {
  domain: Domain;
  connections: SsoConnection[];
  onVerify: () => void;
  onRoute: (providerId: string | null) => void;
  onRemove: () => void;
  busy: boolean;
}) {
  const routeId = useId();
  return (
    <li className="space-y-3 rounded-md border p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="font-semibold">{domain.domain}</h3>
        <span className="text-sm">
          {domain.verified ? 'Verified' : 'Not verified yet'}
        </span>
      </div>
      {!domain.verified && (
        <>
          <p className="text-sm">
            Ask whoever runs your DNS to add this TXT record, then check it
            here. It can take a few minutes to show up.
          </p>
          <dl className="space-y-2 text-sm">
            <Copyable label="Record name" value={domain.txtRecord.name} />
            <Copyable label="Record value" value={domain.txtRecord.value} />
          </dl>
        </>
      )}
      <div className="flex flex-wrap items-end gap-3">
        {!domain.verified && (
          <Button type="button" size="sm" onClick={onVerify} disabled={busy}>
            Check the record
          </Button>
        )}
        {domain.verified && (
          <div className="space-y-1">
            <Label htmlFor={routeId}>
              People with this address sign in with
            </Label>
            <select
              id={routeId}
              className="block h-9 rounded-md border bg-background px-2 text-sm"
              value={domain.providerId ?? ''}
              disabled={busy}
              onChange={(event) => onRoute(event.target.value || null)}
            >
              <option value="">Their e-mail and password</option>
              {connections.map((c) => (
                <option key={c.providerId} value={c.providerId}>
                  {c.name} ({c.protocol.toUpperCase()})
                </option>
              ))}
            </select>
          </div>
        )}
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={busy}
          onClick={() => {
            if (window.confirm(`Remove ${domain.domain}?`)) onRemove();
          }}
        >
          Remove<span className="sr-only"> {domain.domain}</span>
        </Button>
      </div>
    </li>
  );
}

function ConnectionCard({
  connection,
  onToggle,
  onRemove,
  busy,
}: {
  connection: SsoConnection;
  onToggle: () => void;
  onRemove: () => void;
  busy: boolean;
}) {
  const sp = connection.serviceProvider;
  return (
    <li className="space-y-3 rounded-md border p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="font-semibold">
          {connection.name}{' '}
          <span className="text-sm font-normal text-muted-foreground">
            {connection.protocol.toUpperCase()}, new people join as{' '}
            {connection.jitRole}
          </span>
        </h3>
        <span className="text-sm">{connection.enabled ? 'On' : 'Off'}</span>
      </div>
      <p className="text-sm">Give your identity team these details:</p>
      <dl className="space-y-2 text-sm">
        {sp ? (
          <>
            <Copyable label="Entity ID" value={sp.entityId} />
            <Copyable label="ACS (reply) URL" value={sp.acsUrl} />
            <Copyable label="Metadata URL" value={sp.metadataUrl} />
            <Copyable label="NameID format" value={sp.nameIdFormat} />
          </>
        ) : (
          connection.redirectUri && (
            <Copyable label="Redirect URI" value={connection.redirectUri} />
          )
        )}
      </dl>
      <div className="flex flex-wrap gap-3">
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={busy}
          onClick={onToggle}
        >
          {connection.enabled ? 'Turn off' : 'Turn on'}
          <span className="sr-only"> {connection.name}</span>
        </Button>
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={busy}
          onClick={() => {
            if (
              window.confirm(
                `Delete ${connection.name}? People routed to it will sign in with e-mail and password.`
              )
            )
              onRemove();
          }}
        >
          Delete<span className="sr-only"> {connection.name}</span>
        </Button>
      </div>
    </li>
  );
}

function AddConnection({
  verified,
  onAdd,
  busy,
  error,
}: {
  verified: string[];
  onAdd: (input: NewSsoConnection) => void;
  busy: boolean;
  error: unknown;
}) {
  const ids = {
    name: useId(),
    provider: useId(),
    role: useId(),
    metaUrl: useId(),
    metaXml: useId(),
    issuer: useId(),
    clientId: useId(),
    secret: useId(),
  };
  const [protocol, setProtocol] = useState<'saml' | 'oidc'>('saml');
  const [name, setName] = useState('');
  const [providerId, setProviderId] = useState('');
  const [jitRole, setJitRole] = useState<Role>('viewer');
  const [metadataUrl, setMetadataUrl] = useState('');
  const [metadataXml, setMetadataXml] = useState('');
  const [issuer, setIssuer] = useState('');
  const [clientId, setClientId] = useState('');
  const [clientSecret, setClientSecret] = useState('');

  if (!verified.length)
    return (
      <p className="text-sm text-muted-foreground">
        Verify a domain first. Then you can connect your campus sign-in.
      </p>
    );

  const slug = (value: string) =>
    value
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 40);

  return (
    <form
      className="max-w-2xl space-y-4 rounded-md border p-4"
      onSubmit={(event) => {
        event.preventDefault();
        const base = {
          providerId: providerId || slug(name),
          name,
          jitRole,
          domains: verified,
        };
        onAdd(
          protocol === 'saml'
            ? {
                ...base,
                protocol,
                saml: metadataXml.trim()
                  ? { metadataXml }
                  : { metadataUrl: metadataUrl.trim() },
              }
            : {
                ...base,
                protocol,
                oidc: { issuer: issuer.trim(), clientId, clientSecret },
              }
        );
      }}
    >
      <h3 className="font-semibold">Connect your campus sign-in</h3>
      <fieldset className="flex gap-4 text-sm">
        <legend className="mb-1 font-medium">Kind</legend>
        <label className="flex items-center gap-2">
          <input
            type="radio"
            name="protocol"
            checked={protocol === 'saml'}
            onChange={() => setProtocol('saml')}
          />
          SAML (Shibboleth, InCommon, ADFS, Entra ID)
        </label>
        <label className="flex items-center gap-2">
          <input
            type="radio"
            name="protocol"
            checked={protocol === 'oidc'}
            onChange={() => setProtocol('oidc')}
          />
          OpenID Connect (Entra ID, Google, Okta)
        </label>
      </fieldset>
      <div className="grid gap-4 sm:grid-cols-2">
        <div className="space-y-1">
          <Label htmlFor={ids.name}>Name people see</Label>
          <Input
            id={ids.name}
            required
            placeholder="State University sign-in"
            value={name}
            onChange={(event) => setName(event.target.value)}
          />
        </div>
        <div className="space-y-1">
          <Label htmlFor={ids.provider}>Short ID (in URLs)</Label>
          <Input
            id={ids.provider}
            pattern="[a-z0-9][a-z0-9-]{1,39}"
            placeholder={slug(name) || 'state-u'}
            value={providerId}
            onChange={(event) => setProviderId(event.target.value)}
            aria-describedby={`${ids.provider}-help`}
          />
          <p
            id={`${ids.provider}-help`}
            className="text-xs text-muted-foreground"
          >
            Lower-case letters, digits and hyphens. Can&apos;t be changed later.
          </p>
        </div>
      </div>
      <div className="space-y-1">
        <Label htmlFor={ids.role}>
          Role for people signing in the first time
        </Label>
        <select
          id={ids.role}
          className="block h-9 rounded-md border bg-background px-2 text-sm capitalize"
          value={jitRole}
          onChange={(event) => setJitRole(event.target.value as Role)}
        >
          {JIT_ROLES.map((r) => (
            <option key={r} value={r}>
              {r}
            </option>
          ))}
        </select>
      </div>
      {protocol === 'saml' ? (
        <>
          <div className="space-y-1">
            <Label htmlFor={ids.metaUrl}>
              Your identity provider&apos;s metadata URL
            </Label>
            <Input
              id={ids.metaUrl}
              type="url"
              value={metadataUrl}
              onChange={(event) => setMetadataUrl(event.target.value)}
            />
          </div>
          <div className="space-y-1">
            <Label htmlFor={ids.metaXml}>Or paste the metadata XML</Label>
            <Textarea
              id={ids.metaXml}
              rows={4}
              value={metadataXml}
              onChange={(event) => setMetadataXml(event.target.value)}
            />
          </div>
        </>
      ) : (
        <div className="grid gap-4 sm:grid-cols-2">
          <div className="space-y-1 sm:col-span-2">
            <Label htmlFor={ids.issuer}>Issuer URL</Label>
            <Input
              id={ids.issuer}
              type="url"
              required
              value={issuer}
              onChange={(event) => setIssuer(event.target.value)}
            />
          </div>
          <div className="space-y-1">
            <Label htmlFor={ids.clientId}>Client ID</Label>
            <Input
              id={ids.clientId}
              required
              value={clientId}
              onChange={(event) => setClientId(event.target.value)}
            />
          </div>
          <div className="space-y-1">
            <Label htmlFor={ids.secret}>Client secret</Label>
            <Input
              id={ids.secret}
              type="password"
              required
              autoComplete="off"
              value={clientSecret}
              onChange={(event) => setClientSecret(event.target.value)}
            />
          </div>
        </div>
      )}
      <p className="text-xs text-muted-foreground">
        Applies to {verified.join(', ')}.
      </p>
      <ErrorText error={error} />
      <Button
        type="submit"
        disabled={
          busy ||
          !name.trim() ||
          (protocol === 'saml' && !metadataUrl.trim() && !metadataXml.trim())
        }
      >
        {busy ? 'Connecting…' : 'Connect'}
      </Button>
    </form>
  );
}

export default function SsoPage() {
  const domainId = useId();
  const queryClient = useQueryClient();
  const tenant = useTenant();
  const tenantId = tenant.tenantId;
  const allowed = tenant.can('sso:manage');
  const [newDomain, setNewDomain] = useState('');
  const [message, setMessage] = useState('');

  const enabled = allowed && !!tenantId;
  const org = useQuery({
    queryKey: ['tenant', tenantId],
    queryFn: () => accountApi.tenant(tenantId!),
    enabled,
  });
  const domains = useQuery({
    queryKey: ['domains', tenantId],
    queryFn: () => accountApi.domains(tenantId!),
    enabled,
  });
  const connections = useQuery({
    queryKey: ['sso', tenantId],
    queryFn: () => accountApi.connections(tenantId!),
    enabled,
  });
  const refresh = () =>
    Promise.all(
      ['tenant', 'domains', 'sso'].map((k) =>
        queryClient.invalidateQueries({ queryKey: [k, tenantId] })
      )
    );
  const say = (text: string) => () => {
    setMessage(text);
    return refresh();
  };

  const claim = useMutation({
    mutationFn: (domain: string) => accountApi.claimDomain(tenantId!, domain),
    onSuccess: (d) => {
      setNewDomain('');
      setMessage(`Added ${d.domain}. Publish its TXT record, then check it.`);
      return refresh();
    },
  });
  const verify = useMutation({
    mutationFn: (domain: string) =>
      accountApi.verifyDomain(tenantId!, domain).catch((error: unknown) => {
        if (error instanceof ApiError && error.code === 'TXT_RECORD_NOT_FOUND')
          return { domain, verified: false };
        throw error;
      }),
    onSuccess: (result) => {
      setMessage(
        result.verified
          ? `${result.domain} is verified.`
          : `We couldn't find the record for ${result.domain} yet. Try again in a few minutes.`
      );
      return refresh();
    },
  });
  const route = useMutation({
    mutationFn: (input: { domain: string; providerId: string | null }) =>
      accountApi.routeDomain(tenantId!, input.domain, input.providerId),
    onSuccess: say('Saved.'),
  });
  const removeDomain = useMutation({
    mutationFn: (domain: string) => accountApi.removeDomain(tenantId!, domain),
    onSuccess: say('Domain removed.'),
  });
  const add = useMutation({
    mutationFn: (input: NewSsoConnection) =>
      accountApi.addConnection(tenantId!, input),
    onSuccess: say(
      'Connected. Give your identity team the details below, then route your domain to it.'
    ),
  });
  const toggle = useMutation({
    mutationFn: (c: SsoConnection) =>
      accountApi.setConnectionEnabled(tenantId!, c.providerId, !c.enabled),
    onSuccess: say('Saved.'),
  });
  const removeConnection = useMutation({
    mutationFn: (providerId: string) =>
      accountApi.removeConnection(tenantId!, providerId),
    onSuccess: say('Connection deleted.'),
  });
  const requireSso = useMutation({
    mutationFn: (value: boolean) => accountApi.setSsoRequired(tenantId!, value),
    onSuccess: (r) =>
      say(
        r.ssoRequired
          ? 'Everyone with a routed domain must now use campus sign-in.'
          : 'Passwords are allowed again.'
      )(),
  });

  const busy =
    claim.isPending ||
    verify.isPending ||
    route.isPending ||
    removeDomain.isPending ||
    toggle.isPending ||
    removeConnection.isPending;
  const list = domains.data ?? [];
  const conns = connections.data ?? [];
  const verified = list.filter((d) => d.verified).map((d) => d.domain);

  return (
    <div className="space-y-8">
      <header>
        <h1 className="text-2xl font-semibold">Sign-in and SSO</h1>
        <p className="text-muted-foreground">
          Let people sign in with your campus account. First prove you own your
          e-mail domain, then connect your identity provider and route the
          domain to it.
        </p>
      </header>

      {tenant.isPending && <p>Loading…</p>}
      {!tenant.isPending && !allowed && <NotAllowed what="sign-in settings" />}

      {allowed && (
        <>
          <p role="status" aria-live="polite" className="text-sm">
            {message}
          </p>
          <ErrorText
            error={
              org.error ??
              domains.error ??
              connections.error ??
              claim.error ??
              verify.error ??
              route.error ??
              removeDomain.error ??
              toggle.error ??
              removeConnection.error ??
              requireSso.error
            }
          />

          <Section
            title="1. Your domains"
            description="Each domain is verified once with a DNS TXT record."
          >
            <form
              className="flex max-w-xl items-end gap-3"
              onSubmit={(event) => {
                event.preventDefault();
                setMessage('');
                claim.mutate(newDomain.trim().toLowerCase());
              }}
            >
              <div className="grow space-y-1">
                <Label htmlFor={domainId}>Domain</Label>
                <Input
                  id={domainId}
                  placeholder="example.edu"
                  value={newDomain}
                  onChange={(event) => setNewDomain(event.target.value)}
                />
              </div>
              <Button type="submit" disabled={!newDomain.trim() || busy}>
                Add domain
              </Button>
            </form>
            {list.length > 0 && (
              <ul className="space-y-3">
                {list.map((d) => (
                  <DomainRow
                    key={d.domain}
                    domain={d}
                    connections={conns.filter((c) => c.enabled)}
                    busy={busy}
                    onVerify={() => verify.mutate(d.domain)}
                    onRoute={(providerId) =>
                      route.mutate({ domain: d.domain, providerId })
                    }
                    onRemove={() => removeDomain.mutate(d.domain)}
                  />
                ))}
              </ul>
            )}
          </Section>

          <Section title="2. Campus sign-in">
            {conns.length > 0 && (
              <ul className="space-y-3">
                {conns.map((c) => (
                  <ConnectionCard
                    key={c.providerId}
                    connection={c}
                    busy={busy}
                    onToggle={() => toggle.mutate(c)}
                    onRemove={() => removeConnection.mutate(c.providerId)}
                  />
                ))}
              </ul>
            )}
            <AddConnection
              verified={verified}
              busy={add.isPending}
              error={add.error}
              onAdd={(input) => {
                setMessage('');
                add.mutate(input);
              }}
            />
          </Section>

          <Section
            title="3. Require campus sign-in"
            description="When this is on, people whose e-mail is in a routed domain can't use a password."
          >
            {org.data && (
              <label className="flex items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  checked={org.data.ssoRequired}
                  disabled={requireSso.isPending}
                  onChange={(event) => requireSso.mutate(event.target.checked)}
                />
                Require campus sign-in for routed domains
              </label>
            )}
          </Section>
        </>
      )}
    </div>
  );
}
