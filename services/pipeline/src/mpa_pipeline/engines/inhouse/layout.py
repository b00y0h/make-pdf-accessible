"""Layout regions for a page, and the built-in heuristic layout analyser.

A ``Region`` is a block of the page with a role (heading, paragraph, list item,
figure, table, artifact ...) and the content items that belong to it, listed in
reading order. Layout providers produce regions; ``tagger`` turns them into the
structure tree.

``HeuristicLayout`` needs no model: it groups text into lines and blocks from
their positions, orders blocks with a recursive XY cut (columns before rows),
and classifies blocks from font size, weight, position and leading markers. It
does not find tables; ``DoclingLayout`` (``layout_docling``) does.
"""

from __future__ import annotations

import re
import statistics
from collections.abc import Sequence
from dataclasses import dataclass, field
from typing import Literal, Protocol

from mpa_pipeline.engines.inhouse.content import (
    BBox,
    ContentItem,
    PageContent,
    area,
    union,
)

Role = Literal["H", "P", "LI", "Figure", "Table", "Caption", "Formula", "Artifact"]


@dataclass
class Cell:
    row: int
    col: int
    bbox: BBox
    header: bool = False
    row_span: int = 1
    col_span: int = 1
    items: list[int] = field(default_factory=list)


@dataclass
class Region:
    id: str
    role: Role
    bbox: BBox
    items: list[int] = field(default_factory=list)
    level: int | None = None  # headings: 1 (largest) to 6
    font_size: float = 0.0  # headings: kept so merge can re-level across pages
    text: str = ""
    cells: list[Cell] = field(default_factory=list)  # tables
    #: Consecutive list items with the same group share one ``L``.
    group: str | None = None
    #: Artifact subtype: Pagination, Layout or Background.
    artifact: str = "Layout"


@dataclass
class PageLayout:
    regions: list[Region]  # in reading order
    provider: str
    #: The page is a scan with no text layer: one figure, needs OCR.
    scanned: bool = False


class LayoutProvider(Protocol):
    @property
    def name(self) -> str: ...

    def analyse(self, page_pdf: bytes, content: PageContent) -> PageLayout: ...


# --- Lines and blocks ---------------------------------------------------------------------

_BULLET = re.compile(r"^\s*(?:[•◦▪●○–—∙·*-]|\(?\d{1,3}[.)]|\(?[a-zA-Z][.)])\s+")
_CAPTION = re.compile(
    r"^\s*(?:Figure|Fig\.|Table|Chart|Exhibit)\s*[0-9IVX]+", re.IGNORECASE
)


@dataclass
class _Line:
    items: list[ContentItem]
    bbox: BBox
    size: float
    bold: bool
    text: str


@dataclass
class _Block:
    lines: list[_Line]

    @property
    def bbox(self) -> BBox:
        box = union(line.bbox for line in self.lines)
        assert box is not None
        return box

    @property
    def items(self) -> list[ContentItem]:
        return [item for line in self.lines for item in line.items]

    @property
    def text(self) -> str:
        return " ".join(line.text for line in self.lines).strip()

    @property
    def size(self) -> float:
        sizes = [i.font_size for i in self.items for _ in range(max(1, len(i.text)))]
        return statistics.median(sizes) if sizes else 0.0

    @property
    def bold(self) -> bool:
        chars = [(len(i.text) or 1, i.bold) for i in self.items]
        total = sum(n for n, _ in chars)
        return total > 0 and sum(n for n, b in chars if b) / total >= 0.6


def gutters(
    items: Sequence[ContentItem], min_width: float = 3.0
) -> list[tuple[float, float]]:
    """Vertical white stripes between text columns, as (x0, x1).

    A stripe is a run of x positions that almost no text box covers (titles and
    estimation errors may cross it) with text on both sides.
    """
    texts = [i for i in items if i.kind == "text" and i.text.strip()]
    if len(texts) < 20:
        return []
    left = int(min(i.bbox[0] for i in texts))
    right = int(max(i.bbox[2] for i in texts)) + 1
    cover = [0] * (right - left + 1)
    for item in texts:
        for x in range(int(item.bbox[0]) - left, int(item.bbox[2]) - left):
            cover[x] += 1
    peak = max(cover) or 1
    limit = max(1, int(0.04 * peak))
    found: list[tuple[float, float]] = []
    start: int | None = None
    for x, value in enumerate(cover):
        if value <= limit:
            if start is None:
                start = x
        elif start is not None:
            if x - start >= min_width and start > 0:
                found.append((left + start, left + x))
            start = None
    return found


def _crosses(gaps: Sequence[tuple[float, float]], a: float, b: float) -> bool:
    lo, hi = min(a, b), max(a, b)
    return any(lo - 1 <= (g0 + g1) / 2 <= hi + 1 for g0, g1 in gaps)


def _lines(
    items: Sequence[ContentItem], gaps: Sequence[tuple[float, float]] = ()
) -> list[_Line]:
    """Text items grouped into lines: same baseline band, small horizontal gaps."""
    ordered = sorted(items, key=lambda i: (-round(i.bbox[1], 1), i.bbox[0]))
    lines: list[list[ContentItem]] = []
    for item in ordered:
        placed = False
        height = item.bbox[3] - item.bbox[1]
        for line in reversed(lines[-6:]):
            last = line[-1]
            lh = last.bbox[3] - last.bbox[1]
            overlap = min(item.bbox[3], last.bbox[3]) - max(item.bbox[1], last.bbox[1])
            if overlap < 0.5 * min(height, lh):
                continue
            right = max(i.bbox[2] for i in line)
            left = min(i.bbox[0] for i in line)
            size = max(item.font_size, last.font_size, 1.0)
            gap = item.bbox[0] - right
            if item.bbox[0] >= right and _crosses(gaps, right, item.bbox[0]):
                continue
            if item.bbox[2] <= left and _crosses(gaps, item.bbox[2], left):
                continue
            if -size <= gap <= 0.9 * size or (
                item.bbox[0] < left and left - item.bbox[2] <= 0.9 * size
            ):
                line.append(item)
                line.sort(key=lambda i: i.bbox[0])
                placed = True
                break
        if not placed:
            lines.append([item])
    result: list[_Line] = []
    for line in lines:
        box = union(i.bbox for i in line)
        assert box is not None
        sizes = [i.font_size for i in line]
        chars = sum(len(i.text) or 1 for i in line)
        bold_chars = sum(len(i.text) or 1 for i in line if i.bold)
        result.append(
            _Line(
                items=line,
                bbox=box,
                size=statistics.median(sizes),
                bold=bold_chars / chars >= 0.6,
                text="".join(i.text for i in line).strip(),
            )
        )
    result.sort(key=lambda ln: (-ln.bbox[3], ln.bbox[0]))
    return result


def _blocks(lines: Sequence[_Line]) -> list[_Block]:
    """Lines stacked closely, overlapping horizontally and in the same style."""
    blocks: list[_Block] = []
    for line in lines:
        target = None
        for block in reversed(blocks[-12:]):
            last = block.lines[-1]
            size = max(line.size, last.size, 1.0)
            gap = last.bbox[1] - line.bbox[3]
            if not -0.3 * size <= gap <= 0.9 * size:
                continue
            h_overlap = min(line.bbox[2], last.bbox[2]) - max(
                line.bbox[0], last.bbox[0]
            )
            if h_overlap <= 0.3 * min(
                line.bbox[2] - line.bbox[0], last.bbox[2] - last.bbox[0]
            ):
                continue
            if not 0.85 <= line.size / max(last.size, 0.1) <= 1.18:
                continue
            if line.bold != last.bold and (len(last.text) < 90 or len(line.text) < 90):
                continue
            if _BULLET.match(line.text):
                continue
            block_left = min(ln.bbox[0] for ln in block.lines)
            if line.bbox[0] - block_left >= 0.6 * size and len(block.lines) >= 2:
                continue  # an indented first line starts a new paragraph
            target = block
            break
        if target is None:
            blocks.append(_Block(lines=[line]))
        else:
            target.lines.append(line)
    return blocks


# --- Tables ---------------------------------------------------------------------------------

_NUMERIC = re.compile(r"^[\s$%(),.+\-\u2013\u2212\d]+$")


def _rows(lines: Sequence[_Line]) -> list[list[_Line]]:
    """Lines side by side on the same baseline band, top to bottom, each sorted by x."""
    rows: list[list[_Line]] = []
    for line in sorted(lines, key=lambda ln: -ln.bbox[3]):
        h = line.bbox[3] - line.bbox[1]
        if rows:
            last = rows[-1]
            top = min(ln.bbox[3] for ln in last)
            bottom = max(ln.bbox[1] for ln in last)
            shared = min(line.bbox[3], top) - max(line.bbox[1], bottom)
            if shared >= 0.5 * min(h, top - bottom):
                last.append(line)
                continue
        rows.append([line])
    for row in rows:
        row.sort(key=lambda ln: ln.bbox[0])
    return rows


def _tabular(row: Sequence[_Line]) -> bool:
    if len(row) < 3:
        return False
    words = sum(len(ln.text.split()) for ln in row) / len(row)
    numeric = sum(1 for ln in row if _NUMERIC.match(ln.text)) / len(row)
    return words <= 3 or numeric >= 0.4


def _columns(segments: Sequence[_Line]) -> list[tuple[float, float]]:
    spans = sorted((ln.bbox[0], ln.bbox[2]) for ln in segments)
    merged: list[list[float]] = []
    for lo, hi in spans:
        if merged and lo <= merged[-1][1] + 1.0:
            merged[-1][1] = max(merged[-1][1], hi)
        else:
            merged.append([lo, hi])
    return [(lo, hi) for lo, hi in merged]


def find_tables(lines: Sequence[_Line]) -> tuple[list[Region], set[int]]:
    """Grids of short, aligned text: rows with three or more cells, three or more rows.

    Ruled and borderless tables both qualify; header rows are the lines just
    above the grid inside its width. Returns the tables and the ids of the lines
    they used.
    """
    rows = _rows(lines)
    tables: list[Region] = []
    used: set[int] = set()
    i = 0
    while i < len(rows):
        if not _tabular(rows[i]):
            i += 1
            continue
        j = i + 1
        height = statistics.median(ln.bbox[3] - ln.bbox[1] for ln in rows[i])
        while j < len(rows) and _tabular(rows[j]):
            gap = min(ln.bbox[1] for ln in rows[j - 1]) - max(
                ln.bbox[3] for ln in rows[j]
            )
            if gap > 3 * height:
                break
            j += 1
        body = rows[i:j]
        if len(body) < 3:
            i = j
            continue
        most = max(len(row) for row in body)
        columns = _columns([ln for row in body if len(row) == most for ln in row])
        if len(columns) < 3:
            i = j
            continue
        left, right = columns[0][0], columns[-1][1]
        header: list[list[_Line]] = []
        k = i - 1
        while k >= 0 and i - k <= 3:
            row = rows[k]
            gap = min(ln.bbox[1] for ln in row) - max(ln.bbox[3] for ln in rows[k + 1])
            if (
                gap > 1.5 * height
                or len(row) < 2
                or any(ln.bbox[0] < left - 2 or ln.bbox[2] > right + 2 for ln in row)
            ):
                break
            header.insert(0, row)
            k -= 1
        centers = [(lo + hi) / 2 for lo, hi in columns]

        def span_of(line: _Line, centers: list[float] = centers) -> tuple[int, int]:
            inside = [
                n
                for n, c in enumerate(centers)
                if line.bbox[0] - 2 <= c <= line.bbox[2] + 2
            ]
            if inside:
                return inside[0], len(inside)
            mid = (line.bbox[0] + line.bbox[2]) / 2
            return min(range(len(centers)), key=lambda n: abs(centers[n] - mid)), 1

        grid: list[list[_Line]] = header + body
        header_rows = len(header)
        while header_rows < len(grid) - 2 and not any(
            _NUMERIC.match(ln.text) for ln in grid[header_rows]
        ):
            header_rows += 1
            if header_rows - len(header) >= 2:
                break
        data_rows = grid[header_rows:]
        first_col = [row[0] for row in data_rows if row and span_of(row[0])[0] == 0]
        rest = [ln for row in data_rows for ln in row[1:]]
        row_headers = (
            len(first_col) >= 0.8 * len(data_rows)
            and not any(_NUMERIC.match(ln.text) for ln in first_col)
            and sum(1 for ln in rest if _NUMERIC.match(ln.text))
            >= 0.6 * max(len(rest), 1)
        )
        cells: list[Cell] = []
        for r, row in enumerate(grid):
            by_col: dict[int, tuple[int, list[_Line]]] = {}
            for line in row:
                col, span = span_of(line)
                prev = by_col.get(col)
                by_col[col] = (
                    max(span, prev[0]) if prev else span,
                    (prev[1] if prev else []) + [line],
                )
                used.add(id(line))
            row_box = (
                left,
                min(ln.bbox[1] for ln in row),
                right,
                max(ln.bbox[3] for ln in row),
            )
            c = 0
            while c < len(columns):
                span, members = by_col.get(c, (1, []))
                span = min(span, len(columns) - c)
                for inner in range(
                    c + 1, c + span
                ):  # text inside a spanning cell joins it
                    members = members + by_col.get(inner, (1, []))[1]
                box = union(ln.bbox for ln in members) or (
                    columns[c][0],
                    row_box[1],
                    columns[c][1],
                    row_box[3],
                )
                is_header = r < header_rows or (c == 0 and row_headers)
                cells.append(
                    Cell(
                        row=r,
                        col=c,
                        bbox=box,
                        header=is_header,
                        col_span=span,
                        items=[it.index for ln in members for it in ln.items],
                    )
                )
                c += span
        table_box = union(c.bbox for c in cells)
        assert table_box is not None
        tables.append(
            Region(id=f"t{len(tables)}", role="Table", bbox=table_box, cells=cells)
        )
        i = j
    return tables, used


# --- Reading order --------------------------------------------------------------------------


def _gaps(spans: Sequence[tuple[float, float]], min_gap: float) -> list[float]:
    """Cut positions in the empty stretches between 1-D spans."""
    cuts: list[float] = []
    ordered = sorted(spans)
    reach = ordered[0][1]
    for lo, hi in ordered[1:]:
        if lo - reach >= min_gap:
            cuts.append((reach + lo) / 2)
        reach = max(reach, hi)
    return cuts


def xy_cut(
    boxes: Sequence[BBox], min_col_gap: float = 3.0, rtl: bool = False
) -> list[int]:
    """Indexes of ``boxes`` in reading order.

    Columns first: if a vertical gutter separates every box, read the columns in
    turn. If only wide boxes (titles, full-width figures) cross the gutters, they
    split the page into sections that are read top to bottom, each by columns.
    Otherwise cut into horizontal bands at the empty rows and recurse.
    """

    def columns(indexes: list[int]) -> list[list[int]] | None:
        cols = _gaps([(boxes[i][0], boxes[i][2]) for i in indexes], min_col_gap)
        if not cols:
            return None
        groups: list[list[int]] = [[] for _ in range(len(cols) + 1)]
        for i in indexes:
            mid = (boxes[i][0] + boxes[i][2]) / 2
            groups[sum(1 for c in cols if mid > c)].append(i)
        groups = [g for g in groups if g]
        if len(groups) < 2:
            return None
        if rtl:
            groups.reverse()
        return groups

    def order(indexes: list[int]) -> list[int]:
        if len(indexes) <= 1:
            return indexes
        groups = columns(indexes)
        if groups:
            return [j for g in groups for j in order(g)]
        left = min(boxes[i][0] for i in indexes)
        right = max(boxes[i][2] for i in indexes)
        width = max(right - left, 1.0)
        wide = [i for i in indexes if boxes[i][2] - boxes[i][0] > 0.55 * width]
        narrow = [i for i in indexes if i not in wide]
        if wide and len(narrow) >= 2 and columns(narrow):
            # Sections between the wide boxes, each read by columns.
            wide.sort(key=lambda i: -boxes[i][3])
            result: list[int] = []
            remaining = narrow
            for w in wide:
                cut = (boxes[w][1] + boxes[w][3]) / 2
                above = [i for i in remaining if (boxes[i][1] + boxes[i][3]) / 2 > cut]
                remaining = [i for i in remaining if i not in above]
                result.extend(order(above))
                result.append(w)
            result.extend(order(remaining))
            return result
        rows = _gaps([(-boxes[i][3], -boxes[i][1]) for i in indexes], 0.5)
        if rows:
            bands: list[list[int]] = [[] for _ in range(len(rows) + 1)]
            for i in indexes:
                mid = -(boxes[i][1] + boxes[i][3]) / 2
                bands[sum(1 for r in rows if mid > r)].append(i)
            bands = [b for b in bands if b]
            if len(bands) > 1:
                return [j for b in bands for j in order(b)]
        return sorted(
            indexes, key=lambda i: (-boxes[i][3], boxes[i][0] * (-1 if rtl else 1))
        )

    return order(list(range(len(boxes))))


# --- Classification -------------------------------------------------------------------------


def body_size(items: Sequence[ContentItem]) -> float:
    """The most common font size, weighted by characters."""
    weights: dict[float, int] = {}
    for item in items:
        if item.kind == "text":
            key = round(item.font_size * 2) / 2
            weights[key] = weights.get(key, 0) + max(1, len(item.text))
    if not weights:
        return 10.0
    return max(weights.items(), key=lambda kv: kv[1])[0]


_TRAILING = {
    "a",
    "an",
    "and",
    "as",
    "at",
    "by",
    "for",
    "from",
    "in",
    "is",
    "of",
    "on",
    "or",
    "that",
    "the",
    "to",
    "which",
    "with",
}


def _heading_like(text: str) -> bool:
    """Not a fragment of running text: starts with no lowercase letter, ends on no joiner."""
    stripped = text.strip()
    first = next((ch for ch in stripped if ch.isalpha()), "")
    if not stripped or first.islower():
        return False
    words = stripped.rstrip(".:").split()
    return (
        not stripped.endswith((",", "-", "\u2013"))
        and words[-1].lower() not in _TRAILING
    )


class HeuristicLayout:
    """Layout from text positions and font metrics alone; no model, no network."""

    NAME = "heuristic"

    @property
    def name(self) -> str:
        return self.NAME

    def analyse(self, page_pdf: bytes, content: PageContent) -> PageLayout:
        return heuristic_layout(content)


def _is_rtl(text: str) -> bool:
    rtl = sum(1 for ch in text if "֐" <= ch <= "ࣿ" or "יִ" <= ch <= "ﻼ")
    letters = sum(1 for ch in text if ch.isalpha())
    return letters > 0 and rtl / letters > 0.5


def heuristic_layout(content: PageContent) -> PageLayout:
    page_box: BBox = (
        content.origin[0],
        content.origin[1],
        content.origin[0] + content.width,
        content.origin[1] + content.height,
    )
    page_area = max(area(page_box), 1.0)
    texts = [i for i in content.items if i.kind == "text" and i.text.strip()]
    visible = [i for i in texts if not i.invisible]
    # Text inside a form XObject (an OCR text layer, a stamped form) is one block.
    text_forms = [
        i for i in content.items if i.kind == "form" and i.has_text and i.text.strip()
    ]
    images = [
        i
        for i in content.items
        if i.kind in ("image", "form") and not (i.kind == "form" and i.has_text)
    ]
    regions: list[Region] = []

    # A scan: images cover the page and there is no text layer at all.
    image_cover = sum(area(i.bbox) for i in images) / page_area
    if not texts and not text_forms and image_cover >= 0.5:
        box = union(i.bbox for i in images) or page_box
        return PageLayout(
            regions=[
                Region(
                    id="r0", role="Figure", bbox=box, items=[i.index for i in images]
                )
            ],
            provider=HeuristicLayout.NAME,
            scanned=True,
        )
    ocr_layer = (
        bool(texts or text_forms)
        and not visible
        and all(f.invisible for f in text_forms)
        and image_cover >= 0.5
    )

    # Figures: images big enough to mean something. Text over a figure is its label.
    figures: list[Region] = []
    if not ocr_layer:
        for item in images:
            w, h = item.bbox[2] - item.bbox[0], item.bbox[3] - item.bbox[1]
            if area(item.bbox) / page_area >= 0.01 and min(w, h) >= 24:
                figures.append(
                    Region(
                        id=f"f{len(figures)}",
                        role="Figure",
                        bbox=item.bbox,
                        items=[item.index],
                    )
                )

    def inside_figure(item: ContentItem) -> Region | None:
        cx, cy = (item.bbox[0] + item.bbox[2]) / 2, (item.bbox[1] + item.bbox[3]) / 2
        for fig in figures:
            if fig.bbox[0] <= cx <= fig.bbox[2] and fig.bbox[1] <= cy <= fig.bbox[3]:
                return fig
        return None

    flow: list[ContentItem] = []
    sideways: list[ContentItem] = []
    for item in texts:
        fig = inside_figure(item)
        if fig is not None:
            fig.items.append(item.index)
        elif item.rotated:
            sideways.append(item)
        else:
            flow.append(item)

    lines = _lines(flow, gutters(flow))
    tables, used = find_tables(lines)
    blocks = _blocks([ln for ln in lines if id(ln) not in used])
    body = body_size(flow)
    rtl = _is_rtl("".join(i.text for i in flow))
    top_band = page_box[3] - 0.07 * content.height
    bottom_band = page_box[1] + 0.07 * content.height

    candidates: list[Region] = list(figures) + tables
    for n, block in enumerate(blocks):
        text = block.text
        box = block.bbox
        size = block.size
        role: Role = "P"
        artifact = "Layout"
        nlines = len(block.lines)
        if (
            (box[1] >= top_band or box[3] <= bottom_band)
            and nlines <= 2
            and len(text) <= 160
        ):
            role, artifact = "Artifact", "Pagination"
        elif (
            box[1] >= page_box[3] - 0.12 * content.height
            or box[3] <= page_box[1] + 0.2 * content.height
        ) and re.fullmatch(
            r"\s*(?:page\s*)?\d{1,4}\s*(?:of\s*\d+)?\s*", text, re.IGNORECASE
        ):
            role, artifact = "Artifact", "Pagination"
        elif (
            size >= 1.15 * body
            and nlines <= 3
            and len(text) <= 200
            and _heading_like(text)
        ):
            role = "H"
        elif (
            _heading_like(text)
            and block.bold
            and nlines <= 2
            and len(text) <= 120
            and not text.rstrip().endswith((".", ",", ";", ":"))
            and size >= 0.95 * body
        ):
            role = "H"
        elif _CAPTION.match(text):
            role = "Caption"
        elif _BULLET.match(text):
            role = "LI"
        candidates.append(
            Region(
                id=f"b{n}",
                role=role,
                bbox=box,
                items=[i.index for i in sorted(block.items, key=lambda i: i.index)],
                font_size=size if role == "H" else 0.0,
                text=text,
                artifact=artifact,
            )
        )

    # Rotated text in the margins is a printer's slug or a running head.
    for item in sideways:
        b = item.bbox
        margin = (
            b[2] <= page_box[0] + 0.1 * content.width
            or b[0] >= page_box[2] - 0.1 * content.width
            or b[3] <= page_box[1] + 0.1 * content.height
            or b[1] >= page_box[3] - 0.1 * content.height
        )
        candidates.append(
            Region(
                id=f"s{item.index}",
                role="Artifact" if margin else "P",
                bbox=b,
                items=[item.index],
                text=item.text,
                artifact="Pagination",
            )
        )

    for item in text_forms:
        candidates.append(
            Region(
                id=f"x{item.index}",
                role="P",
                bbox=item.bbox,
                items=[item.index],
                text=item.text,
            )
        )

    if ocr_layer:
        for item in images:
            candidates.append(
                Region(
                    id=f"bg{item.index}",
                    role="Artifact",
                    bbox=item.bbox,
                    items=[item.index],
                    artifact="Background",
                )
            )

    # Heading levels on this page by size rank; merge re-levels across the document.
    sizes = sorted(
        {round(r.font_size, 1) for r in candidates if r.role == "H"}, reverse=True
    )
    for region in candidates:
        if region.role == "H":
            region.level = min(6, sizes.index(round(region.font_size, 1)) + 1)

    content_regions = [r for r in candidates if r.role != "Artifact"]
    artifacts = [r for r in candidates if r.role == "Artifact"]
    ordered = [
        content_regions[i] for i in xy_cut([r.bbox for r in content_regions], rtl=rtl)
    ]

    # Consecutive list items form one list.
    group = 0
    previous: Region | None = None
    for region in ordered:
        if region.role == "LI":
            if previous is None or previous.role != "LI":
                group += 1
            region.group = f"l{group}"
        previous = region
    regions = ordered + artifacts
    return PageLayout(regions=regions, provider=HeuristicLayout.NAME)
