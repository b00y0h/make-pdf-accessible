"""``python -m mpa_pipeline.validation serve [--port 8080]`` or
``python -m mpa_pipeline.validation check FILE --profile pdf_ua1_standard``."""

from __future__ import annotations

import argparse
import sys
from pathlib import Path

from mpa_pipeline.models import Profile
from mpa_pipeline.validation.models import ValidationError
from mpa_pipeline.validation.server import serve
from mpa_pipeline.validation.verapdf import VeraPdf


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="python -m mpa_pipeline.validation")
    commands = parser.add_subparsers(dest="command", required=True)
    serve_cmd = commands.add_parser("serve", help="run the HTTP service")
    serve_cmd.add_argument("--host", default="0.0.0.0")  # noqa: S104
    serve_cmd.add_argument("--port", type=int, default=8080)
    check = commands.add_parser("check", help="validate one file, print the result")
    check.add_argument("file", type=Path)
    check.add_argument(
        "--profile",
        type=Profile,
        default=Profile.PDF_UA1_STANDARD,
        choices=list(Profile),
    )
    check.add_argument("--full", action="store_true", help="include the raw report")
    args = parser.parse_args(argv)

    if args.command == "serve":
        serve(args.host, args.port)
        return 0
    try:
        result = VeraPdf().validate_bytes(args.file.read_bytes(), args.profile)
    except ValidationError as error:
        print(f"{error.error_code}: {error.message}", file=sys.stderr)
        return 2
    exclude = None if args.full else {"report"}
    print(result.model_dump_json(indent=2, exclude=exclude))
    return 0 if result.compliant else 1


if __name__ == "__main__":
    raise SystemExit(main())
