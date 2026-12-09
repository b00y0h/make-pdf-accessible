"""Two-tenant isolation over every tenant-scoped table, connected as app_rw."""

from __future__ import annotations

import uuid
from collections.abc import Iterator

import pytest
from sqlalchemy import Engine, text
from sqlalchemy.exc import DBAPIError, IntegrityError, ProgrammingError

from mpa_db import resolve_api_key, tenant_transaction, user_memberships
from tests.factories import (
    APPEND_ONLY_TABLES,
    TENANT_TABLES,
    UPDATABLE_TABLES,
    TenantGraph,
    build_tenant,
    sha,
)


@pytest.fixture(scope="module")
def tenants(app: Engine) -> Iterator[tuple[TenantGraph, TenantGraph]]:
    yield build_tenant(app, "alpha"), build_tenant(app, "beta")


def _tenant_column(table: str) -> str:
    return "id" if table == "tenants" else "tenant_id"


def _visible_tenants(app: Engine, tenant_id: uuid.UUID, table: str) -> set[uuid.UUID]:
    col = _tenant_column(table)
    with tenant_transaction(app, tenant_id) as conn:
        return set(conn.execute(text(f"SELECT DISTINCT {col} FROM {table}")).scalars())


@pytest.mark.parametrize("table", TENANT_TABLES)
def test_each_tenant_sees_only_its_own_rows(
    app: Engine, tenants: tuple[TenantGraph, TenantGraph], table: str
) -> None:
    a, b = tenants
    assert _visible_tenants(app, a.tenant_id, table) == {a.tenant_id}
    assert _visible_tenants(app, b.tenant_id, table) == {b.tenant_id}


@pytest.mark.parametrize("table", (*TENANT_TABLES, "users", "user_identities"))
def test_no_context_sees_nothing(
    app: Engine, tenants: tuple[TenantGraph, TenantGraph], table: str
) -> None:
    with app.begin() as conn:
        assert conn.execute(text(f"SELECT count(*) FROM {table}")).scalar_one() == 0


@pytest.mark.parametrize("table", TENANT_TABLES)
def test_context_does_not_outlive_its_transaction(
    app: Engine, tenants: tuple[TenantGraph, TenantGraph], table: str
) -> None:
    a, _ = tenants
    with tenant_transaction(app, a.tenant_id) as conn:
        assert conn.execute(text(f"SELECT count(*) FROM {table}")).scalar_one() > 0
    # Same pooled server connection (pool_size=1), next transaction: nothing.
    with app.begin() as conn:
        assert conn.execute(text(f"SELECT count(*) FROM {table}")).scalar_one() == 0


@pytest.mark.parametrize("table", [t for t in UPDATABLE_TABLES if t != "tenants"])
def test_cannot_move_a_row_to_another_tenant(
    app: Engine, tenants: tuple[TenantGraph, TenantGraph], table: str
) -> None:
    a, b = tenants
    with pytest.raises(ProgrammingError, match="row-level security"):
        with tenant_transaction(app, a.tenant_id) as conn:
            conn.execute(text(f"UPDATE {table} SET tenant_id = :b"), {"b": b.tenant_id})


@pytest.mark.parametrize("table", UPDATABLE_TABLES)
def test_cannot_update_or_delete_another_tenants_rows(
    app: Engine, tenants: tuple[TenantGraph, TenantGraph], table: str
) -> None:
    a, b = tenants
    col = _tenant_column(table)
    with tenant_transaction(app, a.tenant_id) as conn:
        updated = conn.execute(
            text(f"UPDATE {table} SET {col} = {col} WHERE {col} = :b"),
            {"b": b.tenant_id},
        )
        assert updated.rowcount == 0
        if table != "tenants":  # app_rw has no DELETE on tenants
            deleted = conn.execute(
                text(f"DELETE FROM {table} WHERE {col} = :b"), {"b": b.tenant_id}
            )
            assert deleted.rowcount == 0
    assert _visible_tenants(app, b.tenant_id, table) == {b.tenant_id}


@pytest.mark.parametrize("table", APPEND_ONLY_TABLES)
@pytest.mark.parametrize(
    "statement", ["UPDATE {t} SET tenant_id = tenant_id", "DELETE FROM {t}"]
)
def test_append_only_tables_refuse_update_and_delete(
    app: Engine, tenants: tuple[TenantGraph, TenantGraph], table: str, statement: str
) -> None:
    a, _ = tenants
    with pytest.raises(ProgrammingError, match="permission denied"):
        with tenant_transaction(app, a.tenant_id) as conn:
            conn.execute(text(statement.format(t=table)))


def test_cannot_insert_into_another_tenant(
    app: Engine, tenants: tuple[TenantGraph, TenantGraph]
) -> None:
    a, b = tenants
    with pytest.raises(ProgrammingError, match="row-level security"):
        with tenant_transaction(app, a.tenant_id) as conn:
            conn.execute(
                text("INSERT INTO documents (tenant_id, sha256) VALUES (:b, :sha)"),
                {"b": b.tenant_id, "sha": sha("smuggled")},
            )


def test_cannot_reference_another_tenants_document(
    app: Engine, tenants: tuple[TenantGraph, TenantGraph]
) -> None:
    a, b = tenants
    with pytest.raises(IntegrityError, match="foreign key"):
        with tenant_transaction(app, a.tenant_id) as conn:
            conn.execute(
                text(
                    "INSERT INTO jobs (tenant_id, document_id, profile, source_sha256,"
                    " recipe, cache_key) VALUES (:a, :doc, 'pdf_ua1_standard', :s,"
                    " :s, 'x')"
                ),
                {"a": a.tenant_id, "doc": b.document_id, "s": sha("x")},
            )


def test_writes_without_context_fail(
    app: Engine, tenants: tuple[TenantGraph, TenantGraph]
) -> None:
    a, _ = tenants
    with pytest.raises(ProgrammingError, match="row-level security"):
        with app.begin() as conn:
            conn.execute(
                text("INSERT INTO documents (tenant_id, sha256) VALUES (:a, :sha)"),
                {"a": a.tenant_id, "sha": sha("no-context")},
            )


def test_tenant_id_must_be_a_uuid(app: Engine) -> None:
    with pytest.raises(ValueError):
        with tenant_transaction(app, "alpha"):
            pass


def test_api_key_resolves_to_its_tenant(
    app: Engine, tenants: tuple[TenantGraph, TenantGraph]
) -> None:
    a, b = tenants
    match = resolve_api_key(app, a.api_key)
    assert match is not None and match.tenant_id == a.tenant_id
    assert match.scopes == ("jobs:read",)
    assert resolve_api_key(app, b.api_key).tenant_id == b.tenant_id  # type: ignore[union-attr]
    assert resolve_api_key(app, "mpa_test_unknown") is None


def test_revoked_and_expired_keys_do_not_resolve(
    app: Engine, tenants: tuple[TenantGraph, TenantGraph]
) -> None:
    a, _ = tenants
    revoked, expired = f"revoked-{uuid.uuid4()}", f"expired-{uuid.uuid4()}"
    from mpa_db import hash_api_key

    with tenant_transaction(app, a.tenant_id) as conn:
        conn.execute(
            text(
                "INSERT INTO api_keys (tenant_id, name, key_hash, prefix, revoked_at)"
                " VALUES (:t, 'r', :h, 'r', now())"
            ),
            {"t": a.tenant_id, "h": hash_api_key(revoked)},
        )
        conn.execute(
            text(
                "INSERT INTO api_keys (tenant_id, name, key_hash, prefix, expires_at)"
                " VALUES (:t, 'e', :h, 'e', now() - interval '1 minute')"
            ),
            {"t": a.tenant_id, "h": hash_api_key(expired)},
        )
    assert resolve_api_key(app, revoked) is None
    assert resolve_api_key(app, expired) is None


def test_key_lookup_does_not_list_other_keys(
    app: Engine, tenants: tuple[TenantGraph, TenantGraph]
) -> None:
    a, _ = tenants
    from mpa_db import hash_api_key

    with app.begin() as conn:
        conn.execute(
            text("SELECT set_config('app.api_key_hash', :h, true)"),
            {"h": hash_api_key(a.api_key)},
        )
        assert conn.execute(text("SELECT count(*) FROM api_keys")).scalar_one() == 1


def test_user_sees_only_their_memberships(
    app: Engine, tenants: tuple[TenantGraph, TenantGraph]
) -> None:
    a, b = tenants
    assert user_memberships(app, a.user_id) == [(a.tenant_id, "owner")]
    assert user_memberships(app, b.user_id) == [(b.tenant_id, "owner")]


def test_tenant_sees_only_its_members(
    app: Engine, tenants: tuple[TenantGraph, TenantGraph]
) -> None:
    a, _ = tenants
    with tenant_transaction(app, a.tenant_id) as conn:
        users = set(conn.execute(text("SELECT id FROM users")).scalars())
    assert users == {a.user_id}


def test_retention_can_only_increase(
    app: Engine, tenants: tuple[TenantGraph, TenantGraph]
) -> None:
    a, _ = tenants
    with tenant_transaction(app, a.tenant_id) as conn:
        conn.execute(text("UPDATE tenants SET evidence_retention_years = 5"))
    with pytest.raises(IntegrityError, match="can only increase"):
        with tenant_transaction(app, a.tenant_id) as conn:
            conn.execute(text("UPDATE tenants SET evidence_retention_years = 2"))


@pytest.mark.parametrize(
    "statement",
    [
        "TRUNCATE documents",
        "CREATE TABLE sneaky (id int)",
        "ALTER TABLE documents DISABLE ROW LEVEL SECURITY",
        "DROP POLICY tenant_isolation ON documents",
        "SET ROLE migrator",
        "DELETE FROM tenants",
    ],
)
def test_app_role_cannot_escape(app: Engine, statement: str) -> None:
    with pytest.raises(DBAPIError):
        with app.begin() as conn:
            conn.execute(text(statement))


def test_retention_extension_requests_stay_in_their_tenant(
    app: Engine, tenants: tuple[TenantGraph, TenantGraph]
) -> None:
    """Migration 0020: one open request per tenant, visible across tenants only to the
    hourly sweep's lookup, and only while pending."""
    a, b = tenants
    upsert = text(
        "INSERT INTO retention_extensions (tenant_id, years) VALUES (:t, :y)"
        " ON CONFLICT (tenant_id) WHERE status = 'pending'"
        " DO UPDATE SET years = GREATEST(retention_extensions.years, EXCLUDED.years)"
    )
    with tenant_transaction(app, a.tenant_id) as conn:
        conn.execute(upsert, {"t": a.tenant_id, "y": 5})
        conn.execute(upsert, {"t": a.tenant_id, "y": 6})
        assert conn.execute(
            text("SELECT years FROM retention_extensions")
        ).scalars().all() == [6]
    with pytest.raises(DBAPIError, match="row-level security"):
        with tenant_transaction(app, b.tenant_id) as conn:
            conn.execute(upsert, {"t": a.tenant_id, "y": 7})
    with tenant_transaction(app, b.tenant_id) as conn:
        assert (
            conn.execute(text("SELECT count(*) FROM retention_extensions")).scalar_one()
            == 0
        )

    def pending() -> list[uuid.UUID]:
        with app.begin() as conn:
            conn.execute(text("SELECT set_config('app.pending_retention', 'on', true)"))
            return list(
                conn.execute(
                    text("SELECT tenant_id FROM retention_extensions")
                ).scalars()
            )

    assert pending() == [a.tenant_id]
    with tenant_transaction(app, a.tenant_id) as conn:
        conn.execute(text("UPDATE retention_extensions SET status = 'done'"))
    assert pending() == []
