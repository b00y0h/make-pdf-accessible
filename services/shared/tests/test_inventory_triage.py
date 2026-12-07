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
