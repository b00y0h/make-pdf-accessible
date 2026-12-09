"""Deployed databases (Neon): the app role's URLs, and a tenant for testing.

The deploy workflows hold one database secret per environment,
``DATABASE_MIGRATOR_URL``. ``app_rw``'s password is derived from it with
HMAC-SHA256, so the migration job (which sets the password) and the
infrastructure deploy (which gives Hyperdrive and the crawler Container the
app URL) agree without another secret to copy around. Anyone who can read the
migrator URL owns the database anyway, so the derived password reveals
nothing new. Rotating the migrator password changes it: run the ``database``
workflow, then redeploy the pipeline stack. ``APP_RW_PASSWORD``, when set,
wins over the derived value.
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import os
import uuid
from dataclasses import dataclass
from urllib.parse import quote, urlsplit, urlunsplit

from sqlalchemy import Engine, text

from mpa_db.tenant import tenant_transaction

# Every scope a tenant's own API key can carry (workers/auth/src/roles.ts).
TEST_KEY_SCOPES = (
    "jobs:read",
    "jobs:write",
    "documents:read",
    "evidence:read",
    "inventory:read",
    "inventory:write",
    "triage:write",
    "webhooks:manage",
    "connectors:manage",
    "documents:delete",
)
_NAMESPACE = uuid.UUID("6f1d7c1e-2b55-4c8e-9a3e-7d0b8a9c4e21")


def derive_password(migrator_url: str, role: str = "app_rw") -> str:
    """A 43-character password for ``role``, derived from the migrator URL."""
    secret = urlsplit(migrator_url).password
    if not secret:
        raise ValueError("the migrator URL has no password")
    digest = hmac.new(secret.encode(), f"mpa-db/{role}".encode(), "sha256").digest()
    return base64.urlsafe_b64encode(digest).decode().rstrip("=")


def _with_user(url: str, user: str, password: str, host: str | None = None) -> str:
    parts = urlsplit(url)
    host = host or parts.hostname or ""
    netloc = f"{quote(user, safe='')}:{quote(password, safe='')}@{host}"
    if parts.port:
        netloc += f":{parts.port}"
    return urlunsplit(("postgresql", netloc, parts.path, parts.query, parts.fragment))


def pooled_host(host: str) -> str:
    """Neon's pooled endpoint: ``ep-x.region.aws.neon.tech`` -> ``ep-x-pooler...``."""
    first, _, rest = host.partition(".")
    if not rest or first.endswith("-pooler") or not host.endswith(".neon.tech"):
        return host
    return f"{first}-pooler.{rest}"


@dataclass(frozen=True)
class AppUrls:
    direct: str  # Hyperdrive
    pooled: str  # Containers (PgBouncer, transaction mode)
    #: the auth Worker's role (``auth_rw``), direct, for its own Hyperdrive
    auth: str = ""


def app_urls(migrator_url: str, password: str | None = None) -> AppUrls:
    password = password or derive_password(migrator_url)
    direct = _with_user(migrator_url, "app_rw", password)
    host = urlsplit(migrator_url).hostname or ""
    auth = _with_user(migrator_url, "auth_rw", derive_password(migrator_url, "auth_rw"))
    return AppUrls(
        direct, _with_user(migrator_url, "app_rw", password, pooled_host(host)), auth
    )


def export_github_env(urls: AppUrls, path: str | None = None) -> None:
    """Mask the URLs in the job's log and hand them to later steps."""
    target = path or os.environ.get("GITHUB_ENV")
    if not target:
        raise SystemExit("GITHUB_ENV is not set; this command is for GitHub Actions")
    secrets: list[str] = []
    for url in (urls.direct, urls.auth):
        password = urlsplit(url).password or ""
        secrets += [password, quote(password, safe=""), url]
    for value in (*secrets, urls.pooled):
        if value:
            print(f"::add-mask::{value}")
    with open(target, "a", encoding="utf-8") as env:
        env.write(f"DATABASE_APP_URL={urls.direct}\n")
        env.write(f"DATABASE_APP_POOLED_URL={urls.pooled}\n")
        if urls.auth:
            env.write(f"DATABASE_AUTH_URL={urls.auth}\n")


@dataclass(frozen=True)
class Provisioned:
    tenant_id: uuid.UUID
    api_key_id: uuid.UUID
    site_id: uuid.UUID | None = None


def provision_test_tenant(
    engine: Engine,
    *,
    slug: str,
    name: str,
    plan: str,
    api_key_sha256: str,
    site_url: str | None = None,
) -> Provisioned:
    """A tenant and one API key for trying a deployed stage. Idempotent by slug.

    Only the key's SHA-256 is given, so the key itself never reaches the
    workflow's (public) log. Running it again with another hash adds that key and
    leaves the earlier ones working: several people and threads share a stage.
    """
    digest = api_key_sha256.strip().lower()
    if len(digest) != 64 or any(c not in "0123456789abcdef" for c in digest):
        raise ValueError("api_key_sha256 must be 64 hex characters")
    tenant_id = uuid.uuid5(_NAMESPACE, f"tenant/{slug}")
    key_id = uuid.uuid5(_NAMESPACE, f"api-key/{slug}/{digest}")
    with tenant_transaction(engine, tenant_id) as conn:
        conn.execute(
            text(
                "INSERT INTO tenants (id, slug, name, kind, plan, status)"
                " VALUES (:id, :slug, :name, 'university', :plan, 'active')"
                " ON CONFLICT (id) DO UPDATE SET plan = EXCLUDED.plan"
            ),
            {"id": tenant_id, "slug": slug, "name": name, "plan": plan},
        )
        key_id = conn.execute(
            text(
                "INSERT INTO api_keys (id, tenant_id, name, key_hash, prefix, scopes)"
                " VALUES (:id, :t, 'Deployed test key', :h, 'mpa_', :s)"
                # Keyed by hash: a key provisioned before keys were per hash keeps
                # its row (and id), and is only refreshed.
                " ON CONFLICT (key_hash) DO UPDATE SET scopes = EXCLUDED.scopes,"
                " revoked_at = NULL RETURNING id"
            ),
            {"id": key_id, "t": tenant_id, "h": digest, "s": list(TEST_KEY_SCOPES)},
        ).scalar_one()
        site_id = None
        if site_url:
            site_id = conn.execute(
                text(
                    "INSERT INTO sites (tenant_id, base_url, name)"
                    " VALUES (app_current_tenant_id(), :u, 'Deployed test site')"
                    " ON CONFLICT (tenant_id, base_url) DO UPDATE SET status = 'active'"
                    " RETURNING id"
                ),
                {"u": site_url.rstrip("/")},
            ).scalar_one()
    return Provisioned(tenant_id, key_id, site_id)


def smoke_api_key(migrator_url: str) -> str:
    """The CI smoke test's API key, derived like the app password (never logged)."""
    return "mpa_smoke_" + derive_password(migrator_url, "smoke-api-key")


def export_smoke_env(key: str, site_id: uuid.UUID, path: str | None = None) -> None:
    target = path or os.environ.get("GITHUB_ENV")
    if not target:
        raise SystemExit("GITHUB_ENV is not set; this command is for GitHub Actions")
    print(f"::add-mask::{key}")
    with open(target, "a", encoding="utf-8") as env:
        env.write(f"SMOKE_API_KEY={key}\nSMOKE_SITE_ID={site_id}\n")


def sha256_hex(value: str) -> str:
    return hashlib.sha256(value.encode()).hexdigest()
