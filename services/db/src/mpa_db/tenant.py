"""The shared transaction helper (Enterprise Spec 1, implementation 1A).

Tenant context is per transaction, never per connection (ADR-0008):
``set_config(name, value, true)`` is ``SET LOCAL``, so the setting ends with the
transaction and a pooled connection cannot carry one tenant into another's
request. Without context every policy matches nothing: reads return no rows
and writes fail their ``WITH CHECK``.
"""

from __future__ import annotations

import hashlib
from collections.abc import Iterator
from contextlib import contextmanager
from dataclasses import dataclass
from uuid import UUID

from sqlalchemy import Connection, Engine, text

_SET = text("SELECT set_config(:name, :value, true)")


def _set(conn: Connection, name: str, value: str) -> None:
    conn.execute(_SET, {"name": name, "value": value})


def _uuid(value: UUID | str, field: str) -> str:
    try:
        return str(value if isinstance(value, UUID) else UUID(str(value)))
    except ValueError as exc:
        raise ValueError(f"{field} must be a UUID") from exc


@contextmanager
def tenant_transaction(
    engine: Engine, tenant_id: UUID | str, *, user_id: UUID | str | None = None
) -> Iterator[Connection]:
    """Open a transaction whose first statement sets ``app.tenant_id``.

    Commits when the block exits normally and rolls back on an exception.
    ``user_id`` additionally sets ``app.user_id`` (the signed-in user).
    """
    tenant = _uuid(tenant_id, "tenant_id")
    with engine.begin() as conn:
        _set(conn, "app.tenant_id", tenant)
        if user_id is not None:
            _set(conn, "app.user_id", _uuid(user_id, "user_id"))
        yield conn


@contextmanager
def user_transaction(engine: Engine, user_id: UUID | str) -> Iterator[Connection]:
    """A transaction with only ``app.user_id`` set: a signed-in user before a
    tenant is chosen (their own row, identities and memberships)."""
    with engine.begin() as conn:
        _set(conn, "app.user_id", _uuid(user_id, "user_id"))
        yield conn


def hash_api_key(key: str) -> str:
    """API keys are stored as the SHA-256 hex digest of the whole key."""
    return hashlib.sha256(key.encode("utf-8")).hexdigest()


@dataclass(frozen=True)
class ApiKeyMatch:
    id: UUID
    tenant_id: UUID
    scopes: tuple[str, ...]
    kind: str


def resolve_api_key(engine: Engine, key: str) -> ApiKeyMatch | None:
    """Find the tenant for a presented API key, or ``None``.

    Runs before the tenant is known, through the ``key_lookup`` policy, which
    shows only the row whose hash is in ``app.api_key_hash``. Revoked and
    expired keys do not match. Records ``last_used_at`` under the tenant's
    context once the key is known.
    """
    key_hash = hash_api_key(key)
    with engine.begin() as conn:
        _set(conn, "app.api_key_hash", key_hash)
        row = conn.execute(
            text(
                "SELECT id, tenant_id, scopes, kind FROM api_keys"
                " WHERE key_hash = :h AND revoked_at IS NULL"
                " AND (expires_at IS NULL OR expires_at > now())"
            ),
            {"h": key_hash},
        ).one_or_none()
    if row is None:
        return None
    with tenant_transaction(engine, row.tenant_id) as conn:
        conn.execute(
            text("UPDATE api_keys SET last_used_at = now() WHERE id = :id"),
            {"id": row.id},
        )
    return ApiKeyMatch(
        id=row.id, tenant_id=row.tenant_id, scopes=tuple(row.scopes), kind=row.kind
    )


def user_memberships(engine: Engine, user_id: UUID | str) -> list[tuple[UUID, str]]:
    """``(tenant_id, role)`` for every tenant the user belongs to."""
    with user_transaction(engine, user_id) as conn:
        rows = conn.execute(
            text(
                "SELECT tenant_id, role FROM memberships"
                " WHERE user_id = :u ORDER BY created_at"
            ),
            {"u": _uuid(user_id, "user_id")},
        ).all()
    return [(r.tenant_id, r.role) for r in rows]
