"""End-to-end test of a crawl through the local stack (Inventory Spec 2).

Starts a crawl with ``POST /v1/sites/:id/crawls`` on the pipeline Worker, which runs the
``crawl`` Workflow; each batch calls the crawler service (:8081), which writes the inventory
to Postgres. The site is the crawler's generated fixture site, served on 127.0.0.1.

    make local          # terminal 1
    make local-e2e      # terminal 2

Needs the pipeline venv (pikepdf builds the fixture PDFs, mpa_db creates the site row).
"""

from __future__ import annotations

import io
import json
import os
import sys
import time
import urllib.error
import urllib.request
from collections.abc import Iterator
from pathlib import Path
from typing import Any
from uuid import UUID

import pytest

API = os.environ.get("MPA_LOCAL_API", "")
API_KEY = os.environ.get(
    "MPA_LOCAL_API_KEY", "mpa_dev_demo_0000000000000000000000000000"
)
DATABASE_URL = os.environ.get(
    "DATABASE_URL", "postgresql://app_rw:app_rw_dev@localhost:5432/mpa"
)
DEMO_TENANT = UUID("00000000-0000-4000-8000-000000000001")
CRAWLER_TESTS = Path(__file__).resolve().parents[1] / "services/crawler/tests"

pytestmark = pytest.mark.skipif(
    not API, reason="set MPA_LOCAL_API (make local-e2e) to run against `make local`"
)

pytest.importorskip("pikepdf")
pytest.importorskip("mpa_db")
sys.path.insert(0, str(CRAWLER_TESTS))
from fixture_site import Site, build_site, serve  # noqa: E402


def _json(method: str, url: str, body: Any = None) -> tuple[int, Any]:
    data = None if body is None else json.dumps(body).encode()
    req = urllib.request.Request(
        url,
        data=data,
        method=method,
        headers={
            "authorization": f"Bearer {API_KEY}",
            "content-type": "application/json",
        },
    )
    try:
        with urllib.request.urlopen(req, timeout=60) as response:
            return response.status, json.loads(response.read())
    except urllib.error.HTTPError as error:
        return error.code, json.loads(error.read())


def _text(url: str) -> tuple[int, str]:
    req = urllib.request.Request(url, headers={"authorization": f"Bearer {API_KEY}"})
    try:
        with urllib.request.urlopen(req, timeout=60) as response:
            return response.status, response.read().decode()
    except urllib.error.HTTPError as error:
        return error.code, error.read().decode()


def _sql(query: str, **params: Any) -> Any:
    from mpa_db import make_engine, tenant_transaction
    from sqlalchemy import text

    engine = make_engine(DATABASE_URL)
    try:
        with tenant_transaction(engine, DEMO_TENANT) as conn:
            return conn.execute(text(query), params).all()
    finally:
        engine.dispose()


def _new_site(base: str) -> str:
    rows = _sql(
        "INSERT INTO sites (tenant_id, base_url, name) VALUES"
        " (app_current_tenant_id(), :b, 'e2e fixture site') RETURNING id",
        b=base,
    )
    return str(rows[0][0])


def _wait(crawl_id: str, timeout: float = 300) -> Any:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        status, body = _json("GET", f"{API}/v1/crawls/{crawl_id}")
        assert status == 200, body
        if body["crawl"]["status"] in ("completed", "cancelled", "failed"):
            return body["crawl"]
        time.sleep(2)
    raise AssertionError(f"crawl {crawl_id} did not finish in {timeout}s")


@pytest.fixture(scope="module")
def site() -> Iterator[Site]:
    with serve(build_site()) as served:
        yield served


def test_a_crawl_fills_the_inventory(site: Site) -> None:
    site_id = _new_site(site.base)
    status, body = _json("POST", f"{API}/v1/sites/{site_id}/crawls")
    assert status == 202, body
    crawl_id = body["crawl"]["id"]
    assert body["crawl"]["workflow_instance_id"] == crawl_id

    # One crawl per site at a time.
    again, conflict = _json("POST", f"{API}/v1/sites/{site_id}/crawls")
    assert again == 409 and conflict["error_code"] == "CRAWL_RUNNING", conflict

    crawl = _wait(crawl_id)
    assert crawl["status"] == "completed", crawl
    assert crawl["pdfs_new"] == 50
    rows = _sql(
        "SELECT count(*) FROM inventory_items WHERE site_id = :s"
        " AND NOT ('external' = ANY(source_flags))",
        s=site_id,
    )
    assert rows[0][0] == 50

    status, listed = _json("GET", f"{API}/v1/sites/{site_id}/crawls")
    assert status == 200 and listed["crawls"][0]["id"] == crawl_id

    # The Workflow then triages the site: every live item gets a rules decision.
    deadline = time.monotonic() + 120
    while True:
        undecided = _sql(
            "SELECT count(*) FROM inventory_items WHERE site_id = :s"
            " AND removed_at IS NULL AND decision IS NULL",
            s=site_id,
        )[0][0]
        if undecided == 0 or time.monotonic() > deadline:
            break
        time.sleep(2)
    assert undecided == 0
    decisions = dict(
        _sql(
            "SELECT decision, count(*) FROM inventory_items WHERE site_id = :s"
            " GROUP BY decision",
            s=site_id,
        )
    )
    # the external PDF's URL row is shared across this tenant's sites, so count ours only
    assert sum(decisions.values()) >= 50 and None not in decisions, decisions
    _check_inventory_routes(site_id)


def _check_inventory_routes(site_id: str) -> None:
    """What the dashboard reads: the site, its items, the triage totals and the plan."""
    status, body = _json("GET", f"{API}/v1/sites/{site_id}")
    assert status == 200 and body["last_crawl"]["status"] == "completed", body

    seen: list[str] = []
    cursor = ""
    while True:
        status, page = _json(
            "GET", f"{API}/v1/sites/{site_id}/inventory?limit=20{cursor}"
        )
        assert status == 200, page
        seen += [item["id"] for item in page["items"]]
        if not page["next_cursor"]:
            break
        cursor = f"&cursor={page['next_cursor']}"
    assert len(seen) == len(set(seen)) >= 50

    status, triage = _json("GET", f"{API}/v1/sites/{site_id}/triage")
    assert status == 200, triage
    assert triage["items"] == len(seen)
    assert sum(g["items"] for g in triage["by_decision"].values()) == len(seen)

    status, csv = _text(f"{API}/v1/sites/{site_id}/plan.csv")
    assert status == 200 and csv.startswith("url,title,pages,decision"), csv[:200]
    assert len(csv.strip().splitlines()) == len(seen) + 1

    req = urllib.request.Request(
        f"{API}/v1/sites/{site_id}/plan.pdf",
        headers={"authorization": f"Bearer {API_KEY}"},
    )
    with urllib.request.urlopen(req, timeout=120) as response:
        assert response.headers["content-type"] == "application/pdf"
        pdf = response.read()
    import pikepdf

    with pikepdf.open(io.BytesIO(pdf)) as doc:
        assert "/StructTreeRoot" in doc.Root
        assert doc.open_metadata().get("pdfuaid:part") == "1"

    item = seen[0]
    status, made = _json(
        "POST",
        f"{API}/v1/inventory/items/{item}/decisions",
        {"decision": "archive", "note": "e2e override"},
    )
    assert status == 201 and made["decision"]["decided_by"] == "staff", made
    status, history = _json("GET", f"{API}/v1/inventory/items/{item}/decisions")
    assert status == 200 and history["decisions"][0]["decision"] == "archive"
    assert len(history["decisions"]) >= 2
    status, got = _json("GET", f"{API}/v1/inventory/items/{item}")
    assert got["item"]["decision"] == "archive"
    _check_imports(site_id)


def _post_text(url: str, text: str) -> tuple[int, Any]:
    req = urllib.request.Request(
        url,
        data=text.encode(),
        method="POST",
        headers={"authorization": f"Bearer {API_KEY}", "content-type": "text/csv"},
    )
    try:
        with urllib.request.urlopen(req, timeout=120) as response:
            return response.status, json.loads(response.read())
    except urllib.error.HTTPError as error:
        return error.code, json.loads(error.read())


def _check_imports(site_id: str) -> None:
    """A GA4 export sets views; a scanner export adds a PDF the crawl did not find."""
    from urllib.parse import urlsplit

    (url,) = _sql(
        "SELECT url FROM inventory_items WHERE site_id = :s AND removed_at IS NULL"
        " AND NOT ('external' = ANY(source_flags)) AND url NOT LIKE '%?%'"
        " ORDER BY url LIMIT 1",
        s=site_id,
    )[0]
    # GA4 page paths carry no query string, so pick a document without one.
    path = urlsplit(url).path
    ga4 = f'# GA4 export\n\nPage path and screen class,Views\n{path},"1,234"\n'
    status, body = _post_text(f"{API}/v1/sites/{site_id}/imports?kind=ga4", ga4)
    assert status == 201, body
    assert body["import"]["matched"] >= 1, (url, body)
    assert body["import"]["triage"]["complete"], body
    views = _sql("SELECT views_90d FROM inventory_items WHERE url = :u", u=url)
    assert views[0][0] == 1234

    origin = f"{urlsplit(url).scheme}://{urlsplit(url).netloc}"
    scanner = f"URL,Issues\n{origin}/only-the-scanner-knows.pdf,7\n"
    status, body = _post_text(
        f"{API}/v1/sites/{site_id}/imports?kind=siteimprove", scanner
    )
    assert status == 201 and body["import"]["added"] == 1, body
    status, body = _post_text(f"{API}/v1/sites/{site_id}/imports?kind=excel", "x")
    assert status == 400, body


def test_an_accessible_link_remediates_on_first_request(site: Site) -> None:
    """GET /v1/links/<tenant>/<sha256>: a preparing page, then the remediated PDF."""
    # Uses the documents test_a_crawl_fills_the_inventory found on the fixture site.
    sha = _sql(
        "SELECT sha256 FROM inventory_items WHERE url LIKE :base AND sha256 IS NOT NULL"
        " AND removed_at IS NULL AND is_encrypted IS NOT TRUE ORDER BY page_count, url"
        " LIMIT 1",
        base=site.base + "/%",
    )[0][0]
    link = f"{API}/v1/links/{DEMO_TENANT}/{sha}"

    def get() -> tuple[int, str, bytes]:
        try:
            with urllib.request.urlopen(link, timeout=120) as response:
                return (
                    response.status,
                    response.headers.get("content-type", ""),
                    response.read(),
                )
        except urllib.error.HTTPError as error:
            return error.code, error.headers.get("content-type", ""), error.read()

    status, kind, first = get()
    assert (status, kind.split(";")[0]) in {
        (202, "text/html"),
        (200, "application/pdf"),
    }, (status, first[:300])
    if status == 202:
        assert b'role="status"' in first
    deadline = time.monotonic() + 300
    while status != 200 and time.monotonic() < deadline:
        time.sleep(5)
        status, kind, first = get()
        assert status in (200, 202), (status, first[:300])
    assert status == 200 and kind == "application/pdf" and first.startswith(b"%PDF")

    status, _, _ = get()
    assert status == 200
    req = urllib.request.Request(f"{API}/v1/links/{DEMO_TENANT}/{'0' * 64}")
    try:
        urllib.request.urlopen(req, timeout=30)
        raise AssertionError("an unknown link should be 404")
    except urllib.error.HTTPError as error:
        assert error.code == 404


def _get_link(link: str) -> tuple[int, str, bytes]:
    try:
        with urllib.request.urlopen(link, timeout=120) as response:
            return (
                response.status,
                response.headers.get("content-type", ""),
                response.read(),
            )
    except urllib.error.HTTPError as error:
        return error.code, error.headers.get("content-type", ""), error.read()


def test_an_accessible_link_serves_html_for_convert_html(site: Site) -> None:
    """A document triaged convert_html gets its HTML page; ?format=pdf the tagged PDF."""
    rows = _sql(
        "SELECT id, sha256 FROM inventory_items WHERE url LIKE :base"
        " AND sha256 IS NOT NULL AND removed_at IS NULL AND is_encrypted IS NOT TRUE"
        " ORDER BY page_count, url",
        base=site.base + "/%",
    )
    first_sha = rows[0][1]
    item, sha = next((r[0], r[1]) for r in rows if r[1] != first_sha)
    status, made = _json(
        "POST",
        f"{API}/v1/inventory/items/{item}/decisions",
        {"decision": "convert_html", "note": "e2e link as html"},
    )
    assert status == 201, made
    link = f"{API}/v1/links/{DEMO_TENANT}/{sha}"

    status, kind, body = _get_link(link)
    deadline = time.monotonic() + 300
    while status == 202 and time.monotonic() < deadline:
        time.sleep(5)
        status, kind, body = _get_link(link)
    assert status == 200 and kind.startswith("text/html"), (status, body[:300])
    assert body.lstrip().lower().startswith(b"<!doctype html"), body[:200]

    status, kind, body = _get_link(f"{link}?format=pdf")
    assert status == 200 and kind == "application/pdf" and body.startswith(b"%PDF")


def test_a_scheduled_site_is_crawled_by_the_cron() -> None:
    with serve(build_site()) as other:
        site_id = _new_site(other.base)
        url = f"{API}/v1/sites/{site_id}"
        status, bad = _json("PATCH", url, {"schedule": "0 3 * * *"})
        assert status == 400 and bad["error_code"] == "INVALID_SCHEDULE", bad
        status, body = _json("PATCH", url, {"schedule": "weekly"})
        assert status == 200 and body["site"]["schedule"] == "weekly", body
        assert body["site"]["next_crawl_at"], body

        # Make it due, then run the cron once (wrangler dev serves /cdn-cgi/local/scheduled).
        _sql(
            "UPDATE sites SET next_crawl_at = now() - interval '1 minute' WHERE id = :s"
            " RETURNING id",
            s=site_id,
        )
        with urllib.request.urlopen(f"{API}/cdn-cgi/local/scheduled", timeout=60):
            pass
        deadline = time.monotonic() + 60
        crawls: list[Any] = []
        while not crawls and time.monotonic() < deadline:
            time.sleep(1)
            crawls = _json("GET", f"{url}/crawls")[1]["crawls"]
        assert crawls, "the cron started no crawl"
        assert _wait(crawls[0]["id"])["status"] == "completed"
        moved = _sql(
            "SELECT next_crawl_at > now() + interval '6 days' FROM sites WHERE id = :s",
            s=site_id,
        )
        assert moved[0][0], "the cron did not move the next crawl on"

        status, body = _json("PATCH", url, {"schedule": None})
        assert status == 200 and body["site"]["next_crawl_at"] is None, body


def test_sites_can_be_added_once() -> None:
    base = f"https://e2e-{time.time_ns()}.example.edu/docs/"
    status, body = _json("POST", f"{API}/v1/sites", {"base_url": base})
    assert status == 201, body
    assert body["site"]["base_url"] == base.rstrip("/")
    status, again = _json("POST", f"{API}/v1/sites", {"base_url": base})
    assert status == 409 and again["error_code"] == "SITE_EXISTS", again
    status, listed = _json("GET", f"{API}/v1/sites")
    assert body["site"]["id"] in {s["id"] for s in listed["sites"]}


def test_a_crawl_can_be_cancelled() -> None:
    with serve(build_site()) as other:
        site_id = _new_site(other.base)
        status, body = _json("POST", f"{API}/v1/sites/{site_id}/crawls")
        assert status == 202, body
        crawl_id = body["crawl"]["id"]
        time.sleep(3)
        status, body = _json("POST", f"{API}/v1/crawls/{crawl_id}/cancel")
        assert status == 200 and body["crawl"]["status"] == "cancelled", body
        crawl = _wait(crawl_id)
        assert crawl["status"] == "cancelled"
        assert crawl["pdfs_found"] < 50


def test_a_stopped_crawl_resumes_where_it_was() -> None:
    """A failed or cancelled crawl goes on from its frontier: nothing is fetched twice."""
    from collections import Counter

    with serve(build_site()) as other:
        other.delay = 0.05
        site_id = _new_site(other.base)
        status, body = _json("POST", f"{API}/v1/sites/{site_id}/crawls")
        assert status == 202, body
        crawl_id = body["crawl"]["id"]
        deadline = time.monotonic() + 60
        while len(other.requests) < 30 and time.monotonic() < deadline:
            time.sleep(0.1)
        _json("POST", f"{API}/v1/crawls/{crawl_id}/cancel")
        stopped = _wait(crawl_id)
        assert stopped["status"] == "cancelled" and stopped["pdfs_new"] < 50, stopped

        # A running or completed crawl cannot be resumed; this one can, once its
        # Workflow has stopped (CRAWL_STOPPING until then).
        deadline = time.monotonic() + 120
        while True:
            status, body = _json("POST", f"{API}/v1/crawls/{crawl_id}/resume")
            if status != 409 or body["error_code"] != "CRAWL_STOPPING":
                break
            assert time.monotonic() < deadline, "the cancelled crawl never stopped"
            time.sleep(2)
        assert status == 202, body
        assert body["crawl"]["resumes"] == 1
        assert body["crawl"]["workflow_instance_id"] == f"{crawl_id}-r1"
        again, conflict = _json("POST", f"{API}/v1/crawls/{crawl_id}/resume")
        assert again == 409 and conflict["error_code"] == "CRAWL_NOT_RESUMABLE"

        crawl = _wait(crawl_id)
        assert crawl["status"] == "completed", crawl
        assert crawl["pdfs_new"] == 50
        assert crawl["error_code"] is None
        fetched = Counter(
            path
            for path, _ in other.requests
            if path not in ("/robots.txt", "/sitemap.xml")
        )
        assert {p: n for p, n in fetched.items() if n > 1} == {}

        status, body = _json("POST", f"{API}/v1/crawls/{crawl_id}/resume")
        assert status == 409 and body["error_code"] == "CRAWL_NOT_RESUMABLE", body


def test_unknown_and_malformed_ids_are_not_found() -> None:
    status, body = _json(
        "POST", f"{API}/v1/sites/00000000-0000-4000-8000-0000000000ff/crawls"
    )
    assert status == 404, body
    status, body = _json("GET", f"{API}/v1/crawls/not-a-uuid")
    assert status == 404, body


def test_a_recrawl_that_finds_a_changed_pdf_sends_inventory_drift() -> None:
    """Inventory Spec 6 acceptance 1: one changed PDF, one inventory.drift delivery."""
    import threading
    from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

    received: list[dict[str, Any]] = []

    class Hook(BaseHTTPRequestHandler):
        def do_POST(self) -> None:  # noqa: N802 (http.server's naming)
            body = self.rfile.read(int(self.headers.get("content-length", 0)))
            received.append(json.loads(body))
            self.send_response(200)
            self.end_headers()

        def log_message(self, *args: Any) -> None:
            pass

    server = ThreadingHTTPServer(("127.0.0.1", 0), Hook)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    hook = f"http://127.0.0.1:{server.server_address[1]}/drift"
    status, made = _json(
        "POST",
        f"{API}/v1/webhooks/endpoints",
        {"url": hook, "description": "drift e2e", "events": ["inventory.drift"]},
    )
    assert status == 201, made
    endpoint_id = made["endpoint"]["id"]
    try:
        with serve(build_site()) as fresh:
            site_id = _new_site(fresh.base)

            def crawl() -> Any:
                status, body = _json("POST", f"{API}/v1/sites/{site_id}/crawls")
                assert status == 202, body
                return _wait(body["crawl"]["id"])

            first = crawl()
            assert first["status"] == "completed" and first["pdfs_new"] == 50
            fresh.files["/files/doc4.pdf"] = (
                "application/pdf",
                fresh.pdf_bytes(1004),
            )
            second = crawl()
            assert second["status"] == "completed", second
            assert (second["pdfs_new"], second["pdfs_changed"]) == (0, 1), second

            deadline = time.monotonic() + 90
            ours: list[dict[str, Any]] = []
            while time.monotonic() < deadline and not ours:
                ours = [e for e in received if e["data"]["site"]["id"] == site_id]
                time.sleep(1)
            # The first crawl of a site sends none; the re-crawl sends exactly one.
            assert len(ours) == 1, received
            event = ours[0]
            assert event["type"] == "inventory.drift"
            assert event["id"] == second["id"]
            assert event["data"]["crawl"]["pdfs_changed"] == 1
            assert event["data"]["new_items"] == []
    finally:
        try:
            _json("DELETE", f"{API}/v1/webhooks/endpoints/{endpoint_id}")
        except ValueError:  # no JSON body
            pass
        server.shutdown()
