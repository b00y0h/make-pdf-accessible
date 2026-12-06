"""Resolve the caller's tenant and put it in the request context.

Until ADR-0007 is accepted, the tenant comes from memberships (signed-in
users) or the API key (Enterprise Spec 1, "interim tenant resolution"):

- A BetterAuth user is linked to a ``users`` row through ``user_identities``
  (provider ``betterauth``, subject = their BetterAuth id). The first time a
  user is seen, a user, a personal tenant and an owner membership are created.
- The dashboard's internal calls act for ``DASHBOARD_TENANT_ID``.
- An API key acts for the tenant it was created in.
"""

from __future__ import annotations

import logging
import re
import secrets
import time
import uuid
from uuid import UUID

from sqlalchemy import text
from sqlalchemy.exc import IntegrityError

from services.shared.tenancy import TenantContext, get_engine, set_current_tenant

from .config import settings

logger = logging.getLogger(__name__)

PROVIDER = "betterauth"
_CACHE_SECONDS = 60
_cache: dict[str, tuple[float, TenantContext]] = {}


def _slug(email: str | None) -> str:
    local = (email or "user").split("@")[0].lower()
    base = re.sub(r"[^a-z0-9-]+", "-", local).strip("-")[:40] or "user"
    return f"{base}-{secrets.token_hex(3)}"


def _lookup(subject: str) -> TenantContext | None:
    engine = get_engine()
    with engine.begin() as conn:
        conn.execute(
            text(
                "SELECT set_config('app.identity_provider', :p, true),"
                " set_config('app.identity_subject', :s, true)"
            ),
            {"p": PROVIDER, "s": subject},
        )
        user_id = conn.execute(
            text(
                "SELECT user_id FROM user_identities"
                " WHERE provider = :p AND subject = :s"
            ),
            {"p": PROVIDER, "s": subject},
        ).scalar_one_or_none()
    if user_id is None:
        return None
    with engine.begin() as conn:
        conn.execute(
            text("SELECT set_config('app.user_id', :u, true)"), {"u": str(user_id)}
        )
        row = conn.execute(
            text(
                "SELECT tenant_id, role FROM memberships WHERE user_id = :u"
                " ORDER BY CASE role WHEN 'owner' THEN 0 ELSE 1 END, created_at"
                " LIMIT 1"
            ),
            {"u": user_id},
        ).one_or_none()
    if row is None:
        return None
    return TenantContext(tenant_id=row.tenant_id, user_id=user_id, role=row.role)


def _provision(subject: str, email: str | None, name: str | None) -> TenantContext:
    """First sign-in: a user, their identity, a personal tenant, ownership."""
    engine = get_engine()
    user_id, tenant_id = uuid.uuid4(), uuid.uuid4()
    with engine.begin() as conn:
        conn.execute(
            text(
                "SELECT set_config('app.user_id', :u, true),"
                " set_config('app.tenant_id', :t, true)"
            ),
            {"u": str(user_id), "t": str(tenant_id)},
        )
        try:
            with conn.begin_nested():
                conn.execute(
                    text("INSERT INTO users (id, email, name) VALUES (:id, :e, :n)"),
                    {
                        "id": user_id,
                        "e": email or f"{subject}@{PROVIDER}.invalid",
                        "n": name,
                    },
                )
        except IntegrityError:
            # The e-mail belongs to a user this caller cannot see; keep the
            # account separate rather than guess.
            conn.execute(
                text("INSERT INTO users (id, email, name) VALUES (:id, :e, :n)"),
                {"id": user_id, "e": f"{subject}@{PROVIDER}.invalid", "n": name},
            )
        conn.execute(
            text(
                "INSERT INTO user_identities (user_id, provider, subject)"
                " VALUES (:u, :p, :s)"
            ),
            {"u": user_id, "p": PROVIDER, "s": subject},
        )
        conn.execute(
            text(
                "INSERT INTO tenants (id, slug, name, plan, status)"
                " VALUES (:t, :slug, :name, 'free', 'trial')"
            ),
            {
                "t": tenant_id,
                "slug": _slug(email),
                "name": name or email or "My workspace",
            },
        )
        conn.execute(
            text(
                "INSERT INTO memberships (user_id, tenant_id, role)"
                " VALUES (:u, :t, 'owner')"
            ),
            {"u": user_id, "t": tenant_id},
        )
    logger.info("Provisioned a personal tenant for a new user")
    return TenantContext(tenant_id=tenant_id, user_id=user_id, role="owner")


def resolve_user_tenant(
    subject: str, email: str | None = None, name: str | None = None
) -> TenantContext:
    now = time.monotonic()
    cached = _cache.get(subject)
    if cached and cached[0] > now:
        return cached[1]
    ctx = _lookup(subject)
    if ctx is None:
        try:
            ctx = _provision(subject, email, name)
        except Exception:
            # A concurrent first request provisioned it
            ctx = _lookup(subject)
            if ctx is None:
                raise
    _cache[subject] = (now + _CACHE_SECONDS, ctx)
    return ctx


def dashboard_tenant() -> TenantContext:
    if not settings.dashboard_tenant_id:
        raise RuntimeError("DASHBOARD_TENANT_ID is not set")
    return TenantContext(tenant_id=UUID(settings.dashboard_tenant_id), role="admin")


def enter_tenant(ctx: TenantContext) -> TenantContext:
    set_current_tenant(ctx)
    return ctx


def clear_cache() -> None:
    _cache.clear()
