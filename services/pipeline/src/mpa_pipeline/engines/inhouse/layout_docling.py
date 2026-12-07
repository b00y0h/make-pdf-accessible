"""Layout from Docling (IBM, MIT licence): a trained layout model plus TableFormer.

Docling finds regions (title, section headers, text, list items, captions,
pictures, tables with their cell grid, formulas, page headers and footers) and a
reading order. This module only converts its ``DoclingDocument`` into
``Region``s; content items are then placed into regions by position.

Install with ``pip install 'mpa-pipeline[layout]'``. The first run downloads the
models from Hugging Face (a few hundred MB); after that it runs offline. OCR is
off: scanned pages are the OCR step's job, before tagging.
"""

from __future__ import annotations

import io
from typing import Any

from mpa_pipeline.engines.inhouse.content import BBox, PageContent
from mpa_pipeline.engines.inhouse.layout import (
    Cell,
    PageLayout,
    Region,
    heuristic_layout,
)

#: Stand-in font sizes so merge ranks Docling's heading levels like real sizes.
TITLE_SIZE = 40.0


def _box(bbox: Any, page_height: float, origin: tuple[float, float]) -> BBox:
    bl = bbox.to_bottom_left_origin(page_height)
    return (bl.l + origin[0], bl.b + origin[1], bl.r + origin[0], bl.t + origin[1])


def layout_from_docling(doc: Any, content: PageContent) -> PageLayout:
    """Regions, in Docling's reading order, from a one-page ``DoclingDocument``."""
    from docling_core.types.doc.document import (
        ContentLayer,
        SectionHeaderItem,
        TableItem,
    )
    from docling_core.types.doc.labels import DocItemLabel

    page = doc.pages.get(1) if hasattr(doc.pages, "get") else None
    height = page.size.height if page is not None else content.height
    regions: list[Region] = []
    for item, _level in doc.iterate_items(
        included_content_layers={ContentLayer.BODY, ContentLayer.FURNITURE},
    ):
        prov = getattr(item, "prov", None)
        if not prov:
            continue
        label = item.label
        box = _box(prov[0].bbox, height, content.origin)
        rid = f"d{len(regions)}"
        text = getattr(item, "text", "") or ""
        if label in (DocItemLabel.PAGE_HEADER, DocItemLabel.PAGE_FOOTER):
            regions.append(
                Region(rid, "Artifact", box, artifact="Pagination", text=text)
            )
        elif label == DocItemLabel.TITLE:
            regions.append(
                Region(rid, "H", box, level=1, font_size=TITLE_SIZE, text=text)
            )
        elif (
            isinstance(item, SectionHeaderItem) or label == DocItemLabel.SECTION_HEADER
        ):
            level = min(6, int(getattr(item, "level", 1)) + 1)
            regions.append(
                Region(
                    rid,
                    "H",
                    box,
                    level=level,
                    font_size=TITLE_SIZE - 2 * level,
                    text=text,
                )
            )
        elif label == DocItemLabel.LIST_ITEM:
            parent = getattr(item, "parent", None)
            group = getattr(parent, "cref", None) or rid
            regions.append(Region(rid, "LI", box, group=group, text=text))
        elif label == DocItemLabel.CAPTION:
            regions.append(Region(rid, "Caption", box, text=text))
        elif label == DocItemLabel.FORMULA:
            regions.append(Region(rid, "Formula", box, text=text))
        elif label in (DocItemLabel.PICTURE, DocItemLabel.CHART):
            regions.append(Region(rid, "Figure", box))
        elif isinstance(item, TableItem):
            cells = [
                Cell(
                    row=cell.start_row_offset_idx,
                    col=cell.start_col_offset_idx,
                    bbox=_box(cell.bbox, height, content.origin) if cell.bbox else box,
                    header=bool(cell.column_header or cell.row_header),
                    row_span=max(1, cell.row_span),
                    col_span=max(1, cell.col_span),
                )
                for cell in item.data.table_cells
            ]
            regions.append(Region(rid, "Table", box, cells=cells))
        else:
            regions.append(Region(rid, "P", box, text=text))
    group_ids: dict[str, str] = {}
    for region in regions:
        if region.group is not None:
            region.group = group_ids.setdefault(region.group, f"l{len(group_ids) + 1}")
    if not regions:
        # Nothing found (for example a scan): fall back to the built-in analysis.
        fallback = heuristic_layout(content)
        return PageLayout(
            fallback.regions, provider=DoclingLayout.NAME, scanned=fallback.scanned
        )
    return PageLayout(regions=regions, provider=DoclingLayout.NAME)


class DoclingLayout:
    """Runs Docling's PDF pipeline (layout and table models, no OCR) on one page."""

    NAME = "docling"

    def __init__(self) -> None:
        self._converters: dict[bool, Any] = {}
        self._converter = self._converter_for(tables=True)

    def _converter_for(self, *, tables: bool) -> Any:
        """One converter with TableFormer and one without, each built on first use."""
        if tables not in self._converters:
            from docling.datamodel.base_models import InputFormat
            from docling.datamodel.pipeline_options import PdfPipelineOptions
            from docling.document_converter import DocumentConverter, PdfFormatOption

            options = PdfPipelineOptions()
            options.do_ocr = False
            options.do_table_structure = tables
            self._converters[tables] = DocumentConverter(
                format_options={
                    InputFormat.PDF: PdfFormatOption(pipeline_options=options)
                }
            )
        return self._converters[tables]

    @property
    def name(self) -> str:
        return self.NAME

    def analyse(
        self, page_pdf: bytes, content: PageContent, *, tables: bool = True
    ) -> PageLayout:
        """Docling's layout of the page; ``tables=False`` skips TableFormer.

        Without TableFormer, Docling still finds table regions but gives them no
        cells.
        """
        from docling.datamodel.base_models import DocumentStream

        result = self._converter_for(tables=tables).convert(
            DocumentStream(name="page.pdf", stream=io.BytesIO(page_pdf))
        )
        return layout_from_docling(result.document, content)


def prefetch_models() -> None:
    """Download Docling's models now (the pipeline image does this at build time).

    Builds the PDF pipeline once, which fetches the layout and table models into
    the Hugging Face cache (``HF_HOME``); at run time the image sets
    ``HF_HUB_OFFLINE=1`` so nothing is downloaded per request.
    """
    from docling.datamodel.base_models import InputFormat

    DoclingLayout()._converter.initialize_pipeline(InputFormat.PDF)


if __name__ == "__main__":
    prefetch_models()
