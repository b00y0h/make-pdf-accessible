"""Cost math, and the price list kept in step with the business plan."""

from __future__ import annotations

import re
from pathlib import Path

import pytest

from mpa_triage.cost import MANUAL_CENTS_PER_PAGE, PRICE_PER_PAGE_CENTS, estimate

PLAN = Path(__file__).resolve().parents[3] / "docs" / "business" / "BUSINESS-PLAN.md"


def _overage_cents(plan_name: str) -> int:
    text = PLAN.read_text(encoding="utf-8")
    row = next(
        line for line in text.splitlines() if line.startswith(f"| **{plan_name}**")
    )
    match = re.search(r"\$(\d+)\.(\d{2})/page", row)
    assert match, f"no per-page price in the {plan_name} row"
    return int(match.group(1)) * 100 + int(match.group(2))


@pytest.mark.parametrize(("plan", "row"), [("team", "Team"), ("campus", "Campus")])
def test_prices_match_the_business_plan(plan: str, row: str) -> None:
    published = _overage_cents(row)
    assert set(PRICE_PER_PAGE_CENTS[plan].values()) == {published}  # type: ignore[index]


@pytest.mark.parametrize(
    ("decision", "proposal", "expected"),
    [
        ("remediate_pdf", None, (10 * 95, 10 * MANUAL_CENTS_PER_PAGE)),
        ("convert_html", None, (10 * 95, 10 * MANUAL_CENTS_PER_PAGE)),
        ("review", "remediate_pdf", (10 * 95, 10 * MANUAL_CENTS_PER_PAGE)),
        ("review", None, (0, 0)),
        ("delete", None, (0, 0)),
        ("archive", None, (0, 0)),
        ("exempt_third_party", None, (0, 0)),
        ("exempt_archived", None, (0, 0)),
        ("keep_as_is", None, (0, 0)),
    ],
)
def test_estimate(
    decision: str, proposal: str | None, expected: tuple[int, int]
) -> None:
    assert estimate(decision, "team", 10, proposal) == expected


def test_campus_and_unknown_pages() -> None:
    assert estimate("remediate_pdf", "campus", 10) == (600, 5000)
    assert estimate("remediate_pdf", "team", None) == (0, 0)
    assert estimate("remediate_pdf", "unheard-of", 1) == (95, 500)
