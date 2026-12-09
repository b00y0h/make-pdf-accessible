"""Where evidence packs are written.

``S3EvidenceStore`` is the real thing: an S3 bucket with Object Lock, each object
written with an explicit lock mode and retain-until date (ADR-0004). Locally it
points at a moto server through ``AWS_ENDPOINT_URL``. ``FilesystemEvidenceStore``
writes plain files and refuses to overwrite one, for running with no emulator.
"""

from __future__ import annotations

import base64
import hashlib
from datetime import datetime
from pathlib import Path
from typing import TYPE_CHECKING, Protocol, runtime_checkable

if TYPE_CHECKING:
    from mypy_boto3_s3.client import S3Client

LOCK_MODES = ("GOVERNANCE", "COMPLIANCE")


class StoreError(Exception):
    """The store refused or failed a write or read."""


@runtime_checkable
class EvidenceStore(Protocol):
    @property
    def bucket(self) -> str: ...

    @property
    def lock_mode(self) -> str: ...

    def put(
        self, key: str, body: bytes, content_type: str, retain_until: datetime
    ) -> str | None:
        """Write one locked object; return its version id when the store has one."""
        ...

    def get(self, key: str) -> bytes | None:
        """The latest version's bytes, or ``None`` when the key does not exist."""
        ...

    def extend(self, prefix: str, retain_until: datetime) -> tuple[int, int]:
        """Raise the lock on every object under ``prefix`` to at least ``retain_until``.

        Returns (objects seen, objects extended). A lock already later is left alone,
        so running it again changes nothing.
        """
        ...

    def presign(self, key: str, seconds: int) -> str:
        """A time-limited URL to download ``key`` (``file://`` for local files)."""
        ...


class S3EvidenceStore:
    def __init__(self, client: S3Client, bucket: str, lock_mode: str) -> None:
        if lock_mode not in LOCK_MODES:
            raise StoreError(f"lock mode must be one of {LOCK_MODES}")
        self._client = client
        self._bucket = bucket
        self._lock_mode = lock_mode

    @property
    def bucket(self) -> str:
        return self._bucket

    @property
    def lock_mode(self) -> str:
        return self._lock_mode

    @property
    def client(self) -> S3Client:
        return self._client

    def put(
        self, key: str, body: bytes, content_type: str, retain_until: datetime
    ) -> str | None:
        checksum = base64.b64encode(hashlib.sha256(body).digest()).decode("ascii")
        try:
            response = self._client.put_object(
                Bucket=self._bucket,
                Key=key,
                Body=body,
                ContentType=content_type,
                ChecksumAlgorithm="SHA256",
                ChecksumSHA256=checksum,
                ObjectLockMode=self._lock_mode,  # type: ignore[arg-type]
                ObjectLockRetainUntilDate=retain_until,
            )
        except Exception as error:  # botocore raises many types; report them alike
            raise StoreError(f"put {key} failed: {error}") from error
        return response.get("VersionId")

    def get(self, key: str) -> bytes | None:
        try:
            response = self._client.get_object(Bucket=self._bucket, Key=key)
        except self._client.exceptions.NoSuchKey:
            return None
        except Exception as error:
            raise StoreError(f"get {key} failed: {error}") from error
        return response["Body"].read()

    def extend(self, prefix: str, retain_until: datetime) -> tuple[int, int]:
        # Current versions only: a pack's keys are written once, and the workload role
        # holds ListBucket, GetObject and PutObjectRetention, not the version actions.
        seen = extended = 0
        try:
            pages = self._client.get_paginator("list_objects_v2").paginate(
                Bucket=self._bucket, Prefix=prefix
            )
            for page in pages:
                for item in page.get("Contents", []):
                    seen += 1
                    key = item["Key"]
                    head = self._client.head_object(Bucket=self._bucket, Key=key)
                    until = head.get("ObjectLockRetainUntilDate")
                    if until is not None and until >= retain_until:
                        continue
                    # Keep the object's own mode: COMPLIANCE can be extended but never
                    # changed, and GOVERNANCE stays GOVERNANCE.
                    mode = head.get("ObjectLockMode", self._lock_mode)
                    self._client.put_object_retention(
                        Bucket=self._bucket,
                        Key=key,
                        Retention={
                            "Mode": mode,
                            "RetainUntilDate": retain_until,
                        },
                    )
                    extended += 1
        except Exception as error:
            raise StoreError(f"extend {prefix} failed: {error}") from error
        return seen, extended

    def presign(self, key: str, seconds: int) -> str:
        try:
            return self._client.generate_presigned_url(
                "get_object",
                Params={"Bucket": self._bucket, "Key": key},
                ExpiresIn=seconds,
            )
        except Exception as error:
            raise StoreError(f"presign {key} failed: {error}") from error


class FilesystemEvidenceStore:
    """Plain files under ``root``; a key is never overwritten. Local use only."""

    def __init__(self, root: Path, bucket: str = "local-evidence") -> None:
        self._root = root
        self._bucket = bucket

    @property
    def bucket(self) -> str:
        return self._bucket

    @property
    def lock_mode(self) -> str:
        return "GOVERNANCE"

    def _path(self, key: str) -> Path:
        path = (self._root / key).resolve()
        if not path.is_relative_to(self._root.resolve()):
            raise StoreError(f"key {key!r} escapes the store")
        return path

    def put(
        self, key: str, body: bytes, content_type: str, retain_until: datetime
    ) -> str | None:
        path = self._path(key)
        if path.exists():
            raise StoreError(f"{key} already exists and is locked")
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(body)
        return None

    def get(self, key: str) -> bytes | None:
        path = self._path(key)
        return path.read_bytes() if path.exists() else None

    def extend(self, prefix: str, retain_until: datetime) -> tuple[int, int]:
        """Plain files carry no lock; count them so callers see the same shape."""
        root = self._path(prefix)
        files = [p for p in root.rglob("*") if p.is_file()] if root.exists() else []
        return len(files), 0

    def presign(self, key: str, seconds: int) -> str:
        return self._path(key).as_uri()
