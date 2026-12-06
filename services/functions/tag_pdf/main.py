import os
from typing import Any

from aws_lambda_powertools import Logger, Metrics, Tracer
from aws_lambda_powertools.utilities.typing import LambdaContext

logger = Logger(service="pdf-tagger")
tracer = Tracer(service="pdf-tagger")
metrics = Metrics(namespace="PDF-Accessibility", service="pdf-tagger")


@tracer.capture_lambda_handler
@metrics.log_metrics(capture_cold_start_metric=True)
def lambda_handler(event: dict[str, Any], context: LambdaContext) -> dict[str, Any]:
    """Tag a PDF through the configured remediation engine.

    No tagging engine is wired yet (Remediation Pipeline Spec 3 adds PDFix behind
    the engine adapter). Until ``ENGINE_DEFAULT`` names one, this step reports a
    structured failure instead of claiming tags it did not apply.
    """
    doc_id = event.get("docId") or event.get("doc_id")
    engine = os.environ.get("ENGINE_DEFAULT")

    if not engine:
        logger.warning(f"No tagging engine configured; not tagging document {doc_id}")
        return {
            "doc_id": doc_id,
            "status": "failed",
            "error_code": "ENGINE_NOT_CONFIGURED",
            "error_message": "No tagging engine is configured (ENGINE_DEFAULT unset)",
        }

    logger.error(f"Tagging engine {engine!r} is set but no adapter is wired here")
    return {
        "doc_id": doc_id,
        "status": "failed",
        "error_code": "ENGINE_NOT_IMPLEMENTED",
        "error_message": f"Engine {engine!r} has no adapter in this function",
    }
