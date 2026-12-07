"""Frontier purge (migration 0010): the hourly cron deletes expired frontier rows of
finished crawls, and sees nothing else, before any tenant is known."""

from __future__ import annotations

import hashlib
import uuid
from collections.abc import Iterator

import pytest
from sqlalchemy import Engine, text

from mpa_db import tenant_transaction
from tests.factories import TenantGraph, build_tenant


@pytest.fixture(scope="module")
def tenant(app: Engine) -> Iterator[TenantGraph]:
    yield build_tenant(app, "team")


def _crawl(app: Engine, tenant_id: uuid.UUID, status: str) -> uuid.UUID:
    with tenant_transaction(app, tenant_id) as conn:
        site_id = conn.execute(
            text(
                "INSERT INTO sites (tenant_id, base_url) VALUES (:t, :u) RETURNING id"
            ),
            {"t": tenant_id, "u": f"https://{uuid.uuid4().hex[:10]}.example.edu"},
        ).scalar_one()
        crawl_id: uuid.UUID = conn.execute(
            text(
                "INSERT INTO crawls (tenant_id, site_id, status) VALUES (:t, :s, :st)"
                " RETURNING id"
            ),
            {"t": tenant_id, "s": site_id, "st": status},
        ).scalar_one()
    return crawl_id


def _row(app: Engine, tenant_id: uuid.UUID, crawl_id: uuid.UUID, age: str) -> str:
    url = f"https://example.edu/{uuid.uuid4().hex}.pdf"
    with tenant_transaction(app, tenant_id) as conn:
        conn.execute(
            text(
                "INSERT INTO crawl_frontier (tenant_id, crawl_id, url_hash, url,"
                " expires_at) VALUES (:t, :c, :h, :u,"
                " now() + interval '7 days' - CAST(:age AS interval))"
            ),
            {
                "t": tenant_id,
                "c": crawl_id,
                "h": hashlib.sha256(url.encode()).digest(),
                "u": url,
                "age": age,
            },
        )
    return url


def _remaining(app: Engine, tenant_id: uuid.UUID) -> set[str]:
    with tenant_transaction(app, tenant_id) as conn:
        return set(conn.execute(text("SELECT url FROM crawl_frontier")).scalars())


def _purge(app: Engine, setting: str | None = "on") -> int:
    with app.begin() as conn:
        if setting is not None:
            conn.execute(
                text("SELECT set_config('app.purge_frontier', :v, true)"),
                {"v": setting},
            )
        return conn.execute(text("DELETE FROM crawl_frontier")).rowcount


def test_the_cron_deletes_only_expired_rows_of_finished_crawls(
    app: Engine, tenant: TenantGraph
) -> None:
    t = tenant.tenant_id
    done = _crawl(app, t, "completed")
    cancelled = _crawl(app, t, "cancelled")
    running = _crawl(app, t, "running")
    old_done = _row(app, t, done, "8 days")
    old_cancelled = _row(app, t, cancelled, "8 days")
    fresh_done = _row(app, t, done, "1 day")
    old_running = _row(app, t, running, "30 days")

    assert _purge(app) >= 2
    left = _remaining(app, t)
    assert not {old_done, old_cancelled} & left
    assert {fresh_done, old_running} <= left


def test_without_the_setting_nothing_is_deleted(
    app: Engine, tenant: TenantGraph
) -> None:
    t = tenant.tenant_id
    old = _row(app, t, _crawl(app, t, "failed"), "8 days")
    assert _purge(app, None) == 0
    assert _purge(app, "off") == 0
    assert old in _remaining(app, t)


def test_the_cron_sees_only_finished_crawls_and_cannot_change_them(
    app: Engine, tenant: TenantGraph
) -> None:
    t = tenant.tenant_id
    done = _crawl(app, t, "completed")
    queued = _crawl(app, t, "queued")
    with app.begin() as conn:
        conn.execute(text("SELECT set_config('app.purge_frontier', 'on', true)"))
        seen = set(conn.execute(text("SELECT id FROM crawls")).scalars())
        changed = conn.execute(
            text("UPDATE crawls SET status = 'failed' WHERE id = :id"), {"id": done}
        ).rowcount
    assert done in seen and queued not in seen
    assert changed == 0


def test_the_workers_batched_delete_works_under_the_policies(
    app: Engine, tenant: TenantGraph
) -> None:
    """The statement in workers/pipeline/src/schedules.ts purgeFrontier."""
    t = tenant.tenant_id
    done = _crawl(app, t, "completed")
    old = [_row(app, t, done, "9 days") for _ in range(3)]
    with app.begin() as conn:
        conn.execute(text("SELECT set_config('app.purge_frontier', 'on', true)"))
        n = conn.execute(
            text(
                "WITH gone AS (DELETE FROM crawl_frontier WHERE ctid IN ("
                " SELECT ctid FROM crawl_frontier WHERE expires_at <= now() LIMIT 100)"
                " RETURNING 1) SELECT count(*)::int AS n FROM gone"
            )
        ).scalar_one()
    assert n >= 3
    assert not set(old) & _remaining(app, t)
