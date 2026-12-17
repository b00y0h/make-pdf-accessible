"""POST /v1/triage/run's service end to end: rules over real rows, appended."""

from __future__ import annotations

import importlib.util
import uuid
from datetime import date
from pathlib import Path

import pytest

from services.shared.repositories import inventory as inv
from services.shared.tenancy import use_tenant

# Loaded by path: importing app.services would pull in the API's AWS clients,
# which this job does not install.
SERVICE = Path(__file__).resolve().parents[2] / "api" / "app" / "services" / "triage.py"


@pytest.fixture
def triage():  # type: ignore[no-untyped-def]
    pytest.importorskip("mpa_triage")
    spec = importlib.util.spec_from_file_location("api_triage_service", SERVICE)
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def test_run_triage_decides_and_keeps_history(tenants, triage) -> None:  # type: ignore[no-untyped-def]
    alpha, beta = tenants
    with use_tenant(alpha.tenant_id):
        site = inv.create_site(base_url=f"https://www.t{uuid.uuid4().hex[:6]}.edu")
        base = site["base_url"]
        inv.upsert_items(
            site["id"],
            [
                {
                    "url": f"{base}/forms/leave.pdf",
                    "is_form": True,
                    "has_text_layer": True,
                    "page_count": 2,
                    "linked_from": [f"{base}/hr"],
                },
                {
                    "url": f"{base}/old/unused.pdf",
                    "has_text_layer": True,
                    "page_count": 9,
                    "views_90d": 0,
                    "inbound_page_count": 0,
                },
                {"url": "https://vendor.example.com/brochure.pdf", "page_count": 4},
                {
                    "url": f"{base}/admissions/scan.pdf",
                    "has_text_layer": False,
                    "page_count": 10,
                    "linked_from": [f"{base}/admissions"],
                },
            ],
            source="crawler",
        )
        summary = triage.run_triage(site_id=site["id"], today=date(2026, 12, 7))
        assert summary["items"] == 4
        assert summary["by_decision"] == {
            "remediate_pdf": 1,
            "delete": 1,
            "exempt_third_party": 1,
            "review": 1,
        }
        # free plan shows the Starter list price: 2 + 10 pages at $0.95
        assert summary["estimated_cost_cents"] == 12 * 95

        items = {
            i["url"].rsplit("/", 1)[1]: i
            for i in inv.list_items(site_id=site["id"])["items"]
        }
        assert items["scan.pdf"]["priority"] == 1  # admissions path: R-CUR-01
        assert items["scan.pdf"]["decision"] == "review"
        assert items["unused.pdf"]["decision"] == "delete"

        # a second run appends; the first decisions stay
        triage.run_triage(site_id=site["id"], today=date(2026, 12, 7))
        history = inv.list_decisions(items["leave.pdf"]["id"])
        assert [h["rule_id"] for h in history] == ["R-FORM-01", "R-FORM-01"]
        assert history[0]["rules_version"] == "v1"
        assert history[0]["features"]["inbound_page_count"] == 1

        # a staff override survives the next run
        inv.override_decision(
            items["unused.pdf"]["id"],
            decision="keep_as_is",
            note="Owner wants it",
            user_id=alpha.user_id,
        )
        triage.run_triage(site_id=site["id"], today=date(2026, 12, 7))
        assert inv.get_item(items["unused.pdf"]["id"])["decision"] == "keep_as_is"

        # only_undecided skips items that already have a decision
        assert triage.run_triage(site_id=site["id"], only_undecided=True)["items"] == 0

    with use_tenant(beta.tenant_id):
        assert triage.run_triage(site_id=site["id"])["items"] == 0


# -- the site's output preference (sites.output_preference, migration 0027) ----


def _set_preference(site_id: str, value: str) -> None:
    from sqlalchemy import text

    from services.shared.tenancy import tenant_tx

    with tenant_tx() as conn:
        conn.execute(
            text("UPDATE sites SET output_preference = :v WHERE id = :s"),
            {"v": value, "s": site_id},
        )


def _report_site() -> tuple[dict, dict]:  # type: ignore[type-arg]
    site = inv.create_site(base_url=f"https://www.p{uuid.uuid4().hex[:6]}.edu")
    base = site["base_url"]
    inv.upsert_items(
        site["id"],
        [
            {
                "url": f"{base}/research/annual-report.pdf",
                "has_text_layer": True,
                "page_count": 60,
                "document_class": "report",
                "views_90d": 4,
            },
            {
                "url": f"{base}/hr/leave.pdf",
                "has_text_layer": True,
                "page_count": 2,
                "is_form": True,
                "views_90d": 4,
            },
        ],
        source="crawler",
    )
    items = {
        i["url"].rsplit("/", 1)[1]: i
        for i in inv.list_items(site_id=site["id"])["items"]
    }
    return site, items


def test_items_for_triage_carry_the_site_preference(tenants) -> None:  # type: ignore[no-untyped-def]
    alpha, _ = tenants
    with use_tenant(alpha.tenant_id):
        site, _items = _report_site()
        assert {
            i["site_output_preference"]
            for i in inv.items_for_triage(site_id=site["id"])
        } == {"rules"}
        _set_preference(site["id"], "remediate_pdf")
        assert {
            i["site_output_preference"]
            for i in inv.items_for_triage(site_id=site["id"])
        } == {"remediate_pdf"}


def test_run_triage_follows_the_site_preference(tenants, triage) -> None:  # type: ignore[no-untyped-def]
    alpha, _ = tenants
    with use_tenant(alpha.tenant_id):
        site, items = _report_site()
        triage.run_triage(site_id=site["id"], today=date(2026, 12, 7))
        assert inv.list_decisions(items["annual-report.pdf"]["id"])[0]["rule_id"] == (
            "R-PDF-01"
        )

        _set_preference(site["id"], "convert_html")
        triage.run_triage(site_id=site["id"], today=date(2026, 12, 7))
        report = inv.list_decisions(items["annual-report.pdf"]["id"])[0]
        assert (report["decision"], report["rule_id"]) == (
            "convert_html",
            "R-SITE-HTML-01",
        )
        assert report["features"]["site_output_preference"] == "convert_html"
        # an exclusion rule still wins
        assert inv.list_decisions(items["leave.pdf"]["id"])[0]["rule_id"] == (
            "R-FORM-01"
        )


def test_triage_site_follows_the_preference_and_keeps_staff(tenants, app) -> None:  # type: ignore[no-untyped-def]
    pytest.importorskip("mpa_triage")
    from mpa_db import tenant_transaction
    from mpa_triage.store import triage_site

    alpha, _ = tenants
    with use_tenant(alpha.tenant_id):
        site, items = _report_site()
        inv.override_decision(
            items["leave.pdf"]["id"],
            decision="keep_as_is",
            note="Owner wants it",
            user_id=alpha.user_id,
        )
        _set_preference(site["id"], "convert_html")

    with tenant_transaction(app, alpha.tenant_id) as conn:
        page = triage_site(conn, uuid.UUID(site["id"]), today=date(2026, 12, 7))
    assert (page["decided"], page["kept_staff"]) == (1, 1)

    with use_tenant(alpha.tenant_id):
        report = inv.list_decisions(items["annual-report.pdf"]["id"])[0]
        assert (report["decision"], report["rule_id"]) == (
            "convert_html",
            "R-SITE-HTML-01",
        )
        leave = inv.list_decisions(items["leave.pdf"]["id"])
        assert [(d["decided_by"], d["decision"]) for d in leave] == [
            ("staff", "keep_as_is")
        ]
        assert inv.get_item(items["leave.pdf"]["id"])["decision"] == "keep_as_is"
