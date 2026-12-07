"""``mpa-crawl``: crawl a site from the command line.

    mpa-crawl https://www.example.edu --max-pages 500      # report only, nothing stored
    mpa-crawl --tenant <uuid> --crawl <uuid>               # run a queued crawl to the end

The first form keeps everything in memory and prints a JSON summary. The
second runs the same batches the ``crawl`` Workflow runs, against
``DATABASE_URL`` as the app role.
"""

from __future__ import annotations

import argparse
import json
import sys

from .crawler import CrawlConfig, Crawler
from .sink import MemorySink


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="mpa-crawl", description=__doc__)
    parser.add_argument("url", nargs="?", help="site to crawl, report only")
    parser.add_argument("--max-pages", type=int, default=500)
    parser.add_argument("--rps", type=float, default=4.0)
    parser.add_argument("--tenant", help="tenant id of a queued crawl")
    parser.add_argument("--crawl", help="crawl id to run to the end")
    args = parser.parse_args(argv)

    if args.crawl:
        if not args.tenant:
            parser.error("--crawl needs --tenant")
        from .pgsink import run_batch
        from .server import _engine

        while True:
            result = run_batch(_engine(), args.tenant, args.crawl)
            print(json.dumps({"status": result.status, **result.stats}), flush=True)
            if result.status != "running":
                return 0
    if not args.url:
        parser.error("give a URL, or --tenant and --crawl")
    sink = MemorySink()
    crawler = Crawler(
        CrawlConfig(
            base_url=args.url, max_pages=args.max_pages, rps=min(args.rps, 4.0)
        ),
        sink=sink,
    )
    crawler.seed()
    stats = crawler.run()
    docs = sink.documents.values()
    json.dump(
        {
            "pages_fetched": stats.pages_fetched,
            "pdfs": len(sink.documents),
            "duplicates": sum(len(d.alternate_urls) for d in docs),
            "orphans": sum(1 for d in docs if not d.linked_from),
            "untagged": sum(1 for d in docs if d.probe.is_tagged is False),
            "no_text_layer": sum(1 for d in docs if d.probe.has_text_layer is False),
            "external_pdfs": len(sink.externals),
            "skipped_by_robots": stats.skipped_robots,
            "errors": stats.errors,
            "finished": stats.finished,
        },
        sys.stdout,
        indent=2,
    )
    print()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
