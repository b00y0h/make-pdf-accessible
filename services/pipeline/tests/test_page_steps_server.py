"""The OCR and describe routes of the pipeline server, and tag-page with OCR text."""

from __future__ import annotations

import base64
import json
import threading
import urllib.error
import urllib.request
from collections.abc import Iterator
from http.server import ThreadingHTTPServer
from typing import Any

import pytest

from mpa_pipeline.describe.describers import StubDescriber
from mpa_pipeline.engines.fake import FakeEngine
from mpa_pipeline.tasks import ocr
from mpa_pipeline.tasks.server import PipelineApp, RequestError, make_handler
from tests.test_describe import alts_of, tagged_page

needs_ocr = pytest.mark.skipif(
    not ocr.ocr_available(), reason="OCRmyPDF or tesseract is not installed"
)


def _serve(app: PipelineApp) -> Iterator[str]:
    httpd = ThreadingHTTPServer(("127.0.0.1", 0), make_handler(app))
    thread = threading.Thread(target=httpd.serve_forever, daemon=True)
    thread.start()
    try:
        yield f"http://127.0.0.1:{httpd.server_address[1]}"
    finally:
        httpd.shutdown()
        httpd.server_close()


@pytest.fixture
def server() -> Iterator[str]:
    yield from _serve(PipelineApp(FakeEngine(), describer=StubDescriber()))


@pytest.fixture
def server_no_describer() -> Iterator[str]:
    yield from _serve(PipelineApp(FakeEngine(), describer=None))


def _post(
    url: str, body: bytes, content_type: str = "application/pdf"
) -> tuple[int, dict[str, str], bytes]:
    request = urllib.request.Request(
        url, data=body, method="POST", headers={"Content-Type": content_type}
    )
    try:
        with urllib.request.urlopen(request) as response:
            return response.status, dict(response.headers), response.read()
    except urllib.error.HTTPError as error:
        return error.code, dict(error.headers), error.read()


def _get(url: str) -> Any:
    with urllib.request.urlopen(url) as response:
        return json.loads(response.read())


def test_info_reports_ocr_and_describer(server: str) -> None:
    info = _get(f"{server}/info")
    assert info["describer"] == {
        "mode": "stub",
        "model": "stub",
        "prompt_version": "alt_text.v1",
    }
    assert info["ocr"]["engine"] == "ocrmypdf"
    assert info["ocr"]["available"] is ocr.ocr_available()


@needs_ocr
def test_ocr_then_tag_with_page_text(server: str, scanned_text_page: bytes) -> None:
    status, _, body = _post(f"{server}/ocr-page?page=1&lang=en", scanned_text_page)
    assert status == 200
    result = json.loads(body)
    assert result["page_text"]["source"] == "ocr"
    assert result["confidence"] > 0.8
    assert result["lang"] == "eng"
    blocks = len(result["page_text"]["blocks"])
    assert blocks >= 1

    payload = json.dumps(
        {"pdf_b64": result["pdf_b64"], "page_text": result["page_text"]}
    ).encode()
    status, headers, _ = _post(
        f"{server}/tag-page?page=1&profile=pdf_ua1_standard&lang=en",
        payload,
        "application/json",
    )
    assert status == 200
    assert headers["X-Ocr-Required"] == "0"
    assert headers["X-Struct-Elements"] == str(blocks)


def test_ocr_page_unavailable_is_a_client_error(
    server: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(ocr, "ocr_available", lambda: False)
    status, _, body = _post(f"{server}/ocr-page?page=1", b"%PDF-1.7")
    assert status == 422
    assert json.loads(body)["error_code"] == "OCR_UNAVAILABLE"


def test_tag_page_json_rejects_bad_body(server: str) -> None:
    status, _, body = _post(
        f"{server}/tag-page?page=1", b'{"nope": 1}', "application/json"
    )
    assert status == 422
    assert json.loads(body)["error_code"] == "INVALID_INPUT"


def test_describe_page_route(server: str) -> None:
    status, _, body = _post(
        f"{server}/describe-page?page=4&lang=en", tagged_page([None])
    )
    assert status == 200
    result = json.loads(body)
    assert result["describer"]["mode"] == "stub"
    (figure,) = result["figures"]
    assert figure["element_ref"] == "page:4/figure:1"
    assert figure["needs_review"] is True
    assert alts_of(base64.b64decode(result["pdf_b64"])) == [figure["alt"]]


def test_describe_page_off(server_no_describer: str) -> None:
    status, _, body = _post(
        f"{server_no_describer}/describe-page?page=1", tagged_page([None])
    )
    assert status == 422
    assert json.loads(body)["error_code"] == "DESCRIBER_OFF"


def test_describe_page_needs_page_number() -> None:
    app = PipelineApp(FakeEngine(), describer=StubDescriber())
    with pytest.raises(RequestError):
        app.describe_page(tagged_page([None]), {})
