"""Behaviour specific to the fake engine."""

from __future__ import annotations

import io

import pikepdf

from mpa_pipeline.engines import get_engine
from mpa_pipeline.engines.fake import SCANNED_PAGE_ALT, FakeEngine
from mpa_pipeline.models import DocMeta, PageText, Profile, TagOptions, TextBlock

OPTIONS = TagOptions(profile=Profile.PDF_UA1_STANDARD, page_number=1)


def _children(data: bytes) -> list[tuple[str, str | None]]:
    with pikepdf.open(io.BytesIO(data)) as pdf:
        result: list[tuple[str, str | None]] = []
        for element in pdf.Root.StructTreeRoot.K.K:
            alt = element.get("/Alt")
            result.append((str(element.S), None if alt is None else str(alt)))
        return result


def test_registry_returns_the_fake_engine() -> None:
    engine = get_engine("fake")
    assert isinstance(engine, FakeEngine)
    assert engine.name == "fake"


def test_scanned_page_without_text_needs_ocr(scanned_pages: list[bytes]) -> None:
    tagged = FakeEngine().tag_page(scanned_pages[0], None, OPTIONS)
    assert tagged.ocr_required is True
    assert _children(tagged.pdf) == [("/Figure", SCANNED_PAGE_ALT)]


def test_page_text_drives_structure_and_language(scanned_pages: list[bytes]) -> None:
    text = PageText(
        page_number=1,
        lang="fr",
        source="textract",
        confidence=0.91,
        blocks=(
            TextBlock(text="Titre", kind="heading", level=2),
            TextBlock(text="Un paragraphe.", kind="paragraph"),
            TextBlock(text="Un point", kind="list_item"),
        ),
    )
    tagged = FakeEngine().tag_page(scanned_pages[0], text, OPTIONS)
    assert tagged.ocr_required is False
    assert tagged.struct_elements == 3
    assert [kind for kind, _ in _children(tagged.pdf)] == ["/H2", "/P", "/LI"]
    with pikepdf.open(io.BytesIO(tagged.pdf)) as pdf:
        assert str(pdf.Root.Lang) == "fr"


def test_born_digital_page_without_page_text_gets_one_paragraph(
    born_digital_pages: list[bytes],
) -> None:
    tagged = FakeEngine().tag_page(born_digital_pages[0], None, OPTIONS)
    assert _children(tagged.pdf) == [("/P", None)]


def test_merge_keeps_each_pages_elements_in_order(
    born_digital_pages: list[bytes], scanned_pages: list[bytes]
) -> None:
    engine = FakeEngine()
    first = engine.tag_page(born_digital_pages[0], None, OPTIONS)
    second = engine.tag_page(
        scanned_pages[0],
        None,
        TagOptions(profile=Profile.PDF_UA1_STANDARD, page_number=2),
    )
    merged = engine.merge(
        [second, first], DocMeta(title="Mixed", lang="en", profile=Profile.FORMS)
    )
    assert _children(merged) == [("/P", None), ("/Figure", SCANNED_PAGE_ALT)]
    with pikepdf.open(io.BytesIO(merged)) as pdf:
        pages = [page.objgen for page in pdf.pages]
        owners = [element.Pg.objgen for element in pdf.Root.StructTreeRoot.K.K]
        assert owners == pages


def test_html_first_merge_has_no_pdfua_part(born_digital_pages: list[bytes]) -> None:
    engine = FakeEngine()
    tagged = engine.tag_page(born_digital_pages[0], None, OPTIONS)
    merged = engine.merge(
        [tagged], DocMeta(title="HTML", lang="en", profile=Profile.HTML_FIRST)
    )
    with pikepdf.open(io.BytesIO(merged)) as pdf:
        assert "pdfuaid:part" not in pdf.open_metadata()


def test_tagged_page_repr_hides_document_bytes(born_digital_pages: list[bytes]) -> None:
    tagged = FakeEngine().tag_page(born_digital_pages[0], None, OPTIONS)
    assert "pdf=" not in repr(tagged)
