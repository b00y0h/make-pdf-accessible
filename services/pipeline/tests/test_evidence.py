"""Evidence pack v1: assembly, schema, signing, storage and offline verification."""

from __future__ import annotations

import hashlib
import json
from collections.abc import Iterator
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any
from uuid import UUID

import boto3
import jsonschema
import pytest
from botocore.exceptions import ClientError
from moto import mock_aws

from mpa_pipeline.evidence import EvidenceError, EvidenceRequest, assemble
from mpa_pipeline.evidence.assemble import MANIFEST, SIGNATURE
from mpa_pipeline.evidence.service import (
    EvidenceService,
    bootstrap_local,
    evidence_service_from_env,
    handle_evidence,
)
from mpa_pipeline.evidence.store import FilesystemEvidenceStore, S3EvidenceStore
from mpa_pipeline.evidence.verify import verify_pack
from mpa_pipeline.models import EvidenceManifest, Profile
from mpa_pipeline.signing import KmsSigner, LocalKeySigner
from mpa_pipeline.validation import parse_report

ROOT = Path(__file__).parent
SCHEMA = json.loads(
    (
        ROOT.parent
        / "src"
        / "mpa_pipeline"
        / "evidence"
        / "schema"
        / "evidence.v1.json"
    ).read_text()
)
REPORT = json.loads((ROOT / "fixtures" / "verapdf" / "ua1-failed.json").read_text())

TENANT = UUID("11111111-2222-4333-8444-555555555555")
JOB = UUID("aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee")
DOC_SHA = hashlib.sha256(b"original").hexdigest()
RECIPE = hashlib.sha256(b"recipe").hexdigest()
OUTPUT = b"%PDF-1.7 remediated output"
NOW = datetime(2026, 12, 6, 22, 0, tzinfo=UTC)


def request_body(**overrides: Any) -> dict[str, Any]:
    validation = parse_report(
        REPORT, profile=Profile.PDF_UA1_STANDARD, duration_ms=812
    ).model_dump(mode="json")
    body: dict[str, Any] = {
        "job_id": str(JOB),
        "tenant_id": str(TENANT),
        "document_sha256": DOC_SHA,
        "recipe": RECIPE,
        "profile": "pdf_ua1_standard",
        "status": "completed",
        "engine": {"name": "fake", "version": "0.1.0"},
        "pages": {"total": 3, "succeeded": 3, "failed": []},
        "files": [
            {
                "path": "output.pdf",
                "sha256": hashlib.sha256(OUTPUT).hexdigest(),
                "bytes": len(OUTPUT),
            }
        ],
        "validation": validation,
        "timeline": [
            {"at": "2026-12-06T21:59:10Z", "step": "merge", "status": "completed"},
            {"at": "2026-12-06T21:58:00Z", "step": "split", "status": "completed"},
            {
                "at": "2026-12-06T21:59:40Z",
                "step": "validate",
                "status": "completed",
                "detail": {"compliant": False},
            },
        ],
        "started_at": "2026-12-06T21:58:00Z",
        "completed_at": "2026-12-06T21:59:50Z",
    }
    body.update(overrides)
    return body


@pytest.fixture(scope="module")
def signer() -> LocalKeySigner:
    return LocalKeySigner.generate(key_id="local:test", bits=2048)


def write_pack(target: Path, files: dict[str, bytes]) -> None:
    for path, body in files.items():
        file = target / path
        file.parent.mkdir(parents=True, exist_ok=True)
        file.write_bytes(body)


def test_assemble_pack(signer: LocalKeySigner, tmp_path: Path) -> None:
    request = EvidenceRequest.model_validate(request_body())
    retain = NOW + timedelta(days=1095)
    pack = assemble(
        request,
        signer=signer,
        lock_mode="GOVERNANCE",
        retain_until=retain,
        created_at=NOW,
    )
    assert pack.prefix == f"{TENANT}/evidence/{DOC_SHA}/{RECIPE}/{JOB}/"
    paths = [f.path for f in pack.files]
    assert paths == [
        "evidence.json",
        "timeline.jsonl",
        "qa/elements.jsonl",
        "validator/verapdf.json",
        MANIFEST,
        SIGNATURE,
    ]

    evidence = json.loads(pack.file("evidence.json").body)
    jsonschema.validate(evidence, SCHEMA)
    assert evidence["results"]["validation"] == "failed"
    assert evidence["results"]["status"] == "remediated"
    assert evidence["job"]["validator"]["profile"] == "PDF/UA-1"
    assert evidence["artifacts"][0]["location"] == (
        f"r2:{TENANT}/artifacts/{DOC_SHA}/{RECIPE}/output.pdf"
    )

    timeline = [
        json.loads(line) for line in pack.file("timeline.jsonl").body.splitlines()
    ]
    assert [e["step"] for e in timeline] == ["split", "merge", "validate"]
    assert json.loads(pack.file("validator/verapdf.json").body)["report"] == REPORT

    manifest = EvidenceManifest.model_validate_json(pack.file(MANIFEST).body)
    assert pack.file(MANIFEST).body == manifest.canonical_bytes()
    listed = {e.path: e.sha256 for e in manifest.entries}
    assert set(listed) == {
        "artifacts/output.pdf",
        "evidence.json",
        "qa/elements.jsonl",
        "timeline.jsonl",
        "validator/verapdf.json",
    }
    for item in pack.files:
        if item.path in listed:
            assert listed[item.path] == item.sha256
    assert manifest.signing_key_arn == "local:test"

    # Offline verification, the way a customer would run it.
    write_pack(tmp_path / "pack", {f.path: f.body for f in pack.files})
    (tmp_path / "artifacts").mkdir()
    (tmp_path / "artifacts" / "output.pdf").write_bytes(OUTPUT)
    key = signer.public_key_pem()
    result = verify_pack(tmp_path / "pack", key, tmp_path / "artifacts")
    assert result.ok, result
    assert "artifacts/output.pdf" in result.checked

    without_artifacts = verify_pack(tmp_path / "pack", key)
    assert without_artifacts.ok
    assert without_artifacts.not_checked == ["artifacts/output.pdf"]


def test_tampering_is_detected(signer: LocalKeySigner, tmp_path: Path) -> None:
    request = EvidenceRequest.model_validate(request_body())
    pack = assemble(
        request,
        signer=signer,
        lock_mode="GOVERNANCE",
        retain_until=NOW + timedelta(days=1),
        created_at=NOW,
    )
    write_pack(tmp_path, {f.path: f.body for f in pack.files})
    key = signer.public_key_pem()

    (tmp_path / "evidence.json").write_bytes(b'{"results": "all good"}')
    result = verify_pack(tmp_path, key)
    assert result.signature_valid and result.mismatched == ["evidence.json"]
    assert not result.ok

    manifest = json.loads((tmp_path / MANIFEST).read_bytes())
    manifest["entries"][0]["sha256"] = "0" * 64
    (tmp_path / MANIFEST).write_text(json.dumps(manifest))
    assert not verify_pack(tmp_path, key).signature_valid

    other = LocalKeySigner.generate(bits=2048)
    write_pack(tmp_path, {f.path: f.body for f in pack.files})
    assert not verify_pack(tmp_path, other.public_key_pem()).ok


def test_partial_job_and_html_first(signer: LocalKeySigner) -> None:
    request = EvidenceRequest.model_validate(
        request_body(status="partial", pages={"total": 3, "failed": [2]})
    )
    pack = assemble(
        request,
        signer=signer,
        lock_mode="COMPLIANCE",
        retain_until=NOW + timedelta(days=1),
        created_at=NOW,
    )
    evidence = pack.evidence
    jsonschema.validate(evidence, SCHEMA)
    assert evidence["results"]["status"] == "partial"
    assert evidence["results"]["pages_succeeded"] == 2
    assert evidence["results"]["pages_failed"] == [2]

    html = EvidenceRequest.model_validate(
        request_body(profile="html_first", validation=None)
    )
    pack = assemble(
        html,
        signer=signer,
        lock_mode="GOVERNANCE",
        retain_until=NOW + timedelta(days=1),
        created_at=NOW,
    )
    jsonschema.validate(pack.evidence, SCHEMA)
    assert pack.evidence["results"]["validation"] == "not_run"
    assert "validator/verapdf.json" not in [f.path for f in pack.files]


def test_html_first_pack_keeps_the_axe_and_nu_reports(signer: LocalKeySigner) -> None:
    from mpa_pipeline.validation.html import parse_report as parse_html

    raw = {
        "axe": {"version": "4.14.1", "violations": [], "passes": 9, "incomplete": []},
        "nu": {"version": "26.11.28", "messages": []},
    }
    validation = parse_html(raw, duration_ms=3).model_dump(mode="json")
    request = EvidenceRequest.model_validate(
        request_body(profile="html_first", validation=validation)
    )
    pack = assemble(
        request,
        signer=signer,
        lock_mode="GOVERNANCE",
        retain_until=NOW + timedelta(days=1),
        created_at=NOW,
    )
    jsonschema.validate(pack.evidence, SCHEMA)
    paths = {f.path for f in pack.files}
    assert {
        "validator/html.json",
        "validator/axe.json",
        "validator/html-validator.json",
    } <= paths
    assert "validator/verapdf.json" not in paths
    assert pack.evidence["reports"]["validator"] == "validator/html.json"


@pytest.mark.parametrize(
    "overrides",
    [
        {"recipe": "XYZ"},
        {"engine": None},
        {"pages": {"total": 2, "failed": [3]}},
        {"files": [{"path": "../escape.pdf", "sha256": "0" * 64, "bytes": 1}]},
        {"completed_at": "2026-12-06T21:00:00Z"},
        {"started_at": "2026-12-06T21:58:00"},
        {"unexpected": True},
        {"profile": "pdf_ua2_math"},  # validation was for ua1
    ],
)
def test_invalid_requests(
    signer: LocalKeySigner, tmp_path: Path, overrides: Any
) -> None:
    service = EvidenceService(signer, FilesystemEvidenceStore(tmp_path))
    with pytest.raises(EvidenceError) as error:
        service.handle(request_body(**overrides))
    assert error.value.error_code == "INVALID_REQUEST"


def test_service_with_filesystem_store_is_idempotent(
    signer: LocalKeySigner, tmp_path: Path
) -> None:
    service = EvidenceService(
        signer, FilesystemEvidenceStore(tmp_path), clock=lambda: NOW
    )
    first = handle_evidence(request_body(), service)
    assert first["reused"] is False
    assert first["evidence_prefix"].startswith(str(TENANT))
    assert first["retain_until"].startswith("2029-12-05")
    assert [f["path"] for f in first["files"]][-1] == SIGNATURE

    second = handle_evidence(request_body(), service)
    assert second["reused"] is True
    assert second["manifest_sha256"] == first["manifest_sha256"]

    pack_dir = tmp_path / first["evidence_prefix"]
    assert verify_pack(pack_dir, signer.public_key_pem()).ok


def test_inspect_reports_signature_and_tampering(
    signer: LocalKeySigner, tmp_path: Path
) -> None:
    service = EvidenceService(
        signer, FilesystemEvidenceStore(tmp_path), clock=lambda: NOW
    )
    prefix = handle_evidence(request_body(), service)["evidence_prefix"]
    report = service.inspect(prefix)
    assert report["ok"] is True
    assert report["signature_valid"] is True
    assert "evidence.json" in report["checked"]
    assert not report["mismatched"] and not report["missing"]
    assert all(a["path"].startswith("artifacts/") for a in report["artifacts"])
    assert report["manifest"]["schema_version"] == "manifest.v1"

    (tmp_path / prefix / "evidence.json").write_bytes(b"{}")
    tampered = service.inspect(prefix)
    assert tampered["ok"] is False
    assert tampered["mismatched"] == ["evidence.json"]

    with pytest.raises(EvidenceError) as missing:
        service.inspect(prefix.replace(str(TENANT), "nobody"))
    assert missing.value.error_code == "NOT_FOUND"
    with pytest.raises(EvidenceError) as bad:
        service.inspect("../")
    assert bad.value.error_code == "INVALID_REQUEST"


@pytest.fixture
def aws_env(monkeypatch: pytest.MonkeyPatch) -> Iterator[dict[str, str]]:
    for name in ("AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY"):
        monkeypatch.setenv(name, "testing")
    monkeypatch.setenv("AWS_DEFAULT_REGION", "us-east-1")
    with mock_aws():
        yield {
            "AWS_ENDPOINT_URL": "http://moto.invalid:5050",  # only gates bootstrap
            "AWS_DEFAULT_REGION": "us-east-1",
            "EVIDENCE_BOOTSTRAP_LOCAL": "1",
            "EVIDENCE_KMS_RAW_MESSAGES": "1",
            "EVIDENCE_RETENTION_DAYS": "30",
        }


def test_s3_object_lock_end_to_end(aws_env: dict[str, str], tmp_path: Path) -> None:
    """Acceptance 2 and 3: a signed pack in an Object-Locked bucket."""
    bucket, alias = bootstrap_local(aws_env)
    bootstrap_local(aws_env)  # idempotent
    service = evidence_service_from_env(aws_env)
    assert isinstance(service.store, S3EvidenceStore)
    assert isinstance(service.signer, KmsSigner)

    response = handle_evidence(request_body(), service)
    assert response["bucket"] == bucket
    assert response["lock_mode"] == "GOVERNANCE"
    prefix = response["evidence_prefix"]

    s3 = boto3.client("s3", region_name="us-east-1")
    key = prefix + "evidence.json"
    head = s3.head_object(Bucket=bucket, Key=key)
    assert head["ObjectLockMode"] == "GOVERNANCE"
    assert head["ObjectLockRetainUntilDate"] > datetime.now(UTC) + timedelta(days=29)
    version = head["VersionId"]

    with pytest.raises(ClientError) as denied:
        s3.delete_object(Bucket=bucket, Key=key, VersionId=version)
    assert denied.value.response["Error"]["Code"] == "AccessDenied"

    # Shortening retention is also refused by S3, but moto does not enforce it;
    # that half of acceptance 3 is checked against AWS (tracker proof p-steps).

    # A new put creates a new version; the locked one is kept.
    s3.put_object(Bucket=bucket, Key=key, Body=b"overwrite attempt")
    versions = s3.list_object_versions(Bucket=bucket, Prefix=key)["Versions"]
    assert version in {v["VersionId"] for v in versions}

    # Download the pack the way a customer receives it, and verify it offline.
    target = tmp_path / "pack"
    for entry in response["files"]:
        obj = s3.get_object(
            Bucket=bucket, Key=prefix + entry["path"], VersionId=entry["version_id"]
        )
        file = target / entry["path"]
        file.parent.mkdir(parents=True, exist_ok=True)
        file.write_bytes(obj["Body"].read())
    assert verify_pack(target, service.signer.public_key_pem()).ok
    assert alias == "alias/mpa-evidence-local"


def test_bootstrap_refuses_real_aws() -> None:
    with pytest.raises(EvidenceError) as error:
        bootstrap_local({})
    assert error.value.error_code == "NOT_CONFIGURED"


@pytest.mark.parametrize(
    ("env", "message"),
    [
        ({"EVIDENCE_STORE": "s3", "EVIDENCE_SIGNER": "local"}, "EVIDENCE_BUCKET"),
        ({"EVIDENCE_STORE": "filesystem", "EVIDENCE_SIGNER": "local"}, "EVIDENCE_DIR"),
        ({"EVIDENCE_STORE": "tape"}, "EVIDENCE_STORE"),
    ],
)
def test_configuration_errors(env: dict[str, str], message: str) -> None:
    with pytest.raises(EvidenceError) as error:
        evidence_service_from_env(env)
    assert error.value.error_code == "NOT_CONFIGURED"
    assert message in error.value.message


def test_filesystem_and_local_signer_from_env(tmp_path: Path) -> None:
    service = evidence_service_from_env(
        {
            "EVIDENCE_STORE": "filesystem",
            "EVIDENCE_DIR": str(tmp_path / "evidence"),
            "EVIDENCE_SIGNER": "local",
            "EVIDENCE_LOCAL_KEY_PATH": str(tmp_path / "key.pem"),
        }
    )
    response = service.handle(request_body())
    pack = tmp_path / "evidence" / response["evidence_prefix"]
    assert verify_pack(pack, service.signer.public_key_pem()).ok


def test_extend_raises_the_lock_and_never_lowers_it(aws_env: dict[str, str]) -> None:
    """A tenant's raised retention reaches packs already in the bucket."""
    bucket, _ = bootstrap_local(aws_env)
    service = evidence_service_from_env(aws_env)
    prefix = handle_evidence(request_body(), service)["evidence_prefix"]
    s3 = boto3.client("s3", region_name="us-east-1")
    keys = [
        o["Key"] for o in s3.list_objects_v2(Bucket=bucket, Prefix=prefix)["Contents"]
    ]

    later = (datetime.now(UTC) + timedelta(days=5 * 365)).replace(microsecond=0)
    result = service.extend(prefix, later)
    assert result["objects"] == len(keys)
    assert result["extended"] == len(keys)
    for key in keys:
        head = s3.head_object(Bucket=bucket, Key=key)
        assert head["ObjectLockRetainUntilDate"] == later
        assert head["ObjectLockMode"] == "GOVERNANCE"

    # Repeating it, or asking for an earlier date, changes nothing.
    assert service.extend(prefix, later)["extended"] == 0
    sooner = later - timedelta(days=365)
    assert service.extend(prefix, sooner)["extended"] == 0
    head = s3.head_object(Bucket=bucket, Key=keys[0])
    assert head["ObjectLockRetainUntilDate"] == later

    with pytest.raises(EvidenceError) as missing:
        service.extend(prefix.replace(str(TENANT), "nobody"), later)
    assert missing.value.error_code == "NOT_FOUND"
    with pytest.raises(EvidenceError) as naive:
        service.extend(prefix, later.replace(tzinfo=None))
    assert naive.value.error_code == "INVALID_REQUEST"


def test_extend_on_plain_files_counts_and_changes_nothing(
    signer: LocalKeySigner, tmp_path: Path
) -> None:
    service = EvidenceService(
        signer, FilesystemEvidenceStore(tmp_path), clock=lambda: NOW
    )
    prefix = handle_evidence(request_body(), service)["evidence_prefix"]
    result = service.extend(prefix, NOW + timedelta(days=3000))
    assert result["objects"] > 0
    assert result["extended"] == 0


def test_bundle_holds_the_pack_key_and_readme(
    signer: LocalKeySigner, tmp_path: Path
) -> None:
    import io
    import zipfile

    from mpa_pipeline.evidence.verify import verify_signature

    service = EvidenceService(
        signer, FilesystemEvidenceStore(tmp_path), clock=lambda: NOW
    )
    prefix = handle_evidence(request_body(), service)["evidence_prefix"]
    archive = zipfile.ZipFile(io.BytesIO(service.bundle(prefix)))
    names = set(archive.namelist())
    assert {"manifest.json", "manifest.sig", "public-key.pem", "README.txt"} <= names
    assert "evidence.json" in names
    assert not any(name.startswith("artifacts/") for name in names)
    assert verify_signature(
        archive.read("public-key.pem"),
        archive.read("manifest.json"),
        archive.read("manifest.sig"),
    )
    report = service.inspect(prefix)
    for path in report["checked"]:
        assert archive.read(path) == (tmp_path / prefix / path).read_bytes()

    with pytest.raises(EvidenceError) as missing:
        service.bundle(prefix.replace(str(TENANT), "nobody"))
    assert missing.value.error_code == "NOT_FOUND"
    with pytest.raises(EvidenceError) as bad:
        service.bundle("../")
    assert bad.value.error_code == "INVALID_REQUEST"


def test_review_revision_sits_beside_the_first_pack(
    signer: LocalKeySigner, tmp_path: Path
) -> None:
    service = EvidenceService(
        signer, FilesystemEvidenceStore(tmp_path), clock=lambda: NOW
    )
    first = handle_evidence(request_body(), service)
    reviewer = "5b8c7f0e-1d2a-4c3b-9e8f-7a6b5c4d3e2f"
    review = {
        "revision": 2,
        "supersedes": first["manifest_sha256"],
        "items_total": 2,
        "verified_by": reviewer,
        "verified_at": "2026-12-07T10:00:00Z",
        "decisions": [
            {
                "element_ref": "page:2/figure:1",
                "kind": "alt_text",
                "action": "edit",
                "alt": "Enrollment by college, 2021 to 2026.",
                "decorative": False,
                "resolved_by": reviewer,
                "resolved_at": "2026-12-07T09:59:00Z",
                "applied": True,
            },
            {
                "element_ref": "page:1/figure:1",
                "kind": "alt_text",
                "action": "approve",
                "resolved_by": reviewer,
                "resolved_at": "2026-12-07T09:58:00Z",
            },
        ],
    }
    second = handle_evidence(request_body(review=review), service)
    assert second["reused"] is False
    assert second["evidence_prefix"] == first["evidence_prefix"] + "revisions/2/"
    assert second["manifest_sha256"] != first["manifest_sha256"]

    evidence = second["evidence_json"]
    jsonschema.validate(evidence, SCHEMA)
    assert evidence["review"] == {
        "items_total": 2,
        "items_resolved": 2,
        "verified_by": reviewer,
        "verified_at": "2026-12-07T10:00:00Z",
        "revision": 2,
        "supersedes": first["manifest_sha256"],
        "edits_applied": 1,
    }
    assert evidence["reports"]["review"] == "review/decisions.jsonl"
    pack_dir = tmp_path / second["evidence_prefix"]
    lines = (pack_dir / "review/decisions.jsonl").read_text().splitlines()
    assert [json.loads(line)["element_ref"] for line in lines] == [
        "page:1/figure:1",
        "page:2/figure:1",
    ]
    assert verify_pack(pack_dir, signer.public_key_pem()).ok
    # The first pack is untouched and still verifies.
    assert verify_pack(tmp_path / first["evidence_prefix"], signer.public_key_pem()).ok
    # A retried step finds the revision it already wrote.
    assert handle_evidence(request_body(review=review), service)["reused"] is True
