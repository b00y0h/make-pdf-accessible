"""A minimal stand-alone HTTP service for the evidence step.

The pipeline Container's own server (``mpa_pipeline.tasks.server``) mounts
``POST /evidence`` on ``handle_evidence``; this one exists so the evidence step
can run and be tested on its own (``python -m mpa_pipeline.evidence serve``).
"""

from __future__ import annotations

import json
import logging
import os
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any
from urllib.parse import urlsplit

from mpa_pipeline.evidence.models import EvidenceError
from mpa_pipeline.evidence.service import EvidenceService, evidence_service_from_env

log = logging.getLogger("mpa_pipeline.evidence")

MAX_BODY_BYTES = 64 * 1024 * 1024


def make_handler(service: EvidenceService) -> type[BaseHTTPRequestHandler]:
    class Handler(BaseHTTPRequestHandler):
        server_version = "mpa-evidence"

        def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
            log.info("%s " + format, self.address_string(), *args)

        def _send(self, status: int, payload: dict[str, Any]) -> None:
            body = json.dumps(payload).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def do_GET(self) -> None:  # noqa: N802
            if urlsplit(self.path).path == "/healthz":
                self._send(HTTPStatus.OK, {"status": "ok"})
            elif urlsplit(self.path).path == "/public-key":
                body = service.signer.public_key_pem()
                self.send_response(HTTPStatus.OK)
                self.send_header("Content-Type", "application/x-pem-file")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
            else:
                self._send(HTTPStatus.NOT_FOUND, {"error_code": "NOT_FOUND"})

        def do_POST(self) -> None:  # noqa: N802
            if urlsplit(self.path).path != "/evidence":
                self._send(HTTPStatus.NOT_FOUND, {"error_code": "NOT_FOUND"})
                return
            try:
                length = int(self.headers.get("Content-Length", "0"))
            except ValueError:
                length = 0
            if not 0 < length <= MAX_BODY_BYTES:
                self._send(
                    HTTPStatus.UNPROCESSABLE_ENTITY,
                    {"error_code": "INVALID_REQUEST", "message": "bad body length"},
                )
                return
            try:
                body = json.loads(self.rfile.read(length))
                if not isinstance(body, dict):
                    raise EvidenceError("INVALID_REQUEST", "body must be an object")
                result = service.handle(body)
            except ValueError:
                self._send(
                    HTTPStatus.UNPROCESSABLE_ENTITY,
                    {"error_code": "INVALID_REQUEST", "message": "body is not JSON"},
                )
                return
            except EvidenceError as error:
                log.warning("evidence failed: %s %s", error.error_code, error.message)
                self._send(
                    HTTPStatus.UNPROCESSABLE_ENTITY,
                    {"error_code": error.error_code, "message": error.message},
                )
                return
            self._send(HTTPStatus.OK, result)

    return Handler


def serve(host: str = "0.0.0.0", port: int = 8080) -> None:  # noqa: S104
    logging.basicConfig(level=os.environ.get("LOG_LEVEL", "INFO"))
    service = evidence_service_from_env()
    server = ThreadingHTTPServer((host, port), make_handler(service))
    log.info("evidence service listening on %s:%d", host, port)
    server.serve_forever()
