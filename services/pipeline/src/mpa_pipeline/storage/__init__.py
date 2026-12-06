"""Storage layout shared by every pipeline writer."""

from mpa_pipeline.storage.keys import (
    artifact_prefix,
    evidence_prefix,
    incoming_key,
    original_key,
    page_key,
    tagged_page_key,
)

__all__ = [
    "artifact_prefix",
    "evidence_prefix",
    "incoming_key",
    "original_key",
    "page_key",
    "tagged_page_key",
]
