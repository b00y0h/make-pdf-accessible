"""Triage: decide what to do with each inventoried document, and what it costs.

``triage_item`` is the entry point: features from the item, the tenant and the
classifier, then the versioned rules, then the cost estimate. The result is the
row to append to ``triage_decisions``.
"""

from __future__ import annotations

from collections.abc import Iterable, Mapping
from typing import Any

from pydantic import BaseModel, ConfigDict

from .classify import (
    DOC_TYPES,
    BedrockClassifier,
    Classifier,
    DocType,
    KeywordClassifier,
    classifier_from_env,
    classify_safely,
)
from .cost import estimate, price_for
from .expr import Expression, ExpressionError
from .features import TenantContext, build_features
from .rules import Decision, Outcome, RuleSet, decide, load_rules, parse_rules

__all__ = [
    "DOC_TYPES",
    "BedrockClassifier",
    "Classifier",
    "Decision",
    "DocType",
    "Expression",
    "ExpressionError",
    "KeywordClassifier",
    "Outcome",
    "RuleSet",
    "TenantContext",
    "TriageResult",
    "build_features",
    "classifier_from_env",
    "classify_safely",
    "decide",
    "estimate",
    "load_rules",
    "parse_rules",
    "price_for",
    "triage_item",
]


class TriageResult(BaseModel):
    """A ``triage_decisions`` row, less ids and timestamps."""

    model_config = ConfigDict(frozen=True)

    decision: Decision
    proposal: Decision | None
    rule_id: str
    rules_version: str
    rationale: str
    citation: str | None
    priority: int
    features: dict[str, Any]
    estimated_cost_cents: int
    estimated_manual_cost_cents: int


def triage_item(
    item: Mapping[str, Any],
    tenant: TenantContext,
    *,
    plan: str = "team",
    rules: RuleSet | None = None,
    doc_type: DocType | None = None,
    linked_from: Iterable[str] = (),
) -> TriageResult:
    rules = rules or load_rules()
    features = build_features(item, tenant, doc_type=doc_type, linked_from=linked_from)
    outcome = decide(rules, features)
    cost, manual = estimate(
        outcome.decision, plan, item.get("page_count"), outcome.proposal
    )
    return TriageResult(
        decision=outcome.decision,
        proposal=outcome.proposal,
        rule_id=outcome.rule_id,
        rules_version=outcome.rules_version,
        rationale=outcome.rationale,
        citation=outcome.citation,
        priority=outcome.priority,
        features={**features, "priority_rules": list(outcome.priority_rule_ids)},
        estimated_cost_cents=cost,
        estimated_manual_cost_cents=manual,
    )
