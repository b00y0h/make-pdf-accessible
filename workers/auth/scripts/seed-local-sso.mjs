#!/usr/bin/env node
// Sets up two campus tenants against the local Keycloak (docker compose profile `sso`),
// through the auth Worker's own admin API, exactly as a campus IT admin would:
//
//   State University  (stateu)    SAML, domain stateu.test, SSO required
//   Northwind College (northwind) OIDC, domain northwind.test
//
// The demo owner (demo@example.com) creates both and stays their owner. Idempotent: run it
// again and it changes nothing. Usage: node scripts/seed-local-sso.mjs [auth base URL]
import { createHmac } from 'node:crypto';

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

// A TOTP code (RFC 6238: SHA-1, 6 digits, 30 s) for a base32 key (as in e2e-sso.mjs).
function totp(base32, at = Date.now()) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = '';
  for (const ch of base32.replace(/=+$/, '').toUpperCase())
    bits += alphabet.indexOf(ch).toString(2).padStart(5, '0');
  const key = Buffer.from(
    (bits.match(/.{8}/g) ?? []).map((byte) => parseInt(byte, 2))
  );
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(at / 30000)));
  const mac = createHmac('sha1', key).update(counter).digest();
  const offset = mac[mac.length - 1] & 0xf;
  const code = (mac.readUInt32BE(offset) & 0x7fffffff) % 1_000_000;
  return String(code).padStart(6, '0');
}

const DEMO_PASSWORD = 'demo-password-1';

// Owners of paid tenants must turn on two-step sign-in before they may change anything
// (identity.ts mfaRequired). The seed turns it on for the demo owner while it works and
// off again afterwards, so the demo account (and the e2e enrolment check) starts as
// `make db-setup` left it. Returns whether it turned it on.
async function enrolWhileSeeding() {
  const session = must(await call('GET', '/v1/session'), 'read the session');
  if (!session.mfa?.required) return false;
  if (session.mfa.enabled) {
    throw new Error(
      'the demo owner already has two-step sign-in on; run `make db-setup` to reset it'
    );
  }
  const { totpURI } = must(
    await call('POST', '/api/auth/two-factor/enable', {
      password: DEMO_PASSWORD,
    }),
    'turn on two-step sign-in'
  );
  const secret = new URL(totpURI).searchParams.get('secret');
  must(
    await call('POST', '/api/auth/two-factor/verify-totp', {
      code: totp(secret),
    }),
    'confirm the two-step code'
  );
  return true;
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
      password: DEMO_PASSWORD,
    }),
    'sign in as the demo owner (run `make db-setup` first)'
  );
  const enrolled = await enrolWhileSeeding();
  try {
    await seedCampuses();
  } finally {
    if (enrolled) {
      must(
        await call('POST', '/api/auth/two-factor/disable', {
          password: DEMO_PASSWORD,
        }),
        'turn two-step sign-in off again'
      );
    }
  }
}

async function seedCampuses() {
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
