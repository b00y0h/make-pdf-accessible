"""The remediation plan as PDF/UA-1 (Inventory Spec 4: plan.pdf)."""

from __future__ import annotations

import io
import json
import os
import shutil
import threading
import urllib.request
from collections.abc import Iterator
from http.server import ThreadingHTTPServer
from typing import Any

import pikepdf
import pytest

from mpa_pipeline.engines.fake import FakeEngine
from mpa_pipeline.exports.plan_pdf import MAX_ROWS, plan_html, render_plan_pdf
from mpa_pipeline.models import Profile
from mpa_pipeline.tasks.server import PipelineApp, RequestError, make_handler
from mpa_pipeline.validation import VeraPdf


def sample_plan(rows: int = 12, items: int | None = None) -> dict[str, Any]:
    decisions = ["remediate_pdf", "convert_html", "archive", "review"]
    return {
        "site": {"base_url": "https://example.edu", "name": "Example University"},
        "plan": "team",
        "generated_at": "2026-12-07T19:00:00Z",
        "compliance_date": "2027-04-26",
        "totals": {
            "items": rows if items is None else items,
            "pages": 240,
            "estimated_cost_cents": 12345,
            "estimated_manual_cost_cents": 120000,
        },
        "by_decision": {
            "remediate_pdf": {
                "items": 6,
                "pages": 120,
                "estimated_cost_cents": 12345,
                "estimated_manual_cost_cents": 60000,
            },
            "none": {"items": 1, "pages": 0},
        },
        "rows": [
            {
                "url": f"https://example.edu/docs/file-{i}.pdf",
                "title": f"Handbook <{i}> & guide" if i % 2 else None,
                "pages": i + 1,
                "decision": decisions[i % 4],
                "priority": i % 5 + 1,
                "estimated_cost_cents": i * 37,
                "owner": "Registrar" if i % 3 else None,
            }
            for i in range(rows)
        ],
    }


def test_html_is_escaped_labelled_and_structured() -> None:
    html = plan_html(sample_plan())
    assert '<html lang="en">' in html
    assert "<title>Accessibility remediation plan: Example University</title>" in html
    assert "Handbook &lt;1&gt; &amp; guide" in html
    assert "<1>" not in html
    assert html.count("<caption>") == 2
    assert '<th scope="col">Decision</th>' in html
    assert "Remediate the PDF" in html and "Not yet decided" in html
    assert "$123.45" in html and "$1,200.00" in html
    assert "Every document, in the recommended order." in html


def test_a_long_plan_lists_the_first_rows_and_points_at_the_csv() -> None:
    html = plan_html(sample_plan(rows=MAX_ROWS + 5, items=50_000))
    assert html.count('<th scope="row"><span class="title">') == MAX_ROWS
    assert "the full list of 50,000 is in the CSV export" in html


def test_the_pdf_is_tagged_pdf_ua_1() -> None:
    pdf = pikepdf.open(io.BytesIO(render_plan_pdf(sample_plan())))
    root = pdf.Root
    assert root.MarkInfo.Marked
    assert "/StructTreeRoot" in root
    assert str(root.Lang) == "en"
    with pdf.open_metadata() as meta:
        assert meta.get("pdfuaid:part") == "1"
        assert "Example University" in str(meta.get("dc:title"))


@pytest.mark.skipif(
    not (shutil.which(os.environ.get("VERAPDF_BIN", "verapdf"))),
    reason="veraPDF is not installed (CI checks this against the validator service)",
)
def test_the_pdf_passes_verapdf(tmp_path: Any) -> None:
    result = VeraPdf().validate_bytes(
        render_plan_pdf(sample_plan(40)), Profile.PDF_UA1_STANDARD
    )
    assert result.compliant, result


@pytest.fixture
def server() -> Iterator[str]:
    httpd = ThreadingHTTPServer(
        ("127.0.0.1", 0), make_handler(PipelineApp(FakeEngine()))
    )
    thread = threading.Thread(target=httpd.serve_forever, daemon=True)
    thread.start()
    try:
        yield f"http://127.0.0.1:{httpd.server_address[1]}"
    finally:
        httpd.shutdown()
        httpd.server_close()


def test_the_route_returns_a_pdf(server: str) -> None:
    request = urllib.request.Request(
        f"{server}/plan-pdf", data=json.dumps(sample_plan()).encode(), method="POST"
    )
    with urllib.request.urlopen(request) as response:
        assert response.headers["Content-Type"] == "application/pdf"
        assert response.read().startswith(b"%PDF-")


def test_the_route_rejects_bad_input() -> None:
    app = PipelineApp(FakeEngine())
    with pytest.raises(RequestError):
        app.plan_pdf(b"not json")
    with pytest.raises(RequestError):
        app.plan_pdf(b'{"rows": "x"}')
