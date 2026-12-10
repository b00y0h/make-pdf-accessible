"""The evidence step: validate the request, assemble, sign, store.

The pipeline Container's HTTP server mounts ``POST /evidence`` on
``handle_evidence``; ``EvidenceError`` maps to 422 ``{error_code, message}``.

Configuration (environment):

    EVIDENCE_STORE              s3 (default) | filesystem
    EVIDENCE_BUCKET             S3 bucket with Object Lock (s3 store)
    EVIDENCE_DIR                root directory (filesystem store)
    EVIDENCE_OBJECT_LOCK_MODE   GOVERNANCE (default; dev, staging) | COMPLIANCE (prod)
    EVIDENCE_RETENTION_DAYS     default retention, 1095 (3 years)
    EVIDENCE_SIGNER             kms (default) | local
    EVIDENCE_KMS_KEY_ID         key id, ARN or alias (kms signer)
    EVIDENCE_KMS_RAW_MESSAGES   1 against moto, which ignores MessageType=DIGEST
    EVIDENCE_LOCAL_KEY_PATH     PEM private key, created if absent (local signer)
    EVIDENCE_BOOTSTRAP_LOCAL    1 to create the buckets and key in a local emulator
    AUDIT_EXPORT_BUCKET         S3 bucket with Object Lock for monthly audit exports
                                (audit_export.py; unset: exports are off)
    AWS_ENDPOINT_URL            the moto server, locally
"""

from __future__ import annotations

import hashlib
import io
import json
import os
import zipfile
from collections.abc import Callable, Mapping
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

from pydantic import ValidationError as PydanticValidationError

from mpa_pipeline.evidence.assemble import MANIFEST, SIGNATURE, _iso, assemble
from mpa_pipeline.evidence.models import (
    EvidenceError,
    EvidenceRequest,
    EvidenceResponse,
    StoredFile,
)
from mpa_pipeline.evidence.store import (
    EvidenceStore,
    FilesystemEvidenceStore,
    S3EvidenceStore,
    StoreError,
)
from mpa_pipeline.evidence.verify import ARTIFACTS, verify_signature
from mpa_pipeline.models import EvidenceManifest
from mpa_pipeline.signing import KmsSigner, LocalKeySigner, Signer, SigningError
from mpa_pipeline.storage.keys import evidence_prefix

DEFAULT_RETENTION_DAYS = 1095
LOCAL_KEY_ALIAS = "alias/mpa-evidence-local"
LOCAL_BUCKET = "mpa-evidence-local"
LOCAL_AUDIT_BUCKET = "mpa-audit-exports-local"


def _now() -> datetime:
    return datetime.now(UTC)


class EvidenceService:
    def __init__(
        self,
        signer: Signer,
        store: EvidenceStore,
        *,
        retention_days: int = DEFAULT_RETENTION_DAYS,
        clock: Callable[[], datetime] = _now,
    ) -> None:
        self.signer = signer
        self.store = store
        self.retention_days = retention_days
        self._clock = clock

    def parse(self, body: Mapping[str, Any]) -> EvidenceRequest:
        try:
            return EvidenceRequest.model_validate(body)
        except PydanticValidationError as error:
            details = "; ".join(
                f"{'.'.join(str(p) for p in e['loc'])}: {e['msg']}"
                for e in error.errors()[:10]
            )
            raise EvidenceError("INVALID_REQUEST", details) from None

    def _existing(
        self, request: EvidenceRequest, prefix: str
    ) -> EvidenceResponse | None:
        """A complete pack already written for this job (a retried step)."""
        if self.store.get(prefix + SIGNATURE) is None:
            return None
        manifest_bytes = self.store.get(prefix + MANIFEST)
        evidence_bytes = self.store.get(prefix + "evidence.json")
        if manifest_bytes is None or evidence_bytes is None:
            return None
        manifest = EvidenceManifest.model_validate_json(manifest_bytes)
        evidence = json.loads(evidence_bytes)
        retention = evidence.get("retention", {})
        return EvidenceResponse(
            bucket=self.store.bucket,
            evidence_prefix=prefix,
            manifest_sha256=_sha256(manifest_bytes),
            signing_key=manifest.signing_key_arn or self.signer.key_id,
            signature_alg=self.signer.algorithm,
            lock_mode=retention.get("mode", self.store.lock_mode),
            retain_until=datetime.fromisoformat(
                retention.get("retain_until", _iso_now()).replace("Z", "+00:00")
            ),
            evidence_json=evidence,
            files=tuple(
                StoredFile(path=e.path, sha256=e.sha256, bytes=e.bytes, version_id=None)
                for e in manifest.entries
                if not e.path.startswith("artifacts/")
            ),
            reused=True,
        )

    def create(self, request: EvidenceRequest) -> EvidenceResponse:
        prefix = evidence_prefix(
            request.tenant_id, request.document_sha256, request.recipe, request.job_id
        )
        try:
            existing = self._existing(request, prefix)
        except StoreError as error:
            raise EvidenceError("STORE_FAILED", str(error)) from error
        if existing is not None:
            return existing

        now = self._clock()
        days = request.retention_days or self.retention_days
        retain_until = (now + timedelta(days=days)).replace(microsecond=0)
        try:
            pack = assemble(
                request,
                signer=self.signer,
                lock_mode=self.store.lock_mode,
                retain_until=retain_until,
                created_at=now,
            )
        except SigningError as error:
            raise EvidenceError("SIGNING_FAILED", str(error)) from error
        except Exception as error:  # KMS client errors surface here
            raise EvidenceError(
                "SIGNING_FAILED", f"{type(error).__name__}: {error}"
            ) from error

        stored: list[StoredFile] = []
        try:
            # manifest.sig goes last: its presence marks a complete pack.
            for item in pack.files:
                version = self.store.put(
                    pack.prefix + item.path, item.body, item.content_type, retain_until
                )
                stored.append(
                    StoredFile(
                        path=item.path,
                        sha256=item.sha256,
                        bytes=len(item.body),
                        version_id=version,
                    )
                )
        except StoreError as error:
            raise EvidenceError("STORE_FAILED", str(error)) from error

        return EvidenceResponse(
            bucket=self.store.bucket,
            evidence_prefix=pack.prefix,
            manifest_sha256=pack.file(MANIFEST).sha256,
            signing_key=self.signer.key_id,
            signature_alg=self.signer.algorithm,
            lock_mode=self.store.lock_mode,
            retain_until=retain_until,
            evidence_json=pack.evidence,
            files=tuple(stored),
        )

    def extend(self, prefix: str, retain_until: datetime) -> dict[str, Any]:
        """Raise the Object Lock on a stored pack to ``retain_until`` (never lower it).

        The signed evidence.json keeps the date the pack was written with; the bucket's
        lock and the database row carry the extension (ADR-0004).
        """
        if not prefix or not prefix.endswith("/") or ".." in prefix.split("/"):
            raise EvidenceError("INVALID_REQUEST", "prefix must be a pack prefix")
        if retain_until.tzinfo is None:
            raise EvidenceError("INVALID_REQUEST", "retain_until needs a time zone")
        try:
            if self.store.get(prefix + MANIFEST) is None:
                raise EvidenceError("NOT_FOUND", f"no pack at {prefix}")
            seen, extended = self.store.extend(prefix, retain_until)
        except StoreError as error:
            raise EvidenceError("STORE_FAILED", str(error)) from error
        return {
            "evidence_prefix": prefix,
            "retain_until": _iso(retain_until),
            "objects": seen,
            "extended": extended,
        }

    def inspect(self, prefix: str) -> dict[str, Any]:
        """Read a stored pack back and check it, as a customer would offline.

        Checks the manifest signature against the signer's public key and the
        SHA-256 and size of every pack file in the store. Entries under
        ``artifacts/`` live in R2, not here: they are returned for the caller
        to compare with its own copies.
        """
        if not prefix or not prefix.endswith("/") or ".." in prefix.split("/"):
            raise EvidenceError("INVALID_REQUEST", "prefix must be a pack prefix")
        try:
            manifest_bytes = self.store.get(prefix + MANIFEST)
            signature = self.store.get(prefix + SIGNATURE)
        except StoreError as error:
            raise EvidenceError("STORE_FAILED", str(error)) from error
        if manifest_bytes is None or signature is None:
            raise EvidenceError("NOT_FOUND", f"no complete pack at {prefix}")
        try:
            signature_valid = verify_signature(
                self.signer.public_key_pem(), manifest_bytes, signature
            )
        except Exception as error:  # a bad key or KMS error is a failed check
            raise EvidenceError(
                "VERIFY_FAILED", f"{type(error).__name__}: {error}"
            ) from error
        manifest = EvidenceManifest.model_validate_json(manifest_bytes)
        checked: list[str] = []
        mismatched: list[str] = []
        missing: list[str] = []
        artifacts: list[dict[str, Any]] = []
        for entry in manifest.entries:
            if entry.path.startswith(ARTIFACTS):
                artifacts.append(
                    {"path": entry.path, "sha256": entry.sha256, "bytes": entry.bytes}
                )
                continue
            try:
                body = self.store.get(prefix + entry.path)
            except StoreError as error:
                raise EvidenceError("STORE_FAILED", str(error)) from error
            if body is None:
                missing.append(entry.path)
            elif _sha256(body) != entry.sha256 or len(body) != entry.bytes:
                mismatched.append(entry.path)
            else:
                checked.append(entry.path)
        return {
            "evidence_prefix": prefix,
            "manifest": json.loads(manifest_bytes),
            "manifest_sha256": _sha256(manifest_bytes),
            "signature_alg": self.signer.algorithm,
            "signing_key": manifest.signing_key_arn or self.signer.key_id,
            "signature_valid": signature_valid,
            "checked": checked,
            "mismatched": mismatched,
            "missing": missing,
            "artifacts": artifacts,
            "ok": signature_valid and not mismatched and not missing,
        }

    def bundle(self, prefix: str) -> bytes:
        """The stored pack as one zip, for the customer to keep and check offline.

        Holds the signed manifest, its signature, every pack file the store
        holds, the signer's public key and a README saying how to check them.
        Entries under ``artifacts/`` live in R2 and are not included: their
        SHA-256 in the manifest matches the files the customer downloads.
        Refuses a pack whose manifest or signature is missing.
        """
        if not prefix or not prefix.endswith("/") or ".." in prefix.split("/"):
            raise EvidenceError("INVALID_REQUEST", "prefix must be a pack prefix")
        try:
            manifest_bytes = self.store.get(prefix + MANIFEST)
            signature = self.store.get(prefix + SIGNATURE)
        except StoreError as error:
            raise EvidenceError("STORE_FAILED", str(error)) from error
        if manifest_bytes is None or signature is None:
            raise EvidenceError("NOT_FOUND", f"no complete pack at {prefix}")
        manifest = EvidenceManifest.model_validate_json(manifest_bytes)
        buffer = io.BytesIO()
        with zipfile.ZipFile(buffer, "w", zipfile.ZIP_DEFLATED) as archive:
            archive.writestr(MANIFEST, manifest_bytes)
            archive.writestr(SIGNATURE, signature)
            archive.writestr("public-key.pem", self.signer.public_key_pem())
            for entry in manifest.entries:
                if entry.path.startswith(ARTIFACTS) or ".." in entry.path.split("/"):
                    continue
                try:
                    body = self.store.get(prefix + entry.path)
                except StoreError as error:
                    raise EvidenceError("STORE_FAILED", str(error)) from error
                if body is not None:
                    archive.writestr(entry.path, body)
            archive.writestr(
                "README.txt",
                BUNDLE_README.format(
                    algorithm=self.signer.algorithm,
                    key=manifest.signing_key_arn or self.signer.key_id,
                ),
            )
        return buffer.getvalue()

    def handle(self, body: Mapping[str, Any]) -> dict[str, Any]:
        result: dict[str, Any] = self.create(self.parse(body)).model_dump(mode="json")
        return result


BUNDLE_README = """Evidence pack

manifest.json   lists every file of the pack with its SHA-256 and size.
manifest.sig    is the signature over manifest.json ({algorithm}, key {key}).
public-key.pem  is the public half of that key.

To check the pack:
1. Verify manifest.sig over manifest.json with public-key.pem, for example
   openssl dgst -sha256 -verify public-key.pem -signature manifest.sig manifest.json
2. Compare the SHA-256 of each file here with its entry in manifest.json.
3. Entries under artifacts/ are the documents themselves (the fixed PDF or web
   page). Download them from your dashboard and compare their SHA-256 too.

The stored copy is locked against change until its retention date.
"""


def _sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _iso_now() -> str:
    return _now().isoformat()


def bootstrap_local(env: Mapping[str, str]) -> tuple[str, str]:
    """Create the evidence bucket (Object Lock) and signing key in a local emulator.

    Idempotent. Refuses to run without ``AWS_ENDPOINT_URL``, so it can never
    create resources in a real account.
    """
    if not env.get("AWS_ENDPOINT_URL"):
        raise EvidenceError(
            "NOT_CONFIGURED", "bootstrap_local only runs against an emulator endpoint"
        )
    from mpa_pipeline import aws

    session = aws.session(env)
    bucket = env.get("EVIDENCE_BUCKET") or LOCAL_BUCKET
    s3 = session.client("s3")
    existing = {b["Name"] for b in s3.list_buckets().get("Buckets", [])}
    audit_bucket = env.get("AUDIT_EXPORT_BUCKET") or LOCAL_AUDIT_BUCKET
    for name in (bucket, audit_bucket):
        if name not in existing:
            s3.create_bucket(Bucket=name, ObjectLockEnabledForBucket=True)
    kms = session.client("kms")
    alias = env.get("EVIDENCE_KMS_KEY_ID") or LOCAL_KEY_ALIAS
    aliases = {a["AliasName"] for a in kms.list_aliases().get("Aliases", [])}
    if alias.startswith("alias/") and alias not in aliases:
        key = kms.create_key(
            KeySpec="RSA_3072",
            KeyUsage="SIGN_VERIFY",
            Description="Local evidence signing key (emulator only)",
        )
        kms.create_alias(AliasName=alias, TargetKeyId=key["KeyMetadata"]["KeyId"])
    return bucket, alias


def evidence_service_from_env(env: Mapping[str, str] | None = None) -> EvidenceService:
    env = os.environ if env is None else env
    if env.get("EVIDENCE_BOOTSTRAP_LOCAL") == "1":
        bootstrap_local(env)
    retention = int(env.get("EVIDENCE_RETENTION_DAYS") or DEFAULT_RETENTION_DAYS)

    store_kind = env.get("EVIDENCE_STORE", "s3")
    signer_kind = env.get("EVIDENCE_SIGNER", "kms")
    session = None
    if store_kind == "s3" or signer_kind == "kms":
        from mpa_pipeline import aws

        session = aws.session(env)

    store: EvidenceStore
    if store_kind == "s3":
        assert session is not None
        bucket = env.get("EVIDENCE_BUCKET") or (
            LOCAL_BUCKET if env.get("EVIDENCE_BOOTSTRAP_LOCAL") == "1" else ""
        )
        if not bucket:
            raise EvidenceError("NOT_CONFIGURED", "EVIDENCE_BUCKET is not set")
        store = S3EvidenceStore(
            session.client("s3"),
            bucket,
            env.get("EVIDENCE_OBJECT_LOCK_MODE", "GOVERNANCE"),
        )
    elif store_kind == "filesystem":
        root = env.get("EVIDENCE_DIR")
        if not root:
            raise EvidenceError("NOT_CONFIGURED", "EVIDENCE_DIR is not set")
        store = FilesystemEvidenceStore(Path(root))
    else:
        raise EvidenceError("NOT_CONFIGURED", f"unknown EVIDENCE_STORE {store_kind!r}")

    signer: Signer
    if signer_kind == "kms":
        assert session is not None
        key_id = env.get("EVIDENCE_KMS_KEY_ID") or (
            LOCAL_KEY_ALIAS if env.get("EVIDENCE_BOOTSTRAP_LOCAL") == "1" else ""
        )
        if not key_id:
            raise EvidenceError("NOT_CONFIGURED", "EVIDENCE_KMS_KEY_ID is not set")
        signer = KmsSigner(
            session.client("kms"),
            key_id,
            raw_messages=env.get("EVIDENCE_KMS_RAW_MESSAGES") == "1",
        )
    elif signer_kind == "local":
        path = env.get("EVIDENCE_LOCAL_KEY_PATH")
        if not path:
            raise EvidenceError("NOT_CONFIGURED", "EVIDENCE_LOCAL_KEY_PATH is not set")
        signer = LocalKeySigner.load_or_create(Path(path))
    else:
        raise EvidenceError(
            "NOT_CONFIGURED", f"unknown EVIDENCE_SIGNER {signer_kind!r}"
        )

    return EvidenceService(signer, store, retention_days=retention)


_default: EvidenceService | None = None


def handle_evidence(
    body: Mapping[str, Any], service: EvidenceService | None = None
) -> dict[str, Any]:
    """``POST /evidence``: returns the response body or raises ``EvidenceError``."""
    global _default
    if service is None:
        if _default is None:
            _default = evidence_service_from_env()
        service = _default
    return service.handle(body)
