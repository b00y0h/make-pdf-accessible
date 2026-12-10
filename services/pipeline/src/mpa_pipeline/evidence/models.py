"""What the evidence step receives and returns (``POST /evidence``)."""

from __future__ import annotations

from datetime import UTC, datetime
from typing import Any, Literal
from uuid import UUID

from pydantic import Field, field_validator, model_validator

from mpa_pipeline.models import SHA256_HEX, Model, Profile, QAElement
from mpa_pipeline.validation.models import ToolVersion, ValidationResult


def _sha(value: str) -> str:
    if not SHA256_HEX.fullmatch(value):
        raise ValueError("must be 64 lowercase hex characters")
    return value


def _aware(value: datetime) -> datetime:
    if value.tzinfo is None:
        raise ValueError("timestamps must be timezone-aware")
    return value.astimezone(UTC)


class EvidenceError(Exception):
    """The evidence step refused or failed (``error_code`` is machine-readable).

    Codes: ``INVALID_REQUEST`` (the body does not match ``EvidenceRequest``),
    ``SIGNING_FAILED``, ``STORE_FAILED``, ``NOT_CONFIGURED``.
    """

    def __init__(self, error_code: str, message: str) -> None:
        super().__init__(f"{error_code}: {message}")
        self.error_code = error_code
        self.message = message


class FileRef(Model):
    """An artifact the Workflow wrote to R2, relative to the artifact prefix."""

    path: str = Field(min_length=1)
    sha256: str
    bytes: int = Field(ge=0)

    @field_validator("sha256")
    @classmethod
    def _hash(cls, value: str) -> str:
        return _sha(value)

    @field_validator("path")
    @classmethod
    def _relative(cls, value: str) -> str:
        parts = value.split("/")
        if value.startswith("/") or any(part in ("", ".", "..") for part in parts):
            raise ValueError("path must be relative and stay inside the prefix")
        return value


class TimelineEvent(Model):
    at: datetime
    step: str = Field(min_length=1)
    status: str = Field(min_length=1)
    detail: str | dict[str, Any] | None = None

    @field_validator("at")
    @classmethod
    def _utc(cls, value: datetime) -> datetime:
        return _aware(value)


class PageSummary(Model):
    total: int = Field(ge=0)
    succeeded: int | None = Field(default=None, ge=0)
    failed: tuple[int, ...] = ()

    @model_validator(mode="after")
    def _consistent(self) -> PageSummary:
        if any(page < 1 or page > self.total for page in self.failed):
            raise ValueError("failed pages must be between 1 and total")
        if len(set(self.failed)) != len(self.failed):
            raise ValueError("failed pages must be unique")
        if (
            self.succeeded is not None
            and self.succeeded + len(self.failed) > self.total
        ):
            raise ValueError("succeeded + failed exceeds total")
        return self

    @property
    def succeeded_count(self) -> int:
        if self.succeeded is not None:
            return self.succeeded
        return self.total - len(self.failed)


class DocumentInfo(Model):
    id: UUID | None = None
    title: str | None = None
    document_class: str | None = Field(default=None, alias="class")


class ReviewDecision(Model):
    """One review item as a person answered it (Spec 6)."""

    element_ref: str = Field(min_length=1, max_length=200)
    kind: str = Field(min_length=1, max_length=40)
    action: Literal["approve", "edit", "reject"]
    alt: str | None = Field(default=None, max_length=2000)
    decorative: bool | None = None
    resolved_by: UUID | None = None
    resolved_at: datetime
    # Whether the answer changed the delivered file (an edit that reached the PDF).
    applied: bool = False

    @field_validator("resolved_at")
    @classmethod
    def _utc(cls, value: datetime) -> datetime:
        return _aware(value)


class ReviewInfo(Model):
    """A person's review of a finished job: written as a new revision of its pack.

    The first pack stays as it was (Object Lock); this revision lives beside it at
    ``<pack prefix>revisions/<n>/`` and names the manifest it supersedes.
    """

    revision: int = Field(ge=2, le=1000)
    supersedes: str
    items_total: int = Field(ge=0)
    verified_by: UUID | None = None
    verified_at: datetime
    decisions: tuple[ReviewDecision, ...] = ()

    @field_validator("supersedes")
    @classmethod
    def _hash(cls, value: str) -> str:
        return _sha(value)

    @field_validator("verified_at")
    @classmethod
    def _utc(cls, value: datetime) -> datetime:
        return _aware(value)


class EvidenceRequest(Model):
    job_id: UUID
    tenant_id: UUID
    document_sha256: str
    recipe: str
    profile: Profile
    status: Literal["completed", "partial"]
    engine: ToolVersion | None
    pages: PageSummary
    files: tuple[FileRef, ...] = ()
    validation: ValidationResult | None = None
    qa: tuple[QAElement, ...] = ()
    timeline: tuple[TimelineEvent, ...] = ()
    started_at: datetime
    completed_at: datetime
    document: DocumentInfo | None = None
    models: dict[str, str] = Field(default_factory=dict)
    prompt_versions: dict[str, str] = Field(default_factory=dict)
    retention_days: int | None = Field(default=None, ge=1, le=36_500)
    review: ReviewInfo | None = None

    @field_validator("document_sha256", "recipe")
    @classmethod
    def _hashes(cls, value: str) -> str:
        return _sha(value)

    @field_validator("started_at", "completed_at")
    @classmethod
    def _utc(cls, value: datetime) -> datetime:
        return _aware(value)

    @field_validator("files")
    @classmethod
    def _unique(cls, value: tuple[FileRef, ...]) -> tuple[FileRef, ...]:
        paths = [ref.path for ref in value]
        if len(paths) != len(set(paths)):
            raise ValueError("duplicate file paths")
        return tuple(sorted(value, key=lambda ref: ref.path))

    @model_validator(mode="after")
    def _coherent(self) -> EvidenceRequest:
        if self.completed_at < self.started_at:
            raise ValueError("completed_at is before started_at")
        if self.validation is not None and self.validation.profile != self.profile:
            raise ValueError("validation.profile does not match profile")
        # html_first is built from the tagging engine's structure tree, so it names one too.
        if self.engine is None:
            raise ValueError("engine is required")
        return self


class StoredFile(Model):
    path: str
    sha256: str
    bytes: int
    version_id: str | None


class EvidenceResponse(Model):
    bucket: str
    evidence_prefix: str
    manifest_sha256: str
    signing_key: str
    signature_alg: str
    lock_mode: str
    retain_until: datetime
    evidence_json: dict[str, Any]
    files: tuple[StoredFile, ...]
    reused: bool = False
