"""The worker publishes only what it produced (Remediation Pipeline Spec 1).

No tagging engine or validator is wired yet, so a run must yield the exports
(HTML, text, CSV, extraction report and a rendered preview) and no accessible PDF,
score or conformance claim.
"""

import io
import json
import os
import re
import sys
import types
from pathlib import Path
from unittest import mock

import pytest

WORKER_DIR = Path(__file__).resolve().parents[1]
REPO_ROOT = WORKER_DIR.parents[1]


class _MemoryS3:
    def __init__(self, objects):
        self.objects = dict(objects)

    def get_object(self, Bucket, Key):  # noqa: N803 - boto3 argument names
        return {"Body": io.BytesIO(self.objects[Key])}

    def put_object(self, Bucket, Key, Body, ContentType):  # noqa: N803
        self.objects[Key] = Body


class _RecordingRepo:
    def __init__(self):
        self.calls = []

    def __getattr__(self, name):
        def record(**kwargs):
            self.calls.append((name, kwargs))
            return True

        return record


def _sample_pdf() -> bytes:
    pymupdf = pytest.importorskip("pymupdf")
    doc = pymupdf.open()
    page = doc.new_page()
    page.insert_text((72, 72), "Quarterly report")
    page.insert_text((72, 100), "Revenue grew in every region.")
    data = doc.tobytes()
    doc.close()
    return data


@pytest.fixture
def worker_module(monkeypatch):
    pytest.importorskip("pdfplumber")
    monkeypatch.syspath_prepend(str(WORKER_DIR))
    monkeypatch.syspath_prepend(str(REPO_ROOT))
    repo = _RecordingRepo()
    mongo = types.ModuleType("services.shared.repositories.documents")
    mongo.get_document_repository = lambda: repo
    monkeypatch.setitem(sys.modules, "services.shared.repositories.documents", mongo)
    sys.modules.pop("worker", None)
    import worker

    return worker, repo


def test_run_publishes_exports_and_no_accessible_pdf_or_score(worker_module):
    worker, repo = worker_module
    s3 = _MemoryS3({"incoming/sample.pdf": _sample_pdf()})

    with (
        mock.patch("boto3.client", return_value=s3),
        mock.patch.object(worker.prepare_document_corpus, "delay"),
    ):
        result = worker.process_pdf.run("doc-1", "incoming/sample.pdf", "user-1")

    assert result["status"] == "completed"
    assert set(result["artifacts"]) == {"html", "text", "csv", "analysis", "preview"}
    assert "scores" not in result
    assert not any(key.startswith("accessible/") for key in s3.objects)

    called = [name for name, _ in repo.calls]
    assert "update_scores" not in called
    final = [kw for name, kw in repo.calls if name == "update_document_status"][-1]
    assert final["status"] == "completed"
    assert final["additional_data"]["remediation"]["reason"] == "ENGINE_NOT_CONFIGURED"

    preview = s3.objects["previews/doc-1/preview.png"]
    assert preview.startswith(b"\x89PNG")

    report = json.loads(s3.objects["reports/doc-1/analysis.json"])
    assert report["pages"] == 1
    assert report["extraction"]["text_characters"] > 0
    for claim in ("accessibility_score", "scores", "wcag_compliance", "improvements"):
        assert claim not in report

    csv = s3.objects["exports/doc-1/data.csv"].decode()
    assert "Accessibility_Score" not in csv
    text = s3.objects["exports/doc-1/document.txt"].decode()
    assert "Quarterly report" in text
    assert "processed for screen reader accessibility" not in text

    html = s3.objects["exports/doc-1/document.html"].decode()
    assert "Revenue grew in every region." in html
    assert "pdf-ua-compliant" not in html
    assert "WCAG 2.1 AA" not in html


def test_unreadable_pdf_fails_instead_of_publishing_placeholders(worker_module):
    worker, repo = worker_module
    s3 = _MemoryS3({})  # the original is missing

    with (
        mock.patch("boto3.client", return_value=s3),
        mock.patch.object(worker.process_pdf, "max_retries", 0),
    ):
        with pytest.raises(KeyError):
            worker.process_pdf.run("doc-2", "incoming/missing.pdf", "user-1")

    assert s3.objects == {}
    statuses = [
        kw["status"] for name, kw in repo.calls if name == "update_document_status"
    ]
    assert statuses[-1] == "failed"


def test_no_literal_scores_in_services():
    """Acceptance 1: no hard-coded overall score remains in the services."""
    pattern = re.compile(r"[\"']overall[\"']\s*:\s*\d")
    offenders = []
    for root, _dirs, files in os.walk(REPO_ROOT / "services"):
        if "node_modules" in root or "/tests" in root:
            continue
        for name in files:
            if name.endswith(".py"):
                path = Path(root) / name
                if pattern.search(path.read_text(errors="ignore")):
                    offenders.append(str(path.relative_to(REPO_ROOT)))
    assert offenders == []
