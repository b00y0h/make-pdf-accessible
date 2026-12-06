"""Run the shared Postgres repositories against a freshly migrated database.

The throwaway database and its fixtures come from ``services/db/tests``; see
that conftest for ``MPA_DB_TEST_URL`` and ``MPA_DB_REQUIRE_DATABASE``.
"""

from __future__ import annotations

import importlib.util
import sys
from collections.abc import Iterator
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[3]
DB_TESTS = ROOT / "services" / "db" / "tests"
for path in (ROOT, DB_TESTS):
    if str(path) not in sys.path:
        sys.path.insert(0, str(path))


def _load(name: str, path: Path):  # type: ignore[no-untyped-def]
    spec = importlib.util.spec_from_file_location(name, path)
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


_db_fixtures = _load("mpa_db_test_fixtures", DB_TESTS / "conftest.py")
database = _db_fixtures.database
owner = _db_fixtures.owner
app = _db_fixtures.app


@pytest.fixture(scope="session", autouse=True)
def _engine(database) -> Iterator[None]:  # type: ignore[no-untyped-def]
    """Point the shared engine at the throwaway database (DATABASE_URL)."""
    from services.shared.tenancy import get_engine

    get_engine.cache_clear()
    yield
    get_engine().dispose()
    get_engine.cache_clear()


@pytest.fixture
def tenants(app):  # type: ignore[no-untyped-def]
    """Two unrelated tenants, each with one user and its own objects."""
    from factories import build_tenant

    return build_tenant(app, "alpha"), build_tenant(app, "beta")
