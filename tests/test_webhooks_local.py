"""End-to-end test of signed webhooks (Integrations PRD) against ``make local``.

A receiver in this process answers 500 the first time and 200 after, so the test sees a
retry; every request's ``X-MPA-Signature`` is checked the way our plugins check it.
Skipped unless MPA_LOCAL_API is set (make local-e2e).
"""

from __future__ import annotations

import hashlib
import hmac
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
    submit,
    unique,
    wait_for,
)

pytestmark = pytest.mark.skipif(
    not API, reason="set MPA_LOCAL_API (make local-e2e) to run against `make local`"
)


@dataclass
class Receiver:
    url: str
    fail_first: int = 1
    requests: list[tuple[dict[str, str], bytes]] = field(default_factory=list)
    lock: threading.Lock = field(default_factory=threading.Lock)

    def wait(
        self, count: int, timeout: float = 90
    ) -> list[tuple[dict[str, str], bytes]]:
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            with self.lock:
                if len(self.requests) >= count:
                    return list(self.requests)
            time.sleep(0.5)
        raise AssertionError(
            f"expected {count} webhook requests, got {len(self.requests)}"
        )


@pytest.fixture
def receiver() -> Iterator[Receiver]:
    state: dict[str, Receiver] = {}

    class Handler(BaseHTTPRequestHandler):
        def do_POST(self) -> None:  # noqa: N802 (http.server's naming)
            body = self.rfile.read(int(self.headers.get("content-length", 0)))
            target = state["r"]
            with target.lock:
                target.requests.append(
                    ({k.lower(): v for k, v in self.headers.items()}, body)
                )
                failing = len(target.requests) <= target.fail_first
            self.send_response(500 if failing else 200)
            self.end_headers()

        def log_message(self, *args: Any) -> None:
            pass

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    state["r"] = Receiver(f"http://127.0.0.1:{server.server_address[1]}/hook")
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield state["r"]
    finally:
        server.shutdown()


def verified(secret: str, headers: dict[str, str], body: bytes) -> bool:
    """The receiver's check: t=<unix>, v1=<hex HMAC-SHA256 of "<t>.<body>">, at most 5 min old."""
    parts = dict(p.strip().split("=", 1) for p in headers["x-mpa-signature"].split(","))
    t = int(parts["t"])
    expected = hmac.new(
        secret.encode(), f"{t}.".encode() + body, hashlib.sha256
    ).hexdigest()
    return abs(time.time() - t) <= 300 and hmac.compare_digest(expected, parts["v1"])


def post(path: str, payload: dict[str, Any] | None = None) -> tuple[int, Any]:
    return _json(
        "POST",
        f"{API}{path}",
        json.dumps(payload or {}).encode(),
        {"content-type": "application/json"},
    )


def test_job_events_reach_a_signed_webhook_with_retries(receiver: Receiver) -> None:
    status, made = post(
        "/v1/webhooks/endpoints",
        {"url": receiver.url, "description": "e2e", "events": ["job.completed"]},
    )
    assert status == 201, made
    secret, endpoint = made["secret"], made["endpoint"]
    assert secret.startswith("whsec_") and "secret_encrypted" not in endpoint
    assert endpoint["events"] == ["job.completed"]

    # A test event: tried at once, the receiver answers 500, a retry follows ~10 s later.
    status, sent = post(f"/v1/webhooks/endpoints/{endpoint['id']}/test")
    assert status == 202, sent
    assert sent["delivery"]["status"] == "pending", sent
    assert sent["delivery"]["last_status"] == 500, sent
    first, second = receiver.wait(2)
    assert first[1] == second[1] and first[0]["x-mpa-event"] == "webhook.test"
    assert all(verified(secret, h, b) for h, b in (first, second))

    pdf = unique((FIXTURES / "born-digital-40p.pdf").read_bytes())
    _, job = submit(pdf)
    job = wait_for(job["id"])
    assert job["status"] == "completed", job
    requests = receiver.wait(3)
    headers, body = requests[2]
    assert headers["x-mpa-event"] == "job.completed" and verified(secret, headers, body)
    event = json.loads(body)
    assert event["type"] == "job.completed"
    assert event["data"]["job"]["id"] == job["id"]
    assert event["data"]["job"]["document_id"] == job["document_id"]
    assert event["data"]["job"]["links"]["output"].endswith(
        f"/v1/jobs/{job['id']}/output"
    )

    status, listed = _json(
        "GET", f"{API}/v1/webhooks/deliveries?endpoint_id={endpoint['id']}"
    )
    assert status == 200, listed
    by_event = {d["event"]: d for d in listed["deliveries"]}
    assert by_event["webhook.test"]["status"] == "delivered"
    assert by_event["webhook.test"]["attempts"] == 2
    assert by_event["job.completed"]["status"] == "delivered"

    # Replay sends the same event again, signed afresh.
    delivery = by_event["job.completed"]["id"]
    status, replayed = post(f"/v1/webhooks/deliveries/{delivery}/replay")
    assert status == 202 and replayed["delivery"]["status"] == "delivered", replayed
    again = receiver.wait(4)[3]
    assert json.loads(again[1])["id"] == event["id"] and verified(secret, *again)

    status, rotated = post(f"/v1/webhooks/endpoints/{endpoint['id']}/rotate")
    assert status == 200 and rotated["secret"] != secret
    status, _ = _request("DELETE", f"{API}/v1/webhooks/endpoints/{endpoint['id']}")
    assert status == 204


def test_webhook_routes_check_who_is_calling() -> None:
    status, body = _json(
        "GET",
        f"{API}/v1/webhooks/endpoints",
        headers={"authorization": "Bearer mpa_not_a_real_key"},
    )
    assert status == 401 and body["error_code"] == "INVALID_API_KEY", body
    status, body = post("/v1/webhooks/endpoints", {"url": "ftp://x.example.edu/"})
    assert status == 400 and body["error_code"] == "INVALID_URL", body
