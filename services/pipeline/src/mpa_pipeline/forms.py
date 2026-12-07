"""Keep a PDF's interactive form working when its pages move to a new file.

Copying a page copies its widget annotations and their field dictionaries, but
not the document's ``/AcroForm``, which lists the fields and holds their default
appearance and resources. Without it a viewer shows the widgets but the form
does not work, and pikepdf warns that the widgets are unreachable. Split and
merge both rebuild it.
"""

from __future__ import annotations

from collections.abc import Iterable

from pikepdf import Array, Dictionary, Name, Pdf

_CARRIED = ("/DA", "/DR", "/NeedAppearances", "/Q", "/SigFlags")


def _root_field(widget: Dictionary) -> Dictionary:
    field = widget
    seen: set[tuple[int, int]] = set()
    while True:
        parent = field.get("/Parent")
        if not isinstance(parent, Dictionary) or parent.objgen in seen:
            return field
        seen.add(field.objgen)
        field = parent


def carry_acroform(out: Pdf, sources: Iterable[Pdf]) -> None:
    """Give ``out`` an ``/AcroForm`` listing the fields of the widgets on its pages."""
    fields: list[Dictionary] = []
    seen: set[tuple[int, int]] = set()
    for page in out.pages:
        for annot in page.obj.get("/Annots", Array()):
            if not isinstance(annot, Dictionary):
                continue
            if annot.get("/Subtype") != Name.Widget:
                continue
            field = _root_field(annot)
            ref = field.objgen
            if ref != (0, 0) and ref in seen:
                continue
            seen.add(ref)
            fields.append(field)
    if not fields:
        return
    form = Dictionary(Fields=Array(fields))
    for source in sources:
        acroform = source.Root.get("/AcroForm")
        if not isinstance(acroform, Dictionary):
            continue
        for key in _CARRIED:
            if key in acroform and key not in form:
                value = acroform[key]
                if isinstance(value, (Array, Dictionary)):
                    # May refer to fonts in the source file: copy them along.
                    if not value.is_indirect:
                        value = source.make_indirect(value)
                    value = out.copy_foreign(value)
                form[key] = value
    out.Root.AcroForm = out.make_indirect(form)
