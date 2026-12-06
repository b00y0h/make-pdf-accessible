"""The validator-verapdf HTTP service."""

from __future__ import annotations

import http.client
import json
import threading
import urllib.error
import urllib.request
from collections.abc import Iterator
from http.server import ThreadingHTTPServer
from pathlib import Path
from typing import Any

import pytest

from mpa_pipeline.models import Profile
from mpa_pipeline.validation import ValidationError, ValidationResult, parse_report
from mpa_pipeline.validation.server import make_handler

REPORT = json.loads(
    (Path(__file__).parent / "fixtures" / "verapdf" / "ua1-failed.json").read_text()
)


class StubVeraPdf:
    version = "1.30.4"

    def validate_bytes(self, pdf: bytes, profile: Profile) -> ValidationResult:
        if profile == Profile.HTML_FIRST:
            raise ValidationError("PROFILE_NOT_SUPPORTED", "html_first")
        if not pdf.startswith(b"%PDF-"):
            raise ValidationError("INVALID_PDF", "body is not a PDF")
        return parse_report(REPORT, profile=profile, version=self.version)


@pytest.fixture
def base_url() -> Iterator[str]:
    handler = make_handler(StubVeraPdf(), max_bytes=1024 * 1024)  # type: ignore[arg-type]
    server = ThreadingHTTPServer(("127.0.0.1", 0), handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    yield f"http://127.0.0.1:{server.server_address[1]}"
    server.shutdown()
    server.server_close()


def call(url: str, body: bytes | None = None) -> tuple[int, dict[str, Any]]:
    request = urllib.request.Request(
        url,
        data=body,
        method="POST" if body is not None else "GET",
        headers={"Content-Type": "application/pdf"},
    )
    try:
        with urllib.request.urlopen(request, timeout=10) as response:  # noqa: S310
            return response.status, json.loads(response.read())
    except urllib.error.HTTPError as error:
        return error.code, json.loads(error.read())


def test_healthz(base_url: str) -> None:
    status, body = call(base_url + "/healthz")
    assert status == 200
    assert body["validator"] == {"name": "verapdf", "version": "1.30.4"}


def test_validate(base_url: str, born_digital_pdf: bytes) -> None:
    status, body = call(
        base_url + "/validate?profile=pdf_ua1_standard", born_digital_pdf
    )
    assert status == 200
    result = ValidationResult.model_validate(body)
    assert result.compliant is False
    assert result.report == REPORT


@pytest.mark.parametrize(
    ("query", "payload", "status", "code"),
    [
        ("profile=html_first", b"%PDF-1.7", 422, "PROFILE_NOT_SUPPORTED"),
        ("profile=pdf_ua1_standard", b"not a pdf", 422, "INVALID_PDF"),
        ("profile=nope", b"%PDF-1.7", 400, "BAD_REQUEST"),
        ("", b"%PDF-1.7", 400, "BAD_REQUEST"),
    ],
)
def test_errors(
    base_url: str, query: str, payload: bytes, status: int, code: str
) -> None:
    got, body = call(f"{base_url}/validate?{query}", payload)
    assert got == status
    assert body["error_code"] == code


def test_too_large_is_refused_before_the_body(base_url: str) -> None:
    # Announce a body over the limit and send none of it: the service must answer
    # from the headers alone (sending the body would race the server's close).
    host, port = base_url.removeprefix("http://").split(":")
    connection = http.client.HTTPConnection(host, int(port), timeout=10)
    connection.putrequest("POST", "/validate?profile=pdf_ua1_standard")
    connection.putheader("Content-Type", "application/pdf")
    connection.putheader("Content-Length", str(2 * 1024 * 1024))
    connection.endheaders()
    response = connection.getresponse()
    assert response.status == 413
    assert response.getheader("Connection") == "close"
    assert json.loads(response.read())["error_code"] == "PAYLOAD_TOO_LARGE"
    connection.close()
