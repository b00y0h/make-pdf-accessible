"""A crawl's report from a deployed database: progress, failures, inventory and triage.

Run by .github/workflows/crawl-report.yml with the environment's DATABASE_MIGRATOR_URL (the
owner role, which reads every tenant's rows); prints Markdown for the job summary. Only
aggregates and the site's own public URLs are printed, never keys or personal data.

    python scripts/ops/crawl_report.py <crawl id>
"""

from __future__ import annotations

import os
import sys
from typing import Any
from uuid import UUID

from sqlalchemy import create_engine, text


def _url(raw: str) -> str:
    if raw.startswith("postgres://"):
        raw = "postgresql://" + raw[len("postgres://") :]
    return raw.replace("postgresql://", "postgresql+psycopg://", 1)


def _table(rows: list[Any], headers: list[str]) -> str:
    if not rows:
        return "_none_\n"
    out = ["| " + " | ".join(headers) + " |", "|" + "---|" * len(headers)]
    for row in rows:
        cells = [str(v).replace("|", "\\|") if v is not None else "" for v in row]
        out.append("| " + " | ".join(cells) + " |")
    return "\n".join(out) + "\n"


def report(conn: Any, crawl_id: UUID) -> str:
    crawl = (
        conn.execute(
            text(
                "SELECT c.*, s.base_url, t.slug AS tenant FROM crawls c"
                " JOIN sites s ON s.id = c.site_id JOIN tenants t ON t.id = c.tenant_id"
                " WHERE c.id = :c"
            ),
            {"c": crawl_id},
        )
        .mappings()
        .one_or_none()
    )
    if crawl is None:
        return f"No crawl {crawl_id}.\n"
    cols = {
        r[0]
        for r in conn.execute(
            text(
                "SELECT column_name FROM information_schema.columns"
                " WHERE table_name = 'crawl_frontier'"
            )
        )
    }
    out = [f"# Crawl of {crawl['base_url']}\n"]
    out.append(
        _table(
            [
                [
                    crawl["status"],
                    crawl["tenant"],
                    crawl["started_at"],
                    crawl["finished_at"],
                    crawl["pages_fetched"],
                    crawl["pdfs_found"],
                    crawl["pdfs_new"],
                    crawl["errors"],
                    crawl.get("resumes"),
                    crawl.get("error_code"),
                ]
            ],
            [
                "status",
                "tenant",
                "started",
                "finished",
                "pages fetched",
                "PDFs found",
                "new",
                "errors",
                "resumes",
                "error",
            ],
        )
    )
    states = conn.execute(
        text(
            "SELECT state, count(*) FROM crawl_frontier WHERE crawl_id = :c"
            " GROUP BY state ORDER BY count(*) DESC"
        ),
        {"c": crawl_id},
    ).all()
    out.append("\n## URLs by state\n")
    out.append(_table([list(r) for r in states], ["state", "URLs"]))
    if "done_at" in cols:
        pace = conn.execute(
            text(
                "SELECT count(*) FROM crawl_frontier WHERE crawl_id = :c"
                " AND done_at > now() - interval '10 minutes'"
            ),
            {"c": crawl_id},
        ).scalar_one()
        out.append(f"\nDone in the last 10 minutes: {pace} URLs.\n")
    if "reason" in cols:
        reasons = conn.execute(
            text(
                "SELECT coalesce(reason, 'unrecorded'), count(*) FROM crawl_frontier"
                " WHERE crawl_id = :c AND state = 'failed'"
                " GROUP BY 1 ORDER BY 2 DESC LIMIT 20"
            ),
            {"c": crawl_id},
        ).all()
        out.append("\n## Failures by reason\n")
        out.append(_table([list(r) for r in reasons], ["reason", "URLs"]))
        sample = conn.execute(
            text(
                "SELECT url, reason, referrers->0->>0 FROM crawl_frontier"
                " WHERE crawl_id = :c AND state = 'failed' ORDER BY url LIMIT 25"
            ),
            {"c": crawl_id},
        ).all()
        out.append("\n## Some failed URLs\n")
        out.append(_table([list(r) for r in sample], ["URL", "reason", "linked from"]))

    site = crawl["site_id"]
    out.append("\n## Inventory\n")
    totals = conn.execute(
        text(
            "SELECT count(*), coalesce(sum(page_count), 0),"
            " count(*) FILTER (WHERE 'external' = ANY(source_flags)),"
            " count(*) FILTER (WHERE 'owned_host' = ANY(source_flags)),"
            " count(*) FILTER (WHERE is_tagged), count(*) FILTER (WHERE NOT has_text_layer),"
            " count(*) FILTER (WHERE is_form), count(*) FILTER (WHERE is_encrypted)"
            " FROM inventory_items WHERE site_id = :s AND removed_at IS NULL"
        ),
        {"s": site},
    ).one()
    out.append(
        _table(
            [list(totals)],
            [
                "PDFs",
                "pages",
                "external",
                "on file hosts",
                "tagged",
                "scanned (no text)",
                "forms",
                "encrypted",
            ],
        )
    )
    decisions = conn.execute(
        text(
            "SELECT coalesce(decision, 'none'), count(*), coalesce(sum(page_count), 0)"
            " FROM inventory_items WHERE site_id = :s AND removed_at IS NULL"
            " GROUP BY 1 ORDER BY 2 DESC"
        ),
        {"s": site},
    ).all()
    out.append("\n## Triage decisions\n")
    out.append(_table([list(r) for r in decisions], ["decision", "PDFs", "pages"]))
    top = conn.execute(
        text(
            # Counted from inventory_links: inbound_page_count was left at 0 by
            # crawls before the crawler kept it up to date.
            "SELECT url, page_count, decision, priority,"
            " (SELECT count(*) FROM inventory_links l"
            "  WHERE l.inventory_item_id = i.id) AS inbound"
            " FROM inventory_items i WHERE site_id = :s AND removed_at IS NULL"
            " AND NOT ('external' = ANY(source_flags))"
            " ORDER BY priority NULLS LAST, inbound DESC, url LIMIT 25"
        ),
        {"s": site},
    ).all()
    out.append("\n## Top PDFs (priority, then most linked)\n")
    out.append(
        _table(
            [list(r) for r in top],
            ["URL", "pages", "decision", "priority", "linked from (pages)"],
        )
    )
    return "\n".join(out)


def main() -> int:
    if len(sys.argv) != 2:
        print(__doc__)
        return 2
    crawl_id = UUID(sys.argv[1])
    engine = create_engine(_url(os.environ["DATABASE_MIGRATOR_URL"]))
    with engine.connect() as conn:
        print(report(conn, crawl_id))
    return 0


if __name__ == "__main__":
    sys.exit(main())
