"""A passing failure on a URL is retried with a growing wait, not given up at once."""

from __future__ import annotations

import httpx

from mpa_crawler.crawler import CrawlConfig, Crawler, FetchFailed, HostClock


def crawler_for(
    answers: list[int | type[httpx.TransportError]],
) -> tuple[Crawler, list[float]]:
    """A crawler whose fetches get ``answers`` in turn, and the waits it slept."""
    slept: list[float] = []
    now = [0.0]

    def sleep(seconds: float) -> None:
        slept.append(seconds)
        now[0] += seconds

    def handler(request: httpx.Request) -> httpx.Response:
        answer = answers.pop(0)
        if isinstance(answer, type):
            raise answer("boom", request=request)
        return httpx.Response(answer, text="<html></html>", request=request)

    clock = HostClock(0.0, clock=lambda: now[0], sleep=sleep)
    client = httpx.Client(transport=httpx.MockTransport(handler))
    config = CrawlConfig(base_url="https://example.edu/", retries=3)
    return Crawler(config, client=client, clock=clock), slept


def test_server_errors_are_retried_with_backoff() -> None:
    crawler, slept = crawler_for([502, 522, 200])
    fetched = crawler._get("https://example.edu/")
    assert not isinstance(fetched, FetchFailed)
    assert fetched.status_code == 200
    assert slept == [1.0, 2.0]


def test_network_errors_wait_before_the_next_try() -> None:
    crawler, slept = crawler_for([httpx.ConnectError, httpx.ConnectError, 200])
    fetched = crawler._get("https://example.edu/")
    assert not isinstance(fetched, FetchFailed)
    assert slept == [1.0, 2.0]


def test_gives_up_after_the_last_try() -> None:
    crawler, _ = crawler_for([httpx.ConnectError] * 4)
    assert crawler._get("https://example.edu/") == FetchFailed("ConnectError")
    crawler, _ = crawler_for([500] * 4)
    fetched = crawler._get("https://example.edu/")
    assert not isinstance(fetched, FetchFailed) and fetched.status_code == 500


def test_a_missing_page_is_not_retried() -> None:
    crawler, slept = crawler_for([404])
    fetched = crawler._get("https://example.edu/")
    assert not isinstance(fetched, FetchFailed) and fetched.status_code == 404
    assert slept == []
