"""Turn a page's layout into marked content and structure nodes.

Each region becomes one structure element (lists and tables become their small
trees), each content item gets a marked-content id under its region's element
or is marked as an artifact, and link and other annotations are attached to
the element they sit in.
"""

from __future__ import annotations

from collections import defaultdict
from collections.abc import Sequence
from typing import Any

import pikepdf
from pikepdf import Array, Dictionary, String

from mpa_pipeline.engines.inhouse.content import (
    BBox,
    ContentItem,
    Mark,
    PageContent,
    area,
    center,
    contains,
    overlap,
)
from mpa_pipeline.engines.inhouse.layout import Cell, PageLayout, Region
from mpa_pipeline.engines.inhouse.structure import AnnotRef, Node
from mpa_pipeline.pdfium_lock import PDFIUM

SCANNED_PAGE_ALT = "Scanned page; text not recognised"


def fill_text(page_pdf: bytes, content: PageContent) -> None:
    """Give each text item the characters pdfium places inside its box."""
    texts = [
        i
        for i in content.items
        if i.kind == "text" or (i.kind == "form" and i.has_text)
    ]
    if not texts:
        return
    import pypdfium2 as pdfium  # imported here: the engine module loads without it

    with PDFIUM:
        _fill_text(pdfium.PdfDocument(page_pdf), texts)


def _fill_text(doc: Any, texts: list[ContentItem]) -> None:
    try:
        textpage = doc[0].get_textpage()
        count = textpage.count_chars()
        full = textpage.get_text_range(0, count) if count else ""
        exact = len(full) == count
        buckets: dict[int, list[ContentItem]] = defaultdict(list)
        for item in texts:
            for band in range(int(item.bbox[1] // 20), int(item.bbox[3] // 20) + 1):
                buckets[band].append(item)
        pieces: dict[int, list[str]] = defaultdict(list)
        for index in range(count):
            ch = full[index] if exact else textpage.get_text_range(index, 1)
            if ch in "\r\n":
                continue
            box = textpage.get_charbox(index)
            point = ((box[0] + box[2]) / 2, (box[1] + box[3]) / 2)
            best: ContentItem | None = None
            for item in buckets.get(int(point[1] // 20), ()):
                if contains(item.bbox, point, slack=0.5) and (
                    best is None or area(item.bbox) < area(best.bbox)
                ):
                    best = item
            if best is not None:
                pieces[best.index].append(ch)
        for item in texts:
            item.text = "".join(pieces.get(item.index, ()))
    finally:
        doc.close()


def _region_for(point: tuple[float, float], regions: Sequence[Region]) -> Region | None:
    best: Region | None = None
    for region in regions:
        if contains(region.bbox, point, slack=1.0) and (
            best is None or area(region.bbox) < area(best.bbox)
        ):
            best = region
    return best


def assign_unplaced(content: PageContent, layout: PageLayout) -> None:
    """Items a layout provider did not claim go to the region they sit in.

    Text outside every region becomes a paragraph of its own (placed by
    position), so no text is ever lost; graphics outside regions stay artifacts.
    """
    claimed = {i for r in layout.regions for i in r.items} | {
        i for r in layout.regions for c in r.cells for i in c.items
    }
    orphans: list[ContentItem] = []
    for item in content.items:
        if item.index in claimed:
            continue
        region = _region_for(center(item.bbox), layout.regions)
        if item.kind == "text":
            if region is None:
                orphans.append(item)
                continue
            if region.role == "Table" and region.cells:
                cell = next(
                    (
                        c
                        for c in region.cells
                        if contains(c.bbox, center(item.bbox), 1.0)
                    ),
                    None,
                ) or _best_cell(item.bbox, region.cells)
                if cell is not None:
                    cell.items.append(item.index)
                    continue
            region.items.append(item.index)
        elif region is not None and region.role in ("Figure", "Artifact"):
            region.items.append(item.index)
    for item in orphans:
        layout.regions.append(
            Region(id=f"o{item.index}", role="P", bbox=item.bbox, items=[item.index])
        )


def build(
    content: PageContent,
    layout: PageLayout,
    annots: Sequence[pikepdf.Object],
) -> tuple[list[Node], list[Mark]]:
    """Structure nodes for the page and the mark of every content item."""
    marks: list[Mark] = [("artifact", "Layout")] * len(content.items)
    for item in content.items:
        if item.kind == "text" and not item.text.strip() and item.invisible:
            marks[item.index] = ("artifact", "Layout")
    mcid = 0
    nodes: list[Node] = []
    element_boxes: list[tuple[BBox, Node]] = []
    list_nodes: dict[str, Node] = {}

    def claim(items: Sequence[int], tag: str) -> list[int]:
        nonlocal mcid
        ids: list[int] = []
        for index in sorted(set(items)):
            item = content.items[index]
            if item.kind == "path" and tag not in ("Figure", "Formula"):
                continue  # rules and borders stay artifacts
            marks[index] = ("mcid", tag, mcid)
            ids.append(mcid)
            mcid += 1
        return ids

    for region in layout.regions:
        if region.role == "Artifact":
            for index in region.items:
                marks[index] = ("artifact", region.artifact)
            continue
        if region.role == "H":
            tag = f"H{region.level or 1}"
            ids = claim(region.items, tag)
            if ids:
                node = Node(tag, list(ids), font_size=region.font_size or None)
                nodes.append(node)
                element_boxes.append((region.bbox, node))
        elif region.role == "LI":
            ids = claim(region.items, "LBody")
            if not ids:
                continue
            body = Node("LBody", list(ids))
            item_node = Node("LI", [body])
            key = region.group or region.id
            if key not in list_nodes:
                list_nodes[key] = Node("L", [])
                nodes.append(list_nodes[key])
            list_nodes[key].kids.append(item_node)
            element_boxes.append((region.bbox, body))
        elif region.role == "Table" and region.cells:
            rows: dict[int, list[Node]] = defaultdict(list)
            for cell in complete_grid(region.cells):
                tag = "TH" if cell.header else "TD"
                ids = claim(cell.items, tag)
                attributes: dict[str, str] = {"O": "Table"}
                if cell.header:
                    attributes["Scope"] = (
                        "Row" if cell.col == 0 and cell.row > 0 else "Column"
                    )
                if cell.row_span > 1:
                    attributes["RowSpan"] = str(cell.row_span)
                if cell.col_span > 1:
                    attributes["ColSpan"] = str(cell.col_span)
                cell_node = Node(
                    tag,
                    list(ids),
                    attributes=attributes if len(attributes) > 1 else None,
                )
                rows[cell.row].append(cell_node)
                element_boxes.append((cell.bbox, cell_node))
            table = Node(
                "Table", [Node("TR", list(cells)) for _, cells in sorted(rows.items())]
            )
            leftover = claim(region.items, "P")
            nodes.append(table)
            if leftover:
                nodes.append(Node("P", list(leftover)))
        elif region.role in ("Figure", "Formula"):
            ids = claim(region.items, region.role)
            if not ids:
                continue
            alt = SCANNED_PAGE_ALT if layout.scanned else None
            node = Node(region.role, list(ids), alt=alt)
            nodes.append(node)
            element_boxes.append((region.bbox, node))
        else:
            tag = "P" if region.role == "Table" else region.role
            ids = claim(region.items, tag)
            if ids:
                node = Node(tag, list(ids))
                nodes.append(node)
                element_boxes.append((region.bbox, node))

    for index, annot in enumerate(annots):
        if not isinstance(annot, Dictionary):
            continue
        subtype = str(annot.get("/Subtype", ""))
        flags = int(annot.get("/F", 0))
        if subtype == "/Popup" or flags & 2:  # popups and hidden annotations are exempt
            continue
        rect = annot.get("/Rect")
        box: BBox | None = None
        if isinstance(rect, Array) and len(rect) == 4:
            x0, y0, x1, y1 = (float(v) for v in rect)
            box = (min(x0, x1), min(y0, y1), max(x0, x1), max(y0, y1))
        tag = {"/Link": "Link", "/Widget": "Form"}.get(subtype, "Annot")
        node = Node(tag, [AnnotRef(index)])
        if tag == "Link" and "/Contents" not in annot:
            annot.Contents = String(_link_text(annot, box, content))
        if tag == "Form":
            _describe_field(annot, box, content)
        host: Node | None = None
        if box is not None:
            best = 0.0
            for element_box, element in element_boxes:
                shared = overlap(element_box, box)
                if shared > best:
                    best, host = shared, element
        if host is not None and tag == "Link":
            host.kids.append(node)
        else:
            nodes.append(node)
    return nodes, marks


def _link_text(annot: pikepdf.Object, box: BBox | None, content: PageContent) -> str:
    """A description for a link: the text under it, else its target."""
    if box is not None:
        words = [
            item.text.strip()
            for item in content.items
            if item.kind == "text"
            and item.text.strip()
            and overlap(item.bbox, box) > 0.4 * area(item.bbox)
        ]
        text = " ".join(words).strip()
        if text:
            return text[:200]
    action = annot.get("/A")
    if isinstance(action, Dictionary) and "/URI" in action:
        return f"Link to {action.URI}"
    return "Link"


def _best_cell(box: BBox, cells: Sequence[Cell]) -> Cell | None:
    """The cell a text item overlaps most, for items whose centre misses every cell.

    Docling's cell boxes hug the text it saw, so a run of text that is a little
    wider or offset (and so centred in a gap) still lands in the right cell.
    """
    best, share = None, 0.0
    for cell in cells:
        shared = overlap(cell.bbox, box)
        if shared > share:
            best, share = cell, shared
    return best if best is not None and share >= 0.3 * area(box) else None


def complete_grid(cells: Sequence[Cell]) -> list[Cell]:
    """Cells in row order with every grid position covered exactly once.

    PDF/UA (veraPDF 7.2) needs each row to span the same number of columns.
    Layout providers leave out empty cells and can report two cells starting at
    one position; empty positions get an empty TD and duplicates are dropped.
    """
    taken: set[tuple[int, int]] = set()
    kept: list[Cell] = []
    for cell in sorted(cells, key=lambda c: (c.row, c.col)):
        if (cell.row, cell.col) in taken:
            continue
        span = {
            (r, c)
            for r in range(cell.row, cell.row + max(1, cell.row_span))
            for c in range(cell.col, cell.col + max(1, cell.col_span))
        }
        overlap_ = span & taken
        if overlap_:
            # Shrink a span that runs into a cell already placed.
            if any(r == cell.row for r, _ in overlap_):
                cols = min(c for r, c in overlap_ if r == cell.row) - cell.col
                cell.col_span = max(1, cols)
            below = [r for r, _ in overlap_ if r > cell.row]
            if below:
                cell.row_span = max(1, min(below) - cell.row)
            span = {
                (r, c)
                for r in range(cell.row, cell.row + cell.row_span)
                for c in range(cell.col, cell.col + cell.col_span)
            }
        taken |= span
        kept.append(cell)
    if not kept:
        return kept
    nrows = max(r for r, _ in taken) + 1
    ncols = max(c for _, c in taken) + 1
    for r in range(nrows):
        for c in range(ncols):
            if (r, c) not in taken:
                header = any(k.header for k in kept if k.row == r) and r == 0
                bbox = next((k.bbox for k in kept if k.row == r), kept[0].bbox)
                kept.append(Cell(row=r, col=c, bbox=bbox, header=header))
    return sorted(kept, key=lambda c: (c.row, c.col))


def _field_dict(annot: Dictionary) -> Dictionary | None:
    """The field a widget belongs to: itself when merged, else its parent."""
    if "/T" in annot:
        return annot
    parent = annot.get("/Parent")
    return parent if isinstance(parent, Dictionary) else None


def _describe_field(annot: Dictionary, box: BBox | None, content: PageContent) -> None:
    """Give a form field a TU (its accessible name) when it has none.

    PDF/UA 7.18.1 wants a TU or an Alt on the Form element. The name is the
    label printed next to the widget (left of a text box, right of a check box
    or radio button), else the field's own name.
    """
    field = _field_dict(annot)
    if field is None or "/TU" in field:
        return
    kind = str(annot.get("/FT", field.get("/FT", "")))
    flags = int(field.get("/Ff", 0))
    label = ""
    caption = annot.get("/MK", Dictionary()).get("/CA")
    if kind == "/Btn" and flags & (1 << 16) and caption is not None:
        label = str(caption).strip()  # a push button's own caption
    if not label and box is not None:
        label = _field_label(box, content, prefer_right=kind == "/Btn")
    if not label:
        label = str(field.get("/T", "")).replace("_", " ").strip()
    if label:
        field.TU = String(label[:200])


def _field_label(box: BBox, content: PageContent, prefer_right: bool) -> str:
    """The text printed beside or just above a widget."""
    x0, y0, x1, y1 = box
    mid = (y0 + y1) / 2
    inside: list[tuple[float, str]] = []
    left: list[tuple[float, str]] = []
    right: list[tuple[float, str]] = []
    above: list[tuple[float, str]] = []
    for item in content.items:
        text = item.text.strip() if item.kind == "text" else ""
        if not text:
            continue
        ix0, iy0, ix1, iy1 = item.bbox
        same_line = iy0 - 3 <= mid <= iy1 + 3
        if overlap(item.bbox, box) > 0.5 * area(item.bbox):
            inside.append((0.0, text))
        elif same_line and ix1 <= x0 + 2 and x0 - ix1 < 150:
            left.append((x0 - ix1, text))
        elif same_line and ix0 >= x1 - 2 and ix0 - x1 < 30:
            right.append((ix0 - x1, text))
        elif iy0 >= y1 - 2 and iy0 - y1 < 20 and ix0 < x1 and ix1 > x0:
            above.append((iy0 - y1, text))
    order = (
        (inside, right, left, above) if prefer_right else (inside, left, above, right)
    )
    for candidates in order:
        if candidates:
            return min(candidates)[1].rstrip(":").strip()
    return ""
