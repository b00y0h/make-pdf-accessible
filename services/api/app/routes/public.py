"""Public routes for the marketing site: free site reports and pilot/contact leads.

These routes need no API key or session. Each one:

1. returns 503 while its ``PUBLIC_*_ENABLED`` setting is off (the default);
2. validates the JSON body itself, so a 422 carries one plain ``message`` the
   form can show, and never echoes what the visitor typed;
3. returns 400 when ``CAPTCHA_PROVIDER`` is set and no ``captcha_token`` came;
4. applies its rate limit, counting only requests that got this far;
5. hands the request to the lead sink and returns 202.

Rate limits live in memory, per process. On Lambda every warm instance keeps its
own counts, so the limits are a courtesy for the scaffold, not a guarantee. A
durable limiter is needed before these routes are enabled in production.

The client IP is the first ``X-Forwarded-For`` entry, falling back to the peer
address. A client can set that header itself unless the edge overwrites it, so
which hop to trust has to be settled before ``PUBLIC_LEADS_ENABLED`` goes on.
"""

import json
import re
import time
import uuid
from collections import defaultdict, deque
from typing import Any, Callable, Literal, Optional
from urllib.parse import urlsplit

from fastapi import APIRouter, Depends, HTTPException, Request, status
from pydantic import (
    BaseModel,
    ConfigDict,
    EmailStr,
    Field,
    ValidationError,
    field_validator,
)

from ..config import settings
from ..services.public_intake import (
    IntakeRecord,
    LeadSink,
    forward_to_crm,
    get_lead_sink,
    verify_captcha,
)

router = APIRouter(prefix="/public", tags=["public"])

# Starlette renamed the 422 constant; the number is stable across versions.
UNPROCESSABLE = 422
DAY_SECONDS = 24 * 60 * 60
HOUR_SECONDS = 60 * 60

_HOSTNAME = re.compile(r"^[a-z0-9-]+(\.[a-z0-9-]+)+$")


class SlidingWindowLimiter:
    """In-memory sliding-window limiter keyed by ``(route, key)``. Per process."""

    SWEEP_EVERY = 10 * 60

    def __init__(self, clock: Callable[[], float] = time.monotonic):
        self.clock = clock
        self._hits: dict[tuple[str, str], deque] = defaultdict(deque)
        self._windows: dict[str, float] = {}
        self._last_sweep: Optional[float] = None

    def allow(self, route: str, key: str, limit: int, window: float) -> bool:
        """Record a hit and return True, or return False when the key is at its limit."""
        now = self.clock()
        self._windows[route] = window
        self._sweep(now)
        hits = self._hits[(route, key)]
        while hits and hits[0] <= now - window:
            hits.popleft()
        if len(hits) >= limit:
            return False
        hits.append(now)
        return True

    def _sweep(self, now: float) -> None:
        """Drop keys whose newest hit has left its window, so memory stays bounded."""
        if self._last_sweep is not None and now - self._last_sweep < self.SWEEP_EVERY:
            return
        self._last_sweep = now
        for route_key in list(self._hits):
            hits = self._hits[route_key]
            if not hits or hits[-1] <= now - self._windows.get(route_key[0], 0):
                del self._hits[route_key]

    def reset(self) -> None:
        self._hits.clear()
        self._windows.clear()
        self._last_sweep = None


limiter = SlidingWindowLimiter()


def normalize_hostname(url: str) -> str:
    """Lowercased hostname without port, trailing dot or a leading ``www.``."""
    host = (urlsplit(url).hostname or "").rstrip(".")
    return host.removeprefix("www.")


def _http_host(value: str) -> str:
    """Return ``value`` if it is an http(s) URL with a dotted hostname."""
    try:
        parts = urlsplit(value)
        host = (parts.hostname or "").rstrip(".")
    except ValueError as exc:
        raise ValueError("not an http(s) URL") from exc
    if parts.scheme.lower() not in ("http", "https") or not _HOSTNAME.match(host):
        raise ValueError("not an http(s) URL")
    return value


def client_ip(request: Request) -> str:
    forwarded = request.headers.get("x-forwarded-for", "")
    first = forwarded.split(",")[0].strip()
    if first:
        return first
    return request.client.host if request.client else "unknown"


class _PublicRequest(BaseModel):
    model_config = ConfigDict(str_strip_whitespace=True, extra="ignore")

    email: EmailStr = Field(..., max_length=254)
    consent: Literal[True]
    captcha_token: Optional[str] = Field(None, max_length=4096)


class SiteReportRequest(_PublicRequest):
    site_url: str = Field(..., max_length=2048)
    institution_type: str = Field("", max_length=120)
    source: str = Field("marketing-site", min_length=1, max_length=64)

    @field_validator("site_url")
    @classmethod
    def _check_site_url(cls, v: str) -> str:
        return _http_host(v)


class LeadRequest(_PublicRequest):
    name: str = Field(..., min_length=1, max_length=200)
    institution: str = Field(..., min_length=1, max_length=200)
    website: Optional[str] = Field(None, max_length=2048)
    role: Optional[str] = Field(None, max_length=200)
    message: str = Field(..., min_length=1, max_length=5000)
    source: Literal["pilot", "contact"]

    @field_validator("website")
    @classmethod
    def _check_website(cls, v: Optional[str]) -> Optional[str]:
        return _http_host(v) if v else None


class SiteReportAccepted(BaseModel):
    report_id: str


class LeadAccepted(BaseModel):
    lead_id: str


_GENERIC_INVALID = (
    "Some of the details you sent could not be read. Check the form and try again."
)

_FIELD_MESSAGES = {
    "site_url": (
        "Enter your institution website, starting with http:// or https://, "
        "for example https://www.example.edu."
    ),
    "website": (
        "Enter a website address starting with http:// or https://, "
        "or leave it blank."
    ),
    "email": "Enter a valid email address, for example name@example.edu.",
    "institution_type": "Choose an institution type from the list.",
    "name": "Enter your name.",
    "institution": "Enter the name of your institution.",
    "role": "Shorten your role to 200 characters or fewer.",
    "message": "Enter a message of up to 5,000 characters.",
    "source": "Tell us whether this is a pilot or a contact request.",
    "captcha_token": "The verification check could not be read. Reload the page "
    "and try again.",
}

_CONSENT_MESSAGES = {
    "site_report": "Please confirm you may request a crawl of this site.",
    "lead": "Please confirm we may contact you about this request.",
}


def _validation_message(kind: str, error: ValidationError) -> str:
    # Only the field name is used: pydantic's errors carry the raw input, which
    # may be an email address, so they never go into the response or the logs.
    first = error.errors(include_input=False, include_url=False)[0]
    loc = first.get("loc") or ()
    name = str(loc[0]) if loc else ""
    if name == "consent":
        return _CONSENT_MESSAGES[kind]
    if kind == "site_report" and name == "source":
        return _GENERIC_INVALID
    return _FIELD_MESSAGES.get(name, _GENERIC_INVALID)


async def _parse(request: Request, model: type[BaseModel], kind: str) -> Any:
    try:
        payload = json.loads(await request.body())
    except (ValueError, UnicodeDecodeError):
        raise HTTPException(
            UNPROCESSABLE,
            detail="We could not read your request. Reload the page and try again.",
        ) from None
    if not isinstance(payload, dict):
        raise HTTPException(UNPROCESSABLE, _GENERIC_INVALID)
    try:
        return model.model_validate(payload)
    except ValidationError as exc:
        raise HTTPException(UNPROCESSABLE, _validation_message(kind, exc)) from None


def _require_captcha(token: Optional[str], ip: str) -> None:
    if settings.captcha_provider == "none":
        return
    if not token:
        raise HTTPException(
            status.HTTP_400_BAD_REQUEST,
            "Complete the verification check and try again.",
        )
    if not verify_captcha(token, ip):
        raise HTTPException(
            status.HTTP_400_BAD_REQUEST,
            "The verification check did not pass. Please try again.",
        )


def _request_schema(model: type[BaseModel]) -> dict:
    return {
        "requestBody": {
            "required": True,
            "content": {"application/json": {"schema": model.model_json_schema()}},
        }
    }


@router.post(
    "/site-report",
    status_code=status.HTTP_202_ACCEPTED,
    response_model=SiteReportAccepted,
    summary="Request a free PDF inventory report for a website",
    openapi_extra=_request_schema(SiteReportRequest),
)
async def request_site_report(
    request: Request, sink: LeadSink = Depends(get_lead_sink)
) -> SiteReportAccepted:
    if not settings.public_site_report_enabled:
        raise HTTPException(
            status.HTTP_503_SERVICE_UNAVAILABLE,
            "Free site reports are not available yet. Please check back soon.",
        )
    body: SiteReportRequest = await _parse(request, SiteReportRequest, "site_report")
    ip = client_ip(request)
    _require_captcha(body.captcha_token, ip)

    domain = normalize_hostname(body.site_url)
    if not limiter.allow(
        "site-report",
        domain,
        settings.public_site_report_per_domain_per_day,
        DAY_SECONDS,
    ):
        raise HTTPException(
            status.HTTP_429_TOO_MANY_REQUESTS,
            "A report for this site was requested in the last 24 hours. "
            "You can request another one tomorrow.",
        )

    report_id = str(uuid.uuid4())
    forward_to_crm(
        IntakeRecord(
            kind="site_report",
            record_id=report_id,
            source=body.source,
            domain=domain,
            email=str(body.email),
            fields={
                "site_url": body.site_url,
                "institution_type": body.institution_type,
            },
        ),
        sink,
    )
    return SiteReportAccepted(report_id=report_id)


@router.post(
    "/leads",
    status_code=status.HTTP_202_ACCEPTED,
    response_model=LeadAccepted,
    summary="Send a pilot or contact request",
    openapi_extra=_request_schema(LeadRequest),
)
async def create_lead(
    request: Request, sink: LeadSink = Depends(get_lead_sink)
) -> LeadAccepted:
    if not settings.public_leads_enabled:
        raise HTTPException(
            status.HTTP_503_SERVICE_UNAVAILABLE,
            "This form is not available yet. Please check back soon.",
        )
    body: LeadRequest = await _parse(request, LeadRequest, "lead")
    ip = client_ip(request)
    _require_captcha(body.captcha_token, ip)

    if not limiter.allow(
        "leads", ip, settings.public_leads_per_ip_per_hour, HOUR_SECONDS
    ):
        raise HTTPException(
            status.HTTP_429_TOO_MANY_REQUESTS,
            "We received several requests from your network in the last hour. "
            "Please try again later.",
        )

    lead_id = str(uuid.uuid4())
    forward_to_crm(
        IntakeRecord(
            kind="lead",
            record_id=lead_id,
            source=body.source,
            domain=normalize_hostname(body.website) if body.website else None,
            email=str(body.email),
            fields={
                "name": body.name,
                "institution": body.institution,
                "website": body.website,
                "role": body.role,
                "message": body.message,
            },
        ),
        sink,
    )
    return LeadAccepted(lead_id=lead_id)
