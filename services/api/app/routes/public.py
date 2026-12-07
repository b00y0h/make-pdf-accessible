"""Public routes for the marketing site: free site reports, pilot/contact leads
and the free PDF check.

These routes need no API key or session. Each one:

1. returns 503 while its ``PUBLIC_*_ENABLED`` setting is off (the default);
2. validates the JSON body itself, so a 422 carries one plain ``message`` the
   form can show, and never echoes what the visitor typed;
3. returns 400 when ``CAPTCHA_PROVIDER`` is set and no ``captcha_token`` came;
4. applies its rate limit, counting only requests that got this far;
5. hands the request to the lead sink and returns 202, or 503 when the sink
   could not store it.

Rate limits live in memory, per process. Deployed on Cloudflare, the edge
Worker (``workers/edge``) sends every request to one Container instance, so the
counts are exact while it runs and start again after it sleeps. A shared limiter
is needed before the API scales past one instance.

The client IP is the first ``X-Forwarded-For`` entry, falling back to the peer
address. The edge Worker replaces whatever the client sent with the IP
Cloudflare saw (``CF-Connecting-IP``), so a visitor cannot choose their own key.

The PDF check routes (``/pdf-check*``) follow steps 1, 2 and 4 but take no
CAPTCHA (the check form sends no token) and return 200 with the check's data.
Only the presign route is rate limited: the other two need a presigned upload
first. See ``app.services.pdf_check``.
"""

import json
import logging
import re
import time
import uuid
from collections import defaultdict, deque
from typing import Any, Callable, Literal, Optional
from urllib.parse import urlsplit

from fastapi import APIRouter, Depends, HTTPException, Request, status
from fastapi.concurrency import run_in_threadpool
from pydantic import (
    BaseModel,
    ConfigDict,
    EmailStr,
    Field,
    StrictInt,
    ValidationError,
    field_validator,
)

from ..config import settings
from ..services import pdf_check
from ..services.public_intake import (
    IntakeRecord,
    LeadSink,
    LeadSinkUnavailable,
    forward_to_crm,
    get_lead_sink,
    verify_captcha,
)

logger = logging.getLogger(__name__)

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


class PdfCheckPresignRequest(BaseModel):
    """Not a ``_PublicRequest``: the check form sends no email, consent or CAPTCHA."""

    model_config = ConfigDict(str_strip_whitespace=True, extra="ignore")

    filename: str = Field(..., min_length=1, max_length=255)
    byte_size: StrictInt = Field(..., gt=0)

    @field_validator("filename")
    @classmethod
    def _check_filename(cls, v: str) -> str:
        if not v.lower().endswith(".pdf"):
            raise ValueError("not a .pdf file name")
        return v

    @field_validator("byte_size")
    @classmethod
    def _check_byte_size(cls, v: int) -> int:
        if v > settings.public_pdf_check_max_bytes:
            raise ValueError("file too large")
        return v


class PdfCheckRequest(BaseModel):
    model_config = ConfigDict(extra="ignore")

    check_id: str = Field(..., max_length=64)

    @field_validator("check_id", mode="before")
    @classmethod
    def _check_check_id(cls, v: Any) -> str:
        canonical = pdf_check.canonical_check_id(v)
        if canonical is None:
            raise ValueError("not a check id")
        return canonical


class PdfCheckPresigned(BaseModel):
    upload_url: str
    check_id: str


class PdfCheckCost(BaseModel):
    convert_html: Optional[float] = None
    remediate_pdf: float
    verified: float


class PdfCheckSummary(BaseModel):
    page_count: int
    has_text_layer: bool
    is_tagged: bool
    title: Optional[str] = None
    language: Optional[str] = None
    is_form: bool
    claims_pdfua: bool
    estimated_cost: PdfCheckCost


class PdfCheckResult(BaseModel):
    """``summary`` is present when completed, ``error`` when failed."""

    id: str
    status: Literal["queued", "processing", "completed", "failed"]
    summary: Optional[PdfCheckSummary] = None
    error: Optional[str] = None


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
    "filename": "Choose a PDF file. Its name should end in .pdf.",
    "check_id": "We could not find that check. Upload your PDF again.",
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
    if name == "byte_size" and first.get("type") != "value_error":
        return "We could not read the file size. Choose the PDF again."
    if name == "byte_size":
        return (
            f"Choose a PDF of {pdf_check.max_megabytes()} MB or smaller. "
            "Sign in to check larger documents."
        )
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


_SINK_DOWN = (
    "We could not send your request just now. Please try again in a few minutes."
)


async def _forward(record: IntakeRecord, sink: LeadSink) -> None:
    """Hand the record to the sink off the event loop; 503 when it was not stored."""
    try:
        await run_in_threadpool(forward_to_crm, record, sink)
    except LeadSinkUnavailable:
        raise HTTPException(status.HTTP_503_SERVICE_UNAVAILABLE, _SINK_DOWN) from None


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
    await _forward(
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
    await _forward(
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


_PDF_CHECK_UNAVAILABLE = (
    "The free PDF check is not available yet. Please check back soon."
)
_PDF_CHECK_NOT_FOUND = (
    "We could not find an uploaded file for this check. Upload your PDF again."
)
_PDF_CHECK_S3_DOWN = (
    "The PDF check is not working right now. Please try again in a few minutes."
)


def _require_pdf_check_enabled() -> None:
    if not settings.public_pdf_check_enabled:
        raise HTTPException(status.HTTP_503_SERVICE_UNAVAILABLE, _PDF_CHECK_UNAVAILABLE)


def _pdf_check_response(result: dict) -> PdfCheckResult:
    # Built from the stored dict so only the keys it holds are sent; the route
    # sets response_model_exclude_unset so a failed check carries no summary.
    return PdfCheckResult.model_validate(result)


@router.post(
    "/pdf-check/presign",
    response_model=PdfCheckPresigned,
    summary="Get an upload URL for a free PDF check",
    openapi_extra=_request_schema(PdfCheckPresignRequest),
)
async def presign_pdf_check(request: Request) -> PdfCheckPresigned:
    _require_pdf_check_enabled()
    body: PdfCheckPresignRequest = await _parse(
        request, PdfCheckPresignRequest, "pdf_check"
    )
    if not limiter.allow(
        "pdf_check_presign",
        client_ip(request),
        settings.public_pdf_check_per_ip_per_day,
        DAY_SECONDS,
    ):
        raise HTTPException(
            status.HTTP_429_TOO_MANY_REQUESTS,
            "You have used today's free checks from your network. "
            "Sign in for more, or come back tomorrow.",
        )

    check_id = pdf_check.new_check_id()
    try:
        upload_url = await run_in_threadpool(
            pdf_check.presign_upload,
            pdf_check.get_s3_client(),
            check_id,
            body.byte_size,
        )
    except Exception as exc:  # noqa: BLE001 - e.g. no credentials in the runtime
        logger.error("Presigning a public check failed: %s", type(exc).__name__)
        raise HTTPException(
            status.HTTP_503_SERVICE_UNAVAILABLE, _PDF_CHECK_S3_DOWN
        ) from None
    return PdfCheckPresigned(upload_url=upload_url, check_id=check_id)


@router.post(
    "/pdf-check",
    response_model=PdfCheckResult,
    response_model_exclude_unset=True,
    summary="Run the free check on an uploaded PDF",
    openapi_extra=_request_schema(PdfCheckRequest),
)
async def run_pdf_check(request: Request) -> PdfCheckResult:
    _require_pdf_check_enabled()
    body: PdfCheckRequest = await _parse(request, PdfCheckRequest, "pdf_check")
    try:
        # boto3 and pikepdf block, so keep them off the event loop.
        result = await run_in_threadpool(
            pdf_check.run_check, pdf_check.get_s3_client(), body.check_id
        )
    except pdf_check.CheckNotFound:
        raise HTTPException(status.HTTP_404_NOT_FOUND, _PDF_CHECK_NOT_FOUND) from None
    except pdf_check.CheckUnavailable:
        raise HTTPException(
            status.HTTP_503_SERVICE_UNAVAILABLE, _PDF_CHECK_S3_DOWN
        ) from None
    return _pdf_check_response(result)


@router.get(
    "/pdf-check/{check_id}",
    response_model=PdfCheckResult,
    response_model_exclude_unset=True,
    summary="Get the result of a free PDF check",
)
async def get_pdf_check(check_id: str) -> PdfCheckResult:
    _require_pdf_check_enabled()
    canonical = pdf_check.canonical_check_id(check_id)
    if canonical is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, _PDF_CHECK_NOT_FOUND)
    try:
        result = await run_in_threadpool(
            pdf_check.get_status, pdf_check.get_s3_client(), canonical
        )
    except pdf_check.CheckNotFound:
        raise HTTPException(status.HTTP_404_NOT_FOUND, _PDF_CHECK_NOT_FOUND) from None
    except pdf_check.CheckUnavailable:
        raise HTTPException(
            status.HTTP_503_SERVICE_UNAVAILABLE, _PDF_CHECK_S3_DOWN
        ) from None
    return _pdf_check_response(result)
