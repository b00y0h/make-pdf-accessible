"""Figure alt text with versions, one JSON record per document in
``api_records`` (collection ``alt_text``). Interim until the review queue
(``review_items``, Pipeline Spec P3) replaces it."""

from __future__ import annotations

import logging
from datetime import datetime, timezone
from typing import Any

from .records import RecordStore

logger = logging.getLogger(__name__)


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


def _figure(doc: dict[str, Any], figure_id: str) -> dict[str, Any] | None:
    for figure in doc.get("figures", []):
        if figure.get("figure_id") == figure_id:
            return figure
    return None


def _next_version(figure: dict[str, Any]) -> int:
    return max([v.get("version", 0) for v in figure.get("versions", [])] or [0]) + 1


def _recount(doc: dict[str, Any]) -> None:
    statuses = [f.get("status") for f in doc.get("figures", [])]
    doc["total_figures"] = len(statuses)
    doc["pending_review"] = statuses.count("needs_review")
    doc["approved"] = statuses.count("approved")
    doc["edited"] = statuses.count("edited")


class AltTextRepository:
    def __init__(self) -> None:
        self.store = RecordStore("alt_text")

    def get_document_alt_text(self, doc_id: str) -> dict[str, Any] | None:
        try:
            return self.store.get(str(doc_id))
        except Exception as e:
            logger.error(f"Error getting alt text for document {doc_id}: {e}")
            return None

    def _save(self, doc_id: str, doc: dict[str, Any]) -> None:
        _recount(doc)
        self.store.put(str(doc_id), doc)

    def create_document_alt_text(
        self, doc_id: str, figures_data: list[dict[str, Any]]
    ) -> dict[str, Any]:
        now = _now()
        figures = []
        for data in figures_data:
            ai_text = data.get("alt_text", "")
            figures.append(
                {
                    "figure_id": data.get("figure_id"),
                    "status": "needs_review" if ai_text else "pending",
                    "current_version": 1,
                    "ai_text": ai_text,
                    "approved_text": None,
                    "confidence": data.get("confidence"),
                    "generation_method": data.get("generation_method"),
                    "versions": [
                        {
                            "version": 1,
                            "text": ai_text,
                            "editor_id": "system",
                            "editor_name": "AI System",
                            "timestamp": now,
                            "comment": "AI generated "
                            f"({data.get('generation_method', 'unknown')})",
                            "is_ai_generated": True,
                            "confidence": data.get("confidence"),
                        }
                    ],
                    "context": data.get("context", {}),
                    "bounding_box": data.get("bounding_box"),
                    "page_number": data.get("page_number"),
                }
            )
        doc = {"docId": str(doc_id), "figures": figures, "created_at": now}
        self._save(doc_id, doc)
        return self.get_document_alt_text(doc_id) or doc

    def _add_version(
        self,
        figure: dict[str, Any],
        text_value: str | None,
        editor_id: str,
        editor_name: str | None,
        comment: str | None,
    ) -> int:
        version = _next_version(figure)
        figure.setdefault("versions", []).append(
            {
                "version": version,
                "text": text_value,
                "editor_id": editor_id,
                "editor_name": editor_name or editor_id,
                "timestamp": _now(),
                "comment": comment,
                "is_ai_generated": False,
                "confidence": None,
            }
        )
        figure["current_version"] = version
        return version

    def edit_figure_alt_text(
        self,
        doc_id: str,
        figure_id: str,
        new_text: str,
        editor_id: str,
        editor_name: str | None = None,
        comment: str | None = None,
    ) -> bool:
        doc = self.get_document_alt_text(doc_id)
        figure = _figure(doc, figure_id) if doc else None
        if doc is None or figure is None:
            return False
        self._add_version(figure, new_text, editor_id, editor_name, comment)
        figure["status"] = "edited"
        self._save(doc_id, doc)
        return True

    def update_figure_status(
        self,
        doc_id: str,
        figure_id: str,
        status: str,
        editor_id: str,
        editor_name: str | None = None,
        comment: str | None = None,
    ) -> bool:
        doc = self.get_document_alt_text(doc_id)
        figure = _figure(doc, figure_id) if doc else None
        if doc is None or figure is None:
            return False
        if status == "approved":
            current = figure.get("current_version", 1)
            current_text = next(
                (
                    v.get("text")
                    for v in figure.get("versions", [])
                    if v.get("version") == current
                ),
                None,
            )
            if current_text:
                figure["approved_text"] = current_text
            if comment:
                self._add_version(
                    figure, current_text, editor_id, editor_name, f"Approved: {comment}"
                )
        figure["status"] = status
        self._save(doc_id, doc)
        return True

    def bulk_update_status(
        self,
        doc_id: str,
        figure_ids: list[str],
        status: str,
        editor_id: str,
        editor_name: str | None = None,
        comment: str | None = None,
    ) -> int:
        return sum(
            1
            for figure_id in figure_ids
            if self.update_figure_status(
                doc_id, figure_id, status, editor_id, editor_name, comment
            )
        )

    def get_figure_history(self, doc_id: str, figure_id: str) -> dict[str, Any] | None:
        doc = self.get_document_alt_text(doc_id)
        figure = _figure(doc, figure_id) if doc else None
        if figure is None:
            return None
        return {
            "figure_id": figure_id,
            "versions": sorted(
                figure.get("versions", []), key=lambda v: v.get("version", 0)
            ),
            "current_version": figure.get("current_version", 1),
            "status": figure.get("status", "pending"),
        }

    def revert_to_version(
        self,
        doc_id: str,
        figure_id: str,
        version: int,
        editor_id: str,
        editor_name: str | None = None,
    ) -> bool:
        doc = self.get_document_alt_text(doc_id)
        figure = _figure(doc, figure_id) if doc else None
        if doc is None or figure is None:
            return False
        target = next(
            (
                v.get("text")
                for v in figure.get("versions", [])
                if v.get("version") == version
            ),
            None,
        )
        if target is None:
            return False
        self._add_version(
            figure, target, editor_id, editor_name, f"Reverted to version {version}"
        )
        figure["status"] = "edited"
        self._save(doc_id, doc)
        return True

    def delete_document_alt_text(self, doc_id: str) -> bool:
        return self.store.delete(str(doc_id))

    def get_documents_needing_review(self, limit: int = 50) -> list[dict[str, Any]]:
        docs = [
            d for d in self.store.find(limit=1000) if d.get("pending_review", 0) > 0
        ]
        docs.sort(key=lambda d: str(d.get("updated_at")), reverse=True)
        return docs[:limit]


_repository: AltTextRepository | None = None


def get_alt_text_repository() -> AltTextRepository:
    global _repository
    if _repository is None:
        _repository = AltTextRepository()
    return _repository
