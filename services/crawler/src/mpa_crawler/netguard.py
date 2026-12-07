"""Keep the crawler on the public internet.

A site's base URL, its links and its redirects are chosen by whoever controls
the site, so without a check a crawl could be pointed at the crawler's own
network: a cloud metadata endpoint, a database, a private admin page.
``GuardedTransport`` resolves the host of every request it sends, redirects
included, and refuses it unless every address is globally routable.

``MPA_CRAWLER_ALLOW_PRIVATE=1`` turns the check off for local development and
the tests, which crawl a fixture site on 127.0.0.1.

The check resolves the name a moment before the connection does, so a DNS
server that answers differently the second time (DNS rebinding) could still
slip through. Deployed, the crawler Container should also run without routes
to private networks.
"""

from __future__ import annotations

import ipaddress
import os
import socket

import httpx


class BlockedAddressError(httpx.TransportError):
    """The host resolves to an address the crawler must not reach."""


def allow_private_from_env() -> bool:
    return os.environ.get("MPA_CRAWLER_ALLOW_PRIVATE") == "1"


def is_public(address: str) -> bool:
    try:
        ip = ipaddress.ip_address(address.split("%", 1)[0])
    except ValueError:
        return False
    if isinstance(ip, ipaddress.IPv6Address) and ip.ipv4_mapped is not None:
        ip = ip.ipv4_mapped
    return ip.is_global and not ip.is_multicast


def check_host(host: str, port: int) -> None:
    """Raise ``BlockedAddressError`` unless every address of ``host`` is public."""
    try:
        infos = socket.getaddrinfo(host, port, type=socket.SOCK_STREAM)
    except OSError as exc:
        raise httpx.ConnectError(f"cannot resolve {host}") from exc
    addresses = {str(info[4][0]) for info in infos}
    blocked = sorted(a for a in addresses if not is_public(a))
    if not addresses or blocked:
        raise BlockedAddressError(f"{host} resolves to a non-public address")


class GuardedTransport(httpx.HTTPTransport):
    def __init__(self, *, allow_private: bool = False, **kwargs: object) -> None:
        super().__init__(**kwargs)  # type: ignore[arg-type]
        self.allow_private = allow_private

    def handle_request(self, request: httpx.Request) -> httpx.Response:
        if not self.allow_private:
            url = request.url
            port = url.port or (443 if url.scheme == "https" else 80)
            check_host(url.host, port)
        return super().handle_request(request)
