"""
Tenant quota management system
"""

from dataclasses import asdict, dataclass
from datetime import datetime
from enum import Enum

from aws_lambda_powertools import Logger
from fastapi import HTTPException, status

logger = Logger()


class QuotaType(str, Enum):
    """Types of quotas that can be enforced"""

    PROCESSING_MONTHLY = "processing_monthly"
    STORAGE_TOTAL = "storage_total"
    API_CALLS_MONTHLY = "api_calls_monthly"
    CONCURRENT_JOBS = "concurrent_jobs"


@dataclass
class QuotaLimit:
    """Quota limit definition"""

    quota_type: QuotaType
    limit: int  # Limit value (documents, bytes, calls, etc.)
    period: str = "monthly"  # monthly, daily, total
    name: str = ""
    description: str = ""

    def to_dict(self) -> dict:
        return asdict(self)

    @classmethod
    def from_dict(cls, data: dict) -> "QuotaLimit":
        return cls(**data)


@dataclass
class QuotaUsage:
    """Current quota usage"""

    org_id: str
    quota_type: QuotaType
    current_usage: int
    period_start: datetime
    period_end: datetime
    last_updated: datetime

    def to_dict(self) -> dict:
        data = asdict(self)
        # Convert datetime objects to ISO strings for JSON
        for key in ["period_start", "period_end", "last_updated"]:
            if isinstance(data[key], datetime):
                data[key] = data[key].isoformat()
        return data

    @classmethod
    def from_dict(cls, data: dict) -> "QuotaUsage":
        # Convert ISO strings back to datetime objects
        for key in ["period_start", "period_end", "last_updated"]:
            if isinstance(data[key], str):
                data[key] = datetime.fromisoformat(data[key])
        return cls(**data)


class QuotaService:
    """Service for managing tenant quotas"""

    def __init__(self):
        # Default quota limits for new tenants
        self.default_quotas = {
            QuotaType.PROCESSING_MONTHLY: QuotaLimit(
                quota_type=QuotaType.PROCESSING_MONTHLY,
                limit=100,  # 100 documents per month
                period="monthly",
                name="Monthly Document Processing",
                description="Maximum number of documents that can be processed per month",
            ),
            QuotaType.STORAGE_TOTAL: QuotaLimit(
                quota_type=QuotaType.STORAGE_TOTAL,
                limit=5 * 1024 * 1024 * 1024,  # 5GB
                period="total",
                name="Total Storage",
                description="Maximum total storage for all files",
            ),
            QuotaType.API_CALLS_MONTHLY: QuotaLimit(
                quota_type=QuotaType.API_CALLS_MONTHLY,
                limit=10000,  # 10k API calls per month
                period="monthly",
                name="Monthly API Calls",
                description="Maximum number of API calls per month",
            ),
            QuotaType.CONCURRENT_JOBS: QuotaLimit(
                quota_type=QuotaType.CONCURRENT_JOBS,
                limit=5,  # 5 concurrent jobs
                period="concurrent",
                name="Concurrent Jobs",
                description="Maximum number of concurrent processing jobs",
            ),
        }

    async def initialize_tenant_quotas(self, org_id: str) -> bool:
        """Limits are the defaults until plan limits exist (Enterprise Spec 4)."""
        return True

    async def get_quota_limits(self, org_id: str) -> dict[QuotaType, QuotaLimit]:
        """The default limits; per-plan limits arrive with Enterprise Spec 4."""
        return self.default_quotas.copy()

    async def get_current_usage(self, org_id: str, quota_type: QuotaType) -> int:
        """Usage for the current tenant, derived from its documents.

        ``org_id`` is kept for callers; the tenant in the request context is
        what counts. API calls are not metered yet (Spec 4).
        """
        from sqlalchemy import text

        from services.shared.tenancy import current_tenant_or_none, tenant_tx

        if current_tenant_or_none() is None:
            return 0
        queries = {
            QuotaType.PROCESSING_MONTHLY: (
                "SELECT count(*) FROM documents"
                " WHERE created_at >= date_trunc('month', now())"
            ),
            QuotaType.STORAGE_TOTAL: (
                "SELECT coalesce(sum(byte_size), 0) FROM documents"
            ),
            QuotaType.CONCURRENT_JOBS: (
                "SELECT count(*) FROM documents"
                " WHERE status IN ('queued', 'processing')"
            ),
        }
        sql = queries.get(quota_type)
        if sql is None:
            return 0
        try:
            with tenant_tx() as conn:
                return int(conn.execute(text(sql)).scalar_one())
        except Exception as e:
            logger.error(f"Error getting current usage for {quota_type}: {e}")
            return 0

    async def check_quota_limit(
        self, org_id: str, quota_type: QuotaType, additional_usage: int = 1
    ) -> bool:
        """Check if adding usage would exceed quota limit"""
        try:
            limits = await self.get_quota_limits(org_id)
            current_usage = await self.get_current_usage(org_id, quota_type)

            if quota_type not in limits:
                logger.warning(f"No quota limit found for {org_id}, {quota_type}")
                return True  # Allow if no limit set

            limit = limits[quota_type].limit
            would_exceed = (current_usage + additional_usage) > limit

            if would_exceed:
                logger.warning(
                    f"Quota would be exceeded for {org_id}, {quota_type}: "
                    f"{current_usage + additional_usage} > {limit}"
                )

            return not would_exceed

        except Exception as e:
            logger.error(f"Error checking quota limit for {org_id}, {quota_type}: {e}")
            return True  # Allow on error to avoid blocking operations

    async def increment_usage(
        self, org_id: str, quota_type: QuotaType, amount: int = 1
    ) -> bool:
        """Usage is derived from the tenant's documents, so nothing to record."""
        return True

    async def get_quota_status(self, org_id: str) -> dict[str, dict]:
        """Get comprehensive quota status for a tenant"""
        try:
            limits = await self.get_quota_limits(org_id)
            status = {}

            for quota_type, limit in limits.items():
                current_usage = await self.get_current_usage(org_id, quota_type)
                percentage_used = (
                    (current_usage / limit.limit) * 100 if limit.limit > 0 else 0
                )

                status[quota_type.value] = {
                    "name": limit.name,
                    "description": limit.description,
                    "limit": limit.limit,
                    "current_usage": current_usage,
                    "remaining": max(0, limit.limit - current_usage),
                    "percentage_used": round(percentage_used, 2),
                    "period": limit.period,
                    "is_exceeded": current_usage > limit.limit,
                }

            return status

        except Exception as e:
            logger.error(f"Error getting quota status for {org_id}: {e}")
            return {}

    async def enforce_quota(
        self, org_id: str, quota_type: QuotaType, additional_usage: int = 1
    ):
        """Enforce quota check and raise HTTPException if exceeded"""
        can_proceed = await self.check_quota_limit(org_id, quota_type, additional_usage)

        if not can_proceed:
            limits = await self.get_quota_limits(org_id)
            current_usage = await self.get_current_usage(org_id, quota_type)

            if quota_type in limits:
                limit_info = limits[quota_type]
                raise HTTPException(
                    status_code=status.HTTP_429_TOO_MANY_REQUESTS,
                    detail=f"Quota exceeded for {limit_info.name}. "
                    f"Current usage: {current_usage}/{limit_info.limit}. "
                    f"Please upgrade your plan or wait for quota reset.",
                )
            else:
                raise HTTPException(
                    status_code=status.HTTP_429_TOO_MANY_REQUESTS,
                    detail=f"Quota exceeded for {quota_type.value}",
                )


# Global quota service instance
quota_service = QuotaService()
