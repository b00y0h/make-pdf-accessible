-- Two-step sign-in (ADR-0007 follow-up; Enterprise Readiness PRD: TOTP for non-federated
-- owner, admin and billing users). BetterAuth 1.7's two-factor plugin, default names:
-- auth."user"."twoFactorEnabled" and auth."twoFactor" (the TOTP secret and backup codes,
-- which BetterAuth encrypts with BETTER_AUTH_SECRET). Only auth_rw reads them.

ALTER TABLE auth."user" ADD COLUMN "twoFactorEnabled" boolean NOT NULL DEFAULT false;

CREATE TABLE auth."twoFactor" (
  id text PRIMARY KEY,
  secret text NOT NULL,
  "backupCodes" text NOT NULL,
  "userId" text NOT NULL REFERENCES auth."user" (id) ON DELETE CASCADE,
  verified boolean NOT NULL DEFAULT true,
  "failedVerificationCount" integer NOT NULL DEFAULT 0,
  "lockedUntil" timestamptz
);

CREATE INDEX two_factor_user_id_idx ON auth."twoFactor" ("userId");
CREATE INDEX two_factor_secret_idx ON auth."twoFactor" (secret);

GRANT SELECT, INSERT, UPDATE, DELETE ON auth."twoFactor" TO auth_rw;
