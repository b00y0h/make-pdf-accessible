"""URL canonicalisation (Inventory Spec 2, 2B).

Two URLs that name the same resource should map to one inventory row:
lower-case scheme and host, no default port, no fragment, no tracking
parameters (``utm_*``, ``fbclid``, ``gclid``, ...), sorted query, ``//``
collapsed, and a trailing slash dropped except on the root. Percent-escapes
are normalised to upper case and unreserved characters decoded.

Links wrapped by e-mail and search redirectors (Outlook Safe Links, Google's
``/url?q=``, Proofpoint URL Defense, Facebook's ``l.php``) are unwrapped to the
address they point at, so the inventory names the real document.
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


_SAFELINKS = re.compile(r"(^|\.)safelinks\.protection\.outlook\.com$")
_GOOGLE = re.compile(r"^(www\.)?google\.[a-z.]+$")
_FACEBOOK = re.compile(r"^l[m]?\.facebook\.com$")
_URLDEFENSE_V3 = re.compile(r"^/v3/__(?P<url>.+?)__;")


def _proofpoint_v2(encoded: str) -> str:
    # v2 encodes "%" as "-" and "/" as "_" before percent-decoding
    return unquote(encoded.replace("_", "/").replace("-", "%"))


def unwrap(url: str, depth: int = 0) -> str:
    """The address a redirector link points at (``url`` itself when it is not one)."""
    if depth > 3:
        return url
    try:
        parts = urlsplit(url)
    except ValueError:
        return url
    host = (parts.hostname or "").lower()
    query = dict(parse_qsl(parts.query, keep_blank_values=True))
    target: str | None = None
    if _SAFELINKS.search(host):
        target = query.get("url")
    elif _GOOGLE.match(host) and parts.path == "/url":
        target = query.get("q") or query.get("url")
    elif _FACEBOOK.match(host) and parts.path in ("/l.php", "/l/"):
        target = query.get("u")
    elif host == "urldefense.com":
        match = _URLDEFENSE_V3.match(
            parts.path + ("?" + parts.query if parts.query else "")
        )
        target = match.group("url") if match else None
    elif host == "urldefense.proofpoint.com" and parts.path.startswith("/v2/url"):
        encoded = query.get("u")
        target = _proofpoint_v2(encoded) if encoded else None
    if target and target.lower().startswith(("http://", "https://")):
        return unwrap(target, depth + 1)
    return url


def canonicalize(url: str, base: str | None = None) -> str | None:
    """The canonical form of ``url`` (resolved against ``base``), or None
    for anything that is not an http(s) URL with a host."""
    url = url.strip()
    if not url or url.startswith(("#", "mailto:", "tel:", "javascript:", "data:")):
        return None
    if base:
        url = urljoin(base, url)
    url = unwrap(url)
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
