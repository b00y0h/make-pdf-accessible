"""Evidence tools.

    python -m mpa_pipeline.evidence serve [--port 8080]
    python -m mpa_pipeline.evidence bootstrap-local        # bucket + key in moto
    python -m mpa_pipeline.evidence public-key > key.pem   # the signer's public key
    python -m mpa_pipeline.evidence download PREFIX DIR   # copy a pack out of the store
    python -m mpa_pipeline.evidence verify DIR --public-key key.pem [--artifacts DIR]

Every command reads the same environment as the service (see
``mpa_pipeline.evidence.service``).
"""

from __future__ import annotations

import argparse
import os
import sys
from pathlib import Path

from mpa_pipeline.evidence import verify
from mpa_pipeline.evidence.assemble import MANIFEST, SIGNATURE
from mpa_pipeline.evidence.server import serve
from mpa_pipeline.evidence.service import bootstrap_local, evidence_service_from_env
from mpa_pipeline.models import EvidenceManifest


def download(prefix: str, target: Path) -> int:
    service = evidence_service_from_env()
    if not prefix.endswith("/"):
        prefix += "/"
    manifest_bytes = service.store.get(prefix + MANIFEST)
    signature = service.store.get(prefix + SIGNATURE)
    if manifest_bytes is None or signature is None:
        print(f"no complete pack at {prefix}", file=sys.stderr)
        return 1
    manifest = EvidenceManifest.model_validate_json(manifest_bytes)
    target.mkdir(parents=True, exist_ok=True)
    (target / MANIFEST).write_bytes(manifest_bytes)
    (target / SIGNATURE).write_bytes(signature)
    for entry in manifest.entries:
        if entry.path.startswith(verify.ARTIFACTS):
            continue
        body = service.store.get(prefix + entry.path)
        if body is None:
            print(f"missing {entry.path}", file=sys.stderr)
            continue
        path = target / entry.path
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(body)
    (target / "evidence-public-key.pem").write_bytes(service.signer.public_key_pem())
    print(f"downloaded {prefix} to {target}")
    return 0


def main(argv: list[str] | None = None) -> int:
    argv = sys.argv[1:] if argv is None else argv
    if argv[:1] == ["verify"]:
        return verify.main(argv[1:])
    parser = argparse.ArgumentParser(prog="python -m mpa_pipeline.evidence")
    commands = parser.add_subparsers(dest="command", required=True)
    serve_cmd = commands.add_parser("serve")
    serve_cmd.add_argument("--host", default="0.0.0.0")  # noqa: S104
    serve_cmd.add_argument("--port", type=int, default=8080)
    commands.add_parser("bootstrap-local")
    commands.add_parser("public-key")
    get = commands.add_parser("download")
    get.add_argument("prefix")
    get.add_argument("target", type=Path)
    commands.add_parser("verify", help="see verify --help")
    args = parser.parse_args(argv)

    if args.command == "serve":
        serve(args.host, args.port)
    elif args.command == "bootstrap-local":
        bucket, key = bootstrap_local(os.environ)
        print(f"bucket {bucket}, key {key}")
    elif args.command == "public-key":
        sys.stdout.write(evidence_service_from_env().signer.public_key_pem().decode())
    elif args.command == "download":
        return download(args.prefix, args.target)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
