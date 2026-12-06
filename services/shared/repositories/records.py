"""Small JSON collections in ``api_records`` (alt text, AI feedback, client
registrations) until their own specs give them tables. Tenant-scoped."""

from __future__ import annotations

import uuid
from typing import Any

from sqlalchemy import RowMapping, text

from ..tenancy import get_engine, tenant_tx
from ._common import to_json


def _record(row: RowMapping) -> dict[str, Any]:
    data = dict(row["data"] or {})
    data["_id"] = row["id"]
    data.setdefault("created_at", row["created_at"])
    data["updated_at"] = row["updated_at"]
    return data


class RecordStore:
    def __init__(self, collection: str):
        self.collection = collection

    def insert(self, data: dict[str, Any], record_id: str | None = None) -> str:
        rid = record_id or str(uuid.uuid4())
        body = {k: v for k, v in data.items() if k != "_id"}
        with tenant_tx() as conn:
            conn.execute(
                text(
                    "INSERT INTO api_records (tenant_id, collection, id, data)"
                    " VALUES (app_current_tenant_id(), :c, :id, CAST(:d AS jsonb))"
                ),
                {"c": self.collection, "id": rid, "d": to_json(body)},
            )
        return rid

    def put(self, record_id: str, data: dict[str, Any]) -> None:
        """Insert or replace a record."""
        body = {k: v for k, v in data.items() if k not in ("_id", "updated_at")}
        with tenant_tx() as conn:
            conn.execute(
                text(
                    "INSERT INTO api_records (tenant_id, collection, id, data)"
                    " VALUES (app_current_tenant_id(), :c, :id, CAST(:d AS jsonb))"
                    " ON CONFLICT (tenant_id, collection, id)"
                    " DO UPDATE SET data = EXCLUDED.data"
                ),
                {"c": self.collection, "id": record_id, "d": to_json(body)},
            )

    def get(self, record_id: str) -> dict[str, Any] | None:
        with tenant_tx() as conn:
            row = (
                conn.execute(
                    text(
                        "SELECT * FROM api_records WHERE collection = :c AND id = :id"
                    ),
                    {"c": self.collection, "id": record_id},
                )
                .mappings()
                .one_or_none()
            )
        return _record(row) if row else None

    def find(
        self, match: dict[str, Any] | None = None, limit: int = 1000
    ) -> list[dict[str, Any]]:
        """Records whose data contains ``match`` (JSON containment), newest first."""
        with tenant_tx() as conn:
            rows = (
                conn.execute(
                    text(
                        "SELECT * FROM api_records WHERE collection = :c"
                        " AND data @> CAST(:m AS jsonb)"
                        " ORDER BY created_at DESC LIMIT :n"
                    ),
                    {"c": self.collection, "m": to_json(match or {}), "n": limit},
                )
                .mappings()
                .all()
            )
        return [_record(r) for r in rows]

    def count(self, match: dict[str, Any] | None = None) -> int:
        with tenant_tx() as conn:
            value: int = conn.execute(
                text(
                    "SELECT count(*) FROM api_records WHERE collection = :c"
                    " AND data @> CAST(:m AS jsonb)"
                ),
                {"c": self.collection, "m": to_json(match or {})},
            ).scalar_one()
        return value

    def delete(self, record_id: str) -> bool:
        with tenant_tx() as conn:
            result = conn.execute(
                text("DELETE FROM api_records WHERE collection = :c AND id = :id"),
                {"c": self.collection, "id": record_id},
            )
        return result.rowcount > 0


def find_integration(integration_id: str) -> dict[str, Any] | None:
    """A client registration by its integration id, before the tenant is known
    (policy ``integration_lookup``). Adds ``tenantId``."""
    with get_engine().begin() as conn:
        conn.execute(
            text("SELECT set_config('app.integration_id', :i, true)"),
            {"i": integration_id},
        )
        row = (
            conn.execute(
                text(
                    "SELECT * FROM api_records WHERE collection ="
                    " 'client_registrations' AND id = :i"
                ),
                {"i": integration_id},
            )
            .mappings()
            .one_or_none()
        )
    if row is None:
        return None
    record = _record(row)
    record["tenantId"] = str(row["tenant_id"])
    return record
