"""Billing (migration 0012): the Stripe webhook provisions a tenant before anyone belongs to
it, finds it again by customer id, and the buyer claims it with their Checkout Session id.
"""

from __future__ import annotations

import uuid
from collections.abc import Iterator

import pytest
from sqlalchemy import Connection, Engine, text
from sqlalchemy.exc import DBAPIError

from mpa_db import tenant_transaction


def _provision(app: Engine, customer: str, claim: str) -> uuid.UUID:
    """What the pipeline Worker's webhook does: a new tenant id set as the context."""
    tenant_id = uuid.uuid4()
    with tenant_transaction(app, tenant_id) as conn:
        conn.execute(
            text(
                "INSERT INTO tenants (id, slug, name, plan, status)"
                " VALUES (:t, :slug, 'Bought', 'starter', 'active')"
            ),
            {"t": tenant_id, "slug": f"bought-{tenant_id.hex[:8]}"},
        )
        conn.execute(
            text(
                "INSERT INTO billing_accounts (tenant_id, stripe_customer_id,"
                " claim_token_sha256, allowance_pages)"
                " VALUES (:t, :c, sha256(convert_to(:claim, 'UTF8')), 1500)"
            ),
            {"t": tenant_id, "c": customer, "claim": claim},
        )
    return tenant_id


def _lookup(conn: Connection, setting: str, value: str) -> list[uuid.UUID]:
    conn.execute(text("SELECT set_config(:s, :v, true)"), {"s": setting, "v": value})
    return list(conn.execute(text("SELECT tenant_id FROM billing_accounts")).scalars())


@pytest.fixture()
def bought(app: Engine) -> Iterator[tuple[uuid.UUID, str, str]]:
    customer = f"cus_{uuid.uuid4().hex[:12]}"
    claim = f"cs_test_{uuid.uuid4().hex}"
    yield _provision(app, customer, claim), customer, claim


def test_the_plan_check_accepts_starter(bought: tuple[uuid.UUID, str, str]) -> None:
    assert bought[0]


def test_a_customer_id_finds_its_account_and_no_other(
    app: Engine, bought: tuple[uuid.UUID, str, str]
) -> None:
    tenant_id, customer, _ = bought
    _provision(app, f"cus_{uuid.uuid4().hex[:12]}", f"cs_test_{uuid.uuid4().hex}")
    with app.begin() as conn:
        assert _lookup(conn, "app.stripe_customer_id", customer) == [tenant_id]
    with app.begin() as conn:
        assert _lookup(conn, "app.stripe_customer_id", "cus_nobody") == []
    with app.begin() as conn:
        assert _lookup(conn, "app.stripe_customer_id", "") == []


def test_a_claim_token_finds_its_account_until_it_is_cleared(
    app: Engine, bought: tuple[uuid.UUID, str, str]
) -> None:
    tenant_id, _, claim = bought
    with app.begin() as conn:
        assert _lookup(conn, "app.claim_token", claim) == [tenant_id]
    with app.begin() as conn:
        assert _lookup(conn, "app.claim_token", claim + "x") == []
    with tenant_transaction(app, tenant_id) as conn:
        conn.execute(
            text(
                "UPDATE billing_accounts SET claim_token_sha256 = NULL,"
                " claimed_at = now()"
            )
        )
    with app.begin() as conn:
        assert _lookup(conn, "app.claim_token", claim) == []


def test_a_lookup_cannot_change_the_account(
    app: Engine, bought: tuple[uuid.UUID, str, str]
) -> None:
    _, customer, _ = bought
    with app.begin() as conn:
        conn.execute(
            text("SELECT set_config('app.stripe_customer_id', :c, true)"),
            {"c": customer},
        )
        updated = conn.execute(text("UPDATE billing_accounts SET status = 'canceled'"))
        assert updated.rowcount == 0


def test_usage_is_recorded_once_per_job(
    app: Engine, bought: tuple[uuid.UUID, str, str]
) -> None:
    tenant_id, _, _ = bought
    job_id = uuid.uuid4()
    insert = text(
        "INSERT INTO billing_usage (job_id, tenant_id, pages, overage_pages)"
        " VALUES (:j, :t, 10, 0) ON CONFLICT (job_id) DO NOTHING"
    )
    with tenant_transaction(app, tenant_id) as conn:
        assert conn.execute(insert, {"j": job_id, "t": tenant_id}).rowcount == 1
        assert conn.execute(insert, {"j": job_id, "t": tenant_id}).rowcount == 0


def test_auth_rw_may_only_clear_the_claim(owner: Engine) -> None:
    with owner.connect() as conn:
        grants = set(
            conn.execute(
                text(
                    "SELECT privilege_type || ':' || column_name"
                    " FROM information_schema.column_privileges"
                    " WHERE grantee = 'auth_rw' AND table_name = 'billing_accounts'"
                    " AND privilege_type = 'UPDATE'"
                )
            ).scalars()
        )
    assert grants == {"UPDATE:claim_token_sha256", "UPDATE:claimed_at"}


def test_negative_usage_is_refused(
    app: Engine, bought: tuple[uuid.UUID, str, str]
) -> None:
    tenant_id, _, _ = bought
    with pytest.raises(DBAPIError, match="check"):
        with tenant_transaction(app, tenant_id) as conn:
            conn.execute(
                text("UPDATE billing_accounts SET pages_used = -1"),
            )
