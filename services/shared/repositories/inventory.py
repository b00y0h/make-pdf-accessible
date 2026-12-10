"""Sites, inventory items and triage decisions (Inventory Specs 1 and 3).

Every call runs in a tenant transaction (``tenant_tx``), so row-level security
scopes it to the caller's tenant. Rows come back as plain dicts with
JSON-ready values. ``triage_decisions`` is append-only: an override adds a
row, and the item's ``decision`` and ``priority`` columns mirror the newest
one for filtering and ordering.
"""

from __future__ import annotations

import base64
import binascii
import json
from collections.abc import Iterable, Mapping, Sequence
from datetime import date, datetime
from typing import Any
from urllib.parse import urlsplit
from uuid import UUID

from sqlalchemy import Connection, RowMapping, bindparam, text
from sqlalchemy.dialects.postgresql import JSONB

from ..tenancy import tenant_tx
from ._common import as_uuid

SITE_KINDS = ("web", "wordpress", "drupal", "lms", "import")
DECISIONS = (
    "delete",
    "archive",
    "convert_html",
    "remediate_pdf",
    "review",
    "exempt_third_party",
    "exempt_archived",
    "keep_as_is",
)

# Item columns a sync or crawler batch may set.
ITEM_FIELDS = (
    "title",
    "language",
    "page_count",
    "byte_size",
    "sha256",
    "has_text_layer",
    "is_tagged",
    "is_form",
    "is_encrypted",
    "claims_pdfua",
    "in_media_library",
    "document_class",
    "last_modified",
    "owner",
    "views_90d",
    "inbound_page_count",
    "external_issue_count",
)

MAX_PAGE = 200


class InventoryError(ValueError):
    """A request the inventory cannot carry out (bad cursor, unknown site...)."""


def _plain(value: Any) -> Any:
    if isinstance(value, UUID):
        return str(value)
    if isinstance(value, datetime | date):
        return value.isoformat()
    return value


def _row(row: RowMapping) -> dict[str, Any]:
    return {k: _plain(v) for k, v in row.items()}


# ---------------------------------------------------------------------------
# sites
# ---------------------------------------------------------------------------


def normalise_base_url(url: str) -> str:
    parts = urlsplit(url.strip())
    if parts.scheme not in ("http", "https") or not parts.hostname:
        raise InventoryError("base_url must be an http(s) URL with a host")
    host = parts.hostname.lower()
    port = f":{parts.port}" if parts.port else ""
    path = parts.path.rstrip("/")
    return f"{parts.scheme}://{host}{port}{path}"


def create_site(
    *,
    base_url: str,
    kind: str = "web",
    name: str | None = None,
    crawl_config: Mapping[str, Any] | None = None,
    schedule: str | None = None,
    owner: str | None = None,
    created_by: UUID | str | None = None,
) -> dict[str, Any]:
    if kind not in SITE_KINDS:
        raise InventoryError(f"kind must be one of {', '.join(SITE_KINDS)}")
    base = normalise_base_url(base_url)
    with tenant_tx() as conn:
        row = (
            conn.execute(
                text(
                    "INSERT INTO sites (tenant_id, kind, name, base_url, crawl_config,"
                    " schedule, owner, created_by)"
                    " VALUES (app_current_tenant_id(), :kind, :name, :base,"
                    " :config, :schedule, :owner, :by)"
                    " ON CONFLICT (tenant_id, base_url) DO NOTHING RETURNING *"
                ).bindparams(bindparam("config", type_=JSONB)),
                {
                    "kind": kind,
                    "name": name,
                    "base": base,
                    "config": dict(crawl_config or {}),
                    "schedule": schedule,
                    "owner": owner,
                    "by": as_uuid(created_by),
                },
            )
            .mappings()
            .first()
        )
    if row is None:
        raise InventoryError(f"a site with base_url {base} already exists")
    return _row(row)


def list_sites() -> list[dict[str, Any]]:
    with tenant_tx() as conn:
        rows = conn.execute(text("SELECT * FROM sites ORDER BY created_at, id"))
        return [_row(r) for r in rows.mappings()]


def get_site(site_id: UUID | str) -> dict[str, Any] | None:
    sid = as_uuid(site_id)
    if sid is None:
        return None
    with tenant_tx() as conn:
        row = (
            conn.execute(text("SELECT * FROM sites WHERE id = :id"), {"id": sid})
            .mappings()
            .first()
        )
    return _row(row) if row else None


# ---------------------------------------------------------------------------
# items
# ---------------------------------------------------------------------------


def upsert_items(
    site_id: UUID | str,
    items: Sequence[Mapping[str, Any]],
    *,
    source: str,
) -> list[dict[str, Any]]:
    """Insert or refresh items by URL; returns ``{id, url, created}`` per item.

    ``source`` is added to ``source_flags``. Fields not given keep their value.
    """
    sid = as_uuid(site_id)
    if sid is None:
        raise InventoryError("unknown site")
    out: list[dict[str, Any]] = []
    with tenant_tx() as conn:
        if (
            conn.execute(
                text("SELECT 1 FROM sites WHERE id = :id"), {"id": sid}
            ).first()
            is None
        ):
            raise InventoryError("unknown site")
        for item in items:
            url = str(item.get("url") or "")
            if not url.startswith(("http://", "https://")):
                raise InventoryError(f"item url must be http(s): {url!r}")
            given = [f for f in ITEM_FIELDS if f in item]
            cols = ", ".join(given)
            vals = ", ".join(f":{f}" for f in given)
            updates = ", ".join(f"{f} = EXCLUDED.{f}" for f in given)
            sql = (
                "INSERT INTO inventory_items (tenant_id, site_id, url, source_flags"
                + (f", {cols}" if cols else "")
                + ") VALUES (app_current_tenant_id(), :site, :url, ARRAY[:source]"
                + (f", {vals}" if vals else "")
                + ") ON CONFLICT (tenant_id, url) DO UPDATE SET last_seen_at = now(),"
                " removed_at = NULL, source_flags = (SELECT array_agg(DISTINCT f)"
                " FROM unnest(inventory_items.source_flags || EXCLUDED.source_flags) f)"
                + (f", {updates}" if updates else "")
                + " RETURNING id, url, (xmax = 0) AS created"
            )
            params = {"site": sid, "url": url, "source": source}
            params.update({f: item[f] for f in given})
            row = conn.execute(text(sql), params).mappings().one()
            links = item.get("linked_from") or []
            for link in links:
                conn.execute(
                    text(
                        "INSERT INTO inventory_links (tenant_id, inventory_item_id,"
                        " from_url) VALUES (app_current_tenant_id(), :i, :u)"
                        " ON CONFLICT (inventory_item_id, from_url)"
                        " DO UPDATE SET seen_at = now()"
                    ),
                    {"i": row["id"], "u": str(link)},
                )
            if links and "inbound_page_count" not in item:
                conn.execute(
                    text(
                        "UPDATE inventory_items SET inbound_page_count ="
                        " (SELECT count(*) FROM inventory_links"
                        "  WHERE inventory_item_id = :i) WHERE id = :i"
                    ),
                    {"i": row["id"]},
                )
            out.append(_row(row))
    return out


def get_item(item_id: UUID | str) -> dict[str, Any] | None:
    iid = as_uuid(item_id)
    if iid is None:
        return None
    with tenant_tx() as conn:
        row = (
            conn.execute(
                text("SELECT * FROM inventory_items WHERE id = :id"), {"id": iid}
            )
            .mappings()
            .first()
        )
    return _row(row) if row else None


def _encode_cursor(row: Mapping[str, Any]) -> str:
    key = [
        row["priority"] if row["priority"] is not None else 6,
        row["page_count"] if row["page_count"] is not None else -1,
        str(row["id"]),
    ]
    return base64.urlsafe_b64encode(json.dumps(key).encode()).decode().rstrip("=")


def _decode_cursor(cursor: str) -> tuple[int, int, UUID]:
    try:
        raw = base64.urlsafe_b64decode(cursor + "=" * (-len(cursor) % 4))
        priority, pages, ident = json.loads(raw)
        uid = UUID(str(ident))
        return int(priority), int(pages), uid
    except (ValueError, TypeError, binascii.Error) as exc:
        raise InventoryError("invalid cursor") from exc


def list_items(
    *,
    site_id: UUID | str | None = None,
    decision: str | None = None,
    owner: str | None = None,
    document_class: str | None = None,
    priority: int | None = None,
    source_flag: str | None = None,
    include_removed: bool = False,
    cursor: str | None = None,
    limit: int = 50,
) -> dict[str, Any]:
    """Items ordered by priority (1 first), then page count (largest first).

    Keyset pagination: pass the previous page's ``next_cursor``.
    """
    limit = max(1, min(limit, MAX_PAGE))
    where = ["true"]
    params: dict[str, Any] = {"limit": limit + 1}
    if site_id is not None:
        sid = as_uuid(site_id)
        if sid is None:
            return {"items": [], "next_cursor": None}
        where.append("site_id = :site")
        params["site"] = sid
    if decision is not None:
        if decision == "none":
            where.append("decision IS NULL")
        else:
            where.append("decision = :decision")
            params["decision"] = decision
    if owner is not None:
        where.append("owner = :owner")
        params["owner"] = owner
    if document_class is not None:
        where.append("document_class = :class")
        params["class"] = document_class
    if priority is not None:
        where.append("priority = :priority")
        params["priority"] = priority
    if source_flag is not None:
        where.append(":flag = ANY(source_flags)")
        params["flag"] = source_flag
    if not include_removed:
        where.append("removed_at IS NULL")
    order_p = "coalesce(priority, 6)"
    order_pc = "coalesce(page_count, -1)"
    if cursor:
        p, pc, uid = _decode_cursor(cursor)
        where.append(
            f"({order_p} > :cp OR ({order_p} = :cp AND ({order_pc} < :cpc"
            f" OR ({order_pc} = :cpc AND id > :cid))))"
        )
        params.update({"cp": p, "cpc": pc, "cid": uid})
    sql = (
        "SELECT * FROM inventory_items WHERE "
        + " AND ".join(where)
        + f" ORDER BY {order_p}, {order_pc} DESC, id LIMIT :limit"
    )
    with tenant_tx() as conn:
        rows = list(conn.execute(text(sql), params).mappings())
    more = len(rows) > limit
    rows = rows[:limit]
    return {
        "items": [_row(r) for r in rows],
        "next_cursor": _encode_cursor(rows[-1]) if more and rows else None,
    }


# ---------------------------------------------------------------------------
# triage decisions
# ---------------------------------------------------------------------------


def list_decisions(item_id: UUID | str) -> list[dict[str, Any]]:
    iid = as_uuid(item_id)
    if iid is None:
        return []
    with tenant_tx() as conn:
        rows = conn.execute(
            text(
                "SELECT * FROM triage_decisions WHERE inventory_item_id = :i"
                " ORDER BY decided_at DESC, id"
            ),
            {"i": iid},
        )
        return [_row(r) for r in rows.mappings()]


def _insert_decision(
    conn: Connection, item_id: UUID, decision: Mapping[str, Any]
) -> dict[str, Any]:
    row = (
        conn.execute(
            text(
                "INSERT INTO triage_decisions (tenant_id, inventory_item_id, decision,"
                " proposal, rule_id, rules_version, rationale, citation, features,"
                " estimated_cost_cents, estimated_manual_cost_cents, priority,"
                " decided_by, decided_by_user, decided_by_api_key, note)"
                " VALUES (app_current_tenant_id(), :item, :decision, :proposal,"
                " :rule_id, :rules_version, :rationale, :citation, :features,"
                " :cost, :manual, :priority, :decided_by, :user, :api_key, :note)"
                " RETURNING *"
            ).bindparams(bindparam("features", type_=JSONB)),
            {
                "item": item_id,
                "decision": decision["decision"],
                "proposal": decision.get("proposal"),
                "rule_id": decision["rule_id"],
                "rules_version": decision.get("rules_version"),
                "rationale": decision["rationale"],
                "citation": decision.get("citation"),
                "features": dict(decision.get("features") or {}),
                "cost": decision.get("estimated_cost_cents", 0),
                "manual": decision.get("estimated_manual_cost_cents", 0),
                "priority": decision.get("priority", 3),
                "decided_by": decision["decided_by"],
                "user": as_uuid(decision.get("decided_by_user")),
                "api_key": as_uuid(decision.get("decided_by_api_key")),
                "note": decision.get("note"),
            },
        )
        .mappings()
        .one()
    )
    conn.execute(
        text(
            "UPDATE inventory_items SET decision = :d, priority = :p,"
            " document_class = coalesce(:cls, document_class) WHERE id = :i"
        ),
        {
            "d": row["decision"],
            "p": row["priority"],
            "cls": (
                (decision.get("features") or {}).get("doc_type")
                if decision["decided_by"] == "rules"
                else None
            ),
            "i": item_id,
        },
    )
    return _row(row)


def record_decision(item_id: UUID | str, decision: Mapping[str, Any]) -> dict[str, Any]:
    """Append a decision (rules or staff) and mirror it onto the item."""
    iid = as_uuid(item_id)
    if iid is None:
        raise InventoryError("unknown item")
    if decision.get("decision") not in DECISIONS:
        raise InventoryError(f"decision must be one of {', '.join(DECISIONS)}")
    with tenant_tx() as conn:
        exists = conn.execute(
            text("SELECT 1 FROM inventory_items WHERE id = :i"), {"i": iid}
        ).first()
        if exists is None:
            raise InventoryError("unknown item")
        return _insert_decision(conn, iid, decision)


def override_decision(
    item_id: UUID | str,
    *,
    decision: str,
    note: str | None,
    user_id: UUID | str | None,
    api_key_id: UUID | str | None = None,
    priority: int | None = None,
) -> dict[str, Any]:
    """A staff override: a new row; the rules' row stays for the audit trail.

    Carries the latest cost estimate forward when the path is unchanged, and
    the same per-page price otherwise is the caller's to compute.
    """
    current = list_decisions(item_id)
    previous = current[0] if current else None
    return record_decision(
        item_id,
        {
            "decision": decision,
            "rule_id": "STAFF",
            "rules_version": previous["rules_version"] if previous else None,
            "rationale": note or "Changed by staff.",
            "features": {
                "previous_decision": previous["decision"] if previous else None
            },
            "priority": priority or (previous["priority"] if previous else 3),
            "decided_by": "staff",
            "decided_by_user": user_id,
            "decided_by_api_key": api_key_id,
            "note": note,
        },
    )


# ---------------------------------------------------------------------------
# what triage needs to know about the tenant
# ---------------------------------------------------------------------------


def triage_context() -> dict[str, Any]:
    """Plan, compliance date, own domains and CMS file hosts for the tenant."""
    with tenant_tx() as conn:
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
        sites = list(
            conn.execute(text("SELECT base_url, crawl_config FROM sites")).mappings()
        )
    cms_hosts: list[str] = []
    for site in sites:
        host = urlsplit(site["base_url"]).hostname
        if host:
            domains.append(host)
        cms_hosts.extend(
            str(h) for h in (site["crawl_config"] or {}).get("cms_hosts", [])
        )
    return {
        "plan": tenant["plan"],
        "compliance_date": tenant["compliance_date"],
        "domains": sorted(set(domains)),
        "cms_hosts": sorted(set(cms_hosts)),
    }


def items_for_triage(
    *,
    site_id: UUID | str | None = None,
    only_undecided: bool = False,
    limit: int = 1000,
) -> list[dict[str, Any]]:
    """Items to (re-)triage, each with the pages that link to it and its site's
    output preference (``site_output_preference``, read by the site rules).

    Items whose newest decision came from staff are left out: the rules never
    overwrite a person (mpa_triage.store does the same after a crawl).
    """
    where = [
        "removed_at IS NULL",
        "(SELECT d.decided_by FROM triage_decisions d"
        " WHERE d.inventory_item_id = i.id"
        " ORDER BY d.decided_at DESC, d.id DESC LIMIT 1) IS DISTINCT FROM 'staff'",
    ]
    params: dict[str, Any] = {"limit": limit}
    if site_id is not None:
        where.append("site_id = :site")
        params["site"] = as_uuid(site_id)
    if only_undecided:
        where.append("decision IS NULL")
    with tenant_tx() as conn:
        rows = list(
            conn.execute(
                text(
                    "SELECT i.*, coalesce((SELECT array_agg(from_url) FROM"
                    " inventory_links l WHERE l.inventory_item_id = i.id), '{}')"
                    " AS linked_from, (SELECT s.output_preference FROM sites s"
                    " WHERE s.id = i.site_id) AS site_output_preference"
                    " FROM inventory_items i WHERE "
                    + " AND ".join(where)
                    + " ORDER BY i.id LIMIT :limit"
                ),
                params,
            ).mappings()
        )
    return [_row(r) for r in rows]


def record_rule_decisions(
    decisions: Iterable[tuple[UUID | str, Mapping[str, Any]]],
) -> int:
    """Append many rule decisions in one transaction; returns the count."""
    count = 0
    with tenant_tx() as conn:
        for item_id, decision in decisions:
            iid = as_uuid(item_id)
            if iid is None:
                continue
            _insert_decision(conn, iid, {**decision, "decided_by": "rules"})
            count += 1
    return count
