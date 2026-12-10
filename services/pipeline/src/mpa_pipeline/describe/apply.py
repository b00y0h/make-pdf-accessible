"""Writes a person's review answers into a merged PDF (Pipeline Spec 6).

The describe step names each figure ``page:N/figure:K``: the K-th ``/Figure``
structure element of page N, in structure-tree order, counted on the one-page
PDF it described. Merging keeps each page's elements in that order, so the
same name finds the figure in the merged document: its page is the element's
``/Pg`` (or that of its first marked-content kid, or an ancestor's), and K
counts the figures of that page in document order.

Only figures a person edited change. A decorative figure gets an empty
``/Alt``, as the describe step writes for one the model marks decorative.
"""

from __future__ import annotations

import io
import re
from dataclasses import dataclass

import pikepdf
from pikepdf import Dictionary, Pdf, String

from mpa_pipeline.describe.page import figure_elements
from mpa_pipeline.engines.base import EngineError
from mpa_pipeline.models import Model

_REF = re.compile(r"^page:([1-9]\d{0,5})/figure:([1-9]\d{0,3})$")
MAX_ALT = 2000


class AltChange(Model):
    element_ref: str
    alt: str = ""
    decorative: bool = False


@dataclass(frozen=True)
class ApplyResult:
    pdf: bytes
    applied: list[str]
    missing: list[str]


def _page_of(element: Dictionary, pages: dict[tuple[int, int], int]) -> int | None:
    node: object = element
    for _ in range(64):
        if not isinstance(node, Dictionary):
            return None
        page = node.get("/Pg")
        if page is None:
            kids = node.get("/K")
            first = kids[0] if isinstance(kids, pikepdf.Array) and len(kids) else kids
            if isinstance(first, Dictionary):
                page = first.get("/Pg")
        if page is not None and page.is_indirect:
            return pages.get(page.objgen)
        node = node.get("/P")
    return None


def figure_refs(pdf: Pdf) -> dict[str, Dictionary]:
    """Each figure element of ``pdf`` under its ``page:N/figure:K`` name."""
    pages = {page.obj.objgen: n for n, page in enumerate(pdf.pages, start=1)}
    counts: dict[int, int] = {}
    found: dict[str, Dictionary] = {}
    for element in figure_elements(pdf):
        number = _page_of(element, pages)
        if number is None:
            continue
        counts[number] = counts.get(number, 0) + 1
        found[f"page:{number}/figure:{counts[number]}"] = element
    return found


def apply_alt_changes(pdf_bytes: bytes, changes: list[AltChange]) -> ApplyResult:
    """Set ``/Alt`` on each named figure; report the names not found."""
    for change in changes:
        if not _REF.fullmatch(change.element_ref):
            raise EngineError(
                "INVALID_INPUT", f"not a figure reference: {change.element_ref!r}"
            )
        if len(change.alt) > MAX_ALT:
            raise EngineError("INVALID_INPUT", f"alt text over {MAX_ALT} characters")
        if not change.decorative and not change.alt.strip():
            raise EngineError("INVALID_INPUT", f"{change.element_ref}: empty alt text")
    try:
        pdf = pikepdf.open(io.BytesIO(pdf_bytes))
    except pikepdf.PdfError as exc:
        raise EngineError("INVALID_INPUT", "the input is not a readable PDF") from exc
    with pdf:
        refs = figure_refs(pdf)
        applied: list[str] = []
        missing: list[str] = []
        for change in changes:
            element = refs.get(change.element_ref)
            if element is None:
                missing.append(change.element_ref)
                continue
            element.Alt = String("" if change.decorative else change.alt.strip())
            applied.append(change.element_ref)
        if not applied:
            return ApplyResult(pdf=pdf_bytes, applied=[], missing=missing)
        buffer = io.BytesIO()
        pdf.save(buffer, deterministic_id=True)
        return ApplyResult(pdf=buffer.getvalue(), applied=applied, missing=missing)
