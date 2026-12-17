"""What the semantic QA step looks at in a merged, tagged file (Pipeline Spec 6B).

Every heading and every table, plus up to five runs of consecutive paragraphs for
reading order, capped at ``MAX_SAMPLES`` per document. Figures are not sampled here:
the per-page describe step already records each one in ``qa/elements.jsonl``.

Element ids follow the review queue's refs: ``page:<n>/<kind>:<i>``, where ``i``
counts that kind on that page from 0, so the dashboard can open the right page.
"""

from __future__ import annotations

import re
from collections.abc import Iterable, Sequence
from dataclasses import dataclass, field
from typing import Any, Literal

from pikepdf import Pdf

from mpa_pipeline.exports.html import Element, _text_by_mcid, read_document

SampleKind = Literal["heading", "table", "reading_order"]

MAX_SAMPLES = 40
MAX_RUNS = 5
RUN_LENGTH = 6
MAX_TEXT = 600
MAX_TABLE_ROWS = 4

_HEADING = re.compile(r"^H([1-6])?$")
_ROW_PARENTS = {"THead", "TBody", "TFoot"}


@dataclass(frozen=True)
class QaSample:
    element_id: str
    page_number: int
    kind: SampleKind
    text: str
    detail: dict[str, Any] = field(default_factory=dict)


def _page_of(element: Element) -> int | None:
    """The 0-based page an element (or its first marked descendant) is on."""
    if element.marks:
        return element.marks[0][0]
    if element.bbox is not None:
        return element.bbox[0]
    for kid in element.kids:
        if isinstance(kid, Element):
            found = _page_of(kid)
            if found is not None:
                return found
    return None


def _clip(text: str) -> str:
    return text if len(text) <= MAX_TEXT else text[: MAX_TEXT - 1] + "…"


def _rows(table: Element) -> list[list[Element]]:
    rows: list[list[Element]] = []

    def walk(node: Element) -> None:
        for kid in node.kids:
            if not isinstance(kid, Element):
                continue
            if kid.type == "TR":
                rows.append(
                    [
                        c
                        for c in kid.kids
                        if isinstance(c, Element) and c.type in ("TH", "TD")
                    ]
                )
            elif kid.type in _ROW_PARENTS:
                walk(kid)

    walk(table)
    return rows


def _span(cell: Element) -> int:
    try:
        return max(1, int(cell.attributes.get("ColSpan", "1")))
    except ValueError:
        return 1


def table_detail(table: Element) -> dict[str, Any]:
    rows = _rows(table)
    widths = [sum(_span(c) for c in row) for row in rows]
    headers = sum(1 for row in rows for c in row if c.type == "TH")
    return {
        "rows": len(rows),
        "columns": max(widths, default=0),
        "header_cells": headers,
        "ragged": len(set(widths)) > 1,
        "has_thead": any(
            isinstance(k, Element) and k.type == "THead" for k in table.kids
        ),
        "first_rows": [
            [f"{c.type}: {c.text()[:80]}" for c in row] for row in rows[:MAX_TABLE_ROWS]
        ],
    }


def collect(elements: Sequence[Element]) -> list[QaSample]:
    """Headings, tables and paragraph runs, in document order, before capping."""
    counters: dict[tuple[int, str], int] = {}
    headings: list[QaSample] = []
    tables: list[QaSample] = []
    paragraphs: list[tuple[int, Element]] = []
    previous_level: int | None = None

    def next_id(page: int, kind: str) -> str:
        n = counters.get((page, kind), 0)
        counters[(page, kind)] = n + 1
        return f"page:{page + 1}/{kind}:{n}"

    def walk(nodes: Iterable[Element | str], page_hint: int) -> None:
        nonlocal previous_level
        for node in nodes:
            if not isinstance(node, Element):
                continue
            page = _page_of(node)
            page = page_hint if page is None else page
            match = _HEADING.match(node.type)
            if match:
                level = int(match.group(1)) if match.group(1) else None
                headings.append(
                    QaSample(
                        element_id=next_id(page, "heading"),
                        page_number=page + 1,
                        kind="heading",
                        text=_clip(node.text()),
                        detail={
                            "level": level,
                            "previous_level": previous_level,
                            "first": previous_level is None,
                        },
                    )
                )
                if level is not None:
                    previous_level = level
                continue
            if node.type == "Table":
                detail = table_detail(node)
                tables.append(
                    QaSample(
                        element_id=next_id(page, "table"),
                        page_number=page + 1,
                        kind="table",
                        text=_clip(node.text()),
                        detail=detail,
                    )
                )
                continue
            if node.type == "P":
                paragraphs.append((page, node))
                continue
            walk(node.kids, page)

    walk(elements, 0)
    runs = _runs(paragraphs, next_id)
    return headings + tables + runs


def _runs(paragraphs: list[tuple[int, Element]], next_id: Any) -> list[QaSample]:
    """Up to ``MAX_RUNS`` runs of consecutive paragraphs, spread over the document."""
    texts = [(page, p.text()) for page, p in paragraphs]
    texts = [(page, t) for page, t in texts if t]
    if not texts:
        return []
    count = min(MAX_RUNS, max(1, len(texts) // RUN_LENGTH))
    step = max(1, len(texts) // count)
    out: list[QaSample] = []
    for start in range(0, step * count, step):
        chunk = texts[start : start + RUN_LENGTH]
        if len(chunk) < 2:
            continue
        page = chunk[0][0]
        out.append(
            QaSample(
                element_id=next_id(page, "reading_order"),
                page_number=page + 1,
                kind="reading_order",
                text=_clip(" ¶ ".join(t for _, t in chunk)),
                detail={"paragraphs": [t[:200] for _, t in chunk]},
            )
        )
    return out


def cap(samples: list[QaSample], limit: int = MAX_SAMPLES) -> list[QaSample]:
    """Keep reading-order runs and as many headings and tables as fit, in order."""
    runs = [s for s in samples if s.kind == "reading_order"][:MAX_RUNS]
    rest = [s for s in samples if s.kind != "reading_order"]
    room = max(0, limit - len(runs))
    if len(rest) > room:
        # Keep every table (structural risk is highest), then headings in order.
        tables = [s for s in rest if s.kind == "table"][:room]
        headings = [s for s in rest if s.kind == "heading"][: room - len(tables)]
        rest = headings + tables
    return rest + runs


def sample_pdf(pdf: Pdf, data: bytes) -> list[QaSample]:
    """The capped sample of a tagged file; ``data`` is the same file's bytes."""
    elements = read_document(pdf, _text_by_mcid(data))
    return cap(collect(elements))
