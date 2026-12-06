"""Tests for the public marketing routes: /v1/public/site-report and /v1/public/leads."""

import logging
import uuid

import pytest
from app.config import Settings, settings
from app.main import app
from app.routes import public
from app.services import public_intake
from fastapi.testclient import TestClient

SITE_REPORT = "/v1/public/site-report"
LEADS = "/v1/public/leads"

EMAIL = "jane.doe-secret@example.edu"


def site_report_body(**overrides):
    body = {
        "site_url": "https://www.example.edu",
        "email": EMAIL,
        "institution_type": "Public university or college",
        "consent": True,
        "source": "marketing-site",
    }
    body.update(overrides)
    return body


def lead_body(**overrides):
    body = {
        "name": "Jane Doe",
        "email": EMAIL,
        "institution": "Example University",
        "website": "https://www.example.edu",
        "role": "Accessibility coordinator",
        "message": "We would like to run a pilot this spring.",
        "source": "pilot",
        "consent": True,
    }
    body.update(overrides)
    return body


class RecordingSink:
    def __init__(self):
        self.records = []

    def send(self, record):
        self.records.append(record)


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
def public_settings(monkeypatch):
    """Turn both routes on with default limits, and start each test with no history."""
    monkeypatch.setattr(settings, "public_site_report_enabled", True)
    monkeypatch.setattr(settings, "public_leads_enabled", True)
    monkeypatch.setattr(settings, "public_site_report_per_domain_per_day", 1)
    monkeypatch.setattr(settings, "public_leads_per_ip_per_hour", 5)
    monkeypatch.setattr(settings, "crm_provider", "none")
    monkeypatch.setattr(settings, "captcha_provider", "none")
    public.limiter.reset()
    yield
    public.limiter.reset()
    app.dependency_overrides.clear()


@pytest.fixture
def sink():
    recording = RecordingSink()
    app.dependency_overrides[public_intake.get_lead_sink] = lambda: recording
    return recording


@pytest.fixture
def client():
    return TestClient(app)


def assert_message(response, status_code):
    assert response.status_code == status_code, response.text
    body = response.json()
    assert isinstance(body.get("message"), str)
    assert body["message"].strip()
    return body["message"]


# AC-1


class TestSiteReportAccepted:
    def test_valid_body_returns_202_and_report_id(self, client, sink):
        response = client.post(SITE_REPORT, json=site_report_body())

        assert response.status_code == 202, response.text
        body = response.json()
        assert set(body) == {"report_id"}
        assert str(uuid.UUID(body["report_id"])) == body["report_id"]

    def test_accepted_report_reaches_the_sink(self, client, sink):
        response = client.post(SITE_REPORT, json=site_report_body())

        assert response.status_code == 202
        assert len(sink.records) == 1
        record = sink.records[0]
        assert record.kind == "site_report"
        assert record.record_id == response.json()["report_id"]
        assert record.domain == "example.edu"
        assert record.source == "marketing-site"
        assert record.email == EMAIL


# AC-2


class TestSiteReportValidation:
    @pytest.mark.parametrize(
        "body",
        [
            site_report_body(consent=False),
            {k: v for k, v in site_report_body().items() if k != "consent"},
        ],
        ids=["consent-false", "consent-missing"],
    )
    def test_consent_false_or_missing_is_422(self, client, sink, body):
        message = assert_message(client.post(SITE_REPORT, json=body), 422)
        assert "confirm" in message.lower()
        assert sink.records == []

    @pytest.mark.parametrize("email", ["not-an-email", "jane@", "@example.edu", ""])
    def test_invalid_email_is_422(self, client, sink, email):
        message = assert_message(
            client.post(SITE_REPORT, json=site_report_body(email=email)), 422
        )
        assert "email" in message.lower()
        assert sink.records == []

    @pytest.mark.parametrize(
        "site_url",
        [
            "ftp://example.edu",
            "example.edu",
            "javascript:alert(1)",
            "https://",
            "https://localhost",
            "not a url",
            "http://[::1",
            "https://user@",
            "",
        ],
    )
    def test_site_url_that_is_not_an_http_host_is_422(self, client, sink, site_url):
        message = assert_message(
            client.post(SITE_REPORT, json=site_report_body(site_url=site_url)), 422
        )
        assert "website" in message.lower()
        assert sink.records == []

    def test_trailing_dot_host_is_accepted(self, client, sink):
        response = client.post(
            SITE_REPORT, json=site_report_body(site_url="https://example.edu.")
        )
        assert response.status_code == 202, response.text
        assert sink.records[0].domain == "example.edu"

    def test_bad_source_gets_the_generic_message(self, client, sink):
        message = assert_message(
            client.post(SITE_REPORT, json=site_report_body(source="x" * 65)), 422
        )
        assert "pilot" not in message.lower()
        assert sink.records == []

    def test_http_scheme_is_accepted(self, client, sink):
        response = client.post(
            SITE_REPORT, json=site_report_body(site_url="http://example.edu")
        )
        assert response.status_code == 202, response.text

    def test_invalid_json_is_422_with_message(self, client, sink):
        response = client.post(
            SITE_REPORT,
            content=b"{not json",
            headers={"Content-Type": "application/json"},
        )
        assert_message(response, 422)
        assert sink.records == []

    def test_non_object_json_is_422_with_message(self, client, sink):
        assert_message(client.post(SITE_REPORT, json=["a", "b"]), 422)

    def test_422_body_never_echoes_the_submitted_input(self, client, sink):
        bad = "jane.doe-secret@@example.edu"
        response = client.post(SITE_REPORT, json=site_report_body(email=bad))

        assert response.status_code == 422
        assert "jane.doe-secret" not in response.text


# AC-3


class TestSiteReportDomainLimit:
    def test_second_request_for_same_host_is_429(self, client, sink, clock):
        first = client.post(SITE_REPORT, json=site_report_body())
        second = client.post(SITE_REPORT, json=site_report_body())

        assert first.status_code == 202
        assert_message(second, 429)
        assert len(sink.records) == 1

    @pytest.mark.parametrize(
        "variant",
        [
            "https://EXAMPLE.edu",
            "https://example.edu:8443",
            "http://www.example.edu",
            "https://WWW.Example.EDU:443/some/page?x=1",
        ],
        ids=["case", "port", "www", "all"],
    )
    def test_normalized_hostname_shares_the_limit(self, client, sink, clock, variant):
        first = client.post(
            SITE_REPORT, json=site_report_body(site_url="https://example.edu")
        )
        second = client.post(SITE_REPORT, json=site_report_body(site_url=variant))

        assert first.status_code == 202
        assert second.status_code == 429

    def test_other_domain_is_still_allowed(self, client, sink, clock):
        client.post(SITE_REPORT, json=site_report_body())
        other = client.post(
            SITE_REPORT, json=site_report_body(site_url="https://other.edu")
        )
        assert other.status_code == 202

    def test_subdomain_other_than_www_is_its_own_host(self, client, sink, clock):
        client.post(SITE_REPORT, json=site_report_body())
        other = client.post(
            SITE_REPORT, json=site_report_body(site_url="https://library.example.edu")
        )
        assert other.status_code == 202

    def test_allowed_again_after_24_hours(self, client, sink, clock):
        assert client.post(SITE_REPORT, json=site_report_body()).status_code == 202
        clock.now += 24 * 60 * 60 - 1
        assert client.post(SITE_REPORT, json=site_report_body()).status_code == 429
        clock.now += 2
        assert client.post(SITE_REPORT, json=site_report_body()).status_code == 202

    def test_window_ends_exactly_24_hours_later(self, client, sink, clock):
        assert client.post(SITE_REPORT, json=site_report_body()).status_code == 202
        # The 429 one second early also runs the sweep, so the next request is
        # decided by the window check alone.
        clock.now += public.DAY_SECONDS - 1
        assert client.post(SITE_REPORT, json=site_report_body()).status_code == 429
        clock.now += 1
        assert client.post(SITE_REPORT, json=site_report_body()).status_code == 202

    def test_limit_comes_from_settings(self, client, sink, clock, monkeypatch):
        monkeypatch.setattr(settings, "public_site_report_per_domain_per_day", 2)
        assert client.post(SITE_REPORT, json=site_report_body()).status_code == 202
        assert client.post(SITE_REPORT, json=site_report_body()).status_code == 202
        assert client.post(SITE_REPORT, json=site_report_body()).status_code == 429

    def test_rejected_requests_do_not_use_up_the_limit(self, client, sink, clock):
        client.post(SITE_REPORT, json=site_report_body(consent=False))
        assert client.post(SITE_REPORT, json=site_report_body()).status_code == 202


class TestLimiter:
    def test_expired_keys_are_swept(self):
        fake = FakeClock()
        limiter = public.SlidingWindowLimiter(clock=fake)
        assert limiter.allow("leads", "a", 1, 60)
        fake.now += limiter.SWEEP_EVERY + 61
        assert limiter.allow("leads", "b", 1, 60)

        assert ("leads", "a") not in limiter._hits
        assert ("leads", "b") in limiter._hits

    def test_live_keys_survive_a_sweep(self):
        fake = FakeClock()
        limiter = public.SlidingWindowLimiter(clock=fake)
        assert limiter.allow("site-report", "a", 1, public.DAY_SECONDS)
        fake.now += limiter.SWEEP_EVERY + 1
        assert limiter.allow("site-report", "b", 1, public.DAY_SECONDS)

        assert not limiter.allow("site-report", "a", 1, public.DAY_SECONDS)


@pytest.mark.parametrize(
    "url, expected",
    [
        ("https://www.Example.edu:8080/path", "example.edu"),
        ("http://EXAMPLE.EDU", "example.edu"),
        ("https://example.edu.", "example.edu"),
        ("https://wwwexample.edu", "wwwexample.edu"),
        ("https://www2.example.edu", "www2.example.edu"),
    ],
)
def test_normalize_hostname(url, expected):
    assert public.normalize_hostname(url) == expected


# AC-4


class TestLeads:
    def test_valid_lead_returns_202_and_lead_id(self, client, sink):
        response = client.post(LEADS, json=lead_body())

        assert response.status_code == 202, response.text
        body = response.json()
        assert set(body) == {"lead_id"}
        assert str(uuid.UUID(body["lead_id"])) == body["lead_id"]
        assert len(sink.records) == 1
        record = sink.records[0]
        assert record.kind == "lead"
        assert record.record_id == body["lead_id"]
        assert record.source == "pilot"

    def test_optional_fields_may_be_left_out(self, client, sink):
        body = lead_body(source="contact")
        del body["website"]
        del body["role"]

        response = client.post(LEADS, json=body)

        assert response.status_code == 202, response.text
        assert sink.records[0].source == "contact"

    def test_blank_optional_fields_are_accepted(self, client, sink):
        response = client.post(
            LEADS,
            json=lead_body(email="pat@college.example.org", website="", role=""),
        )

        assert response.status_code == 202, response.text
        record = sink.records[0]
        assert record.domain is None
        assert record.fields["website"] is None

    def test_blank_website_logs_the_email_domain(self, client, caplog):
        caplog.set_level(logging.INFO)

        response = client.post(
            LEADS, json=lead_body(email="pat@college.example.org", website="")
        )

        assert response.status_code == 202, response.text
        assert "domain=college.example.org" in caplog.text
        assert "pat@" not in caplog.text

    @pytest.mark.parametrize(
        "overrides, word",
        [
            ({"source": "newsletter"}, "pilot"),
            ({"consent": False}, "confirm"),
            ({"email": "nope"}, "email"),
            ({"name": ""}, "name"),
            ({"institution": "  "}, "institution"),
            ({"message": ""}, "message"),
            ({"website": "ftp://example.edu"}, "website"),
        ],
    )
    def test_invalid_lead_is_422_with_message(self, client, sink, overrides, word):
        message = assert_message(client.post(LEADS, json=lead_body(**overrides)), 422)
        assert word in message.lower()
        assert sink.records == []

    def test_sixth_request_from_one_ip_in_an_hour_is_429(self, client, sink, clock):
        headers = {"X-Forwarded-For": "203.0.113.7"}
        for _ in range(5):
            assert client.post(
                LEADS, json=lead_body(), headers=headers
            ).status_code == (202)

        sixth = client.post(LEADS, json=lead_body(), headers=headers)

        assert_message(sixth, 429)
        assert len(sink.records) == 5

    def test_other_ip_is_still_allowed(self, client, sink, clock):
        for _ in range(5):
            client.post(LEADS, json=lead_body(), headers={"X-Forwarded-For": "1.1.1.1"})
        other = client.post(
            LEADS, json=lead_body(), headers={"X-Forwarded-For": "2.2.2.2"}
        )
        assert other.status_code == 202

    def test_first_forwarded_entry_is_the_key(self, client, sink, clock):
        for _ in range(5):
            client.post(
                LEADS,
                json=lead_body(),
                headers={"X-Forwarded-For": "198.51.100.1, 10.0.0.1"},
            )
        sixth = client.post(
            LEADS,
            json=lead_body(),
            headers={"X-Forwarded-For": " 198.51.100.1 ,10.0.0.99"},
        )
        assert sixth.status_code == 429

    def test_falls_back_to_the_peer_address(self, client, sink, clock):
        for _ in range(5):
            assert client.post(LEADS, json=lead_body()).status_code == 202
        assert client.post(LEADS, json=lead_body()).status_code == 429
        # TestClient's peer is "testclient"; a forwarded address is a different key.
        other = client.post(
            LEADS, json=lead_body(), headers={"X-Forwarded-For": "203.0.113.9"}
        )
        assert other.status_code == 202

    def test_allowed_again_after_an_hour(self, client, sink, clock):
        headers = {"X-Forwarded-For": "203.0.113.7"}
        for _ in range(5):
            client.post(LEADS, json=lead_body(), headers=headers)
        clock.now += 60 * 60 - 1
        assert client.post(LEADS, json=lead_body(), headers=headers).status_code == 429
        clock.now += 2
        assert client.post(LEADS, json=lead_body(), headers=headers).status_code == 202

    def test_window_ends_exactly_an_hour_later(self, client, sink, clock):
        headers = {"X-Forwarded-For": "203.0.113.7"}
        for _ in range(5):
            client.post(LEADS, json=lead_body(), headers=headers)
        clock.now += public.HOUR_SECONDS - 1
        assert client.post(LEADS, json=lead_body(), headers=headers).status_code == 429
        clock.now += 1
        assert client.post(LEADS, json=lead_body(), headers=headers).status_code == 202

    def test_limit_comes_from_settings(self, client, sink, clock, monkeypatch):
        monkeypatch.setattr(settings, "public_leads_per_ip_per_hour", 1)
        headers = {"X-Forwarded-For": "203.0.113.7"}
        assert client.post(LEADS, json=lead_body(), headers=headers).status_code == 202
        assert client.post(LEADS, json=lead_body(), headers=headers).status_code == 429

    def test_routes_keep_separate_limits(self, client, sink, clock, monkeypatch):
        monkeypatch.setattr(settings, "public_leads_per_ip_per_hour", 1)
        headers = {"X-Forwarded-For": "203.0.113.7"}
        assert (
            client.post(SITE_REPORT, json=site_report_body(), headers=headers)
        ).status_code == 202
        assert client.post(LEADS, json=lead_body(), headers=headers).status_code == 202


# AC-5


class TestDisabled:
    def test_site_report_disabled_is_503_and_sends_nothing(
        self, client, sink, monkeypatch
    ):
        monkeypatch.setattr(settings, "public_site_report_enabled", False)

        message = assert_message(client.post(SITE_REPORT, json=site_report_body()), 503)

        assert "not available yet" in message
        assert sink.records == []

    def test_leads_disabled_is_503_and_sends_nothing(self, client, sink, monkeypatch):
        monkeypatch.setattr(settings, "public_leads_enabled", False)

        message = assert_message(client.post(LEADS, json=lead_body()), 503)

        assert "not available yet" in message
        assert sink.records == []

    def test_disabled_wins_over_a_bad_body(self, client, sink, monkeypatch):
        monkeypatch.setattr(settings, "public_site_report_enabled", False)
        response = client.post(SITE_REPORT, json={})
        assert response.status_code == 503

    def test_each_flag_only_controls_its_own_route(self, client, sink, monkeypatch):
        monkeypatch.setattr(settings, "public_site_report_enabled", False)
        assert client.post(LEADS, json=lead_body()).status_code == 202

    def test_flags_default_to_off(self, monkeypatch):
        monkeypatch.delenv("PUBLIC_SITE_REPORT_ENABLED", raising=False)
        monkeypatch.delenv("PUBLIC_LEADS_ENABLED", raising=False)
        fresh = Settings(_env_file=None)
        assert fresh.public_site_report_enabled is False
        assert fresh.public_leads_enabled is False


# AC-6


class TestLoggingSink:
    def test_default_sink_is_logging_sink(self):
        assert isinstance(public_intake.get_lead_sink(), public_intake.LoggingLeadSink)

    def test_lead_log_has_source_and_domain_but_no_email(self, client, caplog, capfd):
        caplog.set_level(logging.INFO)

        response = client.post(
            LEADS,
            json=lead_body(website="https://www.example.edu"),
            headers={"X-Forwarded-For": "203.0.113.7"},
        )

        assert response.status_code == 202
        captured = capfd.readouterr()
        intake_lines = [
            r.getMessage() for r in caplog.records if r.name == public_intake.__name__
        ]
        assert len(intake_lines) == 1
        line = intake_lines[0]
        assert "source=pilot" in line
        assert "domain=example.edu" in line
        everything = caplog.text + captured.out + captured.err
        assert EMAIL not in everything
        assert "jane.doe-secret" not in everything
        assert "Jane Doe" not in everything

    def test_site_report_log_has_source_and_domain_but_no_email(
        self, client, caplog, capfd
    ):
        caplog.set_level(logging.INFO)

        response = client.post(SITE_REPORT, json=site_report_body())

        assert response.status_code == 202
        captured = capfd.readouterr()
        line = next(
            r.getMessage() for r in caplog.records if r.name == public_intake.__name__
        )
        assert "source=marketing-site" in line
        assert "domain=example.edu" in line
        everything = caplog.text + captured.out + captured.err
        assert EMAIL not in everything
        assert "jane.doe-secret" not in everything

    def test_lead_without_website_logs_the_email_domain_only(self, caplog):
        caplog.set_level(logging.INFO)
        record = public_intake.IntakeRecord(
            kind="lead",
            record_id="abc",
            source="contact",
            domain=None,
            email="someone@college.example.org",
            fields={},
        )

        public_intake.LoggingLeadSink().send(record)

        assert "domain=college.example.org" in caplog.text
        assert "someone" not in caplog.text

    def test_unknown_crm_provider_is_not_implemented(self, monkeypatch):
        monkeypatch.setattr(settings, "crm_provider", "hubspot")
        with pytest.raises(NotImplementedError):
            public_intake.get_lead_sink()


# AC-7


class TestCaptcha:
    def test_no_token_needed_when_provider_is_none(self, client, sink):
        assert client.post(SITE_REPORT, json=site_report_body()).status_code == 202
        assert client.post(LEADS, json=lead_body()).status_code == 202

    @pytest.mark.parametrize(
        "path, body",
        [(SITE_REPORT, site_report_body()), (LEADS, lead_body())],
        ids=["site-report", "leads"],
    )
    @pytest.mark.parametrize("token", [None, ""], ids=["missing", "empty"])
    def test_provider_set_and_no_token_is_400(
        self, client, sink, monkeypatch, path, body, token
    ):
        monkeypatch.setattr(settings, "captcha_provider", "turnstile")
        if token is not None:
            body = {**body, "captcha_token": token}

        assert_message(client.post(path, json=body), 400)
        assert sink.records == []

    def test_missing_token_does_not_use_up_the_limit(
        self, client, sink, clock, monkeypatch
    ):
        monkeypatch.setattr(settings, "captcha_provider", "turnstile")
        client.post(SITE_REPORT, json=site_report_body())
        monkeypatch.setattr(settings, "captcha_provider", "none")
        assert client.post(SITE_REPORT, json=site_report_body()).status_code == 202

    def test_failed_verification_is_400(self, client, sink, clock, monkeypatch):
        monkeypatch.setattr(settings, "captcha_provider", "turnstile")
        seen = []

        def reject(token, ip):
            seen.append((token, ip))
            return False

        monkeypatch.setattr(public, "verify_captcha", reject)

        message = assert_message(
            client.post(
                LEADS,
                json=lead_body(captcha_token="tok"),
                headers={"X-Forwarded-For": "203.0.113.7"},
            ),
            400,
        )

        assert "did not pass" in message
        assert seen == [("tok", "203.0.113.7")]
        assert sink.records == []

    def test_passed_verification_is_accepted(self, client, sink, monkeypatch):
        monkeypatch.setattr(settings, "captcha_provider", "turnstile")
        monkeypatch.setattr(public, "verify_captcha", lambda token, ip: True)

        response = client.post(SITE_REPORT, json=site_report_body(captcha_token="t"))

        assert response.status_code == 202, response.text

    def test_verify_captcha_none_accepts(self):
        assert public_intake.verify_captcha(None, "203.0.113.7") is True

    def test_verify_captcha_unknown_provider_is_not_implemented(self, monkeypatch):
        monkeypatch.setattr(settings, "captcha_provider", "turnstile")
        with pytest.raises(NotImplementedError):
            public_intake.verify_captcha("token", "203.0.113.7")


class TestStartupValidation:
    def test_default_providers_pass(self):
        public_intake.validate_intake_settings(Settings(_env_file=None))

    @pytest.mark.parametrize("field", ["crm_provider", "captcha_provider"])
    def test_unknown_provider_fails_at_startup(self, field):
        configured = Settings(_env_file=None, **{field: "acme"})
        with pytest.raises(NotImplementedError, match=field.upper()):
            public_intake.validate_intake_settings(configured)

    def test_startup_validation_checks_intake_providers(self, monkeypatch):
        from app import main

        monkeypatch.setattr(settings, "crm_provider", "acme")
        with pytest.raises(NotImplementedError):
            main._validate_startup_configuration()

    def test_env_names_map_to_settings(self, monkeypatch):
        monkeypatch.setenv("PUBLIC_SITE_REPORT_ENABLED", "true")
        monkeypatch.setenv("PUBLIC_LEADS_ENABLED", "true")
        monkeypatch.setenv("PUBLIC_SITE_REPORT_PER_DOMAIN_PER_DAY", "3")
        monkeypatch.setenv("PUBLIC_LEADS_PER_IP_PER_HOUR", "7")
        monkeypatch.setenv("CRM_PROVIDER", "None")
        monkeypatch.setenv("CAPTCHA_PROVIDER", " NONE ")
        monkeypatch.setenv("CAPTCHA_SECRET_KEY", "placeholder-value")

        fresh = Settings(_env_file=None)

        assert fresh.public_site_report_enabled is True
        assert fresh.public_leads_enabled is True
        assert fresh.public_site_report_per_domain_per_day == 3
        assert fresh.public_leads_per_ip_per_hour == 7
        assert fresh.crm_provider == "none"
        assert fresh.captcha_provider == "none"
        assert fresh.captcha_secret_key == "placeholder-value"


# AC-8


class TestNoAuthNeeded:
    def test_works_without_any_auth_header(self, client, sink):
        site = client.post(SITE_REPORT, json=site_report_body())
        lead = client.post(LEADS, json=lead_body())

        assert "authorization" not in {k.lower() for k in site.request.headers}
        assert "x-api-key" not in {k.lower() for k in site.request.headers}
        assert site.status_code == 202
        assert lead.status_code == 202

    def test_routes_declare_no_security_dependencies(self):
        paths = app.openapi()["paths"]
        public_paths = {p for p in paths if p.startswith("/v1/public/")}

        assert public_paths == {
            SITE_REPORT,
            LEADS,
            "/v1/public/pdf-check/presign",
            "/v1/public/pdf-check",
            "/v1/public/pdf-check/{check_id}",
        }
        for path in public_paths:
            for operation in paths[path].values():
                assert "security" not in operation
        for route in public.router.routes:
            assert route.dependencies == []
