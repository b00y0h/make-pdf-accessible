"""OCR for scanned pages (Pipeline Spec 5B): OCRmyPDF with Tesseract.

The ``remediate`` Workflow calls this for each page that has no text layer,
before the tag step. ``ocr_page`` returns the page with an invisible text layer
added and the recognised text as a ``PageText`` (paragraph blocks and a mean
word confidence), which the engine adapter's ``tag_page`` takes as input.

Only open tools run here: OCRmyPDF (MPL-2.0) rasterises pages with pypdfium2
(Apache-2.0/BSD) and calls Tesseract (Apache-2.0). Ghostscript (AGPL) is not
used: ``--output-type pdf`` skips PDF/A conversion and ``--rasterizer pypdfium``
skips Ghostscript rasterising.

OCRmyPDF runs as a subprocess (one per page) with its temporary folder kept, so
the per-word confidences in Tesseract's hOCR can be read back.
"""

from __future__ import annotations

import functools
import importlib.metadata
import importlib.util
import os
import shutil
import subprocess
import sys
import tempfile
from dataclasses import dataclass
from html.parser import HTMLParser
from pathlib import Path

from mpa_pipeline.engines.base import EngineError
from mpa_pipeline.models import PageText, TextBlock

ENGINE_NAME = "ocrmypdf"

# ISO 639-1 (the document's /Lang) to Tesseract's language data names.
ISO_TO_TESSERACT = {
    "ar": "ara",
    "de": "deu",
    "en": "eng",
    "es": "spa",
    "fr": "fra",
    "it": "ita",
    "ja": "jpn",
    "ko": "kor",
    "nl": "nld",
    "pl": "pol",
    "pt": "por",
    "ru": "rus",
    "vi": "vie",
    "zh": "chi_sim",
}

# OCRmyPDF exit codes (ocrmypdf.ExitCode) that mean the input is at fault.
_BAD_INPUT = {2: "INVALID_INPUT", 8: "ENCRYPTED_PDF"}


@dataclass(frozen=True)
class OcrResult:
    pdf: bytes
    page_text: PageText
    confidence: float | None
    words: int
    engine: str
    engine_version: str
    tesseract_lang: str


def ocr_available() -> bool:
    """True when OCRmyPDF and the tesseract binary are both installed."""
    return (
        importlib.util.find_spec("ocrmypdf") is not None
        and shutil.which("tesseract") is not None
    )


@functools.cache
def tesseract_version() -> str:
    out = subprocess.run(
        ["tesseract", "--version"], capture_output=True, text=True, check=True
    )
    first = (out.stdout or out.stderr).splitlines()[0]
    return first.split()[-1]


@functools.cache
def installed_languages() -> frozenset[str]:
    out = subprocess.run(
        ["tesseract", "--list-langs"], capture_output=True, text=True, check=True
    )
    lines = (out.stdout or out.stderr).splitlines()
    return frozenset(line.strip() for line in lines[1:] if line.strip())


def engine_version() -> str:
    """OCRmyPDF and Tesseract versions, e.g. ``17.15.1+tesseract-5.3.4``."""
    return f"{importlib.metadata.version('ocrmypdf')}+tesseract-{tesseract_version()}"


def tesseract_lang(lang: str) -> str:
    """The Tesseract language for a BCP 47 tag, falling back to English."""
    base = lang.split("-")[0].lower()
    wanted = ISO_TO_TESSERACT.get(base, "eng")
    available = installed_languages()
    if wanted in available:
        return wanted
    if "eng" in available:
        return "eng"
    raise EngineError("OCR_UNAVAILABLE", "no Tesseract language data is installed")


class _HocrParser(HTMLParser):
    """Collects paragraphs of words, with Tesseract's word confidences."""

    def __init__(self) -> None:
        super().__init__()
        self.paragraphs: list[list[str]] = []
        self.confidences: list[int] = []
        self._stack: list[str] = []
        self._word: list[str] | None = None

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        values = dict(attrs)
        classes = (values.get("class") or "").split()
        self._stack.append(tag)
        if "ocr_par" in classes:
            self.paragraphs.append([])
        elif "ocrx_word" in classes:
            self._word = []
            for part in (values.get("title") or "").split(";"):
                key, _, value = part.strip().partition(" ")
                if key == "x_wconf" and value.strip().isdigit():
                    self.confidences.append(int(value.strip()))

    def handle_endtag(self, tag: str) -> None:
        if not self._stack:
            return
        self._stack.pop()
        if self._word is not None and tag == "span":
            text = "".join(self._word).strip()
            if text and self.paragraphs:
                self.paragraphs[-1].append(text)
            self._word = None

    def handle_data(self, data: str) -> None:
        if self._word is not None:
            self._word.append(data)


def parse_hocr(hocr: str) -> tuple[list[str], float | None, int]:
    """(paragraph texts, mean word confidence in [0, 1] or None, word count)."""
    parser = _HocrParser()
    parser.feed(hocr)
    paragraphs = [" ".join(words) for words in parser.paragraphs if words]
    words = sum(len(p) for p in parser.paragraphs)
    confidence = (
        round(sum(parser.confidences) / len(parser.confidences) / 100, 4)
        if parser.confidences
        else None
    )
    return paragraphs, confidence, words


def ocr_page(
    page_pdf: bytes, *, page_number: int, lang: str = "en", timeout: float = 240
) -> OcrResult:
    """Add a text layer to a one-page PDF and return what was recognised."""
    if not ocr_available():
        raise EngineError(
            "OCR_UNAVAILABLE", "OCRmyPDF or the tesseract binary is not installed"
        )
    language = tesseract_lang(lang)
    with tempfile.TemporaryDirectory(prefix="mpa-ocr-") as tmp:
        root = Path(tmp)
        work = root / "work"
        work.mkdir()
        source, output = root / "in.pdf", root / "out.pdf"
        source.write_bytes(page_pdf)
        env = {
            **os.environ,
            # OCRmyPDF keeps its work folder (with the hOCR) under TMPDIR.
            "TMPDIR": str(work),
            # One page per call; concurrency comes from the Workflow's page pool.
            "OMP_THREAD_LIMIT": "1",
        }
        command = [
            sys.executable,
            "-m",
            "ocrmypdf",
            "--output-type",
            "pdf",
            "--rasterizer",
            "pypdfium",
            "--optimize",
            "0",
            "--skip-text",
            "--jobs",
            "1",
            "--keep-temporary-files",
            "--quiet",
            "-l",
            language,
            str(source),
            str(output),
        ]
        try:
            done = subprocess.run(
                command, env=env, capture_output=True, text=True, timeout=timeout
            )
        except subprocess.TimeoutExpired as exc:
            raise RuntimeError(f"OCR timed out after {timeout:.0f}s") from exc
        if done.returncode in _BAD_INPUT:
            raise EngineError(
                _BAD_INPUT[done.returncode],
                f"OCRmyPDF rejected page {page_number}: {done.stderr.strip()[-300:]}",
            )
        if done.returncode != 0:
            raise RuntimeError(
                f"OCRmyPDF exited {done.returncode}: {done.stderr.strip()[-500:]}"
            )
        hocr_files = sorted(work.rglob("*_hocr.hocr"))
        paragraphs: list[str] = []
        confidence: float | None = None
        words = 0
        if hocr_files:
            paragraphs, confidence, words = parse_hocr(
                hocr_files[0].read_text(encoding="utf-8", errors="replace")
            )
        page_text = PageText(
            page_number=page_number,
            lang=lang,
            blocks=tuple(TextBlock(text=text, kind="paragraph") for text in paragraphs),
            source="ocr",
            confidence=confidence,
        )
        return OcrResult(
            pdf=output.read_bytes(),
            page_text=page_text,
            confidence=confidence,
            words=words,
            engine=ENGINE_NAME,
            engine_version=engine_version(),
            tesseract_lang=language,
        )
