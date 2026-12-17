"""Deterministic checks on sampled elements: no model, no cost (``QA_MODE=rules``).

Each check returns a confidence in [0, 1] that the element is right for a screen
reader user, and a finding saying what looks wrong. Low confidence sends the
element to the review queue; these scores are heuristics, not a conformance claim.
"""

from __future__ import annotations

import re

from mpa_pipeline.qa.sample import QaSample

OK = 0.9
_TERMINAL = re.compile(r"[.!?:;\"'”’)\]]$")
_LONG_HEADING_CHARS = 200


def check(sample: QaSample) -> tuple[float, str | None]:
    if sample.kind == "heading":
        return check_heading(sample)
    if sample.kind == "table":
        return check_table(sample)
    return check_reading_order(sample)


def check_heading(sample: QaSample) -> tuple[float, str | None]:
    text = sample.text.strip()
    level = sample.detail.get("level")
    previous = sample.detail.get("previous_level")
    if not text:
        return 0.1, "heading has no text"
    if len(text) > _LONG_HEADING_CHARS:
        return 0.4, "heading is very long and may be a paragraph tagged as a heading"
    if level is not None and previous is not None and level > previous + 1:
        return 0.4, f"heading level skips from H{previous} to H{level}"
    if level is not None and sample.detail.get("first") and level != 1:
        return 0.55, f"the first heading is H{level}, not H1"
    if len(text.split()) > 15 and text.endswith("."):
        return 0.5, "heading reads like a sentence; check it is a heading"
    return OK, None


def check_table(sample: QaSample) -> tuple[float, str | None]:
    rows = int(sample.detail.get("rows", 0))
    columns = int(sample.detail.get("columns", 0))
    headers = int(sample.detail.get("header_cells", 0))
    if rows == 0:
        return 0.1, "table has no rows"
    if headers == 0:
        return 0.3, "table has no header cells (TH)"
    if rows == 1 or columns == 1:
        return 0.5, "one-row or one-column table: it may be a layout table"
    if sample.detail.get("ragged"):
        return 0.5, "rows have different numbers of cells; check spans and headers"
    return 0.85, None


def check_reading_order(sample: QaSample) -> tuple[float, str | None]:
    paragraphs: list[str] = list(sample.detail.get("paragraphs", []))
    seen: set[str] = set()
    for before, after in zip(paragraphs, paragraphs[1:], strict=False):
        b, a = before.rstrip(), after.lstrip()
        if b.endswith("-") and a[:1].isupper():
            return 0.35, "a hyphenated word break is followed by an unrelated paragraph"
        if a and a[:1].islower() and _TERMINAL.search(b):
            return 0.5, "a paragraph starts mid-sentence after a finished one"
    for text in paragraphs:
        key = text.strip().lower()
        if key and key in seen:
            return 0.4, "the same paragraph appears twice in reading order"
        seen.add(key)
    return 0.8, None
