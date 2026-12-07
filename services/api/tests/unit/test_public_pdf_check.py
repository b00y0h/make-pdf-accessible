"""Tests for the public PDF check routes: /v1/public/pdf-check*.

S3 is replaced by ``FakeS3``, an in-memory stand-in installed by monkeypatching
``boto3.client``. Presigning is delegated to a real boto3 client built with the
app's own arguments, so the URL tests see what a browser would get. The fixture
PDFs are built with ``pikepdf`` in each test.
"""

import io
import json
import uuid
from urllib.parse import parse_qs, urlsplit

import boto3
import pikepdf
import pytest
from app.config import Settings, settings
from app.main import app
from app.routes import public
from botocore.exceptions import ClientError, NoCredentialsError
from fastapi.testclient import TestClient
from pikepdf import Array, Dictionary, Name
from pydantic import ValidationError

PRESIGN = "/v1/public/pdf-check/presign"
CHECK = "/v1/public/pdf-check"
BUCKET = "test-pdf-temp"
MAX_BYTES = 26214400
DAY = 24 * 60 * 60

_real_boto3_client = boto3.client


def _client_error(code: str, operation: str) -> ClientError:
    return ClientError({"Error": {"Code": code, "Message": code}}, operation)


class FakeS3:
    """In-memory S3 holding ``{key: bytes}`` for one bucket."""

    def __init__(self):
        self.objects: dict[str, bytes] = {}
        self.calls: list[tuple[str, str]] = []
        self.client_kwargs: list[dict] = []
        self.presigned: list[tuple[str, dict, int]] = []
        self.puts: list[tuple[str, dict, dict]] = []
        self.on_head = None
        # Code S3 answers a conditional put with when the key already exists:
        # 412 PreconditionFailed, or 409 ConditionalRequestConflict while
        # another conditional write to the key is in flight.
        self.conditional_code = "PreconditionFailed"
        # When set, every conditional put fails with this code instead.
        self.conditional_put_error = None
        self.missing_code = "404"
        self.missing_get_code = "NoSuchKey"
        self.real = None

    def _check_bucket(self, bucket):
        assert bucket == BUCKET, f"unexpected bucket {bucket}"

    def head_object(self, Bucket, Key):
        self._check_bucket(Bucket)
        self.calls.append(("head_object", Key))
        if self.on_head:
            self.on_head()
        if Key not in self.objects:
            raise _client_error(self.missing_code, "HeadObject")
        return {"ContentLength": len(self.objects[Key])}

    def get_object(self, Bucket, Key):
        self._check_bucket(Bucket)
        self.calls.append(("get_object", Key))
        if Key not in self.objects:
            raise _client_error(self.missing_get_code, "GetObject")
        data = self.objects[Key]
        return {"Body": io.BytesIO(data), "ContentLength": len(data)}

    def put_object(self, Bucket, Key, Body, **kwargs):
        self._check_bucket(Bucket)
        self.calls.append(("put_object", Key))
        data = Body if isinstance(Body, bytes) else Body.encode()
        self.puts.append((Key, json.loads(data), kwargs))
        if kwargs.get("IfNoneMatch") == "*":
            if self.conditional_put_error:
                raise _client_error(self.conditional_put_error, "PutObject")
            if Key in self.objects:
                raise _client_error(self.conditional_code, "PutObject")
        self.objects[Key] = data
        return {}

    def generate_presigned_url(self, ClientMethod, Params=None, ExpiresIn=3600):
        self.presigned.append((ClientMethod, dict(Params or {}), ExpiresIn))
        return self.real.generate_presigned_url(
            ClientMethod, Params=Params, ExpiresIn=ExpiresIn
        )


@pytest.fixture
def s3(monkeypatch):
    fake = FakeS3()

    def fake_client(service_name, *args, **kwargs):
        assert service_name == "s3"
        fake.client_kwargs.append(kwargs)
        fake.real = _real_boto3_client(service_name, *args, **kwargs)
        return fake

    monkeypatch.setattr(boto3, "client", fake_client)
    return fake


class FakeClock:
    def __init__(self, start: float = 1_000_000.0):
        self.now = start

    def __call__(self) -> float:
        return self.now


@pytest.fixture
def clock(monkeypatch):
    fake = FakeClock()
    monkeypatch.setattr(public.limiter, "clock", fake)
    return fake


@pytest.fixture(autouse=True)
def check_settings(monkeypatch):
    monkeypatch.setattr(settings, "public_pdf_check_enabled", True)
    monkeypatch.setattr(settings, "public_pdf_check_per_ip_per_day", 5)
    monkeypatch.setattr(settings, "public_pdf_check_max_bytes", MAX_BYTES)
    monkeypatch.setattr(settings, "public_pdf_check_prefix", "public-checks/")
    monkeypatch.setattr(settings, "pdf_temp_bucket", BUCKET)
    monkeypatch.setattr(settings, "aws_region", "us-east-1")
    monkeypatch.setattr(settings, "aws_endpoint_url", None)
    # Fake credentials so presigning works offline; never real values. They are
    # in the environment (as on Lambda) and in settings, which reads that env.
    for name in ("AWS_SESSION_TOKEN", "AWS_SECURITY_TOKEN", "AWS_PROFILE"):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setenv("AWS_ACCESS_KEY_ID", "AKIDEXAMPLE")
    monkeypatch.setenv("AWS_SECRET_ACCESS_KEY", "test-secret-placeholder")
    monkeypatch.setattr(settings, "aws_access_key_id", "AKIDEXAMPLE")
    monkeypatch.setattr(settings, "aws_secret_access_key", "test-secret-placeholder")
    # boto3's default session caches the credentials it first resolves; start
    # each test with a fresh one so it reads this test's environment.
    monkeypatch.setattr(boto3, "DEFAULT_SESSION", None)
    monkeypatch.setattr(settings, "captcha_provider", "none")
    public.limiter.reset()
    yield
    public.limiter.reset()


@pytest.fixture
def client():
    return TestClient(app)


def assert_message(response, status_code):
    assert response.status_code == status_code, response.text
    body = response.json()
    assert isinstance(body.get("message"), str)
    assert body["message"].strip()
    return body["message"]


def assert_neutral(response):
    """AC-6: no body states that a file is or is not compliant."""
    text = json.dumps(response.json()).lower()
    assert "compliant" not in text
    assert "compliance" not in text
    assert "complian" not in text


# --- fixture PDFs ---------------------------------------------------------


def build_pdf(
    pages: int = 1,
    *,
    text: bool = False,
    font_only: bool = False,
    text_ops_only: bool = False,
    marked: bool = False,
    struct_tree: bool = False,
    xmp_title: str | None = None,
    info_title: str | None = None,
    lang: str | None = None,
    form_fields: int | None = None,
    pdfua_part: str | None = None,
) -> bytes:
    pdf = pikepdf.new()
    for _ in range(pages):
        pdf.add_blank_page()
    page = pdf.pages[0]
    font = pdf.make_indirect(
        Dictionary(Type=Name.Font, Subtype=Name.Type1, BaseFont=Name.Helvetica)
    )
    if text or font_only:
        page.Resources = Dictionary(Font=Dictionary(F1=font))
    if text or text_ops_only:
        page.Contents = pdf.make_stream(b"BT /F1 12 Tf 72 720 Td (Hello) Tj ET")
    if marked:
        pdf.Root.MarkInfo = Dictionary(Marked=True)
    if struct_tree:
        pdf.Root.StructTreeRoot = pdf.make_indirect(
            Dictionary(Type=Name.StructTreeRoot)
        )
    if lang is not None:
        pdf.Root.Lang = pikepdf.String(lang)
    if form_fields is not None:
        fields = Array()
        for i in range(form_fields):
            fields.append(
                pdf.make_indirect(Dictionary(FT=Name.Tx, T=pikepdf.String(f"field{i}")))
            )
        pdf.Root.AcroForm = Dictionary(Fields=fields)
    if xmp_title is not None or pdfua_part is not None:
        with pdf.open_metadata(
            set_pikepdf_as_editor=False, update_docinfo=False
        ) as meta:
            if xmp_title is not None:
                meta["dc:title"] = xmp_title
            if pdfua_part is not None:
                meta["{http://www.aiim.org/pdfua/ns/id/}part"] = pdfua_part
    if info_title is not None:
        pdf.docinfo["/Title"] = info_title
    out = io.BytesIO()
    pdf.save(out)
    return out.getvalue()


def new_check_id() -> str:
    return str(uuid.uuid4())


def upload(s3: FakeS3, data: bytes, check_id: str | None = None) -> str:
    check_id = check_id or new_check_id()
    s3.objects[f"public-checks/{check_id}.pdf"] = data
    return check_id


def run_check(client, s3, data: bytes):
    check_id = upload(s3, data)
    response = client.post(CHECK, json={"check_id": check_id})
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["id"] == check_id
    assert body["status"] == "completed", body
    return body["summary"]


# --- AC-1 presign ---------------------------------------------------------


class TestPresign:
    def test_returns_upload_url_and_check_id(self, client, s3):
        response = client.post(
            PRESIGN, json={"filename": "Syllabus.pdf", "byte_size": 12345}
        )

        assert response.status_code == 200, response.text
        body = response.json()
        assert set(body) == {"upload_url", "check_id"}
        assert str(uuid.UUID(body["check_id"])) == body["check_id"]
        assert uuid.UUID(body["check_id"]).version == 4

    def test_presigns_put_object_with_type_and_length(self, client, s3):
        response = client.post(
            PRESIGN, json={"filename": "Syllabus.pdf", "byte_size": 12345}
        )

        check_id = response.json()["check_id"]
        assert s3.presigned == [
            (
                "put_object",
                {
                    "Bucket": BUCKET,
                    "Key": f"public-checks/{check_id}.pdf",
                    "ContentType": "application/pdf",
                    "ContentLength": 12345,
                },
                s3.presigned[0][2],
            )
        ]
        assert 0 < s3.presigned[0][2] <= 3600

    def test_url_is_regional_virtual_host_with_signed_headers(self, client, s3):
        response = client.post(
            PRESIGN, json={"filename": "Syllabus.pdf", "byte_size": 12345}
        )

        body = response.json()
        url = urlsplit(body["upload_url"])
        assert url.scheme == "https"
        assert url.hostname == f"{BUCKET}.s3.us-east-1.amazonaws.com"
        assert url.path == f"/public-checks/{body['check_id']}.pdf"
        query = parse_qs(url.query)
        assert query["X-Amz-Algorithm"] == ["AWS4-HMAC-SHA256"]
        signed = query["X-Amz-SignedHeaders"][0].split(";")
        assert "content-type" in signed
        assert "content-length" in signed

    def test_url_carries_the_session_token_of_temporary_credentials(
        self, client, s3, monkeypatch
    ):
        # Lambda's role credentials are temporary: without the token the
        # browser's PUT is rejected.
        monkeypatch.setenv("AWS_SESSION_TOKEN", "test-session-token-placeholder")

        response = client.post(
            PRESIGN, json={"filename": "Syllabus.pdf", "byte_size": 10}
        )

        query = parse_qs(urlsplit(response.json()["upload_url"]).query)
        assert query["X-Amz-Security-Token"] == ["test-session-token-placeholder"]

    def test_url_host_follows_the_configured_region(self, client, s3, monkeypatch):
        monkeypatch.setattr(settings, "aws_region", "us-west-2")

        response = client.post(
            PRESIGN, json={"filename": "Syllabus.pdf", "byte_size": 10}
        )

        host = urlsplit(response.json()["upload_url"]).hostname
        assert host == f"{BUCKET}.s3.us-west-2.amazonaws.com"

    def test_endpoint_override_is_used_when_set(self, client, s3, monkeypatch):
        monkeypatch.setattr(settings, "aws_endpoint_url", "http://localhost:4566")

        client.post(PRESIGN, json={"filename": "Syllabus.pdf", "byte_size": 10})

        assert s3.client_kwargs[-1]["endpoint_url"] == "http://localhost:4566"

    def test_uppercase_extension_and_exact_limit_are_accepted(self, client, s3):
        response = client.post(
            PRESIGN, json={"filename": "REPORT.PDF", "byte_size": MAX_BYTES}
        )

        assert response.status_code == 200, response.text
        assert s3.presigned[0][1]["ContentLength"] == MAX_BYTES

    def test_presign_failure_is_503(self, client, s3, monkeypatch):
        def no_credentials(*args, **kwargs):
            raise NoCredentialsError()

        monkeypatch.setattr(s3, "generate_presigned_url", no_credentials)

        response = client.post(PRESIGN, json={"filename": "a.pdf", "byte_size": 10})

        message = assert_message(response, 503)
        assert "credential" not in message.lower()

    def test_filename_is_not_in_the_key_or_response(self, client, s3):
        response = client.post(
            PRESIGN, json={"filename": "secret-name.pdf", "byte_size": 10}
        )

        assert "secret-name" not in response.text
        assert "secret-name" not in s3.presigned[0][1]["Key"]


# --- AC-2 validation and rate limit ---------------------------------------


class TestPresignValidation:
    def test_one_byte_over_the_limit_is_422(self, client, s3):
        message = assert_message(
            client.post(
                PRESIGN, json={"filename": "big.pdf", "byte_size": MAX_BYTES + 1}
            ),
            422,
        )
        assert "25 MB" in message
        assert s3.presigned == []

    def test_byte_limit_comes_from_settings(self, client, s3, monkeypatch):
        monkeypatch.setattr(settings, "public_pdf_check_max_bytes", 100)

        message = assert_message(
            client.post(PRESIGN, json={"filename": "a.pdf", "byte_size": 101}), 422
        )
        assert "MB" in message
        ok = client.post(PRESIGN, json={"filename": "a.pdf", "byte_size": 100})
        assert ok.status_code == 200

    @pytest.mark.parametrize("byte_size", [0, -1, True, 1.5, "100", None])
    def test_byte_size_must_be_a_positive_integer(self, client, s3, byte_size):
        response = client.post(
            PRESIGN, json={"filename": "a.pdf", "byte_size": byte_size}
        )

        message = assert_message(response, 422)
        assert "size" in message.lower()
        assert "MB" not in message
        assert s3.presigned == []

    @pytest.mark.parametrize(
        "filename",
        ["notes.docx", "x.pdf.exe", "pdf", "report.pdfx", "", "   "],
    )
    def test_non_pdf_filename_is_422(self, client, s3, filename):
        response = client.post(PRESIGN, json={"filename": filename, "byte_size": 10})

        message = assert_message(response, 422)
        assert "pdf" in message.lower()
        assert s3.presigned == []

    def test_missing_fields_are_422(self, client, s3):
        assert_message(client.post(PRESIGN, json={}), 422)
        assert_message(client.post(PRESIGN, json={"filename": "a.pdf"}), 422)

    def test_body_that_is_not_json_is_422(self, client, s3):
        response = client.post(
            PRESIGN, content=b"not json", headers={"content-type": "application/json"}
        )

        assert_message(response, 422)

    def test_sixth_presign_from_one_ip_in_a_day_is_429(self, client, s3, clock):
        body = {"filename": "a.pdf", "byte_size": 10}
        for _ in range(5):
            assert client.post(PRESIGN, json=body).status_code == 200

        sixth = client.post(PRESIGN, json=body)

        assert_message(sixth, 429)
        assert_neutral(sixth)
        assert len(s3.presigned) == 5

    def test_limit_resets_after_a_day(self, client, s3, clock):
        body = {"filename": "a.pdf", "byte_size": 10}
        for _ in range(5):
            client.post(PRESIGN, json=body)
        clock.now += DAY - 1
        assert client.post(PRESIGN, json=body).status_code == 429

        clock.now += 1

        assert client.post(PRESIGN, json=body).status_code == 200

    def test_limit_is_per_ip(self, client, s3, clock):
        body = {"filename": "a.pdf", "byte_size": 10}
        for _ in range(5):
            client.post(PRESIGN, json=body, headers={"x-forwarded-for": "198.51.100.1"})

        other = client.post(
            PRESIGN, json=body, headers={"x-forwarded-for": "198.51.100.2"}
        )

        assert other.status_code == 200

    def test_limit_comes_from_settings(self, client, s3, clock, monkeypatch):
        monkeypatch.setattr(settings, "public_pdf_check_per_ip_per_day", 2)
        body = {"filename": "a.pdf", "byte_size": 10}

        assert client.post(PRESIGN, json=body).status_code == 200
        assert client.post(PRESIGN, json=body).status_code == 200
        assert client.post(PRESIGN, json=body).status_code == 429

    def test_rejected_requests_do_not_use_the_quota(self, client, s3, clock):
        for _ in range(6):
            client.post(PRESIGN, json={"filename": "a.docx", "byte_size": 10})

        response = client.post(PRESIGN, json={"filename": "a.pdf", "byte_size": 10})

        assert response.status_code == 200

    def test_captcha_is_not_required(self, client, s3, monkeypatch):
        monkeypatch.setattr(settings, "captcha_provider", "turnstile")

        response = client.post(PRESIGN, json={"filename": "a.pdf", "byte_size": 10})

        assert response.status_code == 200, response.text


# --- AC-3 and AC-4 check and result ---------------------------------------

SUMMARY_KEYS = {
    "page_count",
    "has_text_layer",
    "is_tagged",
    "title",
    "language",
    "is_form",
    "claims_pdfua",
    "estimated_cost",
}


class TestRunCheck:
    def test_completed_result_has_every_summary_key(self, client, s3):
        check_id = upload(s3, build_pdf(text=True))

        response = client.post(CHECK, json={"check_id": check_id})

        assert response.status_code == 200, response.text
        body = response.json()
        assert set(body) == {"id", "status", "summary"}
        assert body["id"] == check_id
        assert body["status"] == "completed"
        assert set(body["summary"]) == SUMMARY_KEYS
        assert set(body["summary"]["estimated_cost"]) == {
            "convert_html",
            "remediate_pdf",
            "verified",
        }
        assert_neutral(response)

    def test_result_is_stored_next_to_the_upload(self, client, s3):
        check_id = upload(s3, build_pdf())

        response = client.post(CHECK, json={"check_id": check_id})

        stored = json.loads(s3.objects[f"public-checks/{check_id}.json"])
        assert stored == response.json()

    def test_prefix_comes_from_settings(self, client, s3, monkeypatch):
        monkeypatch.setattr(settings, "public_pdf_check_prefix", "elsewhere/")
        check_id = new_check_id()
        s3.objects[f"elsewhere/{check_id}.pdf"] = build_pdf()

        response = client.post(CHECK, json={"check_id": check_id})

        assert response.json()["status"] == "completed"
        assert f"elsewhere/{check_id}.json" in s3.objects

    def test_cost_estimate_uses_calculator_rates(self, client, s3):
        summary = run_check(client, s3, build_pdf(pages=3))

        assert summary["page_count"] == 3
        candidate = summary["has_text_layer"] and not summary["is_form"]
        assert summary["estimated_cost"] == {
            # same price per page on both paths, shown for HTML candidates only
            "convert_html": 1.65 if candidate else None,
            "remediate_pdf": 1.65,
            "verified": 10.5,
        }

    @pytest.mark.parametrize(
        ("kwargs", "html"),
        [
            ({"pages": 3, "text": True}, 1.65),
            ({"pages": 3}, None),
            ({"pages": 3, "text": True, "form_fields": 1}, None),
            ({"pages": 31, "text": True}, None),
        ],
    )
    def test_html_is_priced_like_pdf_for_candidates(self, client, s3, kwargs, html):
        summary = run_check(client, s3, build_pdf(**kwargs))

        assert summary["estimated_cost"]["convert_html"] == html

    def test_second_post_returns_the_stored_result_without_rerunning(self, client, s3):
        check_id = upload(s3, build_pdf())
        first = client.post(CHECK, json={"check_id": check_id}).json()
        s3.objects[f"public-checks/{check_id}.pdf"] = b"replaced, not a pdf"
        s3.calls.clear()

        second = client.post(CHECK, json={"check_id": check_id})

        assert second.status_code == 200
        assert second.json() == first
        assert s3.calls == [("get_object", f"public-checks/{check_id}.json")]

    def test_unknown_check_id_is_404(self, client, s3):
        response = client.post(CHECK, json={"check_id": new_check_id()})

        assert "upload" in assert_message(response, 404).lower()
        assert_neutral(response)
        assert s3.puts == []

    def test_access_denied_is_503_not_404(self, client, s3):
        # The API role can list the bucket, so a missing key is a 404; a 403
        # means credentials, KMS or policy trouble and must not look like one.
        s3.missing_code = "403"
        s3.missing_get_code = "AccessDenied"

        response = client.post(CHECK, json={"check_id": new_check_id()})

        assert_message(response, 503)

    @pytest.mark.parametrize(
        "check_id", ["not-a-uuid", "../secret", "", 123, None, "a" * 36]
    )
    def test_malformed_check_id_is_422_and_reads_nothing(self, client, s3, check_id):
        response = client.post(CHECK, json={"check_id": check_id})

        assert_message(response, 422)
        assert s3.calls == []

    def test_non_canonical_uuid_maps_to_the_canonical_key(self, client, s3):
        check_id = upload(s3, build_pdf())

        response = client.post(CHECK, json={"check_id": check_id.upper()})

        assert response.status_code == 200
        assert response.json()["id"] == check_id

    def test_other_s3_errors_are_503(self, client, s3):
        s3.missing_code = "SlowDown"
        s3.missing_get_code = "SlowDown"

        response = client.post(CHECK, json={"check_id": new_check_id()})

        message = assert_message(response, 503)
        assert "SlowDown" not in message


class RuntimeKilled(BaseException):
    """Stands in for a Lambda timeout or out-of-memory kill mid-check."""


class TestRunsOnce:
    """A check id runs at most once, even when a run never finishes."""

    def test_marker_is_written_before_the_pdf_is_read(self, client, s3):
        check_id = upload(s3, build_pdf())
        pdf_key = f"public-checks/{check_id}.pdf"
        json_key = f"public-checks/{check_id}.json"

        client.post(CHECK, json={"check_id": check_id})

        assert s3.calls == [
            ("get_object", json_key),
            ("head_object", pdf_key),
            ("put_object", json_key),
            ("get_object", pdf_key),
            ("put_object", json_key),
        ]
        key, body, kwargs = s3.puts[0]
        assert body == {"id": check_id, "status": "processing"}
        assert kwargs.get("IfNoneMatch") == "*"
        assert s3.puts[1][1]["status"] == "completed"
        assert "IfNoneMatch" not in s3.puts[1][2]

    def test_stored_processing_marker_is_returned_without_reading_the_pdf(
        self, client, s3
    ):
        check_id = upload(s3, build_pdf())
        marker = {"id": check_id, "status": "processing"}
        s3.objects[f"public-checks/{check_id}.json"] = json.dumps(marker).encode()

        posted = client.post(CHECK, json={"check_id": check_id})
        fetched = client.get(f"{CHECK}/{check_id}")

        assert posted.status_code == 200
        assert posted.json() == marker
        assert fetched.json() == marker
        assert ("get_object", f"public-checks/{check_id}.pdf") not in s3.calls
        assert ("head_object", f"public-checks/{check_id}.pdf") not in s3.calls
        assert s3.puts == []

    @pytest.mark.parametrize(
        "conflict_code", ["PreconditionFailed", "ConditionalRequestConflict"]
    )
    def test_losing_the_race_for_the_marker_does_not_read_the_pdf(
        self, client, s3, conflict_code
    ):
        check_id = upload(s3, build_pdf())
        json_key = f"public-checks/{check_id}.json"
        marker = {"id": check_id, "status": "processing"}
        s3.conditional_code = conflict_code

        def other_instance_claims_it():
            s3.objects.setdefault(json_key, json.dumps(marker).encode())

        s3.on_head = other_instance_claims_it

        response = client.post(CHECK, json={"check_id": check_id})

        assert response.status_code == 200
        assert response.json() == marker
        assert ("get_object", f"public-checks/{check_id}.pdf") not in s3.calls
        assert json.loads(s3.objects[json_key]) == marker

    @pytest.mark.parametrize(
        "conflict_code", ["PreconditionFailed", "ConditionalRequestConflict"]
    )
    def test_losing_to_a_finished_run_returns_its_stored_result(
        self, client, s3, conflict_code
    ):
        # The other run already finished, so the stored body is a result the
        # losing call could not have made up: it must be returned as stored.
        check_id = upload(s3, build_pdf())
        json_key = f"public-checks/{check_id}.json"
        finished = {
            "id": check_id,
            "status": "failed",
            "error": "Stored by the run that won the race.",
        }
        s3.conditional_code = conflict_code

        def other_instance_finished():
            s3.objects.setdefault(json_key, json.dumps(finished).encode())

        s3.on_head = other_instance_finished

        response = client.post(CHECK, json={"check_id": check_id})

        assert response.status_code == 200
        assert response.json() == finished
        assert ("get_object", f"public-checks/{check_id}.pdf") not in s3.calls
        assert json.loads(s3.objects[json_key]) == finished

    @pytest.mark.parametrize("error_code", ["AccessDenied", "InternalError"])
    def test_other_errors_on_the_marker_write_are_503(self, client, s3, error_code):
        check_id = upload(s3, build_pdf())
        s3.conditional_put_error = error_code

        response = client.post(CHECK, json={"check_id": check_id})

        message = assert_message(response, 503)
        assert error_code not in message
        assert ("get_object", f"public-checks/{check_id}.pdf") not in s3.calls
        assert f"public-checks/{check_id}.json" not in s3.objects
        assert [key for key, _body, kwargs in s3.puts] == [
            f"public-checks/{check_id}.json"
        ]

    def test_a_run_that_dies_leaves_the_marker_and_is_not_repeated(
        self, client, s3, monkeypatch
    ):
        from app.services import pdf_check as service

        check_id = upload(s3, build_pdf())

        def runtime_killed(*args, **kwargs):
            raise RuntimeKilled()

        # Called directly: through the ASGI stack a BaseException arrives
        # wrapped in an exception group.
        with monkeypatch.context() as patch:
            patch.setattr(service, "check_bytes", runtime_killed)
            with pytest.raises(RuntimeKilled):
                service.run_check(service.get_s3_client(), check_id)
        s3.calls.clear()

        response = client.post(CHECK, json={"check_id": check_id})

        assert response.json() == {"id": check_id, "status": "processing"}
        assert ("get_object", f"public-checks/{check_id}.pdf") not in s3.calls


class TestFailedCheck:
    def test_unreadable_object_fails_with_an_error(self, client, s3):
        check_id = upload(s3, b"%PDF-1.7 this is not really a pdf")

        response = client.post(CHECK, json={"check_id": check_id})

        assert response.status_code == 200, response.text
        body = response.json()
        assert set(body) == {"id", "status", "error"}
        assert body["status"] == "failed"
        assert body["error"].strip()
        assert "pikepdf" not in body["error"].lower()
        assert "Error" not in body["error"]
        assert_neutral(response)

    def test_failed_result_is_stored_and_returned_by_get(self, client, s3):
        check_id = upload(s3, b"plain text")
        posted = client.post(CHECK, json={"check_id": check_id}).json()

        response = client.get(f"{CHECK}/{check_id}")

        assert response.status_code == 200
        assert response.json() == posted
        assert posted["status"] == "failed"

    def test_password_protected_pdf_fails_with_an_error(self, client, s3):
        pdf = pikepdf.new()
        pdf.add_blank_page()
        out = io.BytesIO()
        pdf.save(out, encryption=pikepdf.Encryption(owner="o", user="u"))
        check_id = upload(s3, out.getvalue())

        body = client.post(CHECK, json={"check_id": check_id}).json()

        assert body["status"] == "failed"
        assert "password" in body["error"].lower()

    def test_object_over_the_limit_fails_without_parsing(self, client, s3, monkeypatch):
        check_id = upload(s3, build_pdf())
        size = len(s3.objects[f"public-checks/{check_id}.pdf"])
        monkeypatch.setattr(settings, "public_pdf_check_max_bytes", size - 1)

        body = client.post(CHECK, json={"check_id": check_id}).json()

        assert body["status"] == "failed"
        assert "MB" in body["error"]
        assert ("get_object", f"public-checks/{check_id}.pdf") not in s3.calls

    def test_object_at_the_limit_is_checked(self, client, s3, monkeypatch):
        check_id = upload(s3, build_pdf())
        size = len(s3.objects[f"public-checks/{check_id}.pdf"])
        monkeypatch.setattr(settings, "public_pdf_check_max_bytes", size)

        body = client.post(CHECK, json={"check_id": check_id}).json()

        assert body["status"] == "completed"


class TestGetResult:
    def test_get_returns_the_posted_result(self, client, s3):
        check_id = upload(s3, build_pdf(text=True))
        posted = client.post(CHECK, json={"check_id": check_id}).json()

        response = client.get(f"{CHECK}/{check_id}")

        assert response.status_code == 200
        assert response.json() == posted
        assert_neutral(response)

    def test_unknown_id_is_404(self, client, s3):
        response = client.get(f"{CHECK}/{new_check_id()}")

        assert "upload" in assert_message(response, 404).lower()
        assert_neutral(response)

    @pytest.mark.parametrize(
        "check_id",
        ["not-a-uuid", "a" * 36, "12345678-1234-1234-1234-1234567890123"],
    )
    def test_malformed_id_is_404_and_reads_nothing(self, client, s3, check_id):
        response = client.get(f"{CHECK}/{check_id}")

        assert "upload" in assert_message(response, 404).lower()
        assert s3.calls == []

    def test_uploaded_but_not_checked_is_queued(self, client, s3):
        check_id = upload(s3, build_pdf())

        response = client.get(f"{CHECK}/{check_id}")

        assert response.status_code == 200
        assert response.json() == {"id": check_id, "status": "queued"}

    def test_other_s3_errors_are_503(self, client, s3):
        s3.missing_code = "SlowDown"
        s3.missing_get_code = "SlowDown"

        response = client.get(f"{CHECK}/{new_check_id()}")

        assert_message(response, 503)

    def test_get_does_not_run_the_check(self, client, s3):
        check_id = upload(s3, build_pdf())

        response = client.get(f"{CHECK}/{check_id}")

        assert response.status_code == 200
        assert f"public-checks/{check_id}.json" not in s3.objects
        assert ("get_object", f"public-checks/{check_id}.pdf") not in s3.calls


# --- AC-5 summary fields --------------------------------------------------


class TestSummaryFields:
    def test_tagged_needs_marked_and_struct_tree(self, client, s3):
        assert run_check(client, s3, build_pdf(marked=True, struct_tree=True))[
            "is_tagged"
        ]
        assert not run_check(client, s3, build_pdf(marked=True))["is_tagged"]
        assert not run_check(client, s3, build_pdf(struct_tree=True))["is_tagged"]
        assert not run_check(client, s3, build_pdf())["is_tagged"]

    def test_marked_false_is_not_tagged(self, client, s3):
        data = build_pdf(struct_tree=True)
        pdf = pikepdf.open(io.BytesIO(data))
        pdf.Root.MarkInfo = Dictionary(Marked=False)
        out = io.BytesIO()
        pdf.save(out)

        assert not run_check(client, s3, out.getvalue())["is_tagged"]

    def test_title_from_xmp(self, client, s3):
        summary = run_check(client, s3, build_pdf(xmp_title="Course Syllabus"))

        assert summary["title"] == "Course Syllabus"

    def test_title_from_info(self, client, s3):
        summary = run_check(client, s3, build_pdf(info_title="Annual Report"))

        assert summary["title"] == "Annual Report"

    def test_xmp_title_wins_over_info(self, client, s3):
        summary = run_check(
            client, s3, build_pdf(xmp_title="From XMP", info_title="From Info")
        )

        assert summary["title"] == "From XMP"

    def test_no_title_or_blank_title_is_null(self, client, s3):
        assert run_check(client, s3, build_pdf())["title"] is None
        assert run_check(client, s3, build_pdf(info_title="   "))["title"] is None

    def test_language_from_catalog(self, client, s3):
        assert run_check(client, s3, build_pdf(lang="en-US"))["language"] == "en-US"
        assert run_check(client, s3, build_pdf())["language"] is None
        assert run_check(client, s3, build_pdf(lang=""))["language"] is None

    def test_form_needs_fields(self, client, s3):
        assert run_check(client, s3, build_pdf(form_fields=1))["is_form"] is True
        assert run_check(client, s3, build_pdf(form_fields=2))["is_form"] is True
        assert run_check(client, s3, build_pdf(form_fields=0))["is_form"] is False
        assert run_check(client, s3, build_pdf())["is_form"] is False

    def test_pdfua_claim_from_xmp(self, client, s3):
        assert run_check(client, s3, build_pdf(pdfua_part="1"))["claims_pdfua"]
        assert not run_check(client, s3, build_pdf())["claims_pdfua"]
        assert not run_check(client, s3, build_pdf(xmp_title="Only a title"))[
            "claims_pdfua"
        ]

    def test_text_layer(self, client, s3):
        assert run_check(client, s3, build_pdf(text=True))["has_text_layer"] is True
        assert run_check(client, s3, build_pdf())["has_text_layer"] is False

    def test_empty_font_dictionary_is_not_text(self, client, s3):
        pdf = pikepdf.open(io.BytesIO(build_pdf()))
        pdf.pages[0].Resources = Dictionary(Font=Dictionary())
        out = io.BytesIO()
        pdf.save(out)

        assert run_check(client, s3, out.getvalue())["has_text_layer"] is False

    def test_text_operator_alone_counts_as_text(self, client, s3):
        summary = run_check(client, s3, build_pdf(text_ops_only=True))

        assert summary["has_text_layer"] is True

    def test_font_resource_alone_counts_as_text(self, client, s3):
        summary = run_check(client, s3, build_pdf(font_only=True))

        assert summary["has_text_layer"] is True

    def test_text_on_a_later_page_counts(self, client, s3):
        data = build_pdf(pages=3)
        pdf = pikepdf.open(io.BytesIO(data))
        pdf.pages[2].Contents = pdf.make_stream(b"BT 72 720 Td [(Hi)] TJ ET")
        out = io.BytesIO()
        pdf.save(out)

        assert run_check(client, s3, out.getvalue())["has_text_layer"] is True

    def test_page_count(self, client, s3):
        assert run_check(client, s3, build_pdf(pages=4))["page_count"] == 4


# --- AC-6 and AC-7 --------------------------------------------------------


class TestDisabled:
    @pytest.fixture(autouse=True)
    def disabled(self, monkeypatch):
        monkeypatch.setattr(settings, "public_pdf_check_enabled", False)

    def test_presign_is_503(self, client, s3):
        response = client.post(PRESIGN, json={"filename": "a.pdf", "byte_size": 10})

        assert_message(response, 503)
        assert_neutral(response)
        assert s3.presigned == []

    def test_check_is_503(self, client, s3):
        check_id = upload(s3, build_pdf())

        response = client.post(CHECK, json={"check_id": check_id})

        assert_message(response, 503)
        assert_neutral(response)
        assert s3.calls == []

    def test_get_is_503(self, client, s3):
        response = client.get(f"{CHECK}/{new_check_id()}")

        assert_message(response, 503)
        assert_neutral(response)
        assert s3.calls == []

    def test_disabled_wins_over_a_bad_body(self, client, s3):
        response = client.post(PRESIGN, json={"filename": "a.docx", "byte_size": -1})

        assert_message(response, 503)

    @pytest.mark.parametrize("prefix", ["", "public-checks", "/public-checks/", "/"])
    def test_prefix_must_be_a_folder_name_ending_in_a_slash(self, prefix):
        with pytest.raises(ValidationError):
            Settings(public_pdf_check_prefix=prefix)

    def test_prefix_accepts_a_folder(self):
        assert Settings(public_pdf_check_prefix="x/y/").public_pdf_check_prefix == (
            "x/y/"
        )

    def test_ships_disabled_with_documented_defaults(self):
        fields = type(settings).model_fields
        assert fields["public_pdf_check_enabled"].default is False
        assert fields["public_pdf_check_per_ip_per_day"].default == 5
        assert fields["public_pdf_check_max_bytes"].default == 26214400
        assert fields["public_pdf_check_prefix"].default == "public-checks/"


class TestNeutralWording:
    def test_tagged_pdfua_form_result_is_neutral(self, client, s3):
        check_id = upload(
            s3,
            build_pdf(
                text=True,
                marked=True,
                struct_tree=True,
                xmp_title="Tagged",
                lang="en",
                form_fields=1,
                pdfua_part="1",
            ),
        )

        posted = client.post(CHECK, json={"check_id": check_id})
        fetched = client.get(f"{CHECK}/{check_id}")

        assert posted.json()["summary"]["claims_pdfua"] is True
        assert_neutral(posted)
        assert_neutral(fetched)

    def test_validation_messages_are_neutral(self, client, s3):
        for response in (
            client.post(PRESIGN, json={"filename": "a.doc", "byte_size": 10}),
            client.post(PRESIGN, json={"filename": "a.pdf", "byte_size": 0}),
            client.post(CHECK, json={"check_id": "nope"}),
        ):
            assert_message(response, 422)
            assert_neutral(response)
