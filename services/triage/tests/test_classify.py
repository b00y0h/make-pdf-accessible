from __future__ import annotations

from types import SimpleNamespace
from typing import Any

import pytest

from mpa_triage import (
    DOC_TYPES,
    BedrockClassifier,
    KeywordClassifier,
    TenantContext,
    classifier_from_env,
    classify_safely,
    triage_item,
)


class FakeMessages:
    def __init__(self, result: Any = None, error: Exception | None = None) -> None:
        self.result, self.error = result, error
        self.calls: list[dict[str, Any]] = []

    def parse(self, **kwargs: Any) -> Any:
        self.calls.append(kwargs)
        if self.error:
            raise self.error
        return self.result


def client(messages: FakeMessages) -> Any:
    return SimpleNamespace(messages=messages)


@pytest.mark.parametrize(
    ("title", "text", "label"),
    [
        ("Board of Trustees", "Minutes of the regular meeting", "minutes"),
        ("BIO 101", "Syllabus. Office hours: Tuesdays", "syllabus"),
        ("Leave policy", "This policy applies to all staff", "policy"),
        ("Spring newsletter", "News from the department", "newsletter"),
        ("Untitled", "lorem ipsum", "other"),
    ],
)
def test_keyword_classifier(title: str, text: str, label: str) -> None:
    assert KeywordClassifier().classify(text, title) == label


def test_bedrock_classifier_returns_a_label() -> None:
    messages = FakeMessages(
        SimpleNamespace(
            stop_reason="end_turn", parsed_output=SimpleNamespace(label="faq")
        )
    )
    classifier = BedrockClassifier(client(messages), "us.anthropic.claude-haiku-5-5")
    assert classify_safely(classifier, "Q: When? A: Now.", "FAQ") == "faq"
    call = messages.calls[0]
    assert call["model"] == "us.anthropic.claude-haiku-5-5"
    assert "<document_text>" in call["messages"][0]["content"]


def test_bedrock_refusal_is_unknown() -> None:
    messages = FakeMessages(SimpleNamespace(stop_reason="refusal", parsed_output=None))
    classifier = BedrockClassifier(client(messages))
    assert classify_safely(classifier, "text") == "unknown"


def test_bedrock_failure_degrades_to_unknown_and_rules_still_run() -> None:
    classifier = BedrockClassifier(client(FakeMessages(error=TimeoutError("slow"))))
    label = classify_safely(classifier, "some text", "Guide")
    assert label == "unknown"
    result = triage_item(
        {"url": "https://a.edu/x.pdf", "has_text_layer": True, "page_count": 3},
        TenantContext.build(["a.edu"]),
        doc_type=label,
    )
    assert result.rule_id == "R-PDF-01"


def test_label_outside_the_set_is_unknown() -> None:
    class Wild:
        name = "wild"

        def classify(self, text: str, title: str | None = None) -> Any:
            return "delete"

    assert classify_safely(Wild(), "text") == "unknown"


def test_no_text_is_unknown() -> None:
    assert classify_safely(KeywordClassifier(), "  ") == "unknown"
    assert classify_safely(None, "text") == "unknown"


def test_bedrock_needs_a_us_profile() -> None:
    with pytest.raises(ValueError):
        BedrockClassifier(client(FakeMessages()), "anthropic.claude-haiku-5-5")


def test_labels_are_fixed() -> None:
    assert "unknown" in DOC_TYPES and "delete" not in DOC_TYPES


def test_classifier_from_env(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("TRIAGE_CLASSIFIER", raising=False)
    assert isinstance(classifier_from_env(), KeywordClassifier)
    monkeypatch.setenv("TRIAGE_CLASSIFIER", "off")
    assert classifier_from_env() is None
    monkeypatch.setenv("TRIAGE_CLASSIFIER", "nonsense")
    with pytest.raises(ValueError):
        classifier_from_env()
