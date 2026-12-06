import os
import sys
from typing import Any

from fastapi import Depends, FastAPI, HTTPException

# Add shared services to path
sys.path.append(os.path.join(os.path.dirname(__file__), "../../shared"))

from auth import UserInfo, get_current_user, require_user_or_admin

app = FastAPI(
    title="PDF Exporter Service",
    description="Microservice for exporting accessible PDF documents",
    version="1.0.0",
)


@app.get("/")
def read_root():
    return {"message": "PDF exporter service is running"}


@app.get("/health")
def health_check():
    return {"status": "healthy"}


# This service has no export implementation. Exports (HTML, plain text, CSV and
# a first-page preview) are produced by the worker and listed through the API's
# document downloads. These endpoints used to return example URLs, file sizes and
# accessibility claims for files that did not exist.
EXPORTER_NOT_IMPLEMENTED = {
    "error_code": "EXPORTER_NOT_IMPLEMENTED",
    "message": "This service does not produce exports; use the document downloads API",
}


@app.post("/export")
def export_document(
    export_request: dict[str, Any], current_user: UserInfo = Depends(get_current_user)
) -> dict[str, Any]:
    """
    Export an accessible document
    Requires authentication
    """
    raise HTTPException(status_code=501, detail=EXPORTER_NOT_IMPLEMENTED)


@app.get("/export/{doc_id}/status")
def get_export_status(
    doc_id: str, current_user: UserInfo = Depends(get_current_user)
) -> dict[str, Any]:
    """
    Get export status for a document
    Requires authentication
    """
    raise HTTPException(status_code=501, detail=EXPORTER_NOT_IMPLEMENTED)


@app.get("/export/formats")
def get_supported_formats() -> dict[str, Any]:
    """
    Get the export formats the pipeline produces today
    Public endpoint - no authentication required
    """
    return {
        "supported_formats": [
            {
                "format": "html",
                "name": "HTML",
                "description": "HTML built from the extracted text and tables",
                "mime_type": "text/html",
            },
            {
                "format": "text",
                "name": "Plain text",
                "description": "Text in reading order",
                "mime_type": "text/plain",
            },
            {
                "format": "csv",
                "name": "CSV",
                "description": "Extracted text lines and document metadata",
                "mime_type": "text/csv",
            },
        ],
        "accessible_pdf": "not available: no tagging engine is configured",
    }


@app.get("/export/{doc_id}/download")
def download_export(
    doc_id: str,
    format: str = "html",
    current_user: UserInfo = Depends(require_user_or_admin),
) -> dict[str, Any]:
    """
    Get download link for exported document
    Requires user or admin role
    """
    raise HTTPException(status_code=501, detail=EXPORTER_NOT_IMPLEMENTED)
