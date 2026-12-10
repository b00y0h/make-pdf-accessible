"""
Client Integration API - For WordPress plugins and other client-side integrations
"""

from typing import Any, Optional

import httpx
from fastapi import APIRouter, Depends, HTTPException, status
from pydantic import BaseModel, Field

from ..auth import User as UserInfo
from ..auth import get_current_user

router = APIRouter(prefix="/v1/client", tags=["client_integration"])


# Artifact kinds the downloads API can serve, keyed by the name clients see.
_CLIENT_FORMATS = {
    "accessible_pdf": "accessible_pdf",
    "html": "html",
    "text": "text",
    "csv": "csv",
    "analysis_report": "analysis",
}


def _available_formats(accesspdf_id: str, artifacts: dict[str, Any]) -> dict[str, str]:
    """Download links for the artifacts a document actually has.

    An accessible PDF is listed only when the pipeline produced one; the original
    upload is never offered under that name.
    """
    return {
        name: f"/v1/documents/{accesspdf_id}/downloads?document_type={kind}"
        for name, kind in _CLIENT_FORMATS.items()
        if kind in artifacts
    }


class ClientUploadRequest(BaseModel):
    """Request model for client-side PDF upload."""

    file_url: str = Field(..., description="URL where the PDF can be downloaded")
    filename: str = Field(..., description="Original filename")
    client_metadata: dict[str, Any] = Field(..., description="Client site metadata")
    callback_url: Optional[str] = Field(
        None, description="Webhook URL for completion notification"
    )
    public_discovery: bool = Field(True, description="Allow public LLM discovery")


class ClientUploadResponse(BaseModel):
    """Response model for client upload."""

    accesspdf_id: str = Field(
        ..., description="AccessPDF document ID for client tracking"
    )
    status: str = Field(..., description="Initial processing status")
    estimated_completion: str = Field(..., description="Estimated completion time")
    discovery_endpoints: dict[str, str] = Field(
        ..., description="Endpoints for LLM discovery"
    )


@router.post("/upload", status_code=status.HTTP_410_GONE, include_in_schema=False)
async def upload_from_client() -> None:
    """Retired with the Celery worker: uploads go to the jobs API now."""
    raise HTTPException(
        status_code=status.HTTP_410_GONE,
        detail=(
            "Uploads moved to the jobs API: POST /v1/jobs on the pipeline service "
            "(a PDF body or a multipart `file`)."
        ),
    )


@router.get("/status/{accesspdf_id}")
async def get_client_document_status(
    accesspdf_id: str, current_user: UserInfo = Depends(get_current_user)
):
    """
    Get processing status for client-uploaded document.

    Allows client sites to check processing progress and retrieve results.
    """
    try:
        from services.shared.repositories.documents import get_document_repository

        doc_repo = get_document_repository()

        document = doc_repo.get_document(accesspdf_id)
        if not document:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND, detail="Document not found"
            )

        # Check access (document owner or admin)
        if document.get("ownerId") != current_user.sub and current_user.role != "admin":
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN, detail="Access denied"
            )

        response_data = {
            "accesspdf_id": accesspdf_id,
            "status": document.get("status"),
            "processing_progress": {
                "started_at": document.get("createdAt"),
                "updated_at": document.get("updatedAt"),
                "completed_at": document.get("completedAt"),
            },
            # No validator runs yet, so there is no score or conformance claim
            # unless the pipeline recorded one.
            "accessibility_results": {
                "overall_score": (document.get("scores") or {}).get("overall"),
                "wcag_level": None,
                "pdf_ua_compliant": None,
            },
            "available_formats": {},
        }

        # Add download URLs for the artifacts this document actually has
        if document.get("status") == "completed" and document.get("artifacts"):
            response_data["available_formats"] = _available_formats(
                accesspdf_id, document.get("artifacts") or {}
            )

        return response_data

    except HTTPException:
        raise
    except Exception as e:
        import logging

        logger = logging.getLogger(__name__)
        logger.error(f"Failed to get client document status: {e}")
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="Failed to retrieve document status",
        ) from e


@router.post("/webhook/notify/{accesspdf_id}")
async def send_client_webhook(accesspdf_id: str, webhook_data: dict[str, Any]):
    """
    Send webhook notification to client when processing completes.

    This is called internally by the processing pipeline to notify
    client sites when their PDFs are ready.
    """
    try:
        from services.shared.repositories.documents import get_document_repository

        doc_repo = get_document_repository()

        document = doc_repo.get_document(accesspdf_id)
        if not document:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND, detail="Document not found"
            )

        callback_url = document.get("metadata", {}).get("callbackUrl")
        if not callback_url:
            return {"message": "No callback URL configured, skipping notification"}

        # Prepare webhook payload
        webhook_payload = {
            "accesspdf_id": accesspdf_id,
            "status": webhook_data.get("status"),
            "accessibility_score": (document.get("scores") or {}).get("overall"),
            "completed_at": webhook_data.get("completed_at"),
            "available_formats": _available_formats(
                accesspdf_id, document.get("artifacts") or {}
            ),
        }

        # Send webhook to client
        async with httpx.AsyncClient() as client:
            try:
                response = await client.post(
                    callback_url,
                    json=webhook_payload,
                    timeout=10.0,
                    headers={"User-Agent": "AccessPDF-Webhook/1.0"},
                )
                response.raise_for_status()

                return {
                    "success": True,
                    "webhook_sent": True,
                    "callback_url": callback_url,
                    "status_code": response.status_code,
                }

            except Exception as e:
                import logging

                logger = logging.getLogger(__name__)
                logger.error(f"Webhook delivery failed: {e}")

                return {"success": False, "webhook_sent": False, "error": str(e)}

    except Exception as e:
        import logging

        logger = logging.getLogger(__name__)
        logger.error(f"Webhook processing failed: {e}")
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="Failed to process webhook",
        ) from e
