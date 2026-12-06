"""Documents, in the shape the API used with MongoDB (``docId``, ``ownerId``...).

The API's status words map onto ``documents.status``; the exact word is kept
in ``api_status`` so the API reads back what it wrote. Fields the API sets
that have no column are kept in ``metadata._api`` and returned at the top
level, as MongoDB returned them.
"""

from __future__ import annotations

import logging
from datetime import datetime, timedelta, timezone
from typing import Any

from sqlalchemy import RowMapping, text

from ..tenancy import tenant_tx
from ._common import as_uuid, paginate_result, to_json

logger = logging.getLogger(__name__)

# API status -> documents.status
STATUS_TO_DB = {
    "pending": "queued",
    "processing": "processing",
    "completed": "remediated",
    "failed": "failed",
    "validation_failed": "failed",
    "notification_failed": "remediated",
}

# camelCase API field -> column
_FIELDS = {
    "filename": "filename",
    "contentType": "content_type",
    "fileSize": "byte_size",
    "s3Key": "original_key",
    "sha256": "sha256",
    "pageCount": "page_count",
    "title": "title",
    "artifacts": "artifacts",
    "scores": "scores",
    "issues": "issues",
    "ai": "ai",
    "remediation": "remediation",
    "validation": "validation",
    "errorMessage": "error_message",
    "completedAt": "completed_at",
    "ownerId": "owner_ref",
}
_JSON_COLUMNS = {"artifacts", "scores", "issues", "ai", "remediation", "validation"}
_EXTRA = "_api"

_SELECT = "SELECT * FROM documents"

# The status the API reports, in SQL: its own word when it wrote one, else the
# pipeline's status mapped onto the API's words.
API_STATUS = (
    "coalesce(api_status, CASE status"
    " WHEN 'inventoried' THEN 'pending' WHEN 'queued' THEN 'pending'"
    " WHEN 'processing' THEN 'processing' WHEN 'failed' THEN 'failed'"
    " ELSE 'completed' END)"
)


def _utc(value: Any) -> Any:
    if isinstance(value, datetime) and value.tzinfo is None:
        return value.replace(tzinfo=timezone.utc)
    return value


def row_to_doc(row: RowMapping) -> dict[str, Any]:
    metadata = dict(row["metadata"] or {})
    extra = metadata.pop(_EXTRA, {}) or {}
    doc: dict[str, Any] = {
        "docId": str(row["id"]),
        "tenantId": str(row["tenant_id"]),
        "ownerId": row["owner_ref"],
        "filename": row["filename"],
        "contentType": row["content_type"],
        "fileSize": row["byte_size"],
        "s3Key": row["original_key"],
        "sha256": row["sha256"].strip() if row["sha256"] else None,
        "pageCount": row["page_count"],
        "title": row["title"],
        "status": row["api_status"] or _status_from_db(row["status"]),
        "metadata": metadata,
        "artifacts": row["artifacts"] or {},
        "scores": row["scores"] or {},
        "issues": row["issues"] or [],
        "ai": row["ai"] or {},
        "remediation": row["remediation"],
        "validation": row["validation"],
        "errorMessage": row["error_message"],
        "createdAt": row["created_at"],
        "updatedAt": row["updated_at"],
        "completedAt": row["completed_at"],
    }
    for key, value in extra.items():
        doc.setdefault(key, value)
    return doc


def _status_from_db(status: str) -> str:
    return {
        "inventoried": "pending",
        "queued": "pending",
        "processing": "processing",
        "remediated": "completed",
        "verified": "completed",
        "partial": "completed",
        "failed": "failed",
        "exempt": "completed",
    }.get(status, status)


def _split(data: dict[str, Any]) -> tuple[dict[str, Any], dict[str, Any]]:
    """Columns to set, and leftover API fields for ``metadata._api``."""
    columns: dict[str, Any] = {}
    extra: dict[str, Any] = {}
    for key, value in data.items():
        if key in ("docId", "createdAt", "updatedAt", "metadata", "status"):
            continue
        column = _FIELDS.get(key)
        if column is None:
            extra[key] = value
        elif column in _JSON_COLUMNS:
            columns[column] = to_json(value)
        else:
            columns[column] = _utc(value)
    return columns, extra


class DocumentRepository:
    """Tenant-scoped documents."""

    def create_document(self, doc_data: dict[str, Any]) -> dict[str, Any]:
        for field in ("docId", "ownerId", "status"):
            if field not in doc_data:
                raise ValueError(f"Missing required field: {field}")
        doc_id = as_uuid(doc_data["docId"])
        if doc_id is None:
            raise ValueError("docId must be a UUID")
        columns, extra = _split(doc_data)
        metadata = dict(doc_data.get("metadata") or {})
        if extra:
            metadata[_EXTRA] = extra
        api_status = doc_data["status"]
        names = ["id", "tenant_id", "status", "api_status", "metadata", "source_kind"]
        values = [
            ":id",
            "app_current_tenant_id()",
            ":db_status",
            ":api_status",
            "CAST(:metadata AS jsonb)",
            ":source_kind",
        ]
        params: dict[str, Any] = {
            "id": doc_id,
            "db_status": STATUS_TO_DB.get(api_status, "queued"),
            "api_status": api_status,
            "metadata": to_json(metadata),
            "source_kind": "url" if doc_data.get("sourceUrl") else "upload",
        }
        for column, value in columns.items():
            names.append(column)
            if column in _JSON_COLUMNS:
                values.append(f"CAST(:{column} AS jsonb)")
            else:
                values.append(f":{column}")
            params[column] = value
        if "created_by" not in columns:
            names.append("created_by")
            values.append("app_current_user_id()")
        with tenant_tx() as conn:
            row = (
                conn.execute(
                    text(
                        f"INSERT INTO documents ({', '.join(names)})"
                        f" VALUES ({', '.join(values)})"
                        " ON CONFLICT (tenant_id, sha256) DO NOTHING RETURNING *"
                    ),
                    params,
                )
                .mappings()
                .one_or_none()
            )
            if row is None:
                # The tenant already has these exact bytes. Keep the new record
                # (the caller already stored the file under its id) without a
                # hash, and point at the earlier document.
                original = conn.execute(
                    text("SELECT id FROM documents WHERE sha256 = :sha256"),
                    {"sha256": params["sha256"]},
                ).scalar_one()
                metadata["duplicateOf"] = str(original)
                params["metadata"] = to_json(metadata)
                params["sha256"] = None
                row = (
                    conn.execute(
                        text(
                            f"INSERT INTO documents ({', '.join(names)})"
                            f" VALUES ({', '.join(values)}) RETURNING *"
                        ),
                        params,
                    )
                    .mappings()
                    .one()
                )
        return row_to_doc(row)

    def get_document(
        self, doc_id: str, user_id: str | None = None
    ) -> dict[str, Any] | None:
        """By id within the tenant (``user_id`` is accepted and unused)."""
        uid = as_uuid(doc_id)
        if uid is None:
            return None
        with tenant_tx() as conn:
            row = (
                conn.execute(text(f"{_SELECT} WHERE id = :id"), {"id": uid})
                .mappings()
                .one_or_none()
            )
        return row_to_doc(row) if row else None

    def _list(
        self,
        where: str,
        params: dict[str, Any],
        page: int,
        limit: int,
        order: str = "created_at DESC",
    ) -> dict[str, Any]:
        page = max(page, 1)
        with tenant_tx() as conn:
            total = conn.execute(
                text(f"SELECT count(*) FROM documents WHERE {where}"), params
            ).scalar_one()
            rows = (
                conn.execute(
                    text(
                        f"{_SELECT} WHERE {where} ORDER BY {order}"
                        " LIMIT :limit OFFSET :offset"
                    ),
                    {**params, "limit": limit, "offset": (page - 1) * limit},
                )
                .mappings()
                .all()
            )
        return paginate_result([row_to_doc(r) for r in rows], total, page, limit)

    def get_documents_by_owner(
        self,
        owner_id: str | None,
        status_filter: list[str] | None = None,
        page: int = 1,
        limit: int = 10,
        sort_by: str = "createdAt",
        sort_order: str = "desc",
    ) -> dict[str, Any]:
        """The tenant's documents; ``owner_id`` narrows to one caller's uploads
        (``None`` lists the whole tenant, as an admin)."""
        clauses = ["true"]
        params: dict[str, Any] = {}
        if owner_id is not None:
            clauses.append("owner_ref = :owner")
            params["owner"] = owner_id
        if status_filter:
            clauses.append(f"{API_STATUS} = ANY(:statuses)")
            params["statuses"] = list(status_filter)
        column = {"updatedAt": "updated_at", "filename": "filename"}.get(
            sort_by, "created_at"
        )
        direction = "ASC" if sort_order == "asc" else "DESC"
        return self._list(
            " AND ".join(clauses), params, page, limit, f"{column} {direction}"
        )

    def find_documents_by_owner(
        self, owner_id: str | None, limit: int = 100
    ) -> list[dict[str, Any]]:
        return self.get_documents_by_owner(owner_id, limit=limit)["documents"]

    def get_documents_by_status(
        self, status: str, limit: int | None = None, sort_by_priority: bool = False
    ) -> list[dict[str, Any]]:
        result = self._list(
            f"{API_STATUS} = :s",
            {"s": status},
            1,
            limit or 1000,
            "updated_at DESC",
        )
        return result["documents"]

    def search_documents(
        self, owner_id: str | None, search_term: str, page: int = 1, limit: int = 10
    ) -> dict[str, Any]:
        clauses = ["(filename ILIKE :q OR title ILIKE :q)"]
        params: dict[str, Any] = {"q": f"%{search_term}%"}
        if owner_id is not None:
            clauses.append("owner_ref = :owner")
            params["owner"] = owner_id
        return self._list(" AND ".join(clauses), params, page, limit)

    def update_document(
        self,
        doc_id: str,
        update_data: dict[str, Any],
        user_id: str | None = None,
    ) -> bool:
        """Set API fields on a document (``user_id`` is accepted and unused:
        row-level security already confines the update to the tenant)."""
        uid = as_uuid(doc_id)
        if uid is None:
            return False
        columns, extra = _split(update_data)
        sets: list[str] = []
        params: dict[str, Any] = {"id": uid}
        for column, value in columns.items():
            cast = (
                f"CAST(:{column} AS jsonb)" if column in _JSON_COLUMNS else f":{column}"
            )
            sets.append(f"{column} = {cast}")
            params[column] = value
        if "status" in update_data:
            sets.append("status = :db_status, api_status = :api_status")
            params["db_status"] = STATUS_TO_DB.get(update_data["status"], "queued")
            params["api_status"] = update_data["status"]
        meta = "metadata"
        if "metadata" in update_data:
            # Replace the caller-visible metadata, keep the stored API fields
            meta = (
                "(CAST(:metadata AS jsonb) - '_api')"
                " || jsonb_build_object('_api', coalesce(metadata->'_api', '{}'))"
            )
            params["metadata"] = to_json(update_data["metadata"] or {})
        if extra:
            meta = (
                f"jsonb_set({meta}, '{{_api}}',"
                " coalesce(metadata->'_api', '{}') || CAST(:extra AS jsonb))"
            )
            params["extra"] = to_json(extra)
        if meta != "metadata":
            sets.append(f"metadata = {meta}")
        if not sets:
            return False
        with tenant_tx() as conn:
            result = conn.execute(
                text(f"UPDATE documents SET {', '.join(sets)} WHERE id = :id"), params
            )
        return result.rowcount > 0

    def update_document_status(
        self,
        doc_id: str,
        status: str,
        error_message: str | None = None,
        completed_at: datetime | None = None,
        additional_data: dict[str, Any] | None = None,
    ) -> bool:
        data: dict[str, Any] = dict(additional_data or {})
        data["status"] = status
        if error_message is not None:
            data["errorMessage"] = error_message
        if completed_at is not None:
            data["completedAt"] = completed_at
        elif status == "completed":
            data["completedAt"] = datetime.now(timezone.utc)
        return self.update_document(doc_id, data)

    def update_artifacts(self, doc_id: str, artifacts: dict[str, Any]) -> bool:
        return self.update_document(doc_id, {"artifacts": artifacts})

    def update_scores(self, doc_id: str, scores: dict[str, Any]) -> bool:
        return self.update_document(doc_id, {"scores": scores})

    def update_issues(self, doc_id: str, issues: list[dict[str, Any]]) -> bool:
        return self.update_document(doc_id, {"issues": issues})

    def update_ai_manifest(self, doc_id: str, ai_data: dict[str, Any]) -> bool:
        return self.update_document(doc_id, {"ai": ai_data})

    def delete_by_id(self, doc_id: str) -> bool:
        uid = as_uuid(doc_id)
        if uid is None:
            return False
        with tenant_tx() as conn:
            result = conn.execute(
                text("DELETE FROM documents WHERE id = :id"), {"id": uid}
            )
        return result.rowcount > 0

    def get_processing_summary(self) -> dict[str, Any]:
        with tenant_tx() as conn:
            rows = conn.execute(
                text(
                    f"SELECT {API_STATUS} AS s, count(*) AS n,"
                    " avg(extract(epoch FROM completed_at - created_at)) AS secs"
                    " FROM documents GROUP BY 1"
                )
            ).all()
        counts = {r.s: r.n for r in rows}
        total = sum(counts.values())
        completed = counts.get("completed", 0)
        timed = [r.secs for r in rows if r.secs is not None]
        avg_secs = float(sum(timed) / len(timed)) if timed else 0.0
        return {
            "total_documents": total,
            "completed_documents": completed,
            "failed_documents": counts.get("failed", 0),
            "processing_documents": counts.get("processing", 0),
            "pending_documents": counts.get("pending", 0),
            "completion_rate": completed / total if total else 0,
            "avg_processing_time_hours": avg_secs / 3600,
        }

    def get_weekly_stats(self, weeks: int = 4) -> list[dict[str, Any]]:
        since = datetime.now(timezone.utc) - timedelta(weeks=weeks)
        with tenant_tx() as conn:
            rows = conn.execute(
                text(
                    "SELECT to_char(created_at, 'IYYY-\"W\"IW') AS week,"
                    " count(*) AS documents,"
                    f" count(*) FILTER (WHERE {API_STATUS} = 'completed')"
                    " AS completed,"
                    f" count(*) FILTER (WHERE {API_STATUS} = 'failed')"
                    " AS failed"
                    " FROM documents WHERE created_at >= :since"
                    " GROUP BY 1 ORDER BY 1"
                ),
                {"since": since},
            ).all()
        return [
            {
                "week": r.week,
                "documents": r.documents,
                "completed": r.completed,
                "failed": r.failed,
                "success_rate": r.completed / r.documents if r.documents else 0,
            }
            for r in rows
        ]

    def export_rows(
        self,
        start_date: datetime | None = None,
        end_date: datetime | None = None,
        owner_id: str | None = None,
        status: str | None = None,
    ) -> list[dict[str, Any]]:
        """Documents for the CSV export, newest first, with derived columns."""
        clauses = ["true"]
        params: dict[str, Any] = {}
        if start_date:
            clauses.append("created_at >= :start")
            params["start"] = _utc(start_date)
        if end_date:
            clauses.append("created_at <= :end")
            params["end"] = _utc(end_date)
        if owner_id:
            clauses.append("owner_ref = :owner")
            params["owner"] = owner_id
        if status:
            clauses.append(f"{API_STATUS} = :status")
            params["status"] = status
        with tenant_tx() as conn:
            rows = (
                conn.execute(
                    text(
                        f"{_SELECT} WHERE {' AND '.join(clauses)}"
                        " ORDER BY created_at DESC"
                    ),
                    params,
                )
                .mappings()
                .all()
            )
        out = []
        for row in rows:
            doc = row_to_doc(row)
            doc["accessibilityScore"] = doc["scores"].get("accessibility")
            doc["wcagLevel"] = doc["scores"].get("wcagLevel")
            doc["totalIssues"] = len(doc["issues"] or [])
            doc["processingTimeSeconds"] = doc["ai"].get("totalProcessingTimeSeconds")
            doc["aiCostUsd"] = doc["ai"].get("totalCostUSD")
            doc["priority"] = doc["metadata"].get("priority", False)
            out.append(doc)
        return out

    def cleanup_old_documents(self, days: int = 90) -> int:
        cutoff = datetime.now(timezone.utc) - timedelta(days=days)
        with tenant_tx() as conn:
            result = conn.execute(
                text(
                    "DELETE FROM documents WHERE created_at < :cutoff"
                    f" AND {API_STATUS} IN ('completed', 'failed')"
                ),
                {"cutoff": cutoff},
            )
        return result.rowcount


_repository: DocumentRepository | None = None


def get_document_repository() -> DocumentRepository:
    global _repository
    if _repository is None:
        _repository = DocumentRepository()
    return _repository
