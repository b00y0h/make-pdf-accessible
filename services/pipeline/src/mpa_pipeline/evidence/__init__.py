"""Evidence pack v1: assemble, sign and store (Pipeline Spec 4, ADR-0004)."""

from mpa_pipeline.evidence.assemble import EvidencePack, assemble, build_evidence
from mpa_pipeline.evidence.models import (
    EvidenceError,
    EvidenceRequest,
    EvidenceResponse,
    FileRef,
    PageSummary,
    TimelineEvent,
)

__all__ = [
    "EvidenceError",
    "EvidencePack",
    "EvidenceRequest",
    "EvidenceResponse",
    "FileRef",
    "PageSummary",
    "TimelineEvent",
    "assemble",
    "build_evidence",
]
