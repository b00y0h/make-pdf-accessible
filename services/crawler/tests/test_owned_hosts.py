"""Links through redirectors, the institution's own file hosts, and bad URLs."""

from __future__ import annotations

import pytest
from fixture_site import Site, make_pdf, serve

from mpa_crawler.canonical import canonicalize, unwrap
from mpa_crawler.crawler import CrawlConfig, Crawler, owned_host
from mpa_crawler.frontier import MemoryFrontier, add_all
from mpa_crawler.sink import MemorySink

REAL = "https://www.wilmington.edu/wp-content/uploads/2020/10/2018-ACOTE-Standards.pdf"


@pytest.mark.parametrize(
    "wrapped",
    [
        "https://nam12.safelinks.protection.outlook.com/?data=05%7C01%7Cx"
        "&url=https%3A%2F%2Fwww.wilmington.edu%2Fwp-content%2Fuploads%2F2020%2F10"
        "%2F2018-ACOTE-Standards.pdf&sdata=abc&reserved=0",
        f"https://www.google.com/url?q={REAL}&sa=D&ust=1",
        f"https://urldefense.com/v3/__{REAL}__;!!abc$",
        "https://urldefense.proofpoint.com/v2/url?u=https-3A__www.wilmington.edu"
        "_wp-2Dcontent_uploads_2020_10_2018-2DACOTE-2DStandards.pdf&d=DwM",
        "https://l.facebook.com/l.php?u=https%3A%2F%2Fwww.wilmington.edu%2Fwp-content"
        "%2Fuploads%2F2020%2F10%2F2018-ACOTE-Standards.pdf&h=x",
    ],
)
def test_redirector_links_are_unwrapped(wrapped: str) -> None:
    assert canonicalize(wrapped) == REAL


def test_ordinary_links_are_left_alone() -> None:
    assert unwrap(REAL) == REAL
    # a Google search page and a Safe Links URL without a target stay as they are
    assert unwrap("https://www.google.com/search?q=pdf") == (
        "https://www.google.com/search?q=pdf"
    )
    assert unwrap("https://eur01.safelinks.protection.outlook.com/?data=x") == (
        "https://eur01.safelinks.protection.outlook.com/?data=x"
    )
    # only http(s) targets
    assert unwrap("https://www.google.com/url?q=javascript:alert(1)").startswith(
        "https://www.google.com/"
    )


def test_owned_hosts() -> None:
    assert owned_host("wcquakers-my.sharepoint.com", [], [])
    assert owned_host("static1.squarespace.com", [], [])
    assert owned_host("app.box.com", [], [])
    assert not owned_host("www.walsh.edu", [], [])
    assert owned_host("files.walsh.edu", ["walsh.edu"], [])
    # an excluded host is never owned, even a SharePoint
    assert not owned_host("partner.sharepoint.com", [], ["partner.sharepoint.com"])
    assert owned_host("wcquakers.sharepoint.com", [], ["partner.sharepoint.com"])


def test_config_reads_host_lists() -> None:
    config = CrawlConfig.from_site(
        "https://a.edu",
        {"owned_hosts": ["files.a.org"], "excluded_hosts": ["x.sharepoint.com"]},
    )
    assert config.owned_hosts == ["files.a.org"]
    assert config.excluded_hosts == ["x.sharepoint.com"]


def _html(body: str) -> tuple[str, bytes]:
    return "text/html", f"<!doctype html><html><body>{body}</body></html>".encode()


def test_owned_host_pdfs_are_fetched_and_others_listed() -> None:
    files = Site()
    files.files["/docs/handbook.pdf"] = ("application/pdf", make_pdf("Handbook"))
    files.files["/docs/page.html"] = _html('<a href="/docs/secret.pdf">x</a>')
    with serve(files) as file_host:
        owned = file_host.base.replace("127.0.0.1", "localhost")
        site = Site()
        site.files["/"] = _html(
            f'<a href="{owned}/docs/handbook.pdf">Handbook</a>'
            f'<a href="{owned}/docs/page.html">A page there</a>'
            '<a href="https://partner.example.org/report.pdf">Partner</a>'
            '<a href="/local.pdf">Ours</a>'
        )
        site.files["/local.pdf"] = ("application/pdf", make_pdf("Local"))
        with serve(site) as served:
            sink = MemorySink()
            crawler = Crawler(
                CrawlConfig(base_url=served.base, rps=1000, owned_hosts=["localhost"]),
                sink=sink,
            )
            crawler.seed()
            stats = crawler.run()
    assert stats.finished
    handbook = f"{owned}/docs/handbook.pdf"
    assert set(sink.documents) == {handbook, f"{served.base}/local.pdf"}
    assert "owned_host" in sink.documents[handbook].flags
    assert "owned_host" not in sink.documents[f"{served.base}/local.pdf"].flags
    assert sink.documents[handbook].linked_from == {served.base + "/"}
    assert set(sink.externals) == {"https://partner.example.org/report.pdf"}
    # an HTML page on an owned host is not crawled
    assert ("/docs/page.html", crawler.config.user_agent) not in file_host.requests
    assert all(path != "/docs/secret.pdf" for path, _ in file_host.requests)


def test_one_bad_url_does_not_stop_the_crawl() -> None:
    site = Site()
    site.files["/"] = _html('<a href="/a.pdf">a</a><a href="/b.pdf">b</a>')
    site.files["/a.pdf"] = ("application/pdf", make_pdf("A"))
    site.files["/b.pdf"] = ("application/pdf", make_pdf("B"))

    class Fussy(MemorySink):
        def record_pdf(self, url, probe, *, flags=()):  # type: ignore[no-untyped-def]
            if url.endswith("/a.pdf"):
                raise RuntimeError("the database refused this one")
            return super().record_pdf(url, probe, flags=flags)

    with serve(site) as served:
        sink = Fussy()
        crawler = Crawler(CrawlConfig(base_url=served.base, rps=1000), sink=sink)
        crawler.seed()
        stats = crawler.run()
    assert stats.finished
    assert stats.errors >= 1  # this one, and the fixture sitemap's missing pages
    assert set(sink.documents) == {f"{served.base}/b.pdf"}
    assert crawler.frontier.states[f"{served.base}/a.pdf"] == "failed"  # type: ignore[attr-defined]


def test_add_all_without_add_many_adds_one_by_one() -> None:
    frontier = MemoryFrontier()
    frontier.add("https://a.edu/x", 0)
    frontier.done("https://a.edu/x", "fetched")
    got = add_all(
        frontier,
        [
            ("https://a.edu/x", 1, None),
            ("https://a.edu/y", 1, ("https://a.edu/", "Y")),
            ("https://a.edu/y", 1, ("https://a.edu/z", "Y again")),
        ],
    )
    assert got == ["done", "new", "pending"]
    assert frontier.referrers("https://a.edu/y") == [
        ("https://a.edu/", "Y"),
        ("https://a.edu/z", "Y again"),
    ]
