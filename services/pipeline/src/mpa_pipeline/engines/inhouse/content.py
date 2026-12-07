"""Read a page's content stream into positioned items, and write it back tagged.

``interpret`` walks the page's top-level content stream with a small graphics and
text state machine and returns one ``ContentItem`` per thing that paints: a text
show operator, an image, a path, a shading or a Form XObject, each with its
bounding box in page space. ``rewrite`` takes a decision per item (a marked
content id, an artifact, or nothing) and emits the stream again with
``BDC``/``BMC``/``EMC`` around the items, which is what ties page content to the
structure tree.

Widths come from the font dictionaries, so text boxes are close but not exact;
they are used to place text in layout regions, never to draw anything.
"""

from __future__ import annotations

import math
from collections.abc import Iterable, Sequence
from dataclasses import dataclass, field
from typing import Literal

import pikepdf
from pikepdf import Name, Operator

Matrix = tuple[float, float, float, float, float, float]
BBox = tuple[float, float, float, float]  # x0, y0, x1, y1 in page space

IDENTITY: Matrix = (1.0, 0.0, 0.0, 1.0, 0.0, 0.0)

TEXT_SHOW = {"Tj", "TJ", "'", '"'}
PATH_CONSTRUCT = {"m", "l", "c", "v", "y", "h", "re"}
PATH_PAINT = {"S", "s", "f", "F", "f*", "B", "B*", "b", "b*"}
PATH_END_NO_PAINT = {"n"}
CLIP = {"W", "W*"}
MARKED = {"BMC", "BDC", "EMC", "MP", "DP"}
INLINE_IMAGE = "INLINE IMAGE"

ItemKind = Literal["text", "image", "path", "shading", "form"]


def multiply(a: Matrix, b: Matrix) -> Matrix:
    """a x b in PDF's row-vector convention (apply a, then b)."""
    return (
        a[0] * b[0] + a[1] * b[2],
        a[0] * b[1] + a[1] * b[3],
        a[2] * b[0] + a[3] * b[2],
        a[2] * b[1] + a[3] * b[3],
        a[4] * b[0] + a[5] * b[2] + b[4],
        a[4] * b[1] + a[5] * b[3] + b[5],
    )


def apply(m: Matrix, x: float, y: float) -> tuple[float, float]:
    return (m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5])


def bbox_of(points: Iterable[tuple[float, float]]) -> BBox | None:
    xs: list[float] = []
    ys: list[float] = []
    for x, y in points:
        xs.append(x)
        ys.append(y)
    if not xs:
        return None
    return (min(xs), min(ys), max(xs), max(ys))


def union(boxes: Iterable[BBox]) -> BBox | None:
    items = list(boxes)
    if not items:
        return None
    return (
        min(b[0] for b in items),
        min(b[1] for b in items),
        max(b[2] for b in items),
        max(b[3] for b in items),
    )


def area(box: BBox) -> float:
    return max(0.0, box[2] - box[0]) * max(0.0, box[3] - box[1])


def center(box: BBox) -> tuple[float, float]:
    return ((box[0] + box[2]) / 2, (box[1] + box[3]) / 2)


def contains(box: BBox, point: tuple[float, float], slack: float = 0.0) -> bool:
    x, y = point
    return (
        box[0] - slack <= x <= box[2] + slack and box[1] - slack <= y <= box[3] + slack
    )


def overlap(a: BBox, b: BBox) -> float:
    """Area of the intersection."""
    w = min(a[2], b[2]) - max(a[0], b[0])
    h = min(a[3], b[3]) - max(a[1], b[1])
    return w * h if w > 0 and h > 0 else 0.0


def _num(value: object, default: float = 0.0) -> float:
    try:
        return float(value)  # type: ignore[arg-type]
    except (TypeError, ValueError):
        return default


def _form_text(xobject: pikepdf.Object) -> tuple[bool, bool]:
    """Whether a form XObject shows text, and whether all of it is invisible."""
    try:
        instructions = pikepdf.parse_content_stream(xobject)
    except (pikepdf.PdfError, TypeError, ValueError):
        return False, False
    shows = False
    visible_mode = True  # the text rendering mode starts at 0, visible
    any_visible = False
    for instruction in instructions:
        if isinstance(instruction, pikepdf.ContentStreamInlineImage):
            continue
        op = str(instruction.operator)
        if op == "Tr" and instruction.operands:
            visible_mode = int(_num(instruction.operands[0])) not in (3, 7)
        elif op in TEXT_SHOW:
            shows = True
            any_visible = any_visible or visible_mode
    return shows, shows and not any_visible


def _matrix(operands: Iterable[object]) -> Matrix:
    values = [_num(v) for v in list(operands)[:6]]
    while len(values) < 6:
        values.append(0.0)
    return (values[0], values[1], values[2], values[3], values[4], values[5])


@dataclass
class FontInfo:
    """What the interpreter needs from a font: code length and glyph widths."""

    two_byte: bool
    widths: dict[int, float]
    default_width: float
    scale: float  # glyph space to text space (1/1000, or Type 3's FontMatrix)
    bold: bool
    name: str

    def width(self, code: int) -> float:
        return self.widths.get(code, self.default_width) * self.scale

    def codes(self, data: bytes) -> list[int]:
        if self.two_byte:
            return [
                (data[i] << 8) | (data[i + 1] if i + 1 < len(data) else 0)
                for i in range(0, len(data), 2)
            ]
        return list(data)


def _font_info(font: pikepdf.Object | None) -> FontInfo:
    if font is None or not isinstance(font, pikepdf.Dictionary):
        return FontInfo(False, {}, 500.0, 0.001, False, "")
    subtype = str(font.get("/Subtype", ""))
    base = str(font.get("/BaseFont", ""))
    descriptor = font.get("/FontDescriptor")
    widths: dict[int, float] = {}
    default = 500.0
    scale = 0.001
    two_byte = False
    if subtype == "/Type0":
        two_byte = True
        descendants = font.get("/DescendantFonts")
        cid = descendants[0] if descendants is not None and len(descendants) else None
        if isinstance(cid, pikepdf.Dictionary):
            descriptor = cid.get("/FontDescriptor", descriptor)
            default = _num(cid.get("/DW"), 1000.0)
            w = cid.get("/W")
            if isinstance(w, pikepdf.Array):
                items = list(w)
                i = 0
                while i < len(items):
                    first = int(_num(items[i]))
                    nxt = items[i + 1] if i + 1 < len(items) else None
                    if isinstance(nxt, pikepdf.Array):
                        for offset, value in enumerate(nxt):
                            widths[first + offset] = _num(value)
                        i += 2
                    elif i + 2 < len(items):
                        last = int(_num(nxt))
                        run_width = _num(items[i + 2])
                        if last - first <= 65535:
                            for code in range(first, last + 1):
                                widths[code] = run_width
                        i += 3
                    else:
                        break
    else:
        first = int(_num(font.get("/FirstChar"), 0))
        w = font.get("/Widths")
        if isinstance(w, pikepdf.Array):
            for offset, value in enumerate(w):
                widths[first + offset] = _num(value)
        if subtype == "/Type3":
            fm = font.get("/FontMatrix")
            scale = abs(_num(fm[0], 0.001)) if isinstance(fm, pikepdf.Array) else 0.001
        if isinstance(descriptor, pikepdf.Dictionary):
            default = _num(descriptor.get("/MissingWidth"), 0.0) or (
                default if not widths else sum(widths.values()) / len(widths)
            )
    bold = "bold" in base.lower() or "black" in base.lower() or "heavy" in base.lower()
    if isinstance(descriptor, pikepdf.Dictionary):
        flags = int(_num(descriptor.get("/Flags"), 0))
        weight = _num(descriptor.get("/FontWeight"), 0)
        bold = bold or bool(flags & (1 << 18)) or weight >= 600
    return FontInfo(two_byte, widths, default, scale, bold, base.lstrip("/"))


@dataclass
class ContentItem:
    """One painting operation (or a text show) at top level of the page stream."""

    index: int
    kind: ItemKind
    start: int  # first instruction of the item (path construction, BT for nothing)
    end: int  # the painting instruction itself
    bbox: BBox
    font_size: float = 0.0
    bold: bool = False
    font: str = ""
    in_text_object: bool = False
    text: str = ""
    #: True for text drawn in rendering mode 3 (invisible), as OCR layers are.
    invisible: bool = False
    #: A form XObject that shows text of its own (OCRmyPDF puts its text layer in one).
    #: It is tagged as one block: its own content stream is shared and left unmarked.
    has_text: bool = False
    #: True for text whose baseline is not horizontal.
    rotated: bool = False


@dataclass
class PageContent:
    instructions: list[
        pikepdf.ContentStreamInstruction | pikepdf.ContentStreamInlineImage
    ]
    items: list[ContentItem]
    width: float
    height: float
    origin: tuple[float, float]
    #: Marked-content instructions removed from the input (old tags), by index.
    dropped: set[int] = field(default_factory=set)


@dataclass
class _GState:
    ctm: Matrix = IDENTITY
    font: FontInfo | None = None
    size: float = 0.0
    char_spacing: float = 0.0
    word_spacing: float = 0.0
    hscale: float = 1.0
    leading: float = 0.0
    rise: float = 0.0
    render: int = 0

    def copy(self) -> _GState:
        return _GState(**self.__dict__)


def _instructions(
    page: pikepdf.Page,
) -> list[pikepdf.ContentStreamInstruction | pikepdf.ContentStreamInlineImage]:
    try:
        return list(pikepdf.parse_content_stream(page))
    except pikepdf.PdfError:
        return []


def _old_marked_content(
    instructions: Sequence[
        pikepdf.ContentStreamInstruction | pikepdf.ContentStreamInlineImage
    ],
) -> set[int]:
    """Indexes of tagging operators to drop: every BMC/BDC/EMC except optional content.

    ``/OC`` sequences hide and show layers, so they and their EMC stay; everything
    else is an old tag that the new structure replaces.
    """
    drop: set[int] = set()
    stack: list[bool] = []  # True when the opener is kept
    for index, instruction in enumerate(instructions):
        if isinstance(instruction, pikepdf.ContentStreamInlineImage):
            continue
        op = str(instruction.operator)
        if op in ("BMC", "BDC"):
            tag = instruction.operands[0] if instruction.operands else None
            keep = op == "BDC" and str(tag) == "/OC"
            stack.append(keep)
            if not keep:
                drop.add(index)
        elif op == "EMC":
            keep = stack.pop() if stack else False
            if not keep:
                drop.add(index)
        elif op in ("MP", "DP"):
            drop.add(index)
    return drop


#: A TJ adjustment this wide (thousandths of an em) separates cells, not words.
SPLIT_TJ_AT = 1500


def _split_wide_tj(
    instructions: list[
        pikepdf.ContentStreamInstruction | pikepdf.ContentStreamInlineImage
    ],
) -> list[pikepdf.ContentStreamInstruction | pikepdf.ContentStreamInlineImage]:
    """Split each TJ at its wide gaps into several TJ operators.

    ``[(a) -3000 (b)] TJ`` paints exactly like ``[(a)] TJ [-3000 (b)] TJ``, since
    each TJ starts where the last one stopped; split, the table cells that
    LaTeX and others draw as one TJ become separate items that can be tagged
    separately.
    """
    out: list[pikepdf.ContentStreamInstruction | pikepdf.ContentStreamInlineImage] = []
    for instruction in instructions:
        if (
            isinstance(instruction, pikepdf.ContentStreamInlineImage)
            or str(instruction.operator) != "TJ"
            or not instruction.operands
            or not isinstance(instruction.operands[0], pikepdf.Array)
        ):
            out.append(instruction)
            continue
        parts: list[list[object]] = [[]]
        for piece in instruction.operands[0]:
            if (
                not isinstance(piece, pikepdf.String)
                and -_num(piece) >= SPLIT_TJ_AT
                and parts[-1]
            ):
                parts.append([])
            parts[-1].append(piece)
        if len(parts) == 1:
            out.append(instruction)
            continue
        for part in parts:
            out.append(
                pikepdf.ContentStreamInstruction([pikepdf.Array(part)], Operator("TJ"))
            )
    return out


def interpret(page: pikepdf.Page) -> PageContent:
    """Positioned items of the page's top-level content, in stream order."""
    instructions = _split_wide_tj(_instructions(page))
    dropped = _old_marked_content(instructions)
    box = page.obj.get("/CropBox", page.obj.get("/MediaBox"))
    mb = [_num(v) for v in box] if box is not None else [0, 0, 612, 792]
    width, height = abs(mb[2] - mb[0]), abs(mb[3] - mb[1])
    origin = (min(mb[0], mb[2]), min(mb[1], mb[3]))

    resources = page.obj.get("/Resources")
    fonts = (
        resources.get("/Font") if isinstance(resources, pikepdf.Dictionary) else None
    )
    xobjects = (
        resources.get("/XObject") if isinstance(resources, pikepdf.Dictionary) else None
    )
    font_cache: dict[str, FontInfo] = {}

    state = _GState()
    stack: list[_GState] = []
    tm: Matrix = IDENTITY
    tlm: Matrix = IDENTITY
    in_text = False
    path_start: int | None = None
    path_points: list[tuple[float, float]] = []
    items: list[ContentItem] = []

    def add(
        kind: ItemKind, start: int, end: int, bbox: BBox | None, **kw: object
    ) -> None:
        if bbox is None:
            return
        items.append(
            ContentItem(index=len(items), kind=kind, start=start, end=end, bbox=bbox, **kw)  # type: ignore[arg-type]
        )

    def show(index: int, ops: Iterable[object]) -> None:
        operands = list(ops)
        nonlocal tm
        font = state.font or _font_info(None)
        size = state.size
        th = state.hscale
        trm_base = multiply(tm, state.ctm)
        start_x: float | None = None
        end_x = 0.0
        x = 0.0
        pieces: list[object] = []
        if operands and isinstance(operands[0], pikepdf.Array):
            pieces = list(operands[0])
        elif operands:
            pieces = [operands[-1]]
        for piece in pieces:
            if isinstance(piece, pikepdf.String):
                if start_x is None and len(bytes(piece)):
                    start_x = x
                for code in font.codes(bytes(piece)):
                    w = font.width(code)
                    spacing = state.char_spacing
                    if not font.two_byte and code == 32:
                        spacing += state.word_spacing
                    x += (w * size + spacing) * th
                end_x = x
            else:
                x -= _num(piece) / 1000.0 * size * th
        if start_x is None:
            start_x = end_x = x
        rise = state.rise
        corners = [
            apply(trm_base, start_x, rise - 0.22 * size),
            apply(trm_base, end_x, rise - 0.22 * size),
            apply(trm_base, start_x, rise + 0.85 * size),
            apply(trm_base, end_x, rise + 0.85 * size),
        ]
        scale_y = math.hypot(trm_base[2], trm_base[3])
        add(
            "text",
            index,
            index,
            bbox_of(corners),
            font_size=abs(size * scale_y),
            bold=font.bold,
            font=font.name,
            in_text_object=True,
            invisible=state.render in (3, 7),
            rotated=abs(trm_base[1]) > 0.1 * abs(trm_base[0]) + 1e-9,
        )
        tm = multiply((1.0, 0.0, 0.0, 1.0, x, 0.0), tm)

    for index, instruction in enumerate(instructions):
        if isinstance(instruction, pikepdf.ContentStreamInlineImage):
            corners = [
                apply(state.ctm, cx, cy) for cx, cy in ((0, 0), (1, 0), (0, 1), (1, 1))
            ]
            add("image", index, index, bbox_of(corners))
            continue
        op = str(instruction.operator)
        ops = instruction.operands
        if op == "q":
            stack.append(state.copy())
        elif op == "Q":
            if stack:
                state = stack.pop()
        elif op == "cm":
            state.ctm = multiply(_matrix(ops), state.ctm)
        elif op == "BT":
            in_text = True
            tm = tlm = IDENTITY
        elif op == "ET":
            in_text = False
        elif op == "Tf" and len(ops) >= 2:
            key = str(ops[0])
            if key not in font_cache:
                font_obj = (
                    fonts.get(key) if isinstance(fonts, pikepdf.Dictionary) else None
                )
                font_cache[key] = _font_info(font_obj)
            state.font = font_cache[key]
            state.size = _num(ops[1])
        elif op == "Tc" and ops:
            state.char_spacing = _num(ops[0])
        elif op == "Tw" and ops:
            state.word_spacing = _num(ops[0])
        elif op == "Tz" and ops:
            state.hscale = _num(ops[0], 100.0) / 100.0
        elif op == "TL" and ops:
            state.leading = _num(ops[0])
        elif op == "Ts" and ops:
            state.rise = _num(ops[0])
        elif op == "Tr" and ops:
            state.render = int(_num(ops[0]))
        elif op in ("Td", "TD") and len(ops) >= 2:
            tx, ty = _num(ops[0]), _num(ops[1])
            if op == "TD":
                state.leading = -ty
            tlm = multiply((1.0, 0.0, 0.0, 1.0, tx, ty), tlm)
            tm = tlm
        elif op == "Tm" and len(ops) >= 6:
            tlm = tm = _matrix(ops)
        elif op == "T*":
            tlm = multiply((1.0, 0.0, 0.0, 1.0, 0.0, -state.leading), tlm)
            tm = tlm
        elif op in TEXT_SHOW:
            if not in_text:
                continue
            if op in ("'", '"'):
                if op == '"' and len(ops) >= 3:
                    state.word_spacing = _num(ops[0])
                    state.char_spacing = _num(ops[1])
                tlm = multiply((1.0, 0.0, 0.0, 1.0, 0.0, -state.leading), tlm)
                tm = tlm
            show(index, ops)
        elif op in PATH_CONSTRUCT:
            if path_start is None:
                path_start = index
            if op == "re" and len(ops) >= 4:
                x0, y0, w, h = (_num(v) for v in ops[:4])
                path_points.extend(
                    apply(state.ctm, px, py)
                    for px, py in (
                        (x0, y0),
                        (x0 + w, y0),
                        (x0, y0 + h),
                        (x0 + w, y0 + h),
                    )
                )
            elif op != "h":
                values = [_num(v) for v in ops]
                for j in range(0, len(values) - 1, 2):
                    path_points.append(apply(state.ctm, values[j], values[j + 1]))
        elif op in CLIP:
            continue
        elif op in PATH_PAINT or op in PATH_END_NO_PAINT:
            start = path_start if path_start is not None else index
            if op in PATH_PAINT:
                # A paint with no path still counts as content and must be marked.
                add("path", start, index, bbox_of(path_points) or (0.0, 0.0, 0.0, 0.0))
            path_start = None
            path_points = []
        elif op == "sh":
            # A shading fills the clip; approximate with the page.
            add(
                "shading",
                index,
                index,
                (origin[0], origin[1], origin[0] + width, origin[1] + height),
            )
        elif op == "Do" and ops:
            xobject = (
                xobjects.get(str(ops[0]))
                if isinstance(xobjects, pikepdf.Dictionary)
                else None
            )
            subtype = str(xobject.get("/Subtype", "")) if xobject is not None else ""
            if subtype == "/Image":
                corners = [
                    apply(state.ctm, cx, cy)
                    for cx, cy in ((0, 0), (1, 0), (0, 1), (1, 1))
                ]
                add("image", index, index, bbox_of(corners))
            elif subtype == "/Form" and xobject is not None:
                fm = xobject.get("/Matrix")
                form_m = (
                    _matrix(list(fm)) if isinstance(fm, pikepdf.Array) else IDENTITY
                )
                m = multiply(form_m, state.ctm)
                bb = xobject.get("/BBox")
                vals = (
                    [_num(v) for v in bb]
                    if isinstance(bb, pikepdf.Array)
                    else [0, 0, 0, 0]
                )
                corners = [
                    apply(m, vals[0], vals[1]),
                    apply(m, vals[2], vals[1]),
                    apply(m, vals[0], vals[3]),
                    apply(m, vals[2], vals[3]),
                ]
                has_text, invisible = _form_text(xobject)
                add(
                    "form",
                    index,
                    index,
                    bbox_of(corners),
                    has_text=has_text,
                    invisible=invisible,
                )
    return PageContent(
        instructions=instructions,
        items=items,
        width=width,
        height=height,
        origin=origin,
        dropped=dropped,
    )


# --- Writing ------------------------------------------------------------------------------

#: What to do with one item: tag it with this MCID under this structure type,
#: mark it as an artifact, or (None) leave it outside marked content.
Mark = tuple[Literal["mcid"], str, int] | tuple[Literal["artifact"], str] | None


def _open(mark: Mark) -> pikepdf.ContentStreamInstruction:
    assert mark is not None
    if mark[0] == "mcid":
        return pikepdf.ContentStreamInstruction(
            [Name("/" + mark[1].lstrip("/")), pikepdf.Dictionary(MCID=mark[2])],
            Operator("BDC"),
        )
    kind = mark[1]
    if kind:
        return pikepdf.ContentStreamInstruction(
            [Name.Artifact, pikepdf.Dictionary(Type=Name("/" + kind))], Operator("BDC")
        )
    return pikepdf.ContentStreamInstruction([Name.Artifact], Operator("BMC"))


def _close() -> pikepdf.ContentStreamInstruction:
    return pikepdf.ContentStreamInstruction([], Operator("EMC"))


def rewrite(content: PageContent, marks: Sequence[Mark]) -> bytes:
    """The page's content stream with each item wrapped in its marked content.

    Consecutive text items with the same mark inside one text object share one
    sequence; everything else is wrapped on its own, from its first path
    construction operator to its painting operator.
    """
    by_start: dict[int, ContentItem] = {}
    by_end: dict[int, ContentItem] = {}
    for item in content.items:
        by_start[item.start] = item
        by_end[item.end] = item
    out: list[pikepdf.ContentStreamInstruction | pikepdf.ContentStreamInlineImage] = []
    open_text: Mark = None  # the mark of the text sequence open inside BT
    for index, instruction in enumerate(content.instructions):
        if index in content.dropped:
            continue
        op = (
            INLINE_IMAGE
            if isinstance(instruction, pikepdf.ContentStreamInlineImage)
            else str(instruction.operator)
        )
        started = by_start.get(index)
        if started is not None and started.kind == "text":
            mark = marks[started.index]
            if mark != open_text:
                if open_text is not None:
                    out.append(_close())
                if mark is not None:
                    out.append(_open(mark))
                open_text = mark
            out.append(instruction)
            continue
        if op == "ET" and open_text is not None:
            out.append(_close())
            open_text = None
        if started is not None:
            mark = marks[started.index]
            if mark is not None:
                out.append(_open(mark))
            out.append(instruction)
            if started.end == index and mark is not None:
                out.append(_close())
            continue
        out.append(instruction)
        end_item = by_end.get(index)
        if (
            end_item is not None
            and end_item.start != index
            and marks[end_item.index] is not None
        ):
            out.append(_close())
    if open_text is not None:
        out.append(_close())
    return pikepdf.unparse_content_stream(out)
