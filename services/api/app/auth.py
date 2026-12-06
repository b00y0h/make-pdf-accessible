import hmac
import logging
from typing import Optional
from uuid import UUID

import requests
from fastapi import Depends, Header, HTTPException, Request, status

from services.shared.tenancy import TenantContext

from .config import settings
from .models import UserRole
from .tenancy import dashboard_tenant, enter_tenant, resolve_user_tenant

logger = logging.getLogger(__name__)


class BetterAuthSessionValidator:
    """Custom session validator for BetterAuth"""

    def __init__(self, better_auth_url: str):
        self.better_auth_url = better_auth_url.rstrip("/")

    def validate_session(self, request: Request) -> Optional[dict]:
        """Validate session with BetterAuth service by forwarding all cookies"""
        # Never log cookie names or values, the response body or the session data:
        # they carry session tokens and user details.
        try:
            # Forward all cookies from the original request to BetterAuth
            cookies = dict(request.cookies)

            if not cookies:
                logger.debug("No cookies received from request")
                return None

            auth_url = f"{self.better_auth_url}/api/auth/get-session"
            logger.debug("Forwarding %d cookies to %s", len(cookies), auth_url)

            # Call BetterAuth session endpoint with all cookies
            response = requests.get(auth_url, cookies=cookies, timeout=5.0)

            logger.debug("BetterAuth response status: %s", response.status_code)
            if response.status_code != 200:
                return None

            # Better Auth returns null for no session, or {session: {...}, user: {...}} for valid session
            response_text = response.text.strip()

            if response_text == "null" or response_text == "":
                logger.debug("No session (null response)")
                return None

            try:
                session_data = response.json()
            except Exception as e:
                logger.debug(
                    "Failed to parse BetterAuth response as JSON: %s",
                    type(e).__name__,
                )
                return None

            # Check if we have both session and user data
            if not session_data or not isinstance(session_data, dict):
                logger.debug("Invalid session data format")
                return None

            if not session_data.get("user"):
                logger.debug("No user in session data")
                return None

            return session_data

        except Exception as e:
            logger.debug("Session validation exception: %s", type(e).__name__)
            return None


class User:
    """User model for authenticated requests"""

    def __init__(
        self,
        sub: str,
        name: Optional[str] = None,
        email: Optional[str] = None,
        role: Optional[str] = None,
        org_id: Optional[str] = None,
        token_claims: Optional[dict] = None,
    ):
        self.sub = sub
        self.name = name or ""
        self.email = email
        self.role = role or UserRole.VIEWER.value
        self.org_id = org_id
        self.token_claims = token_claims or {}
        # Set once the caller's tenant is resolved (app/tenancy.py)
        self.tenant_id: Optional[str] = None
        self.user_uuid: Optional[str] = None

    @property
    def id(self) -> str:
        """The caller's id as the API stores it on records (``ownerId``)."""
        return self.sub

    # Some routes read the caller as a dict (current_user["id"])
    def __getitem__(self, key: str):
        return getattr(self, key)

    def get(self, key: str, default=None):
        return getattr(self, key, default)

    def has_role(self, role: UserRole) -> bool:
        """Check if user has specific role"""
        return self.role == role.value

    def is_admin(self) -> bool:
        """Check if user is admin"""
        return self.has_role(UserRole.ADMIN)

    def can_access_resource(self, resource_user_id: str) -> bool:
        """Check if user can access resource owned by another user"""
        return self.is_admin() or self.sub == resource_user_id


# Global session validator instance
session_validator = BetterAuthSessionValidator(settings.better_auth_dashboard_url)


def _api_key_user(request: Request) -> Optional[User]:
    """The caller of a request that APIKeyAuthMiddleware already validated."""
    if getattr(request.state, "auth_method", None) != "api_key":
        return None
    key = request.state.api_key
    permissions = list(key.permissions or [])
    role = UserRole.ADMIN.value if "admin" in permissions else UserRole.VIEWER.value
    user = User(
        sub=key.user_id or f"apikey:{key.id}",
        name=key.name,
        role=role,
        token_claims={"api_key_id": key.id, "permissions": permissions},
    )
    tenant = TenantContext(tenant_id=UUID(key.tenant_id), role=role)
    return _with_tenant(user, lambda: tenant)


async def get_current_user(request: Request) -> User:
    """Get current authenticated user (BetterAuth session or API key)"""
    api_key_user = _api_key_user(request)
    if api_key_user is not None:
        return api_key_user

    session_data = session_validator.validate_session(request)

    if not session_data or not session_data.get("user"):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN, detail="Not authenticated"
        )

    user_data = session_data["user"]

    user = User(
        sub=user_data.get("id"),
        name=user_data.get("name"),
        email=user_data.get("email"),
        role=user_data.get("role", UserRole.VIEWER.value),
        org_id=user_data.get("orgId"),
        token_claims=user_data,
    )
    return _with_tenant(
        user,
        lambda: resolve_user_tenant(user.sub, email=user.email, name=user.name),
    )


def _with_tenant(user: User, resolve) -> User:
    """Resolve the caller's tenant and enter it for the rest of the request."""
    try:
        ctx = enter_tenant(resolve())
    except Exception as e:
        logger.error("Tenant resolution failed: %s", type(e).__name__)
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="Could not resolve the caller's tenant",
        ) from e
    user.tenant_id = str(ctx.tenant_id)
    user.user_uuid = str(ctx.user_id) if ctx.user_id else None
    return user


async def get_admin_user(request: Request) -> User:
    """Get current user and verify admin role"""
    current_user = await get_current_user(request)
    if not current_user.is_admin():
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN, detail="Admin role required"
        )
    return current_user


def require_roles(required_roles: list[UserRole]):
    """Decorator factory for role-based access control"""

    def role_checker(current_user: User = Depends(get_current_user)) -> User:
        if not any(current_user.has_role(role) for role in required_roles):
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail=f"Required roles: {[role.value for role in required_roles]}",
            )
        return current_user

    return role_checker


def _dashboard_secret_matches(provided: Optional[str]) -> bool:
    """Check the X-Dashboard-Secret header against the configured secret."""
    expected = settings.dashboard_internal_secret
    # An unset or empty secret disables internal dashboard access entirely
    if not expected or not provided:
        return False
    return hmac.compare_digest(provided.encode(), expected.encode())


async def get_dashboard_user(
    x_dashboard_internal: Optional[str] = Header(None),
    x_dashboard_secret: Optional[str] = Header(None),
) -> User:
    """Internal dashboard authentication for same-system communication."""

    # Check for dashboard internal headers
    if x_dashboard_internal == "true" and _dashboard_secret_matches(x_dashboard_secret):

        # Return a dashboard system user, acting for DASHBOARD_TENANT_ID
        user = User(
            sub="dashboard_system_user",
            email="dashboard@system.local",
            name="Dashboard System",
            role="admin",  # Dashboard has admin access
            org_id="system",
        )
        return _with_tenant(user, dashboard_tenant)

    # Not a dashboard internal call
    raise HTTPException(
        status_code=status.HTTP_403_FORBIDDEN,
        detail="Dashboard authentication required",
    )
