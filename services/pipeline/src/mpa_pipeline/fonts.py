"""Repair font dictionary entries that break PDF/UA but carry no meaning.

Source files often have optional font entries that are wrong for the subset
actually embedded. veraPDF fails them (PDF/UA-1 7.21.3.2 and 7.21.4.2) though
removing or making them explicit changes nothing a viewer draws:

- ``/CharSet`` (Type 1) and ``/CIDSet`` (CID fonts) in a font descriptor are
  optional lists of the glyphs present; an incomplete list fails 7.21.4.2.
  They are removed.
- A ``CIDFontType2`` with no ``/CIDToGIDMap`` already maps by identity (that is
  the default); 7.21.3.2 wants it written out, so ``/Identity`` is added.

Fonts that are not embedded fail 7.21.4.1. ``embed_missing_fonts`` replaces the
common ones (Arial, Helvetica, Times, Times New Roman, Courier, Courier New) with
a subset of the matching Liberation font, which has the same glyph widths, so the
page looks and flows the same. Any other missing font is left alone and listed,
for a person to review: guessing a substitute could change the layout or the
meaning (a symbol font). Fonts with no Unicode map (7.21.7) are not fixed here.
"""

from __future__ import annotations

import hashlib
import io
import logging
import string
from collections.abc import Iterator
from dataclasses import dataclass, field
from functools import cache
from pathlib import Path

from fontTools import agl, subset
from fontTools.encodings.MacRoman import MacRoman
from fontTools.encodings.StandardEncoding import StandardEncoding
from fontTools.ttLib import TTFont
from pikepdf import Array, Dictionary, Name, Object, Pdf, Stream

log = logging.getLogger(__name__)

FONT_DATA = Path(__file__).parent / "font_data"
# Marks a font dictionary this module rewrote, with the font it replaced.
SUBSTITUTED_FOR = Name("/MPASubstitutedFor")
FONT_FILES = (Name.FontFile, Name.FontFile2, Name.FontFile3)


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


# ---------------------------------------------------------------------------
# Embedding substitutes for missing standard fonts (7.21.4.1)
# ---------------------------------------------------------------------------


@dataclass
class FontReport:
    """What ``embed_missing_fonts`` did: originals replaced, and fonts left as they were."""

    substituted: list[tuple[str, str]] = field(default_factory=list)
    unembedded: list[str] = field(default_factory=list)


def _winansi() -> list[str | None]:
    names: list[str | None] = [None] * 256
    for code in range(32, 256):
        try:
            char = bytes([code]).decode("cp1252")
        except UnicodeDecodeError:
            continue
        uv = ord(char)
        if uv < 0x20 or 0x7F <= uv < 0xA0:
            continue  # control characters, not glyphs
        names[code] = agl.UV2AGL.get(uv) or f"uni{uv:04X}"
    names[0xA0] = "space"  # ISO 32000-1 Annex D
    names[0xAD] = "hyphen"
    return names


WIN_ANSI = _winansi()
BASE_ENCODINGS: dict[str, list[str | None]] = {
    "/WinAnsiEncoding": WIN_ANSI,
    "/MacRomanEncoding": [n if n != ".notdef" else None for n in MacRoman],
    "/StandardEncoding": [n if n != ".notdef" else None for n in StandardEncoding],
}

# Liberation families have the same advance widths as these fonts.
FAMILIES = (
    ("helvetica", "LiberationSans"),
    ("arial", "LiberationSans"),
    ("timesnewroman", "LiberationSerif"),
    ("times", "LiberationSerif"),
    ("couriernew", "LiberationMono"),
    ("courier", "LiberationMono"),
)
# Same names, different shapes and widths: never substituted.
NOT_COMPATIBLE = (
    "arialnarrow",
    "arialblack",
    "arialunicode",
    "arialrounded",
    "helveticanarrow",
    "helveticacondensed",
    "helveticaneue",
)


def _plain_name(base_font: str) -> str:
    name = base_font.lstrip("/")
    if len(name) > 7 and name[6] == "+" and name[:6].isupper():
        name = name[7:]
    return name


def substitute_for(base_font: str, descriptor: Dictionary | None) -> str | None:
    """The Liberation font file stem for a missing font, or None to leave it alone."""
    key = "".join(ch for ch in _plain_name(base_font).lower() if ch.isalnum())
    if key.startswith(NOT_COMPATIBLE):
        return None
    family = next((fam for prefix, fam in FAMILIES if key.startswith(prefix)), None)
    if family is None:
        return None
    rest = key
    bold = any(word in rest for word in ("bold", "black", "heavy"))
    italic = "italic" in rest or "oblique" in rest
    if descriptor is not None:
        weight = descriptor.get("/FontWeight")
        if weight is not None and float(weight) >= 600:
            bold = True
        angle = descriptor.get("/ItalicAngle")
        if angle is not None and float(angle) != 0:
            italic = True
    style = ("Bold" if bold else "") + ("Italic" if italic else "")
    return f"{family}-{style or 'Regular'}"


@cache
def _font_bytes(stem: str) -> bytes:
    return (FONT_DATA / f"{stem}.ttf").read_bytes()


def _code_names(font: Dictionary) -> list[str | None] | None:
    """Glyph name for each code under the font's current encoding, or None if unknown."""
    encoding = font.get("/Encoding")
    default = (
        "/WinAnsiEncoding"
        if font.get("/Subtype") == Name.TrueType
        else "/StandardEncoding"
    )
    if encoding is None:
        return list(BASE_ENCODINGS[default])
    if isinstance(encoding, Name):
        table = BASE_ENCODINGS.get(str(encoding))
        return list(table) if table is not None else None
    if not isinstance(encoding, Dictionary):
        return None
    base = str(encoding.get("/BaseEncoding", Name(default)))
    if base not in BASE_ENCODINGS:
        return None
    names = list(BASE_ENCODINGS[base])
    code = 0
    for item in encoding.get("/Differences", Array()):
        if isinstance(item, Name):
            if 0 <= code < 256:
                names[code] = str(item)[1:]
            code += 1
        else:
            code = int(item)
    return names


def _unicode(name: str) -> int | None:
    text = agl.toUnicode(name)
    return ord(text) if len(text) == 1 else None


def _subset_tag(stem: str, codes: dict[int, str]) -> str:
    digest = hashlib.sha256(
        (stem + "|" + ",".join(f"{c}:{n}" for c, n in sorted(codes.items()))).encode()
    ).digest()
    return "".join(string.ascii_uppercase[b % 26] for b in digest[:6])


def _embed(pdf: Pdf, font: Dictionary, stem: str) -> bool:
    """Rewrite one simple font as an embedded TrueType subset of ``stem``."""
    names = _code_names(font)
    if names is None:
        return False
    first = int(font.get("/FirstChar", 0))
    last = int(font.get("/LastChar", 255))
    if "/Widths" not in font:
        first, last = 0, 255
    ttf = TTFont(io.BytesIO(_font_bytes(stem)), recalcTimestamp=False)
    cmap = ttf.getBestCmap()
    codes: dict[int, str] = {}
    for code in range(max(first, 0), min(last, 255) + 1):
        name = names[code]
        if name is None:
            continue
        uv = _unicode(name)
        if uv is None or uv not in cmap:
            if "/Widths" in font and float(font.Widths[code - first]) != 0:
                return False  # a glyph the substitute does not have
            continue
        codes[code] = name
    if not codes:
        return False

    scale = 1000 / ttf["head"].unitsPerEm
    hmtx = ttf["hmtx"]
    widths = [
        round(hmtx[cmap[_unicode(codes[c]) or 0]][0] * scale) if c in codes else 0
        for c in range(min(codes), max(codes) + 1)
    ]
    head, hhea, os2, post = ttf["head"], ttf["hhea"], ttf["OS/2"], ttf["post"]
    flags = 32  # nonsymbolic
    if stem.startswith("LiberationMono"):
        flags |= 1
    if stem.startswith("LiberationSerif"):
        flags |= 2
    if post.italicAngle != 0:
        flags |= 64

    options = subset.Options()
    options.glyph_names = True  # keep the post table names the encoding refers to
    options.notdef_outline = True
    options.name_IDs = ["*"]
    options.name_languages = ["*"]
    options.layout_features = []
    options.hinting = False  # smaller; viewers render the outlines unhinted
    options.drop_tables += ["FFTM"]
    subsetter = subset.Subsetter(options)
    subsetter.populate(unicodes={_unicode(n) for n in codes.values()})
    subsetter.subset(ttf)
    buffer = io.BytesIO()
    ttf.save(buffer)
    program = buffer.getvalue()

    win = {c: n for c, n in codes.items() if WIN_ANSI[c] != n}
    if win:
        differences = Array()
        for code in sorted(win):
            differences.append(code)
            differences.append(Name("/" + win[code]))
        encoding: Object = Dictionary(
            Type=Name.Encoding,
            BaseEncoding=Name.WinAnsiEncoding,
            Differences=differences,
        )
    else:
        encoding = Name.WinAnsiEncoding

    original = str(font.get("/BaseFont", Name("/Unknown")))[1:]
    base_font = Name(
        f"/{_subset_tag(stem, codes)}+{ttf['name'].getDebugName(6) or stem}"
    )
    descriptor = Dictionary(
        Type=Name.FontDescriptor,
        FontName=base_font,
        Flags=flags,
        FontBBox=Array(
            [round(v * scale) for v in (head.xMin, head.yMin, head.xMax, head.yMax)]
        ),
        ItalicAngle=float(post.italicAngle),
        Ascent=round(hhea.ascent * scale),
        Descent=round(hhea.descent * scale),
        CapHeight=round(os2.sCapHeight * scale),
        XHeight=round(os2.sxHeight * scale),
        StemV=140 if "Bold" in stem else 80,
        FontFile2=pdf.make_stream(program, Length1=len(program)),
    )
    for key in ("/FontDescriptor", "/Widths", "/FirstChar", "/LastChar", "/Encoding"):
        if key in font:
            del font[key]
    font.Subtype = Name.TrueType
    font.BaseFont = base_font
    font.FirstChar = min(codes)
    font.LastChar = max(codes)
    font.Widths = Array(widths)
    font.Encoding = encoding
    font.FontDescriptor = pdf.make_indirect(descriptor)
    font[SUBSTITUTED_FOR] = Name("/" + original)
    return True


def _resource_fonts(pdf: Pdf) -> Iterator[Dictionary]:
    """Every font dictionary reachable from pages, form XObjects, annotations and the form."""
    seen: set[tuple[int, int]] = set()

    def walk(resources: Object | None) -> Iterator[Dictionary]:
        if not isinstance(resources, Dictionary):
            return
        if resources.is_indirect:
            if resources.objgen in seen:
                return
            seen.add(resources.objgen)
        fonts = resources.get("/Font")
        if isinstance(fonts, Dictionary):
            for key in list(fonts.keys()):
                font = fonts[key]
                if not isinstance(font, Dictionary):
                    continue
                if font.is_indirect:
                    if font.objgen in seen:
                        continue
                    seen.add(font.objgen)
                yield font
                if font.get("/Subtype") == Name.Type3:
                    yield from walk(font.get("/Resources"))
        xobjects = resources.get("/XObject")
        if isinstance(xobjects, Dictionary):
            for key in list(xobjects.keys()):
                xobject = xobjects[key]
                if isinstance(xobject, Stream) and xobject.get("/Subtype") == Name.Form:
                    if xobject.objgen in seen:
                        continue
                    seen.add(xobject.objgen)
                    yield from walk(xobject.get("/Resources"))

    for page in pdf.pages:
        yield from walk(page.obj.get("/Resources"))
        for annot in page.obj.get("/Annots", Array()):
            appearances = annot.get("/AP") if isinstance(annot, Dictionary) else None
            if not isinstance(appearances, Dictionary):
                continue
            for state in appearances.values():
                streams = (
                    [state]
                    if isinstance(state, Stream)
                    else (list(state.values()) if isinstance(state, Dictionary) else [])
                )
                for stream in streams:
                    if isinstance(stream, Stream) and stream.objgen not in seen:
                        seen.add(stream.objgen)
                        yield from walk(stream.get("/Resources"))
    acroform = pdf.Root.get("/AcroForm")
    if isinstance(acroform, Dictionary):
        yield from walk(acroform.get("/DR"))


def _is_embedded(font: Dictionary) -> bool:
    subtype = font.get("/Subtype")
    if subtype == Name.Type3:
        return True  # glyphs are drawn by content streams in the font itself
    if subtype == Name.Type0:
        descendants = font.get("/DescendantFonts", Array())
        return (
            all(isinstance(d, Dictionary) and _is_embedded(d) for d in descendants)
            and len(descendants) > 0
        )
    descriptor = font.get("/FontDescriptor")
    return isinstance(descriptor, Dictionary) and any(
        k in descriptor for k in FONT_FILES
    )


def _name(font: Dictionary) -> str:
    if font.get("/Subtype") == Name.Type0:
        descendants = font.get("/DescendantFonts", Array())
        if len(descendants) and isinstance(descendants[0], Dictionary):
            return _plain_name(str(descendants[0].get("/BaseFont", Name("/Unknown"))))
    return _plain_name(str(font.get("/BaseFont", Name("/Unknown"))))


def embed_missing_fonts(pdf: Pdf) -> FontReport:
    """Embed a same-width Liberation subset for each missing standard font in ``pdf``.

    Only simple Type 1 and TrueType fonts named Arial, Helvetica, Times (New
    Roman) or Courier (New), in any weight and slant, are replaced. Everything
    else that is not embedded is reported in ``unembedded`` and left as it was.
    """
    report = FontReport()
    for font in _resource_fonts(pdf):
        if _is_embedded(font):
            continue
        name = _name(font)
        stem = None
        if font.get("/Subtype") in (Name.Type1, Name.TrueType, Name.MMType1):
            descriptor = font.get("/FontDescriptor")
            stem = substitute_for(
                name, descriptor if isinstance(descriptor, Dictionary) else None
            )
        try:
            done = stem is not None and _embed(pdf, font, stem)
        except Exception:  # a malformed font dictionary must not fail the job
            log.exception("could not embed a substitute for %s", name)
            done = False
        if done:
            report.substituted.append((name, _name(font)))
        elif name not in report.unembedded:
            report.unembedded.append(name)
    return report


def font_report(pdf: Pdf) -> FontReport:
    """Substituted and still-unembedded fonts of a finished file, read back from it."""
    report = FontReport()
    for font in _resource_fonts(pdf):
        original = font.get(SUBSTITUTED_FOR)
        if original is not None:
            pair = (str(original)[1:], _name(font))
            if pair not in report.substituted:
                report.substituted.append(pair)
        elif not _is_embedded(font):
            name = _name(font)
            if name not in report.unembedded:
                report.unembedded.append(name)
    return report
