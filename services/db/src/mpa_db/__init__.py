"""Postgres system of record (ADR-0006) with tenant row-level security (ADR-0008).

Every transaction that touches tenant data goes through :func:`tenant_transaction`,
whose first statement sets ``app.tenant_id`` for that transaction only.
"""

from mpa_db.engine import make_engine
from mpa_db.tenant import (
    ApiKeyMatch,
    hash_api_key,
    resolve_api_key,
    tenant_transaction,
    user_memberships,
    user_transaction,
)

__all__ = [
    "ApiKeyMatch",
    "hash_api_key",
    "make_engine",
    "resolve_api_key",
    "tenant_transaction",
    "user_memberships",
    "user_transaction",
]
