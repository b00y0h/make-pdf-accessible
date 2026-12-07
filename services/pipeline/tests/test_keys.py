"""The tenant-prefixed key layout."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any
from uuid import UUID

import pytest

from mpa_pipeline.storage import (
    artifact_prefix,
    described_page_key,
    evidence_prefix,
    incoming_key,
    ocr_page_key,
    original_key,
    page_key,
    tagged_page_key,
)

TENANT = UUID("0B6F4F7E-9A7E-4F6C-8A3D-5B8C2F9E7D10")
JOB = UUID("6f1c2b8e-0d4a-4c55-9a51-3f0f3c7f1a01")
SHA = "a" * 64
RECIPE = "b" * 64
T = "0b6f4f7e-9a7e-4f6c-8a3d-5b8c2f9e7d10"


def test_layout() -> None:
    assert incoming_key(TENANT, "upload-1") == f"{T}/incoming/upload-1.pdf"
    assert original_key(TENANT, SHA) == f"{T}/originals/{SHA}.pdf"
    assert artifact_prefix(TENANT, SHA, RECIPE) == f"{T}/artifacts/{SHA}/{RECIPE}/"
    assert (
        evidence_prefix(TENANT, SHA, RECIPE, JOB)
        == f"{T}/evidence/{SHA}/{RECIPE}/{JOB}/"
    )
    assert page_key(TENANT, JOB, 7) == f"{T}/pages/{JOB}/00007.pdf"


def test_every_key_starts_with_the_tenant() -> None:
    keys = [
        incoming_key(TENANT, "u"),
        original_key(TENANT, SHA),
        artifact_prefix(TENANT, SHA, RECIPE),
        evidence_prefix(TENANT, SHA, RECIPE, JOB),
        page_key(TENANT, JOB, 1),
    ]
    assert all(key.startswith(f"{T}/") for key in keys)


@pytest.mark.parametrize(
    "call",
    [
        lambda: original_key(str(TENANT), SHA),  # type: ignore[arg-type]
        lambda: original_key(TENANT, SHA.upper()),
        lambda: original_key(TENANT, "a" * 63),
        lambda: artifact_prefix(TENANT, SHA, "recipe"),
        lambda: evidence_prefix(TENANT, SHA, RECIPE, "job"),  # type: ignore[arg-type]
        lambda: incoming_key(TENANT, "../escape"),
        lambda: incoming_key(TENANT, "a/b"),
        lambda: incoming_key(TENANT, ""),
        lambda: page_key(TENANT, JOB, 0),
        lambda: page_key(TENANT, JOB, 100_000),
        lambda: page_key(TENANT, JOB, True),
    ],
)
def test_rejects_unsafe_input(call: Any) -> None:
    with pytest.raises(ValueError):
        call()


def test_shared_vectors_match_the_typescript_builder() -> None:
    """workers/pipeline/test/keys.test.ts checks the same file."""
    v = json.loads(
        (Path(__file__).parent / "fixtures" / "key-vectors.json").read_text()
    )
    tenant, job = UUID(v["tenant_id"]), UUID(v["job_id"])
    sha, recipe, page = v["sha256"], v["recipe"], v["page_number"]
    actual = {
        "incoming_key": incoming_key(tenant, v["upload_id"]),
        "original_key": original_key(tenant, sha),
        "artifact_prefix": artifact_prefix(tenant, sha, recipe),
        "evidence_prefix": evidence_prefix(tenant, sha, recipe, job),
        "page_key": page_key(tenant, job, page),
        "tagged_page_key": tagged_page_key(tenant, job, page),
        "ocr_page_key": ocr_page_key(tenant, job, page),
        "described_page_key": described_page_key(tenant, job, page),
    }
    assert actual == v["expected"]
