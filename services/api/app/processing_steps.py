"""The steps the worker runs today, as shown in the upload progress UI.

These describe the Celery worker as it is: it extracts text, tables and images
and builds exports. It does not tag the PDF, generate alt text, change colours or
validate conformance, so no step claims to.
"""

from typing import Any

PROCESSING_STEPS: list[dict[str, Any]] = [
    {
        "step": 0,
        "title": "Document Upload",
        "description": "Securely uploading your PDF document...",
    },
    {
        "step": 1,
        "title": "File Validation",
        "description": "Checking the file type and size...",
    },
    {
        "step": 2,
        "title": "Text Extraction",
        "description": "Extracting text and tables from each page...",
    },
    {
        "step": 3,
        "title": "Image Detection",
        "description": "Finding images on each page...",
    },
    {
        "step": 4,
        "title": "HTML Export",
        "description": "Building HTML from the extracted content...",
    },
    {
        "step": 5,
        "title": "Text Export",
        "description": "Writing plain text in reading order...",
    },
    {
        "step": 6,
        "title": "CSV Export",
        "description": "Writing extracted lines and metadata to CSV...",
    },
    {
        "step": 7,
        "title": "Preview",
        "description": "Rendering the first page...",
    },
    {
        "step": 8,
        "title": "Extraction Report",
        "description": "Recording what was extracted...",
    },
    {
        "step": 9,
        "title": "Saving Exports",
        "description": "Saving your exports...",
    },
    {
        "step": 10,
        "title": "Exports Ready",
        "description": "Your exports are ready. An accessible PDF is not produced yet.",
    },
]


def processing_steps_response() -> dict[str, Any]:
    return {
        "steps": PROCESSING_STEPS,
        "accessible_pdf": "not available: no tagging engine is configured",
    }
