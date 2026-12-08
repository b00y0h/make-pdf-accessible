"""Cost estimates for a triage decision (Inventory & Triage PRD, Feature 3).

``estimated_cost_cents = page_count x price_for(decision, plan)`` from the
published price list (``docs/business/BUSINESS-PLAN.md`` section 5; a unit test
keeps the two in step), and ``estimated_manual_cost_cents = page_count x 500``,
the middle of the $2.50 to $12 a page that human remediation costs, shown
beside it. Delete, archive, exempt and keep-as-is decisions cost nothing.

HTML conversion and PDF remediation are priced the same per page until the
business plan publishes separate prices (owner decision "per-path pricing");
splitting them is a change to :data:`PRICE_PER_PAGE_CENTS` alone.
"""

from __future__ import annotations

from typing import Final, Literal

Plan = Literal["free", "starter", "team", "campus", "system"]
Path = Literal["convert_html", "remediate_pdf"]

# Cents per page, by plan and path: each plan's published overage price.
# Free shows the Starter list price (what the work would cost on the entry
# plan). "system" is the Enterprise plan (renamed 2026-12-07; the key stays):
# it is negotiated, so the Campus price is the ceiling a quote starts from.
PRICE_PER_PAGE_CENTS: Final[dict[Plan, dict[Path, int]]] = {
    "free": {"convert_html": 95, "remediate_pdf": 95},
    "starter": {"convert_html": 95, "remediate_pdf": 95},
    "team": {"convert_html": 90, "remediate_pdf": 90},
    "campus": {"convert_html": 55, "remediate_pdf": 55},
    "system": {"convert_html": 55, "remediate_pdf": 55},
}

MANUAL_CENTS_PER_PAGE: Final = 500

_PAID: Final = frozenset({"convert_html", "remediate_pdf"})


def price_for(decision: str, plan: str, proposal: str | None = None) -> int:
    """Cents per page for a decision; a review is priced as its proposal."""
    path = proposal if decision == "review" else decision
    if path not in _PAID:
        return 0
    prices = PRICE_PER_PAGE_CENTS.get(plan, PRICE_PER_PAGE_CENTS["team"])  # type: ignore[call-overload]
    cents: int = prices[path]
    return cents


def estimate(
    decision: str, plan: str, page_count: int | None, proposal: str | None = None
) -> tuple[int, int]:
    """``(estimated_cost_cents, estimated_manual_cost_cents)``.

    An unknown page count estimates nothing rather than guessing.
    """
    pages = page_count or 0
    per_page = price_for(decision, plan, proposal)
    if per_page == 0:
        return 0, 0
    return pages * per_page, pages * MANUAL_CENTS_PER_PAGE
