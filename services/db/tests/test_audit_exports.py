"""Migration 0022: audit export records, per tenant, found across tenants only by the scan."""

from __future__ import annotations

from collections.abc import Iterator

import pytest
from sqlalchemy import Engine, text

from mpa_db import tenant_transaction
from tests.factories import TenantGraph, build_tenant


@pytest.fixture(scope="module")
def tenants(app: Engine) -> Iterator[tuple[TenantGraph, TenantGraph]]:
    yield build_tenant(app, "export-a"), build_tenant(app, "export-b")


def test_records_are_per_tenant(
    app: Engine, tenants: tuple[TenantGraph, TenantGraph]
) -> None:
    a, b = tenants
    with tenant_transaction(app, a.tenant_id) as conn:
        conn.execute(
            text(
                "INSERT INTO audit_exports (tenant_id, month) VALUES (:t, '2026-11-01')"
                " ON CONFLICT (tenant_id, month) DO NOTHING"
            ),
            {"t": a.tenant_id},
        )
    with tenant_transaction(app, b.tenant_id) as conn:
        assert (
            conn.execute(text("SELECT count(*) FROM audit_exports")).scalar_one() == 0
        )
        with pytest.raises(Exception, match="row-level security"):
            conn.execute(
                text(
                    "INSERT INTO audit_exports (tenant_id, month)"
                    " VALUES (:t, '2026-10-01')"
                ),
                {"t": a.tenant_id},
            )


def test_month_must_be_the_first_day(
    app: Engine, tenants: tuple[TenantGraph, TenantGraph]
) -> None:
    a, _ = tenants
    with tenant_transaction(app, a.tenant_id) as conn:
        with pytest.raises(Exception, match="check"):
            conn.execute(
                text(
                    "INSERT INTO audit_exports (tenant_id, month)"
                    " VALUES (:t, '2026-11-15')"
                ),
                {"t": a.tenant_id},
            )


def test_the_scan_sees_every_tenant_and_only_reads(
    app: Engine, tenants: tuple[TenantGraph, TenantGraph]
) -> None:
    a, b = tenants
    with app.begin() as conn:
        assert conn.execute(text("SELECT count(*) FROM audit_log")).scalar_one() == 0
        conn.execute(text("SELECT set_config('app.audit_export_scan', 'on', true)"))
        seen = set(
            conn.execute(text("SELECT DISTINCT tenant_id FROM audit_log")).scalars()
        )
        assert {a.tenant_id, b.tenant_id} <= seen
        assert (
            conn.execute(
                text("SELECT count(*) FROM audit_exports WHERE tenant_id = :t"),
                {"t": a.tenant_id},
            ).scalar_one()
            == 1
        )
        # Reading is all the scan opens up: it cannot write a record for a tenant.
        with pytest.raises(Exception, match="row-level security"):
            conn.execute(
                text(
                    "INSERT INTO audit_exports (tenant_id, month)"
                    " VALUES (:t, '2026-09-01')"
                ),
                {"t": b.tenant_id},
            )
