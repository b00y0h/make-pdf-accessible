"""The html_first validator: axe-core and the Nu HTML Checker behind /validate."""

from __future__ import annotations

import json
import shutil
import threading
import urllib.request
from collections.abc import Iterator
from typing import Any
from http.server import ThreadingHTTPServer

import pytest

from mpa_pipeline.exports.html import Element, render_body
from mpa_pipeline.models import Profile
from mpa_pipeline.validation.html import HtmlValidator, parse_report
from mpa_pipeline.validation.models import ValidationError
from mpa_pipeline.validation.server import make_handler

RAW: dict[str, Any] = {
    "axe": {
        "version": "4.14.1",
        "violations": [
            {
                "id": "image-alt",
                "impact": "critical",
                "help": "Images need alt",
                "nodes": 2,
            }
        ],
        "passes": 12,
        "incomplete": [],
    },
    "nu": {
        "version": "26.11.28 (c15d66a)",
        "messages": [
            {"type": "error", "message": "Stray end tag “p”."},
            {"type": "error", "message": "Stray end tag “p”."},
            {"type": "info", "subType": "warning", "message": "Consider a lang."},
        ],
    },
}

GOOD = (
    '<!doctype html>\n<html lang="en">\n<head>\n<meta charset="utf-8">\n'
    "<title>Report</title>\n</head>\n<body>\n<main>\n"
    + render_body(
        [
            Element("H1", ["Annual report"]),
            Element("P", ["Some text."]),
            Element(
                "Table",
                [
                    Element("Caption", ["Totals"]),
                    Element("TR", [Element("TH", ["Year"]), Element("TH", ["Total"])]),
                    Element("TR", [Element("TD", ["2026"]), Element("TD", ["4"])]),
                ],
            ),
            Element("Figure", [], alt="A chart of totals"),
        ]
    )
    + "\n</main>\n</body>\n</html>\n"
)

needs_tools = pytest.mark.skipif(
    not HtmlValidator().available or shutil.which("java") is None,
    reason="Node, the validator-html node_modules or Java is not installed",
)


def test_axe_violations_and_nu_errors_are_failed_rules() -> None:
    result = parse_report(RAW, duration_ms=5)
    assert result.profile is Profile.HTML_FIRST
    assert result.validator.name == "axe-core+nu"
    assert result.validator.version == "4.14.1+26.11.28"
    assert not result.compliant
    assert [(f.clause, f.failed_checks) for f in result.failures] == [
        ("image-alt", 2),
        ("error", 2),
    ]
    assert result.failed_checks == 4
    assert result.report == RAW


def test_a_clean_report_is_compliant() -> None:
    raw = {
        "axe": {**RAW["axe"], "violations": []},
        "nu": {"version": "1", "messages": []},
    }
    assert parse_report(raw, duration_ms=1).compliant


def test_an_unreadable_report_is_a_validator_error() -> None:
    with pytest.raises(ValidationError) as error:
        parse_report({"axe": {}}, duration_ms=1)
    assert error.value.error_code == "VALIDATOR_ERROR"


def test_pdf_profiles_are_not_the_html_validators() -> None:
    with pytest.raises(ValidationError) as error:
        HtmlValidator().validate_bytes(b"<p>x</p>", Profile.PDF_UA1_STANDARD)
    assert error.value.error_code == "PROFILE_NOT_SUPPORTED"


@needs_tools
def test_the_builders_page_passes_and_a_broken_page_fails() -> None:
    validator = HtmlValidator()
    good = validator.validate_bytes(GOOD.encode(), Profile.HTML_FIRST)
    assert good.compliant, good.failures
    bad = validator.validate_bytes(
        b"<html><body><img src=x.png><a href='#'></a></body></html>", Profile.HTML_FIRST
    )
    clauses = {f.clause for f in bad.failures}
    assert {"image-alt", "link-name", "html-has-lang"} <= clauses
    assert "error" in clauses  # Nu: no doctype, no title


class _NoVeraPdf:
    version = "0"

    def validate_bytes(self, pdf: bytes, profile: Profile) -> object:
        raise AssertionError("html_first must not reach veraPDF")


@pytest.fixture
def base_url() -> Iterator[str]:
    class Stub(HtmlValidator):
        available = True

        def validate_bytes(self, html: bytes, profile: Profile):  # type: ignore[no-untyped-def]
            return parse_report(RAW, duration_ms=1)

    handler = make_handler(_NoVeraPdf(), 1024, Stub())  # type: ignore[arg-type]
    server = ThreadingHTTPServer(("127.0.0.1", 0), handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    yield f"http://127.0.0.1:{server.server_address[1]}"
    server.shutdown()
    server.server_close()


def test_the_server_sends_html_first_to_the_html_validator(base_url: str) -> None:
    request = urllib.request.Request(
        f"{base_url}/validate?profile=html_first",
        data=b"<!doctype html><title>x</title>",
        headers={"Content-Type": "text/html"},
        method="POST",
    )
    with urllib.request.urlopen(request, timeout=10) as response:  # noqa: S310
        body = json.loads(response.read())
    assert body["validator"]["name"] == "axe-core+nu"
    with urllib.request.urlopen(
        f"{base_url}/healthz", timeout=10
    ) as response:  # noqa: S310
        assert json.loads(response.read())["html"] is True
