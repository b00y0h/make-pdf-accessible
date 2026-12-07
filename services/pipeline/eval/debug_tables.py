"""Print how the Docling and heuristic layouts see a document's tables (CI notices).

``python eval/debug_tables.py nics-background-checks-2015-11.pdf ...``: for each
page, Docling's table regions and first cells, the heuristic's tables, each
table's cell fill, the hybrid's choice and some text items in the table. Used to
debug the Docling table mapping where Docling's models can run (GitHub's runners).
"""

from __future__ import annotations

import io
import sys
from pathlib import Path

import pikepdf

from mpa_pipeline.engines.inhouse.content import interpret
from mpa_pipeline.engines.inhouse.layout import heuristic_layout
from mpa_pipeline.engines.inhouse.layout_docling import DoclingLayout
from mpa_pipeline.engines.inhouse.layout_hybrid import combine, table_fill
from mpa_pipeline.engines.inhouse.tagger import fill_text
from mpa_pipeline.tasks.split import split_pdf

HERE = Path(__file__).resolve().parent


def _r(box: tuple[float, float, float, float]) -> str:
    return "(" + ",".join(f"{v:.0f}" for v in box) + ")"


def main(argv: list[str]) -> int:
    docling = DoclingLayout()
    for name in argv[1:]:
        lines: list[str] = []
        for number, page_pdf in enumerate(
            split_pdf((HERE / "corpus" / name).read_bytes()).pages, start=1
        ):
            with pikepdf.open(io.BytesIO(page_pdf)) as pdf:
                content = interpret(pdf.pages[0])
            fill_text(page_pdf, content)
            lines.append(
                f"page {number} size {content.width:.0f}x{content.height:.0f} origin {content.origin}"
            )
            d = docling.analyse(page_pdf, content)
            h = heuristic_layout(content)
            for region in d.regions:
                if region.role != "Table":
                    continue
                lines.append(
                    f"docling table {region.id} {_r(region.bbox)} cells={len(region.cells)} fill={table_fill(region, content):.2f}"
                )
                for cell in region.cells[:8]:
                    lines.append(
                        f"  cell r{cell.row} c{cell.col} rs{cell.row_span} cs{cell.col_span} h={cell.header} {_r(cell.bbox)}"
                    )
                inside = [
                    i
                    for i in content.items
                    if i.kind == "text"
                    and i.text.strip()
                    and region.bbox[0] <= (i.bbox[0] + i.bbox[2]) / 2 <= region.bbox[2]
                    and region.bbox[1] <= (i.bbox[1] + i.bbox[3]) / 2 <= region.bbox[3]
                ]
                lines.append(f"  text items inside: {len(inside)}")
                for item in inside[:8]:
                    lines.append(f"  item {item.text[:20]!r} {_r(item.bbox)}")
            for region in h.regions:
                if region.role == "Table":
                    lines.append(
                        f"heuristic table {region.id} {_r(region.bbox)} cells={len(region.cells)} fill={table_fill(region, content):.2f}"
                    )
            out = combine(d, h, content)
            lines.append(
                "hybrid tables: "
                + ", ".join(
                    f"{r.id} {_r(r.bbox)}" for r in out.regions if r.role == "Table"
                )
            )
        text = " %0A".join(lines)
        for n, i in enumerate(range(0, len(text), 3000), start=1):
            print(f"::notice title=tables {name} {n}::{text[i : i + 3000]}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))
