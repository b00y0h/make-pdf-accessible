"""Shared fixtures: the adapter under test and the committed PDF fixtures."""

from __future__ import annotations

import io
from pathlib import Path

import pikepdf
import pytest

from mpa_pipeline.engines import EngineAdapter, available_engines, get_engine

FIXTURES = Path(__file__).parent / "fixtures"


def split_pages(data: bytes) -> list[bytes]:
    """Split a PDF into single-page PDFs, as the pipeline's split step will."""
    pages: list[bytes] = []
    with pikepdf.open(io.BytesIO(data)) as source:
        for page in source.pages:
            with pikepdf.new() as single:
                single.pages.append(page)
                buffer = io.BytesIO()
                single.save(buffer, deterministic_id=True)
                pages.append(buffer.getvalue())
    return pages


@pytest.fixture(params=available_engines())
def engine(request: pytest.FixtureRequest) -> EngineAdapter:
    """Every registered adapter; new engines join the contract tests by registering."""
    name: str = request.param
    return get_engine(name)


@pytest.fixture(scope="session")
def born_digital_pdf() -> bytes:
    return (FIXTURES / "born-digital-40p.pdf").read_bytes()


@pytest.fixture(scope="session")
def born_digital_pages() -> list[bytes]:
    return split_pages((FIXTURES / "born-digital-40p.pdf").read_bytes())


@pytest.fixture(scope="session")
def scanned_pages() -> list[bytes]:
    return split_pages((FIXTURES / "scanned-3p.pdf").read_bytes())
