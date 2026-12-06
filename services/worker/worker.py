import logging
import os
import re
import sys
from contextlib import nullcontext
from datetime import datetime
from uuid import UUID

from celery import Celery

# Add parent directory to path for imports
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

# Configure logging
logging.basicConfig(level=logging.INFO)
logger = logging.getLogger(__name__)

app = Celery("pdf_worker")
app.config_from_object("celeryconfig")

# No tagging engine or validator is wired into this worker yet (Remediation
# Pipeline Specs 3 and 4). Documents record that instead of an accessible PDF or a
# score, so nothing is shown that the pipeline did not produce.
REMEDIATION_NOT_RUN = {"status": "not_run", "reason": "ENGINE_NOT_CONFIGURED"}
VALIDATION_NOT_RUN = {"status": "skipped", "reason": "validator not configured"}


def _render_first_page_preview(pdf_content: bytes, max_width: int = 800):
    """Render page 1 of the PDF as PNG bytes, or return None if it cannot be."""
    try:
        import pymupdf

        with pymupdf.open(stream=pdf_content, filetype="pdf") as doc:
            if doc.page_count == 0:
                return None
            page = doc[0]
            zoom = min(2.0, max_width / page.rect.width) if page.rect.width else 1.0
            pix = page.get_pixmap(matrix=pymupdf.Matrix(zoom, zoom), alpha=False)
            return pix.tobytes("png")
    except Exception as e:
        logger.warning(f"Could not render preview: {e}")
        return None


def _tenant_scope(tenant_id: str | None, user_id: str | None = None):
    """Run a task as the tenant that owns its document.

    Every query goes through row-level security, so a task queued without a
    tenant (from before the Postgres cutover) can't see its document.
    """
    if not tenant_id:
        logger.warning("Task has no tenant_id; document queries will fail")
        return nullcontext()
    from services.shared.tenancy import use_tenant

    try:
        UUID(str(user_id))
    except (TypeError, ValueError):
        user_id = None  # dashboard subjects are not user UUIDs
    return use_tenant(tenant_id, user_id)


@app.task(bind=True, max_retries=3)
def process_pdf(
    self, doc_id: str, s3_key: str, user_id: str, tenant_id: str | None = None
):
    """Process PDF file for accessibility, as the document's tenant."""
    with _tenant_scope(tenant_id, user_id):
        return _process_pdf(self, doc_id, s3_key, user_id, tenant_id)


def _process_pdf(self, doc_id: str, s3_key: str, user_id: str, tenant_id=None):
    """Process PDF file for accessibility"""
    try:
        logger.info(f"Starting processing for document {doc_id} (S3: {s3_key})")

        # Import here to avoid circular imports
        from services.shared.repositories.documents import get_document_repository

        doc_repo = get_document_repository()

        # Update status to processing
        logger.info(f"Updating document {doc_id} status to processing")
        started_at = datetime.utcnow()
        doc_repo.update_document_status(
            doc_id=doc_id,
            status="processing",
            additional_data={"processingStartedAt": started_at},
        )

        # Import needed libraries
        import json

        import boto3

        # Initialize S3 client
        s3_client = boto3.client(
            "s3",
            endpoint_url="http://localstack:4566",
            aws_access_key_id="test",
            aws_secret_access_key="test",
            region_name="us-east-1",
        )
        bucket_name = "pdf-accessibility-dev-pdf-originals"

        # Step 1: Download the original PDF
        logger.info(f"Document {doc_id}: Downloading original PDF from S3")
        pdf_text = ""
        pdf_metadata = {}
        try:
            pdf_response = s3_client.get_object(Bucket=bucket_name, Key=s3_key)
            pdf_content = pdf_response["Body"].read()

            # Extract text from PDF - try pdfplumber first, fallback to pypdf
            from io import BytesIO

            pdf_file = BytesIO(pdf_content)

            # Try pdfplumber first for better formatting
            try:
                import base64

                import pdfplumber

                # Use pdfplumber for extraction - it preserves formatting much better
                with pdfplumber.open(pdf_file) as pdf:
                    # Extract metadata
                    pdf_metadata = {
                        "title": pdf.metadata.get("Title", "Untitled"),
                        "author": pdf.metadata.get("Author", "Unknown"),
                        "subject": pdf.metadata.get("Subject", ""),
                        "pages": len(pdf.pages),
                    }

                    # Extract content from all pages including text, tables, and images
                    all_pages_content = []
                    extracted_images = []
                    extracted_tables = []

                    for page_num, page in enumerate(pdf.pages, 1):
                        page_content = {
                            "page": page_num,
                            "text": "",
                            "tables": [],
                            "images": [],
                        }

                        # Extract tables first
                        tables = page.extract_tables()
                        if tables:
                            for _table_idx, table in enumerate(tables):
                                if table and any(
                                    any(cell for cell in row if cell) for row in table
                                ):
                                    page_content["tables"].append(table)
                                    extracted_tables.append(
                                        {"page": page_num, "table": table}
                                    )

                        # Extract images using pdfplumber's image extraction
                        if hasattr(page, "images") and page.images:
                            for img_idx, img_obj in enumerate(page.images):
                                page_content["images"].append(
                                    {
                                        "index": img_idx,
                                        "bbox": img_obj.get("bbox", []),
                                        "width": img_obj.get("width", 0),
                                        "height": img_obj.get("height", 0),
                                    }
                                )
                                extracted_images.append(
                                    {
                                        "page": page_num,
                                        "index": img_idx,
                                        "bbox": img_obj.get("bbox", []),
                                        "width": img_obj.get("width", 0),
                                        "height": img_obj.get("height", 0),
                                    }
                                )

                        # Also try to extract actual image data using pymupdf for better image extraction
                        try:
                            import fitz  # PyMuPDF

                            # Re-open with PyMuPDF for image extraction
                            pdf_file.seek(0)
                            doc = fitz.open(stream=pdf_file.read(), filetype="pdf")
                            pymupdf_page = doc[page_num - 1]

                            # Get images from the page
                            image_list = pymupdf_page.get_images()

                            for img_index, img in enumerate(image_list):
                                # Extract image data
                                xref = img[0]
                                pix = fitz.Pixmap(doc, xref)

                                # Convert to PNG bytes
                                if pix.n - pix.alpha < 4:  # GRAY or RGB
                                    img_data = pix.pil_tobytes(format="PNG")
                                    img_base64 = base64.b64encode(img_data).decode(
                                        "utf-8"
                                    )

                                    # Add actual image data to our content
                                    if img_index < len(page_content["images"]):
                                        page_content["images"][img_index][
                                            "data"
                                        ] = img_base64
                                    else:
                                        page_content["images"].append(
                                            {
                                                "index": img_index,
                                                "data": img_base64,
                                                "width": pix.width,
                                                "height": pix.height,
                                            }
                                        )

                                pix = None  # Free pixmap

                            doc.close()
                            pdf_file.seek(0)  # Reset for further use

                        except Exception as e:
                            logger.warning(
                                f"Could not extract image data with PyMuPDF: {e}"
                            )

                        # Extract text with layout preservation
                        page_text = page.extract_text(
                            layout=True, x_tolerance=3, y_tolerance=3
                        )
                        if page_text:
                            # Clean up excessive whitespace while preserving paragraph breaks
                            lines = page_text.split("\n")
                            cleaned_lines = []
                            prev_empty = False

                            for line in lines:
                                line = line.rstrip()  # Remove trailing whitespace
                                if line:
                                    # Collapse multiple spaces to single space within lines
                                    line = " ".join(line.split())
                                    cleaned_lines.append(line)
                                    prev_empty = False
                                elif not prev_empty:
                                    # Keep single empty line for paragraph breaks
                                    cleaned_lines.append("")
                                    prev_empty = True

                            page_content["text"] = "\n".join(cleaned_lines)

                        all_pages_content.append(page_content)

                    # Combine all content
                    pdf_text = ""
                    for page_data in all_pages_content:
                        pdf_text += f"\n\n--- Page {page_data['page']} ---\n"
                        if page_data["text"]:
                            pdf_text += page_data["text"]

            except ImportError:
                # Fallback to pypdf if pdfplumber is not available
                logger.warning("pdfplumber not available, falling back to pypdf")
                import pypdf

                pdf_file.seek(0)  # Reset file pointer
                pdf_reader = pypdf.PdfReader(pdf_file)

                # Extract metadata
                if pdf_reader.metadata:
                    pdf_metadata = {
                        "title": getattr(pdf_reader.metadata, "title", "Untitled"),
                        "author": getattr(pdf_reader.metadata, "author", "Unknown"),
                        "subject": getattr(pdf_reader.metadata, "subject", ""),
                        "pages": len(pdf_reader.pages),
                    }
                else:
                    pdf_metadata = {
                        "title": "Untitled",
                        "author": "Unknown",
                        "subject": "",
                        "pages": len(pdf_reader.pages),
                    }

                # Extract text from all pages
                for page_num, page in enumerate(pdf_reader.pages, 1):
                    page_text = page.extract_text()
                    if page_text:
                        pdf_text += f"\n\n--- Page {page_num} ---\n\n{page_text}"

            if not pdf_text:
                pdf_text = "[No text content could be extracted from this PDF. The document may contain only images or scanned content that requires OCR.]"

        except Exception as e:
            # Without the original bytes there is nothing real to export, so fail
            # the job rather than publishing placeholder content as its output.
            logger.error(f"Failed to read PDF for document {doc_id}: {e}")
            raise

        # Step 2: Generate semantic HTML version using canonical schema
        logger.info(
            f"Document {doc_id}: Generating semantic HTML with accessibility compliance"
        )

        # Import the new semantic HTML builder
        from src.semantic_html_builder import get_html_builder

        html_builder = get_html_builder()

        # Try to load document structure if available (mock for now until structure service integration)
        document_structure = {
            "title": pdf_metadata.get("title", "Processed Document"),
            "elements": _create_mock_document_structure(
                all_pages_content if "all_pages_content" in locals() else [],
                pdf_metadata,
            ),
        }

        # Generate semantic HTML using canonical schema. The basic page below is
        # built only when the semantic builder fails.
        html_content = None
        try:
            html_content = html_builder.build_semantic_html(
                document_structure=document_structure,
                alt_text_data=None,  # Would come from alt-text service
                metadata=pdf_metadata,
            )
            logger.info(f"Generated semantic HTML ({len(html_content)} chars)")
        except Exception as e:
            logger.warning(
                f"Semantic HTML generation failed, falling back to basic HTML: {e}"
            )

        if html_content is None:
            # Fallback to basic HTML generation
            import html

            html_body = ""

            # Process all extracted content
            if "all_pages_content" in locals():
                for page_data in all_pages_content:
                    page_num = page_data["page"]

                    # Add page marker (subtle)
                    html_body += f'    <div class="page" data-page="{page_num}">\n'

                    # Add text content
                    if page_data["text"]:
                        # Escape HTML characters
                        escaped_content = html.escape(page_data["text"])

                        # Split into paragraphs (double newline = paragraph break)
                        paragraphs = escaped_content.split("\n\n")

                        for paragraph in paragraphs:
                            if paragraph.strip():
                                # Process each paragraph
                                para_lines = paragraph.strip().split("\n")

                                # Join lines within a paragraph with spaces
                                formatted_lines = []
                                for line in para_lines:
                                    line = line.strip()
                                    if line:
                                        formatted_lines.append(line)

                                if formatted_lines:
                                    # Join lines with spaces for normal flow
                                    formatted_text = " ".join(formatted_lines)
                                    html_body += f"        <p>{formatted_text}</p>\n"

                    # Add tables
                    if page_data["tables"]:
                        for table in page_data["tables"]:
                            html_body += "        <table>\n"
                            for row_idx, row in enumerate(table):
                                html_body += "            <tr>\n"
                                for cell in row:
                                    cell_content = html.escape(
                                        str(cell) if cell else ""
                                    )
                                    # Use th for first row (header)
                                    tag = "th" if row_idx == 0 else "td"
                                    html_body += f"                <{tag}>{cell_content}</{tag}>\n"
                                html_body += "            </tr>\n"
                            html_body += "        </table>\n"

                    # Add images (actual images if we have data, placeholders otherwise)
                    if page_data.get("images"):
                        for img in page_data["images"]:
                            if img.get("data"):
                                # We have actual image data - display it
                                html_body += f'        <img src="data:image/png;base64,{img["data"]}" alt="Image from page {page_num}" style="max-width: 100%; height: auto; margin: 1.5em 0;">\n'
                            else:
                                # No image data - show placeholder
                                html_body += f'        <div class="image-placeholder">[Image on page {page_num}]</div>\n'

                    html_body += "    </div>\n"

            elif pdf_text:
                # Fallback to simple text processing if no structured content
                pages = pdf_text.split("--- Page")

                for page in pages:
                    if not page.strip():
                        continue

                    # Skip the page number line
                    lines = page.split("\n", 1)
                    if len(lines) > 1:
                        content = lines[1]
                    else:
                        content = page

                    # Escape HTML characters
                    escaped_content = html.escape(content)

                    # Split into paragraphs
                    paragraphs = escaped_content.split("\n\n")

                    for paragraph in paragraphs:
                        if paragraph.strip():
                            para_lines = paragraph.strip().split("\n")
                            formatted_lines = []
                            for line in para_lines:
                                line = line.strip()
                                if line:
                                    formatted_lines.append(line)

                            if formatted_lines:
                                formatted_text = " ".join(formatted_lines)
                                html_body += f"    <p>{formatted_text}</p>\n"

            # Clean HTML with proper styling for tables and images
            html_content = f"""<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>Document</title>
    <style>
        body {{
            font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif;
            line-height: 1.6;
            max-width: 800px;
            margin: 40px auto;
            padding: 20px;
            color: #333;
        }}
        p {{
            margin: 1em 0;
        }}
        table {{
            border-collapse: collapse;
            width: 100%;
            margin: 1.5em 0;
        }}
        table, th, td {{
            border: 1px solid #ddd;
        }}
        th, td {{
            padding: 8px 12px;
            text-align: left;
        }}
        th {{
            background-color: #f5f5f5;
            font-weight: bold;
        }}
        tr:nth-child(even) {{
            background-color: #fafafa;
        }}
        .image-placeholder {{
            background: #f0f0f0;
            border: 2px dashed #ccc;
            padding: 20px;
            margin: 1.5em 0;
            text-align: center;
            color: #666;
            font-style: italic;
        }}
        .page {{
            margin-bottom: 2em;
        }}
    </style>
</head>
<body>
{html_body if html_body else '    <p>No text content could be extracted from this PDF.</p>'}
</body>
</html>"""

        # Step 3: Generate accessible plain text version using reading-order aware exporter
        logger.info(
            f"Document {doc_id}: Generating accessible text with proper reading order"
        )

        # Import the new accessible text exporter
        from src.accessible_text_exporter import get_text_exporter

        text_exporter = get_text_exporter()

        # Generate accessible text using canonical schema
        try:
            text_content = text_exporter.export_accessible_text(
                document_structure=document_structure,
                alt_text_data=None,  # Would come from alt-text service
                metadata=pdf_metadata,
            )
            logger.info(f"Generated accessible text export ({len(text_content)} chars)")
        except Exception as e:
            logger.warning(
                f"Accessible text generation failed, falling back to basic text: {e}"
            )
            # Fallback to basic text generation
            clean_text = ""
            if pdf_text:
                for line in pdf_text.split("\n"):
                    # Skip page markers
                    if not line.strip().startswith("--- Page"):
                        clean_text += line + "\n"
                clean_text = clean_text.strip()

            text_content = (
                clean_text
                if clean_text
                else "[No text content could be extracted from this PDF.]"
            )

        # Step 4: Generate CSV data export
        logger.info(f"Document {doc_id}: Generating CSV data export")

        # Create CSV with actual content
        csv_rows = []
        csv_rows.append("Page,Line_Number,Content_Type,Text")

        if pdf_text:
            lines = pdf_text.split("\n")
            current_page = 1
            line_num = 0

            for line in lines:
                line = line.strip()
                if line.startswith("--- Page"):
                    current_page += 1
                    line_num = 0
                elif line:
                    line_num += 1
                    # Escape quotes and commas for CSV
                    escaped_line = line.replace('"', '""')
                    if (
                        "," in escaped_line
                        or '"' in escaped_line
                        or "\n" in escaped_line
                    ):
                        escaped_line = f'"{escaped_line}"'
                    csv_rows.append(f"{current_page},{line_num},Text,{escaped_line}")

        # Add metadata rows
        csv_rows.append(f"Metadata,0,Title,\"{pdf_metadata.get('title', 'Untitled')}\"")
        csv_rows.append(
            f"Metadata,0,Author,\"{pdf_metadata.get('author', 'Unknown')}\""
        )
        csv_rows.append(f"Metadata,0,Pages,{pdf_metadata.get('pages', 0)}")

        csv_content = "\n".join(csv_rows)

        # Step 5: Render a preview of the first page. If it cannot be rendered,
        # no preview is published.
        logger.info(f"Document {doc_id}: Rendering first-page preview")
        preview_content = _render_first_page_preview(pdf_content)

        # Step 6: Generate the extraction report. It records only what this run
        # measured. No tagging engine or validator runs yet, so it carries no
        # accessibility score, conformance level or list of fixes.
        logger.info(f"Document {doc_id}: Generating extraction report")
        pages_content = all_pages_content if "all_pages_content" in locals() else []
        analysis_report = {
            "document_id": doc_id,
            "processed_at": datetime.utcnow().isoformat(),
            "pages": pdf_metadata.get("pages", 0),
            "extraction": {
                "text_characters": sum(len(p.get("text") or "") for p in pages_content),
                "tables_found": sum(len(p.get("tables") or []) for p in pages_content),
                "images_found": sum(len(p.get("images") or []) for p in pages_content),
            },
            "remediation": REMEDIATION_NOT_RUN,
            "validation": VALIDATION_NOT_RUN,
        }

        # Step 7: Upload all artifacts to S3
        logger.info(f"Document {doc_id}: Uploading artifacts to S3")

        artifacts = {}
        uploads = [
            (
                "html",
                f"exports/{doc_id}/document.html",
                html_content.encode(),
                "text/html",
            ),
            (
                "text",
                f"exports/{doc_id}/document.txt",
                text_content.encode(),
                "text/plain",
            ),
            ("csv", f"exports/{doc_id}/data.csv", csv_content.encode(), "text/csv"),
            (
                "analysis",
                f"reports/{doc_id}/analysis.json",
                json.dumps(analysis_report).encode(),
                "application/json",
            ),
        ]
        if preview_content is not None:
            uploads.append(
                (
                    "preview",
                    f"previews/{doc_id}/preview.png",
                    preview_content,
                    "image/png",
                )
            )

        for artifact_type, s3_key, content, content_type in uploads:
            try:
                s3_client.put_object(
                    Bucket=bucket_name,
                    Key=s3_key,
                    Body=content,
                    ContentType=content_type,
                )
                artifacts[artifact_type] = s3_key
                logger.info(f"Uploaded {artifact_type} to S3: {s3_key}")
            except Exception as e:
                # Only list artifacts that exist in storage.
                logger.error(f"Failed to upload {artifact_type}: {e}")

        # Update document with artifacts
        doc_repo.update_artifacts(doc_id=doc_id, artifacts=artifacts)

        # Mark as completed. The exports are done; there is no accessible PDF and
        # no score, because no tagging engine or validator has run.
        logger.info(f"Marking document {doc_id} as completed (exports only)")
        ended_at = datetime.utcnow()
        doc_repo.update_document_status(
            doc_id=doc_id,
            status="completed",
            completed_at=ended_at,
            additional_data={
                "processingEndedAt": ended_at,
                "processingDurationSeconds": round(
                    (ended_at - started_at).total_seconds(), 3
                ),
                "remediation": REMEDIATION_NOT_RUN,
                "validation": VALIDATION_NOT_RUN,
            },
        )

        logger.info(f"Successfully processed document {doc_id}")

        # Step 7: Trigger corpus preparation for LLM integration (asynchronous)
        try:
            logger.info(f"Starting corpus preparation for document {doc_id}")
            # This will run asynchronously - document structure would come from structure service
            prepare_document_corpus.delay(
                doc_id=doc_id,
                document_structure_s3_key=f"structure/{doc_id}/document_structure.json",  # Mock path
                alt_text_s3_key=None,  # Would come from alt-text service
                tenant_id=tenant_id,
            )
        except Exception as e:
            logger.warning(f"Failed to trigger corpus preparation for {doc_id}: {e}")

        return {
            "status": "completed",
            "doc_id": doc_id,
            "artifacts": artifacts,
            "remediation": REMEDIATION_NOT_RUN,
        }

    except Exception as e:
        logger.error(f"Error processing document {doc_id}: {str(e)}")

        # Update status to failed
        try:
            from services.shared.repositories.documents import get_document_repository

            doc_repo = get_document_repository()
            doc_repo.update_document_status(
                doc_id=doc_id,
                status="failed",
                error_message=str(e),
                completed_at=datetime.utcnow(),
            )
        except Exception:
            pass

        # Retry if possible
        if self.request.retries < self.max_retries:
            logger.info(
                f"Retrying document {doc_id} (attempt {self.request.retries + 1}/{self.max_retries})"
            )
            raise self.retry(exc=e, countdown=60) from e  # Retry after 1 minute

        raise


@app.task(bind=True, max_retries=2)
def prepare_document_corpus(
    self,
    doc_id: str,
    document_structure_s3_key: str,
    alt_text_s3_key: str = None,
    tenant_id: str | None = None,
):
    """Prepare document for LLM consumption, as the document's tenant."""
    with _tenant_scope(tenant_id):
        return _prepare_document_corpus(
            self, doc_id, document_structure_s3_key, alt_text_s3_key, tenant_id
        )


def _prepare_document_corpus(
    self,
    doc_id: str,
    document_structure_s3_key: str,
    alt_text_s3_key: str = None,
    tenant_id: str | None = None,
):
    """Prepare document for LLM consumption with chunking and embeddings"""
    try:
        logger.info(f"Starting corpus preparation for document {doc_id}")

        # Import required modules
        import json

        import boto3
        from services.shared.repositories.documents import get_document_repository

        # Import chunking and embeddings services
        from src.chunking_service import ChunkingService
        from src.embeddings_service import get_embeddings_service

        # Initialize services
        chunking_service = ChunkingService()
        embeddings_service = get_embeddings_service()
        doc_repo = get_document_repository()

        # Initialize S3 client for LocalStack
        s3_client = boto3.client(
            "s3",
            endpoint_url="http://localstack:4566",
            aws_access_key_id="test",
            aws_secret_access_key="test",
            region_name="us-east-1",
        )

        # Load document structure
        logger.info(f"Loading document structure from {document_structure_s3_key}")
        structure_response = s3_client.get_object(
            Bucket="pdf-derivatives", Key=document_structure_s3_key
        )
        document_structure = json.loads(structure_response["Body"].read())

        # Load alt-text data if available
        alt_text_data = None
        if alt_text_s3_key:
            try:
                alt_response = s3_client.get_object(
                    Bucket="pdf-derivatives", Key=alt_text_s3_key
                )
                alt_text_data = json.loads(alt_response["Body"].read())
                logger.info(
                    f"Loaded alt-text data with {len(alt_text_data.get('figures', []))} figures"
                )
            except Exception as e:
                logger.warning(f"Could not load alt-text data: {e}")

        # Create document corpus
        logger.info("Creating document corpus with chunking")
        document_corpus = chunking_service.create_document_corpus(
            doc_id=doc_id,
            document_structure=document_structure,
            textract_results=None,  # Could load if needed
            alt_text_data=alt_text_data,
        )

        # Generate embeddings
        logger.info("Generating embeddings for corpus")
        enhanced_corpus = embeddings_service.generate_embeddings_for_corpus(
            doc_id=doc_id, document_corpus=document_corpus
        )

        # Save corpus to S3
        corpus_s3_key = f"corpus/{doc_id}/document_corpus.json"
        s3_client.put_object(
            Bucket="pdf-derivatives",
            Key=corpus_s3_key,
            Body=json.dumps(enhanced_corpus, default=str),
            ContentType="application/json",
        )

        # Save embeddings separately for vector search
        embeddings_s3_key = None
        if enhanced_corpus.get("embeddings"):
            embeddings_s3_key = embeddings_service.save_embeddings_to_s3(
                doc_id=doc_id,
                embeddings=enhanced_corpus["embeddings"],
                bucket_name="pdf-derivatives",
            )
            logger.info(f"Saved embeddings to {embeddings_s3_key}")

        # Update document with corpus artifacts
        doc_repo.update_artifacts(
            doc_id=doc_id,
            artifacts={
                "corpus": corpus_s3_key,
                "embeddings": embeddings_s3_key,
            },
        )

        logger.info(f"Corpus preparation completed for document {doc_id}")
        return {
            "status": "completed",
            "corpus_s3_key": corpus_s3_key,
            "embeddings_s3_key": embeddings_s3_key,
            "total_chunks": enhanced_corpus.get("totalChunks", 0),
            "total_embeddings": len(enhanced_corpus.get("embeddings", [])),
        }

    except Exception as e:
        logger.error(f"Error preparing corpus for document {doc_id}: {str(e)}")

        # Retry the task if retries are available
        if self.request.retries < self.max_retries:
            logger.info(f"Retrying corpus preparation for document {doc_id}")
            raise self.retry(countdown=60, exc=e) from e

        return {"status": "failed", "error": str(e)}


def _create_mock_document_structure(all_pages_content, pdf_metadata):
    """Infer a simple document structure from extracted page content.

    This is a heuristic stand-in until the structure step feeds the HTML builder.
    """
    elements = []
    element_id = 0

    # Add title as first heading if available
    title = pdf_metadata.get("title")
    if title:
        elements.append(
            {
                "id": f"element_{element_id}",
                "type": "heading",
                "level": 1,
                "text": title,
                "page_number": 1,
                "confidence": 0.9,
            }
        )
        element_id += 1

    # Process page content
    for page_data in all_pages_content:
        page_num = page_data["page"]

        # Add text content as paragraphs. The page text is one string with blank
        # lines between paragraphs; iterating it directly yielded one element per
        # character.
        page_text = page_data.get("text") or ""
        paragraphs = [
            " ".join(line.strip() for line in block.splitlines() if line.strip())
            for block in re.split(r"\n\s*\n", page_text)
        ]
        for text_item in paragraphs:
            if text_item:
                # Simple heuristic: if text is short and all caps, treat as heading
                if len(text_item) < 100 and text_item.isupper():
                    elements.append(
                        {
                            "id": f"element_{element_id}",
                            "type": "heading",
                            "level": 2,
                            "text": text_item,
                            "page_number": page_num,
                            "confidence": 0.7,
                        }
                    )
                else:
                    elements.append(
                        {
                            "id": f"element_{element_id}",
                            "type": "paragraph",
                            "text": text_item,
                            "page_number": page_num,
                            "confidence": 0.8,
                        }
                    )
                element_id += 1

        # Add tables
        for table_idx, table in enumerate(page_data.get("tables", [])):
            elements.append(
                {
                    "id": f"element_{element_id}",
                    "type": "table",
                    "text": f"Table {table_idx + 1}",
                    "page_number": page_num,
                    "table_data": table,
                    "has_headers": True,  # Assume first row is header
                    "rows": len(table),
                    "columns": len(table[0]) if table else 0,
                    "confidence": 0.8,
                }
            )
            element_id += 1

        # Add figures
        for img_idx, _img in enumerate(page_data.get("images", [])):
            elements.append(
                {
                    "id": f"figure_{page_num}_{img_idx}",
                    "type": "figure",
                    "text": f"Figure {img_idx + 1}",
                    "page_number": page_num,
                    "confidence": 0.8,
                }
            )
            element_id += 1

    return elements
