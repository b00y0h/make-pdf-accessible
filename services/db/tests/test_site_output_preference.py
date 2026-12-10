"""A site's output preference (migration 0027): a column with a default and a check,
under the table's existing forced row-level security (ADR-0005, per-site override)."""

from __future__ import annotations

import uuid
from collections.abc import Iterator

import pytest
from sqlalchemy import Engine, text
from sqlalchemy.exc import IntegrityError

from mpa_db import tenant_transaction
from mpa_db.migrations.sqlfile import read_sql
from mpa_db.rls_check import find_problems
from tests.factories import TenantGraph, build_tenant


@pytest.fixture(scope="module")
def tenant(app: Engine) -> Iterator[TenantGraph]:
    yield build_tenant(app, "pref")


def _url() -> str:
    return f"https://{uuid.uuid4().hex[:10]}.example.edu"


def _site(app: Engine, tenant_id: uuid.UUID, **columns: str) -> uuid.UUID:
    names = ", ".join(["tenant_id", "base_url", *columns])
    values = ", ".join([":t", ":url", *(f":{c}" for c in columns)])
    with tenant_transaction(app, tenant_id) as conn:
        site_id: uuid.UUID = conn.execute(
            text(f"INSERT INTO sites ({names}) VALUES ({values}) RETURNING id"),
            {"t": tenant_id, "url": _url(), **columns},
        ).scalar_one()
    return site_id


def _preference(app: Engine, tenant_id: uuid.UUID, site_id: uuid.UUID) -> str:
    with tenant_transaction(app, tenant_id) as conn:
        value: str = conn.execute(
            text("SELECT output_preference FROM sites WHERE id = :s"), {"s": site_id}
        ).scalar_one()
    return value


def test_the_column_is_not_null_with_default_rules(owner: Engine) -> None:
    with owner.connect() as conn:
        column = conn.execute(
            text(
                "SELECT is_nullable, column_default, data_type"
                " FROM information_schema.columns"
                " WHERE table_name = 'sites' AND column_name = 'output_preference'"
            )
        ).one()
    assert column.is_nullable == "NO"
    assert column.column_default == "'rules'::text"
    assert column.data_type == "text"


def test_a_new_site_reads_rules(app: Engine, tenant: TenantGraph) -> None:
    site = _site(app, tenant.tenant_id)
    assert _preference(app, tenant.tenant_id, site) == "rules"


@pytest.mark.parametrize("value", ["rules", "convert_html", "remediate_pdf"])
def test_each_allowed_value_is_stored(
    app: Engine, tenant: TenantGraph, value: str
) -> None:
    site = _site(app, tenant.tenant_id, output_preference=value)
    assert _preference(app, tenant.tenant_id, site) == value


@pytest.mark.parametrize("value", ["html", "pdf", "review", "", "RULES"])
def test_any_other_value_is_refused(
    app: Engine, tenant: TenantGraph, value: str
) -> None:
    with pytest.raises(IntegrityError, match="sites_output_preference_check"):
        _site(app, tenant.tenant_id, output_preference=value)
    site = _site(app, tenant.tenant_id)
    with pytest.raises(IntegrityError, match="sites_output_preference_check"):
        with tenant_transaction(app, tenant.tenant_id) as conn:
            conn.execute(
                text("UPDATE sites SET output_preference = :v WHERE id = :s"),
                {"v": value, "s": site},
            )
    with pytest.raises(IntegrityError):
        with tenant_transaction(app, tenant.tenant_id) as conn:
            conn.execute(
                text("UPDATE sites SET output_preference = NULL WHERE id = :s"),
                {"s": site},
            )


def test_existing_rows_read_rules_after_the_migration(
    owner: Engine, tenant: TenantGraph
) -> None:
    # Replay the migration over a sites table that has rows and no column yet, then
    # roll back: the rows that existed before 0027 read `rules`.
    with owner.connect() as conn:
        with conn.begin() as tx:
            conn.execute(
                text("SELECT set_config('app.tenant_id', :t, true)"),
                {"t": str(tenant.tenant_id)},
            )
            conn.execute(text("ALTER TABLE sites DROP COLUMN output_preference"))
            before = conn.execute(
                text(
                    "INSERT INTO sites (tenant_id, base_url) VALUES (:t, :url)"
                    " RETURNING id"
                ),
                {"t": tenant.tenant_id, "url": _url()},
            ).scalar_one()
            # fire the deferred triggers now, so the table can be altered again
            conn.execute(text("SET CONSTRAINTS ALL IMMEDIATE"))
            conn.exec_driver_sql(read_sql("0027_site_output_preference.sql"))
            value = conn.execute(
                text("SELECT output_preference FROM sites WHERE id = :s"),
                {"s": before},
            ).scalar_one()
            tx.rollback()
    assert value == "rules"


def test_the_rls_check_still_passes(owner: Engine) -> None:
    with owner.connect() as conn:
        assert find_problems(conn) == []
