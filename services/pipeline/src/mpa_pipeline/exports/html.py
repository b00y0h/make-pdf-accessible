"""The HTML-first export (ADR-0005, Pipeline Spec 8): accessible HTML from a tagged PDF.

The builder reads the structure tree that the tagging step wrote (any engine's: it
needs only standard structure types and marked-content ids), takes each element's
text from the marked content it owns, and writes one semantic HTML document:

- headings are re-levelled so the first is ``h1`` and no level is skipped;
- tables keep their caption, header rows and ``scope`` from the ``/Scope`` attribute;
- lists become ``ul`` (``ol`` for numbered ``/ListNumbering``), labels are dropped
  when the list type already draws them;
- figures keep their alternative text, and figures without it are left out, as the
  tagger marks those as decorative; a figure's picture is cropped from a rendering
  of its page (the area its marked content paints, else its ``/BBox`` attribute) and
  embedded as a ``data:`` image, so the page stands alone under a CSP that allows
  only ``img-src data:``;
- links take their address from the annotation the ``Link`` element refers to;
- ``lang`` comes from the catalog's ``/Lang`` and the title from the metadata.

Its version, ``HTML_BUILDER_VERSION``, is part of the recipe for ``html_first`` jobs
(``mpa_pipeline.recipe``), so a builder change re-renders cached results.
"""

from __future__ import annotations

import base64
import ctypes
import html
import io
import re
from collections.abc import Iterable, Sequence
from dataclasses import dataclass, field

import pikepdf
import pypdfium2 as pdfium
import pypdfium2.raw as pdfium_c
from pikepdf import Array, Dictionary, Pdf

from mpa_pipeline.pdfium_lock import PDFIUM

#: Recipe component for html_first; bump it whenever the output can change.
HTML_BUILDER_VERSION = "1.1.0"

#: Structure types that group blocks and add nothing of their own.
_GROUPING = {"Document", "Part", "Div", "NonStruct", "Private", "Art", "Sect"}
_BLOCK = {
    "P": "p",
    "BlockQuote": "blockquote",
    "Code": "pre",
    "Note": "aside",
    "Index": "nav",
    "TOC": "nav",
}
_INLINE = {
    "Span": "span",
    "Quote": "q",
    "Em": "em",
    "Strong": "strong",
    "Sub": "sub",
    "Reference": "span",
    "BibEntry": "span",
}
_NUMBERED = {"Decimal", "UpperRoman", "LowerRoman", "UpperAlpha", "LowerAlpha"}

Box = tuple[float, float, float, float]  # left, bottom, right, top in PDF points

#: Long edge of an embedded figure, in pixels, and the most it is scaled up.
MAX_FIGURE_PX = 1200
MAX_FIGURE_SCALE = 2.0
#: Embedded pictures stop at this many bytes in all; later figures keep only their
#: text alternative (``role="img"``), so a picture-heavy file still makes a page.
MAX_IMAGE_BYTES = 8 * 1024 * 1024
#: A PNG over this size is tried as JPEG too, and the smaller one is kept.
_PNG_SOFT_LIMIT = 150 * 1024
#: Areas smaller than this (in points, either side) are not worth a picture.
_MIN_FIGURE_PT = 4.0


@dataclass
class Element:
    """A structure element with its text resolved: kids are elements or text runs."""

    type: str
    kids: list[Element | str] = field(default_factory=list)
    alt: str | None = None
    actual_text: str | None = None
    lang: str | None = None
    attributes: dict[str, str] = field(default_factory=dict)
    href: str | None = None
    #: Marked content the element itself owns, as (page index, MCID).
    marks: list[tuple[int, int]] = field(default_factory=list)
    #: The ``/BBox`` attribute and the page it is on, when the element has one.
    bbox: tuple[int, Box] | None = None

    def text(self) -> str:
        if self.actual_text is not None:
            return self.actual_text
        parts = [k if isinstance(k, str) else k.text() for k in self.kids]
        return _squash(" ".join(p for p in parts if p))


@dataclass
class HtmlExport:
    html: str
    builder_version: str
    title: str
    lang: str
    headings: int
    tables: int
    figures: int
    links: int
    #: Figures dropped because they had no alternative text.
    figures_without_alt: int
    #: Figures shown with an embedded picture (the rest of ``figures`` carry only
    #: their text alternative: no area found, or the image budget ran out).
    figures_with_image: int = 0


def _squash(text: str) -> str:
    return re.sub(r"\s+", " ", text).strip()


def _text_by_mcid(data: bytes) -> list[dict[int, str]]:
    """Per page, the text each marked-content id paints, in content order."""
    return _scan(data)[0]


def _scan(data: bytes) -> tuple[list[dict[int, str]], list[dict[int, Box]]]:
    """Per page, the text each marked-content id paints and the area it covers.

    pdfium decodes the fonts (ToUnicode, encodings) and reports each text object's
    marked-content id; runs on one line with no gap between them are joined without
    a space, as a word split across text objects is. Areas are the union of the
    bounds of the page's top-level objects (text, paths, images, forms) by id.
    """
    with PDFIUM:
        doc = pdfium.PdfDocument(data)
        try:
            out: list[dict[int, str]] = []
            areas: list[dict[int, Box]] = []
            for index in range(len(doc)):
                page = doc[index]
                boxes: dict[int, Box] = {}
                for obj in page.get_objects(max_depth=1):
                    mcid = pdfium_c.FPDFPageObj_GetMarkedContentID(obj.raw)
                    if mcid >= 0:
                        boxes[mcid] = _union(boxes.get(mcid), obj.get_bounds())
                areas.append(boxes)
                textpage = page.get_textpage()
                runs: dict[int, list[tuple[str, float, float, float, float]]] = {}
                for obj in page.get_objects(
                    filter=[pdfium_c.FPDF_PAGEOBJ_TEXT], max_depth=4
                ):
                    mcid = pdfium_c.FPDFPageObj_GetMarkedContentID(obj.raw)
                    if mcid < 0:
                        continue
                    text = _object_text(obj, textpage)
                    if not text:
                        continue
                    left, bottom, right, top = obj.get_bounds()
                    runs.setdefault(mcid, []).append(
                        (text, left, bottom, right, max(top - bottom, 1.0))
                    )
                out.append({mcid: _join(parts) for mcid, parts in runs.items()})
                textpage.close()
                page.close()
            return out, areas
        finally:
            doc.close()


def _union(a: Box | None, b: Sequence[float]) -> Box:
    left, bottom, right, top = (float(v) for v in b)
    if a is None:
        return (left, bottom, right, top)
    return (min(a[0], left), min(a[1], bottom), max(a[2], right), max(a[3], top))


def _object_text(obj: pdfium.PdfObject, textpage: pdfium.PdfTextPage) -> str:
    size = pdfium_c.FPDFTextObj_GetText(obj.raw, textpage.raw, None, 0)
    if size <= 2:
        return ""
    buffer = ctypes.create_string_buffer(size)
    pdfium_c.FPDFTextObj_GetText(
        obj.raw,
        textpage.raw,
        ctypes.cast(buffer, ctypes.POINTER(ctypes.c_ushort)),
        size,
    )
    return buffer.raw[: size - 2].decode("utf-16-le", errors="replace")


def _join(parts: Sequence[tuple[str, float, float, float, float]]) -> str:
    out = ""
    previous: tuple[str, float, float, float, float] | None = None
    for part in parts:
        text, left, bottom, _right, height = part
        if previous is not None:
            _, _, p_bottom, p_right, p_height = previous
            # Glyph boxes, not advances: a gap under a quarter of the taller run's
            # height is the space between letters, not between words.
            tall = max(height, p_height)
            same_line = abs(bottom - p_bottom) < 0.5 * tall
            touching = same_line and -0.5 * tall < left - p_right < 0.25 * tall
            if (
                not touching
                and not out.endswith((" ", "-"))
                and not text.startswith(" ")
            ):
                out += " "
            elif not touching and out.endswith("-") and not same_line:
                out = out[:-1]  # a word hyphenated across lines
        out += text
        previous = part
    return _squash(out)


def _uri(annot: pikepdf.Object) -> str | None:
    action = annot.get("/A")
    if isinstance(action, Dictionary) and "/URI" in action:
        uri = str(action.URI)
        if re.match(r"^(https?:|mailto:)", uri, re.IGNORECASE):
            return uri
    return None


def read_document(pdf: Pdf, texts: Sequence[dict[int, str]]) -> list[Element]:
    """The structure tree of a tagged file, as elements with their text.

    ``texts`` is ``_text_by_mcid`` of the same file: per page, text by marked-content id.
    """
    root = pdf.Root.get("/StructTreeRoot")
    if root is None:
        return []
    page_index = {page.obj.objgen: n for n, page in enumerate(pdf.pages)}

    def number(page: pikepdf.Object | None) -> int | None:
        if page is None or not isinstance(page, Dictionary):
            return None
        return page_index.get(page.objgen)

    def text_of(n: int | None, mcid: int) -> str:
        if n is None:
            return ""
        return texts[n].get(mcid, "") if n < len(texts) else ""

    def read(elem: pikepdf.Object, page: pikepdf.Object | None) -> Element:
        page = elem.get("/Pg", page)
        attributes: dict[str, str] = {}
        bbox: Box | None = None
        a = elem.get("/A")
        for d in (list(a) if isinstance(a, Array) else [a]):
            if isinstance(d, Dictionary):
                attributes.update(
                    {k.lstrip("/"): str(v).lstrip("/") for k, v in d.items()}
                )
                if bbox is None:
                    bbox = _box(d.get("/BBox"))
        out = Element(
            type=str(elem.get("/S", "/Span")).lstrip("/"),
            alt=_opt(elem.get("/Alt")),
            actual_text=_opt(elem.get("/ActualText")),
            lang=_opt(elem.get("/Lang")),
            attributes=attributes,
        )
        here = number(page)
        if bbox is not None and here is not None:
            out.bbox = (here, bbox)
        kids = elem.get("/K")
        items = (
            list(kids) if isinstance(kids, Array) else ([] if kids is None else [kids])
        )
        for kid in items:
            if isinstance(kid, int) or (
                isinstance(kid, pikepdf.Object)
                and kid._type_code == pikepdf.ObjectType.integer
            ):
                if here is not None:
                    out.marks.append((here, int(kid)))
                out.kids.append(text_of(here, int(kid)))
            elif isinstance(kid, Dictionary):
                kind = str(kid.get("/Type", ""))
                if kind == "/MCR":
                    on = number(kid.get("/Pg", page))
                    if on is not None:
                        out.marks.append((on, int(kid.MCID)))
                    out.kids.append(text_of(on, int(kid.MCID)))
                elif kind == "/OBJR":
                    href = _uri(kid.Obj)
                    if href and out.href is None:
                        out.href = href
                elif "/S" in kid:
                    out.kids.append(read(kid, page))
        return out

    tops = root.get("/K")
    items = list(tops) if isinstance(tops, Array) else ([] if tops is None else [tops])
    return [read(kid, None) for kid in items if isinstance(kid, Dictionary)]


def _box(value: object) -> Box | None:
    if not isinstance(value, Array) or len(value) != 4:
        return None
    try:
        left, bottom, right, top = (float(v) for v in value)
    except (TypeError, ValueError):
        return None
    return (left, bottom, right, top) if right > left and top > bottom else None


def _figures(elements: Iterable[Element | str]) -> list[Element]:
    found: list[Element] = []
    stack = [e for e in reversed(list(elements)) if isinstance(e, Element)]
    while stack:
        node = stack.pop()
        if node.type in ("Figure", "Formula") and node.alt:
            found.append(node)
            continue  # nested figures are drawn inside this one
        stack.extend(k for k in reversed(node.kids) if isinstance(k, Element))
    return found


def _figure_images(
    data: bytes, elements: Sequence[Element], areas: Sequence[dict[int, Box]]
) -> dict[int, tuple[str, int, int]]:
    """Embedded pictures for the figures that have alt text, by ``id(element)``.

    Each is ``(data URI, width, height)``, the size in CSS pixels at 96 dpi.
    """
    plan: list[tuple[Element, int, Box, set[int] | None]] = []
    for figure in _figures(elements):
        marked = _marked_area(figure, areas)
        if marked is not None:
            plan.append((figure, *marked))
        elif figure.bbox is not None:
            plan.append((figure, *figure.bbox, None))
    if not plan:
        return {}
    out: dict[int, tuple[str, int, int]] = {}
    spent = 0
    with PDFIUM:
        doc = pdfium.PdfDocument(data)
        try:
            for figure, index, box, keep in plan:
                if index >= len(doc):
                    continue
                page = doc[index]
                try:
                    if keep is not None:
                        # Only what the figure itself paints: text or a background
                        # that overlaps its area belongs to other elements.
                        others = [
                            obj
                            for obj in page.get_objects(max_depth=1)
                            if pdfium_c.FPDFPageObj_GetMarkedContentID(obj.raw)
                            not in keep
                        ]
                        for obj in others:
                            page.remove_obj(obj)
                    picture = _crop(page, box)
                finally:
                    page.close()
                if picture is None:
                    continue
                uri, width, height = picture
                if spent + len(uri) > MAX_IMAGE_BYTES:
                    break
                spent += len(uri)
                out[id(figure)] = (uri, width, height)
        finally:
            doc.close()
    return out


def _marked_area(
    element: Element, areas: Sequence[dict[int, Box]]
) -> tuple[int, Box, set[int]] | None:
    """The union of what a figure's marked content paints, on its first page."""
    marks: list[tuple[int, int]] = []
    stack = [element]
    while stack:
        node = stack.pop()
        marks.extend(node.marks)
        stack.extend(
            k for k in node.kids if isinstance(k, Element) and k.type != "Caption"
        )
    if not marks:
        return None
    first = min(n for n, _ in marks)
    box: Box | None = None
    keep: set[int] = set()
    for n, mcid in marks:
        if n == first and n < len(areas) and mcid in areas[n]:
            box = _union(box, areas[n][mcid])
            keep.add(mcid)
    return (first, box, keep) if box is not None else None


def _crop(page: pdfium.PdfPage, box: Box) -> tuple[str, int, int] | None:
    width, height = page.get_size()
    left, bottom = max(0.0, box[0]), max(0.0, box[1])
    right, top = min(width, box[2]), min(height, box[3])
    if right - left < _MIN_FIGURE_PT or top - bottom < _MIN_FIGURE_PT:
        return None
    scale = min(MAX_FIGURE_SCALE, MAX_FIGURE_PX / max(right - left, top - bottom))
    image = (
        page.render(scale=scale, crop=(left, bottom, width - right, height - top))
        .to_pil()
        .convert("RGB")
    )
    buffer = io.BytesIO()
    image.save(buffer, format="PNG", optimize=True)
    kind, encoded = "png", buffer.getvalue()
    if len(encoded) > _PNG_SOFT_LIMIT:
        jpeg = io.BytesIO()
        image.save(jpeg, format="JPEG", quality=82, optimize=True)
        if jpeg.tell() < len(encoded):
            kind, encoded = "jpeg", jpeg.getvalue()
    uri = f"data:image/{kind};base64,{base64.b64encode(encoded).decode('ascii')}"
    # CSS pixels are 1/96 in, PDF points 1/72 in.
    return uri, round((right - left) * 4 / 3), round((top - bottom) * 4 / 3)


def _opt(value: object) -> str | None:
    if value is None:
        return None
    text = str(value).strip()
    return text or None


class _Writer:
    def __init__(self, images: dict[int, tuple[str, int, int]] | None = None) -> None:
        self.out: list[str] = []
        self.level = 0
        self.headings = self.tables = self.figures = self.links = 0
        self.figures_without_alt = self.figures_with_image = 0
        self.images = images or {}

    def picture(self, element: Element, inline: bool) -> str:
        """A figure with alt text: its embedded picture, or a labelled placeholder."""
        self.figures += 1
        alt = _attr(element.alt or "")
        image = self.images.get(id(element))
        if image is None:
            tag = "span" if inline else "div"
            return f'<{tag} role="img" aria-label="{alt}"></{tag}>'
        self.figures_with_image += 1
        uri, width, height = image
        return f'<img src="{uri}" alt="{alt}" width="{width}" height="{height}">'

    def heading(self, element: Element) -> None:
        text = element.text()
        if not text:
            return
        wanted = int(element.type[1]) if element.type[1:].isdigit() else 2
        # The first heading is h1; after that a level may rise by one at most.
        level = 1 if self.level == 0 else max(1, min(wanted, self.level + 1, 6))
        self.level = level
        self.headings += 1
        self.out.append(f"<h{level}{_lang(element)}>{_esc(text)}</h{level}>")

    def block(self, element: Element) -> None:
        t = element.type
        if t in _GROUPING:
            tag = {"Art": "article", "Sect": "section"}.get(t)
            if tag:
                self.out.append(f"<{tag}{_lang(element)}>")
            self.blocks(element.kids)
            if tag:
                self.out.append(f"</{tag}>")
        elif re.fullmatch(r"H[1-6]?", t):
            self.heading(element)
        elif t == "L":
            self.list(element)
        elif t == "Table":
            self.table(element)
        elif t in ("Figure", "Formula"):
            self.figure(element)
        elif t in ("TOC",):
            self.out.append('<nav aria-label="Contents"><ul>')
            for kid in element.kids:
                if isinstance(kid, Element):
                    self.out.append(f"<li>{self.inline_of(kid)}</li>")
            self.out.append("</ul></nav>")
        elif t == "Caption":
            text = self.inline_of(element)
            if text:
                self.out.append(f"<p>{text}</p>")
        else:
            tag = _BLOCK.get(t, "p")
            content = self.inline_of(element)
            if content:
                self.out.append(f"<{tag}{_lang(element)}>{content}</{tag}>")

    def blocks(self, kids: Iterable[Element | str]) -> None:
        loose: list[str] = []
        for kid in kids:
            if isinstance(kid, str):
                if kid:
                    loose.append(kid)
                continue
            if loose:
                self.out.append(f"<p>{_esc(_squash(' '.join(loose)))}</p>")
                loose = []
            self.block(kid)
        if loose:
            self.out.append(f"<p>{_esc(_squash(' '.join(loose)))}</p>")

    def inline_of(self, element: Element) -> str:
        """An element's content as inline HTML: text, links and inline tags."""
        if element.actual_text is not None:
            return _esc(element.actual_text)
        parts: list[str] = []
        for kid in element.kids:
            if isinstance(kid, str):
                if kid:
                    parts.append(_esc(kid))
            elif kid.type == "Link":
                parts.append(self.link(kid))
            elif kid.type in ("Figure", "Formula"):
                if kid.alt:
                    parts.append(self.picture(kid, inline=True))
            elif kid.type in _INLINE:
                tag = _INLINE[kid.type]
                inner = self.inline_of(kid)
                if inner:
                    parts.append(f"<{tag}{_lang(kid)}>{inner}</{tag}>")
            elif kid.type == "Lbl":
                inner = self.inline_of(kid)
                if inner:
                    parts.append(inner)
            else:
                inner = self.inline_of(kid)
                if inner:
                    parts.append(inner)
        return _squash(" ".join(parts))

    def link(self, element: Element) -> str:
        text = self.inline_of(element)
        if not element.href:
            return text
        self.links += 1
        label = text or _esc(element.href)
        return f'<a href="{_attr(element.href)}">{label}</a>'

    def list(self, element: Element) -> None:
        numbered = element.attributes.get("ListNumbering") in _NUMBERED
        tag = "ol" if numbered else "ul"
        items = [k for k in element.kids if isinstance(k, Element)]
        if not items:
            return
        self.out.append(f"<{tag}{_lang(element)}>")
        for item in items:
            if item.type == "L":
                self.list(item)
                continue
            body: list[str] = []
            nested: list[Element] = []
            for kid in item.kids:
                if isinstance(kid, str):
                    if kid:
                        body.append(_esc(kid))
                elif kid.type == "Lbl":
                    # The list draws its own markers; keep only a label that says more.
                    label = kid.text()
                    if label and not _is_marker(label):
                        body.append(_esc(label))
                elif kid.type == "LBody":
                    for part in kid.kids:
                        if isinstance(part, Element) and part.type == "L":
                            nested.append(part)
                        elif isinstance(part, Element):
                            inner = self.inline_of(part)
                            if inner:
                                body.append(inner)
                        elif part:
                            body.append(_esc(part))
                elif kid.type == "L":
                    nested.append(kid)
                else:
                    inner = self.inline_of(kid)
                    if inner:
                        body.append(inner)
            self.out.append(f"<li>{_squash(' '.join(body))}")
            for sub in nested:
                self.list(sub)
            self.out.append("</li>")
        self.out.append(f"</{tag}>")

    def table(self, element: Element) -> None:
        rows: list[tuple[str, Element]] = []  # (section, TR)
        caption: Element | None = None
        for kid in element.kids:
            if not isinstance(kid, Element):
                continue
            if kid.type == "Caption":
                caption = kid
            elif kid.type == "TR":
                rows.append(("TBody", kid))
            elif kid.type in ("THead", "TBody", "TFoot"):
                rows.extend(
                    (kid.type, tr)
                    for tr in kid.kids
                    if isinstance(tr, Element) and tr.type == "TR"
                )
        if not rows:
            return
        self.tables += 1
        self.out.append(f"<table{_lang(element)}>")
        if caption is not None:
            text = self.inline_of(caption)
            if text:
                self.out.append(f"<caption>{text}</caption>")
        section: str | None = None
        for name, tr in rows:
            if name != section:
                if section:
                    self.out.append(f"</{section.lower()}>")
                section = name
                self.out.append(f"<{section.lower()}>")
            cells: list[str] = []
            for cell in tr.kids:
                if not isinstance(cell, Element) or cell.type not in ("TH", "TD"):
                    continue
                tag = cell.type.lower()
                attrs = ""
                if tag == "th":
                    scope = cell.attributes.get("Scope", "Column")
                    attrs = ' scope="row"' if scope == "Row" else ' scope="col"'
                for key, html_key in (("RowSpan", "rowspan"), ("ColSpan", "colspan")):
                    value = cell.attributes.get(key)
                    if value and value.isdigit() and int(value) > 1:
                        attrs += f' {html_key}="{value}"'
                cells.append(f"<{tag}{attrs}>{self.inline_of(cell)}</{tag}>")
            self.out.append(f"<tr>{''.join(cells)}</tr>")
        if section:
            self.out.append(f"</{section.lower()}>")
        self.out.append("</table>")

    def figure(self, element: Element) -> None:
        caption = next(
            (k for k in element.kids if isinstance(k, Element) and k.type == "Caption"),
            None,
        )
        if not element.alt:
            self.figures_without_alt += 1
            if caption is not None:
                self.block(caption)
            return
        self.out.append("<figure>")
        self.out.append(self.picture(element, inline=False))
        if caption is not None:
            text = self.inline_of(caption)
            if text:
                self.out.append(f"<figcaption>{text}</figcaption>")
        self.out.append("</figure>")


def _is_marker(label: str) -> bool:
    return bool(re.fullmatch(r"[•‣◦⁃∙\-\*·o]|\(?\w{1,4}[.)]", label))


def _esc(text: str) -> str:
    return html.escape(text, quote=False)


def _attr(text: str) -> str:
    return html.escape(_squash(text), quote=True)


def _lang(element: Element) -> str:
    return f' lang="{_attr(element.lang)}"' if element.lang else ""


_STYLE = (
    "body{font:1rem/1.6 system-ui,sans-serif;margin:0;color:#1a1a1a;background:#fff}"
    "main{max-width:46rem;margin:0 auto;padding:2rem 1rem}"
    "table{border-collapse:collapse;margin:1rem 0}"
    "th,td{border:1px solid #767676;padding:.25rem .5rem;text-align:left}"
    "caption{font-weight:600;text-align:left}"
    "figure{margin:1rem 0}img{max-width:100%;height:auto}"
    "a{color:#0b57d0}a:focus{outline:2px solid #0b57d0;outline-offset:2px}"
)


def render_body(elements: Sequence[Element]) -> str:
    """The ``<main>`` content for a structure tree (what ``export_html`` wraps)."""
    writer = _Writer()
    writer.blocks(elements)
    return "\n".join(writer.out)


def export_html(
    data: bytes, *, title: str | None = None, lang: str | None = None
) -> HtmlExport:
    """Accessible HTML from a tagged PDF (the merged output of the tagging steps)."""
    with pikepdf.open(io.BytesIO(data)) as pdf:
        doc_lang = lang or _opt(pdf.Root.get("/Lang")) or "en"
        doc_title = title or _document_title(pdf) or "Document"
        texts, areas = _scan(data)
        elements = read_document(pdf, texts)
    writer = _Writer(_figure_images(data, elements, areas))
    writer.blocks(elements)
    body = "\n".join(writer.out)
    page = (
        "<!doctype html>\n"
        f'<html lang="{_attr(doc_lang)}">\n<head>\n<meta charset="utf-8">\n'
        '<meta name="viewport" content="width=device-width, initial-scale=1">\n'
        f'<meta name="generator" content="mpa-html-builder {HTML_BUILDER_VERSION}">\n'
        f"<title>{_esc(doc_title)}</title>\n<style>{_STYLE}</style>\n</head>\n"
        f"<body>\n<main>\n{body}\n</main>\n</body>\n</html>\n"
    )
    return HtmlExport(
        html=page,
        builder_version=HTML_BUILDER_VERSION,
        title=doc_title,
        lang=doc_lang,
        headings=writer.headings,
        tables=writer.tables,
        figures=writer.figures,
        links=writer.links,
        figures_without_alt=writer.figures_without_alt,
        figures_with_image=writer.figures_with_image,
    )


def _document_title(pdf: Pdf) -> str | None:
    try:
        with pdf.open_metadata() as meta:
            title = meta.get("dc:title")
            if title:
                return _squash(str(title))
    except Exception:  # noqa: BLE001 - unreadable XMP falls back to docinfo
        pass
    value = pdf.docinfo.get("/Title")
    return _opt(value)


__all__: Sequence[str] = [
    "HTML_BUILDER_VERSION",
    "Element",
    "HtmlExport",
    "export_html",
    "read_document",
    "render_body",
]
