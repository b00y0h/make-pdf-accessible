"""The canonical tenant-prefixed S3 key layout (ADR-0008).

Every bucket keys objects as ``{tenant_id}/{kind}/...`` so IAM ABAC conditions
on the ``tenant_id`` session tag can confine a task to its tenant's prefix.
Every writer builds keys here; nothing formats a key by hand.
"""

from __future__ import annotations

import re
from uuid import UUID

_SHA256 = re.compile(r"^[0-9a-f]{64}$")
_MONTH = re.compile(r"^[0-9]{4}-(0[1-9]|1[0-2])$")
_COMPONENT = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]*$")


def _tenant(tenant_id: UUID) -> str:
    if not isinstance(tenant_id, UUID):
        raise ValueError("tenant_id must be a UUID")
    return str(tenant_id)


def _uuid(value: UUID, field: str) -> str:
    if not isinstance(value, UUID):
        raise ValueError(f"{field} must be a UUID")
    return str(value)


def _hash(value: str, field: str) -> str:
    if not _SHA256.fullmatch(value):
        raise ValueError(f"{field} must be 64 lowercase hex characters")
    return value


def _component(value: str, field: str) -> str:
    if not _COMPONENT.fullmatch(value) or ".." in value:
        raise ValueError(f"{field} is not a safe key component")
    return value


def incoming_key(tenant_id: UUID, upload_id: str) -> str:
    """Where an upload lands before it is hashed."""
    return f"{_tenant(tenant_id)}/incoming/{_component(upload_id, 'upload_id')}.pdf"


def original_key(tenant_id: UUID, sha256: str) -> str:
    """The content-addressed original."""
    return f"{_tenant(tenant_id)}/originals/{_hash(sha256, 'sha256')}.pdf"


def artifact_prefix(tenant_id: UUID, sha256: str, recipe: str) -> str:
    """Prefix for every artifact produced from these bytes with this recipe."""
    return (
        f"{_tenant(tenant_id)}/artifacts/"
        f"{_hash(sha256, 'sha256')}/{_hash(recipe, 'recipe')}/"
    )


def evidence_prefix(tenant_id: UUID, sha256: str, recipe: str, job_id: UUID) -> str:
    """Prefix of one job's evidence pack."""
    return (
        f"{_tenant(tenant_id)}/evidence/{_hash(sha256, 'sha256')}/"
        f"{_hash(recipe, 'recipe')}/{_uuid(job_id, 'job_id')}/"
    )


def audit_export_prefix(tenant_id: UUID, month: str) -> str:
    """Prefix of one tenant's audit log export for one calendar month (YYYY-MM)."""
    if not _MONTH.fullmatch(month):
        raise ValueError("month must be YYYY-MM")
    return f"{_tenant(tenant_id)}/audit/{month}/"


def _page(page_number: int) -> str:
    if isinstance(page_number, bool) or not isinstance(page_number, int):
        raise ValueError("page_number must be an int")
    if not 1 <= page_number <= 99_999:
        raise ValueError("page_number must be between 1 and 99999")
    return f"{page_number:05d}"


def page_key(tenant_id: UUID, job_id: UUID, page_number: int) -> str:
    """A split single-page PDF in the temporary bucket."""
    return (
        f"{_tenant(tenant_id)}/pages/{_uuid(job_id, 'job_id')}/{_page(page_number)}.pdf"
    )


def tagged_page_key(tenant_id: UUID, job_id: UUID, page_number: int) -> str:
    """A page after the tag step, beside the split pages."""
    return (
        f"{_tenant(tenant_id)}/pages/{_uuid(job_id, 'job_id')}/tagged/"
        f"{_page(page_number)}.pdf"
    )


def ocr_page_key(tenant_id: UUID, job_id: UUID, page_number: int) -> str:
    """A scanned page after the OCR step (text layer added), before tagging."""
    return (
        f"{_tenant(tenant_id)}/pages/{_uuid(job_id, 'job_id')}/ocr/"
        f"{_page(page_number)}.pdf"
    )


def described_page_key(tenant_id: UUID, job_id: UUID, page_number: int) -> str:
    """A tagged page after the describe step (alt text on its figures)."""
    return (
        f"{_tenant(tenant_id)}/pages/{_uuid(job_id, 'job_id')}/described/"
        f"{_page(page_number)}.pdf"
    )
