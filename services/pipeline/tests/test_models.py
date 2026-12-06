"""Model validation and the manifest's canonical bytes."""

from __future__ import annotations

import json
from datetime import UTC, datetime, timedelta, timezone
from uuid import UUID

import pytest
from pydantic import ValidationError

from mpa_pipeline.models import (
    DocMeta,
    EvidenceManifest,
    JobStatus,
    ManifestEntry,
    PageText,
    Profile,
    QAElement,
    TagOptions,
    TextBlock,
)

JOB = UUID("6f1c2b8e-0d4a-4c55-9a51-3f0f3c7f1a01")
TENANT = UUID("0b6f4f7e-9a7e-4f6c-8a3d-5b8c2f9e7d10")
SHA_A = "a" * 64
SHA_B = "b" * 64


def _manifest(**overrides: object) -> EvidenceManifest:
    fields: dict[str, object] = {
        "job_id": JOB,
        "tenant_id": TENANT,
        "document_sha256": SHA_A,
        "recipe": SHA_B,
        "entries": (
            ManifestEntry(path="validator/verapdf.json", sha256=SHA_A, bytes=10),
            ManifestEntry(path="evidence.json", sha256=SHA_B, bytes=20),
        ),
        "created_at": datetime(2026, 12, 6, 12, 0, tzinfo=UTC),
    }
    fields.update(overrides)
    return EvidenceManifest.model_validate(fields)


def test_job_status_includes_partial() -> None:
    assert JobStatus("partial") is JobStatus.PARTIAL
    assert {status.value for status in JobStatus} >= {
        "queued",
        "completed",
        "partial",
        "failed",
        "cancelled",
    }


def test_models_are_frozen_and_reject_unknown_fields() -> None:
    meta = DocMeta(title="T", lang="en", profile=Profile.FORMS)
    with pytest.raises(ValidationError):
        meta.title = "changed"  # type: ignore[misc]
    with pytest.raises(ValidationError):
        DocMeta.model_validate(
            {"title": "T", "lang": "en", "profile": "forms", "extra": 1}
        )


def test_numeric_bounds_are_enforced() -> None:
    with pytest.raises(ValidationError):
        TagOptions(profile=Profile.FORMS, page_number=0)
    with pytest.raises(ValidationError):
        PageText(page_number=1, source="textract", confidence=1.5)
    with pytest.raises(ValidationError):
        QAElement(
            element_id="e1",
            page_number=1,
            kind="figure",
            confidence=-0.1,
            model="m",
            prompt_version="qa.v1",
        )


def test_heading_level_only_on_headings() -> None:
    TextBlock(text="H", kind="heading", level=3)
    with pytest.raises(ValidationError):
        TextBlock(text="P", kind="paragraph", level=2)


def test_manifest_sorts_entries_and_round_trips() -> None:
    manifest = _manifest()
    assert [entry.path for entry in manifest.entries] == [
        "evidence.json",
        "validator/verapdf.json",
    ]
    again = EvidenceManifest.model_validate_json(manifest.model_dump_json())
    assert again == manifest


def test_manifest_canonical_bytes_are_deterministic() -> None:
    first = _manifest().canonical_bytes()
    reordered = _manifest(entries=tuple(reversed(_manifest().entries)))
    assert reordered.canonical_bytes() == first
    decoded = json.loads(first)
    assert list(decoded) == sorted(decoded)
    assert b" " not in first


def test_manifest_normalises_created_at_to_utc() -> None:
    eastern = timezone(timedelta(hours=-5))
    manifest = _manifest(created_at=datetime(2026, 12, 6, 7, 0, tzinfo=eastern))
    assert manifest.created_at == datetime(2026, 12, 6, 12, 0, tzinfo=UTC)
    with pytest.raises(ValidationError):
        _manifest(created_at=datetime(2026, 12, 6, 12, 0))


@pytest.mark.parametrize(
    "overrides",
    [
        {"document_sha256": "A" * 64},
        {"recipe": "abc"},
        {
            "entries": (
                ManifestEntry(path="evidence.json", sha256=SHA_A, bytes=1),
                ManifestEntry(path="evidence.json", sha256=SHA_B, bytes=2),
            )
        },
    ],
)
def test_manifest_rejects_bad_values(overrides: dict[str, object]) -> None:
    with pytest.raises(ValidationError):
        _manifest(**overrides)


@pytest.mark.parametrize("path", ["/evidence.json", "../evidence.json", "a/../b"])
def test_manifest_entry_paths_stay_inside_the_pack(path: str) -> None:
    with pytest.raises(ValidationError):
        ManifestEntry(path=path, sha256=SHA_A, bytes=1)
