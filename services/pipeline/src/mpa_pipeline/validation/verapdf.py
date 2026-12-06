"""Run the veraPDF CLI and turn its JSON report into a ``ValidationResult``.

veraPDF is a Java application, so it runs in its own image
(``Dockerfile.validator-verapdf``); this module shells out to its ``verapdf``
launcher. Tests substitute a stand-in executable through ``binary``.
"""

from __future__ import annotations

import json
import os
import subprocess
import tempfile
import time
from pathlib import Path
from typing import Any

from mpa_pipeline.models import Profile
from mpa_pipeline.validation.models import (
    RuleFailure,
    ToolVersion,
    ValidationError,
    ValidationResult,
)

#: veraPDF flavour per output profile. ``html_first`` is judged by the HTML
#: validator (Spec 8), never by veraPDF.
FLAVOURS: dict[Profile, str] = {
    Profile.PDF_UA1_STANDARD: "ua1",
    Profile.FORMS: "ua1",
    Profile.PDF_UA2_MATH: "ua2",
}

DEFAULT_BINARY = "verapdf"
DEFAULT_TIMEOUT_S = 300.0
#: Failed checks listed per rule in the raw report; counts stay exact.
DEFAULT_MAX_FAILURES_DISPLAYED = 20


def flavour_for(profile: Profile) -> str:
    try:
        return FLAVOURS[profile]
    except KeyError:
        raise ValidationError(
            "PROFILE_NOT_SUPPORTED",
            f"profile {profile.value!r} is not validated by veraPDF",
        ) from None


def _int(value: Any) -> int:
    if isinstance(value, bool) or not isinstance(value, int | float | str):
        return 0
    try:
        return max(int(value), 0)
    except ValueError:
        return 0


def _job(report: dict[str, Any]) -> dict[str, Any]:
    root = report.get("report", report)
    jobs = root.get("jobs") if isinstance(root, dict) else None
    if not isinstance(jobs, list) or not jobs or not isinstance(jobs[0], dict):
        raise ValidationError("VALIDATOR_ERROR", "veraPDF report has no job")
    job: dict[str, Any] = jobs[0]
    return job


def _validation_result(job: dict[str, Any]) -> dict[str, Any] | None:
    # veraPDF 1.24+ writes a list (one entry per flavour); older releases an object.
    result = job.get("validationResult")
    if isinstance(result, list):
        result = result[0] if result else None
    return result if isinstance(result, dict) else None


def _task_error(job: dict[str, Any]) -> str | None:
    exceptions = job.get("taskException")
    if isinstance(exceptions, dict):
        exceptions = [exceptions]
    if isinstance(exceptions, list):
        for entry in exceptions:
            if isinstance(entry, dict) and not entry.get("isSuccess", False):
                return str(entry.get("exceptionMessage") or entry.get("type") or "")
    return None


def report_version(report: dict[str, Any]) -> str | None:
    """The veraPDF release that wrote ``report`` (from ``buildInformation``)."""
    root = report.get("report", report)
    info = root.get("buildInformation") if isinstance(root, dict) else None
    details = info.get("releaseDetails") if isinstance(info, dict) else None
    if isinstance(details, dict):
        details = [details]
    if not isinstance(details, list):
        return None
    versions = {
        str(d.get("id")): str(d.get("version"))
        for d in details
        if isinstance(d, dict) and d.get("version")
    }
    for preferred in ("gui", "apps", "cli", "core"):
        if preferred in versions:
            return versions[preferred]
    return next(iter(versions.values()), None)


def parse_report(
    report: dict[str, Any],
    *,
    profile: Profile,
    version: str | None = None,
    duration_ms: int = 0,
) -> ValidationResult:
    """Summarise a veraPDF JSON report; raise ``ValidationError`` if it judged nothing."""
    flavour = flavour_for(profile)
    job = _job(report)
    result = _validation_result(job)
    if result is None:
        message = _task_error(job) or "veraPDF produced no validation result"
        lowered = message.lower()
        code = (
            "INVALID_PDF"
            if any(
                word in lowered for word in ("pars", "not a pdf", "header", "encrypt")
            )
            else "VALIDATOR_ERROR"
        )
        raise ValidationError(code, message)

    raw_details = result.get("details")
    details: dict[str, Any] = raw_details if isinstance(raw_details, dict) else {}
    summaries = details.get("ruleSummaries") or []
    failures = tuple(
        sorted(
            (
                RuleFailure(
                    specification=str(rule.get("specification", "")),
                    clause=str(rule.get("clause", "")),
                    test_number=_int(rule.get("testNumber")),
                    description=str(rule.get("description", "")),
                    failed_checks=_int(rule.get("failedChecks")),
                )
                for rule in summaries
                if isinstance(rule, dict)
                and str(rule.get("ruleStatus", rule.get("status", ""))).upper()
                == "FAILED"
            ),
            key=lambda f: (f.specification, f.clause, f.test_number),
        )
    )
    return ValidationResult(
        validator=ToolVersion(
            name="verapdf", version=version or report_version(report) or "unknown"
        ),
        profile=profile,
        flavour=flavour,
        compliant=bool(result.get("compliant", False)),
        passed_rules=_int(details.get("passedRules")),
        failed_rules=_int(details.get("failedRules")),
        passed_checks=_int(details.get("passedChecks")),
        failed_checks=_int(details.get("failedChecks")),
        failures=failures,
        duration_ms=duration_ms,
        report=report,
    )


class VeraPdf:
    """The veraPDF CLI, run once per document."""

    def __init__(
        self,
        binary: str | None = None,
        *,
        version: str | None = None,
        timeout_s: float = DEFAULT_TIMEOUT_S,
        max_failures_displayed: int = DEFAULT_MAX_FAILURES_DISPLAYED,
    ) -> None:
        self.binary = binary or os.environ.get("VERAPDF_BIN", DEFAULT_BINARY)
        self.version = version or os.environ.get("VERAPDF_VERSION") or None
        self.timeout_s = timeout_s
        self.max_failures_displayed = max_failures_displayed

    def command(self, path: Path, profile: Profile) -> list[str]:
        return [
            self.binary,
            "--format",
            "json",
            "--flavour",
            flavour_for(profile),
            "--maxfailuresdisplayed",
            str(self.max_failures_displayed),
            str(path),
        ]

    def validate_file(self, path: Path, profile: Profile) -> ValidationResult:
        command = self.command(path, profile)
        started = time.monotonic()
        try:
            completed = subprocess.run(  # noqa: S603 - fixed argv, no shell
                command,
                capture_output=True,
                timeout=self.timeout_s,
                check=False,
            )
        except FileNotFoundError:
            raise ValidationError(
                "VALIDATOR_ERROR", f"veraPDF executable {self.binary!r} not found"
            ) from None
        except subprocess.TimeoutExpired:
            raise ValidationError(
                "VALIDATOR_ERROR", f"veraPDF timed out after {self.timeout_s:.0f}s"
            ) from None
        duration_ms = int((time.monotonic() - started) * 1000)
        try:
            report = json.loads(completed.stdout)
        except ValueError:
            stderr = completed.stderr.decode("utf-8", "replace").strip()[-500:]
            raise ValidationError(
                "VALIDATOR_ERROR",
                f"veraPDF exited {completed.returncode} without a JSON report: {stderr}",
            ) from None
        if not isinstance(report, dict):
            raise ValidationError("VALIDATOR_ERROR", "veraPDF report is not an object")
        return parse_report(
            report, profile=profile, version=self.version, duration_ms=duration_ms
        )

    def validate_bytes(self, pdf: bytes, profile: Profile) -> ValidationResult:
        flavour_for(profile)  # fail fast before touching the disk
        if not pdf.startswith(b"%PDF-") and b"%PDF-" not in pdf[:1024]:
            raise ValidationError("INVALID_PDF", "body is not a PDF")
        with tempfile.TemporaryDirectory(prefix="verapdf-") as tmp:
            path = Path(tmp) / "document.pdf"
            path.write_bytes(pdf)
            return self.validate_file(path, profile)
