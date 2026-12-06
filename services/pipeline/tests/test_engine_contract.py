"""The contract every engine adapter must pass (ADR-0003).

These tests take the adapter from the ``engine`` fixture, which is parametrised
over every registered engine, so a new adapter is covered by registering it.
"""

from __future__ import annotations

import io

import pikepdf
import pytest

from mpa_pipeline.engines import EngineAdapter, EngineError
from mpa_pipeline.engines.fake import FakeEngine
from mpa_pipeline.models import (
    PROFILE_PDFUA_PART,
    DocMeta,
    Profile,
    TaggedPage,
    TagOptions,
)

# Static proof that FakeEngine satisfies the protocol under mypy --strict.
_ADAPTER: EngineAdapter = FakeEngine()


def _tag_all(engine: EngineAdapter, pages: list[bytes]) -> list[TaggedPage]:
    return [
        engine.tag_page(
            page,
            None,
            TagOptions(profile=Profile.PDF_UA1_STANDARD, page_number=index),
        )
        for index, page in enumerate(pages, start=1)
    ]


def test_satisfies_protocol_at_runtime(engine: EngineAdapter) -> None:
    assert isinstance(engine, EngineAdapter)
    assert engine.name
    assert engine.version


def test_capabilities_are_stable(engine: EngineAdapter) -> None:
    assert engine.capabilities() == engine.capabilities()
    assert engine.capabilities().max_pages_per_call >= 1


def test_tag_page_returns_a_tagged_single_page(
    engine: EngineAdapter, born_digital_pages: list[bytes]
) -> None:
    for tagged in _tag_all(engine, born_digital_pages):
        with pikepdf.open(io.BytesIO(tagged.pdf)) as pdf:
            assert len(pdf.pages) == 1
            assert bool(pdf.Root.MarkInfo.Marked) is True
            assert "/StructTreeRoot" in pdf.Root
        assert tagged.engine == engine.name
        assert tagged.engine_version == engine.version
        assert tagged.struct_elements >= 1
        assert tagged.ocr_required is False


def test_tag_page_does_not_mutate_input(
    engine: EngineAdapter, born_digital_pages: list[bytes]
) -> None:
    original = born_digital_pages[0]
    snapshot = bytes(original)
    engine.tag_page(
        original, None, TagOptions(profile=Profile.PDF_UA1_STANDARD, page_number=1)
    )
    assert original == snapshot


def test_tag_page_rejects_more_than_one_page(
    engine: EngineAdapter, born_digital_pdf: bytes
) -> None:
    whole = born_digital_pdf
    with pytest.raises(EngineError) as error:
        engine.tag_page(
            whole, None, TagOptions(profile=Profile.PDF_UA1_STANDARD, page_number=1)
        )
    assert error.value.error_code == "INVALID_INPUT"


def test_tag_page_rejects_bytes_that_are_not_a_pdf(engine: EngineAdapter) -> None:
    with pytest.raises(EngineError) as error:
        engine.tag_page(
            b"not a pdf",
            None,
            TagOptions(profile=Profile.PDF_UA1_STANDARD, page_number=1),
        )
    assert error.value.error_code == "INVALID_INPUT"


@pytest.mark.parametrize("profile", [Profile.PDF_UA1_STANDARD, Profile.PDF_UA2_MATH])
def test_merge_builds_a_complete_document(
    engine: EngineAdapter, born_digital_pages: list[bytes], profile: Profile
) -> None:
    tagged = _tag_all(engine, born_digital_pages)
    meta = DocMeta(title="Forty pages", lang="en-US", profile=profile)
    merged = engine.merge(list(reversed(tagged)), meta)

    with pikepdf.open(io.BytesIO(merged)) as pdf:
        assert len(pdf.pages) == 40
        assert str(pdf.Root.Lang) == "en-US"
        assert str(pdf.docinfo.Title) == "Forty pages"
        assert bool(pdf.Root.ViewerPreferences.DisplayDocTitle) is True
        assert bool(pdf.Root.MarkInfo.Marked) is True
        assert "/StructTreeRoot" in pdf.Root
        meta_xmp = pdf.open_metadata()
        assert meta_xmp["dc:title"] == "Forty pages"
        assert meta_xmp["pdfuaid:part"] == str(PROFILE_PDFUA_PART[profile])


def test_merge_orders_pages_by_number(
    engine: EngineAdapter, born_digital_pages: list[bytes]
) -> None:
    tagged = _tag_all(engine, born_digital_pages[:3])
    meta = DocMeta(title="Three", lang="en", profile=Profile.PDF_UA1_STANDARD)
    merged = engine.merge([tagged[2], tagged[0], tagged[1]], meta)
    expected = engine.merge(tagged, meta)
    assert merged == expected


def test_merge_rejects_duplicates_and_empty_input(
    engine: EngineAdapter, born_digital_pages: list[bytes]
) -> None:
    tagged = _tag_all(engine, born_digital_pages[:2])
    meta = DocMeta(title="Dup", lang="en", profile=Profile.PDF_UA1_STANDARD)
    for bad in ([tagged[0], tagged[0]], []):
        with pytest.raises(EngineError) as error:
            engine.merge(bad, meta)
        assert error.value.error_code == "INVALID_INPUT"


def test_merge_accepts_gaps_for_partial_jobs(
    engine: EngineAdapter, born_digital_pages: list[bytes]
) -> None:
    tagged = _tag_all(engine, born_digital_pages[:4])
    meta = DocMeta(title="Partial", lang="en", profile=Profile.PDF_UA1_STANDARD)
    merged = engine.merge([tagged[0], tagged[3]], meta)
    with pikepdf.open(io.BytesIO(merged)) as pdf:
        assert len(pdf.pages) == 2
