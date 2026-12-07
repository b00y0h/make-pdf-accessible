"""End-to-end test of connectors and publish-back (Integrations PRD) against ``make local``.

A fake CMS in this process serves what a WordPress site would after publish-back: the
tagged PDF in place of the original, an HTML page, and a 301 from the old PDF address to
that page. The Worker's own HTTP check must see each change, and webhook receivers hear
``publication.verified``. Skipped unless MPA_LOCAL_API is set (make local-e2e).
"""

from __future__ import annotations

import json
import threading
import time
from collections.abc import Iterator
from dataclasses import dataclass, field
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any

import pytest
from test_remediate_local import (
    API,
    FIXTURES,
    _json,
    _request,
    unique,
)
from test_webhooks_local import Receiver, post, receiver, verified  # noqa: F401

pytestmark = pytest.mark.skipif(
    not API, reason="set MPA_LOCAL_API (make local-e2e) to run against `make local`"
)


@dataclass
class Cms:
    base: str
    files: dict[str, tuple[int, str, bytes, dict[str, str]]] = field(
        default_factory=dict
    )


@pytest.fixture
def cms() -> Iterator[Cms]:
    state: dict[str, Cms] = {}

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self) -> None:  # noqa: N802 (http.server's naming)
            found = state["c"].files.get(self.path)
            status, kind, body, headers = found or (404, "text/plain", b"", {})
            self.send_response(status)
            self.send_header("content-type", kind)
            self.send_header("content-length", str(len(body)))
            for key, value in headers.items():
                self.send_header(key, value)
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, *args: Any) -> None:
            pass

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    state["c"] = Cms(f"http://127.0.0.1:{server.server_address[1]}")
    threading.Thread(target=server.serve_forever, daemon=True).start()
    try:
        yield state["c"]
    finally:
        server.shutdown()


def as_connector(key: str) -> dict[str, str]:
    return {"authorization": f"Bearer {key}", "content-type": "application/json"}


def wait_verified(publication: str, key: str, timeout: float = 60) -> Any:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        _, listed = _json("GET", f"{API}/v1/publications?limit=200")
        found = next(p for p in listed["publications"] if p["id"] == publication)
        if found["verified_at"]:
            return found
        time.sleep(1)
    raise AssertionError(f"publication {publication} was not verified: {found}")


def test_a_wordpress_connector_publishes_and_we_verify_it(
    cms: Cms, receiver: Receiver  # noqa: F811 (the fixture imported above)
) -> None:
    receiver.fail_first = 0
    status, hook = post(
        "/v1/webhooks/endpoints",
        {"url": receiver.url, "events": ["publication.verified"]},
    )
    assert status == 201, hook

    status, made = post(
        "/v1/connectors",
        {
            "kind": "wordpress",
            "external_id": f"{cms.base}/",
            "name": "e2e WordPress",
            "config": {"publish": "draft_html", "redirect": True},
        },
    )
    assert status == 201, made
    key, connector = made["api_key"], made["connector"]
    assert key.startswith("mpa_conn_") and connector["external_id"] == cms.base
    status, again = post(
        "/v1/connectors", {"kind": "wordpress", "external_id": cms.base}
    )
    assert status == 409, again

    status, me = _json("GET", f"{API}/v1/connectors/me", headers=as_connector(key))
    assert status == 200 and me["connector"]["id"] == connector["id"], me
    status, _ = _json("GET", f"{API}/v1/connectors", headers=as_connector(key))
    assert status == 403

    # The plugin's path: POST /v1/jobs with its connector key, then fetch the output.
    pdf = unique((FIXTURES / "born-digital-40p.pdf").read_bytes())
    status, job = _json(
        "POST",
        f"{API}/v1/jobs",
        pdf,
        {**as_connector(key), "content-type": "application/pdf"},
    )
    assert status == 202, job
    deadline = time.monotonic() + 180
    while job["status"] not in {"completed", "partial", "failed"}:
        assert time.monotonic() < deadline, job
        time.sleep(1)
        job = _json("GET", f"{API}/v1/jobs/{job['id']}", headers=as_connector(key))[1]
    assert job["status"] == "completed", job
    status, tagged = _request(
        "GET", job["links"]["output"], headers={"authorization": f"Bearer {key}"}
    )
    assert status == 200 and tagged.startswith(b"%PDF")

    # replace_pdf: the CMS now serves the tagged file where the original was.
    cms.files["/files/report.pdf"] = (200, "application/pdf", tagged, {})
    status, body = _json(
        "POST",
        f"{API}/v1/publications",
        json.dumps(
            {
                "job_id": job["id"],
                "kind": "replace_pdf",
                "target_ref": "attachment:41",
                "target_url": f"{cms.base}/files/report.pdf",
            }
        ).encode(),
        as_connector(key),
    )
    assert status == 201, body
    replaced = wait_verified(body["publication"]["id"], key)
    assert replaced["verify_error"] is None

    # html_page with a 301 from the old address.
    page = f"{cms.base}/report/"
    cms.files["/report/"] = (200, "text/html; charset=utf-8", b"<!doctype html>", {})
    cms.files["/files/old.pdf"] = (301, "text/plain", b"", {"location": "/report/"})
    status, body = _json(
        "POST",
        f"{API}/v1/publications",
        json.dumps(
            {
                "job_id": job["id"],
                "kind": "html_page",
                "target_url": page,
                "redirect_from_url": f"{cms.base}/files/old.pdf",
            }
        ).encode(),
        as_connector(key),
    )
    assert status == 201, body
    wait_verified(body["publication"]["id"], key)

    # A temporary redirect is not a publish-back: the manual check says why.
    cms.files["/files/temp.pdf"] = (302, "text/plain", b"", {"location": "/report/"})
    status, body = _json(
        "POST",
        f"{API}/v1/publications",
        json.dumps(
            {
                "job_id": job["id"],
                "kind": "html_page",
                "target_url": page,
                "redirect_from_url": f"{cms.base}/files/temp.pdf",
            }
        ).encode(),
        as_connector(key),
    )
    assert status == 201, body
    status, checked = _json(
        "POST",
        f"{API}/v1/publications/{body['publication']['id']}/verify",
        b"{}",
        as_connector(key),
    )
    assert status == 200, checked
    assert checked["publication"]["verified_at"] is None
    assert "permanent" in checked["publication"]["verify_error"]

    # Receivers heard about both verified publications, signed.
    requests = receiver.wait(2)
    events = [json.loads(b) for _, b in requests]
    assert {e["type"] for e in events} == {"publication.verified"}
    assert {e["data"]["publication"]["kind"] for e in events} == {
        "replace_pdf",
        "html_page",
    }
    assert all(verified(hook["secret"], h, b) for h, b in requests)

    status, _ = _request("POST", f"{API}/v1/connectors/{connector['id']}/revoke")
    assert status == 204
    status, gone = _json("GET", f"{API}/v1/connectors/me", headers=as_connector(key))
    assert status == 401, gone
    _request("DELETE", f"{API}/v1/webhooks/endpoints/{hook['endpoint']['id']}")
