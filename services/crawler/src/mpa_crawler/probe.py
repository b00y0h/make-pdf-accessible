"""Probe one PDF's bytes for the inventory (Inventory Spec 2, 2A).

The checks match the WordPress plugin's analyzer
(``integrations/wordpress/includes/class-make-pdf-accessible-pdf-analyzer.php``)
and the marketing PDF check (``services/api/app/services/pdf_check.py``), done
with pikepdf instead of regular expressions: page count, tags (``/MarkInfo``
plus ``/StructTreeRoot``), a text layer (fonts or text operators), title (XMP
``dc:title``, else ``/Info /Title``), ``/Lang``, form fields, encryption, a
PDF/UA claim (``pdfuaid:part``).

The crawler fetches the whole file (up to a cap) rather than byte ranges:
duplicates are merged by SHA-256, which needs every byte.
"""

from __future__ import annotations

import hashlib
import io
from dataclasses import asdict, dataclass
from typing import Any

import pikepdf

_TEXT_OPERATORS = {"Tj", "TJ", "'", '"'}
_PAGES_SCANNED_FOR_TEXT = 20


@dataclass(frozen=True)
class Probe:
    sha256: str
    byte_size: int
    page_count: int | None = None
    title: str | None = None
    language: str | None = None
    has_text_layer: bool | None = None
    is_tagged: bool | None = None
    is_form: bool | None = None
    is_encrypted: bool | None = None
    claims_pdfua: bool | None = None
    error: str | None = None  # "unreadable" when pikepdf cannot open it

    def as_item(self) -> dict[str, Any]:
        """The ``inventory_items`` fields this probe knows."""
        data = asdict(self)
        data.pop("error")
        return {k: v for k, v in data.items() if v is not None}


def _text(value: Any) -> str | None:
    if value is None:
        return None
    try:
        text = str(value).strip()
    except Exception:  # noqa: BLE001
        return None
    return text or None


def _xmp(pdf: pikepdf.Pdf, key: str) -> str | None:
    try:
        meta = pdf.open_metadata(set_pikepdf_as_editor=False, update_docinfo=False)
        return _text(meta.get(key))
    except Exception:  # noqa: BLE001 - unreadable XMP counts as none
        return None


def _has_text_layer(pdf: pikepdf.Pdf) -> bool:
    for index, page in enumerate(pdf.pages):
        if index >= _PAGES_SCANNED_FOR_TEXT:
            break
        resources = page.obj.get("/Resources")
        if isinstance(resources, pikepdf.Dictionary):
            fonts = resources.get("/Font")
            if isinstance(fonts, pikepdf.Dictionary) and len(fonts.keys()) > 0:
                return True
        try:
            instructions = pikepdf.parse_content_stream(page)
        except pikepdf.PdfError:
            continue
        for instruction in instructions:
            if str(instruction.operator) in _TEXT_OPERATORS:
                return True
    return False


def _is_tagged(pdf: pikepdf.Pdf) -> bool:
    mark_info = pdf.Root.get("/MarkInfo")
    marked = isinstance(mark_info, pikepdf.Dictionary) and bool(
        mark_info.get("/Marked", False)
    )
    return marked and "/StructTreeRoot" in pdf.Root


def _is_form(pdf: pikepdf.Pdf) -> bool:
    acroform = pdf.Root.get("/AcroForm")
    if not isinstance(acroform, pikepdf.Dictionary):
        return False
    fields = acroform.get("/Fields")
    return isinstance(fields, pikepdf.Array) and len(fields) > 0


def probe_bytes(data: bytes) -> Probe:
    digest = hashlib.sha256(data).hexdigest()
    size = len(data)
    try:
        pdf = pikepdf.open(io.BytesIO(data))
    except pikepdf.PasswordError:
        # needs a password to open: encrypted, and nothing else is readable
        return Probe(sha256=digest, byte_size=size, is_encrypted=True)
    except Exception:  # noqa: BLE001 - any parse failure
        return Probe(sha256=digest, byte_size=size, error="unreadable")
    with pdf:
        title = _xmp(pdf, "dc:title")
        if not title:
            try:
                title = _text(pdf.docinfo.get("/Title"))
            except Exception:  # noqa: BLE001
                title = None
        return Probe(
            sha256=digest,
            byte_size=size,
            page_count=len(pdf.pages),
            title=title,
            language=_text(pdf.Root.get("/Lang")),
            has_text_layer=_has_text_layer(pdf),
            is_tagged=_is_tagged(pdf),
            is_form=_is_form(pdf),
            is_encrypted=pdf.is_encrypted,
            claims_pdfua=_xmp(pdf, "{http://www.aiim.org/pdfua/ns/id/}part")
            is not None,
        )
