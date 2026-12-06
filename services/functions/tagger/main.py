import os
import sys
from typing import Any

from fastapi import Depends, FastAPI, HTTPException

# Add shared services to path
sys.path.append(os.path.join(os.path.dirname(__file__), "../../shared"))

from auth import UserInfo, get_current_user, optional_auth, require_admin

app = FastAPI(
    title="PDF Tagger Service",
    description="Microservice for PDF tagging and accessibility enhancement",
    version="1.0.0",
)


@app.get("/")
def read_root():
    return {"message": "PDF tagger service is running"}


@app.get("/health")
def health_check():
    return {"status": "healthy"}


# No tagging engine is wired into this service yet (Remediation Pipeline Spec 3
# adds PDFix behind the engine adapter). These endpoints used to return canned
# tag counts and previews; they now say plainly that tagging is unavailable.
ENGINE_NOT_CONFIGURED = {
    "error_code": "ENGINE_NOT_CONFIGURED",
    "message": "PDF tagging is not available: no tagging engine is configured",
}


@app.post("/tag")
def tag_document(
    document_data: dict[str, Any], current_user: UserInfo = Depends(get_current_user)
) -> dict[str, Any]:
    """
    Apply accessibility tags to a PDF document
    Requires authentication
    """
    raise HTTPException(status_code=501, detail=ENGINE_NOT_CONFIGURED)


@app.get("/tag/{doc_id}/status")
def get_tagging_status(
    doc_id: str, current_user: UserInfo = Depends(get_current_user)
) -> dict[str, Any]:
    """
    Get tagging status for a document
    Requires authentication
    """
    return {
        "doc_id": doc_id,
        "status": "not_available",
        "error_code": ENGINE_NOT_CONFIGURED["error_code"],
    }


@app.get("/tag/{doc_id}/preview")
def preview_tags(
    doc_id: str, current_user: UserInfo = Depends(get_current_user)
) -> dict[str, Any]:
    """
    Preview tags that will be applied to a document
    Requires authentication
    """
    raise HTTPException(status_code=501, detail=ENGINE_NOT_CONFIGURED)


@app.delete("/tag/{doc_id}")
def remove_tags(
    doc_id: str, current_user: UserInfo = Depends(require_admin)
) -> dict[str, Any]:
    """
    Remove all accessibility tags from a document
    Requires admin role
    """
    raise HTTPException(status_code=501, detail=ENGINE_NOT_CONFIGURED)


@app.get("/templates")
def get_tagging_templates(
    current_user: UserInfo = Depends(optional_auth),
) -> dict[str, Any]:
    """
    Get available tagging templates
    Public endpoint with optional authentication for personalized results
    """
    base_templates = [
        {
            "id": "academic",
            "name": "Academic Paper",
            "description": "For research papers and academic documents",
        },
        {
            "id": "business",
            "name": "Business Report",
            "description": "For corporate reports and presentations",
        },
        {
            "id": "legal",
            "name": "Legal Document",
            "description": "For contracts and legal paperwork",
        },
    ]

    response = {"templates": base_templates, "public_access": True}

    if current_user:
        # Add personalized templates for authenticated users
        response["user_templates"] = [
            {
                "id": f"custom_{current_user.sub}",
                "name": "My Custom Template",
                "description": "User's saved template",
            }
        ]
        response["authenticated_user"] = current_user.sub

    return response
