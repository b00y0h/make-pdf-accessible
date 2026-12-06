"""The validator step's result, shared by the validator service and the evidence step."""

from __future__ import annotations

from typing import Any, Literal

from pydantic import Field

from mpa_pipeline.models import Model, Profile


class ToolVersion(Model):
    name: str = Field(min_length=1)
    version: str = Field(min_length=1)


class RuleFailure(Model):
    """One failed rule of the validation profile (veraPDF's rule summary)."""

    specification: str
    clause: str
    test_number: int
    description: str
    failed_checks: int = Field(ge=0)


class ValidationResult(Model):
    """What ``POST /validate`` returns and what the evidence step records.

    A non-compliant document is a normal result (``compliant=False``); errors that
    stop the validator from judging the file raise ``ValidationError`` instead.
    ``report`` is the validator's raw output, kept verbatim for the evidence pack.
    """

    schema_version: Literal["validation.v1"] = "validation.v1"
    validator: ToolVersion
    profile: Profile
    flavour: str
    compliant: bool
    passed_rules: int = Field(ge=0)
    failed_rules: int = Field(ge=0)
    passed_checks: int = Field(ge=0)
    failed_checks: int = Field(ge=0)
    failures: tuple[RuleFailure, ...] = ()
    duration_ms: int = Field(ge=0)
    report: dict[str, Any] = Field(repr=False)


class ValidationError(Exception):
    """The validator could not judge the file (``error_code`` is machine-readable).

    Codes: ``INVALID_PDF`` (veraPDF could not parse it), ``PROFILE_NOT_SUPPORTED``
    (``html_first`` belongs to the HTML validator), ``VALIDATOR_ERROR`` (veraPDF
    failed to run, timed out or produced unreadable output), ``PAYLOAD_TOO_LARGE``.
    """

    def __init__(self, error_code: str, message: str) -> None:
        super().__init__(f"{error_code}: {message}")
        self.error_code = error_code
        self.message = message
