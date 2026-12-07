"""An optional second opinion on reading order and roles, from Claude looking at the page.

The layout provider proposes regions; the advisor sees the rendered page with
the regions' ids, boxes and opening words, and answers with a reading order and
any role corrections. Only those two things change: region boxes and content
assignment stay the provider's, so the advisor cannot drop or invent content.

Modes (``MPA_INHOUSE_ADVISOR``):

- ``off`` (default): no change.
- ``canned``: answers read from ``MPA_INHOUSE_CANNED_DIR/<sha256 of the page PDF>.json``;
  a page with no file is left as it is. No network, no cost; for local runs and tests.
- ``anthropic``: Claude API (``ANTHROPIC_API_KEY`` or an ``ant auth login`` profile).
- ``bedrock``: Claude on Amazon Bedrock with the same client settings as the describe
  step (``BEDROCK_REGION``/``AWS_REGION``, ``BEDROCK_AWS_PROFILE``); the model must be
  a US inference profile such as ``us.anthropic.claude-opus-5-5``.

Real calls cost money and send the page image off the machine, so they are
never the default. A failed call leaves the provider's layout in place.
"""

from __future__ import annotations

import base64
import hashlib
import json
import logging
import os
from collections.abc import Callable
from pathlib import Path
from typing import Any, Literal, Protocol

from pydantic import BaseModel, ConfigDict, Field, ValidationError

from mpa_pipeline.engines.base import EngineError
from mpa_pipeline.engines.inhouse.content import PageContent
from mpa_pipeline.engines.inhouse.layout import PageLayout, Region

log = logging.getLogger("mpa_pipeline.inhouse.advisor")

PROMPT_VERSION = "reading_order.v1"
DEFAULT_MODEL = "claude-opus-5-5"
DEFAULT_BEDROCK_MODEL = "us.anthropic.claude-opus-5-5"
ROLES = ("H", "P", "LI", "Figure", "Table", "Caption", "Formula", "Artifact")


class RoleFix(BaseModel):
    model_config = ConfigDict(extra="forbid")
    id: str
    role: Literal["H", "P", "LI", "Figure", "Table", "Caption", "Formula", "Artifact"]
    level: int | None = Field(default=None, ge=1, le=6)


class AdvisorAnswer(BaseModel):
    """What the advisor returns; also the format of a canned answer file."""

    model_config = ConfigDict(extra="forbid")
    order: list[str]
    roles: list[RoleFix] = []


ANSWER_SCHEMA: dict[str, Any] = {
    "type": "object",
    "properties": {
        "order": {"type": "array", "items": {"type": "string"}},
        "roles": {
            "type": "array",
            "items": {
                "type": "object",
                "properties": {
                    "id": {"type": "string"},
                    "role": {"type": "string", "enum": list(ROLES)},
                    "level": {"type": ["integer", "null"]},
                },
                "required": ["id", "role", "level"],
                "additionalProperties": False,
            },
        },
    },
    "required": ["order", "roles"],
    "additionalProperties": False,
}

SYSTEM_PROMPT = """You check the structure of one page of a PDF for an accessibility tool.
You get an image of the page and a list of regions found by a layout model, each with an id,
a role, a box (x0, y0, x1, y1 on a 0-1000 grid, origin top left) and its first words.
Answer with:
- order: every region id that a screen reader should read, in reading order. Leave out
  regions that are decoration or repeated page furniture (running headers and footers, page
  numbers); give those role Artifact in roles.
- roles: only the regions whose role is wrong. Roles: H (heading, with level 1-6), P, LI
  (list item), Figure, Table, Caption, Formula, Artifact.
Judge from the image. Do not invent ids."""


def apply_answer(layout: PageLayout, answer: AdvisorAnswer) -> PageLayout:
    """The layout with the answer's order and roles; unknown ids are ignored.

    Regions the answer leaves out of ``order`` keep their place after the
    ordered ones, so content is never lost.
    """
    by_id = {region.id: region for region in layout.regions}
    for fix in answer.roles:
        region = by_id.get(fix.id)
        if region is None:
            continue
        region.role = fix.role
        if fix.role == "H":
            region.level = fix.level or region.level or 2
        if fix.role != "LI":
            region.group = None
    seen: set[str] = set()
    ordered: list[Region] = []
    for region_id in answer.order:
        region = by_id.get(region_id)
        if region is not None and region_id not in seen:
            ordered.append(region)
            seen.add(region_id)
    rest = [r for r in layout.regions if r.id not in seen]
    regions = ordered + rest
    group = 0
    previous: Region | None = None
    for region in regions:
        if region.role == "LI":
            if previous is None or previous.role != "LI":
                group += 1
            region.group = f"l{group}"
        previous = region
    return PageLayout(regions=regions, provider=layout.provider, scanned=layout.scanned)


class Advisor(Protocol):
    @property
    def name(self) -> str: ...

    def refine(
        self, page_pdf: bytes, content: PageContent, layout: PageLayout
    ) -> PageLayout: ...


class NoAdvisor:
    name = "off"

    def refine(
        self, page_pdf: bytes, content: PageContent, layout: PageLayout
    ) -> PageLayout:
        return layout


class CannedAdvisor:
    """Answers from files keyed by the page's SHA-256; no network."""

    name = "canned"

    def __init__(self, directory: Path) -> None:
        self.directory = directory

    def refine(
        self, page_pdf: bytes, content: PageContent, layout: PageLayout
    ) -> PageLayout:
        path = self.directory / f"{hashlib.sha256(page_pdf).hexdigest()}.json"
        if not path.is_file():
            return layout
        try:
            answer = AdvisorAnswer.model_validate_json(path.read_text())
        except ValidationError as exc:
            log.warning("canned answer %s is invalid: %s", path.name, exc)
            return layout
        return apply_answer(layout, answer)


def region_summary(content: PageContent, layout: PageLayout) -> list[dict[str, Any]]:
    """Regions as the model sees them: id, role, box on a 0-1000 grid from the top left."""
    x0, y0 = content.origin
    w, h = max(content.width, 1.0), max(content.height, 1.0)
    out: list[dict[str, Any]] = []
    for region in layout.regions:
        b = region.bbox
        box = [
            round(1000 * (b[0] - x0) / w),
            round(1000 * (y0 + h - b[3]) / h),
            round(1000 * (b[2] - x0) / w),
            round(1000 * (y0 + h - b[1]) / h),
        ]
        text = region.text or " ".join(
            content.items[i].text
            for i in region.items[:20]
            if content.items[i].kind == "text"
        )
        role = (
            f"H{region.level}" if region.role == "H" and region.level else region.role
        )
        out.append(
            {"id": region.id, "role": role, "box": box, "text": text.strip()[:160]}
        )
    return out


def render_png(page_pdf: bytes, long_side: int = 1568) -> bytes:
    import io

    import pypdfium2 as pdfium

    from mpa_pipeline.pdfium_lock import PDFIUM

    with PDFIUM:
        doc = pdfium.PdfDocument(page_pdf)
        try:
            page = doc[0]
            width, height = page.get_size()
            scale = long_side / max(width, height, 1.0)
            image = page.render(scale=scale).to_pil()
        finally:
            doc.close()
    buffer = io.BytesIO()
    image.save(buffer, format="PNG")
    return buffer.getvalue()


#: (system, user content blocks) -> the model's JSON answer as text. Injected in tests.
Caller = Callable[[str, list[dict[str, Any]]], str]


class ClaudeAdvisor:
    """Asks Claude for reading order and role fixes, with the page image attached."""

    def __init__(self, name: str, call: Caller) -> None:
        self.name = name
        self._call = call

    def refine(
        self, page_pdf: bytes, content: PageContent, layout: PageLayout
    ) -> PageLayout:
        if not layout.regions or layout.scanned:
            return layout
        image = base64.standard_b64encode(render_png(page_pdf)).decode()
        regions = json.dumps(region_summary(content, layout), ensure_ascii=False)
        blocks: list[dict[str, Any]] = [
            {
                "type": "image",
                "source": {"type": "base64", "media_type": "image/png", "data": image},
            },
            {"type": "text", "text": f"Regions:\n{regions}"},
        ]
        try:
            answer = AdvisorAnswer.model_validate_json(
                self._call(SYSTEM_PROMPT, blocks)
            )
        except Exception as exc:  # noqa: BLE001 - the advisor must never fail a page
            log.warning("advisor call failed; keeping the layout as found: %s", exc)
            return layout
        return apply_answer(layout, answer)


def _request(model: str, system: str, blocks: list[dict[str, Any]]) -> dict[str, Any]:
    return {
        "model": model,
        "max_tokens": 16000,
        "system": system,
        "output_config": {
            "effort": os.environ.get("MPA_INHOUSE_ADVISOR_EFFORT", "medium"),
            "format": {"type": "json_schema", "schema": ANSWER_SCHEMA},
        },
        "messages": [{"role": "user", "content": blocks}],
    }


def anthropic_caller(model: str) -> Caller:
    import anthropic

    client = anthropic.Anthropic()

    def call(system: str, blocks: list[dict[str, Any]]) -> str:
        response = client.beta.messages.create(
            **_request(model, system, blocks),
            betas=["server-side-fallback-2026-07-01"],
            fallbacks="default",
        )
        return _answer_text(response)

    return call


def bedrock_caller(model: str) -> Caller:
    from mpa_pipeline.describe.describers import bedrock_client_from_env

    client = bedrock_client_from_env()

    def call(system: str, blocks: list[dict[str, Any]]) -> str:
        return _answer_text(client.messages.create(**_request(model, system, blocks)))

    return call


def _answer_text(response: Any) -> str:
    if response.stop_reason == "refusal":
        raise RuntimeError("the model declined the request")
    for block in response.content:
        if block.type == "text":
            return str(block.text)
    raise RuntimeError(f"no text in the response (stop_reason {response.stop_reason})")


def advisor_from_env() -> Advisor:
    mode = os.environ.get("MPA_INHOUSE_ADVISOR", "off").strip().lower()
    if mode == "off":
        return NoAdvisor()
    if mode == "canned":
        directory = os.environ.get("MPA_INHOUSE_CANNED_DIR")
        if not directory:
            raise EngineError(
                "ENGINE_NOT_CONFIGURED",
                "MPA_INHOUSE_ADVISOR=canned needs MPA_INHOUSE_CANNED_DIR",
            )
        return CannedAdvisor(Path(directory))
    model = os.environ.get("MPA_INHOUSE_ADVISOR_MODEL")
    try:
        if mode == "anthropic":
            return ClaudeAdvisor(
                f"claude-{PROMPT_VERSION}", anthropic_caller(model or DEFAULT_MODEL)
            )
        if mode == "bedrock":
            return ClaudeAdvisor(
                f"bedrock-{PROMPT_VERSION}",
                bedrock_caller(model or DEFAULT_BEDROCK_MODEL),
            )
    except ImportError:
        raise EngineError(
            "ENGINE_NOT_CONFIGURED",
            f"MPA_INHOUSE_ADVISOR={mode} needs the advisor extra: pip install 'mpa-pipeline[advisor]'",
        ) from None
    raise EngineError("ENGINE_NOT_CONFIGURED", f"unknown advisor mode {mode!r}")
