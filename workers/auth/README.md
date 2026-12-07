# workers/auth

Sign-in, sessions, per-tenant SAML and OIDC, and tenant administration, as a Cloudflare Worker on BetterAuth ([ADR-0007](../../docs/adr/0007-cognito-identity-with-federation.md)). How to use it, the admin API and what a campus needs: [docs/SIGN-IN.md](../../docs/SIGN-IN.md).

```bash
pnpm install --ignore-workspace   # outside the pnpm workspace, like workers/pipeline
pnpm check                        # type-check and unit tests
pnpm dev                          # wrangler dev on :8788 (needs `make db-up`)
pnpm seed:sso                     # set up the Keycloak test campuses (needs Keycloak: make local-sso)
pnpm e2e:sso                      # browser sign-ins against them
```

| File              | What it does                                                                   |
| ----------------- | ------------------------------------------------------------------------------ |
| `src/auth.ts`     | BetterAuth: password, SSO plugin, SSO-required checks, just-in-time membership |
| `src/identity.ts` | Links BetterAuth users to `users`, memberships, domain and provider lookups    |
| `src/tenants.ts`  | Admin API: tenants, members, domains, SSO connections                          |
| `src/saml.ts`     | Our SP metadata, attribute presets, IdP metadata fetch                         |
| `src/domains.ts`  | Domain rules and DNS TXT verification                                          |
| `src/roles.ts`    | Roles and permissions                                                          |
| `src/pages.ts`    | The sign-in and account pages                                                  |
