"""Where public marketing requests go once the API has accepted them.

The public routes (``app/routes/public.py``) hand every accepted site-report
request and lead to a ``LeadSink``. CRM forwarding and CAPTCHA verification
are stubs until vendors are chosen: ``CRM_PROVIDER`` and ``CAPTCHA_PROVIDER``
only know ``none``. Any other value fails ``validate_intake_settings()`` at
startup, so a misconfigured API refuses to start instead of failing per request.

Nothing here persists a lead. ``LoggingLeadSink`` writes one line per request
with the email address redacted to its domain.
"""

import logging
from dataclasses import dataclass, field
from typing import Any, Optional, Protocol

from ..config import Settings, settings

logger = logging.getLogger(__name__)

KNOWN_CRM_PROVIDERS = frozenset({"none"})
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


def get_lead_sink() -> LeadSink:
    """The sink for ``CRM_PROVIDER``; a FastAPI dependency so tests can swap it."""
    if settings.crm_provider == "none":
        return LoggingLeadSink()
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
    if config.captcha_provider not in KNOWN_CAPTCHA_PROVIDERS:
        raise NotImplementedError(
            f"CAPTCHA_PROVIDER {config.captcha_provider!r} is not supported; "
            f"use one of {sorted(KNOWN_CAPTCHA_PROVIDERS)}"
        )
