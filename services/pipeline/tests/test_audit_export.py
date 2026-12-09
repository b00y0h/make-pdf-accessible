"""Monthly audit log exports: locked gzipped parts and a signed manifest."""

from __future__ import annotations

import gzip
import json
from collections.abc import Iterator
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

import boto3
import pytest
from moto import mock_aws

from mpa_pipeline.evidence import EvidenceError
from mpa_pipeline.evidence.audit_export import AuditExporter, audit_exporter_from_env
from mpa_pipeline.evidence.service import bootstrap_local, evidence_service_from_env
from mpa_pipeline.evidence.store import FilesystemEvidenceStore, S3EvidenceStore
from mpa_pipeline.signing import LocalKeySigner, verify_signature
from mpa_pipeline.tasks.server import PipelineApp, RequestError

TENANT = "11111111-2222-4333-8444-555555555555"
MONTH = "2026-11"


def until() -> str:
    return (datetime.now(UTC) + timedelta(days=400)).isoformat()


def rows(n: int, start: int = 0) -> str:
    return "".join(
        json.dumps({"id": f"r{i}", "action": "api_keys.insert"}) + "\n"
        for i in range(start, start + n)
    )


def part(n: int, lines: str, **extra: Any) -> dict[str, Any]:
    return {
        "tenant_id": TENANT,
        "month": MONTH,
        "part": n,
        "jsonl": lines,
        "retain_until": until(),
        **extra,
    }


@pytest.fixture
def exporter(tmp_path: Path) -> AuditExporter:
    return AuditExporter(
        LocalKeySigner.generate(bits=2048), FilesystemEvidenceStore(tmp_path)
    )


def test_parts_and_signed_manifest(exporter: AuditExporter, tmp_path: Path) -> None:
    one = exporter.put_part(part(1, rows(3)))
    two = exporter.put_part(part(2, rows(2, start=3)))
    assert one["key"] == f"{TENANT}/audit/{MONTH}/part-00001.jsonl.gz"
    assert (one["rows"], two["rows"]) == (3, 2)
    assert one["written"] is True

    done = exporter.finish(
        {
            "tenant_id": TENANT,
            "month": MONTH,
            "retain_until": until(),
            "parts": [
                {"part": 1, "sha256": one["sha256"], "rows": 3},
                {"part": 2, "sha256": two["sha256"], "rows": 2},
            ],
        }
    )
    assert done["rows"] == 5 and done["parts"] == 2

    prefix = tmp_path / TENANT / "audit" / MONTH
    manifest = (prefix / "manifest.json").read_bytes()
    signature = (prefix / "manifest.sig").read_bytes()
    assert verify_signature(exporter.signer.public_key_pem(), manifest, signature)
    parsed = json.loads(manifest)
    assert parsed["format"] == "mpa-audit-export/1"
    assert [p["rows"] for p in parsed["parts"]] == [3, 2]
    text = gzip.decompress((prefix / "part-00001.jsonl.gz").read_bytes()).decode()
    assert text == rows(3)

    links = exporter.urls({"tenant_id": TENANT, "month": MONTH})
    assert [f["path"] for f in links["files"]] == [
        "manifest.json",
        "manifest.sig",
        "part-00001.jsonl.gz",
        "part-00002.jsonl.gz",
    ]


def test_repeating_a_run_writes_nothing_new(exporter: AuditExporter) -> None:
    """A deploy mid-export reruns the month: same rows, same bytes, no new writes."""
    first = exporter.put_part(part(1, rows(4)))
    again = exporter.put_part(part(1, rows(4)))
    assert again["sha256"] == first["sha256"]
    assert again["written"] is False
    body = {
        "tenant_id": TENANT,
        "month": MONTH,
        "retain_until": until(),
        "parts": [{"part": 1, "sha256": first["sha256"], "rows": 4}],
    }
    assert exporter.finish(body) == exporter.finish(body)  # filesystem refuses rewrites


def test_finish_checks_the_stored_parts(exporter: AuditExporter) -> None:
    one = exporter.put_part(part(1, rows(1)))
    base = {"tenant_id": TENANT, "month": MONTH, "retain_until": until()}
    with pytest.raises(EvidenceError) as missing:
        exporter.finish(
            {
                **base,
                "parts": [
                    {"part": 1, "sha256": one["sha256"], "rows": 1},
                    {"part": 2, "sha256": "0" * 64, "rows": 1},
                ],
            }
        )
    assert missing.value.error_code == "NOT_FOUND"
    with pytest.raises(EvidenceError) as changed:
        exporter.finish({**base, "parts": [{"part": 1, "sha256": "0" * 64, "rows": 1}]})
    assert changed.value.error_code == "INVALID_REQUEST"
    with pytest.raises(EvidenceError) as order:
        exporter.finish(
            {**base, "parts": [{"part": 2, "sha256": one["sha256"], "rows": 1}]}
        )
    assert order.value.error_code == "INVALID_REQUEST"


@pytest.mark.parametrize(
    "overrides",
    [
        {"month": "2026-13"},
        {"month": "../x"},
        {"tenant_id": "nope"},
        {"part": 0},
        {"part": True},
        {"jsonl": "no newline"},
        {"jsonl": "[1]\n"},
        {"jsonl": "{bad\n"},
        {"retain_until": "2020-01-01T00:00:00Z"},
        {"retain_until": "2030-01-01T00:00:00"},
    ],
)
def test_bad_parts_are_refused(
    exporter: AuditExporter, overrides: dict[str, Any]
) -> None:
    with pytest.raises(EvidenceError) as error:
        exporter.put_part({**part(1, rows(1)), **overrides})
    assert error.value.error_code == "INVALID_REQUEST"


def test_urls_need_a_complete_export(exporter: AuditExporter) -> None:
    exporter.put_part(part(1, rows(1)))
    with pytest.raises(EvidenceError) as error:
        exporter.urls({"tenant_id": TENANT, "month": MONTH})
    assert error.value.error_code == "NOT_FOUND"


def test_server_route_without_a_bucket() -> None:
    from mpa_pipeline.engines.registry import get_engine

    app = PipelineApp(get_engine("fake"))
    with pytest.raises(RequestError) as error:
        app.run_audit_export("/audit/export/part", b"{}")
    assert error.value.error_code == "AUDIT_EXPORT_NOT_CONFIGURED"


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
            "AUDIT_EXPORT_BUCKET": "audit-exports-test",
        }


def test_s3_exports_are_locked(aws_env: dict[str, str]) -> None:
    bootstrap_local(aws_env)
    service = evidence_service_from_env(aws_env)
    exporter = audit_exporter_from_env(service.signer, service.store, aws_env)
    assert exporter is not None
    assert isinstance(exporter.store, S3EvidenceStore)
    assert exporter.store.bucket == "audit-exports-test"

    one = exporter.put_part(part(1, rows(2)))
    exporter.finish(
        {
            "tenant_id": TENANT,
            "month": MONTH,
            "retain_until": until(),
            "parts": [{"part": 1, "sha256": one["sha256"], "rows": 2}],
        }
    )
    s3 = boto3.client("s3", region_name="us-east-1")
    for name in ("part-00001.jsonl.gz", "manifest.json", "manifest.sig"):
        head = s3.head_object(
            Bucket="audit-exports-test", Key=f"{TENANT}/audit/{MONTH}/{name}"
        )
        assert head["ObjectLockMode"] == "GOVERNANCE"
        assert head["ObjectLockRetainUntilDate"] > datetime.now(UTC) + timedelta(
            days=399
        )
    links = exporter.urls({"tenant_id": TENANT, "month": MONTH})
    assert links["files"][0]["url"].startswith("https://")


def test_no_bucket_means_no_exporter(aws_env: dict[str, str]) -> None:
    env = {**aws_env, "EVIDENCE_BOOTSTRAP_LOCAL": "0", "AUDIT_EXPORT_BUCKET": ""}
    store = S3EvidenceStore(
        boto3.client("s3", region_name="us-east-1"), "b", "GOVERNANCE"
    )
    assert (
        audit_exporter_from_env(LocalKeySigner.generate(bits=2048), store, env) is None
    )
