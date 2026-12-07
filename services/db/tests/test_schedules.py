"""Scheduled re-crawls (migration 0008): the hourly cron sees due sites, and only those,
before any tenant is known."""

from __future__ import annotations

import uuid
from collections.abc import Iterator

import pytest
from sqlalchemy import Engine, text
from sqlalchemy.exc import IntegrityError

from mpa_db import tenant_transaction
from tests.factories import TenantGraph, build_tenant


@pytest.fixture(scope="module")
def tenant(app: Engine) -> Iterator[TenantGraph]:
    yield build_tenant(app, "team")


def _site(
    app: Engine,
    tenant_id: uuid.UUID,
    *,
    schedule: str | None,
    due_in: str | None,
    status: str = "active",
) -> uuid.UUID:
    with tenant_transaction(app, tenant_id) as conn:
        site_id: uuid.UUID = conn.execute(
            text(
                "INSERT INTO sites (tenant_id, base_url, schedule, status, next_crawl_at)"
                " VALUES (:t, :url, :schedule, :status,"
                " now() + CAST(:due_in AS interval)) RETURNING id"
            ),
            {
                "t": tenant_id,
                "url": f"https://{uuid.uuid4().hex[:10]}.example.edu",
                "schedule": schedule,
                "status": status,
                "due_in": due_in,
            },
        ).scalar_one()
    return site_id


def _due(app: Engine, setting: str | None = "on") -> set[uuid.UUID]:
    with app.begin() as conn:
        if setting is not None:
            conn.execute(
                text("SELECT set_config('app.due_sites', :v, true)"), {"v": setting}
            )
        return set(conn.execute(text("SELECT id FROM sites")).scalars())


def test_the_cron_sees_only_due_active_scheduled_sites(
    app: Engine, tenant: TenantGraph
) -> None:
    due = _site(app, tenant.tenant_id, schedule="daily", due_in="-1 minute")
    later = _site(app, tenant.tenant_id, schedule="weekly", due_in="1 day")
    paused = _site(
        app, tenant.tenant_id, schedule="daily", due_in="-1 hour", status="paused"
    )
    manual = _site(app, tenant.tenant_id, schedule=None, due_in=None)
    seen = _due(app)
    assert due in seen
    assert not {later, paused, manual} & seen


def test_without_the_setting_no_site_is_visible(
    app: Engine, tenant: TenantGraph
) -> None:
    _site(app, tenant.tenant_id, schedule="monthly", due_in="-1 day")
    assert _due(app, None) == set()
    assert _due(app, "off") == set()


def test_the_cron_cannot_change_a_site_it_can_see(
    app: Engine, tenant: TenantGraph
) -> None:
    due = _site(app, tenant.tenant_id, schedule="daily", due_in="-1 minute")
    with app.begin() as conn:
        conn.execute(text("SELECT set_config('app.due_sites', 'on', true)"))
        updated = conn.execute(
            text("UPDATE sites SET status = 'paused' WHERE id = :id"), {"id": due}
        )
        assert updated.rowcount == 0


def test_a_schedule_is_daily_weekly_or_monthly(
    app: Engine, tenant: TenantGraph
) -> None:
    with pytest.raises(IntegrityError, match="sites_schedule_check"):
        _site(app, tenant.tenant_id, schedule="0 3 * * *", due_in="1 day")
