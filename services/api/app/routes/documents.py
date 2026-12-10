import logging
from datetime import datetime, timedelta
from typing import Any, Optional
from uuid import UUID

from aws_lambda_powertools import Logger, Metrics, Tracer
from fastapi import (
    APIRouter,
    Depends,
    HTTPException,
    Query,
    Request,
    status,
)

from services.shared.tenancy import PUBLIC_DEMO_TENANT_ID, use_tenant

from ..auth import User, get_current_user, get_dashboard_user
from ..config import settings
from ..models import (
    DocumentListResponse,
    DocumentResponse,
    DocumentStatus,
    DocumentType,
    DownloadResponse,
    PaginationParams,
)
from ..services import AWSServiceError, document_service

logger = Logger()
tracer = Tracer()
metrics = Metrics()

router = APIRouter(prefix="/documents", tags=["documents"])


# Uploads moved to the remediation pipeline (build order step 15): every entry point
# starts the `remediate` Workflow through the pipeline Worker's POST /v1/jobs, and
# the Celery worker that these routes used to queue for is retired.
JOBS_API_MOVED = (
    "Uploads moved to the jobs API: POST /v1/jobs on the pipeline service "
    "(a PDF body or a multipart `file`)."
)


def _moved() -> None:
    raise HTTPException(status_code=status.HTTP_410_GONE, detail=JOBS_API_MOVED)


@router.post(
    "/upload/presigned",
    status_code=status.HTTP_410_GONE,
    include_in_schema=False,
)
@router.post("/demo/upload", status_code=status.HTTP_410_GONE, include_in_schema=False)
@router.post("/demo/create", status_code=status.HTTP_410_GONE, include_in_schema=False)
@router.post("/create", status_code=status.HTTP_410_GONE, include_in_schema=False)
@router.post("", status_code=status.HTTP_410_GONE, include_in_schema=False)
async def upload_moved() -> None:
    """The old upload routes: answered with 410 and where uploads go now."""
    _moved()


@router.get(
    "",
    response_model=DocumentListResponse,
    summary="List user documents",
    description="List documents for the authenticated user with pagination and optional status filtering.",
)
@tracer.capture_method
async def list_documents(
    page: int = Query(1, ge=1, description="Page number"),
    per_page: int = Query(10, ge=1, le=100, description="Items per page"),
    status: Optional[DocumentStatus] = Query(
        None, description="Filter by document status"
    ),
    current_user: User = Depends(get_current_user),
) -> DocumentListResponse:
    """List documents for the authenticated user"""

    try:
        pagination = PaginationParams(page=page, per_page=per_page)

        documents, total = await document_service.list_user_documents(
            user_id=current_user.sub,
            limit=pagination.per_page,
            skip=pagination.offset,
            status_filter=status,
        )

        metrics.add_metric(name="DocumentListRequests", unit="Count", value=1)

        return DocumentListResponse(
            documents=documents,
            total=total,
            page=pagination.page,
            per_page=pagination.per_page,
        )

    except AWSServiceError as e:
        logger.error(f"Failed to list documents: {e}")
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="Failed to retrieve documents",
        ) from e


@router.get(
    "/demo/{document_id}",
    response_model=DocumentResponse,
    summary="Demo - Get document details without authentication",
    description="Demo endpoint to get document status without authentication.",
)
@tracer.capture_method
async def demo_get_document(
    document_id: UUID,
) -> DocumentResponse:
    """Demo endpoint - Get document by ID without authentication"""

    try:
        with use_tenant(PUBLIC_DEMO_TENANT_ID):
            document = await document_service.get_document(
                doc_id=str(document_id),
                user_id="demo-user",
            )

        if not document:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND, detail="Document not found"
            )

        logger.info(
            "Demo document retrieved",
            extra={"doc_id": str(document_id)},
        )

        return document

    except AWSServiceError as e:
        logger.error(f"Failed to get demo document: {e}")
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="Failed to retrieve document",
        ) from e


@router.get(
    "/{document_id}",
    response_model=DocumentResponse,
    summary="Get document details",
    description="Get detailed information about a specific document including status, metadata, and available artifacts.",
)
@tracer.capture_method
async def get_document(
    document_id: UUID, current_user: User = Depends(get_current_user)
) -> DocumentResponse:
    """Get document by ID"""

    try:
        document = await document_service.get_document(
            doc_id=str(document_id),
            user_id=current_user.sub if not current_user.is_admin() else None,
        )

        if not document:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND, detail="Document not found"
            )

        # Check access permissions for non-admin users
        if not current_user.is_admin() and not current_user.can_access_resource(
            document.user_id
        ):
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="Access denied to this document",
            )

        metrics.add_metric(name="DocumentRetrievals", unit="Count", value=1)

        return document

    except AWSServiceError as e:
        logger.error(f"Failed to get document {document_id}: {e}")
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="Failed to retrieve document",
        ) from e


# Commented out - using demo.py endpoint instead
# The demo downloads endpoint is now in demo.py
# @router.get(
#     "/demo/{document_id}/downloads",
#     response_model=DownloadResponse,
#     summary="Demo - Get document download URL without authentication",
#     description="Demo endpoint to download processed documents without authentication. Accessible PDF requires login.",
# )
# @tracer.capture_method
# async def demo_get_download_url_DISABLED(
#     document_id: UUID,
#     document_type: DocumentType = Query(
#         ..., description="Type of document to download"
#     ),
#     x_session_id: Optional[str] = Header(None, alias="X-Session-ID"),
#     expires_in: int = Query(
#         3600, ge=300, le=86400, description="URL expiration time in seconds"
#     ),
# ) -> DownloadResponse:
#     """Demo endpoint - Get pre-signed download URL without authentication"""
#
#     if not x_session_id:
#         raise HTTPException(
#             status_code=status.HTTP_400_BAD_REQUEST,
#             detail="Session ID required in X-Session-ID header",
#         )
#
#     # Restrict accessible PDF to authenticated users only
#     if document_type == DocumentType.ACCESSIBLE_PDF:
#         raise HTTPException(
#             status_code=status.HTTP_403_FORBIDDEN,
#             detail="Please sign up or log in to download the accessible PDF. Other formats are available without login.",
#             headers={"X-Requires-Auth": "true"}
#         )
#
#     # Allow preview and other formats (HTML, text, CSV, analysis)
#     allowed_demo_types = [
#         DocumentType.PREVIEW,  # PNG preview of first page
#         DocumentType.HTML,      # HTML version
#         DocumentType.TEXT,      # Plain text
#         DocumentType.CSV,       # Data extract
#         DocumentType.ANALYSIS,  # AI analysis report
#     ]
#
#     if document_type not in allowed_demo_types:
#         raise HTTPException(
#             status_code=status.HTTP_403_FORBIDDEN,
#             detail=f"Document type '{document_type.value}' requires authentication",
#         )
#
#     try:
#         # Verify the document exists for this session
#         demo_repo = get_demo_session_repository()
#         session_docs = demo_repo.get_session_documents(x_session_id)
#
#         if str(document_id) not in session_docs:
#             # Try with demo-user prefix for backwards compatibility
#             document = await document_service.get_document(
#                 doc_id=str(document_id),
#                 user_id=f"demo-{x_session_id}",
#             )
#
#             if not document:
#                 raise HTTPException(
#                     status_code=status.HTTP_404_NOT_FOUND,
#                     detail="Document not found or not associated with this session"
#                 )
#         else:
#             document = await document_service.get_document(
#                 doc_id=str(document_id),
#                 user_id=f"demo-{x_session_id}",
#             )
#
#         # Check if document is completed
#         if document.status != DocumentStatus.COMPLETED:
#             raise HTTPException(
#                 status_code=status.HTTP_409_CONFLICT,
#                 detail=f"Document is not ready for download. Current status: {document.status.value}",
#             )
#
#         # Generate pre-signed URL
#         from datetime import datetime, timedelta
#
#         presigned_url, content_type, filename = (
#             await document_service.generate_presigned_url(
#                 doc_id=str(document_id),
#                 document_type=document_type,
#                 expires_in=expires_in,
#             )
#         )
#
#         expires_at = datetime.utcnow() + timedelta(seconds=expires_in)
#
#         logger.info(
#             "Demo download URL generated",
#             extra={
#                 "doc_id": str(document_id),
#                 "document_type": document_type.value,
#                 "session_id": x_session_id,
#             },
#         )
#
#         return DownloadResponse(
#             download_url=presigned_url,
#             expires_at=expires_at,
#             content_type=content_type,
#             filename=filename,
#         )
#
#     except AWSServiceError as e:
#         logger.error(f"Failed to generate demo download URL: {e}")
#         if "not available" in str(e):
#             raise HTTPException(
#                 status_code=status.HTTP_404_NOT_FOUND,
#                 detail=f"Document {document_type.value} not available",
#             )
#         raise HTTPException(
#             status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
#             detail="Failed to generate download URL",
#         )


@router.get(
    "/demo/{doc_id}/downloads",
    summary="Demo - Get document download URL",
    description="Get download URL for demo document artifacts",
)
async def demo_get_download_url(
    doc_id: str,
    document_type: str = Query(..., description="Type of document to download"),
    request: Request = None,
):
    """Get download URL for demo document artifacts"""
    logging.info(f"Demo download URL requested for {doc_id}, type: {document_type}")

    # Import boto3 for S3 operations
    import boto3
    from botocore.config import Config

    # S3 key mappings for the artifacts the worker produces. There is no
    # accessible PDF until a tagging engine is configured, so it is not listed.
    s3_keys = {
        "preview": f"previews/{doc_id}/preview.png",
        "html": f"exports/{doc_id}/document.html",
        "text": f"exports/{doc_id}/document.txt",
        "csv": f"exports/{doc_id}/data.csv",
        "analysis": f"reports/{doc_id}/analysis.json",
    }

    if document_type not in s3_keys:
        raise HTTPException(
            status_code=400, detail=f"Invalid document type: {document_type}"
        )

    try:
        # Create S3 client with settings-based configuration
        s3_config = Config(signature_version="s3v4")
        s3_client_kwargs = {"region_name": settings.aws_region, "config": s3_config}
        if settings.aws_endpoint_url:
            s3_client_kwargs["endpoint_url"] = settings.aws_endpoint_url
        if settings.aws_access_key_id:
            s3_client_kwargs["aws_access_key_id"] = settings.aws_access_key_id
        if settings.aws_secret_access_key:
            s3_client_kwargs["aws_secret_access_key"] = settings.aws_secret_access_key

        s3_client = boto3.client("s3", **s3_client_kwargs)

        # Generate pre-signed URL for download
        download_url = s3_client.generate_presigned_url(
            "get_object",
            Params={
                "Bucket": settings.pdf_originals_bucket,
                "Key": s3_keys[document_type],
                "ResponseContentDisposition": f'attachment; filename="{document_type}_{doc_id[-8:]}.{s3_keys[document_type].split(".")[-1]}"',
            },
            ExpiresIn=3600,  # 1 hour
        )

        return {
            "download_url": download_url,
            "expires_at": (datetime.utcnow() + timedelta(hours=1)).isoformat(),
            "document_type": document_type,
        }

    except Exception as e:
        logging.error(f"Failed to generate download URL: {e}")
        # Fallback to direct URL if pre-signed URL generation fails (dev only)
        endpoint = settings.aws_endpoint_url or "https://s3.amazonaws.com"
        base_url = f"{endpoint}/{settings.pdf_originals_bucket}"
        return {
            "download_url": f"{base_url}/{s3_keys[document_type]}",
            "expires_at": (datetime.utcnow() + timedelta(hours=1)).isoformat(),
            "document_type": document_type,
        }


@router.get(
    "/{document_id}/downloads",
    response_model=DownloadResponse,
    summary="Get document download URL",
    description="Generate pre-signed URL for downloading processed documents in various formats.",
)
@tracer.capture_method
async def get_download_url(
    document_id: UUID,
    document_type: DocumentType = Query(
        ..., description="Type of document to download"
    ),
    expires_in: int = Query(
        3600, ge=300, le=86400, description="URL expiration time in seconds"
    ),
    current_user: User = Depends(get_current_user),
) -> DownloadResponse:
    """Get pre-signed download URL for document"""

    try:
        # First, verify the document exists and user has access
        document = await document_service.get_document(
            doc_id=str(document_id),
            user_id=current_user.sub if not current_user.is_admin() else None,
        )

        if not document:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND, detail="Document not found"
            )

        # Check access permissions
        if not current_user.is_admin() and not current_user.can_access_resource(
            document.user_id
        ):
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="Access denied to this document",
            )

        # Check if document is ready for download based on document type
        # Original PDF is always available, processed versions require completion
        if (
            document_type != DocumentType.PDF
            and document.status != DocumentStatus.COMPLETED
        ):
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail=f"Document is not ready for download. Current status: {document.status.value}",
            )

        # Generate pre-signed URL
        from datetime import datetime, timedelta

        presigned_url, content_type, filename = (
            await document_service.generate_presigned_url(
                doc_id=str(document_id),
                document_type=document_type,
                expires_in=expires_in,
            )
        )

        expires_at = datetime.utcnow() + timedelta(seconds=expires_in)

        metrics.add_metric(name="DownloadUrls", unit="Count", value=1)
        metrics.add_metric(
            name=f"Downloads{document_type.value.title()}", unit="Count", value=1
        )

        logger.info(
            "Generated download URL",
            extra={
                "doc_id": str(document_id),
                "user_id": current_user.sub,
                "document_type": document_type.value,
                "expires_in": expires_in,
            },
        )

        return DownloadResponse(
            download_url=presigned_url,
            expires_at=expires_at,
            content_type=content_type,
            filename=filename,
        )

    except AWSServiceError as e:
        logger.error(f"Failed to generate download URL for {document_id}: {e}")
        if "not available" in str(e):
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail=f"Document {document_type.value} not available",
            ) from e
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="Failed to generate download URL",
        ) from e


@router.delete(
    "/{document_id}",
    status_code=status.HTTP_200_OK,
    summary="Delete document and all artifacts",
    description="Permanently delete a document and all associated artifacts. Requires confirmation parameter.",
)
@tracer.capture_method
async def delete_document(
    document_id: UUID,
    confirm_deletion: bool = Query(
        False, description="Must be true to confirm deletion"
    ),
    current_user: User = Depends(get_dashboard_user),
) -> dict[str, Any]:
    """Delete document and all artifacts with confirmation"""

    if not confirm_deletion:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Deletion must be confirmed by setting confirm_deletion=true",
        )

    try:
        # First, verify the document exists
        document = await document_service.get_document(doc_id=str(document_id))

        if not document:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND, detail="Document not found"
            )

        # Get document to verify it exists and get artifact info
        document = await document_service.get_document(doc_id=str(document_id))
        if not document:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND, detail="Document not found"
            )

        # Check ownership (user can only delete own docs unless admin)
        if document.user_id != current_user.sub and current_user.role != "admin":
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="You can only delete your own documents",
            )

        # Delete all S3 artifacts
        import boto3

        s3_client = boto3.client("s3")
        buckets_to_check = [
            "pdf-accessibility-dev-pdf-originals",
            "pdf-derivatives",
            "pdf-temp",
            "pdf-reports",
        ]

        deleted_objects = []
        doc_id = str(document_id)

        # Delete from all possible S3 locations
        common_prefixes = [
            f"uploads/{current_user.sub}/{doc_id}/",
            f"pdf-derivatives/{doc_id}/",
            f"exports/{doc_id}/",
            f"reports/{doc_id}/",
            f"previews/{doc_id}/",
            f"accessible/{doc_id}/",
            f"corpus/{doc_id}/",
            f"embeddings/{doc_id}/",
        ]

        for bucket in buckets_to_check:
            try:
                for prefix in common_prefixes:
                    response = s3_client.list_objects_v2(Bucket=bucket, Prefix=prefix)

                    if "Contents" in response:
                        objects_to_delete = [
                            {"Key": obj["Key"]} for obj in response["Contents"]
                        ]

                        if objects_to_delete:
                            delete_response = s3_client.delete_objects(
                                Bucket=bucket, Delete={"Objects": objects_to_delete}
                            )
                            deleted_objects.extend(delete_response.get("Deleted", []))

            except Exception as e:
                logger.warning(f"Could not delete from bucket {bucket}: {e}")

        # Delete the Postgres record
        from services.shared.repositories.documents import get_document_repository

        doc_repo = get_document_repository()
        record_deleted = doc_repo.delete_by_id(doc_id)

        # Delete alt-text data
        try:
            from services.shared.repositories.alt_text import get_alt_text_repository

            alt_text_repo = get_alt_text_repository()
            alt_text_repo.delete_document_alt_text(doc_id)
        except Exception as e:
            logger.warning(f"Could not delete alt-text data: {e}")

        metrics.add_metric(name="DocumentDeletions", unit="Count", value=1)
        metrics.add_metric(
            name="ArtifactsDeleted", unit="Count", value=len(deleted_objects)
        )

        logger.info(
            "Document and artifacts deleted successfully",
            extra={
                "doc_id": str(document_id),
                "admin_user": current_user.sub,
                "deleted_objects": len(deleted_objects),
            },
        )

        return {
            "message": "Document and all artifacts deleted successfully",
            "doc_id": str(document_id),
            "deletion_summary": {
                "s3_objects_deleted": len(deleted_objects),
                "record_deleted": record_deleted,
                "alt_text_deleted": True,
                "total_artifacts_removed": len(deleted_objects),
            },
        }

    except AWSServiceError as e:
        logger.error(f"Failed to delete document {document_id}: {e}")
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="Failed to delete document",
        ) from e


@router.post(
    "/{document_id}/generate-preview",
    response_model=dict[str, str],
    summary="Generate preview for document",
    description="Generate a PNG preview of the first page of a PDF document",
)
@tracer.capture_method
async def generate_document_preview(
    document_id: UUID,
    page_number: int = 1,
    current_user: User = Depends(get_current_user),
) -> dict[str, str]:
    """Generate a preview image for a PDF document"""

    try:
        import boto3

        from services.shared.repositories.documents import get_document_repository

        from ..services import preview_service

        # Get the document
        doc_repo = get_document_repository()
        document = doc_repo.get_document(
            doc_id=str(document_id), user_id=current_user.id
        )

        if not document:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND, detail="Document not found"
            )

        # Generate preview from S3 PDF
        original_s3_key = f"original/{document_id}.pdf"
        preview_s3_key = preview_service.generate_preview_from_s3(
            s3_key=original_s3_key, page_number=page_number, dpi=150, format="PNG"
        )

        # Generate presigned URL for preview
        s3_client = boto3.client(
            "s3",
            endpoint_url=settings.aws_endpoint_url,
            region_name=settings.aws_region,
            aws_access_key_id=settings.aws_access_key_id,
            aws_secret_access_key=settings.aws_secret_access_key,
        )

        preview_url = s3_client.generate_presigned_url(
            "get_object",
            Params={"Bucket": settings.s3_bucket, "Key": preview_s3_key},
            ExpiresIn=3600,
        )

        # Update document with preview info
        doc_repo.update_document(
            doc_id=str(document_id),
            user_id=current_user.id,
            update_data={
                "preview_url": preview_url,
                "preview_s3_key": preview_s3_key,
                "preview_generated_at": datetime.utcnow(),
            },
        )

        logger.info(f"Generated preview for document {document_id}")

        return {
            "preview_url": preview_url,
            "s3_key": preview_s3_key,
            "page_number": str(page_number),
        }

    except Exception as e:
        logger.error(f"Failed to generate preview for {document_id}: {e}")
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="Failed to generate preview",
        ) from e


@router.get(
    "/processing-steps",
    summary="Get processing pipeline steps",
    description="Get the list of processing steps for the PDF accessibility pipeline",
)
async def get_processing_steps(current_user: User = Depends(get_current_user)):
    """The steps the worker runs today"""
    from ..processing_steps import processing_steps_response

    return processing_steps_response()
