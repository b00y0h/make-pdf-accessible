"""Request-scoped tenant context and the Postgres engine for the API and worker.

The API's auth dependencies resolve the caller's tenant and call
:func:`set_current_tenant`; the worker does the same from its task arguments.
Repositories then open every transaction with :func:`tenant_tx`, whose first
statement sets ``app.tenant_id`` (Enterprise Spec 1, ADR-0008). A repository
call with no tenant set raises instead of silently seeing nothing.
"""

from __future__ import annotations

import os
from collections.abc import Iterator
from contextlib import contextmanager
from contextvars import ContextVar
from dataclasses import dataclass
from functools import lru_cache
from uuid import UUID

from sqlalchemy import Connection, Engine

# The system tenant that owns anonymous demo uploads (migration 0003).
PUBLIC_DEMO_TENANT_ID = UUID("00000000-0000-4000-8000-0000000000de")


@dataclass(frozen=True)
class TenantContext:
    tenant_id: UUID
    user_id: UUID | None = None
    role: str | None = None


class NoTenantError(RuntimeError):
    """A tenant-scoped operation ran without a tenant."""


_current: ContextVar[TenantContext | None] = ContextVar(
    "mpa_current_tenant", default=None
)


def set_current_tenant(ctx: TenantContext | None) -> None:
    _current.set(ctx)


def current_tenant() -> TenantContext:
    ctx = _current.get()
    if ctx is None:
        raise NoTenantError("no tenant in context for this request or task")
    return ctx


def current_tenant_or_none() -> TenantContext | None:
    return _current.get()


@contextmanager
def use_tenant(
    tenant_id: UUID | str, user_id: UUID | str | None = None
) -> Iterator[TenantContext]:
    """Run a block as a tenant (background jobs, scripts, tests)."""
    ctx = TenantContext(
        tenant_id=UUID(str(tenant_id)),
        user_id=UUID(str(user_id)) if user_id else None,
    )
    token = _current.set(ctx)
    try:
        yield ctx
    finally:
        _current.reset(token)


@lru_cache(maxsize=1)
def get_engine() -> Engine:
    from mpa_db import make_engine

    url = os.environ.get("DATABASE_URL")
    if not url:
        raise RuntimeError("DATABASE_URL is not set")
    pooled = os.environ.get("DATABASE_POOLED", "").lower() in ("1", "true", "yes")
    return make_engine(url, pooled=pooled)


@contextmanager
def tenant_tx(tenant_id: UUID | str | None = None) -> Iterator[Connection]:
    """A transaction as the given tenant, or the current one."""
    from mpa_db import tenant_transaction

    ctx = current_tenant_or_none()
    if tenant_id is None:
        if ctx is None:
            raise NoTenantError("no tenant in context for this request or task")
        tenant_id = ctx.tenant_id
    user_id = ctx.user_id if ctx is not None else None
    with tenant_transaction(get_engine(), tenant_id, user_id=user_id) as conn:
        yield conn
