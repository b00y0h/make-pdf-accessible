"""The crawl frontier: URLs discovered and not yet fetched.

:class:`MemoryFrontier` holds one crawl in memory; the Postgres frontier
(``crawl_frontier``, :class:`mpa_crawler.pgsink.PgFrontier`) keeps it between
batches of the ``crawl`` Workflow. Both are breadth-first, fetch a URL at most
once per crawl, and remember up to :data:`MAX_REFERRERS` pages that link to a
URL still waiting, so links to a PDF found before it is fetched are kept.
"""

from __future__ import annotations

from collections import deque
from collections.abc import Sequence
from dataclasses import dataclass, field
from typing import Literal, Protocol

State = Literal["fetched", "skipped", "failed"]
Added = Literal["new", "pending", "done"]
Referrer = tuple[str, str]  # (page url, link text)

MAX_REFERRERS = 50


class Frontier(Protocol):
    def add(self, url: str, depth: int, referrer: Referrer | None = None) -> Added:
        """Queue a URL. ``new`` if first seen, ``pending`` if queued already
        (the referrer is kept), ``done`` if already fetched or skipped."""

    def take(self, limit: int) -> list[tuple[str, int]]:
        """Up to ``limit`` queued URLs with their depth, oldest first."""

    def release(self, items: list[tuple[str, int]]) -> None:
        """Give back taken URLs that were not visited, to be taken first next time."""

    def referrers(self, url: str) -> list[Referrer]:
        """Pages that linked to ``url`` while it waited."""

    def done(self, url: str, state: State, reason: str | None = None) -> None:
        """Finish ``url``; ``reason`` says why it failed or was skipped."""


def add_all(
    frontier: Frontier, items: Sequence[tuple[str, int, Referrer | None]]
) -> list[Added]:
    """Queue several URLs: in one round trip where the frontier offers ``add_many``."""
    many = getattr(frontier, "add_many", None)
    if many is not None:
        return list(many(items))
    return [frontier.add(url, depth, ref) for url, depth, ref in items]


@dataclass
class MemoryFrontier:
    _queue: deque[tuple[str, int]] = field(default_factory=deque)
    _refs: dict[str, list[Referrer]] = field(default_factory=dict)
    states: dict[str, State | None] = field(default_factory=dict)
    reasons: dict[str, str] = field(default_factory=dict)

    def add(self, url: str, depth: int, referrer: Referrer | None = None) -> Added:
        if url in self.states:
            if self.states[url] is not None:
                return "done"
            refs = self._refs.setdefault(url, [])
            if referrer and len(refs) < MAX_REFERRERS:
                refs.append(referrer)
            return "pending"
        self.states[url] = None
        self._queue.append((url, depth))
        if referrer:
            self._refs[url] = [referrer]
        return "new"

    def take(self, limit: int) -> list[tuple[str, int]]:
        out: list[tuple[str, int]] = []
        while self._queue and len(out) < limit:
            out.append(self._queue.popleft())
        return out

    def release(self, items: list[tuple[str, int]]) -> None:
        self._queue.extendleft(reversed(items))

    def referrers(self, url: str) -> list[Referrer]:
        return list(self._refs.get(url, []))

    def done(self, url: str, state: State, reason: str | None = None) -> None:
        self.states[url] = state
        if reason:
            self.reasons[url] = reason
        if state != "failed":  # a failed URL keeps the pages that link to it
            self._refs.pop(url, None)
