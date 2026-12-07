"""The structure tree: build it from nodes, and read it back into nodes.

A page is tagged as a list of ``Node`` trees whose leaves are marked-content ids
on that page (``int``) or annotations (``AnnotRef``). ``write_tree`` turns the
nodes of every page of a document into ``/StructTreeRoot`` with a correct
``/ParentTree``, page ``/StructParents`` and annotation ``/StructParent`` keys;
``read_tree`` turns a tree written by ``write_tree`` back into nodes, which is
how ``merge`` joins single tagged pages without copying objects between files.
"""

from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass, field

import pikepdf
from pikepdf import Array, Dictionary, Name, Pdf, String

#: Private key carrying a heading's font size from tag_page to merge; merge drops it.
SIZE_KEY = "/MPAFontSize"


@dataclass(frozen=True)
class AnnotRef:
    """An annotation of the page, by its index in the page's ``/Annots``."""

    index: int


Kid = "Node | int | AnnotRef"


@dataclass
class Node:
    type: str
    kids: list[Node | int | AnnotRef] = field(default_factory=list)
    alt: str | None = None
    #: Attribute dictionaries, e.g. {"O": "Table", "Scope": "Column"}.
    attributes: dict[str, str] | None = None
    font_size: float | None = None
    lang: str | None = None

    def walk(self) -> list[Node]:
        out = [self]
        for kid in self.kids:
            if isinstance(kid, Node):
                out.extend(kid.walk())
        return out

    def mcids(self) -> list[int]:
        out: list[int] = []
        for kid in self.kids:
            if isinstance(kid, int):
                out.append(kid)
            elif isinstance(kid, Node):
                out.extend(kid.mcids())
        return out


@dataclass
class PageNodes:
    page: pikepdf.Page
    nodes: list[Node]


def _attributes(pdf: Pdf, attributes: dict[str, str]) -> Dictionary:
    owner = attributes.get("O", "Layout")
    entries: dict[str, object] = {"/O": Name("/" + owner)}
    for key, value in attributes.items():
        if key != "O":
            entries["/" + key] = int(value) if value.isdigit() else Name("/" + value)
    return Dictionary(entries)


def write_tree(pdf: Pdf, pages: Sequence[PageNodes], *, keep_sizes: bool) -> int:
    """Replace the structure tree; return the number of structure elements."""
    root = pdf.make_indirect(Dictionary(Type=Name.StructTreeRoot))
    document = pdf.make_indirect(
        Dictionary(Type=Name.StructElem, S=Name.Document, P=root)
    )
    nums = Array()
    count = 0
    annot_keys: list[tuple[pikepdf.Object, pikepdf.Object]] = []

    for key, page_nodes in enumerate(pages):
        page = page_nodes.page
        by_mcid: dict[int, pikepdf.Object] = {}
        annots = page.obj.get("/Annots")
        annot_list = list(annots) if isinstance(annots, Array) else []

        def build(
            node: Node,
            parent: pikepdf.Object,
            page: pikepdf.Page = page,
            by_mcid: dict[int, pikepdf.Object] = by_mcid,
            annot_list: list[pikepdf.Object] = annot_list,
        ) -> pikepdf.Object:
            nonlocal count
            elem = pdf.make_indirect(
                Dictionary(
                    Type=Name.StructElem, S=Name("/" + node.type), P=parent, Pg=page.obj
                )
            )
            count += 1
            if node.alt is not None:
                elem.Alt = String(node.alt)
            if node.lang:
                elem.Lang = String(node.lang)
            if node.attributes:
                elem.A = _attributes(pdf, node.attributes)
            if keep_sizes and node.font_size:
                elem[SIZE_KEY] = node.font_size
            kids = Array()
            for kid in node.kids:
                if isinstance(kid, Node):
                    kids.append(build(kid, elem))
                elif isinstance(kid, AnnotRef):
                    if kid.index >= len(annot_list):
                        continue
                    annot = annot_list[kid.index]
                    kids.append(Dictionary(Type=Name.OBJR, Obj=annot, Pg=page.obj))
                    annot_keys.append((annot, elem))
                else:
                    kids.append(kid)
                    by_mcid[kid] = elem
            elem.K = kids
            return elem

        children = [build(node, document) for node in page_nodes.nodes]
        if "/K" in document:
            existing = document.K
            for child in children:
                existing.append(child)
        else:
            document.K = Array(children)
        if by_mcid:
            top = max(by_mcid)
            nums.append(key)
            nums.append(
                pdf.make_indirect(
                    Array(
                        [
                            by_mcid.get(i, pikepdf.Object.parse(b"null"))
                            for i in range(top + 1)
                        ]
                    )
                )
            )
        page.obj.StructParents = key
        if annot_list:
            page.obj.Tabs = Name.S

    next_key = len(pages)
    for annot, elem in annot_keys:
        annot.StructParent = next_key
        nums.append(next_key)
        nums.append(elem)
        next_key += 1
    if "/K" not in document:
        document.K = Array()
    root.K = document
    root.ParentTree = pdf.make_indirect(Dictionary(Nums=nums))
    root.ParentTreeNextKey = next_key
    pdf.Root.StructTreeRoot = root
    pdf.Root.MarkInfo = Dictionary(Marked=True, Suspects=False)
    return count + 1  # the Document element


def clear_tree(pdf: Pdf) -> None:
    """Remove any structure tree and the keys that point into it."""
    if "/StructTreeRoot" in pdf.Root:
        del pdf.Root["/StructTreeRoot"]
    for page in pdf.pages:
        if "/StructParents" in page.obj:
            del page.obj["/StructParents"]
        annots = page.obj.get("/Annots")
        if isinstance(annots, Array):
            for annot in annots:
                if isinstance(annot, Dictionary) and "/StructParent" in annot:
                    del annot["/StructParent"]


def read_tree(pdf: Pdf) -> list[Node]:
    """The Document element's children of a single-page file, as nodes."""
    root = pdf.Root.get("/StructTreeRoot")
    if root is None:
        return []
    page = pdf.pages[0]
    annots = page.obj.get("/Annots")
    annot_ids = (
        {annot.objgen: i for i, annot in enumerate(annots)}
        if isinstance(annots, Array)
        else {}
    )

    def read(elem: pikepdf.Object) -> Node:
        alt = elem.get("/Alt")
        lang = elem.get("/Lang")
        size = elem.get(SIZE_KEY)
        attributes: dict[str, str] | None = None
        a = elem.get("/A")
        if isinstance(a, Dictionary):
            attributes = {k.lstrip("/"): str(v).lstrip("/") for k, v in a.items()}
        node = Node(
            type=str(elem.S).lstrip("/"),
            alt=None if alt is None else str(alt),
            attributes=attributes,
            font_size=float(size) if size is not None else None,
            lang=None if lang is None else str(lang),
        )
        kids = elem.get("/K")
        items = (
            list(kids) if isinstance(kids, Array) else ([] if kids is None else [kids])
        )
        for kid in items:
            if isinstance(kid, int) or (
                isinstance(kid, pikepdf.Object)
                and kid._type_code == pikepdf.ObjectType.integer
            ):
                node.kids.append(int(kid))
            elif isinstance(kid, Dictionary):
                kind = str(kid.get("/Type", ""))
                if kind == "/MCR":
                    node.kids.append(int(kid.MCID))
                elif kind == "/OBJR":
                    index = annot_ids.get(kid.Obj.objgen)
                    if index is not None:
                        node.kids.append(AnnotRef(index))
                else:
                    node.kids.append(read(kid))
        return node

    document = root.get("/K")
    if isinstance(document, Array):
        document = document[0] if len(document) else None
    if document is None:
        return []
    kids = document.get("/K")
    items = list(kids) if isinstance(kids, Array) else ([] if kids is None else [kids])
    return [read(kid) for kid in items if isinstance(kid, Dictionary)]


def relevel_headings(nodes: Sequence[Node]) -> None:
    """Heading levels for the whole document: rank by font size, then never skip a level.

    PDF/UA-1 does not allow a jump from H1 to H3; the first heading is H1.
    """
    headings = [
        n
        for root in nodes
        for n in root.walk()
        if n.type in {f"H{i}" for i in range(1, 7)}
    ]
    if not headings:
        return
    sizes = sorted(
        {round(h.font_size * 2) / 2 for h in headings if h.font_size}, reverse=True
    )
    previous = 0
    for heading in headings:
        if heading.font_size:
            rank = sizes.index(round(heading.font_size * 2) / 2) + 1
        else:
            rank = int(heading.type[1])
        level = max(1, min(rank, previous + 1, 6))
        heading.type = f"H{level}"
        previous = level
