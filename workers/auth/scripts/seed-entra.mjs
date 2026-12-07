#!/usr/bin/env node
// Connects a Microsoft Entra test tenant to the local auth Worker, the way a campus IT admin
// would: a tenant "Entra test", its *.onmicrosoft.com domain, an OIDC connection (entra-open)
// and, when a SAML metadata URL is given, a SAML connection (entra-saml). Idempotent.
//
// Values come from the environment or workers/auth/.entra.env (git-ignored), KEY=value lines:
//   ENTRA_TENANT_ID, ENTRA_DOMAIN (e.g. contoso.onmicrosoft.com), ENTRA_CLIENT_ID,
//   ENTRA_CLIENT_SECRET, optional ENTRA_SAML_METADATA_URL
// The domain must also be in LOCAL_VERIFIED_DOMAINS; this script adds it to .dev.vars and asks
// for a restart of the auth Worker when it was missing. See docs/SIGN-IN.md, "Entra test tenant".
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const BASE = process.env.MPA_AUTH_URL ?? 'http://localhost:8788';

function readEnvFile(file) {
  if (!fs.existsSync(file)) return {};
  return Object.fromEntries(
    fs
      .readFileSync(file, 'utf8')
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line && !line.startsWith('#') && line.includes('='))
      .map((line) => [
        line.slice(0, line.indexOf('=')),
        line.slice(line.indexOf('=') + 1),
      ])
  );
}
const env = { ...readEnvFile(path.join(HERE, '.entra.env')), ...process.env };
for (const key of [
  'ENTRA_TENANT_ID',
  'ENTRA_DOMAIN',
  'ENTRA_CLIENT_ID',
  'ENTRA_CLIENT_SECRET',
]) {
  if (!env[key]) {
    console.error(`seed-entra: set ${key} (see the top of this script)`);
    process.exit(1);
  }
}
const domain = env.ENTRA_DOMAIN.toLowerCase();

// LOCAL_VERIFIED_DOMAINS lives in wrangler.jsonc; a .dev.vars entry overrides it.
const devVars = path.join(HERE, '.dev.vars');
const vars = readEnvFile(devVars);
const verified = (
  vars.LOCAL_VERIFIED_DOMAINS ?? 'stateu.test,northwind.test,example.com'
)
  .split(',')
  .map((d) => d.trim());
if (!verified.includes(domain)) {
  const line = `LOCAL_VERIFIED_DOMAINS=${[...verified, domain].join(',')}`;
  const text = fs.existsSync(devVars) ? fs.readFileSync(devVars, 'utf8') : '';
  fs.writeFileSync(
    devVars,
    /^LOCAL_VERIFIED_DOMAINS=.*$/m.test(text)
      ? text.replace(/^LOCAL_VERIFIED_DOMAINS=.*$/m, line)
      : `${text.replace(/\n?$/, '\n')}${line}\n`
  );
  console.log(`Added ${domain} to LOCAL_VERIFIED_DOMAINS in .dev.vars.`);
  console.log(
    'Restart the auth Worker (stop make local-sso and start it again), then run this again.'
  );
  process.exit(2);
}

let cookie = '';
async function call(method, route, body) {
  const res = await fetch(`${BASE}${route}`, {
    method,
    headers: {
      'content-type': 'application/json',
      origin: BASE,
      ...(cookie ? { cookie } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  for (const c of res.headers.getSetCookie?.() ?? []) {
    const pair = c.split(';')[0];
    if (pair.includes('session_token')) cookie = pair;
  }
  const text = await res.text();
  return { status: res.status, data: text ? JSON.parse(text) : null };
}
function must(result, what) {
  if (![200, 201, 204].includes(result.status)) {
    throw new Error(
      `${what}: HTTP ${result.status} ${JSON.stringify(result.data)}`
    );
  }
  return result.data;
}

const connections = [
  {
    providerId: 'entra-open',
    protocol: 'oidc',
    name: 'Microsoft Entra (OIDC)',
    jitRole: 'viewer',
    domains: [domain],
    oidc: {
      issuer: `https://login.microsoftonline.com/${env.ENTRA_TENANT_ID}/v2.0`,
      clientId: env.ENTRA_CLIENT_ID,
      clientSecret: env.ENTRA_CLIENT_SECRET,
    },
  },
  ...(env.ENTRA_SAML_METADATA_URL
    ? [
        {
          providerId: 'entra-saml',
          protocol: 'saml',
          name: 'Microsoft Entra (SAML)',
          jitRole: 'viewer',
          domains: [],
          saml: { metadataUrl: env.ENTRA_SAML_METADATA_URL, mapping: 'entra' },
        },
      ]
    : []),
];

async function main() {
  must(
    await call('POST', '/api/auth/sign-in/email', {
      email: 'demo@example.com',
      password: 'demo-password-1',
    }),
    'sign in as the demo owner (run make local-sso first)'
  );
  const { tenants } = must(await call('GET', '/v1/tenants'), 'list tenants');
  let tenant = tenants.find((t) => t.slug === 'entra-test');
  if (!tenant) {
    tenant = must(
      await call('POST', '/v1/tenants', {
        slug: 'entra-test',
        name: 'Entra test',
        kind: 'university',
      }),
      'create the tenant'
    );
  }
  const t = `/v1/tenants/${tenant.tenantId}`;
  must(await call('POST', `${t}/domains`, { domain }), 'claim the domain');
  must(
    await call('POST', `${t}/domains/${domain}/verify`),
    'verify the domain'
  );
  const existing = must(
    await call('GET', `${t}/sso`),
    'list connections'
  ).connections;
  for (const connection of connections) {
    if (!existing.some((c) => c.providerId === connection.providerId)) {
      must(
        await call('POST', `${t}/sso`, connection),
        `add ${connection.providerId}`
      );
    }
    console.log(
      `  ${connection.providerId.padEnd(11)} ${connection.protocol.toUpperCase()} ready`
    );
  }
  console.log(`Entra test tenant ${tenant.tenantId}, users @${domain}`);
  console.log(`Sign in at ${BASE}/sign-in with a test user's address.`);
}

main().catch((error) => {
  console.error(`seed-entra: ${error.message}`);
  process.exit(1);
});
