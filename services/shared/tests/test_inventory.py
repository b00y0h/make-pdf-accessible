"""Inventory repository: sites, items, cursor pages and append-only decisions."""

from __future__ import annotations

import uuid

import pytest

from services.shared.repositories import inventory as inv
from services.shared.tenancy import use_tenant


def _site(label: str) -> dict:  # type: ignore[type-arg]
    return inv.create_site(
        base_url=f"https://www.{label}-{uuid.uuid4().hex[:6]}.edu/",
        crawl_config={"cms_hosts": ["files.cms.example"]},
    )


def test_sites_and_items_stay_in_their_tenant(tenants) -> None:  # type: ignore[no-untyped-def]
    alpha, beta = tenants
    with use_tenant(alpha.tenant_id):
        site = _site("alpha")
        assert site["base_url"].endswith(".edu")  # trailing slash dropped
        [row] = inv.upsert_items(
            site["id"], [{"url": site["base_url"] + "/a.pdf"}], source="crawler"
        )
        assert row["created"] is True
    with use_tenant(beta.tenant_id):
        assert inv.get_site(site["id"]) is None
        assert inv.get_item(row["id"]) is None
        assert site["id"] not in {s["id"] for s in inv.list_sites()}
        with pytest.raises(inv.InventoryError):
            inv.upsert_items(
                site["id"], [{"url": "https://x.edu/b.pdf"}], source="crawler"
            )
        with pytest.raises(inv.InventoryError):
            inv.record_decision(
                row["id"],
                {
                    "decision": "delete",
                    "rule_id": "R-X-01",
                    "rationale": "x",
                    "decided_by": "rules",
                },
            )


def test_duplicate_site_is_refused(tenants) -> None:  # type: ignore[no-untyped-def]
    alpha, _ = tenants
    with use_tenant(alpha.tenant_id):
        site = _site("dup")
        with pytest.raises(inv.InventoryError, match="already exists"):
            inv.create_site(base_url=site["base_url"] + "/")


def test_upsert_merges_flags_and_counts_links(tenants) -> None:  # type: ignore[no-untyped-def]
    alpha, _ = tenants
    with use_tenant(alpha.tenant_id):
        site = _site("links")
        url = site["base_url"] + "/handbook.pdf"
        inv.upsert_items(
            site["id"],
            [{"url": url, "page_count": 3, "linked_from": [site["base_url"] + "/x"]}],
            source="crawler",
        )
        [again] = inv.upsert_items(
            site["id"],
            [
                {
                    "url": url,
                    "title": "Handbook",
                    "linked_from": [site["base_url"] + "/y"],
                }
            ],
            source="wordpress",
        )
        assert again["created"] is False
        item = inv.get_item(again["id"])
    assert item is not None
    assert sorted(item["source_flags"]) == ["crawler", "wordpress"]
    assert (item["page_count"], item["title"], item["inbound_page_count"]) == (
        3,
        "Handbook",
        2,
    )


def test_cursor_pages_in_priority_then_size_order(tenants) -> None:  # type: ignore[no-untyped-def]
    alpha, _ = tenants
    with use_tenant(alpha.tenant_id):
        site = _site("pages")
        rows = inv.upsert_items(
            site["id"],
            [
                {"url": f"{site['base_url']}/{n}.pdf", "page_count": n}
                for n in range(1, 8)
            ],
            source="crawler",
        )
        # Two items get priority 1; the rest stay undecided (sorted last).
        for row in rows[:2]:
            inv.record_decision(
                row["id"],
                {
                    "decision": "remediate_pdf",
                    "rule_id": "R-PDF-01",
                    "rationale": "x",
                    "priority": 1,
                    "decided_by": "rules",
                },
            )
        seen: list[int] = []
        cursor = None
        while True:
            page = inv.list_items(site_id=site["id"], cursor=cursor, limit=3)
            seen.extend(i["page_count"] for i in page["items"])
            cursor = page["next_cursor"]
            if cursor is None:
                break
        assert seen == [2, 1, 7, 6, 5, 4, 3]
        assert [
            i["page_count"]
            for i in inv.list_items(site_id=site["id"], decision="none")["items"]
        ] == [7, 6, 5, 4, 3]
        with pytest.raises(inv.InventoryError):
            inv.list_items(cursor="not-a-cursor")


def test_override_appends_and_keeps_history(tenants) -> None:  # type: ignore[no-untyped-def]
    alpha, _ = tenants
    with use_tenant(alpha.tenant_id, alpha.user_id):
        site = _site("override")
        [row] = inv.upsert_items(
            site["id"], [{"url": site["base_url"] + "/o.pdf"}], source="crawler"
        )
        inv.record_rule_decisions(
            [
                (
                    row["id"],
                    {
                        "decision": "delete",
                        "rule_id": "R-DEL-01",
                        "rules_version": "v1",
                        "rationale": "unused",
                        "priority": 5,
                        "features": {"doc_type": "minutes"},
                    },
                )
            ]
        )
        inv.override_decision(
            row["id"],
            decision="remediate_pdf",
            note="Board needs it",
            user_id=alpha.user_id,
        )
        history = inv.list_decisions(row["id"])
        item = inv.get_item(row["id"])
    assert [d["decision"] for d in history] == ["remediate_pdf", "delete"]
    assert history[0]["decided_by"] == "staff" and history[0]["rule_id"] == "STAFF"
    assert history[0]["features"] == {"previous_decision": "delete"}
    assert item is not None
    assert (item["decision"], item["priority"], item["document_class"]) == (
        "remediate_pdf",
        5,
        "minutes",
    )


def test_staff_decision_needs_someone(tenants) -> None:  # type: ignore[no-untyped-def]
    alpha, _ = tenants
    with use_tenant(alpha.tenant_id):
        site = _site("who")
        [row] = inv.upsert_items(
            site["id"], [{"url": site["base_url"] + "/w.pdf"}], source="crawler"
        )
        with pytest.raises(Exception, match="check"):
            inv.override_decision(row["id"], decision="delete", note=None, user_id=None)


def test_triage_context(tenants) -> None:  # type: ignore[no-untyped-def]
    alpha, _ = tenants
    with use_tenant(alpha.tenant_id):
        site = _site("ctx")
        ctx = inv.triage_context()
        items = inv.items_for_triage(site_id=site["id"])
    assert ctx["plan"] == "free"
    assert str(ctx["compliance_date"]) == "2027-04-26"
    assert site["base_url"].split("//")[1] in ctx["domains"]
    assert "files.cms.example" in ctx["cms_hosts"]
    assert items == []
