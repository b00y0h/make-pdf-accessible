"""The crawl Workflow's batches against Postgres: frontier, sink, counts, removal.

Uses the throwaway database from services/db/tests (``MPA_DB_TEST_URL``); skips
without Postgres unless ``MPA_DB_REQUIRE_DATABASE=1``.
"""

from __future__ import annotations

import importlib.util
import sys
import uuid
from collections.abc import Iterator
from pathlib import Path
from typing import Any

import pytest

pytest.importorskip("mpa_db")

from fixture_site import EXTERNAL, build_site, serve  # noqa: E402
from sqlalchemy import Engine, text  # noqa: E402

DB_TESTS = Path(__file__).resolve().parents[2] / "db" / "tests"
sys.path.insert(0, str(DB_TESTS))


def _load(name: str, path: Path) -> Any:
    spec = importlib.util.spec_from_file_location(name, path)
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


_db = _load("mpa_db_test_fixtures", DB_TESTS / "conftest.py")
database = _db.database
app = _db.app


@pytest.fixture
def tenant(app: Engine) -> Any:
    from factories import build_tenant

    return build_tenant(app, f"crawl{uuid.uuid4().hex[:6]}")


def _new_crawl(
    app: Engine, tenant_id: uuid.UUID, base: str
) -> tuple[uuid.UUID, uuid.UUID]:
    from mpa_db import tenant_transaction

    with tenant_transaction(app, tenant_id) as conn:
        site = conn.execute(
            text(
                "INSERT INTO sites (tenant_id, base_url, crawl_config) VALUES"
                " (app_current_tenant_id(), :b, '{\"rps\": 4}')"
                " ON CONFLICT (tenant_id, base_url) DO UPDATE SET status = 'active'"
                " RETURNING id"
            ),
            {"b": base},
        ).scalar_one()
        crawl = conn.execute(
            text(
                "INSERT INTO crawls (tenant_id, site_id) VALUES"
                " (app_current_tenant_id(), :s) RETURNING id"
            ),
            {"s": site},
        ).scalar_one()
    return site, crawl


def _fast_clock() -> Any:
    from mpa_crawler.crawler import HostClock

    return HostClock(0.0)


def _run(app: Engine, tenant_id: uuid.UUID, crawl: uuid.UUID) -> Any:
    from mpa_crawler.pgsink import run_batch

    for _ in range(50):
        result = run_batch(app, tenant_id, crawl, budget=60, clock=_fast_clock())
        if result.status != "running":
            return result
    raise AssertionError("crawl did not finish")


@pytest.fixture
def site_server() -> Iterator[Any]:
    with serve(build_site()) as site:
        yield site


def test_batches_fill_the_inventory(app: Engine, tenant: Any, site_server: Any) -> None:
    from mpa_db import tenant_transaction

    site_id, crawl = _new_crawl(app, tenant.tenant_id, site_server.base)
    assert _run(app, tenant.tenant_id, crawl).status == "completed"

    with tenant_transaction(app, tenant.tenant_id) as conn:
        items = conn.execute(
            text(
                "SELECT url, source_flags, alternate_urls, inbound_page_count,"
                " (SELECT count(*) FROM inventory_links l WHERE l.inventory_item_id = i.id)"
                " AS links, sha256 FROM inventory_items i WHERE site_id = :s"
            ),
            {"s": site_id},
        ).all()
        stats = (
            conn.execute(text("SELECT * FROM crawls WHERE id = :c"), {"c": crawl})
            .mappings()
            .one()
        )
    internal = [i for i in items if "external" not in i.source_flags]
    external = [i for i in items if "external" in i.source_flags]
    assert len(internal) == 50
    assert [e.url for e in external] == [EXTERNAL] and external[0].sha256 is None
    doc1 = next(i for i in internal if i.url.endswith("/files/doc1.pdf"))
    assert doc1.alternate_urls == [f"{site_server.base}/files/copy-of-doc1.pdf"]
    orphans = {i.url.rsplit("/", 1)[1] for i in internal if i.links == 0}
    assert orphans == {"doc47.pdf", "doc48.pdf", "doc49.pdf"}
    query = next(i for i in internal if i.url.endswith("/download?id=45"))
    assert query.links == 2
    # the count shown and sorted on matches the links recorded
    assert all(i.inbound_page_count == i.links for i in items)
    assert (stats["status"], stats["pdfs_new"], stats["pdfs_removed"]) == (
        "completed",
        50,
        0,
    )
    assert stats["finished_at"] is not None


def test_recrawl_finds_changed_and_removed(
    app: Engine, tenant: Any, site_server: Any
) -> None:
    from mpa_db import tenant_transaction

    _, first = _new_crawl(app, tenant.tenant_id, site_server.base)
    _run(app, tenant.tenant_id, first)

    del site_server.files["/files/doc0.pdf"]
    site_server.files["/files/doc5.pdf"] = (
        "application/pdf",
        site_server.pdf_bytes(99),
    )
    _, second = _new_crawl(app, tenant.tenant_id, site_server.base)
    _run(app, tenant.tenant_id, second)

    with tenant_transaction(app, tenant.tenant_id) as conn:
        stats = conn.execute(
            text(
                "SELECT pdfs_new, pdfs_changed, pdfs_removed FROM crawls WHERE id = :c"
            ),
            {"c": second},
        ).one()
    assert tuple(stats) == (0, 1, 1)


def test_cancel_stops_the_next_batch(
    app: Engine, tenant: Any, site_server: Any
) -> None:
    from mpa_db import tenant_transaction

    from mpa_crawler.pgsink import run_batch

    _, crawl = _new_crawl(app, tenant.tenant_id, site_server.base)
    assert (
        run_batch(app, tenant.tenant_id, crawl, budget=10, clock=_fast_clock()).status
        == "running"
    )
    with tenant_transaction(app, tenant.tenant_id) as conn:
        conn.execute(
            text("UPDATE crawls SET status = 'cancelled' WHERE id = :c"), {"c": crawl}
        )
    assert (
        run_batch(app, tenant.tenant_id, crawl, clock=_fast_clock()).status
        == "cancelled"
    )


def test_plan_cap_stops_the_crawl_without_removing_items(
    app: Engine, tenant: Any, site_server: Any
) -> None:
    from mpa_db import tenant_transaction

    from mpa_crawler.pgsink import run_batch

    site, first = _new_crawl(app, tenant.tenant_id, site_server.base)
    assert _run(app, tenant.tenant_id, first).status == "completed"
    _, second = _new_crawl(app, tenant.tenant_id, site_server.base)
    result = run_batch(
        app, tenant.tenant_id, second, budget=50, max_pages=5, clock=_fast_clock()
    )
    assert result.status == "completed"
    assert result.stats["capped"] is True
    assert result.stats["pages_fetched"] == 5
    with tenant_transaction(app, tenant.tenant_id) as conn:
        removed = conn.execute(
            text(
                "SELECT count(*) FROM inventory_items"
                " WHERE site_id = :s AND removed_at IS NOT NULL"
            ),
            {"s": site},
        ).scalar_one()
    assert removed == 0


def test_another_tenant_cannot_run_it(
    app: Engine, tenant: Any, site_server: Any
) -> None:
    from factories import build_tenant

    from mpa_crawler.pgsink import run_batch

    _, crawl = _new_crawl(app, tenant.tenant_id, site_server.base)
    other = build_tenant(app, f"other{uuid.uuid4().hex[:6]}")
    with pytest.raises(LookupError):
        run_batch(app, other.tenant_id, crawl)


# -- triage after a crawl (POST /triage-batch) --------------------------------


def _triage_all(app: Engine, tenant_id: uuid.UUID, crawl: uuid.UUID) -> dict[str, int]:
    from mpa_crawler.server import handle_triage

    totals = {"items": 0, "decided": 0, "unchanged": 0, "kept_staff": 0, "calls": 0}
    after = None
    while True:
        body: dict[str, Any] = {
            "tenant_id": str(tenant_id),
            "crawl_id": str(crawl),
            "limit": 20,
        }
        if after:
            body["after"] = after
        code, page = handle_triage(body)
        assert code == 200, page
        totals["calls"] += 1
        for key in ("items", "decided", "unchanged", "kept_staff"):
            totals[key] += page[key]
        after = page["next_after"]
        if after is None:
            return totals


@pytest.fixture
def server_engine(app: Engine, monkeypatch: pytest.MonkeyPatch) -> Engine:
    from mpa_crawler import server

    monkeypatch.setattr(server, "_engine", lambda: app)
    return app


def test_triage_after_a_crawl(  # rules rows, staff kept, no repeats
    server_engine: Engine, tenant: Any, site_server: Any
) -> None:
    from mpa_db import tenant_transaction

    app = server_engine
    site, crawl = _new_crawl(app, tenant.tenant_id, site_server.base)
    assert _run(app, tenant.tenant_id, crawl).status == "completed"
    with tenant_transaction(app, tenant.tenant_id) as conn:
        live = conn.execute(
            text(
                "SELECT count(*) FROM inventory_items"
                " WHERE site_id = :s AND removed_at IS NULL"
            ),
            {"s": site},
        ).scalar_one()

    with tenant_transaction(app, tenant.tenant_id) as conn:
        # as a crawl made before the crawler kept the count left it
        conn.execute(
            text(
                "UPDATE inventory_items SET inbound_page_count = 0 WHERE site_id = :s"
            ),
            {"s": site},
        )
    first = _triage_all(app, tenant.tenant_id, crawl)
    assert first["items"] == live and first["decided"] == live
    with tenant_transaction(app, tenant.tenant_id) as conn:
        stale = conn.execute(
            text(
                "SELECT count(*) FROM inventory_items i WHERE site_id = :s"
                " AND inbound_page_count <> (SELECT count(*) FROM inventory_links l"
                " WHERE l.inventory_item_id = i.id)"
            ),
            {"s": site},
        ).scalar_one()
    assert stale == 0  # triage repaired the counts
    assert first["calls"] > 1  # paged by id

    with tenant_transaction(app, tenant.tenant_id) as conn:
        undecided = conn.execute(
            text(
                "SELECT count(*) FROM inventory_items"
                " WHERE site_id = :s AND decision IS NULL"
            ),
            {"s": site},
        ).scalar_one()
        assert undecided == 0
        external = conn.execute(
            text(
                "SELECT decision FROM inventory_items"
                " WHERE site_id = :s AND 'external' = ANY(source_flags) LIMIT 1"
            ),
            {"s": site},
        ).scalar_one()
        assert external == "exempt_third_party"
        # a person overrides one item
        item = conn.execute(
            text(
                "SELECT id FROM inventory_items WHERE site_id = :s"
                " AND NOT ('external' = ANY(source_flags)) ORDER BY id LIMIT 1"
            ),
            {"s": site},
        ).scalar_one()
        conn.execute(
            text(
                "INSERT INTO triage_decisions (tenant_id, inventory_item_id, decision,"
                " rule_id, rationale, decided_by, decided_by_user)"
                " VALUES (app_current_tenant_id(), :i, 'keep_as_is', 'STAFF',"
                " 'Owner says keep', 'staff', :u)"
            ),
            {"i": item, "u": tenant.user_id},
        )
        conn.execute(
            text("UPDATE inventory_items SET decision = 'keep_as_is' WHERE id = :i"),
            {"i": item},
        )

    # nothing changed: no new rows, and the staff decision stands
    second = _triage_all(app, tenant.tenant_id, crawl)
    assert second["decided"] == 0
    assert second["kept_staff"] == 1
    assert second["unchanged"] == live - 1
    with tenant_transaction(app, tenant.tenant_id) as conn:
        assert (
            conn.execute(
                text("SELECT decision FROM inventory_items WHERE id = :i"), {"i": item}
            ).scalar_one()
            == "keep_as_is"
        )
        rows = conn.execute(
            text(
                "SELECT count(*) FROM triage_decisions d JOIN inventory_items i"
                " ON i.id = d.inventory_item_id WHERE i.site_id = :s"
            ),
            {"s": site},
        ).scalar_one()
    assert rows == live + 1


def test_triage_refuses_another_tenants_crawl(
    server_engine: Engine, tenant: Any, site_server: Any
) -> None:
    from factories import build_tenant

    from mpa_crawler.server import handle_triage

    _, crawl = _new_crawl(server_engine, tenant.tenant_id, site_server.base)
    other = build_tenant(server_engine, f"tri{uuid.uuid4().hex[:6]}")
    code, body = handle_triage(
        {"tenant_id": str(other.tenant_id), "crawl_id": str(crawl)}
    )
    assert code == 404, body


def test_triage_by_site_after_an_import(
    server_engine: Engine, tenant: Any, site_server: Any
) -> None:
    from factories import build_tenant

    from mpa_crawler.server import BadRequest, handle_triage

    site, _ = _new_crawl(server_engine, tenant.tenant_id, site_server.base)
    code, page = handle_triage(
        {"tenant_id": str(tenant.tenant_id), "site_id": str(site), "limit": 50}
    )
    assert code == 200, page
    assert {"items", "decided", "next_after"} <= page.keys()

    other = build_tenant(server_engine, f"tri{uuid.uuid4().hex[:6]}")
    code, body = handle_triage(
        {"tenant_id": str(other.tenant_id), "site_id": str(site)}
    )
    assert code == 404 and body["error_code"] == "SITE_NOT_FOUND", body

    with pytest.raises(BadRequest):
        handle_triage({"tenant_id": str(tenant.tenant_id)})
    with pytest.raises(BadRequest):
        handle_triage(
            {
                "tenant_id": str(tenant.tenant_id),
                "site_id": str(site),
                "crawl_id": str(site),
            }
        )


def test_a_time_boxed_batch_reports_and_the_next_one_resumes(
    app: Engine, tenant: Any, site_server: Any
) -> None:
    from mpa_crawler.pgsink import run_batch

    _, crawl = _new_crawl(app, tenant.tenant_id, site_server.base)
    first = run_batch(
        app, tenant.tenant_id, crawl, budget=500, max_seconds=0.0, clock=_fast_clock()
    )
    assert first.status == "running"
    status = first.status
    for _ in range(20):
        if status != "running":
            break
        status = run_batch(app, tenant.tenant_id, crawl, clock=_fast_clock()).status
    assert status == "completed"


def test_counts_go_up_while_a_batch_runs_and_add_up_once(
    app: Engine, tenant: Any, site_server: Any, monkeypatch: pytest.MonkeyPatch
) -> None:
    from mpa_db import tenant_transaction

    from mpa_crawler import pgsink

    seen: list[int] = []
    add = pgsink._add_counts

    def watched(conn: Any, crawl: uuid.UUID, delta: Any) -> None:
        add(conn, crawl, delta)
        if delta:
            seen.append(
                conn.execute(
                    text("SELECT pages_fetched FROM crawls WHERE id = :c"), {"c": crawl}
                ).scalar_one()
            )

    monkeypatch.setattr(pgsink, "PROGRESS_SECONDS", 0.0)
    monkeypatch.setattr(pgsink, "_add_counts", watched)
    _, crawl = _new_crawl(app, tenant.tenant_id, site_server.base)
    result = pgsink.run_batch(
        app, tenant.tenant_id, crawl, budget=1000, clock=_fast_clock()
    )
    assert result.status == "completed"

    # Reported after every page, then the batch's end: the counter climbs as it goes.
    assert len(seen) > 10
    assert seen == sorted(seen)
    with tenant_transaction(app, tenant.tenant_id) as conn:
        row = (
            conn.execute(text("SELECT * FROM crawls WHERE id = :c"), {"c": crawl})
            .mappings()
            .one()
        )
    # Nothing counted twice: the row holds exactly what the batch did.
    assert row["pages_fetched"] == result.stats["pages_fetched"] == seen[-1]
    assert row["pdfs_found"] == result.stats["pdfs_found"]
    assert row["pdfs_new"] == result.stats["pdfs_new"] == 50
    assert row["errors"] == result.stats["errors"]


def test_a_url_that_kills_the_crawler_is_skipped_not_the_crawl(
    app: Engine, tenant: Any, site_server: Any, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A PDF that runs the crawler out of memory used to fail every retry of the crawl."""
    from mpa_db import tenant_transaction

    from mpa_crawler import crawler as crawler_module
    from mpa_crawler.pgsink import run_batch

    class Killed(BaseException):
        """Stands in for the process dying: not caught as one URL's error."""

    fetch = crawler_module.Crawler._fetch

    def dies_on_doc5(self: Any, url: str) -> Any:
        if url.endswith("/files/doc5.pdf"):
            raise Killed(url)
        return fetch(self, url)

    monkeypatch.setattr(crawler_module.Crawler, "_fetch", dies_on_doc5)
    site_id, crawl = _new_crawl(app, tenant.tenant_id, site_server.base)

    # The batch dies on the URL each time it starts it, as many times as allowed ...
    deaths = 0
    status = "running"
    for _ in range(20):
        try:
            status = run_batch(app, tenant.tenant_id, crawl, clock=_fast_clock()).status
        except Killed:
            deaths += 1
            continue
        if status != "running":
            break
    # ... and then it is given up on, and the crawl completes without it.
    assert deaths == crawler_module.MAX_URL_ATTEMPTS
    assert status == "completed"
    with tenant_transaction(app, tenant.tenant_id) as conn:
        state = conn.execute(
            text(
                "SELECT state, attempts, reason FROM crawl_frontier"
                " WHERE crawl_id = :c AND url LIKE '%/files/doc5.pdf'"
            ),
            {"c": crawl},
        ).one()
        items = conn.execute(
            text(
                "SELECT count(*) FROM inventory_items WHERE site_id = :s"
                " AND NOT ('external' = ANY(source_flags))"
            ),
            {"s": site_id},
        ).scalar_one()
        errors = conn.execute(
            text("SELECT errors FROM crawls WHERE id = :c"), {"c": crawl}
        ).scalar_one()
    assert (state.state, state.attempts, state.reason) == (
        "failed",
        3,
        "crashed_the_crawler",
    )
    assert items == 49
    assert errors >= 1


def test_a_broken_link_is_failed_with_its_reason_and_linking_page(
    app: Engine, tenant: Any
) -> None:
    """Failures say why, keep the pages that link to them, and date the pace."""
    from mpa_db import tenant_transaction

    site = build_site()
    content_type, home = site.files["/"]
    site.files["/"] = (
        content_type,
        home.replace(b"</body>", b'<a href="/gone.pdf">Old form</a></body>'),
    )
    with serve(site) as served:
        _, crawl = _new_crawl(app, tenant.tenant_id, served.base)
        assert _run(app, tenant.tenant_id, crawl).status == "completed"
    with tenant_transaction(app, tenant.tenant_id) as conn:
        gone = conn.execute(
            text(
                "SELECT state, reason, referrers FROM crawl_frontier"
                " WHERE crawl_id = :c AND url LIKE '%/gone.pdf'"
            ),
            {"c": crawl},
        ).one()
        undated = conn.execute(
            text(
                "SELECT count(*) FROM crawl_frontier"
                " WHERE crawl_id = :c AND state <> 'pending' AND done_at IS NULL"
            ),
            {"c": crawl},
        ).scalar_one()
        robots = conn.execute(
            text(
                "SELECT reason FROM crawl_frontier"
                " WHERE crawl_id = :c AND url LIKE '%/private/secret.pdf'"
            ),
            {"c": crawl},
        ).scalar_one()
    assert (gone.state, gone.reason) == ("failed", "http_404")
    assert gone.referrers == [[f"{served.base}/", "Old form"]]
    assert undated == 0
    assert robots == "robots"
