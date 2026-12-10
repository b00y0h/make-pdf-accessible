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
import zipfile
from pathlib import Path
from typing import Any

import pytest

API = os.environ.get("MPA_LOCAL_API", "")
PIPELINE = os.environ.get("MPA_LOCAL_PIPELINE", "http://127.0.0.1:8080")
FIXTURES = Path(__file__).resolve().parents[1] / "services/pipeline/tests/fixtures"
TERMINAL = {"completed", "partial", "failed", "cancelled"}
# The seeded demo tenant's API key (services/db seed); every request needs a key or a session.
API_KEY = os.environ.get(
    "MPA_LOCAL_API_KEY", "mpa_dev_demo_0000000000000000000000000000"
)

pytestmark = pytest.mark.skipif(
    not API, reason="set MPA_LOCAL_API (make local-e2e) to run against `make local`"
)


def _request(
    method: str,
    url: str,
    body: bytes | None = None,
    headers: dict[str, str] | None = None,
) -> tuple[int, bytes]:
    sent = dict(headers or {})
    if url.startswith(API) and not any(k.lower() == "authorization" for k in sent):
        sent["authorization"] = f"Bearer {API_KEY}"
    req = urllib.request.Request(url, data=body, method=method, headers=sent)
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
    status, body = submit(b"%PDF-1.7", profile="tagged_somehow")
    assert status == 400 and body["error_code"] == "INVALID_PROFILE"


def assert_html_reports_in_the_evidence_pack(job: Any) -> None:
    """The signed pack of an html_first job carries both validators' raw reports
    (mpa_pipeline.evidence.assemble adds them at the pack's top level)."""
    if job["evidence"] is None:
        pytest.skip("evidence store not configured")
    status, body = _request("GET", f"{API}/v1/jobs/{job['id']}/evidence")
    assert status == 200, body[:500]
    names = set(zipfile.ZipFile(io.BytesIO(body)).namelist())
    assert {"validator/axe.json", "validator/html-validator.json"} <= names, names


def test_html_first_makes_an_html_page_beside_the_tagged_pdf() -> None:
    """ADR-0005: the output is HTML built from the merged file's structure tree."""
    pdf = unique((FIXTURES / "born-digital-40p.pdf").read_bytes())
    status, job = submit(pdf, profile="html_first")
    assert status == 202, job
    job = wait_for(job["id"])
    assert job["status"] == "completed", job
    status, output = _request("GET", job["links"]["output"])
    assert status == 200
    page = output.decode()
    assert page.startswith("<!doctype html>"), page[:200]
    assert "<main>" in page and "</html>" in page
    validation = job["validation"]
    if validation["status"] == "run":  # the validator container is up (make local, CI)
        # Pipeline Spec 8 AC-1: axe finds no violations and Nu no errors.
        assert validation["validator"]["name"] == "axe-core+nu", validation
        assert validation["compliant"] is True, validation
        assert validation["failed_rules"] == 0, validation
    else:
        assert validation["status"] == "not_run", validation
    # Its own cache entry: the same bytes as a PDF job get a different recipe.
    _, as_pdf = submit(pdf)
    assert as_pdf["recipe"] != job["recipe"]
    if validation["status"] == "run":  # last: it skips without an evidence store
        assert_html_reports_in_the_evidence_pack(job)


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


def test_compare_engine_tags_beside_the_main_one() -> None:
    """With COMPARE_ENGINES set (make local COMPARE=inhouse), every page is also tagged by
    the comparison engine, which is merged and validated beside the job without changing
    the job's own output."""
    _, job = submit(unique((FIXTURES / "born-digital-40p.pdf").read_bytes()))
    job = wait_for(job["id"])
    assert job["status"] == "completed", job
    # Events reach job_events through the Queue, a moment after the job row changes.
    deadline = time.monotonic() + 30
    while True:
        _, inspection = _json("GET", f"{API}/v1/jobs/{job['id']}/inspect")
        engines = inspection["engines"]
        if len(engines) < 2:
            pytest.skip("no comparison engine configured (COMPARE_ENGINES)")
        if engines[1]["status"] != "pending" or time.monotonic() > deadline:
            break
        time.sleep(1)
    main, other = engines[0], engines[1]
    assert main["role"] == "main" and other["role"] == "compare"
    assert other["status"] == "done", other
    assert other["pages_tagged"] == 40 and other["pages_failed"] == 0
    for page in inspection["pages"]:
        assert [r["engine"] for r in page["runs"]] == [main["engine"], other["engine"]]
        assert not page["retried"]
    status, output = _request("GET", other["links"]["output"])
    assert status == 200 and page_count(output) == 40
    if job["validation"]["status"] == "run":
        assert other["validation"]["status"] == "run"
    status, tagged = _request(
        "GET", f"{API}/v1/jobs/{job['id']}/pages/1/tagged?engine={other['engine']}"
    )
    assert status == 200 and tagged.startswith(b"%PDF")


def scanned_document() -> bytes:
    """Two image-only pages: a scan of real text, and a picture with no words."""
    pikepdf = pytest.importorskip("pikepdf")
    pdfium = pytest.importorskip("pypdfium2")
    source = pdfium.PdfDocument((FIXTURES / "born-digital-40p.pdf").read_bytes())
    try:
        image = source[0].render(scale=200 / 72, grayscale=True).to_pil()
    finally:
        source.close()
    buffer = io.BytesIO()
    image.save(buffer, format="PDF", resolution=200.0)
    with (
        pikepdf.open(io.BytesIO(buffer.getvalue())) as out,
        pikepdf.open(FIXTURES / "scanned-3p.pdf") as picture,
    ):
        out.pages.append(picture.pages[0])
        result = io.BytesIO()
        out.save(result)
        return result.getvalue()


def test_scanned_pages_get_ocr_and_figures_get_alt_text_for_review() -> None:
    """OCR runs on pages without a text layer; figures get alt text marked for review."""
    status, job = submit(unique(scanned_document()))
    assert status == 202, job
    job = wait_for(job["id"])
    assert job["status"] == "completed", job
    # Page events reach the timeline through the job-events Queue, a moment after the job ends.
    deadline = time.monotonic() + 30
    while True:
        _, inspection = _json("GET", f"{API}/v1/jobs/{job['id']}/inspect")
        text_page, picture_page = inspection["pages"]
        if (
            text_page["ocr"] and picture_page["alt_text"]
        ) or time.monotonic() > deadline:
            break
        time.sleep(1)

    ocr = text_page["ocr"]
    assert ocr is not None
    if ocr["status"] == "skipped":
        pytest.skip(f"OCR is not installed where the pipeline runs: {ocr['reason']}")
    assert ocr["status"] == "done", ocr
    assert ocr["confidence"] > 0.8
    assert ocr["words"] > 20
    assert text_page["links"]["ocr"]
    # Every engine got the OCR text, so the page is paragraphs, not one figure.
    runs = text_page["runs"]
    assert runs and not runs[0]["compare"]
    assert all(run["ocr_required"] is False for run in runs), runs

    alt = picture_page["alt_text"]
    assert alt is not None and alt["status"] == "done", alt
    (figure,) = alt["figures"]
    assert figure["status"] == "described"
    assert figure["needs_review"] is True
    assert figure["source"] in {"stub", "bedrock"}

    review = inspection["review"]
    assert review["by_kind"].get("alt_text") == 1
    assert review["by_kind"].get("ocr_page") == 1  # the picture page has no words
    assert review["notice"]

    _, output = _request("GET", job["links"]["output"])
    pikepdf = pytest.importorskip("pikepdf")
    with pikepdf.open(io.BytesIO(output)) as merged:
        alts = [
            str(el.Alt)
            for el in merged.Root.StructTreeRoot.K.K
            if el.get("/S") == pikepdf.Name.Figure
        ]
    assert alts == [figure["alt"]]


def test_requests_need_an_api_key_or_a_session() -> None:
    # No credentials at all (an empty header stops the helper adding the demo key).
    status, body = _json("GET", f"{API}/v1/jobs", headers={"authorization": ""})
    assert status == 401, body
    assert body["error_code"] == "SIGN_IN_REQUIRED"

    status, body = _json(
        "GET", f"{API}/v1/jobs", headers={"authorization": "Bearer mpa_not_a_real_key"}
    )
    assert status == 401, body
    assert body["error_code"] == "INVALID_API_KEY"

    # A key acts only for its own tenant.
    status, body = _json(
        "GET",
        f"{API}/v1/jobs",
        headers={
            "authorization": f"Bearer {API_KEY}",
            "x-tenant-id": "00000000-0000-4000-8000-0000000000ff",
        },
    )
    assert status == 403, body
    assert body["error_code"] == "WRONG_TENANT"

    status, body = _json("GET", f"{API}/v1/jobs", headers={"x-api-key": API_KEY})
    assert status == 200, body


def test_deleting_a_document_removes_its_files_and_rows_and_issues_a_certificate() -> (
    None
):
    pdf = unique((FIXTURES / "scanned-3p.pdf").read_bytes())
    status, job = submit(pdf)
    assert status == 202, job
    job = wait_for(job["id"])
    assert job["status"] == "completed", job
    document_id = job["document_id"]
    status, output = _request("GET", f"{API}/v1/jobs/{job['id']}/output")
    assert status == 200 and output.startswith(b"%PDF-")

    status, body = _json("DELETE", f"{API}/v1/documents/{document_id}")
    assert status == 202, body
    deletion = body["deletion"]
    deadline = time.monotonic() + 60
    while deletion["status"] != "done" and time.monotonic() < deadline:
        time.sleep(1)
        _, body = _json("GET", f"{API}/v1/deletions/{deletion['id']}")
        deletion = body["deletion"]
    assert deletion["status"] == "done", deletion
    certificate = deletion["certificate"]
    assert certificate["document_id"] == document_id
    assert certificate["files_removed"]["original"] == 1
    assert certificate["files_removed"]["artifacts"] >= 1
    assert certificate["files_removed"]["working_pages"] >= 1
    assert certificate["records_removed"]["documents"] == 1
    assert certificate["records_removed"]["jobs"] == 1

    # The job and its output are gone; deleting again finds nothing.
    assert _request("GET", f"{API}/v1/jobs/{job['id']}")[0] == 404
    assert _request("DELETE", f"{API}/v1/documents/{document_id}")[0] == 404
    # The same file can be uploaded again once the deletion is done, and is not a cache hit.
    status, again = submit(pdf)
    assert status == 202, again
    assert not again.get("cache_hit"), again


def test_deleting_needs_the_scope_and_waits_for_running_jobs() -> None:
    status, job = submit(
        unique((FIXTURES / "born-digital-40p.pdf").read_bytes()), tier="free"
    )
    assert status == 202, job
    status, body = _json("DELETE", f"{API}/v1/documents/{job['document_id']}")
    assert (status, body["error_code"]) == (409, "DOCUMENT_BUSY"), body
    wait_for(job["id"])
    status, body = _json(
        "DELETE",
        f"{API}/v1/documents/{job['document_id']}",
        headers={"authorization": "Bearer mpa_not_a_key"},
    )
    assert status == 401, body
    assert _request("GET", f"{API}/v1/deletions/{uuid.uuid4()}")[0] == 404


DATABASE_URL = os.environ.get(
    "DATABASE_URL", "postgresql://app_rw:app_rw_dev@localhost:5432/mpa"
)


def _tenant_sql(tenant_id: str, sql: str, **params: Any) -> list[Any]:
    from sqlalchemy import create_engine, text

    engine = create_engine(
        DATABASE_URL.replace("postgresql://", "postgresql+psycopg://")
    )
    with engine.begin() as conn:
        conn.execute(
            text("SELECT set_config('app.tenant_id', :t, true)"), {"t": tenant_id}
        )
        result = conn.execute(text(sql), params)
        rows = list(result) if result.returns_rows else []
    engine.dispose()
    return rows


def test_raised_retention_reaches_new_and_stored_evidence_packs() -> None:
    """ADR-0004: a pack is locked for the tenant's period; raising the period extends
    packs already stored, through the hourly sweep (workers/pipeline retention.ts)."""
    _, job = submit(unique((FIXTURES / "born-digital-40p.pdf").read_bytes()))
    job = wait_for(job["id"])
    assert job["status"] == "completed", job
    if job["evidence"] is None:
        pytest.skip("evidence store not configured")
    # A pack prefix starts with its tenant id (storage key layout, ADR-0008).
    tenant_id = job["evidence"]["evidence_prefix"].split("/")[0]
    [(years,)] = _tenant_sql(
        tenant_id,
        "SELECT evidence_retention_years FROM tenants WHERE id = :t",
        t=tenant_id,
    )
    if years >= 7:
        pytest.skip("this tenant's retention is already at the 7-year maximum")
    [(created, until)] = _tenant_sql(
        tenant_id,
        "SELECT created_at, retain_until FROM evidence_packs WHERE job_id = :j",
        j=job["id"],
    )
    # Written for the tenant's own period, whatever the server's default.
    assert (until - created).days >= 365 * years

    # What the auth Worker does when an owner raises it (PATCH /v1/tenants/:t).
    raised = years + 1
    _tenant_sql(
        tenant_id,
        "UPDATE tenants SET evidence_retention_years = :y WHERE id = :t",
        y=raised,
        t=tenant_id,
    )
    _tenant_sql(
        tenant_id,
        "INSERT INTO retention_extensions (tenant_id, years) VALUES (:t, :y)"
        " ON CONFLICT (tenant_id) WHERE status = 'pending'"
        " DO UPDATE SET years = GREATEST(retention_extensions.years, EXCLUDED.years)",
        t=tenant_id,
        y=raised,
    )
    # Run the cron handler now (wrangler dev --test-scheduled).
    status, body = _request("GET", f"{API}/__scheduled?cron=0+*+*+*+*")
    assert status == 200, body
    deadline = time.monotonic() + 60
    state: list[Any] = []
    while time.monotonic() < deadline:
        state = _tenant_sql(
            tenant_id,
            "SELECT status FROM retention_extensions WHERE status = 'pending'",
        )
        if not state:
            break
        time.sleep(1)
    assert not state, "the sweep did not finish the extension"
    [(created, until)] = _tenant_sql(
        tenant_id,
        "SELECT created_at, retain_until FROM evidence_packs WHERE job_id = :j",
        j=job["id"],
    )
    assert (until - created).days >= 365 * raised


def test_a_submitted_job_is_in_the_audit_log_under_its_api_key() -> None:
    """Migration 0021: the trigger records the job with the request's actor."""
    _, job = submit(unique((FIXTURES / "born-digital-40p.pdf").read_bytes()))
    job = wait_for(job["id"])
    if job["evidence"] is None:
        pytest.skip("evidence store not configured (needed for the tenant id)")
    tenant_id = job["evidence"]["evidence_prefix"].split("/")[0]
    [(actor, action)] = _tenant_sql(
        tenant_id,
        "SELECT actor, action FROM audit_log WHERE target_id = :j",
        j=job["id"],
    )
    assert action == "jobs.insert"
    assert actor.startswith("api_key:"), actor
    # Reading the log needs members:manage, which this key does not hold.
    status, body = _json("GET", f"{API}/v1/audit")
    assert status == 403, body


MIGRATOR_URL = os.environ.get(
    "DATABASE_MIGRATOR_URL", "postgresql://migrator:migrator_dev@localhost:5432/mpa"
)


def test_a_closed_month_of_audit_log_is_exported_and_signed() -> None:
    """Migration 0022: the hourly cron exports a closed month to the Object Lock bucket
    (workers/pipeline auditexport.ts, mpa_pipeline.evidence.audit_export)."""
    from datetime import UTC, datetime

    from sqlalchemy import create_engine, text

    _, job = submit(unique((FIXTURES / "born-digital-40p.pdf").read_bytes()))
    job = wait_for(job["id"])
    if job["evidence"] is None:
        pytest.skip("evidence store not configured (needed for the export)")
    tenant_id = job["evidence"]["evidence_prefix"].split("/")[0]
    now = datetime.now(UTC)
    year, month = (
        (now.year, now.month - 2) if now.month > 2 else (now.year - 1, now.month + 10)
    )
    first = datetime(year, month, 1, tzinfo=UTC)
    label = f"{year:04d}-{month:02d}"

    # Only the trigger's owner may write audit rows: back-date three as the migrator.
    owner = create_engine(
        MIGRATOR_URL.replace("postgresql://", "postgresql+psycopg://")
    )
    with owner.begin() as conn:
        # Row-level security is forced on the owner too: act as the tenant.
        conn.execute(
            text("SELECT set_config('app.tenant_id', :t, true)"), {"t": tenant_id}
        )
        conn.execute(
            text("DELETE FROM audit_exports WHERE tenant_id = :t AND month = :m"),
            {"t": tenant_id, "m": first.date()},
        )
        for day in (3, 9, 20):
            conn.execute(
                text(
                    "INSERT INTO audit_log (tenant_id, occurred_at, actor, action,"
                    " target_table, target_id, after)"
                    " VALUES (:t, :at, 'system', 'sites.insert', 'sites', :id,"
                    " '{\"e2e\": true}'::jsonb)"
                ),
                {"t": tenant_id, "at": first.replace(day=day), "id": str(uuid.uuid4())},
            )
    owner.dispose()

    deadline = time.monotonic() + 90
    state: list[Any] = []
    while time.monotonic() < deadline:
        status, body = _request("GET", f"{API}/__scheduled?cron=0+*+*+*+*")
        assert status == 200, body
        time.sleep(2)
        state = _tenant_sql(
            tenant_id,
            "SELECT status, row_count, part_count, manifest_sha256, retain_until,"
            " last_error FROM audit_exports WHERE month = to_date(:m, 'YYYY-MM')",
            m=label,
        )
        if state and state[0][0] == "done":
            break
    assert state and state[0][0] == "done", state
    _, rows, parts, manifest, retain_until, _ = state[0]
    assert rows >= 3 and parts == 1 and len(manifest) == 64
    assert retain_until > now
    # Reading exports needs members:manage, which this key does not hold.
    assert _request("GET", f"{API}/v1/audit/exports")[0] == 403
