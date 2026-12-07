"""Print an eval run's results for GitHub Actions: step summary and annotations.

``python eval/report_ci.py <out dir>`` appends ``latest.md`` to the job summary
and writes notices with the summary rows and a compact baseline (each
document's structure checks met and veraPDF result), so the numbers can be read
from the check run's annotations without downloading the artifact.
"""

from __future__ import annotations

import json
import os
import sys
from pathlib import Path

CHUNK = 3000


def compact(results: dict[str, object]) -> str:
    docs = results["documents"]
    assert isinstance(docs, list)
    out = {
        "engines": results["engines"],
        "documents": [
            {
                "file": d["file"],
                "runs": {
                    engine: {
                        "engine_version": run["engine_version"],
                        "checks_passed": run["checks_passed"],
                        "checks_total": run["checks_total"],
                        "verapdf": {
                            "compliant": run.get("verapdf", {}).get("compliant")
                        },
                    }
                    for engine, run in d["runs"].items()
                },
            }
            for d in docs
        ],
    }
    return json.dumps(out, separators=(",", ":"))


def main(argv: list[str]) -> int:
    out = Path(argv[1])
    latest = out / "latest.json"
    if not latest.exists():
        print("::warning title=eval::no results were written")
        return 0
    results = json.loads(latest.read_text())
    summary = os.environ.get("GITHUB_STEP_SUMMARY")
    md = (out / "latest.md").read_text()
    if summary:
        with open(summary, "a", encoding="utf-8") as handle:
            handle.write(md)
    rows = [ln for ln in md.splitlines() if ln.startswith("| inhouse")]
    print("::notice title=eval summary::" + " %0A".join(rows))
    missed = [
        f"{d['file']} ({engine}): "
        + "; ".join(c["check"] for c in run["checks"] if not c["passed"])
        for d in results["documents"]
        for engine, run in d["runs"].items()
        if run["checks_passed"] < run["checks_total"]
    ]
    text = " %0A".join(missed)
    for n, i in enumerate(range(0, len(text), CHUNK), start=1):
        print(f"::notice title=eval checks missed {n}::{text[i : i + CHUNK]}")
    blob = compact(results)
    parts = [blob[i : i + CHUNK] for i in range(0, len(blob), CHUNK)]
    for n, part in enumerate(parts, start=1):
        print(f"::notice title=eval baseline {n}/{len(parts)}::{part}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))
