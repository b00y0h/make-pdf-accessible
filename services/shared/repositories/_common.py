"""Helpers shared by the repositories."""

from __future__ import annotations

import json
from datetime import date, datetime
from typing import Any
from uuid import UUID


def as_uuid(value: Any) -> UUID | None:
    """A UUID, or None for anything that is not one (an unknown id)."""
    if isinstance(value, UUID):
        return value
    try:
        return UUID(str(value))
    except (TypeError, ValueError):
        return None


def _default(value: Any) -> Any:
    if isinstance(value, (datetime, date)):
        return value.isoformat()
    if isinstance(value, UUID):
        return str(value)
    raise TypeError(f"{type(value).__name__} is not JSON serialisable")


def to_json(value: Any) -> str:
    """JSON for a jsonb parameter; datetimes become ISO 8601 strings."""
    return json.dumps(value, default=_default)


def paginate_result(
    documents: list[dict], total: int, page: int, limit: int
) -> dict[str, Any]:
    total_pages = (total + limit - 1) // limit if limit > 0 else 0
    return {
        "documents": documents,
        "total": total,
        "page": page,
        "limit": limit,
        "total_pages": total_pages,
        "has_next": page < total_pages,
        "has_prev": page > 1,
    }
