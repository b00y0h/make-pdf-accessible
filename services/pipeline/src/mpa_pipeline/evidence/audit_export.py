"""Monthly audit log exports (Enterprise Spec 4, ADR-0013).

The pipeline Worker's cron reads one tenant's ``audit_log`` rows for a finished
calendar month and sends them here in parts of JSON lines. Each part is gzipped
and written to the Object-Locked audit export bucket; ``finish`` writes a
manifest of the parts and signs it with the evidence signing key, so a customer
can check offline that nothing was added, dropped or changed.

Keys: ``{tenant_id}/audit/{YYYY-MM}/part-00001.jsonl.gz`` ...,
``manifest.json`` and ``manifest.sig`` (written last: its presence marks a
complete export).

Every call is safe to repeat. A part with the same rows gzips to the same bytes
(no timestamp in the header) and is not written again; the manifest has no
timestamp either. So a deploy or an error mid-export only delays it to the
next cron run, which starts the month again and skips what is already stored.

Configuration: ``AUDIT_EXPORT_BUCKET`` (plus the evidence signer settings). With
``EVIDENCE_STORE=filesystem`` the exports go under ``EVIDENCE_DIR/audit-exports``.
"""

from __future__ import annotations

import gzip
import hashlib
import json
import os
from collections.abc import Mapping
from datetime import UTC, datetime
from pathlib import Path
from typing import Any
from uuid import UUID

from mpa_pipeline.evidence.assemble import MANIFEST, SIGNATURE, _iso, _json
from mpa_pipeline.evidence.models import EvidenceError
from mpa_pipeline.evidence.service import LOCAL_AUDIT_BUCKET
from mpa_pipeline.evidence.store import (
    EvidenceStore,
    FilesystemEvidenceStore,
    S3EvidenceStore,
    StoreError,
)
from mpa_pipeline.signing import Signer
from mpa_pipeline.storage.keys import audit_export_prefix

FORMAT = "mpa-audit-export/1"
MAX_PART = 9_999
MAX_PART_BYTES = 32 * 1024 * 1024
URL_SECONDS = 900


def _part_name(part: int) -> str:
    return f"part-{part:05d}.jsonl.gz"


def _sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _tenant(value: Any) -> UUID:
    try:
        return UUID(str(value))
    except ValueError as error:
        raise EvidenceError("INVALID_REQUEST", "tenant_id must be a UUID") from error


def _prefix(body: Mapping[str, Any]) -> str:
    month = body.get("month")
    if not isinstance(month, str):
        raise EvidenceError("INVALID_REQUEST", "month must be YYYY-MM")
    try:
        return audit_export_prefix(_tenant(body.get("tenant_id")), month)
    except ValueError as error:
        raise EvidenceError("INVALID_REQUEST", str(error)) from error


def _retain_until(body: Mapping[str, Any]) -> datetime:
    raw = body.get("retain_until")
    if not isinstance(raw, str):
        raise EvidenceError("INVALID_REQUEST", "retain_until must be ISO 8601")
    try:
        until = datetime.fromisoformat(raw.replace("Z", "+00:00"))
    except ValueError as error:
        raise EvidenceError(
            "INVALID_REQUEST", "retain_until is not ISO 8601"
        ) from error
    if until.tzinfo is None:
        raise EvidenceError("INVALID_REQUEST", "retain_until needs a time zone")
    if until <= datetime.now(UTC):
        raise EvidenceError("INVALID_REQUEST", "retain_until must be in the future")
    return until


def _part_number(value: Any) -> int:
    if isinstance(value, bool) or not isinstance(value, int):
        raise EvidenceError("INVALID_REQUEST", "part must be an integer")
    if not 1 <= value <= MAX_PART:
        raise EvidenceError("INVALID_REQUEST", f"part must be 1 to {MAX_PART}")
    return value


class AuditExporter:
    def __init__(self, signer: Signer, store: EvidenceStore) -> None:
        self.signer = signer
        self.store = store

    def _put_once(
        self, key: str, body: bytes, content_type: str, retain_until: datetime
    ) -> bool:
        """Write ``body`` unless the key already holds exactly these bytes."""
        if self.store.get(key) == body:
            return False
        self.store.put(key, body, content_type, retain_until)
        return True

    def put_part(self, body: Mapping[str, Any]) -> dict[str, Any]:
        prefix = _prefix(body)
        part = _part_number(body.get("part"))
        retain_until = _retain_until(body)
        lines = body.get("jsonl")
        if not isinstance(lines, str) or not lines.endswith("\n"):
            raise EvidenceError(
                "INVALID_REQUEST", "jsonl must be JSON lines, each ending in a newline"
            )
        raw = lines.encode("utf-8")
        if len(raw) > MAX_PART_BYTES:
            raise EvidenceError("INVALID_REQUEST", "part is too large")
        rows = 0
        for line in lines.splitlines():
            try:
                row = json.loads(line)
            except ValueError as error:
                raise EvidenceError(
                    "INVALID_REQUEST", f"line {rows + 1} is not JSON"
                ) from error
            if not isinstance(row, dict):
                raise EvidenceError(
                    "INVALID_REQUEST", f"line {rows + 1} is not an object"
                )
            rows += 1
        # mtime=0 keeps the bytes the same for the same rows, so a repeat is a no-op.
        data = gzip.compress(raw, mtime=0)
        key = prefix + _part_name(part)
        try:
            written = self._put_once(key, data, "application/gzip", retain_until)
        except StoreError as error:
            raise EvidenceError("STORE_FAILED", str(error)) from error
        return {
            "part": part,
            "key": key,
            "sha256": _sha256(data),
            "bytes": len(data),
            "rows": rows,
            "written": written,
        }

    def finish(self, body: Mapping[str, Any]) -> dict[str, Any]:
        prefix = _prefix(body)
        retain_until = _retain_until(body)
        parts = body.get("parts")
        if not isinstance(parts, list) or not parts:
            raise EvidenceError("INVALID_REQUEST", "parts must be a non-empty list")
        entries: list[dict[str, Any]] = []
        total = 0
        try:
            for index, item in enumerate(parts, start=1):
                if (
                    not isinstance(item, dict)
                    or _part_number(item.get("part")) != index
                ):
                    raise EvidenceError(
                        "INVALID_REQUEST", "parts must be numbered 1, 2, 3 ... in order"
                    )
                rows = item.get("rows")
                if isinstance(rows, bool) or not isinstance(rows, int) or rows < 1:
                    raise EvidenceError("INVALID_REQUEST", "each part needs rows >= 1")
                path = _part_name(index)
                stored = self.store.get(prefix + path)
                if stored is None:
                    raise EvidenceError("NOT_FOUND", f"{path} was not written")
                if _sha256(stored) != item.get("sha256"):
                    raise EvidenceError("INVALID_REQUEST", f"{path} does not match")
                entries.append(
                    {
                        "path": path,
                        "sha256": _sha256(stored),
                        "bytes": len(stored),
                        "rows": rows,
                    }
                )
                total += rows
            manifest = {
                "format": FORMAT,
                "tenant_id": str(_tenant(body.get("tenant_id"))),
                "month": str(body["month"]),
                "rows": total,
                "parts": entries,
                "signing_key_arn": self.signer.key_id,
                "signature_alg": self.signer.algorithm,
            }
            manifest_bytes = _json(manifest)
            wrote_manifest = self._put_once(
                prefix + MANIFEST, manifest_bytes, "application/json", retain_until
            )
            # A signature is written when the manifest is, or when an earlier run stopped
            # between the two: manifest.sig last marks the export complete.
            if wrote_manifest or self.store.get(prefix + SIGNATURE) is None:
                signature = self.signer.sign(manifest_bytes)
                self.store.put(
                    prefix + SIGNATURE,
                    signature,
                    "application/octet-stream",
                    retain_until,
                )
        except StoreError as error:
            raise EvidenceError("STORE_FAILED", str(error)) from error
        return {
            "bucket": self.store.bucket,
            "export_prefix": prefix,
            "manifest_sha256": _sha256(manifest_bytes),
            "rows": total,
            "parts": len(entries),
            "lock_mode": self.store.lock_mode,
            "retain_until": _iso(retain_until),
        }

    def urls(self, body: Mapping[str, Any]) -> dict[str, Any]:
        """Short-lived download links for a complete export."""
        prefix = _prefix(body)
        try:
            raw = self.store.get(prefix + MANIFEST)
            if raw is None or self.store.get(prefix + SIGNATURE) is None:
                raise EvidenceError("NOT_FOUND", f"no complete export at {prefix}")
            manifest = json.loads(raw)
            paths = [MANIFEST, SIGNATURE] + [p["path"] for p in manifest["parts"]]
            files = [
                {"path": path, "url": self.store.presign(prefix + path, URL_SECONDS)}
                for path in paths
            ]
        except StoreError as error:
            raise EvidenceError("STORE_FAILED", str(error)) from error
        return {
            "export_prefix": prefix,
            "rows": manifest["rows"],
            "expires_in": URL_SECONDS,
            "files": files,
        }


def audit_exporter_from_env(
    signer: Signer, evidence_store: EvidenceStore, env: Mapping[str, str] | None = None
) -> AuditExporter | None:
    """The exporter beside the evidence service, or None when no bucket is set."""
    env = os.environ if env is None else env
    if isinstance(evidence_store, FilesystemEvidenceStore):
        root = env.get("EVIDENCE_DIR")
        if not root:
            return None
        return AuditExporter(
            signer, FilesystemEvidenceStore(Path(root) / "audit-exports")
        )
    bucket = env.get("AUDIT_EXPORT_BUCKET") or (
        LOCAL_AUDIT_BUCKET if env.get("EVIDENCE_BOOTSTRAP_LOCAL") == "1" else ""
    )
    if not bucket or not isinstance(evidence_store, S3EvidenceStore):
        return None
    return AuditExporter(
        signer,
        S3EvidenceStore(evidence_store.client, bucket, evidence_store.lock_mode),
    )
