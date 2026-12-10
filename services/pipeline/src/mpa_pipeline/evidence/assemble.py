"""Assemble an evidence pack (ADR-0004, pipeline PRD feature 5).

A pack is a directory under ``{tenant}/evidence/{sha256}/{recipe}/{job_id}/``:

    evidence.json            schema evidence.v1 (schema/evidence.v1.json)
    timeline.jsonl           one stage event per line
    validator/verapdf.json   the validator step's full result, raw report included
                             (html_first: validator/html.json, with the raw axe-core and
                             Nu output also as validator/axe.json and
                             validator/html-validator.json)
    qa/elements.jsonl        per-element semantic QA scores (empty until Spec 6)
    manifest.json            every file above, and every artifact, with its SHA-256
    manifest.sig             RSASSA-PKCS1-v1_5 SHA-256 signature of manifest.json

Artifacts (the tagged PDF and friends) stay in R2; the manifest lists them as
``artifacts/<path>`` with the SHA-256 the Workflow computed when it wrote them,
so a downloaded artifact can be checked against the signed manifest.

Assembly is pure: no I/O, so it is tested without a store or a KMS key.
"""

from __future__ import annotations

import hashlib
import json
from dataclasses import dataclass, field
from datetime import datetime
from typing import Any

from mpa_pipeline import __version__
from mpa_pipeline.evidence.models import EvidenceRequest
from mpa_pipeline.models import (
    PROFILE_PDFUA_PART,
    EvidenceManifest,
    ManifestEntry,
    Profile,
)
from mpa_pipeline.signing import Signer
from mpa_pipeline.storage.keys import artifact_prefix, evidence_prefix

SCHEMA = "evidence.v1"
QA_FLAG_THRESHOLD = 0.75
EVIDENCE_JSON = "evidence.json"
TIMELINE = "timeline.jsonl"
VALIDATOR_REPORT = "validator/verapdf.json"
HTML_VALIDATOR_REPORT = "validator/html.json"
AXE_REPORT = "validator/axe.json"
NU_REPORT = "validator/html-validator.json"
QA_ELEMENTS = "qa/elements.jsonl"
REVIEW_DECISIONS = "review/decisions.jsonl"
MANIFEST = "manifest.json"
SIGNATURE = "manifest.sig"
ARTIFACTS_DIR = "artifacts/"


def _json(value: Any) -> bytes:
    return (
        json.dumps(value, sort_keys=True, indent=2, ensure_ascii=False) + "\n"
    ).encode("utf-8")


def _jsonl(rows: list[dict[str, Any]]) -> bytes:
    return "".join(
        json.dumps(row, sort_keys=True, separators=(",", ":"), ensure_ascii=False)
        + "\n"
        for row in rows
    ).encode("utf-8")


def _iso(value: datetime) -> str:
    return value.isoformat().replace("+00:00", "Z")


@dataclass(frozen=True)
class PackFile:
    path: str
    body: bytes
    content_type: str

    @property
    def sha256(self) -> str:
        return hashlib.sha256(self.body).hexdigest()


@dataclass(frozen=True)
class EvidencePack:
    prefix: str
    evidence: dict[str, Any]
    manifest: EvidenceManifest
    files: tuple[PackFile, ...] = field(default_factory=tuple)

    def file(self, path: str) -> PackFile:
        for item in self.files:
            if item.path == path:
                return item
        raise KeyError(path)


def derived_status(request: EvidenceRequest) -> str:
    """The document status the pack supports (``verified`` needs review, Spec 6)."""
    return "partial" if request.status == "partial" else "remediated"


def build_evidence(
    request: EvidenceRequest, *, lock_mode: str, retain_until: datetime
) -> dict[str, Any]:
    validation = request.validation
    flagged = [qa for qa in request.qa if qa.confidence < QA_FLAG_THRESHOLD]
    part = PROFILE_PDFUA_PART[request.profile]
    a_prefix = artifact_prefix(
        request.tenant_id, request.document_sha256, request.recipe
    )
    document = request.document
    return {
        "schema": SCHEMA,
        "document": {
            "id": str(document.id) if document and document.id else None,
            "sha256": request.document_sha256,
            "title": document.title if document else None,
            "pages": request.pages.total,
            "class": document.document_class if document else None,
        },
        "job": {
            "id": str(request.job_id),
            "tenant_id": str(request.tenant_id),
            "profile": request.profile.value,
            "status": request.status,
            "recipe": request.recipe,
            "pipeline": {"name": "mpa-pipeline", "version": __version__},
            "engine": request.engine.model_dump() if request.engine else None,
            "validator": (
                {
                    "name": validation.validator.name,
                    "version": validation.validator.version,
                    "profile": f"PDF/UA-{part}" if part else None,
                    "flavour": validation.flavour,
                }
                if validation
                else None
            ),
            "models": dict(sorted(request.models.items())),
            "prompt_versions": dict(sorted(request.prompt_versions.items())),
            "started_at": _iso(request.started_at),
            "completed_at": _iso(request.completed_at),
        },
        "results": {
            "status": derived_status(request),
            "validation": (
                ("passed" if validation.compliant else "failed")
                if validation
                else "not_run"
            ),
            "validator_compliant": validation.compliant if validation else None,
            "validator_failed_rules": validation.failed_rules if validation else None,
            "validator_failed_checks": validation.failed_checks if validation else None,
            "validator_passed_checks": validation.passed_checks if validation else None,
            "qa_elements": len(request.qa),
            "qa_flagged": len(flagged),
            "pages_total": request.pages.total,
            "pages_succeeded": request.pages.succeeded_count,
            "pages_failed": list(request.pages.failed),
        },
        "review": _review(request),
        "artifacts": [
            {
                "path": ref.path,
                "location": f"r2:{a_prefix}{ref.path}",
                "sha256": ref.sha256,
                "bytes": ref.bytes,
            }
            for ref in request.files
        ],
        "reports": {
            "validator": _validator_path(request) if validation else None,
            "qa": QA_ELEMENTS,
            **({"review": REVIEW_DECISIONS} if request.review else {}),
        },
        "timeline": TIMELINE,
        "retention": {"mode": lock_mode, "retain_until": _iso(retain_until)},
    }


def assemble(
    request: EvidenceRequest,
    *,
    signer: Signer,
    lock_mode: str,
    retain_until: datetime,
    created_at: datetime,
) -> EvidencePack:
    """Build every file of the pack, the manifest and its signature."""
    prefix = pack_prefix(request)
    evidence = build_evidence(request, lock_mode=lock_mode, retain_until=retain_until)
    files: list[PackFile] = [
        PackFile(EVIDENCE_JSON, _json(evidence), "application/json"),
        PackFile(
            TIMELINE,
            _jsonl(
                [
                    event.model_dump(mode="json", exclude_none=True)
                    for event in sorted(request.timeline, key=lambda e: e.at)
                ]
            ),
            "application/x-ndjson",
        ),
        PackFile(
            QA_ELEMENTS,
            _jsonl([qa.model_dump(mode="json") for qa in request.qa]),
            "application/x-ndjson",
        ),
    ]
    if request.review is not None:
        files.append(
            PackFile(
                REVIEW_DECISIONS,
                _jsonl(
                    [
                        d.model_dump(mode="json")
                        for d in sorted(
                            request.review.decisions, key=lambda d: d.element_ref
                        )
                    ]
                ),
                "application/x-ndjson",
            )
        )
    if request.validation is not None:
        files.append(
            PackFile(
                _validator_path(request),
                _json(request.validation.model_dump(mode="json")),
                "application/json",
            )
        )
        if request.profile is Profile.HTML_FIRST:
            report = request.validation.report
            for path, key in ((AXE_REPORT, "axe"), (NU_REPORT, "nu")):
                if isinstance(report.get(key), dict):
                    files.append(PackFile(path, _json(report[key]), "application/json"))

    entries = [
        ManifestEntry(path=item.path, sha256=item.sha256, bytes=len(item.body))
        for item in files
    ] + [
        ManifestEntry(path=ARTIFACTS_DIR + ref.path, sha256=ref.sha256, bytes=ref.bytes)
        for ref in request.files
    ]
    manifest = EvidenceManifest(
        job_id=request.job_id,
        tenant_id=request.tenant_id,
        document_sha256=request.document_sha256,
        recipe=request.recipe,
        entries=tuple(entries),
        signing_key_arn=signer.key_id,
        created_at=created_at,
    )
    manifest_bytes = manifest.canonical_bytes()
    signature = signer.sign(manifest_bytes)
    files.append(PackFile(MANIFEST, manifest_bytes, "application/json"))
    files.append(PackFile(SIGNATURE, signature, "application/octet-stream"))
    return EvidencePack(
        prefix=prefix, evidence=evidence, manifest=manifest, files=tuple(files)
    )


def pack_prefix(request: EvidenceRequest) -> str:
    """Where the pack goes: the job's prefix, or a revision beside the first pack."""
    prefix = evidence_prefix(
        request.tenant_id, request.document_sha256, request.recipe, request.job_id
    )
    if request.review is not None:
        prefix += f"revisions/{request.review.revision}/"
    return prefix


def _review(request: EvidenceRequest) -> dict[str, Any] | None:
    review = request.review
    if review is None:
        return None
    return {
        "items_total": review.items_total,
        "items_resolved": len(review.decisions),
        "verified_by": str(review.verified_by) if review.verified_by else None,
        "verified_at": _iso(review.verified_at),
        "revision": review.revision,
        "supersedes": review.supersedes,
        "edits_applied": sum(1 for d in review.decisions if d.applied),
    }


def _validator_path(request: EvidenceRequest) -> str:
    if request.profile is Profile.HTML_FIRST:
        return HTML_VALIDATOR_REPORT
    return VALIDATOR_REPORT
