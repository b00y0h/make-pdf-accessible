"""Score tagging engines on the eval corpus: veraPDF plus structure checks.

    python eval/run_eval.py                         # fake and inhouse, veraPDF from VERAPDF_BIN
    python eval/run_eval.py --validator-url http://127.0.0.1:8090
    python eval/run_eval.py --engines inhouse --docs nics-background-checks-2015-11.pdf
    python eval/run_eval.py --check eval/results/baseline.json   # fail on a regression

Each document is split, tagged page by page and merged exactly as the pipeline
does, then scored twice:

- veraPDF (PDF/UA-1): what a machine can check. It cannot tell a wrong reading
  order or a table tagged as paragraphs from a right one.
- structure checks: hand-written expectations per document (corpus.json) read
  back from the tagged output: headings, reading order, tables and header
  cells, lists, links, figures, running heads left out as artifacts, and
  whether scanned text was recognised at all.

Writes eval/results/latest.json and latest.md. Engines are picked with their
usual settings (MPA_INHOUSE_LAYOUT, MPA_INHOUSE_ADVISOR).
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import time
import urllib.request
from collections.abc import Callable
from pathlib import Path
from typing import Any

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

from tagged_text import Element, tagged_elements  # noqa: E402

from mpa_pipeline.engines import get_engine  # noqa: E402
from mpa_pipeline.models import DocMeta, Profile, TagOptions  # noqa: E402
from mpa_pipeline.tasks.split import split_pdf  # noqa: E402

PROFILE = Profile.PDF_UA1_STANDARD


def norm(text: str) -> str:
    """Compare text without whitespace or case: extraction spacing varies by producer."""
    return "".join(text.split()).lower()


def structure_checks(
    expect: dict[str, Any], elements: list[Element], artifact_text: str
) -> list[tuple[str, bool]]:
    """(description, passed) for every expectation of one document."""
    leaves = [e for e in elements if e.type not in ("Document",)]
    reading = norm(" ".join(e.text for e in elements if e.type == "Document"))
    headings = [
        e
        for e in leaves
        if len(e.type) == 2 and e.type[0] == "H" and e.type[1].isdigit()
    ]
    heading_text = [norm(h.text) for h in headings]
    results: list[tuple[str, bool]] = []

    def count(kind: str) -> int:
        return sum(1 for e in leaves if e.type == kind)

    for heading in expect.get("headings", []):
        target = norm(heading)
        results.append((f"heading: {heading}", any(target in h for h in heading_text)))
    for text in expect.get("not_headings", []):
        target = norm(text)
        results.append(
            (f"not a heading: {text}", not any(target in h for h in heading_text))
        )
    if "headings_count" in expect:
        results.append(
            (
                f"{expect['headings_count']} headings",
                len(headings) == expect["headings_count"],
            )
        )
    order = [norm(t) for t in expect.get("order", [])]
    if order:
        positions = [reading.find(t) for t in order]
        found = all(p >= 0 for p in positions)
        results.append(
            (
                "reading order: " + " < ".join(t[:30] for t in expect["order"]),
                found and positions == sorted(positions),
            )
        )
    for kind, key in (
        ("Table", "tables"),
        ("Figure", "figures"),
        ("L", "lists"),
        ("Link", "links"),
        ("Form", "forms"),
    ):
        if key in expect:
            want = expect[key]
            got = count(kind)
            ok = got == 0 if want == 0 else got >= want
            results.append(
                (
                    f"{key}: want {'none' if want == 0 else f'at least {want}'}, got {got}",
                    ok,
                )
            )
    for kind, key in (("TH", "th"), ("TD", "td"), ("Caption", "captions")):
        cells = [norm(e.text) for e in leaves if e.type == kind]
        for text in expect.get(key, []):
            target = norm(text)
            results.append(
                (f"{kind}: {text}", any(target == c or target in c for c in cells))
            )
    for text in expect.get("artifacts", []):
        target = norm(text)
        results.append(
            (
                f"artifact, not read: {text[:40]}",
                target in norm(artifact_text) and target not in reading,
            )
        )
    for text in expect.get("text", []):
        results.append((f"text tagged: {text[:40]}", norm(text) in reading))
    return results


Validator = Callable[[bytes], dict[str, Any]]


def local_verapdf(binary: str) -> Validator:
    from mpa_pipeline.validation.verapdf import VeraPdf

    vera = VeraPdf(binary)

    def run(pdf: bytes) -> dict[str, Any]:
        result = vera.validate_bytes(pdf, PROFILE)
        return result.model_dump(mode="json", exclude={"report"})

    return run


def http_validator(url: str) -> Validator:
    def run(pdf: bytes) -> dict[str, Any]:
        request = urllib.request.Request(
            f"{url.rstrip('/')}/validate?profile={PROFILE.value}",
            data=pdf,
            headers={"Content-Type": "application/pdf"},
            method="POST",
        )
        with urllib.request.urlopen(
            request, timeout=300
        ) as response:  # noqa: S310 - local service
            body: dict[str, Any] = json.load(response)
        body.pop("report", None)
        return body

    return run


def describe_stub(tagged: list[Any], lang: str) -> int:
    """Run the pipeline's describe step with its free stub describer, as `make local` does.

    The pipeline writes figure alt text after tagging (ALT_TEXT_MODE). The stub
    writes a placeholder a reviewer must replace, so a veraPDF pass on figures
    here means "alt text present", not "alt text good".
    """
    from mpa_pipeline.describe.describers import StubDescriber
    from mpa_pipeline.describe.page import describe_page

    describer = StubDescriber()
    figures = 0
    for i, page in enumerate(tagged):
        result = describe_page(
            page.pdf, page_number=page.page_number, lang=lang, describer=describer
        )
        tagged[i] = page.model_copy(update={"pdf": result.pdf})
        figures += len(result.figures)
    return figures


def run_document(
    engine_name: str,
    path: Path,
    expect: dict[str, Any],
    validate: Validator | None,
    alt: str = "stub",
) -> dict[str, Any]:
    engine = get_engine(engine_name)
    data = path.read_bytes()
    split = split_pdf(data)
    started = time.monotonic()
    tagged = [
        engine.tag_page(page, None, TagOptions(profile=PROFILE, page_number=number))
        for number, page in enumerate(split.pages, start=1)
    ]
    lang = split.lang or "en"
    described = describe_stub(tagged, lang) if alt == "stub" else 0
    merged = engine.merge(
        tagged,
        DocMeta(title=split.title or path.stem, lang=lang, profile=PROFILE),
    )
    seconds = time.monotonic() - started
    elements, artifact_text = tagged_elements(merged)
    checks = structure_checks(expect, elements, artifact_text)
    result: dict[str, Any] = {
        "engine": engine.name,
        "engine_version": engine.version,
        "pages": len(split.pages),
        "seconds": round(seconds, 2),
        "struct_elements": len(elements),
        "ocr_required": sum(1 for page in tagged if page.ocr_required),
        "stub_alt_figures": described,
        "checks": [{"check": name, "passed": ok} for name, ok in checks],
        "checks_passed": sum(1 for _, ok in checks if ok),
        "checks_total": len(checks),
    }
    if validate is not None:
        report = validate(merged)
        result["verapdf"] = {
            "compliant": report["compliant"],
            "failed_rules": report["failed_rules"],
            "failed_checks": report["failed_checks"],
            "failures": [
                {
                    "clause": f["clause"],
                    "test": f["test_number"],
                    "checks": f["failed_checks"],
                    "description": f["description"],
                }
                for f in report.get("failures", [])
            ],
            "validator": report.get("validator"),
        }
    return result


def doc_set(doc: dict[str, Any]) -> str:
    """tuned, seen or held_out (older entries: a held_out flag)."""
    if "set" in doc:
        return str(doc["set"])
    return "held_out" if doc.get("held_out") else "tuned"


def markdown(results: dict[str, Any]) -> str:
    engines: list[str] = results["engines"]
    docs = results["documents"]
    lines = [
        "# Tagging engine eval",
        "",
        f"Generated by `eval/run_eval.py` on {results['generated']}. Validator: {results['validator']}. "
        + (
            "Figure alt text: the pipeline's stub describe step (placeholder text a reviewer must replace), as in `make local`."
            if results.get("alt", "off") == "stub"
            else "Figure alt text: none (describe step off)."
        ),
        "",
        "Structure checks are hand-written expectations per document (`eval/corpus/corpus.json`): headings, reading order, tables and header cells, lists, links, figures, running heads left out, scanned text recognised. veraPDF checks PDF/UA-1 rules a machine can check; it passes a wrong reading order or a table tagged as paragraphs.",
        "",
        "## Summary",
        "",
        "Held out: expectations written before any engine ran on them, and no engine's results on them looked at when the change scored here was made; the row to trust. Seen: expectations written blind, but results looked at while designing a later change. Tuned: used while building the engine, so their scores flatter it.",
        "",
        "| Engine | Version | Set | Documents | veraPDF compliant | Structure checks met |",
        "| --- | --- | --- | --- | --- | --- |",
    ]
    sets = [
        ("held out", [d for d in docs if doc_set(d) == "held_out"]),
        ("seen", [d for d in docs if doc_set(d) == "seen"]),
        ("tuned", [d for d in docs if doc_set(d) == "tuned"]),
        ("all", docs),
    ]
    for engine in engines:
        for label, subset in sets:
            runs = [d["runs"][engine] for d in subset if engine in d["runs"]]
            if not runs:
                continue
            compliant = sum(1 for r in runs if r.get("verapdf", {}).get("compliant"))
            passed = sum(r["checks_passed"] for r in runs)
            total = sum(r["checks_total"] for r in runs)
            version = runs[0]["engine_version"]
            has_vera = any("verapdf" in r for r in runs)
            share = f" ({round(100 * passed / total)}%)" if total else ""
            lines.append(
                f"| {engine} | {version} | {label} | {len(runs)} | {f'{compliant} of {len(runs)}' if has_vera else 'not run'} | {passed} of {total}{share} |"
            )
    lines += ["", "## By document", ""]
    header = "| Document | Set | Category | Pages |" + "".join(
        f" {e}: veraPDF | {e}: checks |" for e in engines
    )
    lines += [header, "| --- | --- | --- | --- |" + " --- | --- |" * len(engines)]
    for doc in docs:
        row = f"| {doc['file']} | {doc_set(doc).replace('_', ' ')} | {doc['category']} | {doc['pages']} |"
        for engine in engines:
            run = doc["runs"].get(engine)
            if run is None:
                row += " | |"
                continue
            vera = run.get("verapdf")
            if vera is None:
                cell = "not run"
            elif vera["compliant"]:
                cell = "pass"
            else:
                clauses = ", ".join(sorted({f["clause"] for f in vera["failures"]}))
                cell = f"fail ({vera['failed_rules']} rules: {clauses})"
            row += f" {cell} | {run['checks_passed']} of {run['checks_total']} |"
        lines.append(row)
    lines += ["", "## Checks missed", ""]
    for engine in engines:
        lines.append(f"### {engine}")
        lines.append("")
        for doc in docs:
            run = doc["runs"].get(engine)
            if run is None:
                continue
            missed = [c["check"] for c in run["checks"] if not c["passed"]]
            if missed:
                lines.append(f"- **{doc['file']}**: " + "; ".join(missed))
        lines.append("")
    lines += ["## veraPDF failures", ""]
    for engine in engines:
        lines.append(f"### {engine}")
        lines.append("")
        for doc in docs:
            run = doc["runs"].get(engine)
            vera = (run or {}).get("verapdf")
            if not vera or vera["compliant"]:
                continue
            for f in vera["failures"]:
                lines.append(
                    f"- **{doc['file']}** {f['clause']}-{f['test']} ({f['checks']} checks): {f['description']}"
                )
        lines.append("")
    return "\n".join(lines).rstrip() + "\n"


def check_regressions(results: dict[str, Any], baseline_path: Path) -> list[str]:
    """Problems where an engine does worse than the baseline on any document."""
    if not baseline_path.exists():
        print(f"no baseline at {baseline_path}; nothing to compare")
        return []
    baseline = json.loads(baseline_path.read_text())
    before = {
        (d["file"], e): r for d in baseline["documents"] for e, r in d["runs"].items()
    }
    problems: list[str] = []
    for doc in results["documents"]:
        for engine, run in doc["runs"].items():
            old = before.get((doc["file"], engine))
            if old is None:
                continue
            if run["checks_passed"] < old["checks_passed"]:
                problems.append(
                    f"{engine} {doc['file']}: structure checks {run['checks_passed']} < baseline {old['checks_passed']}"
                )
            if (
                old.get("verapdf", {}).get("compliant")
                and "verapdf" in run
                and not run["verapdf"]["compliant"]
            ):
                problems.append(f"{engine} {doc['file']}: no longer passes veraPDF")
    return problems


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--engines", default="fake,inhouse")
    parser.add_argument(
        "--alt",
        choices=("stub", "off"),
        default="stub",
        help="figure alt text: the pipeline's stub describe step (default) or none",
    )
    parser.add_argument(
        "--docs", default="", help="comma-separated file names (default: all)"
    )
    parser.add_argument("--verapdf-bin", default=os.environ.get("VERAPDF_BIN"))
    parser.add_argument("--validator-url", default=os.environ.get("VALIDATOR_URL"))
    parser.add_argument("--out", type=Path, default=HERE / "results")
    parser.add_argument(
        "--check", type=Path, help="baseline results JSON; exit 1 on a regression"
    )
    args = parser.parse_args(argv)

    corpus = json.loads((HERE / "corpus" / "corpus.json").read_text())
    wanted = {d for d in args.docs.split(",") if d}
    validate: Validator | None = None
    validator_name = "none (veraPDF not configured)"
    if args.validator_url:
        validate, validator_name = (
            http_validator(args.validator_url),
            "veraPDF 1.30 (validator service)",
        )
    elif args.verapdf_bin:
        validate, validator_name = (
            local_verapdf(args.verapdf_bin),
            "veraPDF 1.30 (command line)",
        )
    engines = [e for e in args.engines.split(",") if e]
    documents: list[dict[str, Any]] = []
    for entry in corpus["documents"]:
        if wanted and entry["file"] not in wanted:
            continue
        path = HERE / "corpus" / entry["file"]
        runs = {}
        for engine in engines:
            runs[engine] = run_document(
                engine, path, entry.get("expect", {}), validate, args.alt
            )
            run = runs[engine]
            vera = run.get("verapdf", {})
            print(
                f"{entry['file']:<40} {engine:<8} checks {run['checks_passed']}/{run['checks_total']}"
                f"  veraPDF {'pass' if vera.get('compliant') else ('fail ' + str(vera.get('failed_rules'))) if vera else 'n/a'}"
                f"  {run['seconds']}s",
                flush=True,
            )
        documents.append(
            {
                "file": entry["file"],
                "category": entry["category"],
                "pages": entry["pages"],
                "set": doc_set(entry),
                "runs": runs,
            }
        )
    results = {
        "generated": time.strftime("%Y-%m-%d"),
        "validator": validator_name,
        "alt": args.alt,
        "engines": engines,
        "documents": documents,
    }
    args.out.mkdir(parents=True, exist_ok=True)
    (args.out / "latest.json").write_text(
        json.dumps(results, indent=2, ensure_ascii=False) + "\n"
    )
    (args.out / "latest.md").write_text(markdown(results))
    print(f"wrote {args.out / 'latest.md'}")
    if args.check:
        problems = check_regressions(results, args.check)
        for problem in problems:
            print("REGRESSION:", problem)
        return 1 if problems else 0
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
