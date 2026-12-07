"""Text inside form XObjects: find it, and move it into the page's own content.

Many producers draw a whole page, text included, inside one form XObject. Chrome
and Skia do this when printing to PDF, and so do some report writers. The page's
own content stream then holds no text operator at all, only ``/X11 Do``.

Two things went wrong with such pages before this module existed:

* the split step looked only at the page's own stream, so a born-digital page
  was flagged as having no text layer and sent to OCR;
* a tagging engine can only tag marked content in the page's own stream, so the
  in-house engine saw one opaque form covering the page and made it a figure
  or an artifact, which hid every word from assistive technology.

``shows_text`` looks through nested forms. ``inline_text_forms`` replaces each
``Do`` of a text-bearing form with the form's own operators, wrapped in
``q <Matrix> cm <BBox> re W n ... Q``, which is exactly what painting the form
means (ISO 32000-1, 8.10.1). The form's resources are copied into the page's
resources under fresh names. Forms without text (logos, stamps, artwork) are
left as they are.
"""

from __future__ import annotations

from collections.abc import Iterable
from typing import TypeGuard

import pikepdf
from pikepdf import Array, Dictionary, Name, Operator

TEXT_SHOW = {"Tj", "TJ", "'", '"'}

#: Deeper nesting than this is treated as not showing text and is never inlined.
MAX_DEPTH = 12

#: Operators whose first operand names a resource, and the resource category.
_NAMED_OPERAND = {
    "Tf": "/Font",
    "gs": "/ExtGState",
    "Do": "/XObject",
    "sh": "/Shading",
    "cs": "/ColorSpace",
    "CS": "/ColorSpace",
}

#: Colour spaces named by operators that are not resources.
_DEVICE_SPACES = {"/DeviceGray", "/DeviceRGB", "/DeviceCMYK", "/Pattern"}

Instruction = pikepdf.ContentStreamInstruction | pikepdf.ContentStreamInlineImage

_CATEGORIES = (
    "/Font",
    "/ExtGState",
    "/XObject",
    "/Shading",
    "/ColorSpace",
    "/Pattern",
    "/Properties",
)


def _parse(owner: pikepdf.Object | pikepdf.Page) -> list[Instruction]:
    try:
        return list(pikepdf.parse_content_stream(owner))
    except (pikepdf.PdfError, TypeError, ValueError):
        return []


def _xobjects(resources: object) -> Dictionary | None:
    if not isinstance(resources, Dictionary):
        return None
    xobjects = resources.get("/XObject")
    return xobjects if isinstance(xobjects, Dictionary) else None


def _is_form(xobject: object) -> TypeGuard[pikepdf.Stream]:
    return isinstance(xobject, pikepdf.Stream) and xobject.get("/Subtype") == "/Form"


def _form_shows_text(
    form: pikepdf.Stream, inherited: object, seen: set[tuple[int, int]], depth: int
) -> bool:
    if depth > MAX_DEPTH:
        return False
    key = form.objgen
    if key != (0, 0):
        if key in seen:
            return False
        seen.add(key)
    resources = form.get("/Resources", inherited)
    return _stream_shows_text(_parse(form), resources, seen, depth)


def _stream_shows_text(
    instructions: Iterable[Instruction],
    resources: object,
    seen: set[tuple[int, int]],
    depth: int,
) -> bool:
    xobjects = _xobjects(resources)
    for instruction in instructions:
        if isinstance(instruction, pikepdf.ContentStreamInlineImage):
            continue
        assert isinstance(instruction, pikepdf.ContentStreamInstruction)
        op = str(instruction.operator)
        if op in TEXT_SHOW:
            return True
        if op == "Do" and instruction.operands and xobjects is not None:
            xobject = xobjects.get(str(instruction.operands[0]))
            if _is_form(xobject) and _form_shows_text(
                xobject, resources, seen, depth + 1
            ):
                return True
    return False


def shows_text(page: pikepdf.Page) -> bool:
    """True when the page shows text, in its own stream or in a nested form."""
    return _stream_shows_text(_parse(page), page.obj.get("/Resources"), set(), depth=0)


def form_shows_text(form: object, inherited: object = None) -> bool:
    """True when a form XObject shows text, itself or through nested forms."""
    return _is_form(form) and _form_shows_text(form, inherited, set(), depth=0)


class _Renamer:
    """Copies a form's resources into the page's, under names the page lacks."""

    def __init__(self, page_resources: Dictionary) -> None:
        self.page = page_resources
        self.counter = 0

    def _category(self, name: str) -> Dictionary:
        category = self.page.get(name)
        if not isinstance(category, Dictionary):
            category = Dictionary()
            self.page[name] = category
        return category

    def mapping(self, form_resources: object) -> dict[tuple[str, str], Name]:
        """For each (category, old name) in the form's resources, its page name."""
        names: dict[tuple[str, str], Name] = {}
        if not isinstance(form_resources, Dictionary):
            return names
        for category_name in _CATEGORIES:
            entries = form_resources.get(category_name)
            if not isinstance(entries, Dictionary):
                continue
            target = self._category(category_name)
            for old in list(entries.keys()):
                value = entries[old]
                existing = target.get(old)
                if existing is not None and _same(existing, value):
                    names[(category_name, old)] = Name(old)
                    continue
                while True:
                    self.counter += 1
                    new = f"{old}_f{self.counter}"
                    if new not in target:
                        break
                target[new] = value
                names[(category_name, old)] = Name(new)
        return names


def _same(a: object, b: object) -> bool:
    if isinstance(a, pikepdf.Object) and isinstance(b, pikepdf.Object):
        if a.is_indirect and b.is_indirect:
            return bool(a.objgen == b.objgen)
    return False


def _rename(
    instruction: pikepdf.ContentStreamInstruction,
    names: dict[tuple[str, str], Name],
) -> pikepdf.ContentStreamInstruction:
    op = str(instruction.operator)
    operands = list(instruction.operands)
    if not names or not operands:
        return instruction
    category = _NAMED_OPERAND.get(op)
    if category is not None and isinstance(operands[0], Name):
        if not (category == "/ColorSpace" and str(operands[0]) in _DEVICE_SPACES):
            new = names.get((category, str(operands[0])))
            if new is not None:
                operands[0] = new
    elif op in ("scn", "SCN") and isinstance(operands[-1], Name):
        new = names.get(("/Pattern", str(operands[-1])))
        if new is not None:
            operands[-1] = new
    elif op in ("BDC", "DP") and len(operands) > 1 and isinstance(operands[1], Name):
        new = names.get(("/Properties", str(operands[1])))
        if new is not None:
            operands[1] = new
    else:
        return instruction
    return pikepdf.ContentStreamInstruction(operands, Operator(op))


def _inline_image_safe(
    image: pikepdf.ContentStreamInlineImage, names: dict[tuple[str, str], Name]
) -> bool:
    """An inline image naming a colour space resource can't be renamed; skip."""
    if not names:
        return True
    try:
        space = image.iimage.obj.get("/ColorSpace", image.iimage.obj.get("/CS"))
    except (AttributeError, pikepdf.PdfError):
        return False
    if isinstance(space, Name):
        short = {"/G": "/DeviceGray", "/RGB": "/DeviceRGB", "/CMYK": "/DeviceCMYK"}
        return (
            str(space) in _DEVICE_SPACES
            or str(space) in short
            or str(space) in ("/I", "/Indexed")
        )
    return True


def _form_prefix(form: pikepdf.Stream) -> list[pikepdf.ContentStreamInstruction]:
    out = [pikepdf.ContentStreamInstruction([], Operator("q"))]
    matrix = form.get("/Matrix")
    if isinstance(matrix, Array) and len(matrix) == 6:
        values = [float(v) for v in matrix]
        if values != [1.0, 0.0, 0.0, 1.0, 0.0, 0.0]:
            out.append(pikepdf.ContentStreamInstruction(list(matrix), Operator("cm")))
    bbox = form.get("/BBox")
    if isinstance(bbox, Array) and len(bbox) == 4:
        x0, y0, x1, y1 = (float(v) for v in bbox)
        out.append(
            pikepdf.ContentStreamInstruction(
                [min(x0, x1), min(y0, y1), abs(x1 - x0), abs(y1 - y0)],
                Operator("re"),
            )
        )
        out.append(pikepdf.ContentStreamInstruction([], Operator("W")))
        out.append(pikepdf.ContentStreamInstruction([], Operator("n")))
    return out


def _expand(
    instructions: list[Instruction],
    resources: object,
    renamer: _Renamer,
    names: dict[tuple[str, str], Name],
    depth: int,
) -> tuple[list[Instruction], bool] | None:
    """The stream with text-bearing forms inlined; None when a form can't be."""
    xobjects = _xobjects(resources)
    out: list[Instruction] = []
    changed = False
    for instruction in instructions:
        if isinstance(instruction, pikepdf.ContentStreamInlineImage):
            if not _inline_image_safe(instruction, names):
                return None
            out.append(instruction)
            continue
        assert isinstance(instruction, pikepdf.ContentStreamInstruction)
        op = str(instruction.operator)
        if op == "Do" and instruction.operands and xobjects is not None:
            form = xobjects.get(str(instruction.operands[0]))
            if (
                _is_form(form)
                and depth < MAX_DEPTH
                and form_shows_text(form, resources)
            ):
                form_resources = form.get("/Resources", resources)
                inner_names = (
                    renamer.mapping(form_resources)
                    if "/Resources" in form
                    else names  # inherits: the caller's names still apply
                )
                inner = _expand(
                    _parse(form), form_resources, renamer, inner_names, depth + 1
                )
                if inner is not None:
                    out.extend(_form_prefix(form))
                    out.extend(inner[0])
                    out.append(pikepdf.ContentStreamInstruction([], Operator("Q")))
                    changed = True
                    continue
        out.append(_rename(instruction, names))
    return out, changed


def inline_text_forms(pdf: pikepdf.Pdf, page: pikepdf.Page) -> bool:
    """Draw every text-bearing form XObject in the page's own stream.

    Returns True when the page changed. The page keeps its appearance: each form
    is replaced by its operators under the form's matrix and clipped to its
    bounding box. Old marked content inside the forms comes along and is
    dropped later with the page's own old tags.
    """
    resources = page.obj.get("/Resources")
    if not isinstance(resources, Dictionary):
        return False
    if not any(_is_form(x) for x in (_xobjects(resources) or Dictionary()).values()):
        return False
    if not shows_text(page):
        return False
    # Resources may be shared with other pages; give this page its own copy.
    own = Dictionary(dict(resources.items()))
    for category in _CATEGORIES:
        value = own.get(category)
        if isinstance(value, Dictionary):
            own[category] = Dictionary(dict(value.items()))
    renamer = _Renamer(own)
    result = _expand(_parse(page), own, renamer, {}, depth=0)
    if result is None or not result[1]:
        return False
    page.obj.Resources = pdf.make_indirect(own)
    page.obj.Contents = pdf.make_stream(pikepdf.unparse_content_stream(result[0]))
    return True
