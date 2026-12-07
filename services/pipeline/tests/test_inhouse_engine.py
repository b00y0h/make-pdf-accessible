"""The in-house engine: content marking, layout, structure, merge and the advisor.

The contract tests (test_engine_contract.py) already run it as a registered
engine; these check what makes its output tagged rather than merely marked.
"""

from __future__ import annotations

import hashlib
import io
import json
from pathlib import Path
from typing import Any

import pikepdf
import pytest

from mpa_pipeline.engines import EngineError
from mpa_pipeline.engines.inhouse import InhouseEngine, layout_from_env
from mpa_pipeline.engines.inhouse.advisor import (
    AdvisorAnswer,
    CannedAdvisor,
    ClaudeAdvisor,
    NoAdvisor,
    RoleFix,
    advisor_from_env,
    apply_answer,
    region_summary,
)
from mpa_pipeline.engines.inhouse.content import (
    PATH_PAINT,
    TEXT_SHOW,
    _split_wide_tj,
    interpret,
)
from mpa_pipeline.engines.inhouse.layout import (
    HeuristicLayout,
    PageLayout,
    Region,
    _heading_like,
    xy_cut,
)
from mpa_pipeline.engines.inhouse.structure import Node, relevel_headings
from mpa_pipeline.models import DocMeta, Profile, TaggedPage, TagOptions
from mpa_pipeline.tasks.split import split_pdf

CORPUS = Path(__file__).resolve().parents[1] / "eval" / "corpus"


def _pages(name: str) -> list[bytes]:
    return split_pdf((CORPUS / name).read_bytes()).pages


def _tag(engine: InhouseEngine, pages: list[bytes]) -> list[TaggedPage]:
    return [
        engine.tag_page(
            page, None, TagOptions(profile=Profile.PDF_UA1_STANDARD, page_number=n)
        )
        for n, page in enumerate(pages, start=1)
    ]


def _merge(engine: InhouseEngine, tagged: list[TaggedPage]) -> pikepdf.Pdf:
    data = engine.merge(
        tagged, DocMeta(title="T", lang="en", profile=Profile.PDF_UA1_STANDARD)
    )
    return pikepdf.open(io.BytesIO(data))


def _walk(elem: pikepdf.Object) -> list[pikepdf.Object]:
    out = [elem]
    kids = elem.get("/K")
    for kid in kids if isinstance(kids, pikepdf.Array) else []:
        if isinstance(kid, pikepdf.Dictionary) and "/S" in kid:
            out.extend(_walk(kid))
    return out


def _types(pdf: pikepdf.Pdf) -> list[str]:
    return [str(e.S).lstrip("/") for e in _walk(pdf.Root.StructTreeRoot.K)]


@pytest.fixture(scope="module")
def engine() -> InhouseEngine:
    return InhouseEngine(layout=HeuristicLayout(), advisor=NoAdvisor())


# --- Content marking ---------------------------------------------------------------------


@pytest.mark.parametrize(
    "name",
    [
        "multicolumn.pdf",
        "federal-register-2020-17221.pdf",
        "google-doc-document.pdf",
        "c03-29.pdf",
    ],
)
def test_every_painting_operator_is_marked(engine: InhouseEngine, name: str) -> None:
    """PDF/UA 7.1: every piece of content is real content or an artifact."""
    pdf = _merge(engine, _tag(engine, _pages(name)[:3]))
    for page in pdf.pages:
        depth = 0
        for instruction in pikepdf.parse_content_stream(page):
            if isinstance(instruction, pikepdf.ContentStreamInlineImage):
                assert depth > 0
                continue
            op = str(instruction.operator)
            if op in ("BDC", "BMC"):
                depth += 1
            elif op == "EMC":
                depth -= 1
                assert depth >= 0
            elif op in TEXT_SHOW or op in PATH_PAINT or op in ("Do", "sh"):
                assert depth > 0, f"unmarked {op} on {name}"
        assert depth == 0


def test_parent_tree_matches_marked_content(engine: InhouseEngine) -> None:
    pdf = _merge(engine, _tag(engine, _pages("multicolumn.pdf")))
    nums = list(pdf.Root.StructTreeRoot.ParentTree.Nums)
    tree = {int(nums[i]): nums[i + 1] for i in range(0, len(nums), 2)}
    for page in pdf.pages:
        mcids = [
            int(ins.operands[1].MCID)
            for ins in pikepdf.parse_content_stream(page)
            if not isinstance(ins, pikepdf.ContentStreamInlineImage)
            and str(ins.operator) == "BDC"
            and "/MCID" in ins.operands[1]
        ]
        assert mcids == list(range(len(mcids)))
        entries = tree[int(page.obj.StructParents)]
        assert len(entries) == len(mcids)
        for mcid in mcids:
            elem = entries[mcid]
            assert mcid in [k for k in elem.K if isinstance(k, int)]
            assert elem.Pg.objgen == page.obj.objgen


def test_wide_tj_is_split_without_changing_what_is_drawn() -> None:
    tj = pikepdf.ContentStreamInstruction(
        [
            pikepdf.Array(
                [
                    pikepdf.String("a"),
                    -200,
                    pikepdf.String("b"),
                    -3000,
                    pikepdf.String("c"),
                ]
            )
        ],
        pikepdf.Operator("TJ"),
    )
    out = _split_wide_tj([tj])
    assert [list(i.operands[0]) for i in out] == [
        [pikepdf.String("a"), -200, pikepdf.String("b")],
        [-3000, pikepdf.String("c")],
    ]


def test_old_tags_are_replaced(engine: InhouseEngine) -> None:
    tagged = _merge(engine, _tag(engine, _pages("libre-office-writer.pdf")))
    buffer = io.BytesIO()
    tagged.save(buffer)
    again = _merge(engine, _tag(engine, split_pdf(buffer.getvalue()).pages))
    assert _types(again) == _types(tagged)


def test_text_positions_follow_the_text_matrix() -> None:
    page_pdf = _pages("libre-office-writer.pdf")[0]
    with pikepdf.open(io.BytesIO(page_pdf)) as pdf:
        content = interpret(pdf.pages[0])
    texts = [i for i in content.items if i.kind == "text"]
    assert texts
    for item in texts:
        x0, y0, x1, y1 = item.bbox
        assert 0 <= x0 < x1 <= content.width + 1
        assert 0 <= y0 < y1 <= content.height + 1
        assert item.font_size > 0


# --- Layout ------------------------------------------------------------------------------


def test_xy_cut_reads_columns_before_rows() -> None:
    # Two columns of two paragraphs each, aligned row by row, under a full-width title.
    boxes = [
        (300, 500, 500, 600),  # right top
        (50, 500, 250, 600),  # left top
        (50, 300, 250, 480),  # left bottom
        (300, 300, 500, 480),  # right bottom
        (50, 650, 500, 700),  # title
    ]
    assert xy_cut(boxes) == [4, 1, 2, 0, 3]
    assert xy_cut(boxes, rtl=True) == [4, 0, 3, 1, 2]


def test_heading_like_rejects_sentence_fragments() -> None:
    assert _heading_like("Background")
    assert _heading_like("1.2 Metrische Räume")
    assert not _heading_like("altitude disagree alert, and may affect")
    assert not _heading_like(
        "In addition to these four design changes, the FAA also proposes to"
    )


def test_three_column_page_reads_in_column_order(engine: InhouseEngine) -> None:
    pdf = _merge(engine, _tag(engine, _pages("federal-register-2020-17221.pdf")[:1]))
    types = _types(pdf)
    assert "Table" not in types
    assert types.count("L") >= 1


def test_tables_get_header_cells_with_scope(engine: InhouseEngine) -> None:
    pdf = _merge(engine, _tag(engine, _pages("nics-background-checks-2015-11.pdf")))
    elements = _walk(pdf.Root.StructTreeRoot.K)
    tables = [e for e in elements if str(e.S) == "/Table"]
    assert len(tables) == 1
    rows = [e for e in _walk(tables[0]) if str(e.S) == "/TR"]
    widths = {
        sum(int(c.A.get("/ColSpan", 1)) if "/A" in c else 1 for c in row.K)
        for row in rows
    }
    assert len(widths) == 1, "every row has the same number of columns"
    headers = [e for e in _walk(tables[0]) if str(e.S) == "/TH"]
    assert headers and all(str(h.A.Scope) in ("/Column", "/Row") for h in headers)


def test_scanned_page_is_one_figure_that_needs_ocr(engine: InhouseEngine) -> None:
    [page] = _tag(engine, _pages("c03-29.pdf"))
    assert page.ocr_required
    pdf = pikepdf.open(io.BytesIO(page.pdf))
    figures = [e for e in _walk(pdf.Root.StructTreeRoot.K) if str(e.S) == "/Figure"]
    assert len(figures) == 1 and "/Alt" in figures[0]


# --- Structure and merge -----------------------------------------------------------------


def test_heading_levels_follow_size_across_pages_and_never_skip() -> None:
    nodes = [
        Node("H3", [0], font_size=14.0),
        Node("H1", [1], font_size=24.0),
        Node("H1", [2], font_size=10.5),
        Node("P", [3]),
        Node("H1", [4], font_size=14.0),
    ]
    relevel_headings(nodes)
    assert [n.type for n in nodes] == ["H1", "H1", "H2", "P", "H2"]


def test_links_are_tagged_with_object_references(engine: InhouseEngine) -> None:
    pdf = _merge(engine, _tag(engine, _pages("pdflatex-outline.pdf")))
    links = [e for e in _walk(pdf.Root.StructTreeRoot.K) if str(e.S) == "/Link"]
    assert len(links) == 9
    nums = list(pdf.Root.StructTreeRoot.ParentTree.Nums)
    tree = {int(nums[i]): nums[i + 1] for i in range(0, len(nums), 2)}
    for link in links:
        objr = next(
            k
            for k in link.K
            if isinstance(k, pikepdf.Dictionary) and k.get("/Type") == "/OBJR"
        )
        annot = objr.Obj
        assert "/Contents" in annot
        assert tree[int(annot.StructParent)].objgen == link.objgen
    assert all(
        str(page.obj.get("/Tabs")) == "/S"
        for page in pdf.pages
        if "/Annots" in page.obj
    )


def test_merge_keeps_every_page_and_document_metadata(engine: InhouseEngine) -> None:
    tagged = _tag(engine, _pages("multicolumn.pdf"))
    pdf = _merge(engine, list(reversed(tagged)))
    assert len(pdf.pages) == 3
    assert str(pdf.Root.Lang) == "en"
    assert bool(pdf.Root.ViewerPreferences.DisplayDocTitle)
    with pdf.open_metadata() as meta:
        assert meta["pdfuaid:part"] == "1"
    assert "/MPAFontSize" not in str(pdf.Root.StructTreeRoot.K.K[0].keys())


def test_version_names_layout_and_advisor(tmp_path: Path) -> None:
    assert InhouseEngine(HeuristicLayout(), NoAdvisor()).version == "0.2.2+heuristic"
    assert (
        InhouseEngine(HeuristicLayout(), CannedAdvisor(tmp_path)).version
        == "0.2.2+heuristic.canned"
    )


# --- Advisor ---------------------------------------------------------------------------


def _layout() -> PageLayout:
    return PageLayout(
        regions=[
            Region("a", "P", (0, 700, 100, 720), text="Body"),
            Region("b", "P", (0, 750, 100, 770), text="Title"),
            Region("c", "P", (0, 10, 100, 20), text="Page 1"),
        ],
        provider="heuristic",
    )


def test_apply_answer_reorders_and_fixes_roles_without_dropping_regions() -> None:
    answer = AdvisorAnswer(
        order=["b", "a", "zzz"],
        roles=[RoleFix(id="b", role="H", level=1), RoleFix(id="c", role="Artifact")],
    )
    out = apply_answer(_layout(), answer)
    assert [r.id for r in out.regions] == ["b", "a", "c"]
    assert (out.regions[0].role, out.regions[0].level) == ("H", 1)
    assert out.regions[2].role == "Artifact"


def test_canned_advisor_reads_the_answer_for_this_page(tmp_path: Path) -> None:
    page = b"%PDF-1.7 page bytes"
    (tmp_path / f"{hashlib.sha256(page).hexdigest()}.json").write_text(
        json.dumps({"order": ["b", "a"], "roles": []})
    )
    advisor = CannedAdvisor(tmp_path)
    content = interpret_blank()
    assert [r.id for r in advisor.refine(page, content, _layout()).regions] == [
        "b",
        "a",
        "c",
    ]
    assert [r.id for r in advisor.refine(b"other", content, _layout()).regions] == [
        "a",
        "b",
        "c",
    ]


def interpret_blank() -> Any:
    from mpa_pipeline.engines.inhouse.content import PageContent

    return PageContent(instructions=[], items=[], width=100, height=800, origin=(0, 0))


def test_claude_advisor_sends_the_page_image_and_regions() -> None:
    seen: dict[str, Any] = {}

    def call(system: str, blocks: list[dict[str, Any]]) -> str:
        seen["system"], seen["blocks"] = system, blocks
        return json.dumps(
            {"order": ["b", "a", "c"], "roles": [{"id": "b", "role": "H", "level": 1}]}
        )

    page = _pages("libre-office-writer.pdf")[0]
    out = ClaudeAdvisor("claude-test", call).refine(page, interpret_blank(), _layout())
    assert seen["blocks"][0]["type"] == "image"
    assert seen["blocks"][0]["source"]["media_type"] == "image/png"
    regions = json.loads(seen["blocks"][1]["text"].split("\n", 1)[1])
    assert [r["id"] for r in regions] == ["a", "b", "c"]
    assert regions[1]["box"] == [0, 38, 1000, 62]  # top-left origin, 0-1000 grid
    assert out.regions[0].role == "H"


def test_claude_advisor_failure_keeps_the_layout() -> None:
    def call(system: str, blocks: list[dict[str, Any]]) -> str:
        raise RuntimeError("network down")

    page = _pages("libre-office-writer.pdf")[0]
    out = ClaudeAdvisor("claude-test", call).refine(page, interpret_blank(), _layout())
    assert [r.id for r in out.regions] == ["a", "b", "c"]


def test_region_summary_uses_text_and_heading_levels() -> None:
    layout = _layout()
    layout.regions[1].role, layout.regions[1].level = "H", 2
    summary = region_summary(interpret_blank(), layout)
    assert summary[1]["role"] == "H2" and summary[1]["text"] == "Title"


def test_advisor_and_layout_selection_from_env(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    monkeypatch.delenv("MPA_INHOUSE_ADVISOR", raising=False)
    assert advisor_from_env().name == "off"
    monkeypatch.setenv("MPA_INHOUSE_ADVISOR", "canned")
    with pytest.raises(EngineError):
        advisor_from_env()
    monkeypatch.setenv("MPA_INHOUSE_CANNED_DIR", str(tmp_path))
    assert advisor_from_env().name == "canned"
    monkeypatch.setenv("MPA_INHOUSE_ADVISOR", "psychic")
    with pytest.raises(EngineError):
        advisor_from_env()
    monkeypatch.setenv("MPA_INHOUSE_LAYOUT", "heuristic")
    assert layout_from_env().name == "heuristic"
    monkeypatch.setenv("MPA_INHOUSE_LAYOUT", "crystal-ball")
    with pytest.raises(EngineError):
        layout_from_env()
    # The default is hybrid where Docling is installed, else the heuristic.
    monkeypatch.delenv("MPA_INHOUSE_LAYOUT")
    try:
        import docling  # noqa: F401

        expected = "hybrid"
    except ImportError:
        expected = "heuristic"
    assert layout_from_env().name == expected
    if expected == "heuristic":
        monkeypatch.setenv("MPA_INHOUSE_LAYOUT", "hybrid")
        with pytest.raises(EngineError):
            layout_from_env()


# --- Docling mapping (docling-core only; the models are not needed) -------------------------


def test_docling_document_becomes_regions() -> None:
    doc_types = pytest.importorskip("docling_core.types.doc")
    from mpa_pipeline.engines.inhouse.content import PageContent
    from mpa_pipeline.engines.inhouse.layout_docling import layout_from_docling

    d = doc_types
    doc = d.DoclingDocument(name="t")
    doc.add_page(page_no=1, size=d.Size(width=612, height=792))

    def prov(left: float, top: float, right: float, bottom: float) -> Any:
        box = d.BoundingBox(
            l=left, t=top, r=right, b=bottom, coord_origin=d.CoordOrigin.TOPLEFT
        )
        return d.ProvenanceItem(page_no=1, bbox=box, charspan=(0, 1))

    doc.add_title("Title", prov=prov(72, 60, 300, 90))
    group = doc.add_list_group()
    doc.add_list_item("one", prov=prov(72, 100, 300, 110), parent=group)
    doc.add_list_item("two", prov=prov(72, 112, 300, 122), parent=group)
    cell = d.TableCell(
        start_row_offset_idx=0,
        end_row_offset_idx=1,
        start_col_offset_idx=0,
        end_col_offset_idx=1,
        text="h",
        column_header=True,
        bbox=d.BoundingBox(
            l=72, t=200, r=150, b=210, coord_origin=d.CoordOrigin.TOPLEFT
        ),
    )
    doc.add_table(
        d.TableData(num_rows=1, num_cols=1, table_cells=[cell]),
        prov=prov(72, 200, 300, 260),
    )
    doc.add_text(d.DocItemLabel.PAGE_FOOTER, "1", prov=prov(300, 770, 310, 780))

    layout = layout_from_docling(doc, PageContent([], [], 612, 792, (0, 0)))
    roles = [(r.role, r.level, r.group) for r in layout.regions]
    assert roles == [
        ("H", 1, None),
        ("LI", None, "l1"),
        ("LI", None, "l1"),
        ("Table", None, None),
        ("Artifact", None, None),
    ]
    assert layout.regions[0].bbox == (72.0, 702.0, 300.0, 732.0)
    assert layout.regions[3].cells[0].header


def test_pages_can_be_tagged_on_many_threads(engine: InhouseEngine) -> None:
    """The server tags and renders pages on threads; pdfium is not thread-safe."""
    from concurrent.futures import ThreadPoolExecutor

    from mpa_pipeline.engines.inhouse.advisor import render_png

    pages = _pages("federal-register-2020-17221.pdf")
    options = TagOptions(profile=Profile.PDF_UA1_STANDARD, page_number=1)
    alone = [engine.tag_page(p, None, options).struct_elements for p in pages]
    with ThreadPoolExecutor(max_workers=8) as pool:
        renders = [pool.submit(render_png, p, 800) for p in pages * 3]
        tagged = [pool.submit(engine.tag_page, p, None, options) for p in pages * 3]
        together = [t.result().struct_elements for t in tagged]
        assert all(r.result().startswith(b"\x89PNG") for r in renders)
    assert together == alone * 3


def _ocr_style_page() -> bytes:
    """A page image with an invisible text layer in a form XObject, as OCRmyPDF writes."""
    pdf = pikepdf.new()
    page = pdf.add_blank_page(page_size=(612, 792))
    image = pikepdf.Stream(pdf, bytes([200]) * 64)
    image.update(
        pikepdf.Dictionary(
            Type=pikepdf.Name.XObject,
            Subtype=pikepdf.Name.Image,
            Width=8,
            Height=8,
            ColorSpace=pikepdf.Name.DeviceGray,
            BitsPerComponent=8,
        )
    )
    font = pikepdf.Dictionary(
        Type=pikepdf.Name.Font,
        Subtype=pikepdf.Name.Type1,
        BaseFont=pikepdf.Name.Helvetica,
    )
    form = pikepdf.Stream(
        pdf, b"BT /F1 12 Tf 3 Tr 72 700 Td (Recognised words from the scan) Tj ET"
    )
    form.update(
        pikepdf.Dictionary(
            Type=pikepdf.Name.XObject,
            Subtype=pikepdf.Name.Form,
            BBox=[0, 0, 612, 792],
            Resources=pikepdf.Dictionary(Font=pikepdf.Dictionary(F1=font)),
        )
    )
    page.obj.Resources = pikepdf.Dictionary(
        XObject=pikepdf.Dictionary(
            Im0=pdf.make_indirect(image), Fm0=pdf.make_indirect(form)
        )
    )
    page.obj.Contents = pdf.make_stream(b"q 612 0 0 792 0 0 cm /Im0 Do Q /Fm0 Do")
    buffer = io.BytesIO()
    pdf.save(buffer)
    return buffer.getvalue()


def test_ocr_text_layer_in_a_form_is_tagged_as_text(engine: InhouseEngine) -> None:
    page = engine.tag_page(
        _ocr_style_page(),
        None,
        TagOptions(profile=Profile.PDF_UA1_STANDARD, page_number=1),
    )
    assert not page.ocr_required
    pdf = pikepdf.open(io.BytesIO(page.pdf))
    assert _types(pdf) == ["Document", "P"]
    ops = [
        (str(i.operator), list(i.operands))
        for i in pikepdf.parse_content_stream(pdf.pages[0])
        if str(i.operator) == "BDC"
    ]
    assert [str(o[1][0]) for o in ops] == ["/Artifact", "/P"]
