"""Fixtures that run the real migrations against a real Postgres.

Each test session creates a throwaway database, migrates it as a non-superuser
owner (like Neon's ``migrator``) and connects the tests as ``app_rw``.

``MPA_DB_TEST_URL`` names a role that may create databases, connected to any
existing database; it defaults to the local Docker Compose ``migrator``. When
the server is unreachable the tests skip, unless ``MPA_DB_REQUIRE_DATABASE=1``
(CI sets it), in which case they fail.
"""

from __future__ import annotations

import os
import uuid
from collections.abc import Iterator

import pytest
from sqlalchemy import Engine, create_engine, pool, text
from sqlalchemy.engine import URL, make_url
from sqlalchemy.exc import OperationalError

from mpa_db import make_engine
from mpa_db.urls import LOCAL_APP_PASSWORD, sqlalchemy_url

ADMIN_URL = os.environ.get(
    "MPA_DB_TEST_URL", "postgresql://migrator:migrator_dev@localhost:5432/postgres"
)
# Roles are cluster-wide: app_rw in the throwaway database is the same role the
# local stack logs in as, so the tests set the local development password.
APP_PASSWORD = LOCAL_APP_PASSWORD


def _admin_engine() -> Engine:
    return create_engine(
        sqlalchemy_url(ADMIN_URL), poolclass=pool.NullPool, isolation_level="AUTOCOMMIT"
    )


@pytest.fixture(scope="session")
def database() -> Iterator[URL]:
    """A freshly migrated database; yields the migrator URL for it."""
    admin = _admin_engine()
    try:
        with admin.connect() as conn:
            conn.execute(text("SELECT 1"))
    except OperationalError as exc:
        if os.environ.get("MPA_DB_REQUIRE_DATABASE") == "1":
            raise
        pytest.skip(f"no Postgres at MPA_DB_TEST_URL ({exc.orig})")

    name = f"mpa_test_{uuid.uuid4().hex[:12]}"
    with admin.connect() as conn:
        conn.execute(text(f'CREATE DATABASE "{name}"'))
    url = make_url(sqlalchemy_url(ADMIN_URL)).set(database=name)
    rendered = url.render_as_string(hide_password=False)

    saved = {k: os.environ.get(k) for k in ("DATABASE_MIGRATOR_URL", "DATABASE_URL")}
    os.environ["DATABASE_MIGRATOR_URL"] = rendered
    os.environ["DATABASE_URL"] = (
        url.set(username="app_rw", password=APP_PASSWORD)
    ).render_as_string(hide_password=False)
    try:
        from mpa_db.cli import migrate, set_app_password

        migrate()
        set_app_password(APP_PASSWORD)
        yield url
    finally:
        for k, v in saved.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v
        with admin.connect() as conn:
            conn.execute(text(f'DROP DATABASE IF EXISTS "{name}" WITH (FORCE)'))
        admin.dispose()


@pytest.fixture(scope="session")
def owner(database: URL) -> Iterator[Engine]:
    """Connected as the database owner (the migrator)."""
    engine = create_engine(database, poolclass=pool.NullPool)
    yield engine
    engine.dispose()


@pytest.fixture(scope="session")
def app(database: URL) -> Iterator[Engine]:
    """Connected as ``app_rw``, with one pooled connection so every transaction
    reuses the same server session (the case per-transaction context protects)."""
    url = database.set(username="app_rw", password=APP_PASSWORD)
    engine = make_engine(
        url.render_as_string(hide_password=False), pool_size=1, max_overflow=0
    )
    yield engine
    engine.dispose()
