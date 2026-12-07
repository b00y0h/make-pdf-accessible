"""Embedding same-width substitutes for missing standard fonts (PDF/UA-1 7.21.4.1)."""

from __future__ import annotations

import io
from typing import Any

import pikepdf
import pytest
from fontTools.ttLib import TTFont
from pikepdf import Array, Dictionary, Name

from mpa_pipeline.fonts import (
    SUBSTITUTED_FOR,
    WIDTH_FITTED,
    embed_missing_fonts,
    fitted_stand_in,
    font_report,
    substitute_for,
)
from mpa_pipeline.tasks.server import PipelineApp


def _font(**entries: Any) -> Dictionary:
    return Dictionary(Type=Name.Font, **entries)


def _source() -> bytes:
    """One page drawn with unembedded fonts, as old Office and PDF writers leave them."""
    pdf = pikepdf.new()
    pdf.add_blank_page(page_size=(612, 792))
    descriptor = pdf.make_indirect(
        Dictionary(
            Type=Name.FontDescriptor,
            FontName=Name("/Arial,Bold"),
            Flags=32,
            FontWeight=700,
            ItalicAngle=0,
            FontBBox=Array([-628, -376, 2000, 1010]),
            Ascent=905,
            Descent=-212,
            CapHeight=716,
            StemV=136,
        )
    )
    fonts = Dictionary(
        F1=_font(
            Subtype=Name.Type1,
            BaseFont=Name.Helvetica,
            Encoding=Name.WinAnsiEncoding,
        ),
        # No /Encoding: the standard Type 1 encoding, where 0x27 is quoteright.
        F2=_font(Subtype=Name("/Type1"), BaseFont=Name("/Times-Italic")),
        F3=pdf.make_indirect(
            _font(
                Subtype=Name.TrueType,
                BaseFont=Name("/Arial,Bold"),
                FirstChar=32,
                LastChar=122,
                Widths=Array([500] * 91),
                Encoding=Name.WinAnsiEncoding,
                FontDescriptor=descriptor,
            )
        ),
        F4=_font(Subtype=Name.TrueType, BaseFont=Name("/Calibri")),
        F5=_font(Subtype=Name.Type1, BaseFont=Name("/Symbol")),
    )
    pdf.pages[0].Resources = Dictionary(Font=fonts)
    pdf.pages[0].Contents = pdf.make_stream(
        b"BT /F1 12 Tf 72 720 Td (Caf\xe9 \x80 5) Tj ET "
        b"BT /F2 12 Tf 72 700 Td (it's) Tj ET "
        b"BT /F3 12 Tf 72 680 Td (Bold) Tj ET "
        b"BT /F4 12 Tf 72 660 Td (Calibri) Tj ET "
        b"BT /F5 12 Tf 72 640 Td (abc) Tj ET"
    )
    out = io.BytesIO()
    pdf.save(out, deterministic_id=True)
    return out.getvalue()


@pytest.mark.parametrize(
    ("name", "stem"),
    [
        ("Helvetica", "LiberationSans-Regular"),
        ("ArialMT", "LiberationSans-Regular"),
        ("Arial,BoldItalic", "LiberationSans-BoldItalic"),
        ("ABCDEF+Arial-BoldMT", "LiberationSans-Bold"),
        ("Helvetica-Oblique", "LiberationSans-Italic"),
        ("Times-Roman", "LiberationSerif-Regular"),
        ("TimesNewRomanPS-BoldItalicMT", "LiberationSerif-BoldItalic"),
        ("Courier", "LiberationMono-Regular"),
        ("CourierNewPSMT", "LiberationMono-Regular"),
        ("Calibri", None),
        ("Symbol", None),
        ("ZapfDingbats", None),
        ("ArialNarrow", None),
        ("Arial-Black", None),
        ("HelveticaNeue", None),
    ],
)
def test_substitutes_only_same_width_families(name: str, stem: str | None) -> None:
    assert substitute_for(name, None) == stem


def test_weight_and_angle_from_the_descriptor() -> None:
    descriptor = Dictionary(FontWeight=700, ItalicAngle=-12)
    assert substitute_for("Arial", descriptor) == "LiberationSans-BoldItalic"


def test_embeds_standard_fonts_and_lists_the_rest() -> None:
    with pikepdf.open(io.BytesIO(_source())) as pdf:
        report = embed_missing_fonts(pdf)
        assert sorted(o for o, _ in report.substituted) == [
            "Arial,Bold",
            "Helvetica",
            "Times-Italic",
        ]
        assert sorted(report.unembedded) == ["Calibri", "Symbol"]

        fonts = pdf.pages[0].Resources.Font
        helvetica = fonts.F1
        assert helvetica.Subtype == Name.TrueType
        assert str(helvetica.BaseFont).endswith("+LiberationSans")
        assert helvetica.Encoding == Name.WinAnsiEncoding
        assert helvetica[SUBSTITUTED_FOR] == Name.Helvetica
        program = helvetica.FontDescriptor.FontFile2.read_bytes()
        ttf = TTFont(io.BytesIO(program))
        assert (3, 1) in {(t.platformID, t.platEncID) for t in ttf["cmap"].tables}
        # Widths agree with the embedded program (7.21.5).
        cmap, scale = ttf.getBestCmap(), 1000 / ttf["head"].unitsPerEm
        first = int(helvetica.FirstChar)
        for char in "Café€5":
            code = char.encode("cp1252")[0]
            width = ttf["hmtx"][cmap[ord(char)]][0] * scale
            assert abs(float(helvetica.Widths[code - first]) - width) <= 0.5

        # The standard encoding's quoteright stays a right quote under WinAnsi.
        times = fonts.F2
        assert times.Encoding.BaseEncoding == Name.WinAnsiEncoding
        differences: list[Any] = list(times.Encoding.Differences)
        assert differences[differences.index(0x27) + 1] == Name.quoteright
        assert int(times.FontDescriptor.Flags) & 64  # italic

        arial = fonts.F3
        assert "Bold" in str(arial.BaseFont)
        assert int(arial.FirstChar) == 32 and int(arial.LastChar) == 122

        # Running it again changes nothing.
        assert embed_missing_fonts(pdf).substituted == []

        out = io.BytesIO()
        pdf.save(out)
    with pikepdf.open(io.BytesIO(out.getvalue())) as saved:
        report = font_report(saved)
    assert ("Helvetica", "LiberationSans") in report.substituted
    assert sorted(report.unembedded) == ["Calibri", "Symbol"]


def test_output_is_deterministic() -> None:
    def run() -> bytes:
        with pikepdf.open(io.BytesIO(_source())) as pdf:
            embed_missing_fonts(pdf)
            out = io.BytesIO()
            pdf.save(out, deterministic_id=True)
            return out.getvalue()

    assert run() == run()


def test_merge_reports_fonts_in_headers() -> None:
    with pikepdf.open(io.BytesIO(_source())) as pdf:
        embed_missing_fonts(pdf)
        out = io.BytesIO()
        pdf.save(out)
    headers = PipelineApp.font_headers(out.getvalue())
    assert "Helvetica=LiberationSans" in headers["X-Fonts-Substituted"].split(",")
    assert sorted(headers["X-Fonts-Unembedded"].split(",")) == ["Calibri", "Symbol"]
    assert PipelineApp.font_headers(b"not a pdf") == {}


# --- Width-fitted stand-ins for other missing fonts --------------------------------


def _other_fonts() -> bytes:
    """Missing fonts with no same-width Liberation family, as Word leaves them."""
    pdf = pikepdf.new()
    pdf.add_blank_page(page_size=(612, 792))
    widths = [300 + (code % 7) * 60 for code in range(32, 123)]  # not Liberation's

    def truetype(name: str, flags: int) -> Dictionary:
        return pdf.make_indirect(
            _font(
                Subtype=Name.TrueType,
                BaseFont=Name("/" + name),
                FirstChar=32,
                LastChar=122,
                Widths=Array(widths),
                Encoding=Name.WinAnsiEncoding,
                FontDescriptor=Dictionary(
                    Type=Name.FontDescriptor,
                    FontName=Name("/" + name),
                    Flags=flags,
                    FontBBox=Array([0, -200, 1000, 900]),
                    ItalicAngle=0,
                    Ascent=900,
                    Descent=-200,
                    CapHeight=700,
                    StemV=80,
                ),
            )
        )

    pdf.pages[0].Resources = Dictionary(
        Font=Dictionary(
            F1=truetype("Tahoma", 32),
            F2=truetype("Digital-7Mono", 32),
            F3=truetype("Wingdings-Regular", 4),
        )
    )
    pdf.pages[0].Contents = pdf.make_stream(
        b"BT /F1 12 Tf 72 720 Td (Tahoma text) Tj ET "
        b"BT /F2 12 Tf 72 700 Td (CAP OPEN) Tj ET "
        b"BT /F3 12 Tf 72 680 Td (abc) Tj ET"
    )
    out = io.BytesIO()
    pdf.save(out, deterministic_id=True)
    return out.getvalue()


@pytest.mark.parametrize(
    ("name", "flags", "stem"),
    [
        ("Tahoma", 32, "LiberationSans-Regular"),
        ("Tahoma-Bold", 32, "LiberationSans-Bold"),
        ("Digital-7Mono", 32, "LiberationMono-Regular"),
        ("Consolas", 33, "LiberationMono-Regular"),
        ("Georgia,Italic", 34, "LiberationSerif-Italic"),
        ("BookAntiqua", 34, "LiberationSerif-Regular"),
        ("Calibri", 32, "LiberationSans-Regular"),
        ("Wingdings-Regular", 4, None),
        ("SymbolMT", 32, None),
        ("ZapfDingbats", 32, None),
        ("SomeIconFont", 4, None),  # symbolic flag
    ],
)
def test_fitted_stand_in_family(name: str, flags: int, stem: str | None) -> None:
    assert fitted_stand_in(name, Dictionary(Flags=flags)) == stem


def test_other_fonts_get_glyphs_fitted_to_their_widths() -> None:
    with pikepdf.open(io.BytesIO(_other_fonts())) as pdf:
        report = embed_missing_fonts(pdf)
        assert report.substituted == []
        assert sorted(report.fitted) == [
            ("Digital-7Mono", "MPAFittedMono-Regular"),
            ("Tahoma", "MPAFittedSans-Regular"),
        ]
        assert report.unembedded == ["Wingdings-Regular"]

        tahoma = pdf.pages[0].Resources.Font.F1
        assert bool(tahoma[WIDTH_FITTED])
        assert tahoma[SUBSTITUTED_FOR] == Name("/Tahoma")
        ttf = TTFont(io.BytesIO(tahoma.FontDescriptor.FontFile2.read_bytes()))
        # A modified font may not carry the OFL's reserved names.
        for record in ttf["name"].names:
            if record.nameID in (1, 3, 4, 6):
                text = record.toUnicode()
                assert not any(r in text for r in ("Liberation", "Arimo", "Tinos"))
        assert any("Open Font License" in r.toUnicode() for r in ttf["name"].names)
        cmap, scale = ttf.getBestCmap(), 1000 / ttf["head"].unitsPerEm
        first = int(tahoma.FirstChar)
        assert first == 32
        # The embedded program's widths are the PDF's original widths (7.21.5).
        for char in "Tahoma text":
            code = ord(char)
            advance = ttf["hmtx"][cmap[code]][0] * scale
            assert abs(advance - (300 + (code % 7) * 60)) <= 1
            assert abs(float(tahoma.Widths[code - first]) - advance) <= 1

        out = io.BytesIO()
        pdf.save(out)
    with pikepdf.open(io.BytesIO(out.getvalue())) as saved:
        again = font_report(saved)
    assert sorted(again.fitted) == sorted(report.fitted)
    assert again.substituted == []
    assert again.unembedded == ["Wingdings-Regular"]
    headers = PipelineApp.font_headers(out.getvalue())
    assert sorted(headers["X-Fonts-Fitted"].split(",")) == [
        "Digital-7Mono=MPAFittedMono-Regular",
        "Tahoma=MPAFittedSans-Regular",
    ]


def test_a_font_without_widths_is_not_fitted() -> None:
    # Nothing to fit to: Calibri in _source() has no /Widths and stays listed.
    with pikepdf.open(io.BytesIO(_source())) as pdf:
        report = embed_missing_fonts(pdf)
    assert report.fitted == []
    assert "Calibri" in report.unembedded
