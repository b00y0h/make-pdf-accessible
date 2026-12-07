"""A deploy's SIGTERM lets running requests finish and turns new ones away (drain.py)."""

from __future__ import annotations

import json
import os
import signal
import threading
import time
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler
from typing import Any

from mpa_pipeline.tasks.drain import DrainingHTTPServer, admitted, send_draining


class _Slow(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    release = threading.Event()
    started = threading.Event()

    def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
        pass

    def do_POST(self) -> None:  # noqa: N802
        with admitted(self) as ok:
            if not ok:
                send_draining(self)
                return
            self.rfile.read(int(self.headers.get("Content-Length") or 0))
            type(self).started.set()
            type(self).release.wait(10)
            body = b'{"done": true}'
            self.send_response(200)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)


def _post(port: int) -> tuple[int, dict[str, Any], str | None]:
    request = urllib.request.Request(
        f"http://127.0.0.1:{port}/work", data=b"{}", method="POST"
    )
    try:
        with urllib.request.urlopen(request, timeout=10) as response:
            return response.status, json.loads(response.read()), None
    except urllib.error.HTTPError as error:
        return error.code, json.loads(error.read()), error.headers.get("Retry-After")


def _fresh_handler() -> type[_Slow]:
    return type(
        "Slow", (_Slow,), {"release": threading.Event(), "started": threading.Event()}
    )


def test_sigterm_finishes_running_requests_and_refuses_new_ones() -> None:
    handler = _fresh_handler()
    server = DrainingHTTPServer(("127.0.0.1", 0), handler)
    port = server.server_address[1]
    results: dict[str, Any] = {}

    def running() -> None:
        results["running"] = _post(port)

    def deploy() -> None:
        assert handler.started.wait(5)
        os.kill(os.getpid(), signal.SIGTERM)
        for _ in range(50):
            if server.draining:
                break
            time.sleep(0.02)
        results["new"] = _post(port)
        handler.release.set()

    first = threading.Thread(target=running)
    first.start()
    threading.Thread(target=deploy).start()
    began = time.monotonic()
    server.serve_until_terminated(timeout=10)  # returns once drained
    first.join(5)

    assert results["running"] == (200, {"done": True}, None)
    code, body, retry_after = results["new"]
    assert (code, body["error_code"], retry_after) == (503, "DRAINING", "5")
    assert time.monotonic() - began < 10
    assert signal.getsignal(signal.SIGTERM) is signal.SIG_DFL


def test_drain_gives_up_after_the_timeout() -> None:
    handler = _fresh_handler()
    server = DrainingHTTPServer(("127.0.0.1", 0), handler)
    port = server.server_address[1]
    serving = threading.Thread(target=server.serve_forever)
    serving.start()
    try:
        threading.Thread(target=_post, args=(port,), daemon=True).start()
        assert handler.started.wait(5)
        assert server.in_flight == 1
        assert server.drain(0.2) is False
        handler.release.set()
        assert server.drain(5) is True
    finally:
        server.shutdown()
        server.server_close()
        serving.join(5)


def test_an_idle_server_stops_at_once() -> None:
    server = DrainingHTTPServer(("127.0.0.1", 0), _fresh_handler())
    threading.Timer(0.1, os.kill, (os.getpid(), signal.SIGTERM)).start()
    began = time.monotonic()
    server.serve_until_terminated(timeout=30)
    assert time.monotonic() - began < 5
