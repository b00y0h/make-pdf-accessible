"""Run the triage rules (services/triage) over a tenant's inventory items.

``POST /v1/triage/run`` calls :func:`run_triage` in the request for now; the
crawler's ``inventory.item_upserted`` events will call the same function from
the ``job-events`` Queue consumer (Inventory Spec 3).
"""

from __future__ import annotations

import os
from datetime import date
from typing import Any

from services.shared.repositories import inventory as inv

MAX_ITEMS_PER_RUN = 5000


def rules_version() -> str:
    return os.environ.get("TRIAGE_RULES_VERSION", "v1")


def run_triage(
    *,
    site_id: str | None = None,
    only_undecided: bool = False,
    today: date | None = None,
) -> dict[str, Any]:
    """Decide every matching item and append the decisions; returns totals."""
    # Imported here, like mpa_db, so the API loads where only its own
    # requirements are installed (the images install services/triage).
    from mpa_triage import TenantContext, load_rules, triage_item

    rules = load_rules(rules_version())
    ctx = inv.triage_context()
    tenant = TenantContext.build(
        domains=ctx["domains"],
        cms_hosts=ctx["cms_hosts"],
        compliance_date=ctx["compliance_date"],
        today=today,
    )
    items = inv.items_for_triage(
        site_id=site_id, only_undecided=only_undecided, limit=MAX_ITEMS_PER_RUN
    )
    decisions = []
    by_decision: dict[str, int] = {}
    cost = 0
    for item in items:
        result = triage_item(
            item,
            tenant,
            plan=ctx["plan"],
            rules=rules,
            linked_from=item.get("linked_from") or [],
        )
        decisions.append((item["id"], result.model_dump()))
        by_decision[result.decision] = by_decision.get(result.decision, 0) + 1
        cost += result.estimated_cost_cents
    inv.record_rule_decisions(decisions)
    return {
        "rules_version": rules.version,
        "items": len(items),
        "by_decision": by_decision,
        "estimated_cost_cents": cost,
        "truncated": len(items) >= MAX_ITEMS_PER_RUN,
    }
