import os
from typing import Any

from aws_lambda_powertools import Logger, Metrics, Tracer
from aws_lambda_powertools.utilities.typing import LambdaContext

logger = Logger(service="pdf-alt-text")
tracer = Tracer(service="pdf-alt-text")
metrics = Metrics(namespace="PDF-Accessibility", service="pdf-alt-text")


@tracer.capture_lambda_handler
@metrics.log_metrics(capture_cold_start_metric=True)
def lambda_handler(event: dict[str, Any], context: LambdaContext) -> dict[str, Any]:
    """Generate alt text for figures.

    No alt text model is wired yet (Remediation Pipeline Spec 6 adds Bedrock with
    confidence and review items). This step used to store three invented figure
    descriptions for every document; until ``BEDROCK_MODEL_ALT_TEXT`` is set it is
    skipped and writes nothing.
    """
    doc_id = event.get("docId") or event.get("doc_id")
    model = os.environ.get("BEDROCK_MODEL_ALT_TEXT")

    if not model:
        logger.info(f"No alt text model configured; skipping document {doc_id}")
        return {
            "doc_id": doc_id,
            "status": "skipped",
            "reason": "alt text model not configured",
            "figures_processed": 0,
        }

    logger.error(f"Alt text model {model!r} is set but not wired here")
    return {
        "doc_id": doc_id,
        "status": "failed",
        "error_code": "ALT_TEXT_NOT_IMPLEMENTED",
        "error_message": f"Alt text model {model!r} has no integration here",
    }
