"""Connection strings, read from the environment only (never from code).

``DATABASE_MIGRATOR_URL``  the database owner; runs migrations (direct endpoint)
``DATABASE_URL``           ``app_rw``; what the API, pipeline and seed use

Both default to the local Docker Compose Postgres so ``make db-setup`` needs no
configuration. Deployed environments always set them.
"""

from __future__ import annotations

import os

LOCAL_MIGRATOR_URL = "postgresql://migrator:migrator_dev@localhost:5432/mpa"
LOCAL_APP_URL = "postgresql://app_rw:app_rw_dev@localhost:5432/mpa"
LOCAL_APP_PASSWORD = "app_rw_dev"
LOCAL_AUTH_PASSWORD = "auth_rw_dev"


def sqlalchemy_url(url: str) -> str:
    """Point a libpq-style URL at the psycopg 3 driver."""
    for prefix in ("postgresql+psycopg://", "postgresql://", "postgres://"):
        if url.startswith(prefix):
            return "postgresql+psycopg://" + url[len(prefix) :]
    raise ValueError("expected a postgresql:// connection string")


def migrator_url() -> str:
    return sqlalchemy_url(os.environ.get("DATABASE_MIGRATOR_URL", LOCAL_MIGRATOR_URL))


def app_url() -> str:
    return sqlalchemy_url(os.environ.get("DATABASE_URL", LOCAL_APP_URL))
