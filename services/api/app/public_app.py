"""The API's public slice: what the marketing site calls, and nothing else.

Deployed as the ``api`` Cloudflare Container behind the edge Worker (ADR-0013,
``workers/edge``), run with ``uvicorn app.public_app:app``. It serves:

- ``GET /health``: liveness for the edge Worker and smoke tests
- ``/v1/public/*``: the free site report, pilot and contact leads, and the free
  PDF check (``app.routes.public``)

The full API (``app.main``) also needs Postgres, BetterAuth and the pipeline,
which are not deployed yet. Until they are, every other path is a 404 here, so
a half-configured route can never answer a visitor.

Errors use the same ``{"error", "message"}`` shape as ``app.main``, because the
marketing forms show ``message`` to the visitor.
"""

import logging

from fastapi import FastAPI, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from starlette.exceptions import HTTPException as StarletteHTTPException

from .config import settings
from .models import ErrorResponse
from .routes import public
from .services.public_intake import validate_intake_settings

logger = logging.getLogger(__name__)


async def _http_error(request: Request, exc: StarletteHTTPException) -> JSONResponse:
    body = ErrorResponse(
        error=f"http_{exc.status_code}",
        message=exc.detail if isinstance(exc.detail, str) else "HTTP error",
    )
    return JSONResponse(
        status_code=exc.status_code,
        content=body.model_dump(mode="json"),
        headers=getattr(exc, "headers", None),
    )


async def _unexpected_error(request: Request, exc: Exception) -> JSONResponse:
    # Only the type: the request may carry a visitor's personal data.
    logger.error("Unexpected error on %s: %s", request.url.path, type(exc).__name__)
    body = ErrorResponse(error="internal_error", message="Internal server error")
    return JSONResponse(status_code=500, content=body.model_dump(mode="json"))


async def _health() -> dict:
    return {
        "status": "healthy",
        "environment": settings.environment,
        "public": {
            "site_report": settings.public_site_report_enabled,
            "leads": settings.public_leads_enabled,
            "pdf_check": settings.public_pdf_check_enabled,
        },
    }


def create_app() -> FastAPI:
    """Build the app from the current settings (CORS reads them once, here)."""
    # Fail at startup, not on a visitor's request, when a provider is unknown.
    validate_intake_settings(settings)

    application = FastAPI(
        title=f"{settings.api_title} (public)",
        version=settings.api_version,
        docs_url=None,
        redoc_url=None,
        openapi_url=None,
    )
    # The marketing site's origin only. The routes take no cookies or credentials.
    application.add_middleware(
        CORSMiddleware,
        allow_origins=settings.cors_origins or [],
        allow_credentials=False,
        allow_methods=["GET", "POST"],
        allow_headers=["content-type"],
        max_age=3600,
    )
    application.add_exception_handler(StarletteHTTPException, _http_error)
    application.add_exception_handler(Exception, _unexpected_error)
    application.add_api_route("/health", _health, methods=["GET"])
    application.include_router(public.router, prefix="/v1")
    return application


app = create_app()
