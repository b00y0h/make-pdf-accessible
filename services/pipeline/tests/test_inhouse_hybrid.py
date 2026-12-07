"""Hybrid layout, table grids, form field names, AcroForm carry-over and font fixes."""

from __future__ import annotations

import io
from pathlib import Path

import pikepdf
import pytest

from mpa_pipeline.engines.inhouse import InhouseEngine
from mpa_pipeline.engines.inhouse.advisor import NoAdvisor
from mpa_pipeline.engines.inhouse.content import BBox, ContentItem, PageContent
from mpa_pipeline.engines.inhouse.layout import (
    Cell,
    HeuristicLayout,
    PageLayout,
    Region,
)
from mpa_pipeline.engines.inhouse.layout_hybrid import combine, table_fill
from mpa_pipeline.engines.inhouse.tagger import (
    _field_label,
    assign_unplaced,
    complete_grid,
)
from mpa_pipeline.fonts import fix_fonts
from mpa_pipeline.models import DocMeta, Profile, TagOptions
from mpa_pipeline.tasks.split import split_pdf

CORPUS = Path(__file__).resolve().parents[1] / "eval" / "corpus"


def _text(index: int, box: BBox, text: str) -> ContentItem:
    return ContentItem(index=index, kind="text", start=0, end=0, bbox=box, text=text)


def _content(items: list[ContentItem]) -> PageContent:
    return PageContent(
        instructions=[], items=items, width=600, height=800, origin=(0.0, 0.0)
    )


# --- Table grids ---------------------------------------------------------------------------


def test_complete_grid_fills_missing_cells_and_drops_duplicates() -> None:
    box: BBox = (0, 0, 10, 10)
    cells = [
        Cell(0, 0, box, header=True, col_span=2),
        Cell(0, 1, box, header=True),  # inside the span above: dropped
        Cell(0, 2, box, header=True),
        Cell(1, 0, box),
        Cell(1, 2, box),  # (1, 1) missing
        Cell(2, 0, box, col_span=5),  # runs past the grid: kept, grid widens
    ]
    grid = complete_grid(cells)
    width: dict[int, int] = {}
    for cell in grid:
        width[cell.row] = width.get(cell.row, 0) + cell.col_span
    assert len(set(width.values())) == 1
    assert sum(1 for c in grid if (c.row, c.col) == (0, 1)) == 0
    assert any((c.row, c.col) == (1, 1) for c in grid)


def test_text_off_centre_lands_in_the_cell_it_overlaps() -> None:
    # Docling-style tight cell boxes; the run of text is wider and its centre
    # falls in the gap between the two cells.
    item = _text(0, (38, 100, 70, 110), "18,870")
    table = Region(
        "t",
        "Table",
        (0, 90, 200, 120),
        cells=[Cell(0, 0, (0, 98, 52, 112)), Cell(0, 1, (60, 98, 120, 112))],
    )
    layout = PageLayout([table], provider="test")
    assign_unplaced(_content([item]), layout)
    assert table.cells[0].items == [0]


# --- Hybrid layout --------------------------------------------------------------------------


def _table(rid: str, box: BBox, cells: list[Cell]) -> Region:
    return Region(rid, "Table", box, cells=cells)


def test_hybrid_takes_the_fuller_table_and_heuristic_order() -> None:
    items = [
        _text(0, (10, 700, 100, 712), "Left column"),
        _text(1, (10, 400, 100, 412), "Left lower"),
        _text(2, (320, 700, 400, 712), "Right column"),
        _text(3, (20, 200, 60, 210), "State"),
        _text(4, (120, 200, 160, 210), "18,870"),
    ]
    content = _content(items)
    # Docling: table cells in the wrong place, columns read row by row.
    docling = PageLayout(
        [
            Region("d0", "P", (10, 700, 100, 712)),
            Region("d1", "P", (320, 700, 400, 712)),
            Region("d2", "P", (10, 400, 100, 412)),
            _table("d3", (0, 190, 200, 220), [Cell(0, 0, (0, 300, 10, 310))]),
        ],
        provider="docling",
    )
    heuristic_table = _table(
        "t0",
        (10, 195, 170, 215),
        [
            Cell(0, 0, (20, 200, 60, 210), header=True, items=[3]),
            Cell(0, 1, (120, 200, 160, 210), items=[4]),
        ],
    )
    heuristic = PageLayout([heuristic_table], provider="heuristic")
    assert table_fill(heuristic_table, content) > table_fill(
        docling.regions[3], content
    )
    out = combine(docling, heuristic, content)
    assert out.provider == "hybrid"
    roles = [(r.id, r.role) for r in out.regions]
    assert ("t0", "Table") in roles and ("d3", "Table") not in roles
    order = [r.id for r in out.regions]
    # Columns before rows: the left column's two blocks, then the right column.
    assert order.index("d0") < order.index("d2") < order.index("d1")


def test_hybrid_demotes_an_empty_docling_table_and_keeps_heuristic_artifacts() -> None:
    items = [
        _text(0, (10, 500, 100, 512), "Just a paragraph"),
        _text(1, (280, 20, 320, 30), "65"),
    ]
    content = _content(items)
    docling = PageLayout(
        [
            _table("d0", (0, 490, 200, 520), [Cell(0, 0, (300, 300, 310, 310))]),
            Region("d1", "P", (280, 20, 320, 30)),
        ],
        provider="docling",
    )
    footer = Region(
        "a0", "Artifact", (280, 20, 320, 30), items=[1], artifact="Pagination"
    )
    out = combine(docling, PageLayout([footer], provider="heuristic"), content)
    roles = {r.id: r.role for r in out.regions}
    assert roles["d0"] == "P"
    assert roles["a0"] == "Artifact" and "d1" not in roles


def test_hybrid_uses_heuristic_for_scans() -> None:
    scan = PageLayout(
        [Region("r0", "Figure", (0, 0, 600, 800), items=[0])],
        provider="heuristic",
        scanned=True,
    )
    out = combine(PageLayout([], provider="docling"), scan, _content([]))
    assert out.scanned and out.regions[0].role == "Figure"


# --- Forms ---------------------------------------------------------------------------------


def test_field_label_reads_the_text_beside_the_widget() -> None:
    items = [
        _text(0, (70, 160, 140, 172), "First Name"),
        _text(1, (95, 360, 240, 372), "Agree to privacy policy"),
    ]
    content = _content(items)
    assert _field_label((150, 158, 270, 174), content, prefer_right=False) == (
        "First Name"
    )
    assert _field_label((75, 358, 90, 374), content, prefer_right=True) == (
        "Agree to privacy policy"
    )


@pytest.mark.parametrize("name", ["libreoffice-form.pdf", "pdflatex-forms.pdf"])
def test_forms_survive_split_and_merge_with_field_names(name: str) -> None:
    source = pikepdf.open(CORPUS / name)
    want = {str(f.T) for f in source.Root.AcroForm.Fields}
    pages = split_pdf((CORPUS / name).read_bytes()).pages
    single = pikepdf.open(io.BytesIO(pages[0]))
    assert {str(f.T) for f in single.Root.AcroForm.Fields} == want

    engine = InhouseEngine(layout=HeuristicLayout(), advisor=NoAdvisor())
    tagged = [
        engine.tag_page(
            page, None, TagOptions(profile=Profile.PDF_UA1_STANDARD, page_number=n)
        )
        for n, page in enumerate(pages, start=1)
    ]
    merged = pikepdf.open(
        io.BytesIO(
            engine.merge(
                tagged,
                DocMeta(title="T", lang="en", profile=Profile.PDF_UA1_STANDARD),
            )
        )
    )
    fields = merged.Root.AcroForm.Fields
    assert {str(f.T) for f in fields} == want
    assert all(str(f.get("/TU", "")).strip() for f in fields)
    assert "/DR" in merged.Root.AcroForm


# --- Fonts ---------------------------------------------------------------------------------


def test_fix_fonts_removes_glyph_lists_and_writes_identity_map() -> None:
    pdf = pikepdf.new()
    descriptor = pdf.make_indirect(
        pikepdf.Dictionary(
            Type=pikepdf.Name.FontDescriptor,
            FontName=pikepdf.Name("/X"),
            CharSet=pikepdf.String("/a/b"),
            CIDSet=pdf.make_stream(b"\xff"),
        )
    )
    cid = pdf.make_indirect(
        pikepdf.Dictionary(
            Type=pikepdf.Name.Font,
            Subtype=pikepdf.Name.CIDFontType2,
            FontDescriptor=descriptor,
        )
    )
    assert fix_fonts(pdf) == 3
    assert "/CharSet" not in descriptor and "/CIDSet" not in descriptor
    assert cid.CIDToGIDMap == pikepdf.Name.Identity
    assert fix_fonts(pdf) == 0


def test_hybrid_replaces_a_one_cell_docling_table() -> None:
    # TableFormer sometimes returns the whole table as one cell (the NICS table).
    items = [
        _text(0, (20, 200, 60, 210), "State"),
        _text(1, (120, 200, 160, 210), "Handgun"),
        _text(2, (20, 180, 60, 190), "Alabama"),
        _text(3, (120, 180, 160, 190), "18,870"),
    ]
    content = _content(items)
    whole = _table("d0", (10, 170, 200, 220), [Cell(0, 0, (10, 170, 200, 220))])
    grid = _table(
        "t0",
        (15, 175, 170, 215),
        [
            Cell(0, 0, (20, 200, 60, 210), header=True, items=[0]),
            Cell(0, 1, (120, 200, 160, 210), header=True, items=[1]),
            Cell(1, 0, (20, 180, 60, 190), items=[2]),
            Cell(1, 1, (120, 180, 160, 190), items=[3]),
        ],
    )
    out = combine(
        PageLayout([whole], provider="docling"),
        PageLayout([grid], provider="heuristic"),
        content,
    )
    assert [r.id for r in out.regions if r.role == "Table"] == ["t0"]


# --- TableFormer on dense tables -----------------------------------------------------------


class _RecordingDocling:
    def __init__(self) -> None:
        self.tables: list[bool] = []

    def analyse(
        self, page_pdf: bytes, content: PageContent, *, tables: bool = True
    ) -> PageLayout:
        self.tables.append(tables)
        return PageLayout(regions=[], provider="docling")


def test_hybrid_skips_tableformer_only_on_a_dense_table() -> None:
    from mpa_pipeline.engines.inhouse import layout_hybrid

    nics = split_pdf((CORPUS / "nics-background-checks-2015-11.pdf").read_bytes())
    census = split_pdf((CORPUS / "census-statab-2012-table-324.pdf").read_bytes())
    hybrid = object.__new__(layout_hybrid.HybridLayout)
    recorder = _RecordingDocling()
    hybrid._docling = recorder  # type: ignore[assignment]
    for page in (nics.pages[0], census.pages[0]):
        with pikepdf.open(io.BytesIO(page)) as pdf:
            from mpa_pipeline.engines.inhouse.content import interpret
            from mpa_pipeline.engines.inhouse.tagger import fill_text

            content = interpret(pdf.pages[0])
            fill_text(page, content)
            hybrid.analyse(page, content)
    assert recorder.tables == [False, True]
