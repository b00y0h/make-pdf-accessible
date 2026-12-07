"""Repair font dictionary entries that break PDF/UA but carry no meaning.

Source files often have optional font entries that are wrong for the subset
actually embedded. veraPDF fails them (PDF/UA-1 7.21.3.2 and 7.21.4.2) though
removing or making them explicit changes nothing a viewer draws:

- ``/CharSet`` (Type 1) and ``/CIDSet`` (CID fonts) in a font descriptor are
  optional lists of the glyphs present; an incomplete list fails 7.21.4.2.
  They are removed.
- A ``CIDFontType2`` with no ``/CIDToGIDMap`` already maps by identity (that is
  the default); 7.21.3.2 wants it written out, so ``/Identity`` is added.

Fonts that are not embedded (7.21.4.1) or have no Unicode map (7.21.7) are not
fixed here: that needs the font program or a mapping we do not have.
"""

from __future__ import annotations

from pikepdf import Dictionary, Name, Pdf


def fix_fonts(pdf: Pdf) -> int:
    """Fix the entries above throughout ``pdf``; return how many were changed."""
    changed = 0
    for obj in pdf.objects:
        if not isinstance(obj, Dictionary):
            continue
        kind = obj.get("/Type")
        if kind == Name.FontDescriptor:
            for key in ("/CharSet", "/CIDSet"):
                if key in obj:
                    del obj[key]
                    changed += 1
        elif kind == Name.Font and obj.get("/Subtype") == Name.CIDFontType2:
            if "/CIDToGIDMap" not in obj:
                obj.CIDToGIDMap = Name.Identity
                changed += 1
    return changed
