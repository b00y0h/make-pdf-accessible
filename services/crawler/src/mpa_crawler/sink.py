"""Where a crawl's findings go.

The crawler reports as it goes, so a crawl split into batches (the ``crawl``
Workflow) loses nothing between them: each PDF once, each page that links to
it, and each PDF on another host. :class:`MemorySink` keeps everything in
memory (tests, the CLI's ``--dry-run``); :mod:`mpa_crawler.pgsink` writes the
inventory tables.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Protocol

from .probe import Probe


class Sink(Protocol):
    def canonical_for(self, url: str) -> str | None:
        """The item URL a fetched URL was merged into, if it was fetched."""

    def record_pdf(self, url: str, probe: Probe, *, flags: tuple[str, ...] = ()) -> str:
        """Store a fetched PDF; returns the item URL (the first URL with the
        same SHA-256 when this is a duplicate)."""

    def known_class(self, sha256: str) -> str | None:
        """A document type already recorded for these bytes (saves classifying
        the same file again on every crawl)."""

    def record_link(self, pdf_url: str, from_url: str, text: str) -> None:
        """A page links to a fetched PDF (``pdf_url`` as linked, before any
        merge). Links to a PDF not fetched yet wait in the frontier."""

    def record_external(self, url: str, from_url: str) -> None:
        """A PDF on a host outside the site: listed, never fetched."""


@dataclass
class Document:
    url: str
    probe: Probe
    alternate_urls: set[str] = field(default_factory=set)
    linked_from: set[str] = field(default_factory=set)
    flags: set[str] = field(default_factory=set)


@dataclass
class MemorySink:
    documents: dict[str, Document] = field(default_factory=dict)  # item url
    by_sha: dict[str, str] = field(default_factory=dict)
    aliases: dict[str, str] = field(default_factory=dict)  # any url -> item url
    externals: dict[str, set[str]] = field(default_factory=dict)

    def canonical_for(self, url: str) -> str | None:
        return self.aliases.get(url)

    def record_pdf(self, url: str, probe: Probe, *, flags: tuple[str, ...] = ()) -> str:
        item = self.by_sha.get(probe.sha256)
        if item is None:
            item = url
            self.by_sha[probe.sha256] = url
            self.documents[url] = Document(url, probe)
        else:
            self.documents[item].alternate_urls.add(url)
        doc = self.documents[item]
        doc.flags.update(flags)
        self.aliases[url] = item
        return item

    def known_class(self, sha256: str) -> str | None:
        item = self.by_sha.get(sha256)
        return self.documents[item].probe.document_class if item else None

    def record_link(self, pdf_url: str, from_url: str, text: str) -> None:
        item = self.aliases.get(pdf_url)
        if item is not None:
            self.documents[item].linked_from.add(from_url)

    def record_external(self, url: str, from_url: str) -> None:
        self.externals.setdefault(url, set()).add(from_url)
