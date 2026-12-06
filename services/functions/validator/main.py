import logging
import os
import sys
from typing import Any

from fastapi import Depends, FastAPI, HTTPException, status

# Add shared services to path
sys.path.append(os.path.join(os.path.dirname(__file__), "../../shared"))

from auth import UserInfo, get_admin_user, get_current_user, require_admin
from quota_enforcement import validator_quota_enforcer
from timeout_enforcement import check_timeouts, get_timeout_stats

logger = logging.getLogger(__name__)

app = FastAPI(
    title="PDF Validator Service",
    description="Microservice for PDF validation functionality",
    version="1.0.0",
)


@app.get("/")
def read_root():
    return {"message": "PDF validator service is running"}


@app.get("/health")
def health_check():
    return {"status": "healthy"}


# No PDF validator is wired into this service yet (Remediation Pipeline Spec 4
# adds veraPDF and the evidence pack). The heuristic service that used to score
# the app's own JSON, never the produced PDF, was removed; these endpoints now
# say plainly that validation is unavailable instead of returning a score.
VALIDATOR_NOT_CONFIGURED = {
    "error_code": "VALIDATOR_NOT_CONFIGURED",
    "message": "PDF validation is not available: no validator is configured",
}


@app.post("/validate")
async def validate_document(
    document_data: dict[str, Any], current_user: UserInfo = Depends(get_current_user)
) -> dict[str, Any]:
    """
    Validate a PDF document
    Requires authentication
    """
    raise HTTPException(
        status_code=status.HTTP_501_NOT_IMPLEMENTED, detail=VALIDATOR_NOT_CONFIGURED
    )


@app.get("/validate/{doc_id}/status")
def get_validation_status(
    doc_id: str, current_user: UserInfo = Depends(get_current_user)
) -> dict[str, Any]:
    """
    Get validation status for a document
    Requires authentication
    """
    return {
        "doc_id": doc_id,
        "status": "skipped",
        "reason": "validator not configured",
    }


@app.get("/validate/{doc_id}/report")
def get_validation_report(
    doc_id: str, current_user: UserInfo = Depends(get_current_user)
) -> dict[str, Any]:
    """
    Get detailed validation report for a document
    Requires authentication
    """
    raise HTTPException(
        status_code=status.HTTP_404_NOT_FOUND,
        detail={
            "error_code": "NO_VALIDATION_REPORT",
            "message": f"No validation report exists for document {doc_id}",
        },
    )


@app.delete("/validate/{doc_id}")
def delete_validation_data(
    doc_id: str, current_user: UserInfo = Depends(require_admin)
) -> dict[str, Any]:
    """
    Delete validation data for a document
    Requires admin role
    """
    raise HTTPException(
        status_code=status.HTTP_501_NOT_IMPLEMENTED, detail=VALIDATOR_NOT_CONFIGURED
    )


@app.get("/quota/status")
async def get_quota_status(
    current_user: UserInfo = Depends(get_current_user),
) -> dict[str, Any]:
    """
    Get quota status for the current user's organization
    """
    if not current_user.org_id:
        return {
            "available": False,
            "reason": "User not associated with an organization",
        }

    if validator_quota_enforcer:
        all_status = await validator_quota_enforcer.get_all_quota_status(
            current_user.org_id
        )
        return {
            "available": True,
            "org_id": current_user.org_id,
            "quotas": {
                quota_type: {
                    "current_usage": status.current_usage,
                    "limit": status.limit,
                    "remaining": status.remaining,
                    "percentage_used": status.percentage_used,
                    "is_exceeded": status.is_exceeded,
                }
                for quota_type, status in all_status.items()
            },
        }
    else:
        return {"available": False, "reason": "Quota enforcement not available"}


@app.get("/timeout/check")
async def check_job_timeouts(
    current_user: UserInfo = Depends(require_admin),
) -> dict[str, Any]:
    """
    Check for job timeouts and return timeout events
    Admin only endpoint
    """
    try:
        timeout_events = await check_timeouts()

        return {
            "timeout_events_found": len(timeout_events),
            "events": [
                {
                    "job_id": event.job_id,
                    "timeout_reason": event.timeout_reason.value,
                    "execution_duration": event.execution_duration,
                    "step": event.step,
                    "doc_id": event.doc_id,
                    "timeout_at": event.timeout_at.isoformat(),
                    "retry_count": event.retry_count,
                }
                for event in timeout_events
            ],
            "checked_by": current_user.sub,
        }

    except Exception as e:
        return {"available": False, "error": str(e)}


@app.get("/timeout/stats")
async def get_timeout_statistics(
    days: int = 7, current_user: UserInfo = Depends(require_admin)
) -> dict[str, Any]:
    """
    Get timeout statistics for the specified period
    Admin only endpoint
    """
    try:
        stats = await get_timeout_stats(days)
        stats["requested_by"] = current_user.sub
        return stats

    except Exception as e:
        return {"available": False, "error": str(e), "requested_by": current_user.sub}


@app.get("/admin/stats")
async def get_validation_stats(
    current_user: UserInfo = Depends(get_admin_user),
) -> dict[str, Any]:
    """
    Get validation statistics
    Admin only endpoint
    """
    # No validations run until a validator is configured, so there are no
    # counts or scores to report.
    stats: dict[str, Any] = {
        "validator_configured": False,
        "admin_user": current_user.sub,
    }

    # Add quota overview for admin
    if validator_quota_enforcer:
        # Get quota statistics across all organizations
        # This would require additional implementation in the quota system
        stats["quota_overview"] = {
            "organizations_monitored": "Available in quota system",
            "quota_violations_today": "Available in quota system",
            "average_quota_usage": "Available in quota system",
        }

    # Add timeout statistics
    try:
        timeout_stats = await get_timeout_stats(1)  # Last 24 hours
        stats["timeout_overview"] = {
            "total_timeouts_24h": timeout_stats.get("total_timeouts", 0),
            "timeout_rate_24h": timeout_stats.get("timeout_rate", 0),
            "monitoring_active": timeout_stats.get("monitoring_active", False),
        }
    except Exception as e:
        stats["timeout_overview"] = {"error": f"Failed to get timeout stats: {str(e)}"}

    return stats
