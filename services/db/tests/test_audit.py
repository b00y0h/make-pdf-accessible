"""Migration 0021: the audit log, written by triggers, readable per tenant, append-only."""

from __future__ import annotations

import uuid
from collections.abc import Iterator
from typing import Any

import pytest
from sqlalchemy import Engine, text
from sqlalchemy.exc import DBAPIError

from mpa_db import tenant_transaction
from tests.factories import TenantGraph, build_tenant


@pytest.fixture(scope="module")
def tenants(app: Engine) -> Iterator[tuple[TenantGraph, TenantGraph]]:
    yield build_tenant(app, "audit-a"), build_tenant(app, "audit-b")


def _rows(app: Engine, tenant_id: uuid.UUID, action: str) -> list[Any]:
    with tenant_transaction(app, tenant_id) as conn:
        return list(
            conn.execute(
                text(
                    "SELECT tenant_id, actor, action, target_id, before, after"
                    " FROM audit_log WHERE action = :a ORDER BY occurred_at"
                ),
                {"a": action},
            )
        )


def test_setup_is_recorded_with_the_signed_in_user_as_actor(
    app: Engine, tenants: tuple[TenantGraph, TenantGraph]
) -> None:
    a, _ = tenants
    [tenant] = _rows(app, a.tenant_id, "tenants.insert")
    assert tenant.actor == f"user:{a.user_id}"
    assert tenant.target_id == str(a.tenant_id)
    [member] = _rows(app, a.tenant_id, "memberships.insert")
    assert member.after["role"] == "owner"


def test_secrets_are_left_out_and_churn_is_not_recorded(
    app: Engine, tenants: tuple[TenantGraph, TenantGraph]
) -> None:
    a, _ = tenants
    [created] = _rows(app, a.tenant_id, "api_keys.insert")
    assert "key_hash" not in created.after
    assert created.after["prefix"]
    with tenant_transaction(app, a.tenant_id) as conn:
        conn.execute(text("UPDATE api_keys SET last_used_at = now()"))
    assert _rows(app, a.tenant_id, "api_keys.update") == []

    with tenant_transaction(app, a.tenant_id) as conn:
        conn.execute(text("SELECT set_config('app.actor', 'api_key:k1', true)"))
        conn.execute(text("UPDATE api_keys SET revoked_at = now()"))
    [revoked] = _rows(app, a.tenant_id, "api_keys.update")
    assert revoked.actor == "api_key:k1"
    assert revoked.before["revoked_at"] is None
    assert revoked.after["revoked_at"] is not None


def test_a_tenant_sees_only_its_own_entries(
    app: Engine, tenants: tuple[TenantGraph, TenantGraph]
) -> None:
    a, b = tenants
    for graph in (a, b):
        with tenant_transaction(app, graph.tenant_id) as conn:
            seen = set(
                conn.execute(text("SELECT DISTINCT tenant_id FROM audit_log")).scalars()
            )
        assert seen == {graph.tenant_id}
    with app.begin() as conn:
        assert conn.execute(text("SELECT count(*) FROM audit_log")).scalar_one() == 0


@pytest.mark.parametrize(
    "statement",
    [
        "INSERT INTO audit_log (tenant_id, actor, action, target_table)"
        " VALUES (:t, 'me', 'forged', 'x')",
        "UPDATE audit_log SET actor = 'someone else'",
        "DELETE FROM audit_log",
    ],
)
def test_serving_roles_cannot_write_the_log(
    app: Engine, tenants: tuple[TenantGraph, TenantGraph], statement: str
) -> None:
    a, _ = tenants
    with pytest.raises(DBAPIError, match="permission denied"):
        with tenant_transaction(app, a.tenant_id) as conn:
            conn.execute(text(statement), {"t": a.tenant_id})


def test_a_rolled_back_change_leaves_no_entry(
    app: Engine, tenants: tuple[TenantGraph, TenantGraph]
) -> None:
    a, _ = tenants
    with pytest.raises(RuntimeError):
        with tenant_transaction(app, a.tenant_id) as conn:
            conn.execute(text("UPDATE tenants SET name = 'Renamed'"))
            raise RuntimeError("abort")
    assert _rows(app, a.tenant_id, "tenants.update") == []
