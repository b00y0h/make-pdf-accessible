"""Shared, immutable models for every pipeline step.

Every model is frozen and rejects unknown fields, so evidence data cannot change
after it is computed and a misspelled field fails loudly instead of vanishing.
"""

from __future__ import annotations

import json
import re
from datetime import UTC, datetime
from enum import StrEnum
from typing import Literal
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

SHA256_HEX = re.compile(r"^[0-9a-f]{64}$")


class Model(BaseModel):
    """Base for pipeline models: frozen and strict about extra fields."""

    model_config = ConfigDict(frozen=True, extra="forbid")


class JobStatus(StrEnum):
    """Lifecycle of a remediation job (pipeline PRD)."""

    QUEUED = "queued"
    SPLITTING = "splitting"
    PROCESSING_PAGES = "processing_pages"
    MERGING = "merging"
    VALIDATING = "validating"
    QA = "qa"
    EVIDENCE = "evidence"
    COMPLETED = "completed"
    PARTIAL = "partial"
    FAILED = "failed"
    CANCELLED = "cancelled"


class Profile(StrEnum):
    """Output profiles; each fixes the engine, validator flavour and XMP part."""

    PDF_UA1_STANDARD = "pdf_ua1_standard"
    PDF_UA2_MATH = "pdf_ua2_math"
    HTML_FIRST = "html_first"
    FORMS = "forms"


PROFILE_PDFUA_PART: dict[Profile, int | None] = {
    Profile.PDF_UA1_STANDARD: 1,
    Profile.PDF_UA2_MATH: 2,
    Profile.FORMS: 1,
    Profile.HTML_FIRST: None,
}


class TextBlock(Model):
    text: str
    kind: Literal["heading", "paragraph", "list_item", "table_cell", "caption", "other"]
    level: int | None = Field(default=None, ge=1, le=6)

    @model_validator(mode="after")
    def _level_only_for_headings(self) -> TextBlock:
        if self.level is not None and self.kind != "heading":
            raise ValueError("level is only allowed on headings")
        return self


class PageText(Model):
    page_number: int = Field(ge=1)
    lang: str | None = None
    blocks: tuple[TextBlock, ...] = ()
    source: Literal["text_layer", "textract"]
    confidence: float | None = Field(default=None, ge=0, le=1)


class TagOptions(Model):
    profile: Profile
    page_number: int = Field(ge=1)
    lang: str = Field(default="en", min_length=2)


class TaggedPage(Model):
    page_number: int = Field(ge=1)
    pdf: bytes = Field(repr=False)
    struct_elements: int = Field(ge=0)
    ocr_required: bool
    engine: str
    engine_version: str


class DocMeta(Model):
    title: str = Field(min_length=1)
    lang: str = Field(min_length=2)
    profile: Profile
    subject: str | None = None


class EngineCapabilities(Model):
    tables: bool
    lists: bool
    forms: bool
    math: bool
    languages: tuple[str, ...]
    max_pages_per_call: int = Field(ge=1)
    pdfua_parts: tuple[int, ...]


class QAElement(Model):
    element_id: str
    page_number: int = Field(ge=1)
    kind: Literal["figure", "heading", "table", "reading_order", "link", "form_field"]
    confidence: float = Field(ge=0, le=1)
    finding: str | None = None
    model: str
    prompt_version: str


def _check_sha256(value: str) -> str:
    if not SHA256_HEX.fullmatch(value):
        raise ValueError("must be 64 lowercase hex characters")
    return value


class ManifestEntry(Model):
    path: str = Field(min_length=1)
    sha256: str
    bytes: int = Field(ge=0)

    @field_validator("sha256")
    @classmethod
    def _sha(cls, value: str) -> str:
        return _check_sha256(value)

    @field_validator("path")
    @classmethod
    def _relative(cls, value: str) -> str:
        if value.startswith("/") or ".." in value.split("/"):
            raise ValueError("path must be relative and stay inside the pack")
        return value


class EvidenceManifest(Model):
    """The list of files in an evidence pack; its canonical bytes are signed."""

    schema_version: Literal["manifest.v1"] = "manifest.v1"
    job_id: UUID
    tenant_id: UUID
    document_sha256: str
    recipe: str
    entries: tuple[ManifestEntry, ...]
    signing_key_arn: str | None = None
    created_at: datetime

    @field_validator("document_sha256", "recipe")
    @classmethod
    def _hashes(cls, value: str) -> str:
        return _check_sha256(value)

    @field_validator("entries")
    @classmethod
    def _sorted_unique(
        cls, value: tuple[ManifestEntry, ...]
    ) -> tuple[ManifestEntry, ...]:
        paths = [entry.path for entry in value]
        if len(paths) != len(set(paths)):
            raise ValueError("duplicate paths in manifest")
        return tuple(sorted(value, key=lambda entry: entry.path))

    @field_validator("created_at")
    @classmethod
    def _utc(cls, value: datetime) -> datetime:
        if value.tzinfo is None:
            raise ValueError("created_at must be timezone-aware")
        return value.astimezone(UTC)

    def canonical_bytes(self) -> bytes:
        """Deterministic UTF-8 JSON: the input to the KMS signature (Spec 4)."""
        return json.dumps(
            self.model_dump(mode="json"),
            sort_keys=True,
            separators=(",", ":"),
            ensure_ascii=False,
        ).encode("utf-8")
