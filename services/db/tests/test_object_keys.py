"""Migration 0023: wrapped data keys, per tenant, under the tenant's own prefixes only."""

from __future__ import annotations

from collections.abc import Iterator

import pytest
from sqlalchemy import Engine, text

from mpa_db import tenant_transaction
from tests.factories import TenantGraph, build_tenant

INSERT = (
    "INSERT INTO object_keys (tenant_id, prefix, key_arn, wrapped_key)"
    " VALUES (:t, :p, 'arn:aws:kms:us-east-1:1:key/k', '\\x01'::bytea)"
)


@pytest.fixture(scope="module")
def tenants(app: Engine) -> Iterator[tuple[TenantGraph, TenantGraph]]:
    yield build_tenant(app, "keys-a"), build_tenant(app, "keys-b")


def test_keys_are_per_tenant(
    app: Engine, tenants: tuple[TenantGraph, TenantGraph]
) -> None:
    a, b = tenants
    with tenant_transaction(app, a.tenant_id) as conn:
        conn.execute(
            text(INSERT), {"t": a.tenant_id, "p": f"{a.tenant_id}/originals/x.pdf"}
        )
    with tenant_transaction(app, b.tenant_id) as conn:
        assert conn.execute(text("SELECT count(*) FROM object_keys")).scalar_one() == 0
        with pytest.raises(Exception, match="row-level security"):
            conn.execute(
                text(INSERT), {"t": a.tenant_id, "p": f"{a.tenant_id}/originals/y.pdf"}
            )


def test_a_prefix_must_be_the_tenants_own(
    app: Engine, tenants: tuple[TenantGraph, TenantGraph]
) -> None:
    a, b = tenants
    with tenant_transaction(app, a.tenant_id) as conn:
        with pytest.raises(Exception, match="check"):
            conn.execute(
                text(INSERT), {"t": a.tenant_id, "p": f"{b.tenant_id}/originals/x.pdf"}
            )


def test_keys_are_never_replaced(
    app: Engine, tenants: tuple[TenantGraph, TenantGraph]
) -> None:
    a, _ = tenants
    with tenant_transaction(app, a.tenant_id) as conn:
        with pytest.raises(Exception, match="permission denied"):
            conn.execute(text("UPDATE object_keys SET wrapped_key = '\\x02'::bytea"))


def test_only_old_page_keys_expire_across_tenants(
    app: Engine, owner: Engine, tenants: tuple[TenantGraph, TenantGraph]
) -> None:
    a, b = tenants
    old_page = f"{b.tenant_id}/pages/{a.tenant_id}/"
    new_page = f"{b.tenant_id}/pages/{b.tenant_id}/"
    old_original = f"{b.tenant_id}/originals/old.pdf"
    with tenant_transaction(app, b.tenant_id) as conn:
        for prefix in (old_page, new_page, old_original):
            conn.execute(text(INSERT), {"t": b.tenant_id, "p": prefix})
    with tenant_transaction(owner, b.tenant_id) as conn:
        conn.execute(
            text(
                "UPDATE object_keys SET created_at = now() - interval '9 days'"
                " WHERE prefix IN (:a, :b)"
            ),
            {"a": old_page, "b": old_original},
        )
    with app.begin() as conn:
        conn.execute(text("SELECT set_config('app.object_key_expiry', 'on', true)"))
        gone = conn.execute(text("DELETE FROM object_keys RETURNING prefix")).scalars()
        assert list(gone) == [old_page]
    with tenant_transaction(app, b.tenant_id) as conn:
        left = set(conn.execute(text("SELECT prefix FROM object_keys")).scalars())
        assert {new_page, old_original} <= left and old_page not in left
