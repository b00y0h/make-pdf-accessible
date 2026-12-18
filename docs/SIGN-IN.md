# Sign-in, campus SSO and API keys

How people and programs prove who they are, and how a tenant's administrator sets up single sign-on. The decision behind it is [ADR-0007](adr/0007-cognito-identity-with-federation.md).

## Run it locally

```bash
make local-sso        # make local, plus Keycloak with two test campuses
make local-sso-e2e    # in another terminal: real browser sign-ins through SAML and OIDC
```

`make local` alone starts the auth Worker too; `--sso` adds Keycloak and sets up the campus tenants. Nothing touches a cloud account.

| Who                  | Sign in with                                 | What happens                                              |
| -------------------- | -------------------------------------------- | --------------------------------------------------------- |
| demo@example.com     | password `demo-password-1`                   | owner of the demo tenant, State University and Northwind  |
| ada@stateu.test      | State University's IdP, `campus-password-1`  | SAML; joins State University as `viewer`                  |
| grace@northwind.test | Northwind College's IdP, `campus-password-1` | OIDC; joins Northwind College as `editor`                 |
| eve@elsewhere.test   | State University's IdP                       | refused: State University has not verified elsewhere.test |

- Sign-in page: http://localhost:8788/ (asks for the email first, then sends campus addresses to their IdP)
- Who you are: http://localhost:8788/account
- Keycloak admin: http://localhost:8180 (admin / admin). Realm `stateu` is a SAML IdP set up the way Shibboleth campuses are (persistent NameID, InCommon attribute OIDs). Realm `northwind` is an OIDC IdP standing in for Microsoft Entra ID.
- State University requires SSO, so a password sign-up at stateu.test is refused.

## How it fits together

```
browser ── sign-in page, SAML ACS, OIDC callback ──> auth Worker (workers/auth, :8788)
                                                      BetterAuth + SSO plugin
                                                      tables: auth.* (auth_rw only)
                                                      tenants, memberships, tenant_domains,
                                                      sso_connections (RLS)
script ── Authorization: Bearer mpa_… ──> jobs API (workers/pipeline, :8787) ── api_keys (RLS)
browser ── session cookie ──────────────> jobs API ── AUTH service binding ──> GET /v1/session
```

- **The auth Worker** proves who someone is (BetterAuth), then answers `GET /v1/session` with the person, their tenants and roles, and the active tenant. The active tenant is the one named in `?tenant=` or `X-Tenant-Id`, if the person belongs to it; otherwise the first one, with owned tenants first.
- **The jobs API** accepts an API key (`Authorization: Bearer mpa_…` or `X-API-Key`), which acts for its own tenant with its scopes. Otherwise it asks the auth Worker about the session cookie or bearer session token. Reads need `jobs:read` and uploads need `jobs:write`.
- **Roles and permissions:**

  | Role     | Permissions                                  |
  | -------- | -------------------------------------------- |
  | owner    | everything                                   |
  | admin    | read, upload, review, manage members and SSO |
  | editor   | read, upload, review                         |
  | reviewer | read, review                                 |
  | viewer   | read                                         |
  | billing  | billing only                                 |

  Keys made before scopes were enforced keep read and upload access.

## Two-step sign-in

Owners, admins and billing staff of a team, campus or system tenant who sign in with a password must use two-step sign-in. The second step is a code from an authenticator app (TOTP), or a one-time backup code. People who only sign in through their campus's SSO are left to the campus's own MFA. On free and Starter tenants, two-step sign-in is optional.

- Until it's on, `/v1/session` returns `mfa: {required: true, enabled: false}` and an `active` tenant with no permissions (`mfaEnrollmentRequired: true`). The tenant admin routes answer `403 MFA_ENROLLMENT_REQUIRED`.
- After a password sign-in, the sign-in page sends that person to `/account?enroll=1`. There they confirm their password, add the key to their app, enter a code, and save their backup codes.
- From then on, the sign-in page asks for the code after the password. A code that isn't 6 digits is tried as a backup code.
- These are BetterAuth's `twoFactor` plugin tables (migration `0015_two_factor`). Locally, `mpa-db setup` turns the demo owner's two-step sign-in off again, so `make local-sso-e2e` can enrol each run.

## Sign-in links by e-mail

Someone whose site we crawled before they had an account (a free crawl, or a prospect crawl an
operator started) can sign in with a one-time link sent to their address, with no password:
`/sign-in?link=1` puts it first, and the password form offers it too. The link opens
`/sign-in/link`, a page with a **Sign in** button (mail scanners open links). Signing in that way
makes them the owner of the crawls recorded for that address. Links go only to an address with a
crawl waiting or an existing account, never to accounts with two-step sign-in on or to SSO-only
domains, three per address per 15 minutes; see [FREE-CRAWL.md](FREE-CRAWL.md). Locally the link
is written to the auth Worker's log instead of being sent.

## The dashboard

The dashboard (`dashboard/`, Next.js on :3001) has no accounts or sessions of its own. Its
middleware passes the browser's cookie to the auth Worker's `GET /v1/session`
(`dashboard/src/lib/session.ts`); anyone not signed in goes to the auth Worker's `/sign-in` with
`?redirect=` back to the page they wanted, so campus SSO, passwords and two-step codes all work
there. Client components read the same answer from the dashboard's `/api/session`, and
`/api/sign-out` signs out on the auth Worker.

- **Cookies.** Locally everything is on `localhost`, and cookies ignore the port, so the cookie set
  on :8788 reaches :3001. Deployed, the dashboard and the sign-in address must share a parent
  domain and the auth Worker must set `COOKIE_DOMAIN` to it; `workers.dev` is a public suffix, so a
  dashboard there can't see the cookie. Prod does this: the pipeline Worker answers on
  `app.makepdfaccessible.com` (sign-in, checkout, WordPress connect and the jobs API, one origin),
  and the auth Worker sets `COOKIE_DOMAIN=makepdfaccessible.com` and trusts
  `https://dashboard.makepdfaccessible.com`, so the dashboard sees the same session
  (`infra/alchemy/src/platform/auth.ts`). Dev and staging stay on `workers.dev`.
- **The way back.** The auth Worker returns only to origins in its `TRUSTED_ORIGINS`, so the
  dashboard's address (`NEXT_PUBLIC_APP_URL`) must be listed.
- **Organization settings.** `/settings/members`, `/settings/sso` and `/settings/billing` call
  the tenant admin API above and `GET /v1/billing` through the dashboard's `/api/pipeline` proxy
  (an allow-list in `dashboard/src/lib/pipeline-proxy.ts`); `/settings/api-keys` uses the
  pipeline Worker's `/v1/api-keys` (`workers/pipeline/src/apikeys.ts`: list, create, revoke;
  signed-in people with `connectors:manage` only, and a key never gets a scope its maker lacks).
  Name, password and two-step sign-in stay on the auth Worker's `/account` page.
- **Platform admins.** The costs and all-users screens are for the operators named in
  `DASHBOARD_ADMIN_EMAILS`. Owning or administering a tenant does not open them. The users screen reads the auth Worker's `/v1/admin/users` routes, which check the caller again against the Worker's own `PLATFORM_ADMIN_EMAILS` (a GitHub environment variable on `<env>-infrastructure`, read when the pipeline stack deploys) and require a verified address and two-step sign-in. They read across tenants through the `platform_admin_read` policies (migration 0026), which only `auth_rw` can use.
- **Settings.** `AUTH_URL` (where the dashboard's server asks), `NEXT_PUBLIC_SIGN_IN_URL` (where
  browsers sign in, if different), `NEXT_PUBLIC_APP_URL`, `DASHBOARD_ADMIN_EMAILS`.

## Set up SSO for a campus (the admin API)

All routes need a signed-in owner or admin of the tenant. `:t` is the tenant id.

1. **Claim and verify the email domain.**
   - `POST /v1/tenants/:t/domains {"domain":"campus.edu"}` returns a TXT record to publish at `_mpa-verify.campus.edu`.
   - Then call `POST /v1/tenants/:t/domains/campus.edu/verify`.
   - Consumer mail domains are refused, and only one tenant can hold a domain.
2. **Add the connection.** `POST /v1/tenants/:t/sso`, with either:
   - SAML: `{"providerId":"campus","protocol":"saml","name":"Campus Shibboleth","jitRole":"viewer","domains":["campus.edu"],"saml":{"metadataUrl":"https://idp.campus.edu/idp/shibboleth","mapping":"incommon"}}`. `mapping` is `incommon` (OID attribute names), `entra` or `basic`. `metadataXml` can replace `metadataUrl`.
   - OIDC: `{"providerId":"campus","protocol":"oidc","domains":["campus.edu"],"oidc":{"issuer":"https://login.microsoftonline.com/<tenant-id>/v2.0","clientId":"…","clientSecret":"…"}}`
3. **Give the campus our side.** `GET /v1/tenants/:t/sso/campus/sp` returns, for SAML, the entity ID, ACS URL and metadata URL (persistent NameID, signed requests, signed assertions required); for OIDC, the redirect URI.
4. **Optionally require SSO.** `PATCH /v1/tenants/:t {"ssoRequired":true}`. This needs a verified domain routed to an enabled connection. After that, password sign-in at that domain is refused.

Other routes:

- `GET /v1/tenants/:t/sso`, `PATCH /v1/tenants/:t/sso/:providerId` (`name`, `jitRole`, `enabled`, or new IdP metadata for a certificate rollover), `DELETE /v1/tenants/:t/sso/:providerId`
- `PATCH /v1/tenants/:t/domains/:domain {"providerId": …}` routes a domain to a connection; `DELETE` removes a claim
- `GET /v1/tenants/:t/members`; `PUT /v1/tenants/:t/members {"email","role"}` adds someone who has signed in once, or changes a role. `DELETE /v1/tenants/:t/members/:userId` removes them and ends their sessions. Only owners manage owners, and the last owner stays.
- `POST /v1/tenants {"slug","name","kind"}` creates a tenant whose owner is the caller.
- `PATCH /v1/tenants/:t {"evidenceRetentionYears": 5}` raises how long evidence packs are kept (1 to 7 years; the default is 3). Only an owner can do this, and it cannot be lowered again: the database refuses a decrease, and S3 Object Lock can extend a lock but never shorten it. New packs are locked for the new period. Packs already stored are extended by the pipeline Worker's hourly sweep (`workers/pipeline/src/retention.ts`), which raises each object's lock and then the pack's `retain_until`. The signed `evidence.json` inside a pack keeps the date it was written with.

`workers/auth/scripts/seed-local-sso.mjs` makes exactly these calls for the two test campuses.

### The audit log

Every change to a tenant's settings and security records is written to `audit_log` by database triggers (migration 0021), in the same transaction as the change: tenants, members, API keys, domains, SSO connections, webhooks, connectors, billing, sites, deletions, retention changes, job submissions and document removals. Each entry says who acted (`user:<id>`, `api_key:<id>` or `system`), the action (`<table>.insert|update|delete`) and the row before and after. Secrets and churn (key hashes, tokens, last-used times, counters) are left out, and an update that only touches those is not recorded. No serving role can write, change or delete entries.

Owners and admins read it from the pipeline Worker: `GET /v1/audit?limit=100&before=<time>&action=api_keys.`, newest first. Page back with `next_before`.

Each closed month is also exported to the Object Lock audit export bucket (migration 0022). The day after a month ends, the pipeline Worker's hourly cron writes each tenant's entries for that month as gzipped JSON lines, in parts of 5,000, under `{tenant_id}/audit/{YYYY-MM}/`, then a `manifest.json` listing each part's SHA-256 and a `manifest.sig` made with the evidence signing key. The objects are locked until the month's end plus the tenant's evidence retention period. A run that a deploy or an error cuts short starts the month again an hour later; parts already stored are not written twice. Owners and admins list exports with `GET /v1/audit/exports` and get 15-minute download links for one with `GET /v1/audit/exports/2026-11`. Exports run where evidence is on (dev and staging now; prod at launch).

## What a campus needs to know

- **SAML:** we are a separate SP per connection. We ask for a **persistent** NameID and for `mail`, `givenName`, `sn` and `eduPersonPrincipalName`. Assertions must be signed. Our AuthnRequests are signed with the certificate in our metadata when the IdP's metadata asks for signed requests (Shibboleth and Keycloak do; Entra ID doesn't). IdP-initiated sign-in is off; users start at our sign-in page.
- **OIDC:** authorization code with PKCE; scopes `openid email profile`. We fetch the issuer's discovery document once, when the connection is added; its issuer must match and its endpoints must use https.
- **Entra ID:** register an app (single tenant, Web redirect URI from the `sp` route) for OIDC, or a non-gallery enterprise app for SAML with the `entra` mapping. Users need an Email value for the `email` claim. Where user consent is blocked, an admin grants consent to the app once.
- **Addresses:** a campus IdP can only sign in addresses at that campus's verified domains.

## Test against a Microsoft Entra tenant

A free Entra ID directory (from an Azure sign-up) is enough; creating extra tenants needs a paid license.

1. In the directory: two test users with Email set; an app registration (single tenant, Web redirect `http://localhost:8788/api/auth/sso/callback/entra-open`, a client secret); a non-gallery enterprise app with SAML, Identifier `http://localhost:8788/api/auth/sso/saml2/sp/metadata?providerId=entra-saml`, Reply URL `http://localhost:8788/api/auth/sso/saml2/sp/acs/entra-saml`, both users assigned.
2. Put `ENTRA_TENANT_ID`, `ENTRA_DOMAIN`, `ENTRA_CLIENT_ID`, `ENTRA_CLIENT_SECRET`, `ENTRA_SAML_METADATA_URL` and `ENTRA_TEST_PASSWORD` in `workers/auth/.entra.env` (git-ignored).
3. With `make local-sso` running: `node scripts/seed-entra.mjs` in `workers/auth` (it adds the `*.onmicrosoft.com` domain to `LOCAL_VERIFIED_DOMAINS` in `.dev.vars` and asks for one restart), then `HEADED=1 node scripts/e2e-entra.mjs open`. With user consent set to "Do not allow", `node scripts/e2e-entra.mjs blocked` checks that a new user stops at "Need admin approval". `TYPE_PASSWORD_MYSELF=1` leaves the password for you to type.

Microsoft's sign-in page needs its CDN hosts, so this runs on a developer machine, not in a locked-down cloud sandbox.

## Deployed stages

- The auth Worker needs Hyperdrive as `auth_rw`. Enable the role once per Neon branch with `AUTH_RW_PASSWORD=… mpa-db set-app-password --role auth_rw`.
- Its secrets are `BETTER_AUTH_SECRET` (Alchemy generates it) and the SAML service provider pair `SAML_SP_PRIVATE_KEY` and `SAML_SP_CERTIFICATE`. That pair is RSA-3072 with a 5-year self-signed certificate, kept in the account's Secrets Store as `pdf-accessibility-<env>-saml-sp-key` and `-cert`, and bound to the Worker. Every pipeline deploy runs `infra/alchemy/scripts/saml-sp-key.sh ensure <env>`, which creates the pair once. `rotate <env>` replaces it. A connection keeps the key it was added with, so after a rotation each campus connection has to be added again and the campus has to load the new SP metadata.
- Sign-in is served on the app's own origin. The pipeline Worker forwards `/sign-in`, `/account`, `/billing/claim`, `/api/auth/*`, `/v1/session`, `/v1/sign-in/discover`, `/v1/billing/claim` and `/v1/tenants*` to the auth Worker over the `AUTH` service binding (`workers/pipeline/src/authproxy.ts`). As a result, the session cookie is set on the same host as the WordPress connect page and the billing claim. Two `workers.dev` hosts can't share a cookie, because `workers.dev` is a public suffix.
- So in nonprod, `AUTH_BASE_URL` and the pipeline's `AUTH_URL` are both the pipeline Worker's `workers.dev` URL. SAML and OIDC callbacks live under that origin too. On a custom domain, `COOKIE_DOMAIN` can still share the session with sibling hosts such as the dashboard.
- The Alchemy resources are `infra/alchemy/src/platform/auth.ts` (Worker, Hyperdrive, `BETTER_AUTH_SECRET`, and the SAML pair looked up from the Secrets Store).
