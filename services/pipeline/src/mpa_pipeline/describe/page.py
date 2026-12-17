"""The describe step for one tagged page (Pipeline Spec 6, per page in 5B).

Finds the page's ``/Figure`` structure elements, crops each figure's image from
a rendering of the page, asks the describer for alt text and writes it to the
element's ``/Alt``. Every machine-written description is returned with
``needs_review`` set; the Workflow turns those into ``review_items``.

Crops come from pypdfium2 (Apache-2.0/BSD), not PyMuPDF (AGPL). A figure is
matched to its image by, in order: the element's ``/A /BBox`` layout attribute;
the n-th image on the page when the page has as many images as figures; the
whole page otherwise.
"""

from __future__ import annotations

import io
from dataclasses import dataclass, field

import pikepdf
import pypdfium2 as pdfium
import pypdfium2.raw as pdfium_c
from pikepdf import Array, Dictionary, Name, Pdf, String

from mpa_pipeline.describe.describers import Describer, FigureContext, Refused
from mpa_pipeline.describe.models import CropKind, FigureDescription
from mpa_pipeline.engines.base import EngineError
from mpa_pipeline.engines.fake import SCANNED_PAGE_ALT
from mpa_pipeline.pdfium_lock import PDFIUM
from mpa_pipeline.usage import TokenUsage

# Alt text that engines write as a stand-in; the describe step replaces it.
PLACEHOLDER_ALTS = frozenset({"", SCANNED_PAGE_ALT})
MAX_FIGURES_PER_PAGE = 20
# Long edge of a crop sent to the model, in pixels.
MAX_CROP_PX = 1568

Box = tuple[float, float, float, float]  # left, bottom, right, top in PDF points


@dataclass(frozen=True)
class DescribeResult:
    pdf: bytes
    figures: list[FigureDescription]
    usage: TokenUsage = field(default_factory=TokenUsage)


def _children(node: object) -> list[Dictionary]:
    kids = node.get("/K") if isinstance(node, Dictionary) else None
    if kids is None:
        return []
    items = list(kids) if isinstance(kids, Array) else [kids]
    return [item for item in items if isinstance(item, Dictionary)]


def figure_elements(pdf: Pdf) -> list[Dictionary]:
    """``/Figure`` structure elements in document order."""
    root = pdf.Root.get("/StructTreeRoot")
    if root is None:
        return []
    found: list[Dictionary] = []
    stack = list(reversed(_children(root)))
    seen: set[tuple[int, int]] = set()
    while stack:
        node = stack.pop()
        if node.is_indirect:
            if node.objgen in seen:
                continue
            seen.add(node.objgen)
        if node.get("/S") == Name.Figure:
            found.append(node)
        stack.extend(reversed(_children(node)))
    return found


def _bbox(element: Dictionary) -> Box | None:
    attrs = element.get("/A")
    for attr in list(attrs) if isinstance(attrs, Array) else [attrs]:
        if isinstance(attr, Dictionary) and "/BBox" in attr:
            left, bottom, right, top = (float(v) for v in attr.BBox)
            if right > left and top > bottom:
                return (left, bottom, right, top)
    return None


def _render(page: pdfium.PdfPage, box: Box | None) -> bytes:
    width, height = page.get_size()
    left, bottom, right, top = box if box is not None else (0.0, 0.0, width, height)
    left, bottom = max(0.0, left), max(0.0, bottom)
    right, top = min(width, right), min(height, top)
    if right - left < 1 or top - bottom < 1:
        left, bottom, right, top = 0.0, 0.0, width, height
    scale = min(4.0, MAX_CROP_PX / max(right - left, top - bottom))
    with PDFIUM:  # the describer call that follows runs outside the lock
        image = page.render(
            scale=scale, crop=(left, bottom, width - right, height - top)
        ).to_pil()
    buffer = io.BytesIO()
    image.convert("RGB").save(buffer, format="PNG", optimize=True)
    return buffer.getvalue()


def _crop_plan(
    figures: list[Dictionary], images: list[Box]
) -> list[tuple[Box | None, CropKind]]:
    plan: list[tuple[Box | None, CropKind]] = []
    for index, element in enumerate(figures):
        box = _bbox(element)
        if box is not None:
            plan.append((box, "bbox"))
        elif len(images) == len(figures):
            plan.append((images[index], "image"))
        else:
            plan.append((None, "page"))
    return plan


def describe_page(
    page_pdf: bytes,
    *,
    page_number: int,
    lang: str,
    describer: Describer,
    max_figures: int = MAX_FIGURES_PER_PAGE,
) -> DescribeResult:
    """Write alt text to the page's figures; return the page and the outcomes."""
    try:
        pdf = pikepdf.open(io.BytesIO(page_pdf))
    except pikepdf.PdfError as exc:
        raise EngineError("INVALID_INPUT", "the input is not a readable PDF") from exc
    with pdf:
        if len(pdf.pages) != 1:
            raise EngineError(
                "INVALID_INPUT", f"expected one page, got {len(pdf.pages)}"
            )
        figures = figure_elements(pdf)
        if not figures:
            return DescribeResult(pdf=page_pdf, figures=[])

        with PDFIUM:
            document = pdfium.PdfDocument(page_pdf)
            page = document[0]
            images = [
                tuple(float(v) for v in obj.get_bounds())
                for obj in page.get_objects(filter=(pdfium_c.FPDF_PAGEOBJ_IMAGE,))
            ]
            textpage = page.get_textpage()
            page_text = textpage.get_text_range()
        usage = TokenUsage()
        try:
            plan = _crop_plan(figures, images)  # type: ignore[arg-type]
            outcomes: list[FigureDescription] = []
            for index, element in enumerate(figures):
                ref = f"page:{page_number}/figure:{index + 1}"
                base = {
                    "element_ref": ref,
                    "page_number": page_number,
                    "index": index,
                }
                existing = element.get("/Alt")
                if (
                    existing is not None
                    and str(existing).strip() not in PLACEHOLDER_ALTS
                ):
                    outcomes.append(
                        FigureDescription(
                            **base,
                            status="kept",
                            alt=str(existing),
                            needs_review=False,
                            source="document",
                        )
                    )
                    continue
                if index >= max_figures:
                    outcomes.append(
                        FigureDescription(
                            **base,
                            status="skipped",
                            needs_review=True,
                            source=describer.mode,
                            note=f"more than {max_figures} figures on the page",
                        )
                    )
                    continue
                box, crop = plan[index]
                png = _render(page, box)
                context = FigureContext(
                    page_number=page_number, index=index, lang=lang, page_text=page_text
                )
                common = {
                    **base,
                    "needs_review": True,
                    "source": describer.mode,
                    "model": describer.model,
                    "prompt_version": describer.prompt_version,
                    "crop": crop,
                }
                try:
                    proposal = describer.describe(png, context, usage)
                except Refused as exc:
                    outcomes.append(
                        FigureDescription(**common, status="refused", note=str(exc))
                    )
                    continue
                alt = "" if proposal.decorative else proposal.alt.strip()
                element.Alt = String(alt)
                outcomes.append(
                    FigureDescription(
                        **common,
                        status="described",
                        alt=alt,
                        decorative=proposal.decorative,
                        long_description=proposal.long_description,
                        confidence=proposal.confidence,
                    )
                )
        finally:
            with PDFIUM:
                document.close()

        buffer = io.BytesIO()
        pdf.save(buffer, deterministic_id=True)
        return DescribeResult(pdf=buffer.getvalue(), figures=outcomes, usage=usage)
