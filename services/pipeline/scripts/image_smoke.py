"""Smoke-test the pipeline image's hybrid layout and measure it (CI notices).

Splits a few eval documents, sends each page to a running pipeline container's
/tag-page with engine=inhouse, checks the engine version names the hybrid
layout, and prints seconds per page. Memory is read by the workflow with
``docker stats``. ``python scripts/image_smoke.py http://127.0.0.1:8080``.
"""

from __future__ import annotations

import sys
import time
import urllib.request
from pathlib import Path

from mpa_pipeline.tasks.split import split_pdf

CORPUS = Path(__file__).resolve().parents[1] / "eval" / "corpus"
DOCS = [
    "federal-register-2020-17221.pdf",
    "nics-background-checks-2015-11.pdf",
    "fully-featured-layout.pdf",
    "irs-notice-1036.pdf",
]


def main(argv: list[str]) -> int:
    base = argv[1].rstrip("/")
    timings: list[float] = []
    versions: set[str] = set()
    labels: list[str] = []
    for name in DOCS:
        for number, page in enumerate(
            split_pdf((CORPUS / name).read_bytes()).pages, start=1
        ):
            request = urllib.request.Request(
                f"{base}/tag-page?page={number}&engine=inhouse",
                data=page,
                headers={"Content-Type": "application/pdf"},
                method="POST",
            )
            started = time.monotonic()
            with urllib.request.urlopen(request, timeout=600) as response:  # noqa: S310
                response.read()
                versions.add(response.headers["X-Engine-Version"])
            timings.append(time.monotonic() - started)
            labels.append(f"{name} p{number}")
            print(f"{name} page {number}: {timings[-1]:.1f}s", flush=True)
    first, rest = timings[0], timings[1:]
    mean = sum(rest) / len(rest)
    median = sorted(rest)[len(rest) // 2]
    print(
        f"::notice title=image smoke::engine {sorted(versions)}; {len(timings)} pages; "
        f"first page {first:.1f}s (loads the models); then median {median:.2f}s, "
        f"mean {mean:.2f}s, "
        f"max {max(rest):.2f}s a page ({labels[1 + rest.index(max(rest))]})"
    )
    if not all("hybrid" in v for v in versions):
        print(f"::error title=image smoke::expected the hybrid layout, got {versions}")
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))
