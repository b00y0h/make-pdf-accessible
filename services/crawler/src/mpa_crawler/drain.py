"""Graceful shutdown for a Container's HTTP server.

Cloudflare replaces a Container during a rollout by sending it SIGTERM, then SIGKILL
15 minutes later. Without a handler the Python process (PID 1) would die at once and
take every request it was serving with it, so a deploy would cut a running job short.

On SIGTERM a :class:`DrainingHTTPServer` stops taking new work: each new request gets
``503 DRAINING`` (the Worker waits and sends it again, to the replacement Container),
while the requests already running finish. Once none is left, or after
``DRAIN_TIMEOUT_SECONDS`` (default 840, under the 15 minutes), the server exits.

The pipeline service (services/pipeline, mpa_pipeline.tasks.drain) has the same module:
the two services share no package. Change both together.
"""

from __future__ import annotations

import json
import logging
import os
import signal
import threading
from collections.abc import Iterator
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from types import FrameType
from typing import Any

log = logging.getLogger(__name__)

#: Seconds to let running requests finish after SIGTERM; Cloudflare kills at 900.
DEFAULT_DRAIN_SECONDS = 840.0
#: Most of a refused request's body read before answering (the rest is left unread).
_DISCARD_LIMIT = 64 * 1024 * 1024


def drain_seconds() -> float:
    value = os.environ.get("DRAIN_TIMEOUT_SECONDS")
    return float(value) if value else DEFAULT_DRAIN_SECONDS


class DrainingHTTPServer(ThreadingHTTPServer):
    """A threading HTTP server that counts requests in flight and can drain them."""

    daemon_threads = True

    def __init__(self, *args: Any, **kwargs: Any) -> None:
        super().__init__(*args, **kwargs)
        self._idle = threading.Condition()
        self._in_flight = 0
        self.draining = False

    @property
    def in_flight(self) -> int:
        with self._idle:
            return self._in_flight

    def begin_request(self) -> bool:
        """Count a request in; False once draining (answer it with send_draining)."""
        with self._idle:
            if self.draining:
                return False
            self._in_flight += 1
            return True

    def end_request(self) -> None:
        with self._idle:
            self._in_flight -= 1
            self._idle.notify_all()

    def drain(self, timeout: float) -> bool:
        """Refuse new requests and wait for running ones; True if all finished."""
        with self._idle:
            self.draining = True
            return self._idle.wait_for(lambda: self._in_flight == 0, timeout)

    def drain_and_stop(self, timeout: float) -> None:
        running = self.in_flight
        log.info("SIGTERM: draining %d request(s), up to %.0fs", running, timeout)
        if self.drain(timeout):
            log.info("drained; stopping")
        else:
            log.warning(
                "%d request(s) still running after %.0fs", self.in_flight, timeout
            )
        self.shutdown()

    def serve_until_terminated(self, timeout: float | None = None) -> None:
        """serve_forever, draining on SIGTERM. Call from the main thread."""
        wait = drain_seconds() if timeout is None else timeout
        started = threading.Event()

        def on_sigterm(signum: int, frame: FrameType | None) -> None:
            if started.is_set():
                return
            started.set()
            # shutdown() blocks until serve_forever returns, so not from this thread.
            threading.Thread(
                target=self.drain_and_stop, args=(wait,), name="drain", daemon=True
            ).start()

        previous = signal.signal(signal.SIGTERM, on_sigterm)
        try:
            self.serve_forever()
        finally:
            signal.signal(signal.SIGTERM, previous)
            self.server_close()


def send_draining(handler: BaseHTTPRequestHandler) -> None:
    """Answer 503 DRAINING; the Worker retries it without spending a step retry."""
    length = int(handler.headers.get("Content-Length") or 0)
    if 0 < length <= _DISCARD_LIMIT:
        handler.rfile.read(length)
    body = json.dumps(
        {"error_code": "DRAINING", "message": "this instance is shutting down"}
    ).encode()
    handler.send_response(503)
    handler.send_header("Content-Type", "application/json")
    handler.send_header("Content-Length", str(len(body)))
    handler.send_header("Retry-After", "5")
    handler.send_header("Connection", "close")
    handler.end_headers()
    handler.wfile.write(body)
    handler.close_connection = True


@contextmanager
def admitted(handler: BaseHTTPRequestHandler) -> Iterator[bool]:
    """Count the request in for as long as the block runs; False while draining.

    Under a plain server (tests) every request is admitted and nothing is counted.
    """
    server = handler.server
    if not isinstance(server, DrainingHTTPServer):
        yield True
        return
    if not server.begin_request():
        yield False
        return
    try:
        yield True
    finally:
        server.end_request()
