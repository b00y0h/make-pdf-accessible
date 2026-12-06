"""API keys in Postgres: tenant-bound, stored as a SHA-256 hash.

Keeps the interface of the MongoDB repository it replaces. ``user_id`` is the
creator as the API knows them (``owner_ref``); a key always belongs to the
tenant it was created in, and :meth:`validate_api_key` returns that tenant.
"""

from __future__ import annotations

import hashlib
import secrets
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from typing import Any
from uuid import UUID

from sqlalchemy import RowMapping, text

from ..tenancy import get_engine, tenant_tx
from ._common import as_uuid


class RepositoryError(Exception):
    """A repository operation failed."""


def _now() -> datetime:
    return datetime.now(timezone.utc)


@dataclass
class APIKey:
    id: str
    user_id: str
    name: str
    key_hash: str
    key_prefix: str
    permissions: list[str]
    expires_at: datetime | None
    last_used_at: datetime | None = None
    created_at: datetime = field(default_factory=_now)
    updated_at: datetime = field(default_factory=_now)
    is_active: bool = True
    rate_limit: int | None = None
    usage_count: int = 0
    tenant_id: str | None = None

    def to_dict(self) -> dict[str, Any]:
        return {
            "_id": self.id,
            "user_id": self.user_id,
            "name": self.name,
            "key_hash": self.key_hash,
            "key_prefix": self.key_prefix,
            "permissions": self.permissions,
            "expires_at": self.expires_at,
            "last_used_at": self.last_used_at,
            "created_at": self.created_at,
            "updated_at": self.updated_at,
            "is_active": self.is_active,
            "rate_limit": self.rate_limit,
            "usage_count": self.usage_count,
            "tenant_id": self.tenant_id,
        }

    @classmethod
    def from_row(cls, row: RowMapping) -> APIKey:
        return cls(
            id=str(row["id"]),
            user_id=row["owner_ref"] or "",
            name=row["name"],
            key_hash=row["key_hash"],
            key_prefix=row["prefix"],
            permissions=list(row["scopes"] or []),
            expires_at=row["expires_at"],
            last_used_at=row["last_used_at"],
            created_at=row["created_at"],
            updated_at=row["updated_at"],
            is_active=row["revoked_at"] is None,
            rate_limit=row["rate_limit"],
            usage_count=row["usage_count"],
            tenant_id=str(row["tenant_id"]),
        )


def hash_key(raw_key: str) -> str:
    return hashlib.sha256(raw_key.encode("utf-8")).hexdigest()


class APIKeyRepository:
    def generate_api_key(
        self,
        user_id: str,
        name: str,
        permissions: list[str],
        expires_in_days: int | None = None,
        rate_limit: int | None = None,
    ) -> tuple[APIKey, str]:
        raw_key = f"accesspdf_{secrets.token_urlsafe(32)}"
        expires_at = (
            _now() + timedelta(days=expires_in_days) if expires_in_days else None
        )
        try:
            with tenant_tx() as conn:
                row = (
                    conn.execute(
                        text(
                            "INSERT INTO api_keys (tenant_id, name, key_hash, prefix,"
                            " scopes, owner_ref, created_by, expires_at, rate_limit)"
                            " VALUES (app_current_tenant_id(), :name, :hash, :prefix,"
                            " :scopes, :owner, app_current_user_id(), :expires,"
                            " :rate) RETURNING *"
                        ),
                        {
                            "name": name,
                            "hash": hash_key(raw_key),
                            "prefix": raw_key[:16] + "...",
                            "scopes": list(permissions),
                            "owner": user_id,
                            "expires": expires_at,
                            "rate": rate_limit,
                        },
                    )
                    .mappings()
                    .one()
                )
        except Exception as e:
            raise RepositoryError(f"Failed to create API key: {e}") from e
        return APIKey.from_row(row), raw_key

    def validate_api_key(self, raw_key: str) -> APIKey | None:
        """Find an active key by its hash, before the tenant is known, and
        count the use under the key's own tenant."""
        key_hash = hash_key(raw_key)
        try:
            with get_engine().begin() as conn:
                conn.execute(
                    text("SELECT set_config('app.api_key_hash', :h, true)"),
                    {"h": key_hash},
                )
                row = (
                    conn.execute(
                        text(
                            "SELECT * FROM api_keys WHERE key_hash = :h"
                            " AND revoked_at IS NULL"
                            " AND (expires_at IS NULL OR expires_at > now())"
                        ),
                        {"h": key_hash},
                    )
                    .mappings()
                    .one_or_none()
                )
            if row is None:
                return None
            with tenant_tx(row["tenant_id"]) as conn:
                conn.execute(
                    text(
                        "UPDATE api_keys SET last_used_at = now(),"
                        " usage_count = usage_count + 1 WHERE id = :id"
                    ),
                    {"id": row["id"]},
                )
            return APIKey.from_row(row)
        except Exception as e:
            raise RepositoryError(f"Failed to validate API key: {e}") from e

    def get_user_api_keys(self, user_id: str) -> list[APIKey]:
        with tenant_tx() as conn:
            rows = (
                conn.execute(
                    text(
                        "SELECT * FROM api_keys WHERE owner_ref = :u"
                        " ORDER BY created_at DESC"
                    ),
                    {"u": user_id},
                )
                .mappings()
                .all()
            )
        return [APIKey.from_row(r) for r in rows]

    def list_all(self) -> list[APIKey]:
        with tenant_tx() as conn:
            rows = (
                conn.execute(text("SELECT * FROM api_keys ORDER BY created_at DESC"))
                .mappings()
                .all()
            )
        return [APIKey.from_row(r) for r in rows]

    def get_api_key(self, key_id: str) -> APIKey | None:
        uid = as_uuid(key_id)
        if uid is None:
            return None
        with tenant_tx() as conn:
            row = (
                conn.execute(text("SELECT * FROM api_keys WHERE id = :id"), {"id": uid})
                .mappings()
                .one_or_none()
            )
        return APIKey.from_row(row) if row else None

    def deactivate_api_key(self, key_id: str) -> bool:
        return self._execute(
            "UPDATE api_keys SET revoked_at = coalesce(revoked_at, now())"
            " WHERE id = :id",
            key_id,
        )

    def update_api_key(self, key_id: str, updates: dict[str, Any]) -> bool:
        columns = {
            "name": "name",
            "permissions": "scopes",
            "rate_limit": "rate_limit",
            "expires_at": "expires_at",
        }
        sets: list[str] = []
        params: dict[str, Any] = {}
        for key, value in updates.items():
            if key == "is_active":
                sets.append(
                    "revoked_at = NULL"
                    if value
                    else "revoked_at = coalesce(revoked_at, now())"
                )
            elif key in columns:
                sets.append(f"{columns[key]} = :{key}")
                params[key] = list(value) if key == "permissions" else value
        if not sets:
            return False
        return self._execute(
            f"UPDATE api_keys SET {', '.join(sets)} WHERE id = :id", key_id, params
        )

    def delete_api_key(self, key_id: str) -> bool:
        return self._execute("DELETE FROM api_keys WHERE id = :id", key_id)

    def cleanup_expired_keys(self) -> int:
        with tenant_tx() as conn:
            result = conn.execute(text("DELETE FROM api_keys WHERE expires_at < now()"))
        return result.rowcount

    def get_usage_stats(self, user_id: str) -> dict[str, Any]:
        with tenant_tx() as conn:
            row = conn.execute(
                text(
                    "SELECT count(*) AS total_keys,"
                    " count(*) FILTER (WHERE revoked_at IS NULL) AS active_keys,"
                    " coalesce(sum(usage_count), 0) AS total_usage,"
                    " max(last_used_at) AS last_used"
                    " FROM api_keys WHERE owner_ref = :u"
                ),
                {"u": user_id},
            ).one()
        return {
            "total_keys": row.total_keys,
            "active_keys": row.active_keys,
            "total_usage": int(row.total_usage),
            "last_used": row.last_used,
        }

    def _execute(
        self, sql: str, key_id: str, params: dict[str, Any] | None = None
    ) -> bool:
        uid: UUID | None = as_uuid(key_id)
        if uid is None:
            return False
        with tenant_tx() as conn:
            result = conn.execute(text(sql), {**(params or {}), "id": uid})
        return result.rowcount > 0


_repository: APIKeyRepository | None = None


def get_api_key_repository() -> APIKeyRepository:
    global _repository
    if _repository is None:
        _repository = APIKeyRepository()
    return _repository
