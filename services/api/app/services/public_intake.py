"""Where public marketing requests go once the API has accepted them.

The public routes (``app/routes/public.py``) hand every accepted site-report
request and lead to a ``LeadSink``. CRM forwarding and CAPTCHA verification
are stubs until vendors are chosen. ``CRM_PROVIDER`` is ``none`` or ``store``,
``CAPTCHA_PROVIDER`` only ``none``. Any other value fails
``validate_intake_settings()`` at startup, so a misconfigured API refuses to
start instead of failing per request.

``none`` (``LoggingLeadSink``) persists nothing: it writes one line per request
with the email address redacted to its domain. ``store`` (``ObjectStoreLeadSink``)
also writes the whole record as JSON to ``PUBLIC_INTAKE_BUCKET`` (an R2 bucket
when deployed on Cloudflare), so no request is lost before a CRM is chosen.
"""

import json
import logging
from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import Any, Callable, Optional, Protocol

from ..config import Settings, settings

logger = logging.getLogger(__name__)

KNOWN_CRM_PROVIDERS = frozenset({"none", "store"})
KNOWN_CAPTCHA_PROVIDERS = frozenset({"none"})


@dataclass(frozen=True)
class IntakeRecord:
    """One accepted public request.

    ``kind`` is ``site_report`` or ``lead``; ``domain`` is the normalized
    website hostname when the visitor gave one. ``email`` and ``fields`` carry
    personal data and must never be logged.
    """

    kind: str
    record_id: str
    source: str
    domain: Optional[str]
    email: str = field(repr=False)
    fields: dict[str, Any] = field(default_factory=dict, repr=False)


class LeadSink(Protocol):
    def send(self, record: IntakeRecord) -> None: ...


def _email_domain(email: str) -> str:
    return email.rpartition("@")[2].lower()


class LoggingLeadSink:
    """Logs that a request arrived, without the visitor's personal data."""

    def __init__(self, log: Optional[logging.Logger] = None):
        self._log = log or logger

    def send(self, record: IntakeRecord) -> None:
        email_domain = _email_domain(record.email)
        self._log.info(
            "public intake received: kind=%s id=%s source=%s domain=%s",
            record.kind,
            record.record_id,
            record.source,
            record.domain or email_domain,
        )


class LeadSinkUnavailable(Exception):
    """The sink could not store the record; the visitor should try again."""


def intake_key(record: IntakeRecord, now: Optional[datetime] = None) -> str:
    """``<PUBLIC_INTAKE_PREFIX><kind>/<YYYY-MM-DD>/<record_id>.json``, dated in UTC."""
    day = (now or datetime.now(timezone.utc)).strftime("%Y-%m-%d")
    return f"{settings.public_intake_prefix}{record.kind}/{day}/{record.record_id}.json"


class ObjectStoreLeadSink:
    """Stores each record as a JSON object, then logs it like ``LoggingLeadSink``.

    The object holds the visitor's personal data, so the bucket is private and
    only the API's credentials can read it. A failed write raises
    ``LeadSinkUnavailable``, so the visitor is told to try again instead of
    getting a 202 for a request nobody will see.
    """

    def __init__(
        self,
        client_factory: Optional[Callable[[], Any]] = None,
        log: Optional[logging.Logger] = None,
    ):
        self._client_factory = client_factory
        self._logging = LoggingLeadSink(log)

    def _client(self):
        if self._client_factory is not None:
            return self._client_factory()
        from . import pdf_check  # boto3 client with the deployed endpoint

        return pdf_check.get_s3_client()

    def send(self, record: IntakeRecord) -> None:
        now = datetime.now(timezone.utc)
        body = {
            "kind": record.kind,
            "id": record.record_id,
            "source": record.source,
            "domain": record.domain,
            "email": record.email,
            "fields": record.fields,
            "received_at": now.isoformat(),
        }
        try:
            self._client().put_object(
                Bucket=settings.public_intake_bucket,
                Key=intake_key(record, now),
                Body=json.dumps(body).encode("utf-8"),
                ContentType="application/json",
            )
        except Exception as exc:  # noqa: BLE001 - botocore and credential errors
            # The record carries personal data: log only the error type.
            logger.error(
                "Storing public intake %s failed: %s",
                record.record_id,
                type(exc).__name__,
            )
            raise LeadSinkUnavailable() from None
        self._logging.send(record)


def get_lead_sink() -> LeadSink:
    """The sink for ``CRM_PROVIDER``; a FastAPI dependency so tests can swap it."""
    if settings.crm_provider == "none":
        return LoggingLeadSink()
    if settings.crm_provider == "store":
        return ObjectStoreLeadSink()
    raise NotImplementedError(f"CRM_PROVIDER {settings.crm_provider!r} is not built")


def forward_to_crm(record: IntakeRecord, sink: Optional[LeadSink] = None) -> None:
    (sink or get_lead_sink()).send(record)


def verify_captcha(token: Optional[str], ip: str) -> bool:
    """Verify a CAPTCHA token for ``CAPTCHA_PROVIDER``.

    Callers reject a missing token before calling this, so a provider stub
    never sees an empty token.
    """
    if settings.captcha_provider == "none":
        return True
    raise NotImplementedError(
        f"CAPTCHA_PROVIDER {settings.captcha_provider!r} is not built"
    )


def validate_intake_settings(config: Settings = settings) -> None:
    """Fail startup when a provider is configured that this build does not have."""
    if config.crm_provider not in KNOWN_CRM_PROVIDERS:
        raise NotImplementedError(
            f"CRM_PROVIDER {config.crm_provider!r} is not supported; "
            f"use one of {sorted(KNOWN_CRM_PROVIDERS)}"
        )
    if config.crm_provider == "store" and not config.public_intake_bucket:
        raise NotImplementedError(
            "CRM_PROVIDER 'store' needs PUBLIC_INTAKE_BUCKET, the bucket requests "
            "are written to"
        )
    if config.captcha_provider not in KNOWN_CAPTCHA_PROVIDERS:
        raise NotImplementedError(
            f"CAPTCHA_PROVIDER {config.captcha_provider!r} is not supported; "
            f"use one of {sorted(KNOWN_CAPTCHA_PROVIDERS)}"
        )
