"""The remediation plan as a PDF/UA-1 document (Inventory Spec 4: ``plan.pdf``).

The pipeline Worker gathers the plan (totals by decision and the documents in
recommended order) and posts it here as JSON. This module writes semantic HTML
(headings, captioned tables with header cells, a language and a title) and
renders it with WeasyPrint as PDF/UA-1, so the tags come from the HTML
structure. The result passes veraPDF's PDF/UA-1 profile; the pipeline-containers
CI job checks that against the validator service.

WeasyPrint (BSD-3-Clause) needs Pango at run time (``libpango-1.0-0``,
``libpangoft2-1.0-0``) and a font; the image installs DejaVu.
"""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from datetime import date
from html import escape
from typing import Any

#: Documents listed in the PDF; the CSV export has every one.
MAX_ROWS = 1000

DECISION_LABELS: dict[str, str] = {
    "remediate_pdf": "Remediate the PDF",
    "convert_html": "Convert to an HTML page",
    "archive": "Archive",
    "delete": "Delete",
    "review": "Needs a person's review",
    "exempt_third_party": "Exempt: third-party content",
    "exempt_archived": "Exempt: archived content",
    "keep_as_is": "Keep as is (already accessible)",
    "none": "Not yet decided",
}

#: Summary rows in this order; unknown decisions follow.
DECISION_ORDER = list(DECISION_LABELS)

CSS = """
@page { size: Letter landscape; margin: 14mm 12mm 16mm;
  @bottom-right { content: "Page " counter(page) " of " counter(pages);
    font-family: "DejaVu Sans", sans-serif; font-size: 8pt; color: #444; } }
body { font-family: "DejaVu Sans", sans-serif; font-size: 9pt; color: #111;
  line-height: 1.35; }
h1 { font-size: 17pt; margin: 0 0 4pt; }
h2 { font-size: 12.5pt; margin: 14pt 0 5pt; }
p { margin: 0 0 5pt; }
table { border-collapse: collapse; width: 100%; margin: 0 0 6pt; }
caption { text-align: left; font-weight: bold; padding: 0 0 3pt; }
th, td { border: 0.5pt solid #888; padding: 2.5pt 4pt; text-align: left;
  vertical-align: top; }
thead th { background: #eceff3; }
tbody th { font-weight: normal; }
tbody th .title { font-weight: bold; }
col.doc { width: 46%; }
td.num, th.num { text-align: right; }
tfoot td, tfoot th { font-weight: bold; }
thead { display: table-header-group; }
tr { page-break-inside: avoid; }
.url { color: #333; font-size: 8pt; word-break: break-all; }
"""


def _money(cents: Any) -> str:
    return f"${int(cents or 0) / 100:,.2f}"


def _int(value: Any) -> int:
    try:
        return int(value or 0)
    except (TypeError, ValueError):
        return 0


def _label(decision: Any) -> str:
    key = str(decision) if decision else "none"
    return DECISION_LABELS.get(key, key.replace("_", " ").capitalize())


def _summary(by_decision: Mapping[str, Mapping[str, Any]]) -> list[str]:
    keys = sorted(
        by_decision,
        key=lambda k: (
            DECISION_ORDER.index(k) if k in DECISION_ORDER else len(DECISION_ORDER),
            k,
        ),
    )
    rows = []
    for key in keys:
        row = by_decision[key]
        rows.append(
            "<tr>"
            f'<th scope="row">{escape(_label(key))}</th>'
            f'<td class="num">{_int(row.get("items")):,}</td>'
            f'<td class="num">{_int(row.get("pages")):,}</td>'
            f'<td class="num">{_money(row.get("estimated_cost_cents"))}</td>'
            f'<td class="num">{_money(row.get("estimated_manual_cost_cents"))}</td>'
            "</tr>"
        )
    return rows


def _documents(rows: Sequence[Mapping[str, Any]]) -> list[str]:
    out = []
    for n, row in enumerate(rows[:MAX_ROWS], start=1):
        url = str(row.get("url") or "")
        title = str(row.get("title") or "").strip() or url.rsplit("/", 1)[-1] or url
        pages = row.get("pages")
        out.append(
            "<tr>"
            f'<td class="num">{n}</td>'
            f'<th scope="row"><span class="title">{escape(title)}</span>'
            f'<br><span class="url">{escape(url)}</span></th>'
            f'<td class="num">{"" if pages is None else f"{_int(pages):,}"}</td>'
            f"<td>{escape(_label(row.get('decision')))}</td>"
            f'<td class="num">{escape(str(row.get("priority") or ""))}</td>'
            f'<td class="num">{_money(row.get("estimated_cost_cents"))}</td>'
            f"<td>{escape(str(row.get('owner') or ''))}</td>"
            "</tr>"
        )
    return out


def plan_html(plan: Mapping[str, Any]) -> str:
    """The plan as an HTML document (what WeasyPrint renders)."""
    site = plan.get("site") or {}
    name = str(site.get("name") or site.get("base_url") or "Site")
    base_url = str(site.get("base_url") or "")
    totals = plan.get("totals") or {}
    rows: Sequence[Mapping[str, Any]] = plan.get("rows") or []
    total_items = _int(totals.get("items"))
    generated = str(plan.get("generated_at") or date.today().isoformat())[:10]
    title = f"Accessibility remediation plan: {name}"

    intro = [
        f"<p>Site: {escape(base_url)}. Prepared {escape(generated)} on the "
        f"{escape(str(plan.get('plan') or 'team').capitalize())} plan.</p>",
        f"<p>{total_items:,} documents, {_int(totals.get('pages')):,} pages. "
        f"Estimated cost with Make PDF Accessible: "
        f"{_money(totals.get('estimated_cost_cents'))}; by hand at typical vendor "
        f"rates: {_money(totals.get('estimated_manual_cost_cents'))}.</p>",
    ]
    if plan.get("compliance_date"):
        intro.append(
            "<p>Compliance date (ADA Title II web rule): "
            f"{escape(str(plan['compliance_date'])[:10])}.</p>"
        )

    listed = min(len(rows), MAX_ROWS)
    if total_items > listed:
        note = (
            f"<p>The {listed:,} documents to do first are listed below; the full "
            f"list of {total_items:,} is in the CSV export (plan.csv).</p>"
        )
    else:
        note = "<p>Every document, in the recommended order.</p>"

    return "\n".join(
        [
            "<!DOCTYPE html>",
            '<html lang="en">',
            "<head>",
            '<meta charset="utf-8">',
            f"<title>{escape(title)}</title>",
            '<meta name="author" content="Make PDF Accessible">',
            f'<meta name="description" content="{escape(title)}">',
            f"<style>{CSS}</style>",
            "</head>",
            "<body>",
            "<main>",
            f"<h1>{escape(title)}</h1>",
            *intro,
            "<h2>Summary by decision</h2>",
            "<table>",
            "<caption>Documents, pages and estimated cost for each decision</caption>",
            "<thead><tr>"
            '<th scope="col">Decision</th>'
            '<th scope="col" class="num">Documents</th>'
            '<th scope="col" class="num">Pages</th>'
            '<th scope="col" class="num">Estimated cost</th>'
            '<th scope="col" class="num">By hand</th>'
            "</tr></thead>",
            "<tbody>",
            *_summary(plan.get("by_decision") or {}),
            "</tbody>",
            "<tfoot><tr>"
            '<th scope="row">Total</th>'
            f'<td class="num">{total_items:,}</td>'
            f'<td class="num">{_int(totals.get("pages")):,}</td>'
            f'<td class="num">{_money(totals.get("estimated_cost_cents"))}</td>'
            f'<td class="num">{_money(totals.get("estimated_manual_cost_cents"))}</td>'
            "</tr></tfoot>",
            "</table>",
            "<h2>Documents in recommended order</h2>",
            note,
            "<table>",
            "<caption>Documents, highest priority first</caption>",
            '<colgroup><col><col class="doc"><col><col><col><col><col></colgroup>',
            "<thead><tr>"
            '<th scope="col" class="num">#</th>'
            '<th scope="col">Document</th>'
            '<th scope="col" class="num">Pages</th>'
            '<th scope="col">Decision</th>'
            '<th scope="col" class="num">Priority</th>'
            '<th scope="col" class="num">Estimate</th>'
            '<th scope="col">Owner</th>'
            "</tr></thead>",
            "<tbody>",
            *_documents(rows),
            "</tbody>",
            "</table>",
            "</main>",
            "</body>",
            "</html>",
        ]
    )


def render_plan_pdf(plan: Mapping[str, Any]) -> bytes:
    """Render the plan as PDF/UA-1."""
    import weasyprint  # imported here: it needs Pango, which only this step uses

    pdf: bytes = weasyprint.HTML(string=plan_html(plan)).write_pdf(
        pdf_variant="pdf/ua-1"
    )
    return pdf
