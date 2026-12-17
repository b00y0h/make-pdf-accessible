"""Load the versioned rules and decide one item (Inventory Spec 3)."""

from __future__ import annotations

from collections.abc import Mapping
from functools import lru_cache
from importlib import resources
from typing import Any, Literal

import yaml
from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

from .expr import Expression

Decision = Literal[
    "delete",
    "archive",
    "convert_html",
    "remediate_pdf",
    "review",
    "exempt_third_party",
    "exempt_archived",
    "keep_as_is",
]
DECISIONS: frozenset[str] = frozenset(Decision.__args__)  # type: ignore[attr-defined]

DEFAULT_PRIORITY = 3


class Rule(BaseModel):
    model_config = ConfigDict(frozen=True, arbitrary_types_allowed=True)

    # R-<area>-NN, where the area may have parts (R-SITE-PDF-01)
    id: str = Field(pattern=r"^R-[A-Z0-9]+(-[A-Z0-9]+)*-\d{2}$")
    when: Expression
    decision: Decision | None = None
    proposal: Decision | None = None
    priority: int | None = Field(default=None, ge=1, le=5)
    rationale: str
    citation: str | None = None

    @field_validator("when", mode="before")
    @classmethod
    def _parse(cls, value: Any) -> Expression:
        if isinstance(value, Expression):
            return value
        if isinstance(value, bool):
            return Expression("true" if value else "false")
        return Expression(str(value))

    @model_validator(mode="after")
    def _check(self) -> Rule:
        if self.decision is None and self.priority is None:
            raise ValueError(f"{self.id}: a rule needs a decision or a priority")
        if self.proposal is not None and self.decision != "review":
            raise ValueError(f"{self.id}: only a review carries a proposal")
        if self.proposal == "review":
            raise ValueError(f"{self.id}: a proposal cannot be another review")
        return self


class RuleSet(BaseModel):
    model_config = ConfigDict(frozen=True)

    version: str
    rules: tuple[Rule, ...]

    @model_validator(mode="after")
    def _check(self) -> RuleSet:
        ids = [r.id for r in self.rules]
        if len(ids) != len(set(ids)):
            raise ValueError("rule ids must be unique")
        if not any(r.decision for r in self.rules):
            raise ValueError("a rule set needs at least one decision rule")
        return self

    @property
    def decision_rules(self) -> tuple[Rule, ...]:
        return tuple(r for r in self.rules if r.decision is not None)

    @property
    def priority_rules(self) -> tuple[Rule, ...]:
        return tuple(r for r in self.rules if r.decision is None)


class Outcome(BaseModel):
    """What the rules decided for one item, and why."""

    model_config = ConfigDict(frozen=True)

    decision: Decision
    proposal: Decision | None
    rule_id: str
    rules_version: str
    rationale: str
    citation: str | None
    priority: int
    priority_rule_ids: tuple[str, ...] = ()


class NoRuleMatched(RuntimeError):
    """No decision rule fired (a rule set should end with a catch-all)."""


def parse_rules(text: str) -> RuleSet:
    data = yaml.safe_load(text)
    return RuleSet.model_validate(data)


@lru_cache(maxsize=8)
def load_rules(version: str = "v1") -> RuleSet:
    """A packaged rule set (``TRIAGE_RULES_VERSION``)."""
    if not version.replace("-", "").replace("_", "").isalnum():
        raise ValueError(f"bad rules version {version!r}")
    path = resources.files("mpa_triage") / "rules" / f"{version}.yaml"
    return parse_rules(path.read_text(encoding="utf-8"))


def decide(rules: RuleSet, features: Mapping[str, Any]) -> Outcome:
    """Run the rules over one item's features, deterministically."""
    chosen: Rule | None = None
    for rule in rules.decision_rules:
        if rule.when.matches(features):
            chosen = rule
            break
    if chosen is None or chosen.decision is None:
        raise NoRuleMatched(f"no rule in {rules.version} matched")

    priority = chosen.priority or DEFAULT_PRIORITY
    rationale = chosen.rationale
    adjusted: list[str] = []
    for rule in rules.priority_rules:
        if rule.when.matches(features) and rule.priority is not None:
            adjusted.append(rule.id)
            if rule.priority < priority:
                priority = rule.priority
                rationale = f"{rationale} {rule.rationale}"
    return Outcome(
        decision=chosen.decision,
        proposal=chosen.proposal,
        rule_id=chosen.id,
        rules_version=rules.version,
        rationale=rationale,
        citation=chosen.citation,
        priority=priority,
        priority_rule_ids=tuple(adjusted),
    )
