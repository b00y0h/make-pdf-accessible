"""
AI Learning Feedback API - Improves AI accuracy over time based on user corrections
"""

from datetime import datetime
from typing import Any, Optional

from fastapi import APIRouter, Depends, HTTPException, status
from pydantic import BaseModel, Field

from ..auth import User as UserInfo
from ..auth import get_current_user

router = APIRouter(prefix="/v1/feedback", tags=["ai_learning"])


class FeedbackItem(BaseModel):
    """Individual feedback item for AI improvement."""

    item_type: str = Field(
        ..., description="Type of feedback: alt_text, structure, heading_level"
    )
    item_id: str = Field(..., description="Unique identifier for the item")
    ai_prediction: str = Field(..., description="What the AI predicted/generated")
    user_correction: str = Field(..., description="User's correction/preferred value")
    confidence_score: float = Field(
        ..., ge=0.0, le=1.0, description="AI's original confidence"
    )
    feedback_quality: str = Field(
        ..., description="User rating: excellent, good, fair, poor"
    )


class DocumentFeedback(BaseModel):
    """Feedback for a complete document processing."""

    doc_id: str = Field(..., description="Document identifier")
    overall_rating: str = Field(
        ..., description="Overall processing quality: excellent, good, fair, poor"
    )
    feedback_items: list[FeedbackItem] = Field(
        default=[], description="Specific feedback items"
    )
    general_comments: Optional[str] = Field(
        None, description="General feedback comments"
    )
    processing_time_acceptable: bool = Field(
        True, description="Was processing time reasonable?"
    )


class AILearningMetrics(BaseModel):
    """AI learning progress metrics."""

    total_feedback_items: int
    improvement_areas: dict[str, dict[str, Any]]
    confidence_trends: dict[str, list[float]]
    user_satisfaction_trends: list[dict[str, Any]]


@router.post("/document/{doc_id}")
async def submit_document_feedback(
    doc_id: str,
    feedback: DocumentFeedback,
    current_user: UserInfo = Depends(get_current_user),
):
    """
    Submit feedback for AI learning and improvement.

    This endpoint collects user feedback on AI processing quality to improve
    future predictions and accuracy over time.
    """
    try:
        # Validate document access
        from services.shared.repositories.documents import get_document_repository

        doc_repo = get_document_repository()

        document = doc_repo.get_document(doc_id)
        if not document:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND, detail="Document not found"
            )

        # Check ownership (user can only give feedback on their docs unless admin)
        if document.get("ownerId") != current_user.sub and current_user.role != "admin":
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN, detail="Access denied"
            )

        # Store feedback for AI learning
        feedback_data = {
            "feedbackId": f"feedback_{doc_id}_{int(datetime.utcnow().timestamp())}",
            "docId": doc_id,
            "userId": current_user.sub,
            "submittedAt": datetime.utcnow(),
            "overallRating": feedback.overall_rating,
            "feedbackItems": [item.dict() for item in feedback.feedback_items],
            "generalComments": feedback.general_comments,
            "processingTimeAcceptable": feedback.processing_time_acceptable,
            "documentMetadata": {
                "title": document.get("metadata", {}).get("title"),
                "pageCount": document.get("metadata", {}).get("pageCount"),
                "fileSize": document.get("metadata", {}).get("originalSize"),
            },
        }

        # Store in feedback collection for ML training
        from services.shared.repositories.records import RecordStore

        feedback_id = RecordStore("ai_feedback").insert(feedback_data)

        # Analyze feedback patterns for immediate improvements
        improvement_suggestions = await _analyze_feedback_patterns(
            feedback.feedback_items, doc_id
        )

        # Update AI confidence calibration based on feedback
        await _update_confidence_calibration(feedback.feedback_items, current_user.sub)

        return {
            "success": True,
            "feedback_id": feedback_id,
            "message": "Feedback submitted successfully for AI learning",
            "immediate_improvements": improvement_suggestions,
            "ai_learning_impact": {
                "confidence_adjustments": len(feedback.feedback_items),
                "training_data_points": 1,
                "user_satisfaction_recorded": True,
            },
        }

    except HTTPException:
        raise
    except Exception as e:
        import logging

        logger = logging.getLogger(__name__)
        logger.error(f"Failed to submit feedback: {e}")
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="Failed to submit feedback",
        ) from e


@router.get("/metrics", response_model=AILearningMetrics)
async def get_ai_learning_metrics(current_user: UserInfo = Depends(get_current_user)):
    """
    Get AI learning progress metrics.

    Shows how the AI is improving over time based on user feedback.
    Requires authentication to view metrics.
    """
    try:
        from collections import defaultdict

        from services.shared.repositories.records import RecordStore

        feedback_docs = RecordStore("ai_feedback").find(limit=10000)
        total_feedback = len(feedback_docs)

        # Improvement by feedback item type
        by_type: dict = defaultdict(lambda: {"conf": [], "good": []})
        for doc in feedback_docs:
            good = doc.get("overallRating") in ("excellent", "good")
            for item in doc.get("feedbackItems", []):
                bucket = by_type[item.get("item_type")]
                if item.get("confidence_score") is not None:
                    bucket["conf"].append(item["confidence_score"])
                bucket["good"].append(1 if good else 0)

        improvement_areas = {}
        for item_type, bucket in by_type.items():
            rate = sum(bucket["good"]) / len(bucket["good"]) if bucket["good"] else 0
            improvement_areas[item_type] = {
                "average_confidence": (
                    sum(bucket["conf"]) / len(bucket["conf"])
                    if bucket["conf"]
                    else None
                ),
                "feedback_count": len(bucket["good"]),
                "improvement_rate": rate,
                "trend": "improving" if rate > 0.7 else "needs_attention",
            }

        # Satisfaction by day
        by_day: dict = defaultdict(
            lambda: {"excellent": 0, "good": 0, "fair": 0, "poor": 0, "total": 0}
        )
        for doc in feedback_docs:
            day = str(doc.get("submittedAt", ""))[:10]
            rating = doc.get("overallRating")
            if rating in ("excellent", "good", "fair", "poor"):
                by_day[day][rating] += 1
            by_day[day]["total"] += 1

        satisfaction_trends = []
        for day in sorted(by_day):
            result = by_day[day]
            satisfaction_trends.append(
                {
                    "date": day,
                    "ratings": {
                        "excellent": result["excellent"],
                        "good": result["good"],
                        "fair": result["fair"],
                        "poor": result["poor"],
                    },
                    "total_feedback": result["total"],
                    "satisfaction_score": (
                        (
                            result["excellent"] * 4
                            + result["good"] * 3
                            + result["fair"] * 2
                            + result["poor"] * 1
                        )
                        / (result["total"] * 4)
                        if result["total"] > 0
                        else 0
                    ),
                }
            )

        return AILearningMetrics(
            total_feedback_items=total_feedback,
            improvement_areas=improvement_areas,
            confidence_trends={},  # Would calculate confidence trends over time
            user_satisfaction_trends=satisfaction_trends,
        )

    except Exception as e:
        import logging

        logger = logging.getLogger(__name__)
        logger.error(f"Failed to get AI learning metrics: {e}")
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="Failed to retrieve AI learning metrics",
        ) from e


async def _analyze_feedback_patterns(
    feedback_items: list[FeedbackItem], doc_id: str
) -> list[str]:
    """Analyze feedback patterns to generate immediate improvement suggestions."""

    suggestions = []

    # Analyze alt-text feedback
    alt_text_feedback = [
        item for item in feedback_items if item.item_type == "alt_text"
    ]
    if alt_text_feedback:
        low_confidence_count = len(
            [item for item in alt_text_feedback if item.confidence_score < 0.7]
        )
        if low_confidence_count > 0:
            suggestions.append(
                f"Consider lowering confidence threshold for alt-text generation ({low_confidence_count} items had low confidence)"
            )

    # Analyze structure feedback
    structure_feedback = [
        item for item in feedback_items if item.item_type == "structure"
    ]
    if structure_feedback:
        heading_issues = len(
            [
                item
                for item in structure_feedback
                if "heading" in item.ai_prediction.lower()
            ]
        )
        if heading_issues > 0:
            suggestions.append(
                f"Heading detection needs improvement ({heading_issues} heading-related corrections)"
            )

    return suggestions


async def _update_confidence_calibration(
    feedback_items: list[FeedbackItem], user_id: str
):
    """Update AI confidence calibration based on user feedback."""

    try:
        from services.shared.repositories.records import RecordStore

        calibration = RecordStore("ai_calibration")

        # Store calibration data for each feedback item
        for item in feedback_items:
            calibration_data = {
                "userId": user_id,
                "itemType": item.item_type,
                "originalConfidence": item.confidence_score,
                "userAcceptance": item.feedback_quality in ["excellent", "good"],
                "correctionMagnitude": (
                    len(item.user_correction) - len(item.ai_prediction)
                    if item.ai_prediction
                    else 0
                ),
                "timestamp": datetime.utcnow(),
                "itemId": item.item_id,
            }

            calibration.insert(calibration_data)

        # Calculate updated confidence thresholds (simplified)
        # In production, would use more sophisticated ML algorithms

    except Exception as e:
        import logging

        logger = logging.getLogger(__name__)
        logger.warning(f"Failed to update confidence calibration: {e}")


@router.get("/suggestions/{doc_id}")
async def get_improvement_suggestions(
    doc_id: str, current_user: UserInfo = Depends(get_current_user)
):
    """
    Get AI improvement suggestions for a specific document.
    """
    try:
        from services.shared.repositories.records import RecordStore

        # Feedback history for this document, oldest first
        feedback_history = RecordStore("ai_feedback").find({"docId": doc_id})[::-1]

        suggestions = []

        if feedback_history:
            # Analyze patterns from feedback
            all_items = []
            for feedback_doc in feedback_history:
                all_items.extend(feedback_doc.get("feedbackItems", []))

            # Generate suggestions based on patterns
            suggestions = await _analyze_feedback_patterns(all_items, doc_id)
        else:
            suggestions = [
                "No feedback available yet for this document",
                "Submit feedback to help improve AI accuracy",
                "High-quality feedback helps train better models",
            ]

        return {
            "doc_id": doc_id,
            "suggestions": suggestions,
            "feedback_count": len(feedback_history),
            "last_feedback": (
                feedback_history[-1]["submittedAt"] if feedback_history else None
            ),
        }

    except Exception as e:
        import logging

        logger = logging.getLogger(__name__)
        logger.error(f"Failed to get improvement suggestions: {e}")
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="Failed to retrieve improvement suggestions",
        ) from e
