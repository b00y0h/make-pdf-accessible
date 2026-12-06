"""veraPDF runner and report parser (Spec 4)."""

from __future__ import annotations

import json
import stat
import sys
from pathlib import Path
from typing import Any

import pytest

from mpa_pipeline.models import Profile
from mpa_pipeline.validation import (
    ValidationError,
    ValidationResult,
    VeraPdf,
    flavour_for,
    parse_report,
)

REPORTS = Path(__file__).parent / "fixtures" / "verapdf"


def load(name: str) -> dict[str, Any]:
    data: dict[str, Any] = json.loads((REPORTS / name).read_text())
    return data


def test_flavours() -> None:
    assert flavour_for(Profile.PDF_UA1_STANDARD) == "ua1"
    assert flavour_for(Profile.FORMS) == "ua1"
    assert flavour_for(Profile.PDF_UA2_MATH) == "ua2"
    with pytest.raises(ValidationError) as error:
        flavour_for(Profile.HTML_FIRST)
    assert error.value.error_code == "PROFILE_NOT_SUPPORTED"


def test_parse_failed_report() -> None:
    result = parse_report(
        load("ua1-failed.json"), profile=Profile.PDF_UA1_STANDARD, duration_ms=812
    )
    assert result.compliant is False
    assert result.validator.name == "verapdf"
    assert result.validator.version == "1.30.4"  # the app release, not core
    assert (result.passed_rules, result.failed_rules) == (104, 2)
    assert (result.passed_checks, result.failed_checks) == (2310, 41)
    assert [(f.clause, f.test_number, f.failed_checks) for f in result.failures] == [
        ("7.1", 3, 40),
        ("7.18.1", 4, 1),
    ]
    assert result.flavour == "ua1"
    assert result.report == load("ua1-failed.json")
    assert "report" not in repr(result)


def test_parse_legacy_object_form() -> None:
    result = parse_report(
        load("ua1-compliant-legacy.json"), profile=Profile.PDF_UA1_STANDARD
    )
    assert result.compliant is True
    assert result.failures == ()
    assert result.validator.version == "1.22.3"


def test_configured_version_wins() -> None:
    result = parse_report(
        load("ua1-failed.json"), profile=Profile.PDF_UA1_STANDARD, version="9.9.9"
    )
    assert result.validator.version == "9.9.9"


def test_parse_error_report_is_invalid_pdf() -> None:
    with pytest.raises(ValidationError) as error:
        parse_report(load("parse-error.json"), profile=Profile.PDF_UA1_STANDARD)
    assert error.value.error_code == "INVALID_PDF"


def test_report_without_jobs() -> None:
    with pytest.raises(ValidationError) as error:
        parse_report({"report": {}}, profile=Profile.PDF_UA1_STANDARD)
    assert error.value.error_code == "VALIDATOR_ERROR"


def test_result_round_trips() -> None:
    result = parse_report(load("ua1-failed.json"), profile=Profile.PDF_UA2_MATH)
    again = ValidationResult.model_validate_json(result.model_dump_json())
    assert again == result
    assert again.flavour == "ua2"


def fake_verapdf(tmp_path: Path, body: str, exit_code: int = 1) -> Path:
    """A stand-in ``verapdf`` that records its argv and prints ``body``."""
    script = tmp_path / "verapdf"
    argv_file = tmp_path / "argv.json"
    body_file = tmp_path / "body.txt"
    body_file.write_text(body)
    script.write_text(
        f"#!{sys.executable}\n"
        "import json, sys\n"
        f"open({str(argv_file)!r}, 'w').write(json.dumps(sys.argv[1:]))\n"
        f"sys.stdout.write(open({str(body_file)!r}).read())\n"
        f"sys.exit({exit_code})\n"
    )
    script.chmod(script.stat().st_mode | stat.S_IEXEC)
    return script


def test_runs_cli_with_flavour(tmp_path: Path, born_digital_pdf: bytes) -> None:
    binary = fake_verapdf(tmp_path, (REPORTS / "ua1-failed.json").read_text())
    result = VeraPdf(str(binary)).validate_bytes(born_digital_pdf, Profile.PDF_UA2_MATH)
    argv = json.loads((tmp_path / "argv.json").read_text())
    assert argv[:4] == ["--format", "json", "--flavour", "ua2"]
    assert argv[-1].endswith("document.pdf")
    assert result.failed_rules == 2
    assert result.duration_ms >= 0


def test_compliant_exit_zero(tmp_path: Path, born_digital_pdf: bytes) -> None:
    binary = fake_verapdf(
        tmp_path, (REPORTS / "ua1-compliant-legacy.json").read_text(), exit_code=0
    )
    result = VeraPdf(str(binary)).validate_bytes(born_digital_pdf, Profile.FORMS)
    assert result.compliant


def test_non_json_output(tmp_path: Path, born_digital_pdf: bytes) -> None:
    binary = fake_verapdf(tmp_path, "Exception in thread main", exit_code=7)
    with pytest.raises(ValidationError) as error:
        VeraPdf(str(binary)).validate_bytes(born_digital_pdf, Profile.PDF_UA1_STANDARD)
    assert error.value.error_code == "VALIDATOR_ERROR"


def test_missing_binary(tmp_path: Path, born_digital_pdf: bytes) -> None:
    with pytest.raises(ValidationError) as error:
        VeraPdf(str(tmp_path / "nope")).validate_bytes(
            born_digital_pdf, Profile.PDF_UA1_STANDARD
        )
    assert error.value.error_code == "VALIDATOR_ERROR"


def test_timeout(tmp_path: Path, born_digital_pdf: bytes) -> None:
    script = tmp_path / "verapdf"
    script.write_text(f"#!{sys.executable}\nimport time\ntime.sleep(5)\n")
    script.chmod(0o755)
    with pytest.raises(ValidationError) as error:
        VeraPdf(str(script), timeout_s=0.5).validate_bytes(
            born_digital_pdf, Profile.PDF_UA1_STANDARD
        )
    assert "timed out" in error.value.message


def test_rejects_non_pdf(tmp_path: Path) -> None:
    with pytest.raises(ValidationError) as error:
        VeraPdf(str(tmp_path / "unused")).validate_bytes(
            b"hello", Profile.PDF_UA1_STANDARD
        )
    assert error.value.error_code == "INVALID_PDF"
