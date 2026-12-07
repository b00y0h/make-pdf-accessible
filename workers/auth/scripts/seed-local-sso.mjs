#!/usr/bin/env node
// Sets up two campus tenants against the local Keycloak (docker compose profile `sso`),
// through the auth Worker's own admin API, exactly as a campus IT admin would:
//
//   State University  (stateu)    SAML, domain stateu.test, SSO required
//   Northwind College (northwind) OIDC, domain northwind.test
//
// The demo owner (demo@example.com) creates both and stays their owner. Idempotent: run it
// again and it changes nothing. Usage: node scripts/seed-local-sso.mjs [auth base URL]
const BASE =
  process.argv[2] ?? process.env.MPA_AUTH_URL ?? 'http://localhost:8788';
const KEYCLOAK = process.env.MPA_KEYCLOAK_URL ?? 'http://localhost:8180';

let cookie = '';

async function call(method, path, body) {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: {
      'content-type': 'application/json',
      origin: BASE,
      ...(cookie ? { cookie } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const setCookie = res.headers.getSetCookie?.() ?? [];
  for (const c of setCookie) {
    const pair = c.split(';')[0];
    if (pair.includes('session_token')) cookie = pair;
  }
  const text = await res.text();
  const data = text ? JSON.parse(text) : null;
  return { status: res.status, data };
}

function must(result, what, ok = [200, 201, 204]) {
  if (!ok.includes(result.status)) {
    throw new Error(
      `${what}: HTTP ${result.status} ${JSON.stringify(result.data)}`
    );
  }
  return result.data;
}

const CAMPUSES = [
  {
    slug: 'stateu',
    name: 'State University',
    kind: 'university',
    domain: 'stateu.test',
    ssoRequired: true,
    connection: {
      providerId: 'stateu',
      name: 'State University (SAML)',
      protocol: 'saml',
      jitRole: 'viewer',
      domains: ['stateu.test'],
      saml: {
        metadataUrl: `${KEYCLOAK}/realms/stateu/protocol/saml/descriptor`,
        mapping: 'incommon',
      },
    },
  },
  {
    slug: 'northwind',
    name: 'Northwind College',
    kind: 'community_college',
    domain: 'northwind.test',
    ssoRequired: false,
    connection: {
      providerId: 'northwind',
      name: 'Northwind College (OIDC)',
      protocol: 'oidc',
      jitRole: 'editor',
      domains: ['northwind.test'],
      oidc: {
        issuer: `${KEYCLOAK}/realms/northwind`,
        clientId: 'mpa-auth',
        clientSecret: 'northwind-local-secret',
      },
    },
  },
];

/**
 * Keycloak checks our AuthnRequest signatures only once it knows our certificate, which is
 * generated per machine (scripts/dev-sp-key.sh): read it from our SP metadata and give it to
 * the SAML client, as a campus would when it loads our metadata.
 */
async function trustOurSigningCert(providerId) {
  const metadata = await (
    await fetch(
      `${BASE}/api/auth/sso/saml2/sp/metadata?providerId=${providerId}`
    )
  ).text();
  const cert = metadata.match(/<ds:X509Certificate>([^<]+)</)?.[1];
  if (!cert) throw new Error('our SP metadata has no signing certificate');
  const token = await (
    await fetch(`${KEYCLOAK}/realms/master/protocol/openid-connect/token`, {
      method: 'POST',
      body: new URLSearchParams({
        grant_type: 'password',
        client_id: 'admin-cli',
        username: 'admin',
        password: 'admin',
      }),
    })
  ).json();
  const auth = { authorization: `Bearer ${token.access_token}` };
  const entityId = `${BASE}/api/auth/sso/saml2/sp/metadata?providerId=${providerId}`;
  const [client] = await (
    await fetch(
      `${KEYCLOAK}/admin/realms/${providerId}/clients?clientId=${encodeURIComponent(entityId)}`,
      { headers: auth }
    )
  ).json();
  if (!client)
    throw new Error(`Keycloak realm ${providerId} has no client ${entityId}`);
  client.attributes = {
    ...client.attributes,
    'saml.client.signature': 'true',
    'saml.signing.certificate': cert,
  };
  const res = await fetch(
    `${KEYCLOAK}/admin/realms/${providerId}/clients/${client.id}`,
    {
      method: 'PUT',
      headers: { ...auth, 'content-type': 'application/json' },
      body: JSON.stringify(client),
    }
  );
  if (!res.ok)
    throw new Error(`updating the Keycloak client failed: HTTP ${res.status}`);
}

async function main() {
  must(
    await call('POST', '/api/auth/sign-in/email', {
      email: 'demo@example.com',
      password: 'demo-password-1',
    }),
    'sign in as the demo owner (run `make db-setup` first)'
  );
  const { tenants } = must(await call('GET', '/v1/tenants'), 'list tenants');

  for (const campus of CAMPUSES) {
    let tenant = tenants.find((t) => t.slug === campus.slug);
    if (!tenant) {
      const created = must(
        await call('POST', '/v1/tenants', {
          slug: campus.slug,
          name: campus.name,
          kind: campus.kind,
        }),
        `create ${campus.slug}`
      );
      tenant = { tenantId: created.tenantId };
    }
    const t = `/v1/tenants/${tenant.tenantId}`;
    must(
      await call('POST', `${t}/domains`, { domain: campus.domain }),
      'claim domain'
    );
    must(
      await call('POST', `${t}/domains/${campus.domain}/verify`),
      'verify domain'
    );

    const { connections } = must(
      await call('GET', `${t}/sso`),
      'list connections'
    );
    if (
      !connections.some((c) => c.providerId === campus.connection.providerId)
    ) {
      must(
        await call('POST', `${t}/sso`, campus.connection),
        `add ${campus.slug} SSO`
      );
    }
    if (campus.connection.protocol === 'saml') {
      await trustOurSigningCert(campus.connection.providerId);
    }
    must(
      await call('PATCH', t, { ssoRequired: campus.ssoRequired }),
      `set ${campus.slug} SSO requirement`
    );
    console.log(
      `  ${campus.name.padEnd(18)} ${tenant.tenantId}  ${campus.connection.protocol.toUpperCase()}` +
        `  @${campus.domain}${campus.ssoRequired ? '  (SSO required)' : ''}`
    );
  }
}

main().catch((error) => {
  console.error(`seed-local-sso: ${error.message}`);
  process.exit(1);
});
