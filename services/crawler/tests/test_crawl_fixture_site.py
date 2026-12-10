"""Inventory Spec 2 acceptance: the fixture site's counts, robots, rate, cancel."""

from __future__ import annotations

import threading
import time
from collections.abc import Iterator

import pytest
from fixture_site import Site, build_site, serve

from mpa_crawler.crawler import USER_AGENT, CrawlConfig, Crawler, HostClock
from mpa_crawler.sink import MemorySink


@pytest.fixture(scope="module")
def crawled() -> Iterator[tuple[Site, Crawler, MemorySink]]:
    with serve(build_site()) as site:
        sink = MemorySink()
        crawler = Crawler(CrawlConfig(base_url=site.base, rps=1000), sink=sink)
        crawler.seed()
        crawler.run()
        yield site, crawler, sink


def test_fifty_unique_documents(crawled) -> None:  # type: ignore[no-untyped-def]
    _, crawler, sink = crawled
    assert len(sink.documents) == 50
    assert crawler.stats.finished and not crawler.stats.cancelled


def test_duplicates_merge_by_sha256(crawled) -> None:  # type: ignore[no-untyped-def]
    site, _, sink = crawled
    doc1 = sink.documents[f"{site.base}/files/doc1.pdf"]
    assert doc1.alternate_urls == {f"{site.base}/files/copy-of-doc1.pdf"}
    assert f"{site.base}/files/copy-of-doc1.pdf" not in sink.documents


def test_three_orphans_from_the_sitemap(crawled) -> None:  # type: ignore[no-untyped-def]
    site, _, sink = crawled
    orphans = {u for u, d in sink.documents.items() if not d.linked_from}
    assert orphans == {f"{site.base}/files/doc{n}.pdf" for n in (47, 48, 49)}
    assert all("sitemap" in sink.documents[u].flags for u in orphans)


def test_query_string_pdfs_and_their_links(crawled) -> None:  # type: ignore[no-untyped-def]
    site, _, sink = crawled
    doc = sink.documents[f"{site.base}/download?id=45"]
    assert doc.probe.page_count == 2
    assert doc.linked_from == {
        f"{site.base}/pages/p45.html",
        f"{site.base}/pages/p95.html",
    }


def test_tracking_parameters_do_not_duplicate(crawled) -> None:  # type: ignore[no-untyped-def]
    site, _, sink = crawled
    assert (
        f"{site.base}/pages/p5.html"
        in sink.documents[f"{site.base}/files/doc3.pdf"].linked_from
    )
    fetched = [p for p, _ in site.requests if p.startswith("/files/doc3.pdf")]
    assert fetched == ["/files/doc3.pdf"]


def test_external_pdf_listed_not_fetched(crawled) -> None:  # type: ignore[no-untyped-def]
    site, _, sink = crawled
    from fixture_site import EXTERNAL

    assert sink.externals == {EXTERNAL: {f"{site.base}/pages/p5.html"}}


def test_robots_disallow_is_never_fetched(crawled) -> None:  # type: ignore[no-untyped-def]
    site, crawler, sink = crawled
    assert not any(p.startswith("/private/") for p, _ in site.requests)
    assert crawler.stats.skipped_robots == 1
    assert f"{site.base}/private/secret.pdf" not in sink.documents


def test_user_agent(crawled) -> None:  # type: ignore[no-untyped-def]
    site, _, _ = crawled
    assert {agent for _, agent in site.requests} == {USER_AGENT}


def test_probe_results(crawled) -> None:  # type: ignore[no-untyped-def]
    site, _, sink = crawled
    doc = {
        n: sink.documents[f"{site.base}/files/doc{n}.pdf"].probe
        for n in (10, 11, 12, 13)
    }
    assert doc[10].is_encrypted is True and doc[10].page_count is None
    assert doc[11].has_text_layer is False
    assert doc[12].is_form is True
    assert doc[13].is_tagged is True and doc[13].language == "en-US"
    assert doc[13].title == "Document 13"


def test_last_modified_and_document_type(crawled) -> None:  # type: ignore[no-untyped-def]
    from datetime import UTC, datetime

    site, _, sink = crawled
    doc = {
        n: sink.documents[f"{site.base}/files/doc{n}.pdf"].probe for n in (10, 11, 13)
    }
    assert doc[13].last_modified == datetime(2026, 3, 3, 14, 5, tzinfo=UTC)
    # the keyword classifier (TRIAGE_CLASSIFIER's default) read "Document 13"
    assert doc[13].document_class == "other"
    # a scan has no text, but its title still says something
    assert doc[11].document_class == "other"
    # nothing to read in a file that needs a password
    assert doc[10].document_class is None


def test_each_url_fetched_once(crawled) -> None:  # type: ignore[no-untyped-def]
    site, _, _ = crawled
    paths = [p for p, _ in site.requests if p != "/robots.txt"]
    assert len(paths) == len(set(paths))


def test_rate_limit_four_per_second() -> None:
    with serve(build_site()) as site:
        crawler = Crawler(CrawlConfig(base_url=site.base, rps=4, max_pages=6))
        start = time.monotonic()
        crawler.frontier.add(crawler.base, 0)
        crawler.run()
        elapsed = time.monotonic() - start
        # robots.txt plus 6 pages = 7 requests, spaced 0.25 s apart
        assert len(site.requests) == 7
        assert elapsed >= 6 * 0.25 - 0.05


def test_slow_site_fetches_overlap_but_keep_the_rate() -> None:
    """Fetches run in parallel, so a slow server's latency does not add up per URL,
    while requests to the host still start at most `rps` per second."""

    def crawl(concurrency: int) -> tuple[float, list[float], int]:
        site = build_site()
        site.delay = 0.4
        with serve(site) as served:
            starts: list[float] = []
            config = CrawlConfig(
                base_url=served.base, rps=10, max_pages=12, concurrency=concurrency
            )
            crawler = Crawler(config)
            read = crawler._read

            def timed(url: str, cap: int):  # type: ignore[no-untyped-def]
                starts.append(time.monotonic())
                return read(url, cap)

            crawler._read = timed  # type: ignore[method-assign]
            crawler.frontier.add(crawler.base, 0)
            begin = time.monotonic()
            stats = crawler.run()
            return time.monotonic() - begin, sorted(starts), stats.pages_fetched

    serial, _, serial_pages = crawl(1)
    parallel, starts, parallel_pages = crawl(4)
    assert serial_pages == parallel_pages == 12
    assert parallel < serial / 2
    gaps = [b - a for a, b in zip(starts, starts[1:], strict=False)]
    assert min(gaps) >= 0.1 - 0.02  # never faster than 10 a second


def test_host_clock_gives_threads_their_own_slots() -> None:
    clock = HostClock(0.05)
    starts: list[float] = []
    lock = threading.Lock()

    def take() -> None:
        clock.wait("a.edu")
        with lock:
            starts.append(time.monotonic())

    threads = [threading.Thread(target=take) for _ in range(8)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()
    starts.sort()
    assert all(b - a >= 0.05 - 0.01 for a, b in zip(starts, starts[1:], strict=False))


def test_host_clock_spacing() -> None:
    now = [0.0]
    slept: list[float] = []

    def sleep(seconds: float) -> None:
        slept.append(seconds)
        now[0] += seconds

    clock = HostClock(0.25, clock=lambda: now[0], sleep=sleep)
    for _ in range(5):
        clock.wait("a.edu")
    clock.wait("b.edu")  # another host is not held back
    assert slept == [0.25, 0.25, 0.25, 0.25]


def test_cancel_between_batches() -> None:
    with serve(build_site()) as site:
        crawler = Crawler(CrawlConfig(base_url=site.base, rps=1000))
        crawler.seed()
        calls = {"n": 0}

        def stop() -> bool:
            calls["n"] += 1
            return calls["n"] > 2

        stats = crawler.run(should_stop=stop, batch=10)
        assert stats.cancelled and not stats.finished
        # two batches ran (the first held only the seeds), then the stop
        assert 0 < stats.pages_fetched <= 20


def test_budget_resumes() -> None:
    with serve(build_site()) as site:
        sink = MemorySink()
        crawler = Crawler(CrawlConfig(base_url=site.base, rps=1000), sink=sink)
        crawler.seed()
        while not crawler.run(budget=40).finished:
            pass
        assert len(sink.documents) == 50


def test_deadline_ends_a_run_early_and_the_next_run_resumes() -> None:
    with serve(build_site()) as site:
        sink = MemorySink()
        crawler = Crawler(CrawlConfig(base_url=site.base, rps=1000), sink=sink)
        crawler.seed()
        # a deadline already past: nothing is fetched, nothing is lost
        stats = crawler.run(deadline=time.monotonic() - 1)
        assert stats.pages_fetched == 0
        assert not stats.finished and not stats.cancelled
        while not crawler.run(budget=40, deadline=time.monotonic() + 60).finished:
            pass
        assert len(sink.documents) == 50
