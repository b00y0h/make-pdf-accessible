"""robots.txt rules for our user agent (RFC 9309 matching).

The most specific group wins (our product token, else ``*``); within it the
longest matching ``Allow``/``Disallow`` path wins and ``Allow`` wins a tie.
``*`` and ``$`` are supported. A robots.txt that cannot be fetched (4xx)
allows everything; a server error (5xx) disallows everything for the crawl.
"""

from __future__ import annotations

import re
from dataclasses import dataclass, field
from urllib.parse import unquote, urlsplit


@dataclass
class Robots:
    rules: list[tuple[bool, str]] = field(default_factory=list)  # (allow, pattern)
    crawl_delay: float | None = None
    sitemaps: list[str] = field(default_factory=list)
    disallow_all: bool = False

    @classmethod
    def allow_all(cls) -> Robots:
        return cls()

    @classmethod
    def deny_all(cls) -> Robots:
        return cls(disallow_all=True)

    @classmethod
    def parse(cls, text: str, agent: str) -> Robots:
        token = agent.split("/", 1)[0].strip().lower()
        groups: list[tuple[list[str], list[tuple[bool, str]], float | None]] = []
        sitemaps: list[str] = []
        agents: list[str] = []
        rules: list[tuple[bool, str]] = []
        delay: float | None = None
        last_was_agent = False
        for raw in text.splitlines():
            line = raw.split("#", 1)[0].strip()
            if ":" not in line:
                continue
            key, value = (p.strip() for p in line.split(":", 1))
            key = key.lower()
            if key == "sitemap":
                if value:
                    sitemaps.append(value)
                continue
            if key == "user-agent":
                if not last_was_agent and agents:
                    groups.append((agents, rules, delay))
                    agents, rules, delay = [], [], None
                agents.append(value.lower())
                last_was_agent = True
                continue
            last_was_agent = False
            if key in ("allow", "disallow"):
                if key == "disallow" and not value:
                    continue  # empty Disallow allows everything
                rules.append((key == "allow", value))
            elif key == "crawl-delay":
                try:
                    delay = float(value)
                except ValueError:
                    pass
        if agents:
            groups.append((agents, rules, delay))

        def find(name: str) -> tuple[list[tuple[bool, str]], float | None] | None:
            matched: list[tuple[bool, str]] = []
            found_delay: float | None = None
            hit = False
            for names, group_rules, group_delay in groups:
                if name in names:
                    hit = True
                    matched.extend(group_rules)
                    found_delay = (
                        group_delay if group_delay is not None else found_delay
                    )
            return (matched, found_delay) if hit else None

        chosen = find(token) or find("*") or ([], None)
        return cls(rules=chosen[0], crawl_delay=chosen[1], sitemaps=sitemaps)

    def allowed(self, url: str) -> bool:
        if self.disallow_all:
            return False
        parts = urlsplit(url)
        target = unquote(parts.path or "/") + (f"?{parts.query}" if parts.query else "")
        best: tuple[int, bool] | None = None
        for allow, pattern in self.rules:
            if _matches(pattern, target):
                rank = (len(pattern), allow)
                if best is None or rank > best:
                    best = rank
        return True if best is None else best[1]


def _matches(pattern: str, target: str) -> bool:
    anchored = pattern.endswith("$")
    body = unquote(pattern[:-1] if anchored else pattern)
    regex = "^" + ".*".join(re.escape(part) for part in body.split("*"))
    if anchored:
        regex += "$"
    return re.match(regex, target) is not None
