"""Links from HTML pages and URLs from sitemaps."""

from __future__ import annotations

import gzip
import io
import xml.etree.ElementTree as ET
from dataclasses import dataclass
from html.parser import HTMLParser
from urllib.parse import urljoin

from .canonical import canonicalize

_LINK_ATTRS = {
    "a": ("href",),
    "area": ("href",),
    "link": ("href",),
    "iframe": ("src",),
    "embed": ("src",),
    "object": ("data",),
    "frame": ("src",),
    "source": ("src",),
}


@dataclass(frozen=True)
class Link:
    url: str
    text: str


class _Parser(HTMLParser):
    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.base: str | None = None
        self.raw: list[tuple[str, list[str]]] = []
        self._open: list[tuple[str, list[str]]] | None = None
        self.nofollow = False

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        values = {k.lower(): (v or "") for k, v in attrs}
        if tag == "base" and values.get("href") and self.base is None:
            self.base = values["href"]
        if tag == "meta" and values.get("name", "").lower() == "robots":
            if "nofollow" in values.get("content", "").lower():
                self.nofollow = True
        for attr in _LINK_ATTRS.get(tag, ()):
            if values.get(attr):
                entry: tuple[str, list[str]] = (values[attr], [])
                self.raw.append(entry)
                if tag == "a":
                    self._open = [entry]
        # data-href / data-src / data-file on any element (download widgets)
        for attr in ("data-href", "data-src", "data-file", "data-url"):
            if values.get(attr):
                self.raw.append((values[attr], []))

    def handle_endtag(self, tag: str) -> None:
        if tag == "a":
            self._open = None

    def handle_data(self, data: str) -> None:
        if self._open:
            self._open[0][1].append(data)


def extract_links(html: str, page_url: str) -> tuple[list[Link], bool]:
    """Canonical links on a page, and whether the page says ``nofollow``."""
    parser = _Parser()
    try:
        parser.feed(html)
        parser.close()
    except Exception:  # noqa: BLE001 - a broken page yields what was parsed
        pass
    # resolve against the raw <base> (its trailing slash matters)
    base = urljoin(page_url, parser.base) if parser.base else page_url
    seen: dict[str, Link] = {}
    for raw, text in parser.raw:
        url = canonicalize(raw, base)
        if url and url not in seen:
            seen[url] = Link(url, " ".join("".join(text).split())[:500])
    return list(seen.values()), parser.nofollow


MAX_SITEMAP_BYTES = 50 * 1024 * 1024  # the sitemaps.org limit, uncompressed


def _gunzip(data: bytes) -> bytes:
    with gzip.GzipFile(fileobj=io.BytesIO(data)) as f:
        out = f.read(MAX_SITEMAP_BYTES + 1)
    if len(out) > MAX_SITEMAP_BYTES:
        raise ValueError("sitemap larger than 50 MB uncompressed")
    return out


def parse_sitemap(data: bytes) -> tuple[list[str], list[str]]:
    """``(page_urls, child_sitemaps)`` from a sitemap or sitemap index."""
    if data[:2] == b"\x1f\x8b":
        data = _gunzip(data)
    if b"<!DOCTYPE" in data[:4096].upper() or b"<!ENTITY" in data.upper():
        return [], []  # sitemaps never need a DTD; refuse entity tricks
    try:
        root = ET.fromstring(data)
    except ET.ParseError:
        # a plain-text sitemap: one URL per line
        lines = data.decode("utf-8", "replace").splitlines()
        return [u for u in (canonicalize(line) for line in lines) if u], []
    urls: list[str] = []
    children: list[str] = []
    is_index = root.tag.endswith("sitemapindex")
    for loc in root.iter():
        if loc.tag.endswith("loc") and loc.text:
            url = canonicalize(loc.text)
            if url:
                (children if is_index else urls).append(url)
    return urls, children
