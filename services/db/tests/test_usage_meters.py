"""Migration 0030: usage meters per job, stage and meter, and the operators' read."""

from __future__ import annotations

from collections.abc import Iterator

import pytest
from sqlalchemy import Engine, text
from sqlalchemy.exc import IntegrityError

from mpa_db import tenant_transaction
from tests.factories import TenantGraph, build_tenant

UPSERT = (
    "INSERT INTO usage_meters (tenant_id, job_id, stage, meter, model, quantity)"
    " VALUES (:t, :j, :stage, :meter, :model, :q)"
    " ON CONFLICT (job_id, stage, meter, model)"
    " DO UPDATE SET quantity = usage_meters.quantity + EXCLUDED.quantity,"
    " updated_at = now()"
)


@pytest.fixture(scope="module")
def tenant(app: Engine) -> Iterator[TenantGraph]:
    yield build_tenant(app, "usage")


def test_meters_add_up_per_model(app: Engine, tenant: TenantGraph) -> None:
    with tenant_transaction(app, tenant.tenant_id) as conn:
        for q in (120, 80):
            conn.execute(
                text(UPSERT),
                {
                    "t": tenant.tenant_id,
                    "j": tenant.job_id,
                    "stage": "describe",
                    "meter": "input_tokens",
                    "model": "us.anthropic.claude-opus-5-5",
                    "q": q,
                },
            )
        total = conn.execute(
            text(
                "SELECT quantity FROM usage_meters"
                " WHERE stage = 'describe' AND meter = 'input_tokens'"
            )
        ).scalar_one()
    assert total == 200


@pytest.mark.parametrize(
    ("stage", "meter", "q"),
    [("tag", "dollars", 1), ("Tag Pages", "pages", 1), ("tag", "pages", -1)],
)
def test_bad_rows_are_refused(
    app: Engine, tenant: TenantGraph, stage: str, meter: str, q: int
) -> None:
    with pytest.raises(IntegrityError):
        with tenant_transaction(app, tenant.tenant_id) as conn:
            conn.execute(
                text(UPSERT),
                {
                    "t": tenant.tenant_id,
                    "j": tenant.job_id,
                    "stage": stage,
                    "meter": meter,
                    "model": "",
                    "q": q,
                },
            )


def test_app_rw_gains_nothing_from_the_operator_flag(
    app: Engine, tenant: TenantGraph
) -> None:
    with app.begin() as conn:
        conn.execute(text("SELECT set_config('app.platform_admin', 'on', true)"))
        for table in ("usage_meters", "jobs", "documents"):
            assert conn.execute(text(f"SELECT count(*) FROM {table}")).scalar() == 0
