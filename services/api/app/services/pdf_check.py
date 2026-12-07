"""Free PDF check for the marketing site's /check page.

The visitor's browser uploads the PDF straight to ``PDF_TEMP_BUCKET`` with a
presigned PUT, then asks the API to check it. The check opens the file with
``pikepdf``, records a few facts (pages, text, tags, title, language, form,
PDF/UA claim) and a cost estimate, and stores the result as JSON next to the
upload:

    <PUBLIC_PDF_CHECK_PREFIX><check_id>.pdf   the upload
    <PUBLIC_PDF_CHECK_PREFIX><check_id>.json  the result

No database is involved. Both objects should expire with a lifecycle rule on
the bucket; none exists yet (the bucket has not returned in ``infra/alchemy``).

The summary is a factual record only. Nothing here grades the file or says
whether it meets a standard: a PDF/UA claim in the metadata is reported as a
claim, and tags are reported as present, not as correct.
"""

import io
import json
import logging
import uuid
from typing import Any, Optional

import boto3
import pikepdf
from botocore.config import Config
from botocore.exceptions import BotoCoreError, ClientError

from ..config import settings

logger = logging.getLogger(__name__)

# Keep in step with CALCULATOR_RATES in apps/marketing/src/content/site.ts:
# automatedLow (per page, automated remediation) and verifiedFlagged (per page,
# automated plus human verification of flagged items).
# HTML conversion costs the same per page as PDF remediation (business plan
# section 5, decided 2026-12-07); it is shown only for documents that could be
# HTML candidates (a text layer, no form fields, 30 pages or fewer: rule
# R-HTML-01 in services/triage, which also needs the document type).
REMEDIATE_PER_PAGE = 0.60
VERIFIED_PER_PAGE = 2.50
HTML_MAX_PAGES = 30

PRESIGN_EXPIRES_SECONDS = 15 * 60

# The API role holds s3:ListBucket on the temp bucket, so a missing key is a
# 404. A 403 means credentials, KMS or policy trouble, and is reported as such
# (CheckUnavailable), never as an unknown check.
_MISSING_CODES = {"404", "NoSuchKey", "NotFound"}
# A conditional PUT of the marker fails with 412 when the key exists, and with
# 409 while another conditional write to it is in flight.
_ALREADY_CLAIMED_CODES = {
    "PreconditionFailed",
    "412",
    "ConditionalRequestConflict",
    "409",
}

_TEXT_OPERATORS = {"Tj", "TJ", "'", '"'}

UNREADABLE = (
    "We could not read this file as a PDF. Check that it opens in a PDF reader, "
    "then try again."
)
PASSWORD_PROTECTED = (
    "This PDF is password protected, so we could not read it. Remove the "
    "password and try again."
)


class CheckNotFound(Exception):
    """No upload exists for this check id."""


class CheckUnavailable(Exception):
    """S3 could not be reached or refused the request for another reason."""


def max_megabytes() -> int:
    return settings.public_pdf_check_max_bytes // (1024 * 1024)


def too_large_message() -> str:
    return f"This file is larger than {max_megabytes()} MB. Choose a smaller PDF."


def get_s3_client():
    """S3 client whose presigned URLs use the regional virtual-hosted endpoint.

    The browser PUTs straight to this host, so it is the one the marketing site's
    CSP ``connect-src`` (and the bucket's CORS rule) must allow before the check
    is turned on: ``https://<bucket>.s3.<region>.amazonaws.com``, the bucket's
    regional domain name. Neither exists yet: both wait for the upload bucket
    to return in ``infra/alchemy`` (ADR-0012). The regional endpoint is set
    explicitly because in us-east-1 botocore would otherwise sign for the
    global ``<bucket>.s3.amazonaws.com``.

    Credentials come from boto3's default chain, not from settings: on Lambda
    they are temporary role credentials, and the presigned URL must carry their
    session token, which passing the key pair explicitly would drop.
    """
    region = settings.aws_region
    return boto3.client(
        "s3",
        region_name=region,
        endpoint_url=settings.aws_endpoint_url or f"https://s3.{region}.amazonaws.com",
        config=Config(signature_version="s3v4", s3={"addressing_style": "virtual"}),
    )


def new_check_id() -> str:
    return str(uuid.uuid4())


def canonical_check_id(value: Any) -> Optional[str]:
    """The canonical UUID string for ``value``, or None when it is not a UUID."""
    if not isinstance(value, str):
        return None
    try:
        return str(uuid.UUID(value))
    except ValueError:
        return None


def upload_key(check_id: str) -> str:
    return f"{settings.public_pdf_check_prefix}{check_id}.pdf"


def result_key(check_id: str) -> str:
    return f"{settings.public_pdf_check_prefix}{check_id}.json"


def presign_upload(client, check_id: str, byte_size: int) -> str:
    """A presigned PUT for the upload, with its type and exact length signed in."""
    return client.generate_presigned_url(
        "put_object",
        Params={
            "Bucket": settings.pdf_temp_bucket,
            "Key": upload_key(check_id),
            "ContentType": "application/pdf",
            "ContentLength": byte_size,
        },
        ExpiresIn=PRESIGN_EXPIRES_SECONDS,
    )


def _error_code(exc: ClientError) -> str:
    return str(exc.response.get("Error", {}).get("Code", ""))


def _is_missing(exc: ClientError) -> bool:
    return _error_code(exc) in _MISSING_CODES


def _unavailable(exc: Exception) -> CheckUnavailable:
    code = _error_code(exc) if isinstance(exc, ClientError) else ""
    logger.error("Public PDF check S3 error: %s %s", type(exc).__name__, code)
    return CheckUnavailable()


def read_result(client, check_id: str) -> Optional[dict]:
    """The stored result, or None when the check has not run."""
    try:
        response = client.get_object(
            Bucket=settings.pdf_temp_bucket, Key=result_key(check_id)
        )
        return json.loads(response["Body"].read())
    except ClientError as exc:
        if _is_missing(exc):
            return None
        raise _unavailable(exc) from None
    except BotoCoreError as exc:
        raise _unavailable(exc) from None


def upload_size(client, check_id: str) -> int:
    """The uploaded object's size; raises CheckNotFound when there is none."""
    try:
        head = client.head_object(
            Bucket=settings.pdf_temp_bucket, Key=upload_key(check_id)
        )
    except ClientError as exc:
        if _is_missing(exc):
            raise CheckNotFound() from None
        raise _unavailable(exc) from None
    except BotoCoreError as exc:
        raise _unavailable(exc) from None
    return int(head.get("ContentLength", 0))


def get_status(client, check_id: str) -> dict:
    """The stored result, ``queued`` when only the upload exists, else CheckNotFound."""
    result = read_result(client, check_id)
    if result is not None:
        return result
    upload_size(client, check_id)
    return {"id": check_id, "status": "queued"}


def _claim(client, check_id: str) -> Optional[dict]:
    """Write the ``processing`` marker unless a result or marker already exists.

    Returns None when this call owns the run, or the stored body when another
    call got there first. The write is conditional (``If-None-Match: *``), so
    two concurrent POSTs can't both run the check.
    """
    marker = {"id": check_id, "status": "processing"}
    try:
        client.put_object(
            Bucket=settings.pdf_temp_bucket,
            Key=result_key(check_id),
            Body=json.dumps(marker).encode(),
            ContentType="application/json",
            IfNoneMatch="*",
        )
        return None
    except ClientError as exc:
        if _error_code(exc) not in _ALREADY_CLAIMED_CODES:
            raise _unavailable(exc) from None
    except BotoCoreError as exc:
        raise _unavailable(exc) from None
    return read_result(client, check_id) or marker


def run_check(client, check_id: str) -> dict:
    """Check the upload at most once and store the result; later calls return it.

    A ``processing`` marker is stored before the PDF is read. If the run never
    finishes (a Lambda timeout or an out-of-memory kill), the marker stays and
    every later call returns it, so one presigned upload buys at most one run.
    """
    stored = read_result(client, check_id)
    if stored is not None:
        return stored

    size = upload_size(client, check_id)
    claimed_by_other = _claim(client, check_id)
    if claimed_by_other is not None:
        return claimed_by_other

    if size > settings.public_pdf_check_max_bytes:
        result = _failed(check_id, too_large_message())
    else:
        try:
            body = client.get_object(
                Bucket=settings.pdf_temp_bucket, Key=upload_key(check_id)
            )["Body"].read()
        except ClientError as exc:
            if _is_missing(exc):
                raise CheckNotFound() from None
            raise _unavailable(exc) from None
        except BotoCoreError as exc:
            raise _unavailable(exc) from None
        result = check_bytes(check_id, body)

    try:
        client.put_object(
            Bucket=settings.pdf_temp_bucket,
            Key=result_key(check_id),
            Body=json.dumps(result).encode(),
            ContentType="application/json",
        )
    except (ClientError, BotoCoreError) as exc:
        raise _unavailable(exc) from None
    return result


def _failed(check_id: str, error: str) -> dict:
    return {"id": check_id, "status": "failed", "error": error}


def check_bytes(check_id: str, data: bytes) -> dict:
    """The result for one PDF's bytes: completed with a summary, or failed."""
    try:
        with pikepdf.open(io.BytesIO(data)) as pdf:
            summary = summarize(pdf)
    except pikepdf.PasswordError:
        return _failed(check_id, PASSWORD_PROTECTED)
    except Exception as exc:  # noqa: BLE001 - any parse failure is a failed check
        # Only the type is logged: messages can quote the file's contents.
        logger.info("Public PDF check could not read a file: %s", type(exc).__name__)
        return _failed(check_id, UNREADABLE)
    return {"id": check_id, "status": "completed", "summary": summary}


def summarize(pdf: pikepdf.Pdf) -> dict:
    page_count = len(pdf.pages)
    has_text_layer = _has_text_layer(pdf)
    is_form = _is_form(pdf)
    remediate = round(page_count * REMEDIATE_PER_PAGE, 2)
    html_candidate = has_text_layer and not is_form and page_count <= HTML_MAX_PAGES
    return {
        "page_count": page_count,
        "has_text_layer": has_text_layer,
        "is_tagged": _is_tagged(pdf),
        "title": _title(pdf),
        "language": _text_or_none(pdf.Root.get("/Lang")),
        "is_form": is_form,
        "claims_pdfua": _claims_pdfua(pdf),
        "estimated_cost": {
            "convert_html": remediate if html_candidate else None,
            "remediate_pdf": remediate,
            "verified": round(page_count * VERIFIED_PER_PAGE, 2),
        },
    }


def _text_or_none(value: Any) -> Optional[str]:
    if value is None:
        return None
    try:
        text = str(value).strip()
    except Exception:  # noqa: BLE001 - a value that is not text counts as unset
        return None
    return text or None


def _has_text_layer(pdf: pikepdf.Pdf) -> bool:
    """True when any page has a font resource or a text-showing operator."""
    for page in pdf.pages:
        resources = page.obj.get("/Resources")
        if isinstance(resources, pikepdf.Dictionary):
            fonts = resources.get("/Font")
            if isinstance(fonts, pikepdf.Dictionary) and len(fonts.keys()) > 0:
                return True
        try:
            instructions = pikepdf.parse_content_stream(page)
        except pikepdf.PdfError:
            continue
        for _operands, operator in instructions:
            if str(operator) in _TEXT_OPERATORS:
                return True
    return False


def _is_tagged(pdf: pikepdf.Pdf) -> bool:
    mark_info = pdf.Root.get("/MarkInfo")
    marked = isinstance(mark_info, pikepdf.Dictionary) and bool(
        mark_info.get("/Marked", False)
    )
    return marked and "/StructTreeRoot" in pdf.Root


def _metadata(pdf: pikepdf.Pdf):
    try:
        return pdf.open_metadata(set_pikepdf_as_editor=False, update_docinfo=False)
    except Exception:  # noqa: BLE001 - unreadable XMP counts as no XMP
        return None


def _xmp_value(pdf: pikepdf.Pdf, key: str) -> Optional[str]:
    meta = _metadata(pdf)
    if meta is None:
        return None
    try:
        return _text_or_none(meta.get(key))
    except Exception:  # noqa: BLE001 - unreadable XMP counts as no XMP
        return None


def _title(pdf: pikepdf.Pdf) -> Optional[str]:
    """The XMP ``dc:title``, else the document information ``/Title``."""
    xmp_title = _xmp_value(pdf, "dc:title")
    if xmp_title:
        return xmp_title
    try:
        return _text_or_none(pdf.docinfo.get("/Title"))
    except Exception:  # noqa: BLE001 - a broken Info dictionary counts as unset
        return None


def _is_form(pdf: pikepdf.Pdf) -> bool:
    acroform = pdf.Root.get("/AcroForm")
    if not isinstance(acroform, pikepdf.Dictionary):
        return False
    fields = acroform.get("/Fields")
    return isinstance(fields, pikepdf.Array) and len(fields) > 0


def _claims_pdfua(pdf: pikepdf.Pdf) -> bool:
    return _xmp_value(pdf, "{http://www.aiim.org/pdfua/ns/id/}part") is not None
