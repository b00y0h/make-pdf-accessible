"""The html_first validator: axe-core and the Nu HTML Checker (ADR-0005, Pipeline Spec 8).

``validator-html/check.mjs`` runs both over one file and prints their findings; this module
runs it and turns the output into the same ``ValidationResult`` veraPDF produces, so the
Workflow, the job summary and the evidence pack handle both paths alike:

- every axe violation of a WCAG 2.0 to 2.2 A or AA rule is a failed rule (clause = the axe
  rule id, failed checks = the elements it flagged);
- every distinct Nu error (not warnings or info messages) is a failed rule too;
- the page is compliant when both lists are empty.

The raw output of both tools is kept as ``report`` for the evidence pack.
"""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import tempfile
import time
from collections import Counter
from pathlib import Path
from typing import Any

from mpa_pipeline.models import Profile
from mpa_pipeline.validation.models import (
    RuleFailure,
    ToolVersion,
    ValidationError,
    ValidationResult,
)

#: Where check.mjs and its node_modules live (the image puts them at /opt/validator-html).
DEFAULT_DIR = Path(__file__).resolve().parents[3] / "validator-html"
FLAVOUR = "wcag22aa+html"
VALIDATOR_NAME = "axe-core+nu"
AXE_SPEC = "WCAG 2.2 AA (axe-core)"
NU_SPEC = "HTML (Nu HTML Checker)"


def parse_report(raw: dict[str, Any], duration_ms: int) -> ValidationResult:
    """A ValidationResult from check.mjs output."""
    try:
        axe = raw["axe"]
        nu = raw["nu"]
        violations = list(axe["violations"])
        messages = list(nu["messages"])
    except (KeyError, TypeError) as exc:
        raise ValidationError("VALIDATOR_ERROR", f"unreadable report: {exc}") from exc
    failures = [
        RuleFailure(
            specification=AXE_SPEC,
            clause=str(v["id"]),
            test_number=0,
            description=str(v.get("help") or v["id"]),
            failed_checks=int(v.get("nodes") or 0),
        )
        for v in violations
    ]
    errors = Counter(
        str(m.get("message", "")) for m in messages if m.get("type") == "error"
    )
    failures += [
        RuleFailure(
            specification=NU_SPEC,
            clause="error",
            test_number=0,
            description=message,
            failed_checks=count,
        )
        for message, count in sorted(errors.items())
    ]
    axe_version = str(axe.get("version") or "unknown")
    nu_version = str(nu.get("version") or "unknown").split()[0]
    return ValidationResult(
        validator=ToolVersion(
            name=VALIDATOR_NAME, version=f"{axe_version}+{nu_version}"
        ),
        profile=Profile.HTML_FIRST,
        flavour=FLAVOUR,
        compliant=not failures,
        passed_rules=int(axe.get("passes") or 0),
        failed_rules=len(failures),
        passed_checks=int(axe.get("passes") or 0),
        failed_checks=sum(f.failed_checks for f in failures),
        failures=tuple(failures),
        duration_ms=duration_ms,
        report=raw,
    )


class HtmlValidator:
    """Runs check.mjs with Node; ``available`` is False when Node or the script is missing."""

    def __init__(
        self,
        directory: Path | None = None,
        node: str | None = None,
        timeout: float = 120.0,
    ) -> None:
        self.directory = directory or Path(
            os.environ.get("HTML_VALIDATOR_DIR", str(DEFAULT_DIR))
        )
        self.node = node or os.environ.get("NODE_BIN") or shutil.which("node") or "node"
        self.timeout = timeout

    @property
    def script(self) -> Path:
        return self.directory / "check.mjs"

    @property
    def available(self) -> bool:
        return (
            self.script.is_file()
            and (self.directory / "node_modules").is_dir()
            and shutil.which(self.node) is not None
        )

    def validate_bytes(self, html: bytes, profile: Profile) -> ValidationResult:
        if profile is not Profile.HTML_FIRST:
            raise ValidationError(
                "PROFILE_NOT_SUPPORTED", f"{profile.value} is validated by veraPDF"
            )
        if not self.available:
            raise ValidationError(
                "VALIDATOR_ERROR",
                "the HTML validator (Node, check.mjs) is not installed",
            )
        started = time.monotonic()
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "output.html"
            path.write_bytes(html)
            try:
                done = subprocess.run(  # noqa: S603 - fixed command, our own script
                    [self.node, str(self.script), str(path)],
                    cwd=self.directory,
                    capture_output=True,
                    timeout=self.timeout,
                    check=False,
                )
            except subprocess.TimeoutExpired as exc:
                raise ValidationError("VALIDATOR_ERROR", "timed out") from exc
        if done.returncode != 0:
            tail = done.stderr.decode("utf-8", "replace")[-500:]
            raise ValidationError("VALIDATOR_ERROR", f"check.mjs failed: {tail}")
        try:
            raw = json.loads(done.stdout)
        except ValueError as exc:
            raise ValidationError("VALIDATOR_ERROR", "unreadable output") from exc
        return parse_report(raw, int((time.monotonic() - started) * 1000))
