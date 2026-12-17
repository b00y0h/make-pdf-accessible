"""Semantic QA after merge: sampling, rule checks, the Bedrock judge and the route."""

from __future__ import annotations

import io
import json
from typing import Any

import pikepdf
import pytest
from pikepdf import Array, Dictionary, Name, String

from mpa_pipeline.exports.html import Element
from mpa_pipeline.qa import rules
from mpa_pipeline.qa.judges import (
    PROMPT_VERSION,
    RULES_MODEL,
    BedrockJudge,
    RulesJudge,
    Verdict,
    Verdicts,
    judge_from_env,
    load_prompt,
)
from mpa_pipeline.qa.run import run_qa
from mpa_pipeline.qa.sample import (
    MAX_RUNS,
    MAX_SAMPLES,
    QaSample,
    cap,
    collect,
)
from mpa_pipeline.tasks.server import PipelineApp, RequestError
from mpa_pipeline.usage import TokenUsage

# (structure type, text) per block; "Table" takes rows of (cell type, text).
Block = tuple[str, Any]


def tagged_pdf(pages: list[list[Block]]) -> bytes:
    """A tagged file whose blocks paint their text inside marked content."""
    with pikepdf.new() as pdf:
        font = pdf.make_indirect(
            Dictionary(Type=Name.Font, Subtype=Name.Type1, BaseFont=Name.Helvetica)
        )
        root = pdf.make_indirect(Dictionary(Type=Name.StructTreeRoot))
        document = pdf.make_indirect(
            Dictionary(Type=Name.StructElem, S=Name.Document, P=root, K=Array())
        )
        root.K = Array([document])
        parent_tree = Array()
        for number, blocks in enumerate(pages):
            ops: list[str] = []
            page = pikepdf.Page(
                Dictionary(
                    Type=Name.Page,
                    MediaBox=Array([0, 0, 612, 792]),
                    Resources=Dictionary(Font=Dictionary(F1=font)),
                    StructParents=number,
                )
            )
            pdf.pages.append(page)
            page_obj = pdf.pages[-1].obj
            marks = Array()
            mcid = 0
            y = 740

            def mark(
                kind: str,
                text: str,
                parent: Dictionary,
                page_obj: pikepdf.Object = page_obj,
                ops: list[str] = ops,
                marks: Array = marks,
            ) -> Dictionary:
                nonlocal mcid, y
                elem = pdf.make_indirect(
                    Dictionary(
                        Type=Name.StructElem,
                        S=Name("/" + kind),
                        P=parent,
                        Pg=page_obj,
                        K=mcid,
                    )
                )
                safe = text.replace("(", "").replace(")", "")
                ops.append(
                    f"/{kind} <</MCID {mcid}>> BDC BT /F1 10 Tf 72 {y} Td ({safe}) Tj ET EMC"
                )
                marks.append(elem)
                mcid += 1
                y -= 14
                return elem

            for kind, content in blocks:
                if kind == "Table":
                    table = pdf.make_indirect(
                        Dictionary(
                            Type=Name.StructElem, S=Name.Table, P=document, K=Array()
                        )
                    )
                    for row in content:
                        tr = pdf.make_indirect(
                            Dictionary(
                                Type=Name.StructElem, S=Name.TR, P=table, K=Array()
                            )
                        )
                        for cell_kind, text in row:
                            tr.K.append(mark(cell_kind, text, tr))
                        table.K.append(tr)
                    document.K.append(table)
                else:
                    document.K.append(mark(kind, content, document))
            page_obj.Contents = pdf.make_stream("\n".join(ops).encode())
            parent_tree.append(number)
            parent_tree.append(marks)
        root.ParentTree = pdf.make_indirect(Dictionary(Nums=parent_tree))
        pdf.Root.StructTreeRoot = root
        pdf.Root.MarkInfo = Dictionary(Marked=True)
        pdf.Root.Lang = String("en")
        out = io.BytesIO()
        pdf.save(out)
        return out.getvalue()


GOOD_TABLE = [
    [("TH", "Course"), ("TH", "Credits")],
    [("TD", "Biology"), ("TD", "4")],
    [("TD", "History"), ("TD", "3")],
]


def by_id(elements: list[Any]) -> dict[str, Any]:
    return {e.element_id: e for e in elements}


def test_samples_headings_tables_and_runs_with_page_refs() -> None:
    paragraphs = [("P", f"Paragraph {i} ends here.") for i in range(8)]
    data = tagged_pdf(
        [
            [("H1", "Annual report"), *paragraphs[:4]],
            [("H2", "Enrolment"), ("Table", GOOD_TABLE), *paragraphs[4:]],
        ]
    )
    elements = run_qa(data, lang="en", judge=RulesJudge())
    found = by_id(elements)
    assert set(found) >= {
        "page:1/heading:0",
        "page:2/heading:0",
        "page:2/table:0",
        "page:1/reading_order:0",
    }
    table = found["page:2/table:0"]
    assert table.kind == "table" and table.page_number == 2
    assert table.finding is None and table.confidence >= 0.8
    assert all(e.model == RULES_MODEL for e in elements)


def test_heading_level_skip_and_missing_table_headers_score_low() -> None:
    data = tagged_pdf(
        [
            [
                ("H1", "Title"),
                ("H3", "Skipped a level"),
                ("Table", [[("TD", "a"), ("TD", "b")], [("TD", "c"), ("TD", "d")]]),
            ]
        ]
    )
    found = by_id(run_qa(data, lang="en", judge=RulesJudge()))
    skipped = found["page:1/heading:1"]
    assert skipped.confidence < 0.6
    assert skipped.finding == "heading level skips from H1 to H3"
    table = found["page:1/table:0"]
    assert table.confidence < 0.6 and "header" in (table.finding or "")


def test_rule_checks() -> None:
    def heading(text: str, **detail: Any) -> QaSample:
        return QaSample("page:1/heading:0", 1, "heading", text, detail)

    assert rules.check(heading(""))[0] < 0.2
    assert rules.check(heading("x" * 300))[0] < 0.6
    assert rules.check(heading("Intro", level=2, first=True))[1] == (
        "the first heading is H2, not H1"
    )
    assert rules.check(heading("Intro", level=2, previous_level=1)) == (
        rules.OK,
        None,
    )

    def run(*paragraphs: str) -> QaSample:
        return QaSample(
            "page:1/reading_order:0",
            1,
            "reading_order",
            "",
            {"paragraphs": list(paragraphs)},
        )

    assert rules.check(run("The commit-", "Budget tables follow."))[0] < 0.5
    assert rules.check(run("Done.", "and then more"))[0] < 0.6
    assert rules.check(run("Same text.", "Same text."))[0] < 0.6
    assert rules.check(run("One.", "Two."))[1] is None


def test_cap_keeps_runs_and_tables_first() -> None:
    headings = [
        QaSample(f"page:1/heading:{i}", 1, "heading", "h", {}) for i in range(60)
    ]
    tables = [QaSample(f"page:2/table:{i}", 2, "table", "t", {}) for i in range(3)]
    runs = [
        QaSample(f"page:3/reading_order:{i}", 3, "reading_order", "r", {})
        for i in range(MAX_RUNS + 2)
    ]
    kept = cap(headings + tables + runs)
    assert len(kept) == MAX_SAMPLES
    assert sum(s.kind == "reading_order" for s in kept) == MAX_RUNS
    assert sum(s.kind == "table" for s in kept) == 3


def test_collect_tracks_previous_level_across_nesting() -> None:
    sect = Element("Sect", kids=[Element("H2", kids=["Inner"], marks=[(0, 1)])])
    found = collect([Element("H1", kids=["Top"], marks=[(0, 0)]), sect])
    assert [s.detail["previous_level"] for s in found] == [None, 1]


class FakeMessages:
    def __init__(self, verdicts: Verdicts | None, stop: str = "end_turn") -> None:
        self.verdicts = verdicts
        self.stop = stop
        self.requests: list[dict[str, Any]] = []

    def parse(self, **kwargs: Any) -> Any:
        self.requests.append(kwargs)

        class Usage:
            input_tokens = 700
            cache_read_input_tokens = 200
            output_tokens = 40

        class Message:
            stop_reason = self.stop
            parsed_output = self.verdicts
            usage = Usage()

        return Message()


class FakeClient:
    def __init__(self, messages: FakeMessages) -> None:
        self.messages = messages


def bedrock(messages: FakeMessages) -> BedrockJudge:
    return BedrockJudge(
        FakeClient(messages),  # type: ignore[arg-type]
        "us.anthropic.claude-opus-5-5",
    )


SAMPLES = [
    QaSample("page:1/heading:0", 1, "heading", "Title", {"level": 1, "first": True}),
    QaSample("page:1/heading:1", 1, "heading", "Body text", {"level": 2}),
]


def test_bedrock_judge_takes_the_lower_confidence() -> None:
    messages = FakeMessages(
        Verdicts(
            verdicts=[
                Verdict(element_id="page:1/heading:0", confidence=0.95),
                Verdict(
                    element_id="page:1/heading:1",
                    confidence=0.2,
                    finding="body text tagged as a heading",
                ),
            ]
        )
    )
    usage = TokenUsage()
    out = by_id(bedrock(messages).judge(SAMPLES, "en", usage))
    assert usage.as_dict() == {"input_tokens": 900, "output_tokens": 40}
    assert out["page:1/heading:0"].confidence == rules.OK  # the rule's lower score
    assert out["page:1/heading:1"].confidence == 0.2
    assert out["page:1/heading:1"].finding == "body text tagged as a heading"
    assert out["page:1/heading:1"].model == "us.anthropic.claude-opus-5-5"
    assert out["page:1/heading:1"].prompt_version == PROMPT_VERSION
    request = messages.requests[0]
    assert request["output_format"] is Verdicts
    assert request["system"] == load_prompt()
    elements = json.loads(
        request["messages"][0]["content"]
        .split("<elements>\n")[1]
        .split("\n</elements>")[0]
    )
    assert [e["element_id"] for e in elements] == [s.element_id for s in SAMPLES]


def test_bedrock_judge_keeps_rule_scores_on_refusal() -> None:
    out = bedrock(FakeMessages(None, stop="refusal")).judge(SAMPLES, "en")
    assert [e.confidence for e in out] == [rules.OK, rules.OK]
    assert all(e.finding == "no model verdict for this element" for e in out)


def test_bedrock_judge_needs_a_us_profile() -> None:
    with pytest.raises(ValueError, match="US inference profile"):
        BedrockJudge(FakeClient(FakeMessages(None)), "anthropic.claude-opus-5-5")  # type: ignore[arg-type]


def test_judge_from_env(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("QA_MODE", raising=False)
    assert isinstance(judge_from_env(), RulesJudge)
    monkeypatch.setenv("QA_MODE", "off")
    assert judge_from_env() is None
    monkeypatch.setenv("QA_MODE", "nonsense")
    with pytest.raises(ValueError):
        judge_from_env()


def test_qa_route() -> None:
    from mpa_pipeline.engines.fake import FakeEngine

    app = PipelineApp(FakeEngine(), judge=RulesJudge())
    data = tagged_pdf([[("H1", "Title"), ("H3", "Deep")]])
    result = app.qa(data, {"lang": "en"})
    assert result["qa"] == {
        "mode": "rules",
        "model": RULES_MODEL,
        "prompt_version": "qa-rules.v1",
    }
    assert [e["element_id"] for e in result["elements"]] == [
        "page:1/heading:0",
        "page:1/heading:1",
    ]
    assert result["usage"] == {"input_tokens": 0, "output_tokens": 0}
    assert app.info()["qa"]["mode"] == "rules"
    with pytest.raises(RequestError):
        PipelineApp(FakeEngine()).qa(data, {})


def test_untagged_file_has_nothing_to_check() -> None:
    with pikepdf.new() as pdf:
        pdf.add_blank_page()
        out = io.BytesIO()
        pdf.save(out)
    assert run_qa(out.getvalue(), lang="en", judge=RulesJudge()) == []
