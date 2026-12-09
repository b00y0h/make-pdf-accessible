"""Local demo data, written as ``app_rw`` through the same RLS helpers the API
uses. Idempotent: running it again changes nothing.

Never run against a deployed database: the demo API key is public.
"""

from __future__ import annotations

from dataclasses import dataclass
from uuid import UUID

from sqlalchemy import Engine, text

from mpa_db.tenant import hash_api_key, tenant_transaction, user_transaction

DEMO_TENANT_ID = UUID("00000000-0000-4000-8000-000000000001")
DEMO_USER_ID = UUID("00000000-0000-4000-8000-000000000002")
DEMO_API_KEY_ID = UUID("00000000-0000-4000-8000-000000000003")
DEMO_TENANT_SLUG = "demo"
DEMO_USER_EMAIL = "demo@example.com"
# Development only; the seed refuses to run outside a local database.
DEMO_API_KEY = "mpa_dev_demo_0000000000000000000000000000"
# Signs in at the auth Worker (workers/auth): demo@example.com / demo-password-1.
DEMO_PASSWORD = "demo-password-1"
# BetterAuth's scrypt hash of DEMO_PASSWORD (better-auth/crypto hashPassword).
DEMO_PASSWORD_HASH = (
    "7183e751dacc68604243d491e076032e:54e9e3c3b7d3ec7409fb87ea7a730966a97fe06acadb89"
    "2976ee689849e6371603b949cff0504db810fc350f66e5b1e717c0b1a4d11044769fee4e74749d0487"
)


@dataclass(frozen=True)
class SeedResult:
    tenant_id: UUID
    tenant_slug: str
    user_id: UUID
    user_email: str
    api_key: str
    password: str | None = None


def seed_demo(engine: Engine) -> SeedResult:
    with user_transaction(engine, DEMO_USER_ID) as conn:
        conn.execute(
            text(
                "INSERT INTO users (id, email, name) VALUES (:id, :email, :name)"
                " ON CONFLICT (id) DO NOTHING"
            ),
            {"id": DEMO_USER_ID, "email": DEMO_USER_EMAIL, "name": "Demo Owner"},
        )

    with tenant_transaction(engine, DEMO_TENANT_ID, user_id=DEMO_USER_ID) as conn:
        conn.execute(
            text(
                "INSERT INTO tenants (id, slug, name, kind, plan, status)"
                " VALUES (:id, :slug, 'Demo University', 'university', 'team',"
                " 'active') ON CONFLICT (id) DO NOTHING"
            ),
            {"id": DEMO_TENANT_ID, "slug": DEMO_TENANT_SLUG},
        )
        conn.execute(
            text(
                "INSERT INTO memberships (user_id, tenant_id, role)"
                " VALUES (:u, :t, 'owner') ON CONFLICT DO NOTHING"
            ),
            {"u": DEMO_USER_ID, "t": DEMO_TENANT_ID},
        )
        conn.execute(
            text(
                "INSERT INTO api_keys"
                " (id, tenant_id, name, key_hash, prefix, scopes, kind, created_by)"
                " VALUES (:id, :t, 'Local demo key', :h, :p,"
                " ARRAY['jobs:read','jobs:write','documents:read','documents:delete','evidence:read',"
                " 'inventory:read','inventory:write','triage:write','webhooks:manage',"
                " 'connectors:manage'],"
                " 'user', :u) ON CONFLICT (id) DO UPDATE SET scopes = EXCLUDED.scopes"
            ),
            {
                "id": DEMO_API_KEY_ID,
                "t": DEMO_TENANT_ID,
                "h": hash_api_key(DEMO_API_KEY),
                "p": DEMO_API_KEY[:12],
                "u": DEMO_USER_ID,
            },
        )
    return SeedResult(
        tenant_id=DEMO_TENANT_ID,
        tenant_slug=DEMO_TENANT_SLUG,
        user_id=DEMO_USER_ID,
        user_email=DEMO_USER_EMAIL,
        api_key=DEMO_API_KEY,
    )


def seed_demo_sign_in(owner: Engine, app: Engine) -> None:
    """Let the demo owner sign in with a password at the auth Worker.

    BetterAuth's tables (schema ``auth``) are written as the database owner,
    since no request role but ``auth_rw`` can reach them; the link to the demo
    ``users`` row is written as ``app_rw`` like any other. The BetterAuth user
    id is the demo user's id, so the link is easy to read.
    """
    subject = str(DEMO_USER_ID)
    with owner.begin() as conn:
        conn.execute(
            text(
                'INSERT INTO auth."user" (id, name, email, "emailVerified")'
                " VALUES (:id, 'Demo Owner', :email, true) ON CONFLICT (id) DO NOTHING"
            ),
            {"id": subject, "email": DEMO_USER_EMAIL},
        )
        conn.execute(
            text(
                'INSERT INTO auth.account (id, "accountId", "providerId", "userId",'
                " password, \"updatedAt\") VALUES (:id, :uid, 'credential', :uid,"
                " :hash, now()) ON CONFLICT (id) DO NOTHING"
            ),
            {"id": str(DEMO_API_KEY_ID), "uid": subject, "hash": DEMO_PASSWORD_HASH},
        )
        # Two-step sign-in starts off on every setup, so the sign-in e2e can enrol again
        # (the demo owner's team-plan tenants require it: workers/auth identity.ts).
        conn.execute(
            text('DELETE FROM auth."twoFactor" WHERE "userId" = :id'), {"id": subject}
        )
        conn.execute(
            text('UPDATE auth."user" SET "twoFactorEnabled" = false WHERE id = :id'),
            {"id": subject},
        )
    with user_transaction(app, DEMO_USER_ID) as conn:
        conn.execute(
            text(
                "INSERT INTO user_identities (user_id, provider, subject)"
                " VALUES (:u, 'betterauth', :s) ON CONFLICT DO NOTHING"
            ),
            {"u": DEMO_USER_ID, "s": subject},
        )
