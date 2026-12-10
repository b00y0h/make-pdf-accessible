"""Crawl one site: discover pages and PDFs, probe each PDF once.

Politeness (Inventory & Triage PRD, Feature 1): robots.txt is honoured for our
user agent, requests to a host are spaced to ``rps`` (or the site's
``Crawl-delay`` if slower), 429 and 503 back off (``Retry-After`` respected),
and the user agent is documented. PDFs on other organisations' hosts are listed
(flag ``external``) but never fetched. PDFs on hosts the institution uses for its
own files (its SharePoint or OneDrive, Box, a CDN or the site builder's file host;
:func:`owned_host`) are fetched and probed like the site's own (flag
``owned_host``), but pages there are not crawled. A crawl stops when the frontier is empty, a cap is reached, or
``should_stop`` returns True (checked between batches; this is how a crawl is
cancelled).

Fetches run on ``concurrency`` threads, so a slow server's latency overlaps instead of
adding up; the host clock still spaces requests to a host, so concurrency never raises
the request rate. Everything that touches the frontier or the sink (the database) stays
on the calling thread, in the order the URLs were taken.
"""

from __future__ import annotations

import logging
import re
import threading
import time
from collections import deque
from collections.abc import Callable
from concurrent.futures import Future, ThreadPoolExecutor
from dataclasses import dataclass, field, replace
from datetime import datetime
from email.utils import parsedate_to_datetime
from urllib.parse import urlsplit

import httpx

from .canonical import canonicalize, host_of, looks_like_pdf, same_site
from .extract import extract_links, parse_sitemap
from .frontier import Frontier, MemoryFrontier, add_all
from .netguard import BlockedAddressError, GuardedTransport, allow_private_from_env
from .probe import Probe, first_pages_text, probe_bytes
from .robots import Robots
from .sink import MemorySink, Sink

logger = logging.getLogger(__name__)

USER_AGENT = "MakePDFAccessibleBot/1.0 (+https://makepdfaccessible.com/bot)"
HTML_TYPES = ("text/html", "application/xhtml+xml")
MAX_HTML_BYTES = 5 * 1024 * 1024
#: Starts of one URL before the crawler gives up on it (a URL that keeps killing it).
MAX_URL_ATTEMPTS = 2
MAX_ROBOTS_BYTES = 512 * 1024  # RFC 9309 asks crawlers to read at least 500 KiB

#: File and storage services an institution uses for its own documents. A PDF a
#: site links to on one of these is the institution's own unless the site lists
#: the host in ``excluded_hosts``; ``owned_hosts`` adds hosts not listed here.
HOSTING_SERVICES = (
    r"(^|\.)sharepoint\.com$",  # SharePoint and OneDrive for Business tenants
    r"^1drv\.ms$",
    r"^onedrive\.live\.com$",
    r"(^|\.)box\.com$",
    r"^(drive|docs)\.google\.com$",
    r"^storage\.googleapis\.com$",
    r"(^|\.)squarespace(-cdn)?\.com$",
    r"(^|\.)wixstatic\.com$",
    r"(^|\.)cloudfront\.net$",
    r"(^|\.)s3([.-][a-z0-9-]+)*\.amazonaws\.com$",
    r"(^|\.)blob\.core\.windows\.net$",
    r"(^|\.)hubspotusercontent[a-z0-9-]*\.net$",
    r"(^|\.)files\.wordpress\.com$",
    r"(^|\.)dropbox(usercontent)?\.com$",
)
_HOSTING = [re.compile(p) for p in HOSTING_SERVICES]


def _under(host: str, domains: list[str]) -> bool:
    host = host.lower().removeprefix("www.")
    return any(
        host == d or host.endswith("." + d)
        for d in (x.lower().removeprefix("www.").strip(".") for x in domains)
        if d
    )


def owned_host(host: str, owned: list[str], excluded: list[str]) -> bool:
    """Whether files on ``host`` are the institution's own (see HOSTING_SERVICES)."""
    if not host or _under(host, excluded):
        return False
    return _under(host, owned) or any(p.search(host.lower()) for p in _HOSTING)


def _clean(text: str) -> str:
    """Postgres text and jsonb refuse NUL characters; pages sometimes carry them."""
    return text.replace("\x00", "")


@dataclass
class Fetched:
    """A response read up to a size cap (``truncated`` when the body was longer)."""

    status_code: int
    url: str
    headers: httpx.Headers
    content: bytes
    encoding: str
    truncated: bool = False

    @property
    def text(self) -> str:
        return self.content.decode(self.encoding or "utf-8", errors="replace")


@dataclass(frozen=True)
class FetchFailed:
    """Why a GET got no response: the exception's name, or ``blocked_address``."""

    reason: str


@dataclass
class CrawlConfig:
    base_url: str
    sitemap_urls: list[str] = field(default_factory=list)
    include: list[str] = field(default_factory=list)  # regexes on the URL
    exclude: list[str] = field(default_factory=list)
    max_depth: int = 10
    max_pages: int = 20_000  # every fetch counts (Team plan cap by default)
    rps: float = 4.0
    #: URLs fetched at once (the per-host spacing above still caps the request rate)
    concurrency: int = 4
    max_pdf_bytes: int = 50 * 1024 * 1024
    timeout: float = 30.0
    user_agent: str = USER_AGENT
    retries: int = 3
    max_backoff: float = 60.0
    #: hosts whose PDFs are the institution's own (beyond HOSTING_SERVICES)
    owned_hosts: list[str] = field(default_factory=list)
    #: hosts never treated as the institution's own, even if HOSTING_SERVICES matches
    excluded_hosts: list[str] = field(default_factory=list)

    @classmethod
    def from_site(cls, base_url: str, config: dict[str, object]) -> CrawlConfig:
        """From ``sites.crawl_config`` (unknown keys are ignored)."""
        out = cls(base_url=base_url)
        for name in (
            "sitemap_urls",
            "include",
            "exclude",
            "owned_hosts",
            "excluded_hosts",
        ):
            value = config.get(name)
            if isinstance(value, list):
                setattr(out, name, [str(v) for v in value])
        for name in ("max_depth", "max_pages", "max_pdf_bytes"):
            value = config.get(name)
            if isinstance(value, int) and value > 0:
                setattr(out, name, value)
        rps = config.get("rps")
        if isinstance(rps, int | float) and 0 < rps <= 4:
            out.rps = float(rps)  # never faster than the documented default
        return out


@dataclass
class CrawlStats:
    pages_fetched: int = 0
    pdfs_found: int = 0
    errors: int = 0
    skipped_robots: int = 0
    finished: bool = False
    cancelled: bool = False
    capped: bool = False  # stopped at max_pages: the site may hold more
    #: seconds spent downloading, summed over the fetch threads
    fetch_seconds: float = 0.0
    #: seconds the crawl waited with nothing fetched to handle
    waiting_seconds: float = 0.0
    #: seconds spent handling fetched URLs: parsing, probing PDFs, saving to the database
    saving_seconds: float = 0.0


class HostClock:
    """Spaces requests to one host by a minimum interval."""

    def __init__(
        self,
        interval: float,
        clock: Callable[[], float] = time.monotonic,
        sleep: Callable[[float], None] = time.sleep,
    ) -> None:
        self.interval = interval
        self._clock = clock
        self._sleep = sleep
        self._next: dict[str, float] = {}
        self._lock = threading.Lock()

    def wait(self, host: str) -> None:
        """Wait for this host's next slot; threads each get their own slot."""
        with self._lock:
            now = self._clock()
            ready = max(self._next.get(host, now), now)
            self._next[host] = ready + self.interval
        if ready > now:
            self._sleep(ready - now)

    def defer(self, host: str, seconds: float) -> None:
        with self._lock:
            self._next[host] = max(self._next.get(host, 0.0), self._clock() + seconds)


def _origin(url: str) -> str:
    parts = urlsplit(url)
    return f"{parts.scheme}://{parts.netloc}"


#: Answers worth another try: rate limits, an origin restarting or overloaded, and
#: Cloudflare's origin errors (520-524), which are as passing as a 502.
RETRY_STATUSES = frozenset({429, 500, 502, 503, 504, 520, 521, 522, 523, 524})


def _retry_after(response: Fetched, default: float) -> float:
    value = response.headers.get("retry-after")
    if not value:
        return default
    try:
        return float(value)
    except ValueError:
        try:
            return max(0.0, parsedate_to_datetime(value).timestamp() - time.time())
        except (TypeError, ValueError):
            return default


Classify = Callable[[str, str | None], str | None]


def default_classifier() -> Classify | None:
    """The document-type classifier ``TRIAGE_CLASSIFIER`` picks (mpa_triage), if
    that package is installed: its label, or None for ``unknown``."""
    try:
        from mpa_triage.classify import classifier_from_env, classify_safely
    except ImportError:
        return None
    classifier = classifier_from_env()
    if classifier is None:
        return None

    def classify(text: str, title: str | None) -> str | None:
        label = classify_safely(classifier, text, title)
        return None if label == "unknown" else label

    return classify


def last_modified(headers: httpx.Headers) -> datetime | None:
    """The response's Last-Modified time, if it sent a valid one."""
    value = headers.get("last-modified")
    if not value:
        return None
    try:
        parsed = parsedate_to_datetime(value)
    except (TypeError, ValueError, IndexError):
        return None
    return parsed if parsed.tzinfo is not None else None


class Crawler:
    def __init__(
        self,
        config: CrawlConfig,
        *,
        sink: Sink | None = None,
        frontier: Frontier | None = None,
        client: httpx.Client | None = None,
        clock: HostClock | None = None,
        allow_private: bool | None = None,
        classify: Classify | None | bool = True,
    ) -> None:
        base = canonicalize(config.base_url)
        if base is None:
            raise ValueError(f"not an http(s) URL: {config.base_url!r}")
        self.config = config
        self.base = base
        self.base_host = host_of(base)
        self.sink: Sink = sink if sink is not None else MemorySink()
        self.frontier: Frontier = frontier if frontier is not None else MemoryFrontier()
        if allow_private is None:
            allow_private = allow_private_from_env()
        self.client = client or httpx.Client(
            headers={"User-Agent": config.user_agent},
            timeout=config.timeout,
            follow_redirects=True,
            max_redirects=10,
            transport=GuardedTransport(allow_private=allow_private),
        )
        self.clock = clock or HostClock(1.0 / config.rps)
        self.stats = CrawlStats()
        self._robots: dict[str, Robots] = {}
        self._robots_lock = threading.Lock()
        self._include = [re.compile(p) for p in config.include]
        self._exclude = [re.compile(p) for p in config.exclude]
        self._sitemap_pdfs: set[str] = set()
        # True: the classifier the environment picks; False or None: none.
        self.classify: Classify | None = (
            default_classifier() if classify is True else (classify or None)
        )

    # -- setup ---------------------------------------------------------------

    def seed(self) -> None:
        """Queue the base URL and everything the sitemaps list."""
        self.frontier.add(self.base, 0)
        robots = self.robots_for(self.base)
        sitemaps = list(self.config.sitemap_urls) + robots.sitemaps
        if not sitemaps:
            sitemaps = [f"{_origin(self.base)}/sitemap.xml"]
        seen: set[str] = set()
        while sitemaps and len(seen) < 1000:
            url = canonicalize(sitemaps.pop(0))
            if not url or url in seen or not same_site(url, self.base_host):
                continue
            seen.add(url)
            response = self._get(url)
            if not isinstance(response, Fetched) or response.status_code != 200:
                continue
            try:
                pages, children = parse_sitemap(response.content)
            except ValueError:
                continue
            sitemaps.extend(children)
            for page in pages:
                if same_site(page, self.base_host) and self._wanted(page):
                    if looks_like_pdf(page):
                        self._sitemap_pdfs.add(page)
                    self.frontier.add(page, 1)

    def robots_for(self, url: str) -> Robots:
        origin = _origin(url)
        if origin in self._robots:
            return self._robots[origin]
        with self._robots_lock:  # fetch each robots.txt once, whichever thread asks
            return self._robots_of(origin, url)

    def _robots_of(self, origin: str, url: str) -> Robots:
        if origin not in self._robots:
            robots = Robots.allow_all()
            try:
                self.clock.wait(host_of(url))
                response = self._read(f"{origin}/robots.txt", MAX_ROBOTS_BYTES)
                if response.status_code >= 500:
                    robots = Robots.deny_all()
                elif response.status_code == 200:
                    robots = Robots.parse(response.text, self.config.user_agent)
            except httpx.HTTPError:
                robots = Robots.allow_all()
            if robots.crawl_delay and robots.crawl_delay > self.clock.interval:
                self.clock.interval = min(robots.crawl_delay, 60.0)
            self._robots[origin] = robots
        return self._robots[origin]

    # -- the loop ------------------------------------------------------------

    def run(
        self,
        *,
        budget: int | None = None,
        should_stop: Callable[[], bool] = lambda: False,
        batch: int = 25,
        deadline: float | None = None,
        progress: Callable[[CrawlStats], None] | None = None,
    ) -> CrawlStats:
        """Fetch until done, ``budget`` fetches, ``should_stop()``, or ``deadline``.

        ``deadline`` is a ``time.monotonic()`` value, checked before each fetch; past it
        the run returns unfinished, and the next run takes up the frontier where it stands.
        ``progress`` is called with the stats after each URL, to report them as they grow.
        """
        fetched_here = 0
        pool = ThreadPoolExecutor(
            max_workers=max(1, self.config.concurrency),
            thread_name_prefix="fetch",
        )
        try:
            while True:
                if should_stop():
                    self.stats.cancelled = True
                    return self.stats
                remaining = self.config.max_pages - self.stats.pages_fetched
                if budget is not None:
                    remaining = min(remaining, budget - fetched_here)
                if remaining <= 0:
                    capped = self.stats.pages_fetched >= self.config.max_pages
                    self.stats.finished = self.stats.capped = capped
                    return self.stats
                work = self.frontier.take(min(batch, remaining))
                if not work:
                    self.stats.finished = True
                    return self.stats
                done, out_of_time = self._work_through(pool, work, deadline, progress)
                fetched_here += done
                if out_of_time:
                    return self.stats
        finally:
            # a URL left mid-fetch stays pending in the frontier for the next run
            pool.shutdown(wait=False, cancel_futures=True)

    def _work_through(
        self,
        pool: ThreadPoolExecutor,
        work: list[tuple[str, int]],
        deadline: float | None,
        progress: Callable[[CrawlStats], None] | None,
    ) -> tuple[int, bool]:
        """Fetch ``work`` on the pool and handle each URL, in order, on this thread.

        Returns the URLs dealt with and whether ``deadline`` cut the work short.
        """
        count = 0
        out_of_time = False
        queue = deque(work)
        running: deque[
            tuple[str, int, Future[tuple[Fetched | FetchFailed | bool, float]]]
        ]
        running = deque()
        while queue or running:
            # keep up to `concurrency` fetches going; none starts past the deadline
            while queue and len(running) < max(1, self.config.concurrency):
                if deadline is not None and time.monotonic() >= deadline:
                    out_of_time = True
                    break
                url, depth = queue.popleft()
                if self._gave_up_on(url):
                    count += 1
                    continue
                running.append((url, depth, pool.submit(self._timed_fetch, url)))
            if out_of_time:
                self.frontier.release(list(queue))  # the next run starts with these
                queue.clear()
            if not running:
                break
            url, depth, future = running.popleft()
            started = time.monotonic()
            try:
                fetched, seconds = future.result()
                self.stats.fetch_seconds += seconds
                self.stats.waiting_seconds += time.monotonic() - started
                started = time.monotonic()
                self._visit(url, depth, fetched)
            except (
                Exception
            ) as exc:  # noqa: BLE001 - one bad URL must not stop the crawl
                # A URL that fails the same way every time would otherwise fail
                # every retry of the batch, and with it the whole crawl.
                logger.exception("visiting %s failed", url)
                self.stats.errors += 1
                try:
                    self.frontier.done(url, "failed", f"error {type(exc).__name__}")
                except Exception:  # noqa: BLE001
                    logger.exception("could not mark %s failed", url)
            self.stats.saving_seconds += time.monotonic() - started
            count += 1
            if progress is not None:
                progress(self.stats)
        return count, out_of_time

    def _gave_up_on(self, url: str) -> bool:
        """Skip a URL that was started MAX_URL_ATTEMPTS times without finishing.

        Its earlier starts ended with the crawler itself (out of memory, killed): without
        this, every retry of the batch would take it first and die the same way.
        """
        begin = getattr(self.frontier, "begin", None)
        if begin is None or begin(url) <= MAX_URL_ATTEMPTS:
            return False
        logger.warning("giving up on %s after %d attempts", url, MAX_URL_ATTEMPTS)
        self.stats.errors += 1
        self.frontier.done(url, "failed", "crashed_the_crawler")
        return True

    def _owned(self, url: str) -> bool:
        return owned_host(
            host_of(url), self.config.owned_hosts, self.config.excluded_hosts
        )

    def _wanted(self, url: str) -> bool:
        if self._include and not any(p.search(url) for p in self._include):
            return url == self.base
        return not any(p.search(url) for p in self._exclude)

    def _read(self, url: str, cap: int) -> Fetched:
        """GET ``url``, reading at most ``cap`` bytes of the body."""
        with self.client.stream("GET", url) as response:
            chunks: list[bytes] = []
            size = 0
            truncated = False
            for chunk in response.iter_bytes():
                size += len(chunk)
                if size > cap:
                    truncated = True
                    break
                chunks.append(chunk)
            return Fetched(
                status_code=response.status_code,
                url=str(response.url),
                headers=response.headers,
                content=b"".join(chunks),
                encoding=response.charset_encoding or "utf-8",
                truncated=truncated,
            )

    def _get(self, url: str) -> Fetched | FetchFailed:
        host = host_of(url)
        cap = max(self.config.max_pdf_bytes, MAX_HTML_BYTES)
        for attempt in range(self.config.retries + 1):
            self.clock.wait(host)
            try:
                response = self._read(url, cap)
            except BlockedAddressError:
                logger.info("refused a non-public address: %s", url)
                return FetchFailed("blocked_address")
            except httpx.HTTPError as exc:
                logger.info("fetch failed: %s (%s)", url, type(exc).__name__)
                if attempt == self.config.retries:
                    return FetchFailed(type(exc).__name__)
                # A site restarting, or a host name not resolving yet, recovers in
                # seconds: wait before the next try rather than spending them at once.
                self.clock.defer(host, min(2.0**attempt, self.config.max_backoff))
                continue
            if response.status_code in RETRY_STATUSES and attempt < self.config.retries:
                wait = min(
                    _retry_after(response, 2.0**attempt), self.config.max_backoff
                )
                self.clock.defer(host, wait)
                continue
            return response
        return FetchFailed("no_attempts")  # only with retries < 0

    def _fetch(self, url: str) -> Fetched | FetchFailed | bool:
        """Runs on a fetch thread: False when robots.txt disallows ``url``."""
        if not self.robots_for(url).allowed(url):
            return False
        return self._get(url)

    def _timed_fetch(self, url: str) -> tuple[Fetched | FetchFailed | bool, float]:
        started = time.monotonic()
        fetched = self._fetch(url)
        return fetched, time.monotonic() - started

    def _visit(
        self, url: str, depth: int, fetched: Fetched | FetchFailed | bool
    ) -> None:
        """Handle what :meth:`_fetch` got for ``url``: on the crawl's own thread."""
        if fetched is False:
            self.stats.skipped_robots += 1
            self.frontier.done(url, "skipped", "robots")
            return
        self.stats.pages_fetched += 1
        if not isinstance(fetched, Fetched):
            self.stats.errors += 1
            reason = fetched.reason if isinstance(fetched, FetchFailed) else None
            self.frontier.done(url, "failed", reason)
            return
        response = fetched
        if response.status_code >= 400:
            self.stats.errors += 1
            self.frontier.done(url, "failed", f"http_{response.status_code}")
            return
        final = canonicalize(str(response.url)) or url
        on_site = same_site(final, self.base_host)
        if final != url and not (
            (on_site or self._owned(final)) and self.robots_for(final).allowed(final)
        ):
            self.frontier.done(url, "skipped", f"redirected_to {final}")
            return
        if response.truncated:
            self.stats.errors += 1  # larger than any file the crawler keeps
            self.frontier.done(url, "failed", "too_large")
            return
        content_type = response.headers.get("content-type", "").split(";")[0].lower()
        body = response.content
        if content_type == "application/pdf" or body[:5] == b"%PDF-":
            self._found_pdf(url, final, body, response.headers)
        elif not on_site:
            # an owned host's page (a sign-in screen, a viewer): not ours to crawl
            self.stats.errors += 1
            self.frontier.done(url, "failed", "not_a_pdf_on_file_host")
            return
        elif content_type in HTML_TYPES and len(body) <= MAX_HTML_BYTES:
            # resolve links against the URL as served: canonical form drops a
            # directory's trailing slash, which relative links depend on
            self._found_page(final, depth, response.text, str(response.url))
        self.frontier.done(url, "fetched")

    def _found_pdf(
        self,
        url: str,
        final: str,
        body: bytes,
        headers: httpx.Headers | None = None,
    ) -> None:
        if len(body) > self.config.max_pdf_bytes:
            self.stats.errors += 1
            return
        probe = probe_bytes(body)
        probe = replace(
            probe,
            last_modified=last_modified(headers) if headers is not None else None,
            document_class=self._document_class(probe, body),
        )
        flags: tuple[str, ...] = ("sitemap",) if url in self._sitemap_pdfs else ()
        if not same_site(final, self.base_host):
            flags += ("owned_host",)
        item = self.sink.record_pdf(final, probe, flags=flags)
        if url != final:
            self.sink.record_pdf(url, probe, flags=flags)  # alias the linked URL
        for page, text in self.frontier.referrers(url):
            self.sink.record_link(url, page, _clean(text))
        self.stats.pdfs_found += 1
        logger.debug("pdf %s -> %s", url, item)

    def _document_class(self, probe: Probe, body: bytes) -> str | None:
        """The document type: one already found for these bytes, else the
        classifier's (triage reads it as a feature; Inventory Spec 3)."""
        if self.classify is None or probe.error or probe.is_encrypted:
            return None
        known = self.sink.known_class(probe.sha256)
        if known:
            return known
        try:
            return self.classify(first_pages_text(body), probe.title)
        except Exception:  # noqa: BLE001 - a feature, never a reason to fail
            logger.warning("classifier failed for %s", probe.sha256)
            return None

    def _found_page(self, page: str, depth: int, html: str, served: str) -> None:
        links, nofollow = extract_links(_clean(html), served)
        queue: list[tuple[str, int, tuple[str, str]]] = []
        for link in links:
            pdf_like = looks_like_pdf(link.url)
            if not same_site(link.url, self.base_host):
                # PDFs only: an owned host's files are fetched, anyone else's listed
                if pdf_like and self._owned(link.url):
                    queue.append((link.url, depth + 1, (page, _clean(link.text))))
                elif pdf_like:
                    self.sink.record_external(link.url, page)
                continue
            if not self._wanted(link.url):
                continue
            if nofollow and not pdf_like:
                continue
            if not pdf_like and depth >= self.config.max_depth:
                continue
            queue.append((link.url, depth + 1, (page, _clean(link.text))))
        # one round trip for the page's links, not one per link
        for (url, _, (_, text)), added in zip(
            queue, add_all(self.frontier, queue), strict=True
        ):
            if added == "done" and self.sink.canonical_for(url):
                self.sink.record_link(url, page, text)
