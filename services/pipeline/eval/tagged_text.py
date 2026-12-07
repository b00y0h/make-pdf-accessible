"""Read a tagged PDF back as (structure type, text) in structure-tree order.

The eval uses it to check what a screen reader would meet: which headings,
tables and figures exist, in what order the text comes, and what was left out
as an artifact.
"""

from __future__ import annotations

import io
from collections import defaultdict
from dataclasses import dataclass

import pikepdf

from mpa_pipeline.engines.inhouse.content import interpret
from mpa_pipeline.engines.inhouse.tagger import fill_text
from mpa_pipeline.forms import carry_acroform


@dataclass
class Element:
    type: str
    text: str
    depth: int
    alt: str | None


def _page_texts(pdf: pikepdf.Pdf, data: bytes) -> list[tuple[dict[int, str], str]]:
    """Per page: text by MCID, and the text marked as artifact."""
    out: list[tuple[dict[int, str], str]] = []
    for number, page in enumerate(pdf.pages):
        single = pikepdf.new()
        single.pages.append(page)
        carry_acroform(single, [pdf])
        buffer = io.BytesIO()
        single.save(buffer)
        content = interpret(single.pages[0])
        # interpret drops old marked content from items; re-walk the raw stream for MCIDs
        fill_text(buffer.getvalue(), content)
        by_start = {item.start: item for item in content.items}
        stack: list[int | None] = []
        texts: dict[int, list[str]] = defaultdict(list)
        artifact: list[str] = []
        for index, instruction in enumerate(content.instructions):
            if isinstance(instruction, pikepdf.ContentStreamInlineImage):
                continue
            op = str(instruction.operator)
            if op == "BDC":
                props = instruction.operands[1]
                mcid = (
                    props.get("/MCID")
                    if isinstance(props, pikepdf.Dictionary)
                    else None
                )
                tag = str(instruction.operands[0])
                stack.append(
                    -1
                    if tag == "/Artifact"
                    else (int(mcid) if mcid is not None else None)
                )
            elif op == "BMC":
                stack.append(
                    -1 if str(instruction.operands[0]) == "/Artifact" else None
                )
            elif op == "EMC":
                if stack:
                    stack.pop()
            item = by_start.get(index)
            if item is not None and item.kind == "text":
                current = next((m for m in reversed(stack) if m is not None), None)
                if current == -1:
                    artifact.append(item.text)
                elif current is not None:
                    texts[current].append(item.text)
        out.append(({k: "".join(v) for k, v in texts.items()}, "".join(artifact)))
        del number
    return out


def tagged_elements(data: bytes) -> tuple[list[Element], str]:
    """Leaf-level elements in tree order, and all artifact text."""
    pdf = pikepdf.open(io.BytesIO(data))
    pages = _page_texts(pdf, data)
    page_index = {page.obj.objgen: i for i, page in enumerate(pdf.pages)}
    root = pdf.Root.get("/StructTreeRoot")
    elements: list[Element] = []
    if root is None:
        return elements, " ".join(a for _, a in pages)

    def walk(elem: pikepdf.Object, depth: int, page: int | None) -> str:
        pg = elem.get("/Pg")
        if pg is not None:
            page = page_index.get(pg.objgen, page)
        kids = elem.get("/K")
        items = (
            list(kids)
            if isinstance(kids, pikepdf.Array)
            else ([] if kids is None else [kids])
        )
        index = len(elements)
        stype = str(elem.get("/S", "")).lstrip("/")
        alt = elem.get("/Alt")
        elements.append(Element(stype, "", depth, None if alt is None else str(alt)))
        parts: list[str] = []
        for kid in items:
            if isinstance(kid, int):
                if page is not None:
                    parts.append(pages[page][0].get(kid, ""))
            elif isinstance(kid, pikepdf.Dictionary):
                if str(kid.get("/Type", "")) == "/MCR":
                    parts.append(
                        pages[page][0].get(int(kid.MCID), "")
                        if page is not None
                        else ""
                    )
                elif "/S" in kid:
                    parts.append(walk(kid, depth + 1, page))
        text = " ".join(p for p in parts if p).strip()
        elements[index].text = text
        return text

    document = root.get("/K")
    if isinstance(document, pikepdf.Array):
        for kid in document:
            walk(kid, 0, None)
    elif document is not None:
        walk(document, 0, None)
    return elements, " ".join(a for _, a in pages)
