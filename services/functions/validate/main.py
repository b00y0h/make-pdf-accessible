import os
from typing import Any

from aws_lambda_powertools import Logger, Metrics, Tracer
from aws_lambda_powertools.utilities.typing import LambdaContext

logger = Logger(service="pdf-validator")
tracer = Tracer(service="pdf-validator")
metrics = Metrics(namespace="PDF-Accessibility", service="pdf-validator")


@tracer.capture_lambda_handler
@metrics.log_metrics(capture_cold_start_metric=True)
def lambda_handler(event: dict[str, Any], context: LambdaContext) -> dict[str, Any]:
    """Validate a remediated PDF.

    No validator is wired yet (Remediation Pipeline Spec 4 adds veraPDF). Until
    ``VALIDATOR_DEFAULT`` names one, this step is skipped and returns no score,
    issues or compliance claim.
    """
    doc_id = event.get("docId") or event.get("doc_id")
    validator = os.environ.get("VALIDATOR_DEFAULT")

    if not validator:
        logger.info(f"No validator configured; skipping validation of {doc_id}")
        return {
            "doc_id": doc_id,
            "status": "skipped",
            "reason": "validator not configured",
        }

    logger.error(f"Validator {validator!r} is set but not wired here")
    return {
        "doc_id": doc_id,
        "status": "failed",
        "error_code": "VALIDATOR_NOT_IMPLEMENTED",
        "error_message": f"Validator {validator!r} has no integration here",
    }
