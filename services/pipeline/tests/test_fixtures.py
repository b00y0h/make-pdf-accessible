"""The committed fixtures match the generator."""

from __future__ import annotations

import importlib.util
from pathlib import Path
from types import ModuleType

import pikepdf

from tests.conftest import FIXTURES


def _load_generator() -> ModuleType:
    spec = importlib.util.spec_from_file_location("generate", FIXTURES / "generate.py")
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def _fingerprint(path: Path) -> list[tuple[bytes, list[bytes]]]:
    """Per page: the content stream and the decoded image data.

    Compared instead of raw bytes, so a pikepdf or qpdf upgrade that changes
    serialisation does not fail the suite while the content stays the same.
    """
    pages: list[tuple[bytes, list[bytes]]] = []
    with pikepdf.open(path) as pdf:
        for page in pdf.pages:
            images = [image.read_bytes() for image in page.get_images().values()]
            pages.append((page.Contents.read_bytes(), images))
    return pages


def test_committed_fixtures_match_the_generator(tmp_path: Path) -> None:
    generator = _load_generator()
    for written in generator.generate(tmp_path):
        committed = FIXTURES / written.name
        assert _fingerprint(written) == _fingerprint(committed), written.name


def test_fixture_shapes() -> None:
    with pikepdf.open(FIXTURES / "born-digital-40p.pdf") as pdf:
        assert len(pdf.pages) == 40
        assert not pdf.pages[0].get_images()
    with pikepdf.open(FIXTURES / "scanned-3p.pdf") as pdf:
        assert len(pdf.pages) == 3
        assert all(len(page.get_images()) == 1 for page in pdf.pages)
