"""Hybrid layout: Docling's regions, with the heuristic where it does better.

Bob's first Docling run on the eval (2026-12-07) found Docling much better at
headings, lists, figures and tables without ruling lines, and worse at three
things the heuristic gets right: the cell grid of some ruled tables (the NICS
table lost every header and data cell), the reading order of two-column pages,
and running heads and page numbers. ``combine`` keeps Docling's regions and
takes those three from the heuristic:

- **Tables.** Where both found a table, the heuristic's wins if Docling's is
  not a grid (TableFormer sometimes returns one cell for a whole table: the NICS
  table), if its cells hold clearly more of the table's text, or if they hold as
  much and split it into more cells. A heuristic table Docling did not see is
  added; a Docling table the heuristic did not see is kept only if it is a grid
  whose cells hold most of its text, else it becomes a paragraph.
- **Reading order.** Regions are ordered with the heuristic's XY cut (columns
  before rows) instead of Docling's order.
- **Artifacts.** Running heads and page numbers the heuristic found stay
  artifacts, unless Docling calls the same text a heading.
"""

from __future__ import annotations

from mpa_pipeline.engines.inhouse.content import (
    BBox,
    PageContent,
    area,
    center,
    contains,
    overlap,
)
from mpa_pipeline.engines.inhouse.layout import (
    PageLayout,
    Region,
    heuristic_layout,
    xy_cut,
)

#: A table's cells must hold this share of its text to count as a real grid.
MIN_FILL = 0.5
#: The heuristic table replaces Docling's only when it is clearly fuller.
FILL_MARGIN = 0.1


def _shared(a: BBox, b: BBox) -> float:
    """Overlap as a share of the smaller box."""
    smaller = min(area(a), area(b))
    return overlap(a, b) / smaller if smaller > 0 else 0.0


def table_fill(region: Region, content: PageContent) -> float:
    """Share of the text inside a table's box that falls inside one of its cells."""
    inside = [
        item
        for item in content.items
        if item.kind == "text"
        and item.text.strip()
        and contains(region.bbox, center(item.bbox), 1.0)
    ]
    if not inside or not region.cells:
        return 0.0
    hits = sum(
        1
        for item in inside
        if any(contains(c.bbox, center(item.bbox), 1.0) for c in region.cells)
    )
    return hits / len(inside)


def populated_cells(region: Region, content: PageContent) -> int:
    """How many of a table's cells hold at least one piece of text."""
    centres = [
        center(item.bbox)
        for item in content.items
        if item.kind == "text"
        and item.text.strip()
        and contains(region.bbox, center(item.bbox), 1.0)
    ]
    return sum(
        1 for cell in region.cells if any(contains(cell.bbox, c, 1.0) for c in centres)
    )


def is_grid(region: Region) -> bool:
    """At least two rows and two columns: one big cell is not a table."""
    rows = {c.row for c in region.cells}
    cols = {c.col for c in region.cells}
    return len(rows) >= 2 and len(cols) >= 2


def _heuristic_wins(rival: Region, table: Region, content: PageContent) -> bool:
    if not is_grid(table):
        return True
    fill, rival_fill = table_fill(table, content), table_fill(rival, content)
    if rival_fill > fill + FILL_MARGIN:
        return True
    # As full as Docling's, and it splits the text into more cells.
    return rival_fill >= fill - FILL_MARGIN and populated_cells(
        rival, content
    ) > populated_cells(table, content)


def combine(
    docling: PageLayout, heuristic: PageLayout, content: PageContent
) -> PageLayout:
    """Docling's regions with the heuristic's tables, order and artifacts."""
    name = HybridLayout.NAME
    # Docling found nothing and fell back to the heuristic (its regions carry items).
    fell_back = any(r.items or any(c.items for c in r.cells) for r in docling.regions)
    if heuristic.scanned or not docling.regions or fell_back:
        return PageLayout(heuristic.regions, provider=name, scanned=heuristic.scanned)

    heuristic_tables = [r for r in heuristic.regions if r.role == "Table"]
    headings = [r for r in docling.regions if r.role == "H"]
    regions: list[Region] = []
    used_heuristic: set[str] = set()
    for region in docling.regions:
        if region.role != "Table":
            regions.append(region)
            continue
        rival = max(
            (t for t in heuristic_tables if _shared(t.bbox, region.bbox) > 0.5),
            key=lambda t: _shared(t.bbox, region.bbox),
            default=None,
        )
        if rival is not None:
            used_heuristic.add(rival.id)
            regions.append(rival if _heuristic_wins(rival, region, content) else region)
        elif is_grid(region) and table_fill(region, content) >= MIN_FILL:
            regions.append(region)
        else:
            regions.append(Region(region.id, "P", region.bbox, text=region.text))

    # Heuristic tables Docling missed replace the paragraphs they cover.
    for table in heuristic_tables:
        if table.id in used_heuristic:
            continue
        if any(
            r.role in ("Table", "Figure") and _shared(r.bbox, table.bbox) > 0.5
            for r in regions
        ):
            continue
        regions = [
            r
            for r in regions
            if not (r.role in ("P", "LI") and _shared(r.bbox, table.bbox) > 0.8)
        ]
        regions.append(table)

    # Running heads and page numbers: the heuristic's artifacts, with their items.
    artifacts = [
        r
        for r in heuristic.regions
        if r.role == "Artifact"
        and r.items
        and not any(_shared(h.bbox, r.bbox) > 0.5 for h in headings)
    ]
    regions = [
        r
        for r in regions
        if not (
            r.role in ("P", "Artifact")
            and any(_shared(a.bbox, r.bbox) > 0.8 for a in artifacts)
        )
    ]

    flow = [r for r in regions if r.role != "Artifact"]
    rest = [r for r in regions if r.role == "Artifact"]
    order = xy_cut([r.bbox for r in flow])
    ordered = [flow[i] for i in order]
    return PageLayout(regions=artifacts + rest + ordered, provider=name)


#: A heuristic table with more cells than this skips Docling's TableFormer. On
#: a 1,400-cell page (eval: NICS) TableFormer ran 6.5 minutes on half a vCPU and
#: returned one cell, so the heuristic table won anyway; pages with tables up to
#: about 340 cells take seconds.
DENSE_TABLE_CELLS = 600


def has_dense_table(layout: PageLayout) -> bool:
    return any(
        r.role == "Table" and len(r.cells) > DENSE_TABLE_CELLS for r in layout.regions
    )


class HybridLayout:
    """Runs Docling and the heuristic on a page and combines them."""

    NAME = "hybrid"

    def __init__(self) -> None:
        from mpa_pipeline.engines.inhouse.layout_docling import DoclingLayout

        self._docling = DoclingLayout()

    @property
    def name(self) -> str:
        return self.NAME

    def analyse(self, page_pdf: bytes, content: PageContent) -> PageLayout:
        heuristic = heuristic_layout(content)
        docling = self._docling.analyse(
            page_pdf, content, tables=not has_dense_table(heuristic)
        )
        return combine(docling, heuristic, content)
