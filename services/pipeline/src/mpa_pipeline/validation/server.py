"""The ``validator-verapdf`` container's HTTP service.

    GET  /healthz                       200 {"status": "ok", "validator": {...}}
    POST /validate?profile=<Profile>    body: the PDF (application/pdf), or for
                                        html_first the HTML page (text/html), checked
                                        with axe-core and the Nu HTML Checker
                                        (mpa_pipeline.validation.html)
         200 ValidationResult JSON (compliant or not)
         400/413/422 {"error_code": ..., "message": ...}

It holds no storage credentials: the Workflow reads the merged PDF from R2,
posts the bytes here and stores the response. Standard library only, so the
image needs nothing beyond the package, a Java runtime and, for HTML, Node.
"""

from __future__ import annotations

import json
import logging
import os
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any
from urllib.parse import parse_qs, urlsplit

from mpa_pipeline.models import Profile
from mpa_pipeline.validation.html import HtmlValidator
from mpa_pipeline.validation.models import ValidationError
from mpa_pipeline.validation.verapdf import VeraPdf

log = logging.getLogger("mpa_pipeline.validation")

DEFAULT_MAX_BYTES = 512 * 1024 * 1024

_STATUS_FOR_CODE = {
    "INVALID_PDF": HTTPStatus.UNPROCESSABLE_ENTITY,
    "PROFILE_NOT_SUPPORTED": HTTPStatus.UNPROCESSABLE_ENTITY,
    "VALIDATOR_ERROR": HTTPStatus.UNPROCESSABLE_ENTITY,
    "PAYLOAD_TOO_LARGE": HTTPStatus.REQUEST_ENTITY_TOO_LARGE,
    "BAD_REQUEST": HTTPStatus.BAD_REQUEST,
}


def make_handler(
    validator: VeraPdf,
    max_bytes: int = DEFAULT_MAX_BYTES,
    html_validator: HtmlValidator | None = None,
) -> type[BaseHTTPRequestHandler]:
    class Handler(BaseHTTPRequestHandler):
        server_version = "validator-verapdf"

        def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
            log.info("%s " + format, self.address_string(), *args)

        def _send(self, status: int, payload: dict[str, Any] | str) -> None:
            body = (
                payload if isinstance(payload, str) else json.dumps(payload)
            ).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            if self.close_connection:
                self.send_header("Connection", "close")
            self.end_headers()
            self.wfile.write(body)

        def _error(self, code: str, message: str) -> None:
            status = _STATUS_FOR_CODE.get(code, HTTPStatus.UNPROCESSABLE_ENTITY)
            self._send(status, {"error_code": code, "message": message})

        def do_GET(self) -> None:  # noqa: N802
            if urlsplit(self.path).path == "/healthz":
                self._send(
                    HTTPStatus.OK,
                    {
                        "status": "ok",
                        "validator": {
                            "name": "verapdf",
                            "version": validator.version or "unknown",
                        },
                        "html": bool(html_validator and html_validator.available),
                    },
                )
            else:
                self._error("BAD_REQUEST", "not found")

        def do_POST(self) -> None:  # noqa: N802
            url = urlsplit(self.path)
            if url.path != "/validate":
                self._error("BAD_REQUEST", "not found")
                return
            values = parse_qs(url.query).get("profile", [])
            try:
                profile = Profile(values[0] if values else "")
            except ValueError:
                self._error("BAD_REQUEST", "profile must be one of the Profile values")
                return
            try:
                length = int(self.headers.get("Content-Length", ""))
            except ValueError:
                self._error("BAD_REQUEST", "Content-Length is required")
                return
            if length <= 0:
                self._error("BAD_REQUEST", "body is empty")
                return
            if length > max_bytes:
                # Answer without reading the body, and close: the client learns the
                # limit from the 413 instead of uploading the whole file first.
                self.close_connection = True
                self._error("PAYLOAD_TOO_LARGE", f"body exceeds {max_bytes} bytes")
                return
            body = self.rfile.read(length)
            try:
                if profile is Profile.HTML_FIRST and html_validator is not None:
                    result = html_validator.validate_bytes(body, profile)
                else:
                    result = validator.validate_bytes(body, profile)
            except ValidationError as error:
                log.warning("validation failed: %s", error.error_code)
                self._error(error.error_code, error.message)
                return
            self._send(HTTPStatus.OK, result.model_dump_json())

    return Handler


def serve(host: str = "0.0.0.0", port: int = 8080) -> None:  # noqa: S104
    logging.basicConfig(level=os.environ.get("LOG_LEVEL", "INFO"))
    max_bytes = int(os.environ.get("VALIDATOR_MAX_BYTES", DEFAULT_MAX_BYTES))
    server = ThreadingHTTPServer(
        (host, port), make_handler(VeraPdf(), max_bytes, HtmlValidator())
    )
    log.info("validator-verapdf listening on %s:%d", host, port)
    server.serve_forever()
