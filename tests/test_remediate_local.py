"""End-to-end test of the local remediate pipeline (Pipeline Spec 5 acceptance criteria).

Runs against a stack started by ``make local`` and is skipped otherwise:

    make local          # terminal 1
    make local-e2e      # terminal 2

Uses only the standard library so it runs from any Python 3.11+.
"""

from __future__ import annotations

import io
import json
import os
import time
import urllib.error
import urllib.request
import uuid
from pathlib import Path
from typing import Any

import pytest

API = os.environ.get("MPA_LOCAL_API", "")
PIPELINE = os.environ.get("MPA_LOCAL_PIPELINE", "http://127.0.0.1:8080")
FIXTURES = Path(__file__).resolve().parents[1] / "services/pipeline/tests/fixtures"
TERMINAL = {"completed", "partial", "failed", "cancelled"}

pytestmark = pytest.mark.skipif(
    not API, reason="set MPA_LOCAL_API (make local-e2e) to run against `make local`"
)


def _request(
    method: str,
    url: str,
    body: bytes | None = None,
    headers: dict[str, str] | None = None,
) -> tuple[int, bytes]:
    req = urllib.request.Request(url, data=body, method=method, headers=headers or {})
    try:
        with urllib.request.urlopen(req, timeout=60) as response:
            return response.status, response.read()
    except urllib.error.HTTPError as error:
        return error.code, error.read()


def _json(
    method: str,
    url: str,
    body: bytes | None = None,
    headers: dict[str, str] | None = None,
) -> tuple[int, Any]:
    status, raw = _request(method, url, body, headers)
    return status, json.loads(raw)


def unique(pdf: bytes) -> bytes:
    """Same pages, new bytes: a trailing comment changes the hash, so the cache misses."""
    return pdf + f"\n% e2e {uuid.uuid4()}\n".encode()


def submit(pdf: bytes, **fields: str) -> tuple[int, Any]:
    query = "&".join(f"{k}={v}" for k, v in fields.items())
    return _json(
        "POST",
        f"{API}/v1/jobs?{query}",
        pdf,
        {"content-type": "application/pdf", "x-filename": "e2e.pdf"},
    )


def wait_for(job_id: str, timeout: float = 180) -> Any:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        _, job = _json("GET", f"{API}/v1/jobs/{job_id}")
        if job["status"] in TERMINAL:
            return job
        time.sleep(1)
    raise AssertionError(f"job {job_id} did not finish in {timeout}s")


def page_count(pdf: bytes) -> int:
    pikepdf = pytest.importorskip("pikepdf")
    with pikepdf.open(io.BytesIO(pdf)) as doc:
        return len(doc.pages)


def pipeline_stats(path: str, method: str = "GET") -> Any | None:
    try:
        return _json(method, f"{PIPELINE}{path}")[1]
    except (urllib.error.URLError, OSError):
        return None  # running with --containers: the service is not on the host


def test_forty_pages_complete_with_bounded_concurrency() -> None:
    """Criteria 1 and 3: 40 page_tasks succeed; page steps in flight stay under the tier's limit."""
    pipeline_stats("/stats/reset", "POST")
    status, job = submit(
        unique((FIXTURES / "born-digital-40p.pdf").read_bytes()), tier="free"
    )
    assert status == 202, job
    assert job["cache_hit"] is False
    job = wait_for(job["id"])
    assert job["status"] == "completed", job
    assert job["page_count"] == 40
    assert job["pages"]["succeeded"] == 40
    _, pages = _json("GET", f"{API}/v1/jobs/{job['id']}/pages")
    assert [p["status"] for p in pages["pages"]] == ["succeeded"] * 40

    status, output = _request("GET", job["links"]["output"])
    assert status == 200
    assert output.startswith(b"%PDF")
    assert page_count(output) == 40

    stats = pipeline_stats("/stats")
    if stats is not None:
        assert 1 <= stats["max_in_flight"] <= 10  # the free tier's page_concurrency


def test_same_bytes_and_recipe_hit_the_cache() -> None:
    """Criterion 2: the second submission completes at once with cache_hit and no Workflow."""
    pdf = unique((FIXTURES / "born-digital-40p.pdf").read_bytes())
    _, first = submit(pdf)
    first = wait_for(first["id"])
    assert first["status"] == "completed"

    status, second = submit(pdf)
    assert status == 200, second
    assert second["cache_hit"] is True
    assert second["status"] == "completed"
    assert second["recipe"] == first["recipe"]
    _, again = _request("GET", second["links"]["output"])
    _, original = _request("GET", first["links"]["output"])
    assert again == original


def test_a_page_failing_every_attempt_makes_the_job_partial() -> None:
    """Criterion 1, second half: the failed page is listed and the rest is still merged."""
    status, job = submit(
        unique((FIXTURES / "scanned-3p.pdf").read_bytes()), debug_fail_pages="2"
    )
    assert status == 202, job
    job = wait_for(job["id"])
    assert job["status"] == "partial", job
    assert job["failed_pages"] == [2]
    _, pages = _json("GET", f"{API}/v1/jobs/{job['id']}/pages")
    by_number = {p["page_number"]: p for p in pages["pages"]}
    assert by_number[2]["status"] == "failed"
    assert by_number[2]["error_code"] == "FAULT_INJECTED"
    assert by_number[2]["attempts"] == 4  # the first try and three retries
    _, output = _request("GET", job["links"]["output"])
    assert page_count(output) == 2

    # A partial result is never cached: the same bytes run again.
    status, rerun = submit(unique((FIXTURES / "scanned-3p.pdf").read_bytes()))
    assert status == 202 and rerun["cache_hit"] is False


def test_ingest_rejects_what_it_cannot_process() -> None:
    status, body = submit(b"hello, not a pdf")
    assert status == 422 and body["error_code"] == "NOT_A_PDF"
    encrypted = b"%PDF-1.7\n1 0 obj << >> endobj\ntrailer << /Root 1 0 R /Encrypt 2 0 R >>\n%%EOF"
    status, body = submit(encrypted)
    assert status == 422 and body["error_code"] == "ENCRYPTED_PDF"
    status, body = submit(b"%PDF-1.7", profile="html_first")
    assert status == 422 and body["error_code"] == "PROFILE_NOT_SUPPORTED"


def test_validation_and_evidence_are_recorded() -> None:
    """With the validator and evidence store running (make local starts them when the
    pipeline compose profile exists), the job carries the report and a signed pack."""
    _, job = submit(unique((FIXTURES / "born-digital-40p.pdf").read_bytes()))
    job = wait_for(job["id"])
    assert job["status"] == "completed", job
    validation = job["validation"]
    if validation["status"] == "not_run":
        pytest.skip(f"validation not configured: {validation['reason']}")
    assert validation["status"] == "run"
    # The fake engine does not tag content, so veraPDF must report failures.
    assert validation["compliant"] is False
    status, report = _request("GET", job["links"]["validation"])
    assert status == 200 and json.loads(report)["validator"]["name"] == "verapdf"

    evidence = job["evidence"]
    if evidence is None:
        pytest.skip("evidence store not configured")
    assert len(evidence["manifest_sha256"]) == 64
    assert evidence["evidence_prefix"].endswith(f"/{job['id']}/")
