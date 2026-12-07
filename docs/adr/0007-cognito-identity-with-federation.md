# ADR-0007: Sign-in runs on BetterAuth in a Cloudflare Worker, with per-tenant SAML and OIDC; tenants, roles, domains and SSO policy live in our database

- **Status:** Accepted (2026-12-07)
- **Date:** 2026-09-28 (amended 2026-12-06: hosting context for the hold; 2026-12-07: decided, BetterAuth on Workers instead of Cognito)
- **Deciders:** Founder (product and engineering)
- **Scope:** Authentication and authorization for the dashboard, the API and the LTI tool
- **Related:** `docs/ENTERPRISE-READINESS-PRD.md` (Enterprise Spec 3), ADR-0008, ADR-0013, `docs/research/identity-options-2026-10.md`, `prototypes/shibboleth-cognito/RESULTS.md`, `docs/SIGN-IN.md`

The file keeps its original name so existing links work; the decision is no longer Cognito.

## Context

Higher-education buyers require SSO through their campus identity provider: SAML 2.0 through InCommon and Shibboleth is the norm, and Microsoft Entra ID and Google Workspace are common. Small offices with no identity administrator need email and password or Google and Microsoft accounts. Campuses expect to require SSO for their email domain. API keys must keep working, and the LTI 1.3 tool runs its own OIDC flow with the LMS.

The first draft of this ADR (September 2026) chose Amazon Cognito and retired BetterAuth. It was put on hold for research. The research (October 2026) kept Cognito but narrowed its job: Cognito issues tokens and brokers federation, while organizations, memberships, verified domains and SSO enforcement live in our own tables. Prototype 1 then found Cognito's SAML limits against a stock Shibboleth IdP: Cognito sends no NameID policy, so a campus on Shibboleth's defaults sends a transient ID longer than Cognito accepts; it cannot decrypt AES-GCM assertions; and it publishes no SP metadata, so we would host our own anyway.

Two things changed after the research:

- **Hosting moved to Cloudflare (ADR-0013).** Cognito would be the only reason sign-in needs AWS, and its enforcement triggers would be the platform's only Lambda functions.
- **BetterAuth became the live sign-in.** Since PR 128 a BetterAuth user is linked to a `users` row through `user_identities` and gets a personal tenant. BetterAuth's SSO plugin now supports per-provider SAML 2.0 (SP- and IdP-initiated, signature and replay checks) and OIDC with discovery and PKCE.

The owner chose between three options on 2026-12-07 (`/mnt/project-files/identity/sign-in-recommendation.md` in the project files):

|                                             | BetterAuth on Workers                                                      | Cognito Essentials                             | WorkOS                         |
| ------------------------------------------- | -------------------------------------------------------------------------- | ---------------------------------------------- | ------------------------------ |
| Cost at 50 campuses, 50,000 federated users | No per-user cost                                                           | About $750 a month                             | About $4,000 to $5,000 a month |
| SSO on the Team plan                        | Free to include                                                            | Free to include                                | $125 a month per connection    |
| Runs fully locally                          | Yes: the same code signs in against Keycloak                               | No: a local IdP only imitates the broker       | No                             |
| Every sign-in depends on                    | Cloudflare and the database, which are already required                    | AWS as well, plus Lambda triggers              | WorkOS                         |
| Campus SAML details from Prototype 1        | Ours to set: persistent NameID requested, our SP metadata, signed requests | NameID policy cannot be set; GCM not decrypted | The vendor's                   |
| Who carries SAML security                   | We do                                                                      | AWS                                            | WorkOS                         |

## Decision

Sign-in runs on **BetterAuth with its SSO plugin in a TypeScript Worker, `workers/auth`**, on Cloudflare beside the rest of the platform.

- **What BetterAuth does:** proves who someone is. It handles email and password, per-connection SAML 2.0 and OIDC, sessions (cookie, or a bearer token for API clients) and sign-out. Its tables live in a separate `auth` schema that only the auth Worker's role, `auth_rw`, can reach.
- **What our database does:** decides what they may do. Tenants, `memberships` with roles, `tenant_domains` (DNS-verified email domains) and `sso_connections` (which provider belongs to which tenant, and the role a person gets on first sign-in) live in `public` under row-level security (ADR-0008). A token or an assertion never names a tenant or a role.
- **Identifier-first sign-in.** The sign-in page asks for the email address first. A verified campus domain goes to that campus's identity provider; any other address signs in with a password.
- **Domains are proved before they count.** A tenant publishes a TXT record at `_mpa-verify.<domain>`, which we check over DNS over HTTPS. Consumer mail domains cannot be claimed, and only one tenant can hold a domain verified.
- **An identity provider vouches only for its own tenant's domains.** An SSO sign-in is refused unless the address is at a domain the provider's tenant has verified. Otherwise one tenant's IdP could assert another tenant's users. Within a verified domain, an existing account with the same address is linked, since the campus controls the mailbox.
- **Just-in-time membership.** The first SSO sign-in creates the user and joins them to the connection's tenant with the connection's role (`viewer` by default). Someone who signs up on their own gets a personal workspace, as before.
- **Requiring SSO.** When a tenant requires SSO, password sign-up and sign-in are refused for addresses at its verified domains. A tenant can only turn this on once a verified domain routes to an enabled connection.
- **The SAML profile follows Prototype 1.** Each connection has its own SP entity ID (its metadata URL) and ACS URL. Our SP metadata requests persistent NameIDs and requires signed assertions. Every AuthnRequest is signed with the stage's SP key, and the metadata carries its certificate. Unsolicited (IdP-initiated) responses are refused, InResponseTo and timestamps are checked, and deprecated algorithms are rejected. Attribute presets cover InCommon OIDs, Entra claim URIs and plain names.
- **Ending access.** Sessions last 24 hours (refreshed hourly while in use). Removing a membership ends that person's sessions at once. Without SCIM, that is how deprovisioning works.
- **Roles.** `owner`, `admin`, `editor`, `reviewer`, `viewer` and `billing` map to permissions that use the same words as API key scopes (`jobs:read`, `jobs:write` and so on), so a service checks one list whether the caller is a person or a key. Only owners manage owners, and a tenant always keeps one.
- **Other services trust the auth Worker, not a shared secret.** The jobs API accepts an API key, which it resolves itself, or a session, which it checks through a service binding to the auth Worker's `GET /v1/session`. The answer names the active tenant (chosen with `X-Tenant-Id` among the caller's memberships), the role and the permissions. There is no HS256 secret to share.
- **API keys stay ours:** hashed, scoped and bound to one tenant.
- **LTI 1.3 stays separate:** the LMS is the identity provider in that flow, and LTI launches never create sign-in accounts.

## Alternatives Considered

- **Cognito Essentials as token issuer and federation broker** (the research's recommendation). It brings AWS's SAML implementation and no SAML code of our own. It was rejected after ADR-0013 for four reasons: AWS would sit on every sign-in; enforcement needs Lambda triggers; about $750 a month at 50,000 federated users; and NameID and encryption limits that Prototype 1 found. It also cannot run locally, so the real broker would only be tested in a cloud account. It stays the first fallback.
- **WorkOS (AuthKit or SSO).** Vendor-run SAML and an admin portal. Rejected: $125 a month per connection makes SSO a quarter of a Team contract, and it adds a subprocessor. WorkOS Directory Sync remains the plan for SCIM when a contract requires it.
- **Auth0, Clerk or Stytch.** Per-user or per-connection pricing scales badly with campus-wide just-in-time users (see the research's table).
- **Keycloak self-hosted.** Full control, but a server to run and be on call for. We use it only as the local test identity provider.

## Consequences

**Positive**

- No per-user or per-connection cost, so SSO can be in every paid plan.
- No AWS on the sign-in path, and no Lambda functions at all.
- The same code signs in against a local Keycloak with a SAML and an OIDC campus, in CI and on a laptop.
- We control the SAML details campuses care about: persistent NameIDs, signed requests and our own SP metadata.
- Password hashes and accounts are in our database, so leaving BetterAuth is a code change, not a migration out of a vendor.

**Negative / Trade-offs**

- **SAML security is ours.** We depend on BetterAuth's SSO plugin and samlify, which had a signature-wrapping flaw in 2025 (CVE-2025-47949, fixed in 2.10). Mitigations:
  - pin both packages and update them through CI;
  - require signed assertions;
  - keep the browser sign-in tests in the required checks.
  - If SAML support takes more than about a day a week, revisit Cognito or WorkOS.
- **The SP signing key lives with each SAML connection's configuration in the database** (BetterAuth has no key resolver for SAML). Rotating it means updating every SAML connection's configuration.
- **We build the admin screens ourselves:** members, domains and SSO, with no vendor admin portal.

**Neutral / Follow-ups**

- **Dashboard:** it still runs its own BetterAuth instance on a separate database. Move it onto the auth Worker: sign-in redirect, session check, and the members, domains and SSO settings pages.
- **The FastAPI API:** it should check sessions through the auth Worker the same way, replacing HS256 validation.
- **TOTP or passkeys** for `owner`, `admin` and `billing` password accounts, including the break-glass owner of a tenant that requires SSO.
- **Encrypted assertions** (AES-CBC) as an option per connection; **IdP metadata refresh** from the campus's URL; **SP key rotation** with both certificates published during the overlap.
- **Invitations** for people who have not signed in yet; today a member must have signed in once, or arrive through SSO.
- **Microsoft Entra:** sign-in through each customer's tenant-specific issuer (Prototype 2). It needs the owner's two Entra test tenants: one with user consent allowed and one with it blocked.
- **Deployed stages:** an Alchemy resource for the auth Worker (Hyperdrive as `auth_rw`, the `AUTH` service binding, `auth.` custom domain, `BETTER_AUTH_SECRET` and the SP key pair as secrets), and `set-app-password --role auth_rw` once per Neon branch.
- **SCIM:** WorkOS Directory Sync, bought per deal, writes into `memberships`.

## Amendments

- 2026-12-06 (ADR-0013): hosting moved to Cloudflare with a serverless AWS slice; the hold continued with Cognito as the candidate.
- 2026-12-07: accepted with BetterAuth on Cloudflare Workers instead of Cognito, chosen by the owner from the comparison above. The September draft's Cognito design, and the research's changes to it, are superseded; the research's model of owning organizations, domains and SSO policy in our database is kept.
