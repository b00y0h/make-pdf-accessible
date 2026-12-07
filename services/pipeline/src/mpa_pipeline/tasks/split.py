"""Split a PDF into single-page PDFs (Pipeline Spec 5A)."""

from __future__ import annotations

import io
from dataclasses import dataclass

import pikepdf

from mpa_pipeline.engines.base import EngineError
from mpa_pipeline.forms import carry_acroform

_TEXT_OPERATORS = {"Tj", "TJ", "'", '"'}

# Workflows allow 25,000 steps per instance; past this a job must be processed
# as page ranges (Spec 5B), which is not built yet.
MAX_PAGES = 5_000


@dataclass(frozen=True)
class SplitResult:
    pages: list[bytes]
    has_text_layer: list[bool]
    title: str | None
    lang: str | None


def page_has_text(page: pikepdf.Page) -> bool:
    """True when the page's content stream shows any text."""
    try:
        instructions = pikepdf.parse_content_stream(page)
    except pikepdf.PdfError:
        return False
    return any(str(op.operator) in _TEXT_OPERATORS for op in instructions)


def _text(value: object) -> str | None:
    if value is None:
        return None
    text = str(value).strip()
    return text or None


def split_pdf(data: bytes) -> SplitResult:
    """Return one PDF per page, in order, with text-layer flags and metadata."""
    try:
        source = pikepdf.open(io.BytesIO(data))
    except pikepdf.PasswordError as exc:
        raise EngineError("ENCRYPTED_PDF", "the PDF is encrypted") from exc
    except pikepdf.PdfError as exc:
        raise EngineError("INVALID_INPUT", "the input is not a readable PDF") from exc

    with source:
        if source.is_encrypted:
            raise EngineError("ENCRYPTED_PDF", "the PDF is encrypted")
        count = len(source.pages)
        if count == 0:
            raise EngineError("INVALID_INPUT", "the PDF has no pages")
        if count > MAX_PAGES:
            raise EngineError(
                "TOO_MANY_PAGES", f"{count} pages; the limit is {MAX_PAGES}"
            )
        title = _text(source.docinfo.get("/Title"))
        lang = _text(source.Root.get("/Lang"))
        pages: list[bytes] = []
        flags: list[bool] = []
        for page in source.pages:
            flags.append(page_has_text(page))
            with pikepdf.new() as single:
                single.pages.append(page)
                carry_acroform(single, [source])
                buffer = io.BytesIO()
                single.save(buffer, deterministic_id=True)
                pages.append(buffer.getvalue())
        return SplitResult(pages=pages, has_text_layer=flags, title=title, lang=lang)
