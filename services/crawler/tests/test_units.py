"""Canonical URLs, robots.txt, link extraction, sitemaps, probe, CLI, server."""

from __future__ import annotations

import gzip
import json
from typing import Any

import pytest
from fixture_site import build_site, make_pdf, serve

from mpa_crawler import cli, server
from mpa_crawler.canonical import canonicalize, looks_like_pdf, same_site
from mpa_crawler.crawler import CrawlConfig, Crawler, last_modified
from mpa_crawler.extract import extract_links, parse_sitemap
from mpa_crawler.probe import first_pages_text, probe_bytes
from mpa_crawler.robots import Robots
from mpa_crawler.sink import MemorySink


@pytest.mark.parametrize(
    ("raw", "expected"),
    [
        (
            "HTTP://Example.EDU:80/a//b/?utm_source=x&b=2&a=1#frag",
            "http://example.edu/a/b?a=1&b=2",
        ),
        ("https://example.edu:443/", "https://example.edu/"),
        ("https://example.edu:8443/x", "https://example.edu:8443/x"),
        (
            "https://example.edu/%7Euser/file%20name.pdf",
            "https://example.edu/~user/file%20name.pdf",
        ),
        ("https://example.edu/a?gclid=1&fbclid=2", "https://example.edu/a"),
        ("mailto:a@b.edu", None),
        ("javascript:void(0)", None),
        ("ftp://example.edu/x.pdf", None),
    ],
)
def test_canonicalize(raw: str, expected: str | None) -> None:
    assert canonicalize(raw) == expected


def test_relative_and_helpers() -> None:
    assert (
        canonicalize("../files/a.pdf", "https://x.edu/pages/p.html")
        == "https://x.edu/files/a.pdf"
    )
    assert looks_like_pdf("https://x.edu/get?file=Report.PDF")
    assert not looks_like_pdf("https://x.edu/report.pdfx")
    assert same_site("https://www.catalog.x.edu/a", "www.x.edu")
    assert not same_site("https://notx.edu/a", "x.edu")


ROBOTS = """
User-agent: *
Disallow: /

User-agent: MakePDFAccessibleBot
Disallow: /private/
Allow: /private/public-*.pdf$
Crawl-delay: 2
Sitemap: https://x.edu/sitemap.xml
"""


@pytest.mark.parametrize(
    ("path", "allowed"),
    [
        ("/", True),
        ("/private/a.pdf", False),
        ("/private/public-1.pdf", True),
        ("/private/public-1.pdf?x=1", False),
    ],
)
def test_robots_for_our_agent(path: str, allowed: bool) -> None:
    robots = Robots.parse(ROBOTS, "MakePDFAccessibleBot/1.0 (+https://x)")
    assert robots.allowed(f"https://x.edu{path}") is allowed
    assert robots.crawl_delay == 2
    assert robots.sitemaps == ["https://x.edu/sitemap.xml"]


def test_robots_falls_back_to_star() -> None:
    robots = Robots.parse("User-agent: *\nDisallow: /tmp\n", "OtherBot")
    assert not robots.allowed("https://x.edu/tmp/a")
    assert Robots.deny_all().allowed("https://x.edu/") is False


def test_extract_links() -> None:
    html = (
        '<base href="https://x.edu/docs/"><meta name="robots" content="nofollow">'
        '<a href="a.pdf">The <b>A</b> doc</a><iframe src="/embed.pdf"></iframe>'
        '<div data-file="b.pdf"></div><a href="#top">top</a>'
    )
    links, nofollow = extract_links(html, "https://x.edu/page")
    assert nofollow
    assert [(link.url, link.text) for link in links] == [
        ("https://x.edu/docs/a.pdf", "The A doc"),
        ("https://x.edu/embed.pdf", ""),
        ("https://x.edu/docs/b.pdf", ""),
    ]


def test_relative_links_resolve_against_the_served_url() -> None:
    links, _ = extract_links('<a href="a.pdf">A</a>', "https://x.edu/dir/")
    assert links[0].url == "https://x.edu/dir/a.pdf"


def test_sitemaps() -> None:
    index = b"<sitemapindex><sitemap><loc>https://x.edu/s1.xml</loc></sitemap></sitemapindex>"
    assert parse_sitemap(index) == ([], ["https://x.edu/s1.xml"])
    urlset = b"<urlset><url><loc>https://x.edu/a.pdf</loc></url></urlset>"
    assert parse_sitemap(gzip.compress(urlset)) == (["https://x.edu/a.pdf"], [])
    assert parse_sitemap(b"https://x.edu/a\nnot a url\n") == (["https://x.edu/a"], [])
    bomb = (
        b'<!DOCTYPE x [<!ENTITY a "aaaa">]><urlset><url><loc>&a;</loc></url></urlset>'
    )
    assert parse_sitemap(bomb) == ([], [])


def test_probe() -> None:
    probe = probe_bytes(make_pdf("Report", pages=3, tagged=True))
    assert (probe.page_count, probe.title, probe.is_tagged, probe.has_text_layer) == (
        3,
        "Report",
        True,
        True,
    )
    assert probe_bytes(b"not a pdf").error == "unreadable"
    assert probe_bytes(make_pdf("x", password="pw")).as_item()["is_encrypted"] is True


def test_cli_report(capsys: pytest.CaptureFixture[str]) -> None:
    with serve(build_site()) as site:
        assert cli.main([site.base, "--rps", "4", "--max-pages", "3"]) == 0
    out = json.loads(capsys.readouterr().out)
    assert out["pages_fetched"] == 3 and out["finished"] is True


@pytest.mark.parametrize(
    ("body", "code"),
    [
        ({}, 422),
        ({"tenant_id": "x", "crawl_id": "y"}, 422),
        (
            {
                "tenant_id": "00000000-0000-4000-8000-000000000001",
                "crawl_id": "00000000-0000-4000-8000-000000000002",
                "budget": 0,
            },
            422,
        ),
    ],
)
def test_server_validates(body: dict[str, Any], code: int) -> None:
    with pytest.raises(server.BadRequest):
        server.handle_batch(body)
    assert code == 422


def test_first_pages_text_feeds_the_classifier() -> None:
    assert "Board meeting agenda" in first_pages_text(make_pdf("Board meeting agenda"))
    assert first_pages_text(b"not a pdf") == ""
    assert first_pages_text(make_pdf("x", text=False)) == ""


def test_last_modified_header() -> None:
    import httpx

    got = last_modified(
        httpx.Headers({"last-modified": "Wed, 21 Oct 2025 07:28:00 GMT"})
    )
    assert got is not None and got.isoformat() == "2025-10-21T07:28:00+00:00"
    assert last_modified(httpx.Headers({"last-modified": "yesterday"})) is None
    assert last_modified(httpx.Headers({})) is None


def test_document_class_is_classified_once_per_file() -> None:
    calls: list[str] = []

    def classify(text: str, title: str | None) -> str | None:
        calls.append(text)
        return "agenda"

    sink = MemorySink()
    crawler = Crawler(
        CrawlConfig(base_url="https://example.edu/"), sink=sink, classify=classify
    )
    body = make_pdf("Board meeting agenda")
    crawler._found_pdf("https://example.edu/a.pdf", "https://example.edu/a.pdf", body)
    crawler._found_pdf("https://example.edu/b.pdf", "https://example.edu/b.pdf", body)
    assert sink.documents["https://example.edu/a.pdf"].probe.document_class == "agenda"
    assert len(calls) == 1  # the same bytes again: the known type, no second call

    off = Crawler(CrawlConfig(base_url="https://example.edu/"), classify=False)
    assert off.classify is None
