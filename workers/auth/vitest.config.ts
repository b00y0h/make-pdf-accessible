import { defineConfig } from 'vitest/config';

// Unit tests run in Node and cover the pure modules (roles, domains, SAML metadata). Sign-in
// itself is exercised end to end against Keycloak by scripts/e2e-sso.mjs (make local-sso-e2e).
export default defineConfig({
  test: { include: ['test/**/*.test.ts'] },
});
