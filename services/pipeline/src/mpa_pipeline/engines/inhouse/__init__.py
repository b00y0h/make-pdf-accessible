"""The in-house tagging engine (prototype).

``InhouseEngine`` tags real page content, unlike ``FakeEngine``: it reads the
content stream into positioned items, gets layout regions from a layout
provider, optionally lets an advisor (Claude on the page image) correct reading
order and roles, then rewrites the content stream with marked content and
writes a PDF/UA structure tree with pikepdf.

Layout providers (``MPA_INHOUSE_LAYOUT``):

- ``auto`` (default): ``hybrid`` when Docling is installed (the pipeline
  image installs it and sets ``hybrid`` explicitly), else ``heuristic``.
- ``heuristic``: built in, no model. Headings, paragraphs, lists,
  figures, captions, running headers and footers, columns. No tables.
- ``docling``: IBM's open Docling layout and table models (MIT code, models
  downloaded from Hugging Face on first use). Needs the ``layout`` extra.
- ``hybrid``: Docling's regions, with the heuristic's tables where its cells
  hold more of the text, its reading order and its running heads
  (``layout_hybrid``). Needs the ``layout`` extra.

Advisor (``MPA_INHOUSE_ADVISOR``): ``off`` (default), ``canned`` (answers read
from ``MPA_INHOUSE_CANNED_DIR``, no network), ``anthropic`` or ``bedrock`` (real
calls; need the ``advisor`` extra and credentials, and cost money).

What it does not do yet is listed in docs/INHOUSE-ENGINE.md.
"""

from __future__ import annotations

import io
import os
from collections.abc import Sequence

import pikepdf
from pikepdf import Dictionary, Name, Pdf, String

from mpa_pipeline.engines.base import EngineError
from mpa_pipeline.engines.inhouse.advisor import Advisor, advisor_from_env
from mpa_pipeline.engines.inhouse.content import interpret, rewrite
from mpa_pipeline.engines.inhouse.layout import HeuristicLayout, LayoutProvider
from mpa_pipeline.engines.inhouse.structure import (
    PageNodes,
    clear_tree,
    read_tree,
    relevel_headings,
    write_tree,
)
from mpa_pipeline.engines.inhouse.tagger import assign_unplaced, build, fill_text
from mpa_pipeline.fonts import embed_missing_fonts, fix_fonts
from mpa_pipeline.forms import carry_acroform
from mpa_pipeline.models import (
    PROFILE_PDFUA_PART,
    DocMeta,
    EngineCapabilities,
    PageText,
    TaggedPage,
    TagOptions,
)
from mpa_pipeline.xobjects import inline_text_forms

ENGINE_VERSION = "0.2.3"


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


def layout_from_env() -> LayoutProvider:
    choice = os.environ.get("MPA_INHOUSE_LAYOUT", "auto").strip().lower()
    if choice == "auto":
        # Hybrid where Docling is installed (the pipeline image), else the heuristic.
        try:
            from mpa_pipeline.engines.inhouse.layout_hybrid import HybridLayout

            return HybridLayout()
        except ImportError:
            return HeuristicLayout()
    if choice == "docling":
        try:
            from mpa_pipeline.engines.inhouse.layout_docling import DoclingLayout

            return DoclingLayout()
        except ImportError:
            raise EngineError(
                "ENGINE_NOT_CONFIGURED",
                "MPA_INHOUSE_LAYOUT=docling needs the layout extra: "
                "pip install 'mpa-pipeline[layout]'",
            ) from None
    elif choice == "hybrid":
        try:
            from mpa_pipeline.engines.inhouse.layout_hybrid import HybridLayout

            return HybridLayout()
        except ImportError:
            raise EngineError(
                "ENGINE_NOT_CONFIGURED",
                "MPA_INHOUSE_LAYOUT=hybrid needs the layout extra: "
                "pip install 'mpa-pipeline[layout]'",
            ) from None
    elif choice != "heuristic":
        raise EngineError(
            "ENGINE_NOT_CONFIGURED", f"unknown layout provider {choice!r}"
        )
    return HeuristicLayout()


class InhouseEngine:
    """Engine adapter: layout analysis plus a pikepdf structure writer."""

    NAME = "inhouse"

    def __init__(
        self,
        layout: LayoutProvider | None = None,
        advisor: Advisor | None = None,
    ) -> None:
        self._layout = layout if layout is not None else layout_from_env()
        self._advisor = advisor if advisor is not None else advisor_from_env()

    @property
    def name(self) -> str:
        return self.NAME

    @property
    def version(self) -> str:
        # The layout provider and advisor change the output, so they are part of
        # the version, and so of the recipe and every cache key.
        parts = [ENGINE_VERSION, self._layout.name]
        if self._advisor.name != "off":
            parts.append(self._advisor.name)
        return f"{parts[0]}+{'.'.join(parts[1:])}"

    def capabilities(self) -> EngineCapabilities:
        return EngineCapabilities(
            tables=True,  # heuristic text-aligned tables; Docling has a table model
            lists=True,
            forms=False,
            math=False,
            languages=("*",),
            max_pages_per_call=1,
            pdfua_parts=(1,),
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
            clear_tree(pdf)
            # Text drawn inside form XObjects (Chrome's print-to-PDF puts the
            # whole page in one) can only be tagged once it is in the page.
            inline_text_forms(pdf, page)
            content = interpret(page)
            fill_text(page_pdf, content)
            layout = self._layout.analyse(page_pdf, content)
            layout = self._advisor.refine(page_pdf, content, layout)
            assign_unplaced(content, layout)
            annots = page.obj.get("/Annots")
            nodes, marks = build(
                content,
                layout,
                list(annots) if isinstance(annots, pikepdf.Array) else [],
            )
            page.obj.Contents = pdf.make_stream(rewrite(content, marks))
            relevel_headings(nodes)
            count = write_tree(pdf, [PageNodes(page, nodes)], keep_sizes=True)
            lang = (page_text.lang if page_text else None) or options.lang
            pdf.Root.Lang = String(lang)
            return TaggedPage(
                page_number=options.page_number,
                pdf=_save(pdf),
                struct_elements=count,
                ocr_required=layout.scanned,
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
                page_nodes: list[PageNodes] = []
                for tagged in ordered:
                    source = _open(tagged.pdf)
                    sources.append(source)
                    if len(source.pages) != 1:
                        raise EngineError(
                            "INVALID_INPUT",
                            f"page {tagged.page_number} is not a single page",
                        )
                    nodes = read_tree(source)
                    out.pages.append(source.pages[0])
                    page_nodes.append(PageNodes(out.pages[-1], nodes))
                clear_tree(out)
                relevel_headings([n for p in page_nodes for n in p.nodes])
                write_tree(out, page_nodes, keep_sizes=False)
                carry_acroform(out, sources)
                fix_fonts(out)
                embed_missing_fonts(out)
                _document_metadata(out, doc_meta)
                return _save(out)
        finally:
            for source in sources:
                source.close()


def _document_metadata(out: Pdf, doc_meta: DocMeta) -> None:
    out.Root.Lang = String(doc_meta.lang)
    out.Root.ViewerPreferences = Dictionary(DisplayDocTitle=True)
    out.docinfo[Name.Title] = String(doc_meta.title)
    if doc_meta.subject:
        out.docinfo[Name.Subject] = String(doc_meta.subject)
    part = PROFILE_PDFUA_PART[doc_meta.profile]
    with out.open_metadata(set_pikepdf_as_editor=False, update_docinfo=False) as meta:
        meta["dc:title"] = doc_meta.title
        if part is not None:
            meta["pdfuaid:part"] = str(part)
