"""Scope checks for the inventory and triage routes (Inventory & Triage PRD).

An API key needs the scope itself (or ``admin``). A signed-in user needs a
tenant role that allows it. The dashboard's internal caller acts as admin.
"""

from __future__ import annotations

from collections.abc import Callable

from fastapi import Depends, HTTPException, status

from services.shared.tenancy import current_tenant_or_none

from .auth import User, get_current_user

INVENTORY_READ = "inventory:read"
INVENTORY_WRITE = "inventory:write"
TRIAGE_WRITE = "triage:write"

# Tenant roles (memberships.role) allowed each scope.
ROLE_SCOPES: dict[str, frozenset[str]] = {
    "owner": frozenset({INVENTORY_READ, INVENTORY_WRITE, TRIAGE_WRITE}),
    "admin": frozenset({INVENTORY_READ, INVENTORY_WRITE, TRIAGE_WRITE}),
    "editor": frozenset({INVENTORY_READ, INVENTORY_WRITE, TRIAGE_WRITE}),
    "reviewer": frozenset({INVENTORY_READ, TRIAGE_WRITE}),
    "viewer": frozenset({INVENTORY_READ}),
    "billing": frozenset(),
}


def caller_has(user: User, scope: str) -> bool:
    claims = user.token_claims or {}
    if "api_key_id" in claims:
        permissions = set(claims.get("permissions") or [])
        # accept both spellings: inventory:read and inventory.read
        return bool({"admin", scope, scope.replace(":", ".")} & permissions)
    ctx = current_tenant_or_none()
    role = (ctx.role if ctx else None) or user.role
    return scope in ROLE_SCOPES.get(role or "", frozenset())


def require_scope(scope: str) -> Callable[..., User]:
    def check(user: User = Depends(get_current_user)) -> User:
        if not caller_has(user, scope):
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail=f"Permission '{scope}' required",
            )
        return user

    return check
