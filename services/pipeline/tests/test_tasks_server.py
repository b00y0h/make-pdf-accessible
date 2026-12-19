"""The pipeline Container's HTTP steps: split, tag-page, merge, evidence."""

from __future__ import annotations

import base64
import io
import json
import threading
import urllib.error
import urllib.request
from collections.abc import Iterator
from http.server import ThreadingHTTPServer
from typing import Any

import pikepdf
import pytest

from mpa_pipeline.engines import EngineError
from mpa_pipeline.engines.fake import FakeEngine
from mpa_pipeline.tasks.server import (
    InjectedFault,
    PipelineApp,
    RequestError,
    make_handler,
)
from mpa_pipeline.tasks.split import split_pdf
from tests.conftest import FIXTURES


def _open(data: bytes) -> pikepdf.Pdf:
    return pikepdf.open(io.BytesIO(data))


def test_split_returns_one_pdf_per_page(born_digital_pdf: bytes) -> None:
    result = split_pdf(born_digital_pdf)
    assert len(result.pages) == 40
    assert result.has_text_layer == [True] * 40
    for data in result.pages:
        with _open(data) as page:
            assert len(page.pages) == 1


def test_split_flags_scanned_pages() -> None:
    result = split_pdf((FIXTURES / "scanned-3p.pdf").read_bytes())
    assert result.has_text_layer == [False, False, False]


def test_split_rejects_non_pdf() -> None:
    with pytest.raises(EngineError) as info:
        split_pdf(b"not a pdf")
    assert info.value.error_code == "INVALID_INPUT"


def test_split_rejects_encrypted(born_digital_pdf: bytes) -> None:
    buffer = io.BytesIO()
    with _open(born_digital_pdf) as pdf:
        pdf.save(buffer, encryption=pikepdf.Encryption(owner="o", user=""))
    with pytest.raises(EngineError) as info:
        split_pdf(buffer.getvalue())
    assert info.value.error_code == "ENCRYPTED_PDF"


def test_tag_then_merge_round_trip(born_digital_pdf: bytes) -> None:
    app = PipelineApp(FakeEngine())
    split = app.split(born_digital_pdf)
    tagged = []
    for number, page_b64 in enumerate(split["page_pdfs_b64"], start=1):
        page_pdf, headers = app.tag_page(
            base64.b64decode(page_b64),
            {"page": str(number), "profile": "pdf_ua1_standard"},
        )
        assert headers["X-Engine"] == "fake"
        tagged.append(
            {"page_number": number, "pdf_b64": base64.b64encode(page_pdf).decode()}
        )
    # A partial job merges only the pages that succeeded.
    del tagged[6]
    merged = app.merge(
        json.dumps(
            {
                "doc_meta": {
                    "title": "Fixture",
                    "lang": "en",
                    "profile": "pdf_ua1_standard",
                },
                "pages": tagged,
            }
        ).encode()
    )
    with _open(merged) as pdf:
        assert len(pdf.pages) == 39
        assert str(pdf.Root.Lang) == "en"
        assert "/StructTreeRoot" in pdf.Root
    assert app.stats.snapshot()["tagged"] == 40


def test_fault_injection_needs_debug_flag(born_digital_pdf: bytes) -> None:
    page = base64.b64decode(
        PipelineApp(FakeEngine()).split(born_digital_pdf)["page_pdfs_b64"][0]
    )
    query = {"page": "1", "fail": "1"}
    PipelineApp(FakeEngine()).tag_page(page, query)  # ignored without the flag
    with pytest.raises(InjectedFault):
        PipelineApp(FakeEngine(), debug_faults=True).tag_page(page, query)


def test_tag_page_rejects_bad_parameters() -> None:
    with pytest.raises(RequestError):
        PipelineApp(FakeEngine()).tag_page(b"", {"page": "zero"})


def test_evidence_without_module_is_a_client_error() -> None:
    with pytest.raises(RequestError) as info:
        PipelineApp(FakeEngine()).run_evidence(b"{}")
    assert info.value.error_code == "EVIDENCE_NOT_CONFIGURED"


@pytest.fixture
def server() -> Iterator[str]:
    app = PipelineApp(
        FakeEngine(),
        evidence=lambda body: {"echo": body},
        evidence_inspector=lambda prefix: {"prefix": prefix},
        evidence_bundler=lambda prefix: b"PK" + prefix.encode(),
    )
    httpd = ThreadingHTTPServer(("127.0.0.1", 0), make_handler(app))
    thread = threading.Thread(target=httpd.serve_forever, daemon=True)
    thread.start()
    try:
        yield f"http://127.0.0.1:{httpd.server_address[1]}"
    finally:
        httpd.shutdown()
        httpd.server_close()


def _post(url: str, body: bytes) -> tuple[int, dict[str, str], bytes]:
    request = urllib.request.Request(url, data=body, method="POST")
    try:
        with urllib.request.urlopen(request) as response:
            return response.status, dict(response.headers), response.read()
    except urllib.error.HTTPError as error:
        return error.code, dict(error.headers), error.read()


def _get(url: str) -> Any:
    with urllib.request.urlopen(url) as response:
        return json.loads(response.read())


def test_http_routes(server: str, born_digital_pdf: bytes) -> None:
    assert _get(f"{server}/healthz") == {"ok": True}
    info = _get(f"{server}/info")
    assert info["engine"]["name"] == "fake"
    assert info["evidence"] is True

    status, _, body = _post(f"{server}/split", born_digital_pdf)
    assert status == 200
    first = base64.b64decode(json.loads(body)["page_pdfs_b64"][0])

    status, headers, body = _post(f"{server}/tag-page?page=1", first)
    assert status == 200
    assert headers["X-Engine"] == "fake"
    assert body.startswith(b"%PDF")

    status, _, body = _post(f"{server}/split", b"garbage")
    assert status == 422
    assert json.loads(body)["error_code"] == "INVALID_INPUT"

    status, _, body = _post(f"{server}/evidence", b'{"job_id": "x"}')
    assert status == 200
    assert json.loads(body) == {"echo": {"job_id": "x"}}

    status, headers, body = _post(
        f"{server}/evidence/bundle", b'{"evidence_prefix": "t/p/"}'
    )
    assert status == 200
    assert headers["Content-Type"] == "application/zip"
    assert body == b"PKt/p/"
    status, _, body = _post(f"{server}/evidence/bundle", b"{}")
    assert status == 422

    assert _post(f"{server}/nope", b"")[0] == 404
    assert _get(f"{server}/stats")["tagged"] == 1


def test_apply_review_route(server: str) -> None:
    from tests.test_describe import alts_of, tagged_page

    page = tagged_page(["Old words."])
    body = json.dumps(
        {
            "pdf_b64": base64.b64encode(page).decode(),
            "changes": [{"element_ref": "page:1/figure:1", "alt": "New words."}],
        }
    ).encode()
    status, _, answer = _post(f"{server}/apply-review", body)
    assert status == 200
    result = json.loads(answer)
    assert result["applied"] == ["page:1/figure:1"] and result["missing"] == []
    assert alts_of(base64.b64decode(result["pdf_b64"])) == ["New words."]
    assert _post(f"{server}/apply-review", b'{"changes": 1}')[0] == 422


def test_evidence_inspect_route(server: str) -> None:
    status, _, body = _post(
        f"{server}/evidence/inspect", json.dumps({"evidence_prefix": "t/e/"}).encode()
    )
    assert status == 200
    assert json.loads(body) == {"prefix": "t/e/"}
    status, _, body = _post(f"{server}/evidence/inspect", b"{}")
    assert status == 422
    assert json.loads(body)["error_code"] == "INVALID_INPUT"


def test_compare_engine_is_chosen_per_request(born_digital_pdf: bytes) -> None:
    from mpa_pipeline.engines.inhouse import InhouseEngine

    inhouse = InhouseEngine()
    app = PipelineApp(FakeEngine(), compare=[inhouse, FakeEngine()])
    assert app.info()["compare_engines"] == [
        {"name": "inhouse", "version": inhouse.version}
    ]
    page = split_pdf(born_digital_pdf).pages[0]
    _, main = app.tag_page(page, {"page": "1"})
    pdf, other = app.tag_page(page, {"page": "1", "engine": "inhouse"})
    assert main["X-Engine"] == "fake"
    assert other["X-Engine"] == "inhouse"
    merged = app.merge(
        json.dumps(
            {
                "doc_meta": {"title": "T", "lang": "en", "profile": "pdf_ua1_standard"},
                "pages": [
                    {"page_number": 1, "pdf_b64": base64.b64encode(pdf).decode()}
                ],
            }
        ).encode(),
        {"engine": "inhouse"},
    )
    with _open(merged) as out:
        assert "/StructTreeRoot" in out.Root
    with pytest.raises(RequestError) as info:
        app.tag_page(page, {"page": "1", "engine": "pdfix"})
    assert info.value.error_code == "ENGINE_UNKNOWN"


def test_aws_identity_route(server: str, monkeypatch: pytest.MonkeyPatch) -> None:
    from mpa_pipeline import aws

    monkeypatch.setattr(
        aws, "identity", lambda: {"arn": "arn:aws:sts::1:x", "account": "1"}
    )
    assert _get(f"{server}/aws/identity") == {"arn": "arn:aws:sts::1:x", "account": "1"}

    def unavailable() -> dict[str, str]:
        raise aws.AwsConfigError("aws_signing_helper failed: bad certificate")

    monkeypatch.setattr(aws, "identity", unavailable)
    with pytest.raises(urllib.error.HTTPError) as failure:
        _get(f"{server}/aws/identity")
    assert failure.value.code == 502
    assert json.loads(failure.value.read())["error_code"] == "AWS_UNAVAILABLE"


def test_bedrock_check_route(server: str, monkeypatch: pytest.MonkeyPatch) -> None:
    from mpa_pipeline import bedrock_check

    seen: list[list[str]] = []

    def fake_check(models: list[str]) -> dict[str, object]:
        names = bedrock_check.validate_models(models)
        seen.append(names)
        return {"ok": True, "models": [{"model": m, "ok": True} for m in names]}

    monkeypatch.setattr(bedrock_check, "check", fake_check)
    answer = _get(
        f"{server}/bedrock/check?model=us.anthropic.claude-haiku-5-5"
        "&model=us.anthropic.claude-opus-5-5"
    )
    assert answer["ok"] is True
    assert seen == [["us.anthropic.claude-haiku-5-5", "us.anthropic.claude-opus-5-5"]]
    with pytest.raises(urllib.error.HTTPError) as failure:
        _get(f"{server}/bedrock/check?model=anthropic.claude-opus-5-5")
    assert failure.value.code == 400
