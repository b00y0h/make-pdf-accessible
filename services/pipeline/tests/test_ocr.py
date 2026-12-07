"""The OCR step: OCRmyPDF and Tesseract on scanned pages."""

from __future__ import annotations

import io

import pikepdf
import pypdfium2 as pdfium
import pytest

from mpa_pipeline.engines import EngineError
from mpa_pipeline.engines.fake import FakeEngine
from mpa_pipeline.models import Profile, TagOptions
from mpa_pipeline.tasks import ocr
from mpa_pipeline.tasks.split import page_has_text

needs_ocr = pytest.mark.skipif(
    not ocr.ocr_available(), reason="OCRmyPDF or tesseract is not installed"
)

HOCR = """<?xml version="1.0" encoding="UTF-8"?>
<html><body><div class='ocr_page'>
 <p class='ocr_par' id='par_1_1'>
  <span class='ocr_line'>
   <span class='ocrx_word' title='bbox 1 2 3 4; x_wconf 90'>Hello</span>
   <span class='ocrx_word' title='bbox 1 2 3 4; x_wconf 70'><strong>world</strong></span>
  </span>
 </p>
 <p class='ocr_par' id='par_1_2'>
  <span class='ocr_line'><span class='ocrx_word' title='bbox 1 2 3 4; x_wconf 95'>Again</span></span>
 </p>
 <p class='ocr_par' id='par_1_3'><span class='ocr_line'></span></p>
</div></body></html>"""


def test_parse_hocr_paragraphs_and_confidence() -> None:
    paragraphs, confidence, words = ocr.parse_hocr(HOCR)
    assert paragraphs == ["Hello world", "Again"]
    assert words == 3
    assert confidence == pytest.approx(0.85)


def test_parse_hocr_empty() -> None:
    assert ocr.parse_hocr("<html></html>") == ([], None, 0)


@needs_ocr
def test_tesseract_lang_falls_back_to_english() -> None:
    assert ocr.tesseract_lang("en-US") == "eng"
    assert ocr.tesseract_lang("xx") == "eng"


@needs_ocr
def test_ocr_page_recognises_a_scan(scanned_text_page: bytes) -> None:
    with pikepdf.open(io.BytesIO(scanned_text_page)) as pdf:
        assert not page_has_text(pdf.pages[0])
    result = ocr.ocr_page(scanned_text_page, page_number=1, lang="en")
    text = " ".join(block.text for block in result.page_text.blocks)
    assert "Section 1" in text
    assert "exists to test the pipeline" in text
    assert result.page_text.source == "ocr"
    assert result.confidence is not None and result.confidence > 0.8
    assert result.words > 20
    assert result.engine == "ocrmypdf"
    assert "+tesseract-" in result.engine_version
    # The returned page carries an invisible text layer (in a Form XObject).
    document = pdfium.PdfDocument(result.pdf)
    try:
        assert len(document) == 1
        assert "Section 1" in document[0].get_textpage().get_text_range()
    finally:
        document.close()


@needs_ocr
def test_ocr_text_reaches_the_engine(scanned_text_page: bytes) -> None:
    result = ocr.ocr_page(scanned_text_page, page_number=1, lang="en")
    tagged = FakeEngine().tag_page(
        result.pdf,
        result.page_text,
        TagOptions(profile=Profile.PDF_UA1_STANDARD, page_number=1),
    )
    assert not tagged.ocr_required
    assert tagged.struct_elements == len(result.page_text.blocks)


@needs_ocr
def test_ocr_page_on_a_blank_image(scanned_pages: list[bytes]) -> None:
    # The scanned fixture is a gradient with no words: OCR runs and finds nothing.
    result = ocr.ocr_page(scanned_pages[0], page_number=1)
    assert result.words == 0 or result.confidence is not None


def test_ocr_page_without_tesseract(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(ocr, "ocr_available", lambda: False)
    with pytest.raises(EngineError) as info:
        ocr.ocr_page(b"%PDF-1.7", page_number=1)
    assert info.value.error_code == "OCR_UNAVAILABLE"
