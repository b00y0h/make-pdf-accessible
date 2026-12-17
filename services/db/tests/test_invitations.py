"""Migration 0031: invitations, found by their token only through the auth Worker's role."""

from __future__ import annotations

import uuid
from collections.abc import Iterator

import pytest
from sqlalchemy import Connection, Engine, text
from sqlalchemy.exc import IntegrityError

from mpa_db import tenant_transaction
from tests.factories import TenantGraph, build_tenant

INSERT = (
    "INSERT INTO tenant_invitations (tenant_id, email, role, token_sha256)"
    " VALUES (:t, :e, 'editor', sha256(convert_to(:tok, 'UTF8')))"
)


@pytest.fixture(scope="module")
def tenants(app: Engine) -> Iterator[tuple[TenantGraph, TenantGraph]]:
    yield build_tenant(app, "invite-a"), build_tenant(app, "invite-b")


def _as_auth(conn: Connection) -> None:
    conn.execute(text("GRANT auth_rw TO current_user"))
    conn.execute(text("SET LOCAL ROLE auth_rw"))


def _invite(owner: Engine, tenant: uuid.UUID, email: str, token: str) -> None:
    with owner.begin() as conn:
        _as_auth(conn)
        conn.execute(
            text("SELECT set_config('app.tenant_id', :t, true)"), {"t": str(tenant)}
        )
        conn.execute(text(INSERT), {"t": tenant, "e": email, "tok": token})


def test_the_token_finds_its_invitation_and_no_other(
    owner: Engine, tenants: tuple[TenantGraph, TenantGraph]
) -> None:
    a, b = tenants
    _invite(owner, a.tenant_id, "new@example.edu", "token-a")
    _invite(owner, b.tenant_id, "other@example.edu", "token-b")
    with owner.begin() as conn:
        _as_auth(conn)
        assert (
            conn.execute(text("SELECT count(*) FROM tenant_invitations")).scalar() == 0
        )
        conn.execute(text("SELECT set_config('app.invite_token', 'token-a', true)"))
        rows = conn.execute(
            text("SELECT tenant_id, email FROM tenant_invitations")
        ).all()
    assert [(r[0], r[1]) for r in rows] == [(a.tenant_id, "new@example.edu")]


def test_one_open_invitation_per_address(
    owner: Engine, tenants: tuple[TenantGraph, TenantGraph]
) -> None:
    a, _ = tenants
    _invite(owner, a.tenant_id, "twice@example.edu", "token-1")
    with pytest.raises(IntegrityError):
        _invite(owner, a.tenant_id, "twice@example.edu", "token-2")


def test_addresses_are_stored_lower_case(
    owner: Engine, tenants: tuple[TenantGraph, TenantGraph]
) -> None:
    a, _ = tenants
    with pytest.raises(IntegrityError):
        _invite(owner, a.tenant_id, "Upper@Example.edu", "token-u")


def test_app_rw_cannot_reach_invitations(
    app: Engine, tenants: tuple[TenantGraph, TenantGraph]
) -> None:
    a, _ = tenants
    with pytest.raises(Exception, match="permission denied"):
        with tenant_transaction(app, a.tenant_id) as conn:
            conn.execute(text("SELECT count(*) FROM tenant_invitations"))
