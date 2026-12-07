"""Text drawn inside form XObjects is found, inlined and tagged.

Chrome's print-to-PDF draws each page inside one form XObject. Before this was
handled, such pages were flagged as having no text layer, sent to OCR, and
the in-house engine hid every word as an artifact.
"""

from __future__ import annotations

import io

import pikepdf
import pytest
from pikepdf import Dictionary, Name

from mpa_pipeline.engines.inhouse import InhouseEngine
from mpa_pipeline.engines.inhouse.advisor import NoAdvisor
from mpa_pipeline.engines.inhouse.layout import HeuristicLayout
from mpa_pipeline.models import Profile, TagOptions
from mpa_pipeline.tasks.split import split_pdf
from mpa_pipeline.xobjects import inline_text_forms, shows_text


def _font(pdf: pikepdf.Pdf, base: str) -> pikepdf.Object:
    return pdf.make_indirect(
        Dictionary(Type=Name.Font, Subtype=Name.Type1, BaseFont=Name("/" + base))
    )


def _form(
    pdf: pikepdf.Pdf,
    content: bytes,
    resources: Dictionary | None,
    bbox: list[float],
    matrix: list[float] | None = None,
) -> pikepdf.Object:
    form = pikepdf.Stream(pdf, content)
    form.Type = Name.XObject
    form.Subtype = Name.Form
    form.BBox = bbox
    if matrix is not None:
        form.Matrix = matrix
    if resources is not None:
        form.Resources = resources
    return pdf.make_indirect(form)


def _chrome_like() -> bytes:
    """Text two forms deep, with a font name the page also uses for another font."""
    pdf = pikepdf.new()
    page = pdf.add_blank_page(page_size=(612, 792))
    inner = _form(
        pdf,
        b"BT /F1 11 Tf 0 0 Td (Owner: Alexander Properties LLC) Tj ET",
        Dictionary(Font=Dictionary(F1=_font(pdf, "Times-Roman"))),
        [0, -5, 400, 20],
        matrix=[1, 0, 0, 1, 72, 600],
    )
    outer = _form(
        pdf,
        b"BT /F1 18 Tf 72 700 Td (Property Summary) Tj ET /Fm0 Do"
        b" 0.8 g 72 580 300 1 re f",
        Dictionary(
            Font=Dictionary(F1=_font(pdf, "Helvetica-Bold")),
            XObject=Dictionary(Fm0=inner),
        ),
        [0, 0, 612, 792],
    )
    page.obj.Resources = Dictionary(
        Font=Dictionary(F1=_font(pdf, "Courier")),
        XObject=Dictionary(X11=outer),
    )
    page.obj.Contents = pdf.make_stream(
        b"BT /F1 8 Tf 72 40 Td (page footer) Tj ET q /X11 Do Q"
    )
    out = io.BytesIO()
    pdf.save(out, deterministic_id=True)
    return out.getvalue()


def _only_in_form() -> bytes:
    """No text in the page's own stream at all, as Chrome writes it."""
    pdf = pikepdf.new()
    page = pdf.add_blank_page(page_size=(612, 792))
    form = _form(
        pdf,
        b"BT /F1 12 Tf 72 700 Td (Tax Parcel ID: 55-1-0-30-0) Tj ET",
        None,  # inherits the page's resources
        [0, 0, 612, 792],
    )
    page.obj.Resources = Dictionary(
        Font=Dictionary(F1=_font(pdf, "Helvetica")), XObject=Dictionary(X0=form)
    )
    page.obj.Contents = pdf.make_stream(b"/X0 Do")
    out = io.BytesIO()
    pdf.save(out, deterministic_id=True)
    return out.getvalue()


def _image_form() -> bytes:
    pdf = pikepdf.new()
    page = pdf.add_blank_page(page_size=(612, 792))
    form = _form(pdf, b"0 0 1 rg 0 0 100 100 re f", Dictionary(), [0, 0, 100, 100])
    page.obj.Resources = Dictionary(XObject=Dictionary(Logo=form))
    page.obj.Contents = pdf.make_stream(b"q 1 0 0 1 50 50 cm /Logo Do Q")
    out = io.BytesIO()
    pdf.save(out, deterministic_id=True)
    return out.getvalue()


def _render(data: bytes) -> bytes:
    import pypdfium2 as pdfium

    from mpa_pipeline.pdfium_lock import PDFIUM

    with PDFIUM:
        doc = pdfium.PdfDocument(data)
        try:
            image = doc[0].render(scale=1).to_pil().convert("L")
            return bytes(image.tobytes())
        finally:
            doc.close()


def _ops(page: pikepdf.Page) -> list[str]:
    return [str(i.operator) for i in pikepdf.parse_content_stream(page)]


def test_text_inside_nested_forms_counts_as_a_text_layer() -> None:
    assert split_pdf(_only_in_form()).has_text_layer == [True]
    with pikepdf.open(io.BytesIO(_chrome_like())) as pdf:
        assert shows_text(pdf.pages[0])
    assert split_pdf(_image_form()).has_text_layer == [False]


def test_inlining_keeps_the_page_looking_the_same() -> None:
    for source in (_chrome_like(), _only_in_form()):
        with pikepdf.open(io.BytesIO(source)) as pdf:
            assert inline_text_forms(pdf, pdf.pages[0])
            assert "Do" not in _ops(pdf.pages[0])
            out = io.BytesIO()
            pdf.save(out)
        before, after = _render(source), _render(out.getvalue())
        assert max(abs(a - b) for a, b in zip(before, after, strict=True)) <= 2


def test_inlined_fonts_keep_their_own_font() -> None:
    with pikepdf.open(io.BytesIO(_chrome_like())) as pdf:
        inline_text_forms(pdf, pdf.pages[0])
        fonts = pdf.pages[0].Resources.Font
        used = [
            str(fonts[str(i.operands[0])].BaseFont)
            for i in pikepdf.parse_content_stream(pdf.pages[0])
            if str(i.operator) == "Tf"
        ]
    assert used == ["/Courier", "/Helvetica-Bold", "/Times-Roman"]


def test_forms_without_text_stay_forms() -> None:
    with pikepdf.open(io.BytesIO(_image_form())) as pdf:
        assert not inline_text_forms(pdf, pdf.pages[0])
        assert "Do" in _ops(pdf.pages[0])


@pytest.mark.parametrize("source", [_chrome_like, _only_in_form])
def test_engine_tags_text_from_forms(source: object) -> None:
    assert callable(source)
    engine = InhouseEngine(layout=HeuristicLayout(), advisor=NoAdvisor())
    page = engine.tag_page(
        source(), None, TagOptions(profile=Profile.PDF_UA1_STANDARD, page_number=1)
    )
    assert not page.ocr_required
    with pikepdf.open(io.BytesIO(page.pdf)) as pdf:
        kinds = [
            str(kid.S)
            for kid in pdf.Root.StructTreeRoot.K.K
            if isinstance(kid, Dictionary)
        ]
        tagged = [
            str(i.operands[0])
            for i in pikepdf.parse_content_stream(pdf.pages[0])
            if str(i.operator) == "BDC"
        ]
    assert kinds and all(k != "/Figure" for k in kinds)
    assert any(t in ("/P", "/H1", "/H2", "/H3") for t in tagged)
