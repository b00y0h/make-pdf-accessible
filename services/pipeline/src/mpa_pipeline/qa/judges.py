"""Who scores the sampled elements: rules only, or rules plus Claude on Bedrock.

``QA_MODE`` picks one:

- ``rules`` (default): the deterministic checks in ``rules.py``. No network, no cost.
- ``bedrock``: the rules, then one Claude request per document that judges every
  sampled element (model ``BEDROCK_MODEL_SEMANTIC_QA``, a US inference profile;
  client settings as for alt text, see ``describe.describers``). The lower of the two
  confidences wins, so a model can raise a concern but never clear a rule's.
- ``off``: the step is not run (the Worker skips it).
"""

from __future__ import annotations

import json
import os
from importlib import resources
from typing import TYPE_CHECKING, Any, Literal, Protocol

from pydantic import BaseModel, Field

from mpa_pipeline.models import QAElement
from mpa_pipeline.qa import rules
from mpa_pipeline.qa.sample import QaSample
from mpa_pipeline.usage import TokenUsage

if TYPE_CHECKING:
    from anthropic import AnthropicBedrock

QaMode = Literal["rules", "bedrock"]
PROMPT_VERSION = "qa.v1"
RULES_VERSION = "qa-rules.v1"
RULES_MODEL = "rules"
MAX_TOKENS = 16000


class Verdict(BaseModel):
    element_id: str = Field(description="The element_id exactly as given.")
    confidence: float = Field(
        description="0 to 1: how sure you are this element is right for a screen "
        "reader user (correct heading, usable table, sensible reading order)."
    )
    finding: str | None = Field(
        default=None,
        description="One short sentence on what looks wrong, or null when nothing does.",
    )


class Verdicts(BaseModel):
    verdicts: list[Verdict]


class Judge(Protocol):
    @property
    def mode(self) -> QaMode: ...

    @property
    def model(self) -> str: ...

    @property
    def prompt_version(self) -> str: ...

    def judge(
        self, samples: list[QaSample], lang: str, usage: TokenUsage | None = None
    ) -> list[QAElement]: ...


def _rule_elements(samples: list[QaSample]) -> list[QAElement]:
    out = []
    for s in samples:
        confidence, finding = rules.check(s)
        out.append(
            QAElement(
                element_id=s.element_id,
                page_number=s.page_number,
                kind=s.kind,
                confidence=confidence,
                finding=finding,
                model=RULES_MODEL,
                prompt_version=RULES_VERSION,
            )
        )
    return out


class RulesJudge:
    mode: QaMode = "rules"
    model = RULES_MODEL
    prompt_version = RULES_VERSION

    def judge(
        self, samples: list[QaSample], lang: str, usage: TokenUsage | None = None
    ) -> list[QAElement]:
        return _rule_elements(samples)


def load_prompt(version: str = PROMPT_VERSION) -> str:
    return (
        resources.files("mpa_pipeline.qa")
        .joinpath("prompts", f"{version}.md")
        .read_text(encoding="utf-8")
    )


class BedrockJudge:
    mode: QaMode = "bedrock"

    def __init__(
        self,
        client: AnthropicBedrock,
        model: str,
        *,
        prompt_version: str = PROMPT_VERSION,
        effort: str = "medium",
    ) -> None:
        if not model.startswith("us."):
            raise ValueError(
                "BEDROCK_MODEL_SEMANTIC_QA must be a US inference profile, "
                f"got {model!r}"
            )
        self.client = client
        self.model = model
        self.prompt_version = prompt_version
        self.effort = effort
        self.system = load_prompt(prompt_version)

    def request(self, samples: list[QaSample], lang: str) -> dict[str, Any]:
        elements = [
            {
                "element_id": s.element_id,
                "page": s.page_number,
                "kind": s.kind,
                "text": s.text,
                "detail": s.detail,
            }
            for s in samples
        ]
        return {
            "model": self.model,
            "max_tokens": MAX_TOKENS,
            "system": self.system,
            "output_config": {"effort": self.effort},
            "messages": [
                {
                    "role": "user",
                    "content": (
                        f"Document language: {lang}\n"
                        "<elements>\n"
                        f"{json.dumps(elements, ensure_ascii=False, indent=1)}\n"
                        "</elements>"
                    ),
                }
            ],
        }

    def judge(
        self, samples: list[QaSample], lang: str, usage: TokenUsage | None = None
    ) -> list[QAElement]:
        ruled = _rule_elements(samples)
        if not samples:
            return ruled
        message = self.client.messages.parse(
            **self.request(samples, lang), output_format=Verdicts
        )
        parsed = message.parsed_output
        if usage is not None:
            usage.add(message.usage)
        if message.stop_reason == "refusal" or parsed is None:
            # Keep the rule scores and say the model gave none.
            return [
                e.model_copy(
                    update={"finding": e.finding or "no model verdict for this element"}
                )
                for e in ruled
            ]
        by_id = {v.element_id: v for v in parsed.verdicts}
        out = []
        for element in ruled:
            verdict = by_id.get(element.element_id)
            if verdict is None:
                out.append(element)
                continue
            model_conf = min(1.0, max(0.0, verdict.confidence))
            if model_conf < element.confidence:
                confidence, finding = model_conf, verdict.finding or element.finding
            else:
                confidence, finding = element.confidence, element.finding
            out.append(
                element.model_copy(
                    update={
                        "confidence": confidence,
                        "finding": finding,
                        "model": self.model,
                        "prompt_version": self.prompt_version,
                    }
                )
            )
        return out


def judge_from_env() -> Judge | None:
    """The judge ``QA_MODE`` asks for, or None when it is ``off``."""
    mode = os.environ.get("QA_MODE", "rules")
    if mode == "off":
        return None
    if mode == "rules":
        return RulesJudge()
    if mode == "bedrock":
        from mpa_pipeline.describe.describers import bedrock_client_from_env

        return BedrockJudge(
            bedrock_client_from_env(),
            os.environ.get("BEDROCK_MODEL_SEMANTIC_QA", "us.anthropic.claude-opus-5-5"),
        )
    raise ValueError(f"QA_MODE must be off, rules or bedrock, got {mode!r}")
