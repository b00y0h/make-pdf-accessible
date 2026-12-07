"""URL canonicalisation (Inventory Spec 2, 2B).

Two URLs that name the same resource should map to one inventory row:
lower-case scheme and host, no default port, no fragment, no tracking
parameters (``utm_*``, ``fbclid``, ``gclid``, ...), sorted query, ``//``
collapsed, and a trailing slash dropped except on the root. Percent-escapes
are normalised to upper case and unreserved characters decoded.
"""

from __future__ import annotations

import re
from urllib.parse import (
    parse_qsl,
    quote,
    unquote,
    urlencode,
    urljoin,
    urlsplit,
    urlunsplit,
)

_TRACKING = re.compile(
    r"^(utm_[a-z_]+|fbclid|gclid|dclid|msclkid|mc_cid|mc_eid|_ga|_gl|yclid)$",
    re.IGNORECASE,
)
_DEFAULT_PORTS = {"http": 80, "https": 443}
_SAFE_PATH = "/:@!$&'()*+,;=-._~%"


def _path(path: str) -> str:
    path = re.sub(r"/{2,}", "/", path or "/")
    # decode unreserved escapes, then re-quote anything unsafe
    path = quote(unquote(path), safe=_SAFE_PATH)
    if len(path) > 1 and path.endswith("/"):
        path = path.rstrip("/") or "/"
    return path


def canonicalize(url: str, base: str | None = None) -> str | None:
    """The canonical form of ``url`` (resolved against ``base``), or None
    for anything that is not an http(s) URL with a host."""
    url = url.strip()
    if not url or url.startswith(("#", "mailto:", "tel:", "javascript:", "data:")):
        return None
    if base:
        url = urljoin(base, url)
    try:
        parts = urlsplit(url)
        port = parts.port
    except ValueError:
        return None
    scheme = parts.scheme.lower()
    if scheme not in _DEFAULT_PORTS or not parts.hostname:
        return None
    host = parts.hostname.lower().rstrip(".")
    if port and port != _DEFAULT_PORTS[scheme]:
        host = f"{host}:{port}"
    query = urlencode(
        sorted(
            (k, v)
            for k, v in parse_qsl(parts.query, keep_blank_values=True)
            if not _TRACKING.match(k)
        )
    )
    return urlunsplit((scheme, host, _path(parts.path), query, ""))


def host_of(url: str) -> str:
    return (urlsplit(url).hostname or "").lower()


def same_site(url: str, base_host: str) -> bool:
    """True when ``url`` is on ``base_host`` or one of its subdomains
    (``www.`` is ignored on both sides)."""
    host = host_of(url).removeprefix("www.")
    base = base_host.lower().removeprefix("www.")
    return host == base or host.endswith("." + base)


def looks_like_pdf(url: str) -> bool:
    """A URL whose path or query names a PDF (``.pdf``, ``?file=x.pdf``)."""
    parts = urlsplit(url)
    if parts.path.lower().endswith(".pdf"):
        return True
    return any(v.lower().endswith(".pdf") for _, v in parse_qsl(parts.query))
