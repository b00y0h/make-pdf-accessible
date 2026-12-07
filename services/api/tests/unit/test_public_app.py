"""The public slice of the API (app.public_app) and the object-store lead sink."""

import json
import uuid
from datetime import datetime, timezone

import pytest
from app.config import settings
from app.public_app import create_app
from app.routes import public
from app.services import public_intake
from app.services.public_intake import (
    IntakeRecord,
    LeadSinkUnavailable,
    ObjectStoreLeadSink,
)
from fastapi.testclient import TestClient

LEAD = {
    "name": "Jane Doe",
    "email": "jane.doe-secret@example.edu",
    "institution": "Example University",
    "website": "https://www.example.edu",
    "role": "Accessibility coordinator",
    "message": "We would like to run a pilot this spring.",
    "source": "pilot",
    "consent": True,
}
ORIGIN = "https://marketing.example"

app = None  # built per test by public_settings, after the settings are patched


class FakeS3:
    def __init__(self, fail: bool = False):
        self.fail = fail
        self.puts = []

    def put_object(self, **kwargs):
        if self.fail:
            raise RuntimeError("no credentials")
        self.puts.append(kwargs)


@pytest.fixture(autouse=True)
def public_settings(monkeypatch):
    global app
    monkeypatch.setattr(settings, "public_leads_enabled", True)
    monkeypatch.setattr(settings, "public_leads_per_ip_per_hour", 5)
    monkeypatch.setattr(settings, "captcha_provider", "none")
    monkeypatch.setattr(settings, "crm_provider", "store")
    monkeypatch.setattr(settings, "public_intake_bucket", "intake-bucket")
    monkeypatch.setattr(settings, "public_intake_prefix", "intake/")
    monkeypatch.setattr(settings, "cors_origins", [ORIGIN])
    public.limiter.reset()
    app = create_app()
    yield
    public.limiter.reset()
    app.dependency_overrides.clear()


@pytest.fixture
def s3():
    return FakeS3()


@pytest.fixture
def client(s3):
    app.dependency_overrides[public_intake.get_lead_sink] = lambda: (
        ObjectStoreLeadSink(client_factory=lambda: s3)
    )
    return TestClient(app)


class TestPublicApp:
    def test_health(self, client):
        response = client.get("/health")
        assert response.status_code == 200
        assert response.json()["status"] == "healthy"
        assert response.json()["public"]["leads"] is True

    def test_only_public_routes_are_served(self, client):
        for path in ("/v1/documents", "/docs", "/openapi.json", "/v1/auth/me"):
            response = client.get(path)
            assert response.status_code == 404, path
            assert response.json()["error"] == "http_404"
            assert isinstance(response.json()["message"], str)

    def test_errors_carry_a_message(self, client):
        response = client.post("/v1/public/leads", json={**LEAD, "consent": False})
        assert response.status_code == 422
        assert "contact you" in response.json()["message"]

    def test_cors_allows_the_marketing_origin_only(self, client):
        preflight = {
            "Access-Control-Request-Method": "POST",
            "Access-Control-Request-Headers": "content-type",
        }
        allowed = client.options(
            "/v1/public/leads", headers={"Origin": ORIGIN, **preflight}
        )
        assert allowed.status_code == 200
        assert allowed.headers["access-control-allow-origin"] == ORIGIN
        assert "access-control-allow-credentials" not in allowed.headers

        denied = client.options(
            "/v1/public/leads",
            headers={"Origin": "https://evil.example", **preflight},
        )
        assert "access-control-allow-origin" not in denied.headers


class TestObjectStoreSink:
    def test_accepted_lead_is_stored_as_json(self, client, s3):
        response = client.post("/v1/public/leads", json=LEAD)

        assert response.status_code == 202, response.text
        lead_id = response.json()["lead_id"]
        assert len(s3.puts) == 1
        put = s3.puts[0]
        assert put["Bucket"] == "intake-bucket"
        day = datetime.now(timezone.utc).strftime("%Y-%m-%d")
        assert put["Key"] == f"intake/lead/{day}/{lead_id}.json"
        assert put["ContentType"] == "application/json"
        stored = json.loads(put["Body"])
        assert stored["id"] == lead_id
        assert stored["email"] == LEAD["email"]
        assert stored["fields"]["message"] == LEAD["message"]
        assert stored["domain"] == "example.edu"

    def test_failed_store_returns_503_and_logs_no_personal_data(self, caplog):
        broken = FakeS3(fail=True)
        app.dependency_overrides[public_intake.get_lead_sink] = lambda: (
            ObjectStoreLeadSink(client_factory=lambda: broken)
        )
        response = TestClient(app).post("/v1/public/leads", json=LEAD)

        assert response.status_code == 503
        assert "try again" in response.json()["message"]
        assert "jane.doe-secret" not in caplog.text
        assert "example.edu" not in caplog.text

    def test_send_raises_when_the_store_fails(self):
        record = IntakeRecord(
            kind="lead",
            record_id=str(uuid.uuid4()),
            source="contact",
            domain=None,
            email="a@b.edu",
        )
        with pytest.raises(LeadSinkUnavailable):
            ObjectStoreLeadSink(client_factory=lambda: FakeS3(fail=True)).send(record)

    def test_store_provider_needs_a_bucket(self, monkeypatch):
        monkeypatch.setattr(settings, "public_intake_bucket", "")
        with pytest.raises(NotImplementedError, match="PUBLIC_INTAKE_BUCKET"):
            public_intake.validate_intake_settings(settings)

    def test_get_lead_sink_picks_the_store(self):
        assert isinstance(public_intake.get_lead_sink(), ObjectStoreLeadSink)
