"""Write the pipeline's PDF fixtures deterministically.

Usage: python tests/fixtures/generate.py [output_dir]

- born-digital-40p.pdf: 40 Letter pages, each with a "Section N" heading and
  three paragraphs in Helvetica, so text-layer detection and page counts can be
  tested.
- scanned-3p.pdf: 3 Letter pages, each a single grey-scale image with no text
  operators, like a scan without OCR.

The files are committed; tests/test_fixtures.py checks they match this script.
"""

from __future__ import annotations

import sys
import zlib
from pathlib import Path

import pikepdf
from pikepdf import Array, Dictionary, Name, Pdf, Stream

LETTER = Array([0, 0, 612, 792])
BORN_DIGITAL = "born-digital-40p.pdf"
SCANNED = "scanned-3p.pdf"
BORN_DIGITAL_PAGES = 40
SCANNED_PAGES = 3


def _escape(text: str) -> str:
    return text.replace("\\", "\\\\").replace("(", "\\(").replace(")", "\\)")


def _text_page(pdf: Pdf, number: int) -> None:
    lines = [f"Section {number}"] + [
        f"Paragraph {index} of section {number}. This page exists to test the pipeline."
        for index in (1, 2, 3)
    ]
    ops = ["BT", "/F1 18 Tf", "72 720 Td", f"({_escape(lines[0])}) Tj", "/F1 11 Tf"]
    for line in lines[1:]:
        ops += ["0 -28 Td", f"({_escape(line)}) Tj"]
    ops.append("ET")
    font = Dictionary(
        Type=Name.Font,
        Subtype=Name.Type1,
        BaseFont=Name.Helvetica,
        Encoding=Name.WinAnsiEncoding,
    )
    page = Dictionary(
        Type=Name.Page,
        MediaBox=LETTER,
        Resources=Dictionary(Font=Dictionary(F1=font)),
        Contents=Stream(pdf, "\n".join(ops).encode("ascii")),
    )
    pdf.pages.append(pikepdf.Page(page))


def _scanned_page(pdf: Pdf, number: int) -> None:
    width, height = 200, 260
    pixels = bytes(
        (x * 3 + y * 5 + number * 40) % 256 for y in range(height) for x in range(width)
    )
    image = Stream(pdf, zlib.compress(pixels, 9))
    image.Type = Name.XObject
    image.Subtype = Name.Image
    image.Width = width
    image.Height = height
    image.ColorSpace = Name.DeviceGray
    image.BitsPerComponent = 8
    image.Filter = Name.FlateDecode
    page = Dictionary(
        Type=Name.Page,
        MediaBox=LETTER,
        Resources=Dictionary(XObject=Dictionary(Im1=image)),
        Contents=Stream(pdf, b"q 612 0 0 792 0 0 cm /Im1 Do Q"),
    )
    pdf.pages.append(pikepdf.Page(page))


def _write(pdf: Pdf, path: Path) -> None:
    for key in list(pdf.docinfo.keys()):
        del pdf.docinfo[key]
    pdf.save(path, deterministic_id=True)


def generate(output_dir: Path) -> list[Path]:
    output_dir.mkdir(parents=True, exist_ok=True)
    born = output_dir / BORN_DIGITAL
    with pikepdf.new() as pdf:
        for number in range(1, BORN_DIGITAL_PAGES + 1):
            _text_page(pdf, number)
        _write(pdf, born)
    scanned = output_dir / SCANNED
    with pikepdf.new() as pdf:
        for number in range(1, SCANNED_PAGES + 1):
            _scanned_page(pdf, number)
        _write(pdf, scanned)
    return [born, scanned]


if __name__ == "__main__":
    target = Path(sys.argv[1]) if len(sys.argv) > 1 else Path(__file__).parent
    for written in generate(target):
        print(written)
