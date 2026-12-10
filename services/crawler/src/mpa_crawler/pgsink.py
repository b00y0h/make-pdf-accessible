"""The crawl's Postgres side: frontier, sink and the run (Inventory Spec 2).

Every statement runs as the crawl's tenant (``mpa_db.tenant_transaction``),
so row-level security applies to the crawler exactly as to the API.

- :class:`PgFrontier` keeps the queue in ``crawl_frontier``, so the ``crawl``
  Workflow can run the crawl in batches on any Container instance.
- :class:`PgSink` writes ``inventory_items`` (by canonical URL; duplicates by
  SHA-256 go to ``alternate_urls``) and ``inventory_links``, and counts new and
  changed documents.
- :func:`run_batch` runs one batch of a crawl and updates its ``crawls`` row;
  the last batch marks items not seen in this crawl as removed.
"""

from __future__ import annotations

import hashlib
import json
import logging
import time
from collections.abc import Sequence
from dataclasses import asdict, astuple, dataclass
from typing import Any
from uuid import UUID

from sqlalchemy import Connection, Engine, text

from .crawler import CrawlConfig, Crawler, CrawlStats
from .frontier import MAX_REFERRERS, Added, Referrer, State
from .probe import Probe

logger = logging.getLogger(__name__)


def _hash(url: str) -> bytes:
    return hashlib.sha256(url.encode()).digest()


@dataclass
class _Scope:
    engine: Engine
    tenant_id: UUID
    crawl_id: UUID

    def tx(self) -> Any:
        from mpa_db import tenant_transaction

        return tenant_transaction(self.engine, self.tenant_id)


class PgFrontier:
    def __init__(self, engine: Engine, tenant_id: UUID, crawl_id: UUID) -> None:
        self._s = _Scope(engine, tenant_id, crawl_id)

    def add(self, url: str, depth: int, referrer: Referrer | None = None) -> Added:
        refs = json.dumps([list(referrer)] if referrer else [])
        with self._s.tx() as conn:
            row = conn.execute(
                text(
                    "INSERT INTO crawl_frontier (tenant_id, crawl_id, url_hash, url,"
                    " depth, referrers) VALUES (app_current_tenant_id(), :c, :h, :u,"
                    " :d, CAST(:r AS jsonb))"
                    " ON CONFLICT (crawl_id, url_hash) DO UPDATE SET referrers ="
                    " CASE WHEN crawl_frontier.state = 'pending'"
                    "  AND jsonb_array_length(crawl_frontier.referrers) < :max"
                    " THEN crawl_frontier.referrers || EXCLUDED.referrers"
                    " ELSE crawl_frontier.referrers END"
                    " RETURNING (xmax = 0) AS created, state"
                ),
                {
                    "c": self._s.crawl_id,
                    "h": _hash(url),
                    "u": url,
                    "d": depth,
                    "r": refs,
                    "max": MAX_REFERRERS,
                },
            ).one()
        if row.created:
            return "new"
        return "pending" if row.state == "pending" else "done"

    def add_many(
        self, items: Sequence[tuple[str, int, Referrer | None]]
    ) -> list[Added]:
        """:meth:`add` for a page's links in one statement (one round trip)."""
        if not items:
            return []
        first: dict[str, int] = {}  # url -> index of its first occurrence
        for i, (url, _, _) in enumerate(items):
            first.setdefault(url, i)
        unique = [items[i] for i in sorted(first.values())]
        with self._s.tx() as conn:
            rows = conn.execute(
                text(
                    "INSERT INTO crawl_frontier (tenant_id, crawl_id, url_hash, url,"
                    " depth, referrers)"
                    " SELECT app_current_tenant_id(), :c, h, u, d, CAST(r AS jsonb)"
                    " FROM unnest(CAST(:hs AS bytea[]), CAST(:us AS text[]),"
                    "  CAST(:ds AS int[]), CAST(:rs AS text[])) AS t(h, u, d, r)"
                    " ON CONFLICT (crawl_id, url_hash) DO UPDATE SET referrers ="
                    " CASE WHEN crawl_frontier.state = 'pending'"
                    "  AND jsonb_array_length(crawl_frontier.referrers) < :max"
                    " THEN crawl_frontier.referrers || EXCLUDED.referrers"
                    " ELSE crawl_frontier.referrers END"
                    " RETURNING url, (xmax = 0) AS created, state"
                ),
                {
                    "c": self._s.crawl_id,
                    "hs": [_hash(u) for u, _, _ in unique],
                    "us": [u for u, _, _ in unique],
                    "ds": [d for _, d, _ in unique],
                    "rs": [json.dumps([list(r)] if r else []) for _, _, r in unique],
                    "max": MAX_REFERRERS,
                },
            ).all()
        result: dict[str, Added] = {
            r.url: "new" if r.created else "pending" if r.state == "pending" else "done"
            for r in rows
        }
        out: list[Added] = []
        for i, (url, _, _) in enumerate(items):
            # a repeat within the batch saw the first one queued
            out.append(result[url] if first[url] == i else "pending")
        return out

    def take(self, limit: int) -> list[tuple[str, int]]:
        with self._s.tx() as conn:
            rows = conn.execute(
                text(
                    "SELECT url, depth FROM crawl_frontier"
                    " WHERE crawl_id = :c AND state = 'pending'"
                    " ORDER BY depth, queued_at LIMIT :n"
                ),
                {"c": self._s.crawl_id, "n": limit},
            ).all()
        return [(r.url, r.depth) for r in rows]

    def release(self, items: list[tuple[str, int]]) -> None:
        """Nothing to do: taking a URL leaves it pending until :meth:`done`."""

    def begin(self, url: str) -> int:
        """Count a start on ``url`` and return how many there have been, this one included.

        A URL stays pending until it is done, so one that crashed the crawler is taken
        again by the next batch; the count is how the crawler gives up on it
        (``MAX_URL_ATTEMPTS``) instead of failing every retry of the crawl.
        """
        with self._s.tx() as conn:
            attempts = conn.execute(
                text(
                    "UPDATE crawl_frontier SET attempts = attempts + 1"
                    " WHERE crawl_id = :c AND url_hash = :h RETURNING attempts"
                ),
                {"c": self._s.crawl_id, "h": _hash(url)},
            ).scalar()
        return int(attempts or 1)

    def referrers(self, url: str) -> list[Referrer]:
        with self._s.tx() as conn:
            refs = conn.execute(
                text(
                    "SELECT referrers FROM crawl_frontier"
                    " WHERE crawl_id = :c AND url_hash = :h"
                ),
                {"c": self._s.crawl_id, "h": _hash(url)},
            ).scalar()
        return [(str(p), str(t)) for p, t in (refs or [])]

    def done(self, url: str, state: State, reason: str | None = None) -> None:
        # A failed URL keeps the pages that linked to it: most are broken links.
        with self._s.tx() as conn:
            conn.execute(
                text(
                    "UPDATE crawl_frontier SET state = :s, reason = :r, done_at = now(),"
                    " referrers = CASE WHEN :s = 'failed' THEN referrers"
                    " ELSE '[]' END"
                    " WHERE crawl_id = :c AND url_hash = :h"
                ),
                {"s": state, "r": reason, "c": self._s.crawl_id, "h": _hash(url)},
            )


_ITEM_COLUMNS = (
    "sha256",
    "byte_size",
    "page_count",
    "title",
    "language",
    "has_text_layer",
    "is_tagged",
    "is_form",
    "is_encrypted",
    "claims_pdfua",
    "last_modified",
    "document_class",
)


class PgSink:
    def __init__(
        self, engine: Engine, tenant_id: UUID, site_id: UUID, crawl_id: UUID
    ) -> None:
        self._s = _Scope(engine, tenant_id, crawl_id)
        self.site_id = site_id
        self.new = 0
        self.changed = 0

    def _find(self, conn: Any, url: str) -> str | None:
        found: str | None = conn.execute(
            text(
                "SELECT url FROM inventory_items WHERE site_id = :s"
                " AND (url = :u OR :u = ANY(alternate_urls)) LIMIT 1"
            ),
            {"s": self.site_id, "u": url},
        ).scalar()
        return found

    def canonical_for(self, url: str) -> str | None:
        with self._s.tx() as conn:
            return self._find(conn, url)

    def record_pdf(self, url: str, probe: Probe, *, flags: tuple[str, ...] = ()) -> str:
        fields = {k: v for k, v in probe.as_item().items() if k in _ITEM_COLUMNS}
        source = ["crawler", *flags]
        with self._s.tx() as conn:
            # Same bytes already listed under another URL (this crawl or an
            # earlier one, not removed): merge into that row.
            twin = conn.execute(
                text(
                    "SELECT url FROM inventory_items WHERE site_id = :s"
                    " AND sha256 = :sha AND url <> :u AND removed_at IS NULL"
                    " AND last_seen_at >= (SELECT coalesce(started_at, created_at)"
                    "  FROM crawls WHERE id = :c)"
                    " ORDER BY first_seen_at LIMIT 1"
                ),
                {
                    "s": self.site_id,
                    "sha": probe.sha256,
                    "u": url,
                    "c": self._s.crawl_id,
                },
            ).scalar()
            if twin is not None:
                conn.execute(
                    text(
                        "UPDATE inventory_items SET alternate_urls = (SELECT"
                        " array_agg(DISTINCT a) FROM unnest(alternate_urls || ARRAY[:u]) a),"
                        " last_seen_at = now() WHERE site_id = :s AND url = :t"
                    ),
                    {"u": url, "s": self.site_id, "t": twin},
                )
                # a row this URL had on its own before is now a duplicate
                conn.execute(
                    text(
                        "UPDATE inventory_items SET removed_at = now()"
                        " WHERE site_id = :s AND url = :u AND removed_at IS NULL"
                    ),
                    {"s": self.site_id, "u": url},
                )
                return str(twin)
            previous = conn.execute(
                text(
                    "SELECT sha256 FROM inventory_items WHERE site_id = :s AND url = :u"
                ),
                {"s": self.site_id, "u": url},
            ).first()
            cols = ", ".join(fields)
            vals = ", ".join(f":{k}" for k in fields)
            sets = ", ".join(f"{k} = EXCLUDED.{k}" for k in fields)
            conn.execute(
                text(
                    "INSERT INTO inventory_items (tenant_id, site_id, url, source_flags"
                    + (f", {cols}" if cols else "")
                    + ") VALUES (app_current_tenant_id(), :s, :u, :flags"
                    + (f", {vals}" if vals else "")
                    + ") ON CONFLICT (tenant_id, url) DO UPDATE SET"
                    " last_seen_at = now(), removed_at = NULL,"
                    " source_flags = (SELECT array_agg(DISTINCT f) FROM"
                    "  unnest(inventory_items.source_flags || EXCLUDED.source_flags) f)"
                    + (f", {sets}" if sets else "")
                ),
                {"s": self.site_id, "u": url, "flags": source, **fields},
            )
        if previous is None:
            self.new += 1
        elif previous.sha256 != probe.sha256:
            self.changed += 1
        return url

    def known_class(self, sha256: str) -> str | None:
        with self._s.tx() as conn:
            value = conn.execute(
                text(
                    "SELECT document_class FROM inventory_items WHERE sha256 = :sha"
                    " AND document_class <> 'unknown' LIMIT 1"
                ),
                {"sha": sha256},
            ).scalar()
        return str(value) if value else None

    def record_link(self, pdf_url: str, from_url: str, text_: str) -> None:
        with self._s.tx() as conn:
            item = conn.execute(
                text(
                    "SELECT id FROM inventory_items WHERE site_id = :s"
                    " AND (url = :u OR :u = ANY(alternate_urls)) LIMIT 1"
                ),
                {"s": self.site_id, "u": pdf_url},
            ).scalar()
            if item is None:
                return
            conn.execute(
                text(
                    "INSERT INTO inventory_links (tenant_id, inventory_item_id, from_url,"
                    " anchor_text) VALUES (app_current_tenant_id(), :i, :f, :t)"
                    " ON CONFLICT (inventory_item_id, from_url)"
                    " DO UPDATE SET seen_at = now(), anchor_text = EXCLUDED.anchor_text"
                ),
                {"i": item, "f": from_url, "t": text_ or None},
            )
            _count_inbound(conn, item)

    def record_external(self, url: str, from_url: str) -> None:
        with self._s.tx() as conn:
            item = conn.execute(
                text(
                    "INSERT INTO inventory_items (tenant_id, site_id, url, source_flags)"
                    " VALUES (app_current_tenant_id(), :s, :u, ARRAY['crawler','external'])"
                    " ON CONFLICT (tenant_id, url) DO UPDATE SET last_seen_at = now(),"
                    " removed_at = NULL RETURNING id"
                ),
                {"s": self.site_id, "u": url},
            ).scalar_one()
            conn.execute(
                text(
                    "INSERT INTO inventory_links (tenant_id, inventory_item_id, from_url)"
                    " VALUES (app_current_tenant_id(), :i, :f) ON CONFLICT DO NOTHING"
                ),
                {"i": item, "f": from_url},
            )
            _count_inbound(conn, item)


def _count_inbound(conn: Connection, item: Any) -> None:
    """Keep ``inbound_page_count`` equal to the pages that link to the item."""
    conn.execute(
        text(
            "UPDATE inventory_items SET inbound_page_count ="
            " (SELECT count(*) FROM inventory_links WHERE inventory_item_id = :i)"
            " WHERE id = :i"
        ),
        {"i": item},
    )


#: Seconds a batch may run before it stops and reports (the Workflow step allows 15 min;
#: one slow fetch can take two minutes with retries).
DEFAULT_MAX_SECONDS = 240.0
#: How often a running batch adds what it has done so far to the crawl's counters.
PROGRESS_SECONDS = 10.0


@dataclass
class _Counts:
    pages_fetched: int = 0
    pdfs_found: int = 0
    pdfs_new: int = 0
    pdfs_changed: int = 0
    errors: int = 0

    @classmethod
    def of(cls, stats: CrawlStats, sink: PgSink) -> _Counts:
        return cls(
            stats.pages_fetched, stats.pdfs_found, sink.new, sink.changed, stats.errors
        )

    def __sub__(self, other: _Counts) -> _Counts:
        return _Counts(
            *(a - b for a, b in zip(astuple(self), astuple(other), strict=True))
        )

    def __bool__(self) -> bool:
        return any(astuple(self))

    def update(self, other: _Counts) -> None:
        for name, value in asdict(other).items():
            setattr(self, name, value)


def _add_counts(conn: Any, crawl: UUID, delta: _Counts) -> None:
    if not delta:
        return
    conn.execute(
        text(
            "UPDATE crawls SET pages_fetched = pages_fetched + :pages_fetched,"
            " pdfs_found = pdfs_found + :pdfs_found, pdfs_new = pdfs_new + :pdfs_new,"
            " pdfs_changed = pdfs_changed + :pdfs_changed, errors = errors + :errors"
            " WHERE id = :c"
        ),
        {**asdict(delta), "c": crawl},
    )


@dataclass(frozen=True)
class BatchResult:
    crawl_id: UUID
    status: str  # running, completed, cancelled, failed
    stats: dict[str, int | float | bool]


def run_batch(
    engine: Engine,
    tenant_id: UUID | str,
    crawl_id: UUID | str,
    *,
    budget: int = 200,
    max_pages: int | None = None,
    max_seconds: float | None = DEFAULT_MAX_SECONDS,
    **crawler_kwargs: Any,
) -> BatchResult:
    """Run up to ``budget`` fetches of a crawl; call again while ``running``.

    ``max_pages`` is the plan's cap for the whole crawl; it wins over a larger
    ``crawl_config.max_pages``. ``max_seconds`` ends the batch early, between
    fetches, so a slow site still reports progress (the counters on ``crawls``
    move once per batch) well inside the Workflow step's timeout.
    """
    from mpa_db import tenant_transaction

    started = time.monotonic()
    deadline = None if max_seconds is None else started + max_seconds

    tenant, crawl = UUID(str(tenant_id)), UUID(str(crawl_id))
    with tenant_transaction(engine, tenant) as conn:
        row = conn.execute(
            text(
                "SELECT c.status, c.site_id, c.pages_fetched, c.pdfs_found, c.errors,"
                " c.pdfs_new, c.pdfs_changed, s.base_url, s.crawl_config,"
                " (SELECT count(*) FROM crawl_frontier f WHERE f.crawl_id = c.id) AS queued"
                " FROM crawls c JOIN sites s ON s.id = c.site_id WHERE c.id = :c"
            ),
            {"c": crawl},
        ).one_or_none()
        if row is None:
            raise LookupError(f"crawl {crawl} not found")
        if row.status in ("completed", "cancelled", "failed"):
            return BatchResult(crawl, row.status, {})
        conn.execute(
            text(
                "UPDATE crawls SET status = 'running',"
                " started_at = coalesce(started_at, now()) WHERE id = :c"
            ),
            {"c": crawl},
        )

    site_config = dict(row.crawl_config or {})
    config = CrawlConfig.from_site(row.base_url, site_config)
    if max_pages is not None:
        # the plan's cap replaces the default; a lower cap set on the site still wins
        site_cap = config.max_pages if "max_pages" in site_config else None
        config.max_pages = max_pages if site_cap is None else min(site_cap, max_pages)
    config.max_pages = max(0, config.max_pages - row.pages_fetched)
    frontier = PgFrontier(engine, tenant, crawl)
    sink = PgSink(engine, tenant, row.site_id, crawl)
    crawler = Crawler(config, sink=sink, frontier=frontier, **crawler_kwargs)
    if row.queued == 0:
        crawler.seed()

    def cancelled() -> bool:
        with tenant_transaction(engine, tenant) as c:
            status = c.execute(
                text("SELECT status FROM crawls WHERE id = :c"), {"c": crawl}
            ).scalar()
        return bool(status == "cancelled")

    # The crawl's counters go up while the batch runs (every PROGRESS_SECONDS), so
    # progress shows within seconds rather than when a batch of up to 4 minutes ends.
    reported = _Counts()

    def report(now: _Counts) -> None:
        delta = now - reported
        if delta:
            with tenant_transaction(engine, tenant) as c:
                _add_counts(c, crawl, delta)
            reported.update(now)

    last_report = [time.monotonic()]

    def progress(running: CrawlStats) -> None:
        if time.monotonic() - last_report[0] < PROGRESS_SECONDS:
            return
        last_report[0] = time.monotonic()
        try:
            report(_Counts.of(running, sink))
        except Exception:  # noqa: BLE001 - progress is best effort; the batch goes on
            logger.exception("could not report crawl progress")

    stats: CrawlStats = crawler.run(
        budget=budget, should_stop=cancelled, deadline=deadline, progress=progress
    )
    logger.info(
        "crawl %s batch: %d fetched in %.0fs; fetching %.0fs over %d threads,"
        " waiting %.0fs, saving %.0fs",
        crawl,
        stats.pages_fetched,
        time.monotonic() - started,
        stats.fetch_seconds,
        config.concurrency,
        stats.waiting_seconds,
        stats.saving_seconds,
    )
    status = (
        "cancelled" if stats.cancelled else "completed" if stats.finished else "running"
    )
    with tenant_transaction(engine, tenant) as conn:
        removed = 0
        if status == "completed" and not stats.capped:
            # a capped crawl did not see the whole site, so it cannot say what is gone
            removed = conn.execute(
                text(
                    "UPDATE inventory_items SET removed_at = now()"
                    " WHERE site_id = :s AND removed_at IS NULL"
                    " AND last_seen_at < (SELECT started_at FROM crawls WHERE id = :c)"
                ),
                {"s": row.site_id, "c": crawl},
            ).rowcount
        if status == "completed":
            conn.execute(
                text(
                    "UPDATE sites SET last_crawl_id = :c, last_crawled_at = now()"
                    " WHERE id = :s"
                ),
                {"c": crawl, "s": row.site_id},
            )
        # What progress() has not reported yet, with the batch's end state.
        _add_counts(conn, crawl, _Counts.of(stats, sink) - reported)
        conn.execute(
            text(
                "UPDATE crawls SET"
                " status = CASE WHEN status = 'cancelled' THEN status ELSE :st END,"
                " pdfs_removed = pdfs_removed + :rm,"
                " finished_at = CASE WHEN :st IN ('completed', 'cancelled')"
                "  THEN now() ELSE finished_at END"
                " WHERE id = :c"
            ),
            {"st": status, "rm": removed, "c": crawl},
        )
    return BatchResult(
        crawl,
        status,
        {
            "pages_fetched": stats.pages_fetched,
            "pdfs_found": stats.pdfs_found,
            "pdfs_new": sink.new,
            "pdfs_changed": sink.changed,
            "pdfs_removed": removed,
            "errors": stats.errors,
            "capped": stats.capped,
            # where the batch's time went (fetch_seconds is summed over fetch threads)
            "fetch_seconds": round(stats.fetch_seconds, 1),
            "waiting_seconds": round(stats.waiting_seconds, 1),
            "saving_seconds": round(stats.saving_seconds, 1),
        },
    )
