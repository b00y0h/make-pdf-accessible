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
    embed_missing_fonts,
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
