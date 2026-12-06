"""Postgres access for the API (Enterprise Spec 1).

The schema, migrations and the tenant transaction helper live in the shared
``mpa_db`` package (``services/db``) so the API, pipeline Containers and
scripts use one implementation. The API connects as ``app_rw`` with
``DATABASE_URL``; every transaction that touches tenant data goes through
:func:`tenant_transaction`, whose first statement sets ``app.tenant_id``.
"""

from __future__ import annotations

from functools import lru_cache
from typing import TYPE_CHECKING

from ..config import settings

if TYPE_CHECKING:
    from sqlalchemy import Engine


@lru_cache(maxsize=1)
def get_engine() -> Engine:
    from mpa_db import make_engine

    if not settings.database_url:
        raise RuntimeError("DATABASE_URL is not set")
    return make_engine(settings.database_url, pooled=settings.database_pooled)


def database_configured() -> bool:
    return bool(settings.database_url)


def check_database() -> bool:
    """True when the API can open a transaction as its database role."""
    from sqlalchemy import text

    with get_engine().begin() as conn:
        return conn.execute(text("SELECT current_user = 'app_rw'")).scalar_one()


def tenant_transaction(tenant_id):  # type: ignore[no-untyped-def]
    """See :func:`mpa_db.tenant_transaction`."""
    from mpa_db import tenant_transaction as _tenant_transaction

    return _tenant_transaction(get_engine(), tenant_id)
