"""Run triage against Postgres (the ``db`` extra: SQLAlchemy).

The crawler service calls :func:`triage_site` after a crawl completes, one page
of items per call, inside a transaction that has set the tenant (row-level
security). Items whose newest decision came from staff keep it: the rules never
overwrite a person. With ``skip_unchanged`` (the crawl's default) an item whose
result is the same as its newest rules decision gets no new row, so a re-crawl
that changes nothing adds nothing to the history.

``services/shared/repositories/inventory.py`` keeps the API's own decision
writes (staff overrides); the INSERT here matches its ``_insert_decision``.
"""

from __future__ import annotations

from collections.abc import Mapping
from datetime import date
from typing import Any
from urllib.parse import urlsplit
from uuid import UUID

from sqlalchemy import Connection, bindparam, text
from sqlalchemy.dialects.postgresql import JSONB

from . import TenantContext, TriageResult, load_rules, triage_item
from .rules import RuleSet

# Fields that say whether a new rules row would differ from the newest one.
_SAME = (
    "decision",
    "proposal",
    "rule_id",
    "rules_version",
    "priority",
    "estimated_cost_cents",
)


def tenant_context(
    conn: Connection, today: date | None = None
) -> tuple[str, TenantContext]:
    """The tenant's plan and the context its features need (own domains...)."""
    tenant = (
        conn.execute(
            text(
                "SELECT plan, compliance_date FROM tenants"
                " WHERE id = app_current_tenant_id()"
            )
        )
        .mappings()
        .one()
    )
    domains = list(
        conn.execute(
            text("SELECT domain FROM tenant_domains WHERE verified_at IS NOT NULL")
        ).scalars()
    )
    cms_hosts: list[str] = []
    for site in conn.execute(text("SELECT base_url, crawl_config FROM sites")).all():
        host = urlsplit(site.base_url).hostname
        if host:
            domains.append(host)
        config = site.crawl_config or {}
        for key in ("cms_hosts", "owned_hosts"):
            cms_hosts.extend(str(h) for h in config.get(key, []))
    return (
        str(tenant["plan"]),
        TenantContext.build(
            domains=sorted(set(domains)),
            cms_hosts=sorted(set(cms_hosts)),
            compliance_date=tenant["compliance_date"],
            today=today,
        ),
    )


def _items(
    conn: Connection, site_id: UUID, after: UUID | None, limit: int
) -> list[dict[str, Any]]:
    rows = conn.execute(
        text(
            "SELECT i.*,"
            " coalesce((SELECT array_agg(from_url) FROM inventory_links l"
            "  WHERE l.inventory_item_id = i.id), '{}') AS linked_from,"
            " (SELECT to_jsonb(d) FROM triage_decisions d"
            "  WHERE d.inventory_item_id = i.id"
            "  ORDER BY d.decided_at DESC, d.id DESC LIMIT 1) AS latest,"
            " (SELECT s.output_preference FROM sites s WHERE s.id = i.site_id)"
            "  AS site_output_preference"
            " FROM inventory_items i"
            " WHERE i.site_id = :site AND i.removed_at IS NULL"
            " AND (CAST(:after AS uuid) IS NULL OR i.id > :after)"
            " ORDER BY i.id LIMIT :limit"
        ),
        {"site": site_id, "after": after, "limit": limit},
    ).mappings()
    return [dict(r) for r in rows]


def _unchanged(latest: Mapping[str, Any] | None, result: TriageResult) -> bool:
    if not latest or latest.get("decided_by") != "rules":
        return False
    new = result.model_dump()
    return all(latest.get(k) == new[k] for k in _SAME)


def insert_rule_decision(conn: Connection, item_id: UUID, result: TriageResult) -> None:
    """Append a rules row and mirror decision, priority and class onto the item."""
    conn.execute(
        text(
            "INSERT INTO triage_decisions (tenant_id, inventory_item_id, decision,"
            " proposal, rule_id, rules_version, rationale, citation, features,"
            " estimated_cost_cents, estimated_manual_cost_cents, priority,"
            " decided_by) VALUES (app_current_tenant_id(), :item, :decision,"
            " :proposal, :rule_id, :rules_version, :rationale, :citation,"
            " :features, :cost, :manual, :priority, 'rules')"
        ).bindparams(bindparam("features", type_=JSONB)),
        {
            "item": item_id,
            "decision": result.decision,
            "proposal": result.proposal,
            "rule_id": result.rule_id,
            "rules_version": result.rules_version,
            "rationale": result.rationale,
            "citation": result.citation,
            "features": result.features,
            "cost": result.estimated_cost_cents,
            "manual": result.estimated_manual_cost_cents,
            "priority": result.priority,
        },
    )
    conn.execute(
        text(
            "UPDATE inventory_items SET decision = :d, priority = :p,"
            " document_class = coalesce(:cls, document_class) WHERE id = :i"
        ),
        {
            "d": result.decision,
            "p": result.priority,
            "cls": result.features.get("doc_type"),
            "i": item_id,
        },
    )


def refresh_inbound_counts(conn: Connection, site_id: UUID) -> int:
    """Set each live item's ``inbound_page_count`` from ``inventory_links``.

    Crawls before the crawler kept the count up to date left it at 0; this runs
    at the start of every triage of a site, so re-triaging a site repairs it.
    """
    result = conn.execute(
        text(
            "UPDATE inventory_items i SET inbound_page_count = c.n"
            " FROM (SELECT i2.id, count(l.inventory_item_id) AS n"
            "       FROM inventory_items i2"
            "       LEFT JOIN inventory_links l ON l.inventory_item_id = i2.id"
            "       WHERE i2.site_id = :s AND i2.removed_at IS NULL"
            "       GROUP BY i2.id) c"
            " WHERE i.id = c.id AND i.inbound_page_count <> c.n"
        ),
        {"s": site_id},
    )
    return result.rowcount or 0


def triage_site(
    conn: Connection,
    site_id: UUID,
    *,
    after: UUID | None = None,
    limit: int = 1000,
    skip_unchanged: bool = True,
    rules: RuleSet | None = None,
    today: date | None = None,
) -> dict[str, Any]:
    """Triage one page of a site's live items, in id order after ``after``.

    Returns counts and ``next_after`` (None when this was the last page).
    """
    rules = rules or load_rules()
    plan, tenant = tenant_context(conn, today)
    if after is None:
        refresh_inbound_counts(conn, site_id)
    items = _items(conn, site_id, after, limit)
    decided = kept_staff = unchanged = 0
    by_decision: dict[str, int] = {}
    for item in items:
        latest = item.get("latest")
        if latest and latest.get("decided_by") == "staff":
            kept_staff += 1
            continue
        result = triage_item(
            item, tenant, plan=plan, rules=rules, linked_from=item["linked_from"]
        )
        if skip_unchanged and _unchanged(latest, result):
            unchanged += 1
            continue
        insert_rule_decision(conn, item["id"], result)
        decided += 1
        by_decision[result.decision] = by_decision.get(result.decision, 0) + 1
    return {
        "rules_version": rules.version,
        "items": len(items),
        "decided": decided,
        "unchanged": unchanged,
        "kept_staff": kept_staff,
        "by_decision": by_decision,
        "next_after": str(items[-1]["id"]) if len(items) == limit else None,
    }
