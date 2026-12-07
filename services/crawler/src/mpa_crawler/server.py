"""HTTP server for the ``crawler`` Container (Inventory Spec 2).

The ``crawl`` Workflow calls it once per batch until the crawl is no longer
``running``; all state is in Postgres (``crawl_frontier``, ``inventory_*``,
``crawls``), so any instance can serve any batch.

    GET  /healthz            liveness
    POST /crawl-batch        {tenant_id, crawl_id, budget?, max_pages?, max_seconds?}
                             -> {crawl_id, status, stats}

    POST /triage-batch       {tenant_id, crawl_id | site_id, after?, limit?}
                             -> {items, decided, unchanged, kept_staff, by_decision,
                                 next_after}

``/triage-batch`` runs the triage rules (services/triage) over the crawl's site (or
``site_id``, after an import), one page of items per call; the caller repeats it
until ``next_after`` is null.
``max_pages`` is the plan's cap on fetches for the whole crawl; the site's own
``crawl_config.max_pages`` applies when it is lower.

Errors are JSON ``{error_code, message}``: 404 for an unknown crawl (or one in
another tenant), 422 for bad input (the Workflow does not retry those), 500
for anything else. ``DATABASE_URL`` is the app role's connection string.

Run locally with ``python -m mpa_crawler.server --port 8081``.
"""

from __future__ import annotations

import argparse
import json
import logging
import os
from functools import lru_cache
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler
from typing import Any
from uuid import UUID

from mpa_crawler.drain import DrainingHTTPServer, admitted, send_draining

logger = logging.getLogger(__name__)

MAX_BUDGET = 1000
DEFAULT_BUDGET = 200
#: A batch's time box (pgsink.DEFAULT_MAX_SECONDS by default); under the step's 15 minutes.
MAX_SECONDS = 600


@lru_cache(maxsize=1)
def _engine() -> Any:
    from mpa_db import make_engine

    url = os.environ.get("DATABASE_URL")
    if not url:
        raise RuntimeError("DATABASE_URL is not set")
    return make_engine(url)


class BadRequest(ValueError):
    pass


def handle_batch(body: dict[str, Any]) -> tuple[int, dict[str, Any]]:
    from .pgsink import DEFAULT_MAX_SECONDS, run_batch

    try:
        tenant = UUID(str(body["tenant_id"]))
        crawl = UUID(str(body["crawl_id"]))
    except (KeyError, ValueError) as exc:
        raise BadRequest("tenant_id and crawl_id must be UUIDs") from exc
    budget = body.get("budget", DEFAULT_BUDGET)
    if (
        not isinstance(budget, int)
        or isinstance(budget, bool)
        or not 1 <= budget <= MAX_BUDGET
    ):
        raise BadRequest(f"budget must be an integer from 1 to {MAX_BUDGET}")
    max_pages = body.get("max_pages")
    if max_pages is not None and (
        not isinstance(max_pages, int) or isinstance(max_pages, bool) or max_pages < 1
    ):
        raise BadRequest("max_pages must be a positive integer")
    max_seconds = body.get("max_seconds", DEFAULT_MAX_SECONDS)
    if (
        not isinstance(max_seconds, (int, float))
        or isinstance(max_seconds, bool)
        or not 1 <= max_seconds <= MAX_SECONDS
    ):
        raise BadRequest(f"max_seconds must be a number from 1 to {MAX_SECONDS}")
    try:
        result = run_batch(
            _engine(),
            tenant,
            crawl,
            budget=budget,
            max_pages=max_pages,
            max_seconds=float(max_seconds),
        )
    except LookupError:
        return 404, {"error_code": "CRAWL_NOT_FOUND", "message": "no such crawl"}
    return 200, {
        "crawl_id": str(result.crawl_id),
        "status": result.status,
        "stats": result.stats,
    }


MAX_TRIAGE_LIMIT = 2000


def handle_triage(body: dict[str, Any]) -> tuple[int, dict[str, Any]]:
    from mpa_db import tenant_transaction
    from mpa_triage.store import triage_site
    from sqlalchemy import text

    try:
        tenant = UUID(str(body["tenant_id"]))
        crawl = UUID(str(body["crawl_id"])) if body.get("crawl_id") else None
        site_id = UUID(str(body["site_id"])) if body.get("site_id") else None
        after = UUID(str(body["after"])) if body.get("after") else None
    except (KeyError, ValueError) as exc:
        raise BadRequest(
            "tenant_id, crawl_id, site_id and after must be UUIDs"
        ) from exc
    if (crawl is None) == (site_id is None):
        raise BadRequest("send crawl_id or site_id")
    limit = body.get("limit", 1000)
    if (
        not isinstance(limit, int)
        or isinstance(limit, bool)
        or not 1 <= limit <= MAX_TRIAGE_LIMIT
    ):
        raise BadRequest(f"limit must be an integer from 1 to {MAX_TRIAGE_LIMIT}")
    with tenant_transaction(_engine(), tenant) as conn:
        if crawl is not None:
            site = conn.execute(
                text("SELECT site_id FROM crawls WHERE id = :c"), {"c": crawl}
            ).scalar()
            missing = {"error_code": "CRAWL_NOT_FOUND", "message": "no such crawl"}
        else:
            site = conn.execute(
                text("SELECT id FROM sites WHERE id = :s"), {"s": site_id}
            ).scalar()
            missing = {"error_code": "SITE_NOT_FOUND", "message": "no such site"}
        if site is None:
            return 404, missing
        return 200, triage_site(conn, site, after=after, limit=limit)


ROUTES = {"/crawl-batch": handle_batch, "/triage-batch": handle_triage}


class Handler(BaseHTTPRequestHandler):
    server_version = "mpa-crawler"

    def log_message(self, fmt: str, *args: Any) -> None:
        logger.info("%s %s", self.address_string(), fmt % args)

    def _send(self, code: int, payload: dict[str, Any]) -> None:
        data = json.dumps(payload).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self) -> None:  # noqa: N802
        if self.path == "/healthz":
            self._send(200, {"ok": True})
        else:
            self._send(404, {"error_code": "NOT_FOUND", "message": "no such route"})

    def do_POST(self) -> None:  # noqa: N802
        with admitted(self) as ok:
            if ok:
                self._post()
            else:
                send_draining(self)

    def _post(self) -> None:
        handler = ROUTES.get(self.path)
        if handler is None:
            self._send(404, {"error_code": "NOT_FOUND", "message": "no such route"})
            return
        try:
            length = int(self.headers.get("Content-Length") or 0)
            body = json.loads(self.rfile.read(min(length, 65536)) or b"{}")
            if not isinstance(body, dict):
                raise BadRequest("body must be a JSON object")
            code, payload = handler(body)
        except (BadRequest, json.JSONDecodeError) as exc:
            code, payload = 422, {"error_code": "INVALID_INPUT", "message": str(exc)}
        except Exception:  # noqa: BLE001 - reported, the Workflow retries
            logger.exception("%s failed", self.path)
            code = HTTPStatus.INTERNAL_SERVER_ERROR
            payload = {"error_code": "INTERNAL", "message": f"{self.path} failed"}
        self._send(int(code), payload)


def main(argv: list[str] | None = None) -> None:
    parser = argparse.ArgumentParser(description="crawler Container server")
    parser.add_argument("--host", default="0.0.0.0")  # noqa: S104 - container port
    parser.add_argument("--port", type=int, default=int(os.environ.get("PORT", "8081")))
    args = parser.parse_args(argv)
    logging.basicConfig(level=logging.INFO)
    server = DrainingHTTPServer((args.host, args.port), Handler)
    logger.info("crawler listening on %s:%s", args.host, args.port)
    # A deploy sends SIGTERM: running batches finish before the process exits (drain.py).
    server.serve_until_terminated()


if __name__ == "__main__":
    main()
