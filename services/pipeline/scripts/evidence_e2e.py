"""End-to-end check of validation and evidence against the local stack.

    docker compose --profile pipeline up -d --build moto validator-verapdf evidence
    python services/pipeline/scripts/evidence_e2e.py

What it does, as the remediate Workflow will (Spec 5):

1. Tags and merges a fixture with FakeEngine (or takes ``--pdf``).
2. POSTs the PDF to the validator service and gets a ValidationResult.
3. POSTs an EvidenceRequest to the evidence service, which signs the manifest
   with KMS and writes the pack to the Object-Locked bucket (moto locally).
4. Downloads the pack from the bucket and verifies it offline with
   ``mpa_pipeline.evidence.verify`` against the service's public key.
5. Checks the pack is locked: deleting a version is refused.

Exits non-zero on any failure. Needs the package installed with its ``aws``
extra (``pip install "./services/pipeline[aws]"``).
"""

from __future__ import annotations

import argparse
import hashlib
import io
import json
import sys
import tempfile
import urllib.error
import urllib.request
import uuid
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

import boto3
import pikepdf
from botocore.exceptions import ClientError

from mpa_pipeline.engines import get_engine
from mpa_pipeline.evidence.verify import verify_pack
from mpa_pipeline.models import DocMeta, Profile, TagOptions

FIXTURE = (
    Path(__file__).resolve().parents[1] / "tests" / "fixtures" / "born-digital-40p.pdf"
)


def now() -> str:
    return datetime.now(UTC).isoformat().replace("+00:00", "Z")


def fake_remediate(source: bytes, pages: int) -> bytes:
    engine = get_engine("fake")
    tagged = []
    with pikepdf.open(io.BytesIO(source)) as pdf:
        for number, page in enumerate(pdf.pages[:pages], start=1):
            with pikepdf.new() as single:
                single.pages.append(page)
                buffer = io.BytesIO()
                single.save(buffer)
            tagged.append(
                engine.tag_page(
                    buffer.getvalue(),
                    None,
                    TagOptions(profile=Profile.PDF_UA1_STANDARD, page_number=number),
                )
            )
    return engine.merge(
        tagged,
        DocMeta(title="Evidence e2e", lang="en", profile=Profile.PDF_UA1_STANDARD),
    )


def http(url: str, body: bytes | None = None, content_type: str = "") -> Any:
    request = urllib.request.Request(
        url,
        data=body,
        method="POST" if body is not None else "GET",
        headers={"Content-Type": content_type} if content_type else {},
    )
    try:
        with urllib.request.urlopen(request, timeout=600) as response:  # noqa: S310
            data = response.read()
    except urllib.error.HTTPError as error:
        raise SystemExit(
            f"{url}: HTTP {error.code} {error.read().decode()[:500]}"
        ) from None
    return (
        json.loads(data)
        if response.headers.get_content_type() == "application/json"
        else data
    )


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--validator-url", default="http://localhost:8090")
    parser.add_argument("--evidence-url", default="http://localhost:8091")
    parser.add_argument("--aws-endpoint", default="http://localhost:5050")
    parser.add_argument(
        "--pdf", type=Path, help="validate this PDF instead of FakeEngine output"
    )
    parser.add_argument("--pages", type=int, default=3)
    parser.add_argument("--keep", type=Path, help="write the downloaded pack here")
    args = parser.parse_args()

    started = now()
    source = FIXTURE.read_bytes()
    output = args.pdf.read_bytes() if args.pdf else fake_remediate(source, args.pages)
    print(f"1. remediated PDF: {len(output)} bytes")

    validation = http(
        f"{args.validator_url}/validate?profile=pdf_ua1_standard",
        output,
        "application/pdf",
    )
    print(
        f"2. veraPDF {validation['validator']['version']}: compliant={validation['compliant']}"
        f" failed_rules={validation['failed_rules']} failed_checks={validation['failed_checks']}"
    )
    assert validation["schema_version"] == "validation.v1"
    if not args.pdf:
        # FakeEngine does not tag content, so a real PDF/UA validator must fail it.
        assert validation["compliant"] is False and validation["failed_rules"] > 0

    validated = now()
    tenant = uuid.uuid4()
    job = uuid.uuid4()
    request = {
        "job_id": str(job),
        "tenant_id": str(tenant),
        "document_sha256": hashlib.sha256(source).hexdigest(),
        "recipe": hashlib.sha256(b"e2e-recipe").hexdigest(),
        "profile": "pdf_ua1_standard",
        "status": "completed",
        "engine": {"name": "fake", "version": "0.1.0"},
        "pages": {"total": args.pages, "succeeded": args.pages, "failed": []},
        "files": [
            {
                "path": "output.pdf",
                "sha256": hashlib.sha256(output).hexdigest(),
                "bytes": len(output),
            }
        ],
        "validation": validation,
        "timeline": [
            {"at": started, "step": "merge", "status": "completed"},
            {"at": validated, "step": "validate", "status": "completed"},
        ],
        "started_at": started,
        "completed_at": now(),
    }
    response = http(
        f"{args.evidence_url}/evidence",
        json.dumps(request).encode(),
        "application/json",
    )
    prefix = response["evidence_prefix"]
    print(
        f"3. evidence pack s3://{response['bucket']}/{prefix}\n"
        f"   manifest sha256 {response['manifest_sha256']}, key {response['signing_key']},"
        f" {response['lock_mode']} until {response['retain_until']}"
    )
    again = http(
        f"{args.evidence_url}/evidence",
        json.dumps(request).encode(),
        "application/json",
    )
    assert again["reused"] and again["manifest_sha256"] == response["manifest_sha256"]

    public_key = http(f"{args.evidence_url}/public-key")
    s3 = boto3.client(
        "s3",
        endpoint_url=args.aws_endpoint,
        region_name="us-east-1",
        aws_access_key_id="testing",
        aws_secret_access_key="testing",
    )
    with tempfile.TemporaryDirectory() as tmp:
        root = args.keep or Path(tmp)
        pack = root / "pack"
        artifacts = root / "artifacts"
        for entry in response["files"]:
            body = s3.get_object(
                Bucket=response["bucket"],
                Key=prefix + entry["path"],
                VersionId=entry["version_id"],
            )["Body"].read()
            target = pack / entry["path"]
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(body)
        artifacts.mkdir(parents=True, exist_ok=True)
        (artifacts / "output.pdf").write_bytes(output)
        (root / "evidence-public-key.pem").write_bytes(public_key)
        result = verify_pack(pack, public_key, artifacts)
        print(
            f"4. offline verification: signature {'valid' if result.signature_valid else 'INVALID'},"
            f" {len(result.checked)} files match"
        )
        if not result.ok:
            print(result, file=sys.stderr)
            return 1
        evidence = json.loads((pack / "evidence.json").read_text())
        assert evidence["results"]["validation"] == (
            "passed" if validation["compliant"] else "failed"
        )

    first = response["files"][0]
    try:
        s3.delete_object(
            Bucket=response["bucket"],
            Key=prefix + first["path"],
            VersionId=first["version_id"],
        )
    except ClientError as error:
        print(
            f"5. delete of a locked version refused: {error.response['Error']['Code']}"
        )
    else:
        print("5. FAIL: a locked evidence object version was deleted", file=sys.stderr)
        return 1
    print("PASS")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
