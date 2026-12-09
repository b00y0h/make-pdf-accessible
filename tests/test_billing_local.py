"""End-to-end test of self-serve Starter checkout through the local stack (billing.ts).

A fake Stripe runs on 127.0.0.1:12111 (the pipeline Worker's STRIPE_API_BASE in
wrangler.jsonc). The test follows a purchase: the Starter button redirects to Checkout, the
signed `checkout.session.completed` webhook creates the tenant, a remediation's pages count
against its allowance, and pages past it reach the meter. The buyer's claim (auth Worker) is
covered by services/db tests/test_billing.py and workers/auth.

    make local          # terminal 1
    make local-e2e      # terminal 2
"""

from __future__ import annotations

import hashlib
import hmac
import json
import os
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
from collections.abc import Iterator
from dataclasses import dataclass, field
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

import pytest

API = os.environ.get("MPA_LOCAL_API", "")
DATABASE_URL = os.environ.get(
    "DATABASE_URL", "postgresql://app_rw:app_rw_dev@localhost:5432/mpa"
)
WEBHOOK_SECRET = "local-fake-webhook-secret"  # wrangler.jsonc
FAKE_PORT = 12111
FIXTURES = Path(__file__).resolve().parents[1] / "services/pipeline/tests/fixtures"
TERMINAL = {"completed", "partial", "failed", "cancelled"}

pytestmark = pytest.mark.skipif(
    not API, reason="set MPA_LOCAL_API (make local-e2e) to run against `make local`"
)

PRICES = {
    "starter_monthly": "price_starter_m",
    "starter_overage": "price_starter_om",
    "starter_yearly": "price_starter_y",
    "starter_overage_yearly": "price_starter_oy",
    "run_now_job": "price_run_now",
}


@dataclass
class FakeStripe:
    customer: str = field(default_factory=lambda: f"cus_{uuid.uuid4().hex[:14]}")
    subscription: str = field(default_factory=lambda: f"sub_{uuid.uuid4().hex[:14]}")
    status: str = "active"
    checkouts: list[dict[str, list[str]]] = field(default_factory=list)
    meter_events: list[dict[str, list[str]]] = field(default_factory=list)

    def subscription_object(self) -> dict[str, Any]:
        end = int(time.time()) + 30 * 86400
        return {
            "id": self.subscription,
            "object": "subscription",
            "customer": self.customer,
            "status": self.status,
            "cancel_at_period_end": False,
            "items": {
                "data": [
                    {
                        "current_period_end": end,
                        "price": {
                            "id": PRICES["starter_monthly"],
                            "lookup_key": "starter_monthly",
                            "recurring": {"usage_type": "licensed"},
                        },
                    },
                    {
                        "current_period_end": end,
                        "price": {
                            "id": PRICES["starter_overage"],
                            "lookup_key": "starter_overage",
                            "recurring": {"usage_type": "metered"},
                        },
                    },
                ]
            },
        }


@pytest.fixture(scope="module")
def stripe() -> Iterator[FakeStripe]:
    fake = FakeStripe()

    class Handler(BaseHTTPRequestHandler):
        def _send(self, body: Any, status: int = 200) -> None:
            raw = json.dumps(body).encode()
            self.send_response(status)
            self.send_header("content-type", "application/json")
            self.send_header("content-length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

        def do_GET(self) -> None:  # noqa: N802 (http.server's naming)
            url = urllib.parse.urlsplit(self.path)
            query = urllib.parse.parse_qs(url.query)
            if url.path == "/v1/prices":
                keys = [
                    v
                    for k, vs in query.items()
                    if k.startswith("lookup_keys")
                    for v in vs
                ]
                self._send(
                    {
                        "data": [
                            {"id": PRICES[k], "lookup_key": k}
                            for k in keys
                            if k in PRICES
                        ]
                    }
                )
            elif url.path == f"/v1/subscriptions/{fake.subscription}":
                self._send(fake.subscription_object())
            else:
                self._send({"error": {"message": "no such route"}}, 404)

        def do_POST(self) -> None:  # noqa: N802
            length = int(self.headers.get("content-length") or 0)
            form = urllib.parse.parse_qs(self.rfile.read(length).decode())
            if self.path == "/v1/checkout/sessions":
                fake.checkouts.append(form)
                self._send(
                    {
                        "id": "cs_test_fake",
                        "url": "https://checkout.stripe.com/c/pay/cs_test_fake",
                    }
                )
            elif self.path == "/v1/billing/meter_events":
                fake.meter_events.append(form)
                self._send({"object": "billing.meter_event"})
            else:
                self._send({"error": {"message": "no such route"}}, 404)

        def log_message(self, *args: Any) -> None:
            pass

    server = ThreadingHTTPServer(("127.0.0.1", FAKE_PORT), Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield fake
    finally:
        server.shutdown()


def _request(
    method: str,
    path: str,
    body: bytes | None = None,
    headers: dict[str, str] | None = None,
) -> tuple[int, dict[str, str], bytes]:
    class NoRedirect(urllib.request.HTTPRedirectHandler):
        def redirect_request(self, *args: Any) -> None:
            return None

    opener = urllib.request.build_opener(NoRedirect)
    req = urllib.request.Request(
        f"{API}{path}", data=body, method=method, headers=headers or {}
    )
    try:
        with opener.open(req, timeout=60) as response:
            return (
                response.status,
                {k.lower(): v for k, v in response.headers.items()},
                response.read(),
            )
    except urllib.error.HTTPError as error:
        return (
            error.code,
            {k.lower(): v for k, v in error.headers.items()},
            error.read(),
        )


def signed_webhook(
    event: dict[str, Any], secret: str = WEBHOOK_SECRET
) -> tuple[int, Any]:
    payload = json.dumps(event)
    t = int(time.time())
    v1 = hmac.new(
        secret.encode(), f"{t}.{payload}".encode(), hashlib.sha256
    ).hexdigest()
    status, _, raw = _request(
        "POST",
        "/v1/billing/webhook",
        payload.encode(),
        {"content-type": "application/json", "stripe-signature": f"t={t},v1={v1}"},
    )
    return status, json.loads(raw)


def checkout_completed(fake: FakeStripe, session_id: str) -> dict[str, Any]:
    return {
        "id": f"evt_{uuid.uuid4().hex[:14]}",
        "type": "checkout.session.completed",
        "data": {
            "object": {
                "id": session_id,
                "object": "checkout.session",
                "mode": "subscription",
                "customer": fake.customer,
                "subscription": fake.subscription,
                "customer_details": {"email": "buyer@example.edu", "name": "Pat Buyer"},
                "custom_fields": [
                    {
                        "key": "organization",
                        "text": {"value": "Example Community College"},
                    }
                ],
            }
        },
    }


def db() -> Any:
    from sqlalchemy import create_engine

    return create_engine(DATABASE_URL.replace("postgresql://", "postgresql+psycopg://"))


def query(tenant_id: str, sql: str, **params: Any) -> list[Any]:
    from sqlalchemy import text

    with db().begin() as conn:
        conn.execute(
            text("SELECT set_config('app.tenant_id', :t, true)"), {"t": tenant_id}
        )
        result = conn.execute(text(sql), params)
        return list(result) if result.returns_rows else []


def test_the_starter_button_redirects_to_checkout(stripe: FakeStripe) -> None:
    status, headers, _ = _request(
        "GET", "/v1/billing/start?plan=starter&interval=month"
    )
    assert status == 303, _
    assert headers["location"].startswith("https://checkout.stripe.com/")
    form = stripe.checkouts[-1]
    assert form["mode"] == ["subscription"]
    assert form["line_items[0][price]"] == [PRICES["starter_monthly"]]
    assert form["line_items[0][quantity]"] == ["1"]
    assert form["line_items[1][price]"] == [PRICES["starter_overage"]]
    assert "line_items[1][quantity]" not in form
    assert form["success_url"][0].endswith(
        "/v1/billing/welcome?session_id={CHECKOUT_SESSION_ID}"
    )

    assert _request("GET", "/v1/billing/start?plan=campus")[0] == 400
    assert _request("GET", "/v1/billing/start?plan=starter&interval=week")[0] == 400


def test_an_unsigned_or_forged_webhook_is_refused(stripe: FakeStripe) -> None:
    event = checkout_completed(stripe, "cs_test_forged0000000000")
    assert signed_webhook(event, secret="not-the-secret")[0] == 400
    status, _, _ = _request("POST", "/v1/billing/webhook", json.dumps(event).encode())
    assert status == 400


def test_a_purchase_creates_the_tenant_counts_pages_and_meters_overage(
    stripe: FakeStripe,
) -> None:
    session_id = f"cs_test_{uuid.uuid4().hex}"
    status, body = signed_webhook(checkout_completed(stripe, session_id))
    assert status == 200, body
    tenant_id = body["tenant_id"]
    assert tenant_id
    # Stripe retries deliveries: the same purchase never makes a second tenant.
    assert (
        signed_webhook(checkout_completed(stripe, session_id))[1]["tenant_id"]
        == tenant_id
    )

    [tenant] = query(
        tenant_id, "SELECT plan, status, name, stripe_customer_id FROM tenants"
    )
    assert (tenant.plan, tenant.status) == ("starter", "active")
    assert tenant.name == "Example Community College"
    assert tenant.stripe_customer_id == stripe.customer
    [account] = query(
        tenant_id,
        "SELECT status, lookup_key, allowance_pages, pages_used, buyer_email,"
        " claim_token_sha256 = sha256(convert_to(:s, 'UTF8')) AS claimable"
        " FROM billing_accounts",
        s=session_id,
    )
    assert (account.status, account.lookup_key) == ("active", "starter_monthly")
    assert (account.allowance_pages, account.pages_used) == (1500, 0)
    assert account.buyer_email == "buyer@example.edu"
    assert account.claimable

    # An API key for the new tenant, made the way the dashboard would after the claim.
    key = f"mpa_e2e_{uuid.uuid4().hex}"
    query(
        tenant_id,
        "INSERT INTO api_keys (tenant_id, name, key_hash, prefix, scopes)"
        " VALUES (:t, 'e2e', encode(sha256(convert_to(:k, 'UTF8')), 'hex'), 'mpa_e2e',"
        " ARRAY['jobs:read','jobs:write','billing:manage'])",
        t=tenant_id,
        k=key,
    )
    auth = {"authorization": f"Bearer {key}"}
    status, _, raw = _request("GET", "/v1/billing", headers=auth)
    assert status == 200, raw
    assert json.loads(raw)["usage"]["pages_left"] == 1500

    # 38 pages left in the allowance: a 40-page job leaves two pages of overage.
    query(tenant_id, "UPDATE billing_accounts SET allowance_pages = 38")
    pdf = (FIXTURES / "born-digital-40p.pdf").read_bytes()
    pdf += f"\n% billing e2e {uuid.uuid4()}\n".encode()
    status, _, raw = _request(
        "POST",
        "/v1/jobs",
        pdf,
        {**auth, "content-type": "application/pdf", "x-filename": "billing.pdf"},
    )
    assert status == 202, raw
    job_id = json.loads(raw)["id"]
    deadline = time.monotonic() + 180
    while time.monotonic() < deadline:
        _, _, raw = _request("GET", f"/v1/jobs/{job_id}", headers=auth)
        job = json.loads(raw)
        if job["status"] in TERMINAL:
            break
        time.sleep(1)
    assert job["status"] == "completed", job

    deadline = time.monotonic() + 60
    while time.monotonic() < deadline and not stripe.meter_events:
        time.sleep(1)
    [used] = query(tenant_id, "SELECT pages_used FROM billing_accounts")
    assert used.pages_used == 40
    [usage] = query(
        tenant_id, "SELECT pages, overage_pages, reported_at FROM billing_usage"
    )
    assert (usage.pages, usage.overage_pages) == (40, 2)
    [event] = stripe.meter_events
    assert event["event_name"] == ["pages_processed"]
    assert event["identifier"] == [f"job-{job_id}"]
    assert event["payload[stripe_customer_id]"] == [stripe.customer]
    assert event["payload[value]"] == ["2"]
    deadline = time.monotonic() + 30
    while time.monotonic() < deadline:
        [usage] = query(tenant_id, "SELECT reported_at FROM billing_usage")
        if usage.reported_at:
            break
        time.sleep(1)
    assert usage.reported_at

    # Cancelled: back to the free plan.
    stripe.status = "canceled"
    status, body = signed_webhook(
        {
            "id": f"evt_{uuid.uuid4().hex[:14]}",
            "type": "customer.subscription.deleted",
            "data": {"object": stripe.subscription_object()},
        }
    )
    assert status == 200 and body["tenant_id"] == tenant_id
    [tenant] = query(tenant_id, "SELECT plan FROM tenants")
    assert tenant.plan == "free"


def _job(auth: dict[str, str], pdf: bytes, name: str) -> tuple[int, dict[str, Any]]:
    """Upload a PDF and wait for its job to end: (upload status, final job or error)."""
    status, _, raw = _request(
        "POST",
        "/v1/jobs",
        pdf,
        {**auth, "content-type": "application/pdf", "x-filename": name},
    )
    body = json.loads(raw)
    if status != 202:
        return status, body
    deadline = time.monotonic() + 180
    while time.monotonic() < deadline:
        _, _, raw = _request("GET", f"/v1/jobs/{body['id']}", headers=auth)
        body = json.loads(raw)
        if body["status"] in TERMINAL:
            break
        time.sleep(1)
    return status, body


def test_the_free_plan_stops_at_50_pages() -> None:
    """Free tenants get 50 pages: a job past them fails before any page is worked on,
    and once they are used an upload is refused with 402 at once."""
    tenant_id = str(uuid.uuid4())
    query(
        tenant_id,
        "INSERT INTO tenants (id, slug, name, kind, plan, status)"
        " VALUES (:t, :s, 'Free College', 'university', 'free', 'active')",
        t=tenant_id,
        s=f"free-{tenant_id[:8]}",
    )
    key = f"mpa_e2e_{uuid.uuid4().hex}"
    query(
        tenant_id,
        "INSERT INTO api_keys (tenant_id, name, key_hash, prefix, scopes)"
        " VALUES (:t, 'e2e', encode(sha256(convert_to(:k, 'UTF8')), 'hex'), 'mpa_e2e',"
        " ARRAY['jobs:read','jobs:write'])",
        t=tenant_id,
        k=key,
    )
    auth = {"authorization": f"Bearer {key}"}
    forty = (FIXTURES / "born-digital-40p.pdf").read_bytes()

    def unique(pdf: bytes) -> bytes:
        return pdf + f"\n% allowance e2e {uuid.uuid4()}\n".encode()

    # 40 of 50 pages: fits.
    status, first = _job(auth, unique(forty), "first.pdf")
    assert (status, first["status"]) == (202, "completed"), first
    # Another 40 would make 80: refused after split, with nothing processed.
    status, second = _job(auth, unique(forty), "second.pdf")
    assert (status, second["status"]) == (202, "failed"), second
    assert second["error"]["code"] == "FREE_PAGES_USED", second
    [tasks] = query(
        tenant_id,
        "SELECT count(*) AS n FROM page_tasks WHERE job_id = :j",
        j=second["id"],
    )
    assert tasks.n == 0
    # A 3-page scan still fits (43 of 50), and a failed job used nothing.
    status, third = _job(
        auth, unique((FIXTURES / "scanned-3p.pdf").read_bytes()), "third.pdf"
    )
    assert (status, third["status"]) == (202, "completed"), third
    # With all 50 used, the next upload is refused at once.
    query(
        tenant_id,
        "UPDATE jobs SET page_count = 47 WHERE id = :j",
        j=first["id"],
    )
    status, refused = _job(auth, unique(forty), "fourth.pdf")
    assert status == 402, refused
    assert refused["error_code"] == "FREE_PAGES_USED"


def _upload(auth: dict[str, str], pdf: bytes, name: str) -> tuple[int, dict[str, Any]]:
    status, _, raw = _request(
        "POST",
        "/v1/jobs",
        pdf,
        {**auth, "content-type": "application/pdf", "x-filename": name},
    )
    return status, json.loads(raw)


def _until_done(auth: dict[str, str], job_id: str) -> dict[str, Any]:
    deadline = time.monotonic() + 240
    while True:
        _, _, raw = _request("GET", f"/v1/jobs/{job_id}", headers=auth)
        body = json.loads(raw)
        if body["status"] in TERMINAL or time.monotonic() > deadline:
            return body
        time.sleep(1)


def test_jobs_past_the_limit_wait_and_can_be_paid_to_run_now(
    stripe: FakeStripe,
) -> None:
    """The free plan runs one job at a time: the others wait, say where they are in
    line and how to run now; a paid one starts at once, the rest when a slot frees."""
    tenant_id = str(uuid.uuid4())
    query(
        tenant_id,
        "INSERT INTO tenants (id, slug, name, kind, plan, status)"
        " VALUES (:t, :s, 'Queue College', 'university', 'free', 'active')",
        t=tenant_id,
        s=f"queue-{tenant_id[:8]}",
    )
    key = f"mpa_e2e_{uuid.uuid4().hex}"
    query(
        tenant_id,
        "INSERT INTO api_keys (tenant_id, name, key_hash, prefix, scopes)"
        " VALUES (:t, 'e2e', encode(sha256(convert_to(:k, 'UTF8')), 'hex'), 'mpa_e2e',"
        " ARRAY['jobs:read','jobs:write'])",
        t=tenant_id,
        k=key,
    )
    auth = {"authorization": f"Bearer {key}"}
    scan = (FIXTURES / "scanned-3p.pdf").read_bytes()

    def unique() -> bytes:
        return scan + f"\n% queue e2e {uuid.uuid4()}\n".encode()

    status, first = _upload(auth, unique(), "first.pdf")
    assert status == 202 and first["status"] != "waiting", first
    status, second = _upload(auth, unique(), "second.pdf")
    assert (status, second["status"]) == (202, "waiting"), second
    assert second["waiting"]["position"] == 1
    assert second["waiting"]["concurrent_jobs"] == 1
    assert second["waiting"]["run_now_url"].endswith(f"/v1/jobs/{second['id']}/run-now")
    status, third = _upload(auth, unique(), "third.pdf")
    assert (status, third["status"]) == (202, "waiting"), third
    assert third["waiting"]["position"] == 2
    _, _, raw = _request("GET", f"/v1/jobs/{third['id']}", headers=auth)
    assert json.loads(raw)["waiting"]["position"] == 2
    # One email notice for the burst, not one per job (no sender locally: only logged).
    [notice] = query(
        tenant_id,
        "SELECT count(*) AS n FROM tenant_notices WHERE kind = 'jobs_waiting'",
    )
    assert notice.n == 1
    # The email's link is a GET: signed out, it goes to sign-in and comes back.
    status, headers, _ = _request("GET", f"/v1/jobs/{third['id']}/run-now")
    assert status == 303
    assert "/sign-in?redirect=" in headers["location"]

    # Paying to run the third now: a one-time Checkout for that job.
    status, _, raw = _request("POST", f"/v1/jobs/{third['id']}/run-now", headers=auth)
    assert status == 200, raw
    assert json.loads(raw)["checkout_url"].startswith("https://checkout.stripe.com/")
    form = stripe.checkouts[-1]
    assert form["mode"] == ["payment"]
    assert form["line_items[0][price]"] == [PRICES["run_now_job"]]
    assert form["metadata[job_id]"] == [third["id"]]
    status, answer = signed_webhook(
        {
            "id": f"evt_{uuid.uuid4().hex[:14]}",
            "type": "checkout.session.completed",
            "data": {
                "object": {
                    "id": "cs_test_runnow",
                    "object": "checkout.session",
                    "mode": "payment",
                    "payment_status": "paid",
                    "payment_intent": "pi_test_runnow",
                    "metadata": {
                        "kind": "run_now",
                        "tenant_id": tenant_id,
                        "job_id": third["id"],
                    },
                }
            },
        }
    )
    assert (status, answer.get("started")) == (200, True), answer
    _, _, raw = _request("GET", f"/v1/jobs/{third['id']}", headers=auth)
    assert json.loads(raw)["status"] != "waiting"
    # Paying again for a job that already runs starts nothing.
    _, _, raw = _request("POST", f"/v1/jobs/{third['id']}/run-now", headers=auth)
    assert json.loads(raw)["error_code"] == "NOT_WAITING"

    # The second starts once a slot frees, without paying.
    for job in (first, third, second):
        done = _until_done(auth, job["id"])
        assert done["status"] == "completed", done
    [paid] = query(
        tenant_id,
        "SELECT run_now_payment FROM jobs WHERE id = :j",
        j=third["id"],
    )
    assert paid.run_now_payment == "pi_test_runnow"
