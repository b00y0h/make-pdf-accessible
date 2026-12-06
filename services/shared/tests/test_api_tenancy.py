"""First sign-in gives a BetterAuth user a personal tenant, once."""

from __future__ import annotations

import sys
import uuid
from pathlib import Path

import pytest

API = Path(__file__).resolve().parents[2] / "api"


@pytest.fixture
def tenancy():  # type: ignore[no-untyped-def]
    pytest.importorskip("pydantic_settings")
    sys.path.insert(0, str(API))
    try:
        from app import tenancy as module
    finally:
        sys.path.remove(str(API))
    module.clear_cache()
    yield module
    module.clear_cache()


def test_first_sign_in_provisions_then_reuses(tenancy) -> None:  # type: ignore[no-untyped-def]
    subject = f"ba_{uuid.uuid4().hex}"
    email = f"{subject}@example.com"
    first = tenancy.resolve_user_tenant(subject, email, "New User")
    assert first.role == "owner"

    tenancy.clear_cache()
    again = tenancy.resolve_user_tenant(subject, email, "New User")
    assert (again.tenant_id, again.user_id) == (first.tenant_id, first.user_id)


def test_taken_email_gets_a_separate_account(tenancy) -> None:  # type: ignore[no-untyped-def]
    email = f"shared-{uuid.uuid4().hex[:8]}@example.com"
    one = tenancy.resolve_user_tenant(f"ba_{uuid.uuid4().hex}", email)
    two = tenancy.resolve_user_tenant(f"ba_{uuid.uuid4().hex}", email)
    assert one.tenant_id != two.tenant_id
    assert one.user_id != two.user_id
