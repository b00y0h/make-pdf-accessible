"""
Services module for business logic
"""

import logging

from .alt_text import alt_text_service
from .errors import AWSServiceError
from .preview import preview_service
from .reports import reports_service
from .webhooks import webhook_service

logger = logging.getLogger(__name__)


class DocumentService:
    """Service for document operations with Postgres and S3"""

    async def get_document(self, doc_id: str, user_id: str = None):
        """Get a document by ID"""
        from datetime import datetime

        from services.shared.repositories.documents import get_document_repository

        from ..models import DocumentResponse, DocumentStatus

        try:
            # Get document from Postgres
            doc_repo = get_document_repository()
            document_data = doc_repo.get_document(doc_id)

            if not document_data:
                return None

            # Convert Postgres document to DocumentResponse
            return DocumentResponse(
                doc_id=document_data.get("docId"),
                filename=document_data.get("filename"),
                status=DocumentStatus(document_data.get("status", "pending")),
                created_at=document_data.get("createdAt", datetime.utcnow()),
                updated_at=document_data.get("updatedAt", datetime.utcnow()),
                completed_at=document_data.get("completedAt"),
                user_id=document_data.get("ownerId", ""),
                metadata=document_data.get("metadata", {}),
                error_message=document_data.get("errorMessage"),
                artifacts=document_data.get("artifacts", {}),
            )

        except Exception as e:
            from . import AWSServiceError

            raise AWSServiceError(f"Failed to get document: {e}") from e

    async def list_user_documents(
        self, user_id: str, skip: int = 0, limit: int = 20, status_filter: str = None
    ):
        """List documents for a user with pagination"""
        from datetime import datetime

        from services.shared.repositories.documents import get_document_repository

        from ..models import DocumentResponse, DocumentStatus

        try:
            # Get documents from Postgres
            doc_repo = get_document_repository()

            # Calculate page from skip/limit
            page = (skip // limit) + 1 if limit > 0 else 1

            # Get documents with pagination
            status_filter_list = [status_filter] if status_filter else None
            result = doc_repo.get_documents_by_owner(
                owner_id=user_id,
                status_filter=status_filter_list,
                page=page,
                limit=limit,
                sort_by="createdAt",
                sort_order="desc",
            )

            # Convert to DocumentResponse objects
            document_responses = []
            for doc_data in result.get("documents", []):
                document_responses.append(
                    DocumentResponse(
                        doc_id=doc_data.get("docId"),
                        filename=doc_data.get("filename"),
                        status=DocumentStatus(doc_data.get("status", "pending")),
                        created_at=doc_data.get("createdAt", datetime.utcnow()),
                        updated_at=doc_data.get("updatedAt", datetime.utcnow()),
                        completed_at=doc_data.get("completedAt"),
                        user_id=doc_data.get("ownerId", ""),
                        metadata=doc_data.get("metadata", {}),
                        error_message=doc_data.get("errorMessage"),
                        artifacts=doc_data.get("artifacts", {}),
                    )
                )

            return document_responses, result.get("total", 0)

        except Exception as e:
            from . import AWSServiceError

            raise AWSServiceError(f"Failed to list documents: {e}") from e

    async def generate_presigned_url(
        self, doc_id: str, document_type, expires_in: int = 3600
    ):
        """Generate a presigned URL for downloading a document artifact"""
        from datetime import datetime, timedelta

        import boto3
        from botocore.config import Config

        from services.shared.repositories.documents import get_document_repository

        from ..config import settings
        from ..models import DocumentType

        # Get document record to find actual S3 key for original file
        doc_repo = get_document_repository()
        document_data = doc_repo.get_document(doc_id)

        if not document_data:
            raise AWSServiceError(f"Document not found: {doc_id}")

        # Map document types to S3 keys
        s3_key_mappings = {
            DocumentType.PDF: document_data.get(
                "s3Key"
            ),  # Use actual S3 key from document record
            DocumentType.ACCESSIBLE_PDF: f"accessible/{doc_id}/accessible.pdf",
            DocumentType.PREVIEW: f"previews/{doc_id}/preview.png",
            DocumentType.HTML: f"exports/{doc_id}/document.html",
            DocumentType.TEXT: f"exports/{doc_id}/document.txt",
            DocumentType.JSON: f"exports/{doc_id}/document.json",
            DocumentType.CSV: f"exports/{doc_id}/data.csv",
            DocumentType.CSV_ZIP: f"exports/{doc_id}/data.zip",
            DocumentType.ANALYSIS: f"reports/{doc_id}/analysis.json",  # Fixed: should be .json not .pdf
        }

        # Only serve artifacts the pipeline actually produced. The original PDF is
        # always available; every other kind must be listed on the document.
        artifacts = document_data.get("artifacts") or {}
        if document_type != DocumentType.PDF and document_type.value not in artifacts:
            raise AWSServiceError(
                f"Document {document_type.value} not available for {doc_id}"
            )

        # Get the S3 key for this document type
        s3_key = s3_key_mappings.get(document_type)
        if not s3_key:
            raise AWSServiceError(f"Invalid document type: {document_type}")

        # Map document types to content types
        content_type_mappings = {
            DocumentType.PDF: "application/pdf",
            DocumentType.ACCESSIBLE_PDF: "application/pdf",
            DocumentType.PREVIEW: "image/png",
            DocumentType.HTML: "text/html",
            DocumentType.TEXT: "text/plain",
            DocumentType.JSON: "application/json",
            DocumentType.CSV: "text/csv",
            DocumentType.CSV_ZIP: "application/zip",
            DocumentType.ANALYSIS: "application/json",
        }

        content_type = content_type_mappings.get(
            document_type, "application/octet-stream"
        )

        # Generate filename for download
        file_extensions = {
            DocumentType.PDF: "pdf",
            DocumentType.ACCESSIBLE_PDF: "pdf",
            DocumentType.PREVIEW: "png",
            DocumentType.HTML: "html",
            DocumentType.TEXT: "txt",
            DocumentType.JSON: "json",
            DocumentType.CSV: "csv",
            DocumentType.CSV_ZIP: "zip",
            DocumentType.ANALYSIS: "json",
        }

        extension = file_extensions.get(document_type, "bin")
        filename = f"{document_type.value}_{doc_id[-8:]}.{extension}"

        try:
            # Create S3 client with browser-accessible endpoint
            browser_endpoint = settings.aws_endpoint_url.replace(
                "localstack:4566", "localhost:4566"
            )
            s3_config = Config(signature_version="s3v4")
            s3_client = boto3.client(
                "s3",
                endpoint_url=browser_endpoint,
                aws_access_key_id=settings.aws_access_key_id,
                aws_secret_access_key=settings.aws_secret_access_key,
                region_name="us-east-1",
                config=s3_config,
            )

            # Generate presigned URL for download
            download_url = s3_client.generate_presigned_url(
                "get_object",
                Params={
                    "Bucket": settings.s3_bucket,
                    "Key": s3_key,
                    "ResponseContentDisposition": f'attachment; filename="{filename}"',
                },
                ExpiresIn=expires_in,
            )

            return download_url, content_type, filename

        except Exception as e:
            raise AWSServiceError(f"Failed to generate download URL: {e}") from e


document_service = DocumentService()

__all__ = [
    "preview_service",
    "AWSServiceError",
    "alt_text_service",
    "document_service",
    "reports_service",
    "webhook_service",
]
