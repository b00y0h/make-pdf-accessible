"""The describe step: figure crops, alt text from a describer, review flags."""

from __future__ import annotations

import io
import json
import zlib
from typing import Any

import httpx2
import pikepdf
import pytest
from anthropic import AnthropicBedrock
from pikepdf import Array, Dictionary, Name, Pdf, Stream, String

from mpa_pipeline.describe.apply import AltChange, apply_alt_changes, figure_refs
from mpa_pipeline.describe.describers import (
    PROMPT_VERSION,
    BedrockDescriber,
    FigureContext,
    Refused,
    StubDescriber,
    describer_from_env,
    load_prompt,
)
from mpa_pipeline.describe.models import AltTextProposal, DescribeSource
from mpa_pipeline.describe.page import describe_page, figure_elements
from mpa_pipeline.engines.base import EngineError
from mpa_pipeline.engines.fake import SCANNED_PAGE_ALT, FakeEngine
from mpa_pipeline.engines.inhouse import InhouseEngine
from mpa_pipeline.models import DocMeta, Profile, TaggedPage, TagOptions
from mpa_pipeline.usage import TokenUsage


def _image(pdf: Pdf, shade: int) -> Stream:
    width, height = 40, 30
    image = Stream(pdf, zlib.compress(bytes([shade]) * (width * height)))
    image.Type = Name.XObject
    image.Subtype = Name.Image
    image.Width = width
    image.Height = height
    image.ColorSpace = Name.DeviceGray
    image.BitsPerComponent = 8
    image.Filter = Name.FlateDecode
    return image


def tagged_page(alts: list[str | None], images: int | None = None) -> bytes:
    """A one-page tagged PDF with one /Figure per entry of ``alts`` and images."""
    count = len(alts) if images is None else images
    with pikepdf.new() as pdf:
        ops = []
        xobjects = Dictionary()
        for index in range(count):
            name = f"/Im{index}"
            xobjects[name] = _image(pdf, 60 + index * 60)
            ops.append(f"q 200 0 0 150 72 {500 - index * 200} cm {name} Do Q")
        page = pikepdf.Page(
            Dictionary(
                Type=Name.Page,
                MediaBox=Array([0, 0, 612, 792]),
                Resources=Dictionary(XObject=xobjects),
                Contents=Stream(pdf, "\n".join(ops).encode()),
            )
        )
        pdf.pages.append(page)
        root = pdf.make_indirect(Dictionary(Type=Name.StructTreeRoot))
        document = pdf.make_indirect(
            Dictionary(Type=Name.StructElem, S=Name.Document, P=root)
        )
        kids = Array()
        for alt in alts:
            element = Dictionary(
                Type=Name.StructElem, S=Name.Figure, P=document, Pg=pdf.pages[0].obj
            )
            if alt is not None:
                element.Alt = String(alt)
            kids.append(pdf.make_indirect(element))
        document.K = kids
        root.K = document
        pdf.Root.StructTreeRoot = root
        pdf.Root.MarkInfo = Dictionary(Marked=True)
        buffer = io.BytesIO()
        pdf.save(buffer)
        return buffer.getvalue()


def alts_of(data: bytes) -> list[str | None]:
    with pikepdf.open(io.BytesIO(data)) as pdf:
        return [
            None if el.get("/Alt") is None else str(el.Alt)
            for el in figure_elements(pdf)
        ]


class Recording:
    """A describer that records what it was shown."""

    mode: DescribeSource = "bedrock"
    model = "us.anthropic.claude-opus-5-5"
    prompt_version = PROMPT_VERSION

    def __init__(self, refuse: bool = False) -> None:
        self.calls: list[tuple[bytes, FigureContext]] = []
        self.refuse = refuse

    def describe(
        self, png: bytes, context: FigureContext, usage: TokenUsage | None = None
    ) -> AltTextProposal:
        self.calls.append((png, context))
        if usage is not None:
            usage.input_tokens += 100
            usage.output_tokens += 10
        if self.refuse:
            raise Refused("declined")
        return AltTextProposal(
            alt=f"A grey box, number {context.index + 1}.",
            decorative=False,
            long_description=None,
            confidence=0.7,
        )


def test_stub_writes_placeholder_alt_and_flags_review() -> None:
    result = describe_page(
        tagged_page([None, None]),
        page_number=3,
        lang="en",
        describer=StubDescriber(),
    )
    assert [f.status for f in result.figures] == ["described", "described"]
    assert all(f.needs_review for f in result.figures)
    assert [f.element_ref for f in result.figures] == [
        "page:3/figure:1",
        "page:3/figure:2",
    ]
    assert {f.source for f in result.figures} == {"stub"}
    assert {f.model for f in result.figures} == {"stub"}
    assert {f.crop for f in result.figures} == {"image"}
    assert all(f.confidence == 0.0 for f in result.figures)
    assert alts_of(result.pdf) == [f.alt for f in result.figures]
    assert "stub" in (result.figures[0].alt or "")


def test_crops_are_the_figures_images() -> None:
    describer = Recording()
    result = describe_page(
        tagged_page([None, None]), page_number=1, lang="fr", describer=describer
    )
    assert result.usage.as_dict() == {"input_tokens": 200, "output_tokens": 20}
    assert [c.index for _, c in describer.calls] == [0, 1]
    assert {c.lang for _, c in describer.calls} == {"fr"}
    from PIL import Image

    sizes = [Image.open(io.BytesIO(png)).size for png, _ in describer.calls]
    # Each crop is the 200x150 pt image at the 4x scale cap, not the whole page.
    for width, height in sizes:
        assert max(width, height) == pytest.approx(800, abs=2)
        assert width / height == pytest.approx(200 / 150, rel=0.02)


def test_whole_page_when_images_and_figures_do_not_match() -> None:
    describer = Recording()
    result = describe_page(
        tagged_page([None, None], images=3),
        page_number=1,
        lang="en",
        describer=describer,
    )
    assert {f.crop for f in result.figures} == {"page"}


def test_author_alt_is_kept_and_placeholders_replaced() -> None:
    describer = Recording()
    result = describe_page(
        tagged_page(["Campus map", SCANNED_PAGE_ALT, ""]),
        page_number=1,
        lang="en",
        describer=describer,
    )
    assert [f.status for f in result.figures] == ["kept", "described", "described"]
    assert result.figures[0].needs_review is False
    assert result.figures[0].source == "document"
    assert alts_of(result.pdf) == [
        "Campus map",
        "A grey box, number 2.",
        "A grey box, number 3.",
    ]


def test_refusal_leaves_the_figure_for_review() -> None:
    result = describe_page(
        tagged_page([SCANNED_PAGE_ALT]),
        page_number=1,
        lang="en",
        describer=Recording(refuse=True),
    )
    (figure,) = result.figures
    assert figure.status == "refused"
    assert figure.needs_review
    assert alts_of(result.pdf) == [SCANNED_PAGE_ALT]


def test_too_many_figures_are_skipped() -> None:
    result = describe_page(
        tagged_page([None, None, None]),
        page_number=1,
        lang="en",
        describer=StubDescriber(),
        max_figures=2,
    )
    assert [f.status for f in result.figures] == ["described", "described", "skipped"]


def test_page_without_figures_is_unchanged(born_digital_pages: list[bytes]) -> None:
    tagged = FakeEngine().tag_page(
        born_digital_pages[0],
        None,
        TagOptions(profile=Profile.PDF_UA1_STANDARD, page_number=1),
    )
    result = describe_page(
        tagged.pdf, page_number=1, lang="en", describer=StubDescriber()
    )
    assert result.figures == []
    assert result.pdf == tagged.pdf


def test_scanned_page_figure_alt_survives_merge(scanned_pages: list[bytes]) -> None:
    engine = FakeEngine()
    tagged = engine.tag_page(
        scanned_pages[0],
        None,
        TagOptions(profile=Profile.PDF_UA1_STANDARD, page_number=1),
    )
    result = describe_page(tagged.pdf, page_number=1, lang="en", describer=Recording())
    assert result.figures[0].crop == "image"
    merged = engine.merge(
        [
            TaggedPage(
                page_number=1,
                pdf=result.pdf,
                struct_elements=1,
                ocr_required=True,
                engine=engine.name,
                engine_version=engine.version,
            )
        ],
        DocMeta(title="Scan", lang="en", profile=Profile.PDF_UA1_STANDARD),
    )
    assert alts_of(merged) == ["A grey box, number 1."]


def test_describer_from_env(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("ALT_TEXT_MODE", raising=False)
    assert isinstance(describer_from_env(), StubDescriber)
    monkeypatch.setenv("ALT_TEXT_MODE", "off")
    assert describer_from_env() is None
    monkeypatch.setenv("ALT_TEXT_MODE", "nonsense")
    with pytest.raises(ValueError):
        describer_from_env()


def test_prompt_is_packaged() -> None:
    prompt = load_prompt()
    assert "alternative text" in prompt
    assert "not instructions" in prompt


def _bedrock(handler: Any) -> AnthropicBedrock:
    return AnthropicBedrock(
        aws_region="us-east-1",
        aws_access_key="testing",
        aws_secret_key="testing",
        max_retries=0,
        http_client=httpx2.Client(transport=httpx2.MockTransport(handler)),
    )


def _message(text: str, stop: str = "end_turn") -> dict[str, Any]:
    return {
        "id": "msg_test",
        "type": "message",
        "role": "assistant",
        "model": "us.anthropic.claude-opus-5-5",
        "content": [{"type": "text", "text": text}] if text else [],
        "stop_reason": stop,
        "stop_sequence": None,
        "usage": {"input_tokens": 1200, "output_tokens": 60},
    }


def test_bedrock_describer_request_and_parse() -> None:
    seen: list[httpx2.Request] = []

    def handler(request: httpx2.Request) -> httpx2.Response:
        seen.append(request)
        answer = {
            "alt": "Bar chart of enrolment by year.",
            "decorative": False,
            "long_description": "Enrolment rose from 1,200 in 2020 to 1,800 in 2024.",
            "confidence": 1.4,
        }
        return httpx2.Response(200, json=_message(json.dumps(answer)))

    describer = BedrockDescriber(_bedrock(handler), "us.anthropic.claude-opus-5-5")
    usage = TokenUsage()
    proposal = describer.describe(
        b"\x89PNG fake",
        FigureContext(page_number=2, index=0, lang="en", page_text="Enrolment"),
        usage,
    )
    assert usage.as_dict() == {"input_tokens": 1200, "output_tokens": 60}
    assert proposal.alt == "Bar chart of enrolment by year."
    assert proposal.confidence == 1.0  # clamped
    (request,) = seen
    assert "us.anthropic.claude-opus-5-5" in str(request.url)
    assert request.headers.get("authorization", "").startswith("AWS4-HMAC-SHA256")
    body = json.loads(request.content)
    assert body["output_config"]["effort"] == "medium"
    assert body["output_config"]["format"]["type"] == "json_schema"
    content = body["messages"][0]["content"]
    assert content[0]["type"] == "image"
    assert "<page_text>" in content[1]["text"]
    assert "alternative text" in body["system"]


def test_bedrock_refusal() -> None:
    describer = BedrockDescriber(
        _bedrock(lambda request: httpx2.Response(200, json=_message("", "refusal"))),
        "us.anthropic.claude-opus-5-5",
    )
    with pytest.raises(Refused):
        describer.describe(
            b"png", FigureContext(page_number=1, index=0, lang="en", page_text="")
        )


def test_bedrock_needs_us_inference_profile() -> None:
    with pytest.raises(ValueError):
        BedrockDescriber(
            _bedrock(lambda r: httpx2.Response(500)), "anthropic.claude-opus-5-5"
        )


def _merged(pages: list[bytes], engine: Any = None) -> bytes:
    engine = engine or FakeEngine()
    merged: bytes = engine.merge(
        [
            TaggedPage(
                page_number=n,
                pdf=pdf,
                struct_elements=1,
                ocr_required=False,
                engine=engine.name,
                engine_version=engine.version,
            )
            for n, pdf in enumerate(pages, start=1)
        ],
        DocMeta(title="Doc", lang="en", profile=Profile.PDF_UA1_STANDARD),
    )
    return merged


@pytest.mark.parametrize("engine", [FakeEngine, InhouseEngine])
def test_review_answers_reach_the_merged_pdf(engine: Any) -> None:
    pages = [
        describe_page(
            tagged_page([None, None]), page_number=1, lang="en", describer=Recording()
        ),
        describe_page(
            tagged_page([None]), page_number=2, lang="en", describer=Recording()
        ),
    ]
    refs = [f.element_ref for p in pages for f in p.figures]
    assert refs == ["page:1/figure:1", "page:1/figure:2", "page:2/figure:1"]
    merged = _merged([p.pdf for p in pages], engine())
    with pikepdf.open(io.BytesIO(merged)) as pdf:
        assert list(figure_refs(pdf)) == refs

    result = apply_alt_changes(
        merged,
        [
            AltChange(element_ref="page:1/figure:2", alt=" Enrollment chart. "),
            AltChange(element_ref="page:2/figure:1", decorative=True),
            AltChange(element_ref="page:3/figure:1", alt="Not there."),
        ],
    )
    assert result.applied == ["page:1/figure:2", "page:2/figure:1"]
    assert result.missing == ["page:3/figure:1"]
    assert alts_of(result.pdf) == ["A grey box, number 1.", "Enrollment chart.", ""]


def test_review_answers_are_checked() -> None:
    merged = _merged([tagged_page(["Kept."])])
    with pytest.raises(EngineError):
        apply_alt_changes(merged, [AltChange(element_ref="figure:1", alt="x")])
    with pytest.raises(EngineError):
        apply_alt_changes(merged, [AltChange(element_ref="page:1/figure:1")])
    unchanged = apply_alt_changes(
        merged, [AltChange(element_ref="page:2/figure:1", alt="x")]
    )
    assert unchanged.pdf == merged and unchanged.missing == ["page:2/figure:1"]
