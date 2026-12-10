"""One test per rule in rules/v1.yaml, plus ordering and null handling."""

from __future__ import annotations

from datetime import date
from typing import Any

import pytest

from mpa_triage import TenantContext, load_rules, parse_rules, triage_item
from mpa_triage.rules import decide

TENANT = TenantContext.build(
    ["example.edu"], cms_hosts=["example.cdn-cms.net"], today=date(2026, 12, 7)
)

# A born-digital document in use on the institution's own site: R-PDF-01.
BASE: dict[str, Any] = {
    "url": "https://www.example.edu/research/annual-results.pdf",
    "title": "Annual results",
    "page_count": 12,
    "has_text_layer": True,
    "is_form": False,
    "is_encrypted": False,
    "in_media_library": None,
    "views_90d": None,
    "inbound_page_count": 3,
    "last_modified": "2026-09-01T00:00:00Z",
    "document_class": "report",
    "source_flags": ["crawler"],
}


def run(**changes: Any) -> Any:
    return triage_item({**BASE, **changes}, TENANT, plan="team")


def test_every_rule_has_a_test() -> None:
    tested = {
        "R-3P-01",
        "R-DEL-01",
        "R-ARCH-01",
        "R-ENC-01",
        "R-FORM-01",
        "R-LAYOUT-01",
        "R-SCAN-01",
        "R-STEM-01",
        "R-SITE-PDF-01",
        "R-SITE-HTML-01",
        "R-HTML-01",
        "R-PDF-01",
        "R-UNK-01",
        "R-CUR-01",
    }
    assert {r.id for r in load_rules("v1").rules} == tested


def test_r_3p_01_third_party_host() -> None:
    result = run(url="https://vendor.example.com/brochure.pdf")
    assert (result.decision, result.rule_id) == ("exempt_third_party", "R-3P-01")
    assert result.citation == "28 CFR 35.201(c)"
    assert result.estimated_cost_cents == 0


@pytest.mark.parametrize(
    "changes",
    [
        {"url": "https://catalog.example.edu/x.pdf"},  # subdomain
        {"url": "https://files.example.cdn-cms.net/x.pdf"},  # CMS file host
        {"url": "https://other.org/x.pdf", "source_flags": ["wordpress"]},
        # a file on the institution's own SharePoint or CDN, fetched as owned
        {
            "url": "https://wcquakers-my.sharepoint.com/x.pdf",
            "source_flags": ["crawler", "owned_host"],
        },
    ],
)
def test_r_3p_01_does_not_catch_own_or_cms_hosts(changes: dict[str, Any]) -> None:
    assert run(**changes).rule_id != "R-3P-01"


def test_r_3p_01_needs_known_domains() -> None:
    result = triage_item(
        {**BASE, "url": "https://vendor.example.com/x.pdf"}, TenantContext.build()
    )
    assert result.rule_id == "R-PDF-01"


def test_r_del_01_orphaned_and_unused() -> None:
    result = run(inbound_page_count=0, views_90d=0)
    assert (result.decision, result.rule_id) == ("delete", "R-DEL-01")
    assert result.estimated_cost_cents == 0


@pytest.mark.parametrize(
    "changes",
    [
        {"inbound_page_count": 0, "views_90d": None},  # usage unknown
        {"inbound_page_count": 0, "views_90d": 0, "in_media_library": True},
        {"inbound_page_count": 1, "views_90d": 0},
    ],
)
def test_r_del_01_never_guesses(changes: dict[str, Any]) -> None:
    assert run(**changes).decision != "delete"


def test_r_arch_01_old_unused_minutes() -> None:
    result = run(
        url="https://www.example.edu/board/minutes-2019-03.pdf",
        last_modified="2019-03-15",
        views_90d=0,
    )
    assert (result.decision, result.rule_id) == ("exempt_archived", "R-ARCH-01")


@pytest.mark.parametrize(
    "changes",
    [
        {"last_modified": "2027-06-01"},  # after the compliance date
        {"last_modified": None},  # unknown age
        {"views_90d": 5},  # in use
        {"url": "https://www.example.edu/board/rules.pdf", "title": "Rules"},
    ],
)
def test_r_arch_01_needs_all_conditions(changes: dict[str, Any]) -> None:
    item = {
        "url": "https://www.example.edu/board/minutes-2019-03.pdf",
        "last_modified": "2019-03-15",
        "views_90d": 0,
        **changes,
    }
    assert run(**item).rule_id != "R-ARCH-01"


def test_r_arch_01_uses_the_tenant_compliance_date() -> None:
    later = TenantContext.build(
        ["example.edu"], compliance_date=date(2028, 4, 26), today=date(2026, 12, 7)
    )
    item = {
        **BASE,
        "url": "https://www.example.edu/board/agenda.pdf",
        "last_modified": "2027-06-01",
        "views_90d": 0,
    }
    assert triage_item(item, later).rule_id == "R-ARCH-01"
    assert triage_item(item, TENANT).rule_id != "R-ARCH-01"


def test_r_enc_01_encrypted() -> None:
    result = run(is_encrypted=True, has_text_layer=None)
    assert (result.decision, result.proposal, result.rule_id) == (
        "review",
        "remediate_pdf",
        "R-ENC-01",
    )


def test_r_form_01_fillable_form() -> None:
    result = run(is_form=True, document_class="policy", page_count=2)
    assert (result.decision, result.rule_id) == ("remediate_pdf", "R-FORM-01")


@pytest.mark.parametrize(
    "label", ["brochure", "poster", "flyer", "infographic", "newsletter"]
)
def test_r_layout_01_layout_heavy(label: str) -> None:
    result = run(document_class=label, page_count=2)
    assert (result.decision, result.rule_id) == ("remediate_pdf", "R-LAYOUT-01")


def test_r_scan_01_no_text_layer() -> None:
    result = run(has_text_layer=False)
    assert (result.decision, result.proposal, result.rule_id) == (
        "review",
        "remediate_pdf",
        "R-SCAN-01",
    )
    # priced as its proposal
    assert result.estimated_cost_cents == 12 * 90


@pytest.mark.parametrize("label", ["math", "science_paper"])
def test_r_stem_01_stem(label: str) -> None:
    result = run(document_class=label)
    assert (result.decision, result.rule_id) == ("review", "R-STEM-01")


@pytest.mark.parametrize(
    "label", ["policy", "syllabus", "guide", "notice", "faq", "catalog_page"]
)
def test_r_html_01_text_heavy(label: str) -> None:
    result = run(document_class=label, page_count=30)
    assert (result.decision, result.rule_id) == ("convert_html", "R-HTML-01")


@pytest.mark.parametrize(
    "changes",
    [
        {"document_class": "policy", "page_count": 31},
        {"document_class": "policy", "page_count": None},
        {"document_class": "unknown", "page_count": 4},
        {"document_class": "report", "page_count": 4},
    ],
)
def test_r_html_01_limits(changes: dict[str, Any]) -> None:
    assert run(**changes).rule_id == "R-PDF-01"


def test_r_pdf_01_print_fidelity() -> None:
    result = run()
    assert (result.decision, result.rule_id) == ("remediate_pdf", "R-PDF-01")
    assert result.priority == 3
    assert (result.estimated_cost_cents, result.estimated_manual_cost_cents) == (
        12 * 90,
        12 * 500,
    )


def test_r_unk_01_nothing_known() -> None:
    result = triage_item({"url": "https://www.example.edu/x.pdf"}, TENANT)
    assert (result.decision, result.rule_id) == ("review", "R-UNK-01")


@pytest.mark.parametrize(
    "changes",
    [
        {"views_90d": 12},
        {"url": "https://www.example.edu/admissions/checklist.pdf"},
        {"url": "https://www.example.edu/financial-aid/verification.pdf"},
    ],
)
def test_r_cur_01_raises_priority(changes: dict[str, Any]) -> None:
    result = run(**changes)
    assert result.rule_id == "R-PDF-01"  # the decision is unchanged
    assert result.priority == 1
    assert result.features["priority_rules"] == ["R-CUR-01"]


def test_r_cur_01_from_a_linking_page() -> None:
    result = triage_item(
        BASE,
        TENANT,
        linked_from=["https://www.example.edu/housing/apply"],
    )
    assert result.priority == 1


def test_priority_rules_never_lower_priority() -> None:
    rules = parse_rules("""
version: t
rules:
  - id: R-A-01
    when: true
    decision: delete
    priority: 1
    rationale: a
  - id: R-B-01
    when: true
    priority: 4
    rationale: b
""")
    outcome = decide(rules, {})
    assert outcome.priority == 1
    assert outcome.priority_rule_ids == ("R-B-01",)


def test_first_matching_rule_wins_and_order_is_stable() -> None:
    # Third party, orphaned and scanned: R-3P-01 comes first in the file.
    item = {
        **BASE,
        "url": "https://vendor.example.com/x.pdf",
        "inbound_page_count": 0,
        "views_90d": 0,
        "has_text_layer": False,
    }
    results = {triage_item(item, TENANT).rule_id for _ in range(5)}
    assert results == {"R-3P-01"}


@pytest.mark.parametrize(
    "yaml_text",
    [
        "version: t\nrules:\n  - {id: R-A-01, when: 'true', rationale: x}",
        "version: t\nrules:\n  - {id: R-A-01, when: 'true', decision: delete, proposal: delete, rationale: x}",
        "version: t\nrules:\n  - {id: R-A-01, when: 'a(', decision: delete, rationale: x}",
        "version: t\nrules:\n  - {id: bad, when: 'true', decision: delete, rationale: x}",
        "version: t\nrules:\n  - {id: R-A-01, when: 'true', decision: delete, rationale: x}\n"
        "  - {id: R-A-01, when: 'true', decision: delete, rationale: x}",
    ],
)
def test_bad_rule_files_are_refused(yaml_text: str) -> None:
    with pytest.raises(ValueError):
        parse_rules(yaml_text)


def test_features_are_json_ready() -> None:
    import json

    json.dumps(run().features)


# -- the site's output preference (ADR-0005 per-site override, migration 0027) --

PREFERENCES = [None, "rules", "convert_html", "remediate_pdf"]


def with_preference(preference: str | None, **changes: Any) -> Any:
    item = {**BASE, **changes}
    if preference is not None:
        item["site_output_preference"] = preference
    return triage_item(item, TENANT, plan="team")


def test_site_preference_is_a_feature() -> None:
    assert run().features["site_output_preference"] is None
    assert (
        with_preference("convert_html").features["site_output_preference"]
        == "convert_html"
    )


def test_r_site_pdf_01_keeps_a_short_policy_as_pdf() -> None:
    item = {"page_count": 10, "document_class": "policy"}
    assert run(**item).rule_id == "R-HTML-01"  # what the rules alone decide
    result = with_preference("remediate_pdf", **item)
    assert (result.decision, result.rule_id) == ("remediate_pdf", "R-SITE-PDF-01")
    assert result.priority == 3


def test_r_site_html_01_converts_a_long_report() -> None:
    item = {"page_count": 60, "document_class": "report"}
    assert run(**item).rule_id == "R-PDF-01"  # what the rules alone decide
    result = with_preference("convert_html", **item)
    assert (result.decision, result.rule_id) == ("convert_html", "R-SITE-HTML-01")
    assert result.priority == 3


@pytest.mark.parametrize("preference", [None, "rules"])
@pytest.mark.parametrize(
    "changes, rule_id",
    [
        ({"page_count": 10, "document_class": "policy"}, "R-HTML-01"),
        ({"page_count": 60, "document_class": "report"}, "R-PDF-01"),
        ({}, "R-PDF-01"),
    ],
)
def test_rules_preference_decides_as_today(
    preference: str | None, changes: dict[str, Any], rule_id: str
) -> None:
    assert with_preference(preference, **changes).rule_id == rule_id


@pytest.mark.parametrize("preference", ["convert_html", "remediate_pdf"])
def test_site_rules_need_a_known_text_layer(preference: str) -> None:
    # Nothing known about the file: a person looks at it, whatever the preference.
    result = triage_item(
        {"url": "https://www.example.edu/x.pdf", "site_output_preference": preference},
        TENANT,
    )
    assert result.rule_id == "R-UNK-01"
    assert with_preference(preference, has_text_layer=None).rule_id == "R-UNK-01"


@pytest.mark.parametrize("preference", ["html", "pdf", "", "RULES"])
def test_an_unknown_preference_fires_neither_site_rule(preference: str) -> None:
    item = {"page_count": 60, "document_class": "report"}
    assert with_preference(preference, **item).rule_id == "R-PDF-01"
    item = {"page_count": 10, "document_class": "policy"}
    assert with_preference(preference, **item).rule_id == "R-HTML-01"


# Each exclusion rule's item has a text layer (except the scanned one), so a site rule
# placed ahead of it would catch the item and change the decision.
EXCLUSIONS: dict[str, tuple[dict[str, Any], str]] = {
    "third_party": ({"url": "https://vendor.example.com/x.pdf"}, "R-3P-01"),
    "delete": ({"inbound_page_count": 0, "views_90d": 0}, "R-DEL-01"),
    "archived": (
        {
            "url": "https://www.example.edu/board/minutes-2019-03.pdf",
            "last_modified": "2019-03-15",
            "views_90d": 0,
        },
        "R-ARCH-01",
    ),
    "encrypted": ({"is_encrypted": True}, "R-ENC-01"),
    "form": ({"is_form": True, "document_class": "policy"}, "R-FORM-01"),
    "layout_heavy": ({"document_class": "brochure"}, "R-LAYOUT-01"),
    "scanned": ({"has_text_layer": False}, "R-SCAN-01"),
    "stem": ({"document_class": "math"}, "R-STEM-01"),
}


@pytest.mark.parametrize("preference", PREFERENCES)
@pytest.mark.parametrize("kind", sorted(EXCLUSIONS))
def test_exclusions_win_over_every_preference(
    kind: str, preference: str | None
) -> None:
    changes, rule_id = EXCLUSIONS[kind]
    baseline = with_preference(None, **changes)
    result = with_preference(preference, **changes)
    # the preference was read, and the exclusion still decided
    assert result.features["site_output_preference"] == preference
    assert result.rule_id == rule_id
    assert (result.decision, result.proposal, result.rule_id) == (
        baseline.decision,
        baseline.proposal,
        baseline.rule_id,
    )


@pytest.mark.parametrize(
    "rule_id, ok",
    [
        ("R-SITE-PDF-01", True),
        ("R-HTML-01", True),
        ("R-SITE-PDF-1", False),
        ("R-site-PDF-01", False),
        ("R--01", False),
        ("R-SITE--01", False),
    ],
)
def test_rule_ids_may_name_an_area_in_parts(rule_id: str, ok: bool) -> None:
    text = f"version: t\nrules:\n  - {{id: {rule_id}, when: 'true', decision: delete, rationale: x}}"
    if ok:
        assert parse_rules(text).rules[0].id == rule_id
    else:
        with pytest.raises(ValueError):
            parse_rules(text)
