"""HTTP server for the ``pipeline`` Container (Pipeline Spec 5).

The ``remediate`` Workflow calls these routes; it reads and writes R2 itself,
so requests and responses carry bytes and small JSON only.

    GET  /healthz                 liveness
    GET  /info                    engine name, version and capabilities
    POST /split                   PDF body -> {pages, has_text_layer, title, lang, page_pdfs_b64}
    POST /ocr-page?page=&lang=    one-page PDF body -> {pdf_b64, page_text, confidence,
                                  words, engine, engine_version, lang} (OCRmyPDF and
                                  Tesseract; 422 OCR_UNAVAILABLE when not installed)
    POST /tag-page?page=&profile=&lang=&engine=
                                  one-page PDF body, or JSON {pdf_b64, page_text} to
                                  pass the OCR result to the engine -> tagged one-page
                                  PDF (headers X-Struct-Elements, X-Ocr-Required,
                                  X-Engine, X-Engine-Version)
    POST /describe-page?page=&lang=
                                  tagged one-page PDF body -> {pdf_b64, figures,
                                  describer} with alt text written to its figures
                                  (ALT_TEXT_MODE: stub, bedrock or off)
    POST /apply-review            {pdf_b64, changes: [{element_ref, alt, decorative}]}
                                  -> {pdf_b64, applied, missing}: reviewed alt text
    POST /merge?engine=           {doc_meta, pages: [{page_number, pdf_b64}]} -> PDF
                                  (headers X-Fonts-Substituted: original=substitute,
                                  ...; X-Fonts-Fitted: the same for width-fitted
                                  stand-ins; X-Fonts-Unembedded: fonts still not
                                  embedded)
    POST /qa?lang=                merged tagged PDF body -> {elements, qa}: semantic
                                  QA of headings, tables and reading order
                                  (QA_MODE: rules, bedrock or off)
    POST /export-html?title=&lang=
                                  tagged PDF body (the merged output) -> {html,
                                  builder_version, title, lang, headings, tables,
                                  figures, links, figures_without_alt,
                                  figures_with_image}: the html_first
                                  export (ADR-0005, mpa_pipeline.exports.html)
    POST /plan-pdf                JSON plan (site, totals, by_decision, rows) -> the
                                  remediation plan as PDF/UA-1 (exports.plan_pdf)
    POST /evidence                evidence pack request (Pipeline Spec 4), when the
                                  ``mpa_pipeline.evidence`` module is installed
    POST /evidence/extend         {evidence_prefix, retain_until} -> raise the pack's
                                  Object Lock to that date (never lower it)
    POST /keys/generate           {tenant_id, key_id} -> a KMS data key for SSE-C on R2,
                                  plaintext and wrapped (mpa_pipeline.datakeys)
    POST /keys/decrypt            {tenant_id, wrapped_b64} -> the plaintext data key
    POST /audit/export/part       {tenant_id, month, part, jsonl, retain_until} -> one
                                  gzipped part of a month's audit log, Object-Locked
    POST /audit/export/finish     {tenant_id, month, parts, retain_until} -> the signed
                                  manifest of the month's export
    POST /audit/export/urls       {tenant_id, month} -> 15-minute download links
    POST /evidence/inspect        {evidence_prefix} -> the stored manifest and the
                                  result of checking its signature and files
    POST /evidence/bundle         {evidence_prefix} -> the pack as a zip with the
                                  public key and a README, for offline checking
    GET  /stats                   tag-page requests in flight now and at most
    POST /stats/reset             reset the counters (local tests)
    GET  /aws/identity            who the Container is to AWS (sts:GetCallerIdentity)
    GET  /bedrock/check?model=..  one tiny Claude request per named US inference
                                  profile -> {ok, models: [{model, ok, ...}]}
                                  (mpa_pipeline.bedrock_check)

Errors are JSON ``{error_code, message}``: 422 for bad input (the Workflow does
not retry those), 500 for anything else.

Run locally with ``python -m mpa_pipeline.tasks.server --port 8080``.
``MPA_ENGINE`` picks the engine (default ``fake``). ``MPA_COMPARE_ENGINES`` (a
comma-separated list) loads more engines that ``engine=`` on /tag-page and /merge
can ask for, so a job can be tagged by two engines side by side.
``MPA_DEBUG_FAULTS=1``
lets a request ask for a failure with ``fail=1``, for testing partial jobs.
``ALT_TEXT_MODE`` picks the describer (``mpa_pipeline.describe.describers``).
``QA_MODE`` picks the semantic QA judge (``mpa_pipeline.qa.judges``).
"""

from __future__ import annotations

import argparse
import base64
import binascii
import importlib
import io
import json
import logging
import os
import threading
from collections.abc import Callable
from dataclasses import asdict
from datetime import datetime
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler
from typing import TYPE_CHECKING, Any
from urllib.parse import parse_qs, quote, urlsplit

import pikepdf
from pydantic import ValidationError

from mpa_pipeline import __version__
from mpa_pipeline.engines.base import EngineAdapter, EngineError
from mpa_pipeline.engines.registry import get_engine
from mpa_pipeline.exports.html import HTML_BUILDER_VERSION, export_html
from mpa_pipeline.exports.plan_pdf import render_plan_pdf
from mpa_pipeline.fonts import font_report
from mpa_pipeline.models import (
    DocMeta,
    PageText,
    Profile,
    TaggedPage,
    TagOptions,
)
from mpa_pipeline.tasks import ocr
from mpa_pipeline.tasks.drain import DrainingHTTPServer, admitted, send_draining
from mpa_pipeline.tasks.split import split_pdf

if TYPE_CHECKING:
    from mpa_pipeline.describe.describers import Describer
    from mpa_pipeline.qa.judges import Judge

log = logging.getLogger("mpa_pipeline.server")

MAX_BODY_BYTES = 512 * 1024 * 1024

EvidenceHandler = Callable[[dict[str, Any]], dict[str, Any]]
EvidenceInspector = Callable[[str], dict[str, Any]]
EvidenceExtender = Callable[[str, datetime], dict[str, Any]]
EvidenceBundler = Callable[[str], bytes]
# POST /audit/export/{part,finish,urls}: the monthly audit export (evidence/audit_export.py).
AuditExportHandler = Callable[[str, dict[str, Any]], dict[str, Any]]
# POST /keys/{generate,decrypt}: SSE-C data keys for R2 (mpa_pipeline.datakeys).
DataKeyHandler = Callable[[str, dict[str, Any]], dict[str, Any]]
DATA_KEY_ROUTES = ("/keys/generate", "/keys/decrypt")
AUDIT_EXPORT_ROUTES = (
    "/audit/export/part",
    "/audit/export/finish",
    "/audit/export/urls",
)


class RequestError(Exception):
    """A client error answered with 422."""

    def __init__(self, error_code: str, message: str) -> None:
        super().__init__(message)
        self.error_code = error_code
        self.message = message


class InjectedFault(Exception):
    """A failure asked for with ``fail=1``; answered with 500 so the caller retries."""

    error_code = "FAULT_INJECTED"


class Stats:
    """Counts tag-page requests in flight, so tests can check concurrency."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self.in_flight = 0
        self.max_in_flight = 0
        self.tagged = 0

    def enter(self) -> None:
        with self._lock:
            self.in_flight += 1
            self.max_in_flight = max(self.max_in_flight, self.in_flight)

    def leave(self) -> None:
        with self._lock:
            self.in_flight -= 1
            self.tagged += 1

    def reset(self) -> None:
        with self._lock:
            self.max_in_flight = self.in_flight
            self.tagged = 0

    def snapshot(self) -> dict[str, int]:
        with self._lock:
            return {
                "in_flight": self.in_flight,
                "max_in_flight": self.max_in_flight,
                "tagged": self.tagged,
            }


def load_evidence() -> (
    tuple[
        EvidenceHandler,
        EvidenceInspector,
        EvidenceExtender,
        AuditExportHandler | None,
        EvidenceBundler,
    ]
    | None
):
    """The evidence step (Spec 4) and its pack inspector, built once, or None.

    None when ``mpa_pipeline.evidence`` or its AWS extra is not installed. A
    misconfigured evidence store fails here, at startup, not on the first job.
    """
    try:
        module = importlib.import_module("mpa_pipeline.evidence.service")
        service = module.evidence_service_from_env()
    except ImportError:
        return None
    handle = module.handle_evidence

    def handler(body: dict[str, Any]) -> dict[str, Any]:
        result: dict[str, Any] = handle(body, service)
        return result

    def inspector(prefix: str) -> dict[str, Any]:
        result: dict[str, Any] = service.inspect(prefix)
        return result

    def bundler(prefix: str) -> bytes:
        result: bytes = service.bundle(prefix)
        return result

    def extender(prefix: str, retain_until: datetime) -> dict[str, Any]:
        result: dict[str, Any] = service.extend(prefix, retain_until)
        return result

    from mpa_pipeline.evidence.audit_export import audit_exporter_from_env

    exporter = audit_exporter_from_env(service.signer, service.store)
    audit: AuditExportHandler | None = None
    if exporter is not None:
        routes = {
            "/audit/export/part": exporter.put_part,
            "/audit/export/finish": exporter.finish,
            "/audit/export/urls": exporter.urls,
        }

        def audit_export(path: str, body: dict[str, Any]) -> dict[str, Any]:
            return routes[path](body)

        audit = audit_export

    return handler, inspector, extender, audit, bundler


class PipelineApp:
    """The routes, independent of the HTTP server so tests can call them."""

    def __init__(
        self,
        engine: EngineAdapter,
        *,
        debug_faults: bool = False,
        evidence: EvidenceHandler | None = None,
        evidence_inspector: EvidenceInspector | None = None,
        evidence_extender: EvidenceExtender | None = None,
        evidence_bundler: EvidenceBundler | None = None,
        audit_export: AuditExportHandler | None = None,
        data_keys: DataKeyHandler | None = None,
        describer: Describer | None = None,
        judge: Judge | None = None,
        compare: list[EngineAdapter] | None = None,
    ) -> None:
        self.engine = engine
        self.compare = {e.name: e for e in compare or [] if e.name != engine.name}
        self.describer = describer
        self.judge = judge
        self.debug_faults = debug_faults
        self.evidence = evidence
        self.evidence_inspector = evidence_inspector
        self.evidence_extender = evidence_extender
        self.evidence_bundler = evidence_bundler
        self.audit_export = audit_export
        self.data_keys = data_keys
        self.stats = Stats()

    def info(self) -> dict[str, Any]:
        return {
            "service": "pipeline",
            "version": __version__,
            "engine": {"name": self.engine.name, "version": self.engine.version},
            "compare_engines": [
                {"name": e.name, "version": e.version} for e in self.compare.values()
            ],
            "capabilities": self.engine.capabilities().model_dump(mode="json"),
            "evidence": self.evidence is not None,
            "ocr": {
                "available": ocr.ocr_available(),
                "engine": ocr.ENGINE_NAME,
                "engine_version": (
                    ocr.engine_version() if ocr.ocr_available() else None
                ),
            },
            "describer": self.describer_info(),
            "qa": self.qa_info(),
            "html_builder_version": HTML_BUILDER_VERSION,
        }

    def describer_info(self) -> dict[str, str]:
        if self.describer is None:
            return {"mode": "off"}
        return {
            "mode": self.describer.mode,
            "model": self.describer.model,
            "prompt_version": self.describer.prompt_version,
        }

    def qa_info(self) -> dict[str, str]:
        if self.judge is None:
            return {"mode": "off"}
        return {
            "mode": self.judge.mode,
            "model": self.judge.model,
            "prompt_version": self.judge.prompt_version,
        }

    def qa(self, body: bytes, query: dict[str, str]) -> dict[str, Any]:
        """Semantic QA over a merged file: headings, tables, reading order."""
        if self.judge is None:
            raise RequestError("QA_OFF", "QA_MODE is off")
        from mpa_pipeline.qa.run import run_qa
        from mpa_pipeline.usage import TokenUsage

        usage = TokenUsage()
        elements = run_qa(
            body, lang=query.get("lang") or "en", judge=self.judge, usage=usage
        )
        return {
            "elements": [e.model_dump(mode="json") for e in elements],
            "qa": self.qa_info(),
            "usage": usage.as_dict(),
        }

    def ocr_page(self, body: bytes, query: dict[str, str]) -> dict[str, Any]:
        try:
            page_number = int(query.get("page", ""))
        except ValueError as exc:
            raise RequestError("INVALID_INPUT", "page must be an integer") from exc
        result = ocr.ocr_page(
            body, page_number=page_number, lang=query.get("lang") or "en"
        )
        return {
            "page": page_number,
            "pdf_b64": base64.b64encode(result.pdf).decode(),
            "page_text": result.page_text.model_dump(mode="json"),
            "confidence": result.confidence,
            "words": result.words,
            "engine": result.engine,
            "engine_version": result.engine_version,
            "lang": result.tesseract_lang,
        }

    def describe_page(self, body: bytes, query: dict[str, str]) -> dict[str, Any]:
        if self.describer is None:
            raise RequestError("DESCRIBER_OFF", "ALT_TEXT_MODE is off")
        from mpa_pipeline.describe.page import describe_page

        try:
            page_number = int(query.get("page", ""))
        except ValueError as exc:
            raise RequestError("INVALID_INPUT", "page must be an integer") from exc
        result = describe_page(
            body,
            page_number=page_number,
            lang=query.get("lang") or "en",
            describer=self.describer,
        )
        return {
            "page": page_number,
            "pdf_b64": base64.b64encode(result.pdf).decode(),
            "figures": [f.model_dump(mode="json") for f in result.figures],
            "describer": self.describer_info(),
            "usage": result.usage.as_dict(),
        }

    def apply_review(self, body: bytes) -> dict[str, Any]:
        """Write reviewed alt text into a merged PDF: JSON {pdf_b64, changes}."""
        from pydantic import ValidationError

        from mpa_pipeline.describe.apply import AltChange, apply_alt_changes

        request = _json(body)
        try:
            pdf = base64.b64decode(str(request.get("pdf_b64", "")), validate=True)
            changes = [AltChange.model_validate(c) for c in request["changes"]]
        except (KeyError, TypeError, ValueError, ValidationError) as exc:
            raise RequestError(
                "INVALID_INPUT", "expected {pdf_b64, changes: [...]}"
            ) from exc
        result = apply_alt_changes(pdf, changes)
        return {
            "pdf_b64": base64.b64encode(result.pdf).decode(),
            "applied": result.applied,
            "missing": result.missing,
        }

    def split(self, body: bytes) -> dict[str, Any]:
        result = split_pdf(body)
        return {
            "pages": len(result.pages),
            "has_text_layer": result.has_text_layer,
            "title": result.title,
            "lang": result.lang,
            "page_pdfs_b64": [base64.b64encode(p).decode() for p in result.pages],
        }

    def tag_page(
        self,
        body: bytes,
        query: dict[str, str],
        content_type: str = "application/pdf",
    ) -> tuple[bytes, dict[str, str]]:
        page_text: PageText | None = None
        if content_type.startswith("application/json"):
            payload = _json(body)
            try:
                body = base64.b64decode(payload["pdf_b64"], validate=True)
                if payload.get("page_text") is not None:
                    page_text = PageText.model_validate(payload["page_text"])
            except (KeyError, TypeError, binascii.Error, ValidationError) as exc:
                raise RequestError(
                    "INVALID_INPUT", f"bad tag-page body: {exc}"
                ) from exc
        try:
            page_number = int(query.get("page", ""))
            options = TagOptions(
                profile=Profile(query.get("profile", Profile.PDF_UA1_STANDARD)),
                lang=query.get("lang") or "en",
                page_number=page_number,
            )
        except (ValueError, ValidationError) as exc:
            raise RequestError(
                "INVALID_INPUT", f"bad tag-page parameters: {exc}"
            ) from exc
        self.stats.enter()
        try:
            if self.debug_faults and query.get("fail") == "1":
                raise InjectedFault(f"fault injected on page {page_number}")
            tagged = self.engine_for(query).tag_page(body, page_text, options)
        finally:
            self.stats.leave()
        headers = {
            "X-Struct-Elements": str(tagged.struct_elements),
            "X-Ocr-Required": "1" if tagged.ocr_required else "0",
            "X-Engine": tagged.engine,
            "X-Engine-Version": tagged.engine_version,
        }
        return tagged.pdf, headers

    def engine_for(self, query: dict[str, str]) -> EngineAdapter:
        """The engine a request names with ``engine=``, else the main one."""
        name = query.get("engine")
        if not name or name == self.engine.name:
            return self.engine
        if name in self.compare:
            return self.compare[name]
        raise RequestError(
            "ENGINE_UNKNOWN",
            f"engine {name!r} is not loaded (main {self.engine.name!r}, "
            f"compare {sorted(self.compare)})",
        )

    def merge(self, body: bytes, query: dict[str, str] | None = None) -> bytes:
        engine = self.engine_for(query or {})
        payload = _json(body)
        try:
            meta = DocMeta.model_validate(payload.get("doc_meta"))
            pages = [
                TaggedPage(
                    page_number=int(item["page_number"]),
                    pdf=base64.b64decode(item["pdf_b64"], validate=True),
                    struct_elements=0,
                    ocr_required=False,
                    engine=engine.name,
                    engine_version=engine.version,
                )
                for item in payload.get("pages", [])
            ]
        except (KeyError, TypeError, ValueError, binascii.Error) as exc:
            raise RequestError("INVALID_INPUT", f"bad merge request: {exc}") from exc
        return engine.merge(pages, meta)

    @staticmethod
    def font_headers(pdf_bytes: bytes) -> dict[str, str]:
        """Fonts the merge replaced and fonts it left unembedded, for review."""
        try:
            with pikepdf.open(io.BytesIO(pdf_bytes)) as pdf:
                report = font_report(pdf)
        except pikepdf.PdfError:
            return {}

        def clean(name: str) -> str:
            # PDF names can hold any byte; percent-encode for an ASCII header value.
            return quote(name[:100], safe="")

        return {
            "X-Fonts-Substituted": ",".join(
                f"{clean(a)}={clean(b)}" for a, b in report.substituted
            ),
            "X-Fonts-Fitted": ",".join(
                f"{clean(a)}={clean(b)}" for a, b in report.fitted
            ),
            "X-Fonts-Unembedded": ",".join(clean(n) for n in report.unembedded),
        }

    def export_html(self, body: bytes, query: dict[str, str]) -> dict[str, Any]:
        if not body.startswith(b"%PDF-"):
            raise RequestError("INVALID_INPUT", "the body is not a PDF")
        try:
            result = export_html(
                body, title=query.get("title") or None, lang=query.get("lang") or None
            )
        except pikepdf.PdfError as exc:
            raise RequestError("INVALID_INPUT", f"unreadable PDF: {exc}") from exc
        return asdict(result)

    def plan_pdf(self, body: bytes) -> bytes:
        plan = _json(body)
        if not isinstance(plan.get("rows", []), list):
            raise RequestError("INVALID_INPUT", "rows must be a list")
        return render_plan_pdf(plan)

    def run_evidence(self, body: bytes) -> dict[str, Any]:
        if self.evidence is None:
            raise RequestError("EVIDENCE_NOT_CONFIGURED", "evidence is not installed")
        return self.evidence(_json(body))

    def inspect_evidence(self, body: bytes) -> dict[str, Any]:
        if self.evidence_inspector is None:
            raise RequestError("EVIDENCE_NOT_CONFIGURED", "evidence is not installed")
        prefix = _json(body).get("evidence_prefix")
        if not isinstance(prefix, str):
            raise RequestError("INVALID_INPUT", "evidence_prefix must be a string")
        return self.evidence_inspector(prefix)

    def bundle_evidence(self, body: bytes) -> bytes:
        if self.evidence_bundler is None:
            raise RequestError("EVIDENCE_NOT_CONFIGURED", "evidence is not installed")
        prefix = _json(body).get("evidence_prefix")
        if not isinstance(prefix, str):
            raise RequestError("INVALID_INPUT", "evidence_prefix must be a string")
        return self.evidence_bundler(prefix)

    def extend_evidence(self, body: bytes) -> dict[str, Any]:
        if self.evidence_extender is None:
            raise RequestError("EVIDENCE_NOT_CONFIGURED", "evidence is not installed")
        request = _json(body)
        prefix, until = request.get("evidence_prefix"), request.get("retain_until")
        if not isinstance(prefix, str) or not isinstance(until, str):
            raise RequestError(
                "INVALID_INPUT", "send evidence_prefix and retain_until (ISO 8601)"
            )
        try:
            retain_until = datetime.fromisoformat(until.replace("Z", "+00:00"))
        except ValueError as exc:
            raise RequestError("INVALID_INPUT", "retain_until is not ISO 8601") from exc
        if retain_until.tzinfo is None:
            raise RequestError("INVALID_INPUT", "retain_until needs a time zone")
        return self.evidence_extender(prefix, retain_until)

    def run_data_keys(self, path: str, body: bytes) -> dict[str, Any]:
        if self.data_keys is None:
            raise RequestError(
                "DATA_KEYS_NOT_CONFIGURED", "no KMS access is configured"
            )
        return self.data_keys(path, _json(body))

    def run_audit_export(self, path: str, body: bytes) -> dict[str, Any]:
        if self.audit_export is None:
            raise RequestError(
                "AUDIT_EXPORT_NOT_CONFIGURED", "audit exports are not configured"
            )
        return self.audit_export(path, _json(body))


def _json(body: bytes) -> dict[str, Any]:
    try:
        value = json.loads(body)
    except ValueError as exc:
        raise RequestError("INVALID_INPUT", "body is not JSON") from exc
    if not isinstance(value, dict):
        raise RequestError("INVALID_INPUT", "body must be a JSON object")
    return value


def _client_error(exc: Exception) -> tuple[str, str] | None:
    """(error_code, message) for errors the caller caused, else None."""
    if isinstance(exc, RequestError | EngineError):
        return exc.error_code, exc.message
    # The evidence and validation modules' errors carry an error_code too.
    code = getattr(exc, "error_code", None)
    if type(exc).__name__ == "DataKeyError" and code in (
        "INVALID_INPUT",
        "KEY_MISMATCH",
    ):
        return code, str(getattr(exc, "message", exc))
    if type(exc).__name__ == "EvidenceError" and isinstance(code, str):
        return code, str(getattr(exc, "message", exc))
    return None


def make_handler(app: PipelineApp) -> type[BaseHTTPRequestHandler]:
    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"
        server_version = f"mpa-pipeline/{__version__}"

        def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
            log.info("%s %s", self.address_string(), format % args)

        def _send(
            self,
            status: int,
            body: bytes,
            content_type: str,
            headers: dict[str, str] | None = None,
        ) -> None:
            self.send_response(status)
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(len(body)))
            for name, value in (headers or {}).items():
                self.send_header(name, value)
            self.end_headers()
            self.wfile.write(body)

        def _send_json(self, status: int, value: Any) -> None:
            self._send(status, json.dumps(value).encode(), "application/json")

        def _body(self) -> bytes:
            length = int(self.headers.get("Content-Length") or 0)
            if length > MAX_BODY_BYTES:
                raise RequestError("TOO_LARGE", "request body is too large")
            return self.rfile.read(length) if length else b""

        def _aws_identity(self) -> None:
            # Proves the Roles Anywhere chain (workers/pipeline aws.ts, GET /v1/diag/aws).
            from mpa_pipeline import aws

            try:
                self._send_json(HTTPStatus.OK, aws.identity())
            except Exception as error:  # noqa: BLE001 - reported to the caller
                self._send_json(
                    HTTPStatus.BAD_GATEWAY,
                    {
                        "error_code": "AWS_UNAVAILABLE",
                        "message": f"{type(error).__name__}: {error}"[:500],
                    },
                )

        def _bedrock_check(self, query: str) -> None:
            # One tiny request per model (workers/pipeline bedrockdiag.ts, GET /v1/diag/bedrock).
            from mpa_pipeline import bedrock_check

            try:
                result = bedrock_check.check(parse_qs(query).get("model", []))
            except bedrock_check.CheckError as error:
                self._send_json(
                    HTTPStatus.BAD_REQUEST,
                    {"error_code": "INVALID_INPUT", "message": str(error)},
                )
                return
            except Exception as error:  # noqa: BLE001 - reported to the caller
                self._send_json(
                    HTTPStatus.BAD_GATEWAY,
                    {
                        "error_code": "BEDROCK_UNAVAILABLE",
                        "message": f"{type(error).__name__}: {error}"[:500],
                    },
                )
                return
            self._send_json(HTTPStatus.OK, result)

        def do_GET(self) -> None:  # noqa: N802
            parts = urlsplit(self.path)
            path = parts.path
            if path == "/healthz":
                self._send_json(HTTPStatus.OK, {"ok": True})
            elif path == "/info":
                self._send_json(HTTPStatus.OK, app.info())
            elif path == "/stats":
                self._send_json(HTTPStatus.OK, app.stats.snapshot())
            elif path == "/aws/identity":
                self._aws_identity()
            elif path == "/bedrock/check":
                self._bedrock_check(parts.query)
            else:
                self._send_json(HTTPStatus.NOT_FOUND, {"error_code": "NOT_FOUND"})

        def do_POST(self) -> None:  # noqa: N802
            with admitted(self) as ok:
                if ok:
                    self._post()
                else:
                    send_draining(self)

        def _post(self) -> None:
            parts = urlsplit(self.path)
            query = {k: v[-1] for k, v in parse_qs(parts.query).items()}
            try:
                body = self._body()
                if parts.path == "/split":
                    self._send_json(HTTPStatus.OK, app.split(body))
                elif parts.path == "/tag-page":
                    pdf, headers = app.tag_page(
                        body, query, self.headers.get("Content-Type") or ""
                    )
                    self._send(HTTPStatus.OK, pdf, "application/pdf", headers)
                elif parts.path == "/ocr-page":
                    self._send_json(HTTPStatus.OK, app.ocr_page(body, query))
                elif parts.path == "/describe-page":
                    self._send_json(HTTPStatus.OK, app.describe_page(body, query))
                elif parts.path == "/qa":
                    self._send_json(HTTPStatus.OK, app.qa(body, query))
                elif parts.path == "/apply-review":
                    self._send_json(HTTPStatus.OK, app.apply_review(body))
                elif parts.path == "/merge":
                    merged = app.merge(body, query)
                    self._send(
                        HTTPStatus.OK,
                        merged,
                        "application/pdf",
                        app.font_headers(merged),
                    )
                elif parts.path == "/export-html":
                    self._send_json(HTTPStatus.OK, app.export_html(body, query))
                elif parts.path == "/plan-pdf":
                    self._send(HTTPStatus.OK, app.plan_pdf(body), "application/pdf")
                elif parts.path == "/evidence":
                    self._send_json(HTTPStatus.OK, app.run_evidence(body))
                elif parts.path == "/evidence/inspect":
                    self._send_json(HTTPStatus.OK, app.inspect_evidence(body))
                elif parts.path == "/evidence/bundle":
                    self._send(
                        HTTPStatus.OK, app.bundle_evidence(body), "application/zip"
                    )
                elif parts.path == "/evidence/extend":
                    self._send_json(HTTPStatus.OK, app.extend_evidence(body))
                elif parts.path in DATA_KEY_ROUTES:
                    self._send_json(HTTPStatus.OK, app.run_data_keys(parts.path, body))
                elif parts.path in AUDIT_EXPORT_ROUTES:
                    self._send_json(
                        HTTPStatus.OK, app.run_audit_export(parts.path, body)
                    )
                elif parts.path == "/stats/reset":
                    app.stats.reset()
                    self._send_json(HTTPStatus.OK, app.stats.snapshot())
                else:
                    self._send_json(HTTPStatus.NOT_FOUND, {"error_code": "NOT_FOUND"})
            except Exception as exc:  # noqa: BLE001 - every error becomes JSON
                client = _client_error(exc)
                if client is not None:
                    code, message = client
                    self._send_json(
                        HTTPStatus.UNPROCESSABLE_ENTITY,
                        {"error_code": code, "message": message},
                    )
                else:
                    if not isinstance(exc, InjectedFault):
                        log.exception("%s failed", parts.path)
                    self._send_json(
                        HTTPStatus.INTERNAL_SERVER_ERROR,
                        {
                            "error_code": getattr(exc, "error_code", "INTERNAL"),
                            "message": str(exc),
                        },
                    )

    return Handler


def build_app() -> PipelineApp:
    """The app as configured by the environment."""
    engine = get_engine(os.environ.get("MPA_ENGINE", "fake"))
    compare = [
        get_engine(name.strip())
        for name in os.environ.get("MPA_COMPARE_ENGINES", "").split(",")
        if name.strip()
    ]
    loaded = None
    if os.environ.get("EVIDENCE_ENABLED", "1") == "1":
        loaded = load_evidence()
    from mpa_pipeline.datakeys import data_keys_from_env
    from mpa_pipeline.describe.describers import describer_from_env
    from mpa_pipeline.qa.judges import judge_from_env

    keys = data_keys_from_env(os.environ)

    return PipelineApp(
        engine,
        describer=describer_from_env(),
        judge=judge_from_env(),
        compare=compare,
        debug_faults=os.environ.get("MPA_DEBUG_FAULTS") == "1",
        evidence=loaded[0] if loaded else None,
        evidence_inspector=loaded[1] if loaded else None,
        evidence_extender=loaded[2] if loaded else None,
        evidence_bundler=loaded[4] if loaded else None,
        audit_export=loaded[3] if loaded else None,
        data_keys=keys.handle if keys else None,
    )


def serve(host: str, port: int) -> None:
    app = build_app()
    server = DrainingHTTPServer((host, port), make_handler(app))
    log.info(
        "pipeline server on %s:%d (engine %s %s, compare %s, evidence %s, ocr %s, "
        "alt text %s)",
        host,
        port,
        app.engine.name,
        app.engine.version,
        ", ".join(f"{e.name} {e.version}" for e in app.compare.values()) or "none",
        "on" if app.evidence else "off",
        "on" if ocr.ocr_available() else "not installed",
        app.describer_info()["mode"],
    )
    server.serve_until_terminated()


def main(argv: list[str] | None = None) -> None:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--host", default=os.environ.get("HOST", "0.0.0.0"))
    parser.add_argument("--port", type=int, default=int(os.environ.get("PORT", "8080")))
    args = parser.parse_args(argv)
    logging.basicConfig(
        level=os.environ.get("LOG_LEVEL", "INFO"),
        format="%(asctime)s %(levelname)s %(name)s %(message)s",
    )
    serve(args.host, args.port)


if __name__ == "__main__":
    main()
