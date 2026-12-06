"""A licence-free engine for tests and local runs.

``FakeEngine`` gives downstream steps a structurally valid tagged PDF: it marks
the document as tagged and builds a structure tree from the page text. It does
not attach marked content to page content streams, so a PDF/UA validator will
still fail its output. It reports its own name and version, so the recipe
fingerprint keeps fake output apart from a real engine's in every cache.
"""

from __future__ import annotations

import io
from collections.abc import Sequence

import pikepdf
from pikepdf import Array, Dictionary, Name, Pdf, String

from mpa_pipeline import __version__
from mpa_pipeline.engines.base import EngineError
from mpa_pipeline.models import (
    PROFILE_PDFUA_PART,
    DocMeta,
    EngineCapabilities,
    PageText,
    TaggedPage,
    TagOptions,
    TextBlock,
)

SCANNED_PAGE_ALT = "Scanned page; text not recognised"
_TEXT_OPERATORS = {"Tj", "TJ", "'", '"'}


def _open(data: bytes) -> Pdf:
    try:
        return pikepdf.open(io.BytesIO(data))
    except pikepdf.PasswordError as exc:
        raise EngineError("ENCRYPTED_PDF", "the PDF is encrypted") from exc
    except pikepdf.PdfError as exc:
        raise EngineError("INVALID_INPUT", "the input is not a readable PDF") from exc


def _save(pdf: Pdf) -> bytes:
    buffer = io.BytesIO()
    pdf.save(buffer, deterministic_id=True)
    return buffer.getvalue()


def _has_text_layer(page: pikepdf.Page) -> bool:
    for instruction in pikepdf.parse_content_stream(page):
        if str(instruction.operator) in _TEXT_OPERATORS:
            return True
    return False


def _structure_type(block: TextBlock) -> str:
    if block.kind == "heading":
        return f"/H{block.level or 1}"
    return {
        "paragraph": "/P",
        "list_item": "/LI",
        "table_cell": "/TD",
        "caption": "/Caption",
        "other": "/Span",
    }[block.kind]


def _element_specs(
    page_text: PageText | None, has_text: bool
) -> list[tuple[str, str | None]]:
    """(structure type, alt text) for each element the page should carry."""
    if page_text is not None and page_text.blocks:
        return [(_structure_type(block), None) for block in page_text.blocks]
    if has_text:
        return [("/P", None)]
    return [("/Figure", SCANNED_PAGE_ALT)]


def _build_tree(
    pdf: Pdf,
    page_elements: Sequence[tuple[pikepdf.Page, Sequence[tuple[str, str | None]]]],
) -> int:
    """Replace the document's structure tree; return the number of elements."""
    root = pdf.make_indirect(Dictionary(Type=Name.StructTreeRoot))
    document = pdf.make_indirect(
        Dictionary(Type=Name.StructElem, S=Name.Document, P=root)
    )
    children = Array()
    for page, specs in page_elements:
        for structure_type, alt in specs:
            element = Dictionary(
                Type=Name.StructElem,
                S=Name(structure_type),
                P=document,
                Pg=page.obj,
            )
            if alt is not None:
                element.Alt = String(alt)
            children.append(pdf.make_indirect(element))
    document.K = children
    root.K = document
    root.ParentTree = pdf.make_indirect(Dictionary(Nums=Array()))
    pdf.Root.StructTreeRoot = root
    pdf.Root.MarkInfo = Dictionary(Marked=True)
    return len(children)


def _read_specs(pdf: Pdf) -> list[tuple[str, str | None]]:
    """The (type, alt) list of a page tagged by ``tag_page``."""
    tree = pdf.Root.get("/StructTreeRoot")
    if tree is None:
        raise EngineError("INVALID_INPUT", "page is not tagged")
    specs: list[tuple[str, str | None]] = []
    for element in tree.K.K:
        alt = element.get("/Alt")
        specs.append((str(element.S), None if alt is None else str(alt)))
    return specs


class FakeEngine:
    """Engine adapter over pikepdf with no licence and no tagging intelligence."""

    NAME = "fake"

    @property
    def name(self) -> str:
        return self.NAME

    @property
    def version(self) -> str:
        return __version__

    def capabilities(self) -> EngineCapabilities:
        return EngineCapabilities(
            tables=False,
            lists=False,
            forms=False,
            math=False,
            languages=("*",),
            max_pages_per_call=1,
            pdfua_parts=(1, 2),
        )

    def tag_page(
        self, page_pdf: bytes, page_text: PageText | None, options: TagOptions
    ) -> TaggedPage:
        with _open(page_pdf) as pdf:
            if len(pdf.pages) != 1:
                raise EngineError(
                    "INVALID_INPUT", f"expected one page, got {len(pdf.pages)}"
                )
            page = pdf.pages[0]
            has_text = _has_text_layer(page)
            count = _build_tree(pdf, [(page, _element_specs(page_text, has_text))])
            lang = (page_text.lang if page_text else None) or options.lang
            pdf.Root.Lang = String(lang)
            return TaggedPage(
                page_number=options.page_number,
                pdf=_save(pdf),
                struct_elements=count,
                ocr_required=page_text is None and not has_text,
                engine=self.name,
                engine_version=self.version,
            )

    def merge(self, pages: Sequence[TaggedPage], doc_meta: DocMeta) -> bytes:
        if not pages:
            raise EngineError("INVALID_INPUT", "nothing to merge")
        numbers = [page.page_number for page in pages]
        if len(numbers) != len(set(numbers)):
            raise EngineError("INVALID_INPUT", "duplicate page numbers")
        ordered = sorted(pages, key=lambda page: page.page_number)

        sources: list[Pdf] = []
        try:
            with pikepdf.new() as out:
                page_elements: list[
                    tuple[pikepdf.Page, list[tuple[str, str | None]]]
                ] = []
                for tagged in ordered:
                    source = _open(tagged.pdf)
                    sources.append(source)
                    if len(source.pages) != 1:
                        raise EngineError(
                            "INVALID_INPUT",
                            f"page {tagged.page_number} is not a single page",
                        )
                    out.pages.append(source.pages[0])
                    page_elements.append((out.pages[-1], _read_specs(source)))
                _build_tree(out, page_elements)

                out.Root.Lang = String(doc_meta.lang)
                out.Root.ViewerPreferences = Dictionary(DisplayDocTitle=True)
                out.docinfo[Name.Title] = String(doc_meta.title)
                if doc_meta.subject:
                    out.docinfo[Name.Subject] = String(doc_meta.subject)
                part = PROFILE_PDFUA_PART[doc_meta.profile]
                with out.open_metadata(
                    set_pikepdf_as_editor=False, update_docinfo=False
                ) as meta:
                    meta["dc:title"] = doc_meta.title
                    if part is not None:
                        meta["pdfuaid:part"] = str(part)
                # Copied pages read their streams from the sources when saved,
                # so the sources stay open until the output is written.
                return _save(out)
        finally:
            for source in sources:
                source.close()
