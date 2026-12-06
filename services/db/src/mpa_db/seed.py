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


@dataclass(frozen=True)
class SeedResult:
    tenant_id: UUID
    tenant_slug: str
    user_id: UUID
    user_email: str
    api_key: str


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
                " ARRAY['jobs:read','jobs:write','documents:read','evidence:read'],"
                " 'user', :u) ON CONFLICT (id) DO NOTHING"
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
