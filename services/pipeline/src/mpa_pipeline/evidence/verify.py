"""Verify an evidence pack offline.

Self-contained on purpose: it needs Python 3.11+ and the ``cryptography``
package, nothing from this repository, so a customer can download this one file
and check a pack without our service (ADR-0004).

    python verify.py PACK_DIR --public-key evidence-public-key.pem [--artifacts DIR]

PACK_DIR holds the downloaded pack (``manifest.json``, ``manifest.sig`` and the
files the manifest lists). It checks that ``manifest.sig`` is a valid
RSASSA-PKCS1-v1_5 SHA-256 signature of ``manifest.json`` under the public key,
then that every pack file the manifest lists exists with the recorded SHA-256
and size. Entries under ``artifacts/`` (the remediated PDF and other outputs)
are checked when ``--artifacts`` points at a directory holding them, and listed
as not checked otherwise. The same signature check works with OpenSSL:

    openssl dgst -sha256 -verify evidence-public-key.pem \\
        -signature manifest.sig manifest.json

Exit status: 0 when everything checked matches, 1 otherwise.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import sys
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import padding, rsa

ARTIFACTS = "artifacts/"


@dataclass
class VerifyResult:
    signature_valid: bool = False
    checked: list[str] = field(default_factory=list)
    mismatched: list[str] = field(default_factory=list)
    missing: list[str] = field(default_factory=list)
    not_checked: list[str] = field(default_factory=list)
    errors: list[str] = field(default_factory=list)
    manifest: dict[str, Any] = field(default_factory=dict)

    @property
    def ok(self) -> bool:
        return (
            self.signature_valid
            and not self.mismatched
            and not self.missing
            and not self.errors
        )


def _file_sha256(path: Path) -> tuple[str, int]:
    digest = hashlib.sha256()
    size = 0
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1 << 20), b""):
            digest.update(chunk)
            size += len(chunk)
    return digest.hexdigest(), size


def _safe(root: Path, relative: str) -> Path | None:
    candidate = (root / relative).resolve()
    return candidate if candidate.is_relative_to(root.resolve()) else None


def verify_signature(public_key_pem: bytes, message: bytes, signature: bytes) -> bool:
    key = serialization.load_pem_public_key(public_key_pem)
    if not isinstance(key, rsa.RSAPublicKey):
        raise ValueError("public key is not an RSA key")
    try:
        key.verify(signature, message, padding.PKCS1v15(), hashes.SHA256())
    except InvalidSignature:
        return False
    return True


def verify_pack(
    pack_dir: Path, public_key_pem: bytes, artifacts_dir: Path | None = None
) -> VerifyResult:
    result = VerifyResult()
    manifest_path = pack_dir / "manifest.json"
    signature_path = pack_dir / "manifest.sig"
    if not manifest_path.is_file() or not signature_path.is_file():
        result.errors.append("manifest.json or manifest.sig is missing")
        return result
    manifest_bytes = manifest_path.read_bytes()
    result.signature_valid = verify_signature(
        public_key_pem, manifest_bytes, signature_path.read_bytes()
    )
    try:
        manifest = json.loads(manifest_bytes)
    except ValueError:
        result.errors.append("manifest.json is not JSON")
        return result
    result.manifest = manifest
    if manifest.get("schema_version") != "manifest.v1":
        result.errors.append(
            f"unsupported manifest schema {manifest.get('schema_version')!r}"
        )
        return result

    for entry in manifest.get("entries", []):
        path = str(entry.get("path", ""))
        if path.startswith(ARTIFACTS):
            if artifacts_dir is None:
                result.not_checked.append(path)
                continue
            target = _safe(artifacts_dir, path[len(ARTIFACTS) :])
        else:
            target = _safe(pack_dir, path)
        if target is None:
            result.errors.append(f"{path}: path escapes the pack")
            continue
        if not target.is_file():
            result.missing.append(path)
            continue
        sha, size = _file_sha256(target)
        if sha != entry.get("sha256") or size != entry.get("bytes"):
            result.mismatched.append(path)
        else:
            result.checked.append(path)
    return result


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Verify an evidence pack offline.")
    parser.add_argument("pack_dir", type=Path)
    parser.add_argument("--public-key", type=Path, required=True)
    parser.add_argument("--artifacts", type=Path, default=None)
    parser.add_argument("--json", action="store_true", help="print a JSON summary")
    args = parser.parse_args(argv)

    result = verify_pack(args.pack_dir, args.public_key.read_bytes(), args.artifacts)
    if args.json:
        print(
            json.dumps(
                {
                    "ok": result.ok,
                    "signature_valid": result.signature_valid,
                    "checked": result.checked,
                    "mismatched": result.mismatched,
                    "missing": result.missing,
                    "not_checked": result.not_checked,
                    "errors": result.errors,
                },
                indent=2,
            )
        )
    else:
        print(f"signature: {'valid' if result.signature_valid else 'INVALID'}")
        for label, items in (
            ("ok", result.checked),
            ("MISMATCH", result.mismatched),
            ("MISSING", result.missing),
            ("not checked", result.not_checked),
            ("ERROR", result.errors),
        ):
            for item in items:
                print(f"  {label}: {item}")
        print("PASS" if result.ok else "FAIL")
    return 0 if result.ok else 1


if __name__ == "__main__":
    sys.exit(main())
