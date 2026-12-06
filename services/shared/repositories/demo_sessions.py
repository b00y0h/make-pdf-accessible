"""Anonymous demo sessions, held in the public demo tenant (migration 0003)."""

from __future__ import annotations

import os
from datetime import datetime, timedelta, timezone
from typing import Any

from pydantic import BaseModel, Field
from sqlalchemy import RowMapping, text

from ..tenancy import PUBLIC_DEMO_TENANT_ID, tenant_tx
from ._common import as_uuid, to_json


def _now() -> datetime:
    return datetime.now(timezone.utc)


class DemoSession(BaseModel):
    session_id: str
    ip_address: str
    user_agent: str = ""
    created_at: datetime = Field(default_factory=_now)
    last_activity: datetime = Field(default_factory=_now)
    document_ids: list[str] = Field(default_factory=list)
    upload_count: int = 0
    last_upload_at: datetime | None = None
    claimed_by_user: str | None = None
    claimed_at: datetime | None = None
    hourly_uploads: int = 0
    hourly_reset_at: datetime = Field(
        default_factory=lambda: _now() + timedelta(hours=1)
    )
    fingerprint_data: dict[str, Any] = Field(default_factory=dict)

    @classmethod
    def from_row(cls, row: RowMapping) -> DemoSession:
        data = {k: row[k] for k in cls.model_fields if k in row}
        return cls(**data)


def _tx():  # type: ignore[no-untyped-def]
    return tenant_tx(PUBLIC_DEMO_TENANT_ID)


class DemoSessionRepository:
    def get_or_create_session(
        self,
        session_id: str,
        ip_address: str,
        user_agent: str,
        fingerprint_data: dict[str, Any] | None = None,
    ) -> DemoSession:
        with _tx() as conn:
            row = (
                conn.execute(
                    text(
                        "INSERT INTO demo_sessions (tenant_id, session_id, ip_address,"
                        " user_agent, fingerprint_data)"
                        " VALUES (app_current_tenant_id(), :s, :ip, :ua,"
                        " CAST(:fp AS jsonb))"
                        " ON CONFLICT (tenant_id, session_id)"
                        " DO UPDATE SET last_activity = now() RETURNING *"
                    ),
                    {
                        "s": session_id,
                        "ip": ip_address,
                        "ua": user_agent or "",
                        "fp": to_json(fingerprint_data or {}),
                    },
                )
                .mappings()
                .one()
            )
        return DemoSession.from_row(row)

    def get_session(self, session_id: str) -> DemoSession | None:
        with _tx() as conn:
            row = (
                conn.execute(
                    text("SELECT * FROM demo_sessions WHERE session_id = :s"),
                    {"s": session_id},
                )
                .mappings()
                .one_or_none()
            )
        return DemoSession.from_row(row) if row else None

    def check_rate_limit(
        self, session_id: str, ip_address: str, max_per_hour: int = 5
    ) -> tuple[bool, str]:
        if os.getenv("DISABLE_RATE_LIMITING", "").lower() in ("true", "1", "yes"):
            return True, "Rate limiting disabled for development"
        with _tx() as conn:
            row = (
                conn.execute(
                    text(
                        "UPDATE demo_sessions SET hourly_uploads = CASE"
                        " WHEN now() >= hourly_reset_at THEN 0 ELSE hourly_uploads END,"
                        " hourly_reset_at = CASE WHEN now() >= hourly_reset_at"
                        " THEN now() + interval '1 hour' ELSE hourly_reset_at END"
                        " WHERE session_id = :s RETURNING hourly_uploads, hourly_reset_at"
                    ),
                    {"s": session_id},
                )
                .mappings()
                .one_or_none()
            )
            if row and row["hourly_uploads"] >= max_per_hour:
                reset = row["hourly_reset_at"].strftime("%H:%M UTC")
                return False, f"Rate limit exceeded. Try again after {reset}"
            ip_uploads = conn.execute(
                text(
                    "SELECT count(*) FROM demo_sessions WHERE ip_address = :ip"
                    " AND last_upload_at >= now() - interval '1 hour'"
                ),
                {"ip": ip_address},
            ).scalar_one()
        if ip_uploads >= max_per_hour * 2:
            return False, "Too many uploads from this IP address. Try again later."
        return True, "OK"

    def record_upload(self, session_id: str, document_id: str) -> DemoSession | None:
        with _tx() as conn:
            row = (
                conn.execute(
                    text(
                        "UPDATE demo_sessions SET"
                        " document_ids = array_append(document_ids, :d),"
                        " upload_count = upload_count + 1,"
                        " hourly_uploads = hourly_uploads + 1,"
                        " last_upload_at = now(), last_activity = now()"
                        " WHERE session_id = :s RETURNING *"
                    ),
                    {"s": session_id, "d": document_id},
                )
                .mappings()
                .one_or_none()
            )
        return DemoSession.from_row(row) if row else None

    def claim_session(self, session_id: str, user_id: str) -> bool:
        with _tx() as conn:
            result = conn.execute(
                text(
                    "UPDATE demo_sessions SET claimed_by_user = :u, claimed_at = now()"
                    " WHERE session_id = :s AND claimed_by_user IS NULL"
                ),
                {"s": session_id, "u": user_id},
            )
        return result.rowcount > 0

    def get_session_documents(self, session_id: str) -> list[str]:
        with _tx() as conn:
            ids = conn.execute(
                text("SELECT document_ids FROM demo_sessions WHERE session_id = :s"),
                {"s": session_id},
            ).scalar_one_or_none()
        return list(ids or [])

    def get_unclaimed_sessions_by_ip(
        self, ip_address: str, limit: int = 10
    ) -> list[DemoSession]:
        with _tx() as conn:
            rows = (
                conn.execute(
                    text(
                        "SELECT * FROM demo_sessions WHERE ip_address = :ip"
                        " AND claimed_by_user IS NULL"
                        " ORDER BY created_at DESC LIMIT :n"
                    ),
                    {"ip": ip_address, "n": limit},
                )
                .mappings()
                .all()
            )
        return [DemoSession.from_row(r) for r in rows]

    def list_sessions(self, limit: int = 100) -> list[DemoSession]:
        with _tx() as conn:
            rows = (
                conn.execute(
                    text(
                        "SELECT * FROM demo_sessions ORDER BY created_at DESC LIMIT :n"
                    ),
                    {"n": limit},
                )
                .mappings()
                .all()
            )
        return [DemoSession.from_row(r) for r in rows]

    def cleanup_old_sessions(self, days: int = 30) -> int:
        with _tx() as conn:
            result = conn.execute(
                text(
                    "DELETE FROM demo_sessions WHERE claimed_by_user IS NULL"
                    " AND last_activity < now() - make_interval(days => :d)"
                ),
                {"d": days},
            )
        return result.rowcount


def move_demo_document(doc_id: str, to_tenant_id: Any, new_owner: str) -> bool:
    """Move one anonymous demo document into a user's tenant.

    Row-level security forbids changing a row's tenant, so the row is copied
    under the target tenant and deleted under the demo tenant, in one
    transaction (the context switches with set_config between the two).
    """
    uid = as_uuid(doc_id)
    target = as_uuid(to_tenant_id)
    if uid is None or target is None:
        return False
    with _tx() as conn:
        row = (
            conn.execute(text("SELECT * FROM documents WHERE id = :id"), {"id": uid})
            .mappings()
            .one_or_none()
        )
        if row is None:
            return False
        data = dict(row)
        conn.execute(text("DELETE FROM documents WHERE id = :id"), {"id": uid})
        conn.execute(
            text("SELECT set_config('app.tenant_id', :t, true)"), {"t": str(target)}
        )
        data.update(tenant_id=target, owner_ref=new_owner, current_job_id=None)
        cols = list(data)
        conn.execute(
            text(
                f"INSERT INTO documents ({', '.join(cols)})"
                f" VALUES ({', '.join(':' + c for c in cols)})"
            ),
            {
                c: (
                    to_json(v)
                    if isinstance(v, (dict, list)) and c != "failed_pages"
                    else v
                )
                for c, v in data.items()
            },
        )
    return True


_repository: DemoSessionRepository | None = None


def get_demo_session_repository(db_name: str | None = None) -> DemoSessionRepository:
    global _repository
    if _repository is None:
        _repository = DemoSessionRepository()
    return _repository
