"""Sign-in tables (migration 0005): the auth schema stays out of app_rw's reach, and
the pre-tenant lookups show only what their setting names."""

from __future__ import annotations

import uuid
from collections.abc import Iterator

import pytest
from sqlalchemy import Engine, text
from sqlalchemy.exc import IntegrityError, ProgrammingError

from mpa_db import tenant_transaction
from tests.factories import TenantGraph, build_tenant


@pytest.fixture(scope="module")
def campus(app: Engine) -> Iterator[TenantGraph]:
    yield build_tenant(app, "campus")


def _domain(g: TenantGraph) -> str:
    return f"campus-{g.tenant_id.hex[:8]}.test"


def _lookup(app: Engine, **settings: str) -> dict[str, list[str]]:
    with app.begin() as conn:
        for name, value in settings.items():
            conn.execute(
                text("SELECT set_config(:n, :v, true)"),
                {"n": f"app.{name}", "v": value},
            )
        return {
            "domains": list(
                conn.execute(text("SELECT domain FROM tenant_domains")).scalars()
            ),
            "connections": list(
                conn.execute(text("SELECT provider_id FROM sso_connections")).scalars()
            ),
            "tenants": [
                str(t) for t in conn.execute(text("SELECT id FROM tenants")).scalars()
            ],
        }


def test_auth_rw_cannot_bypass_rls(owner: Engine) -> None:
    with owner.connect() as conn:
        role = conn.execute(
            text(
                "SELECT rolsuper, rolbypassrls, rolcreaterole, rolcreatedb"
                " FROM pg_roles WHERE rolname = 'auth_rw'"
            )
        ).one()
    assert not any(role)


def test_auth_rw_resolves_betterauth_tables_to_the_auth_schema(owner: Engine) -> None:
    with owner.connect() as conn:
        setting = conn.execute(
            text(
                "SELECT unnest(setconfig) FROM pg_db_role_setting s"
                " JOIN pg_roles r ON r.oid = s.setrole WHERE r.rolname = 'auth_rw'"
            )
        ).scalars()
        assert "search_path=auth, public" in list(setting)


def test_app_rw_cannot_read_sessions_or_credentials(app: Engine) -> None:
    for table in ("auth.session", "auth.account", 'auth."user"'):
        with pytest.raises(ProgrammingError, match="permission denied"):
            with app.begin() as conn:
                conn.execute(text(f"SELECT 1 FROM {table}"))


def test_domain_lookup_shows_only_that_verified_domain(
    app: Engine, campus: TenantGraph
) -> None:
    seen = _lookup(app, lookup_domain=_domain(campus))
    assert seen["domains"] == [_domain(campus)]
    assert seen["connections"] == [f"campus-{campus.tenant_id.hex[:8]}"]
    assert seen["tenants"] == [str(campus.tenant_id)]

    assert _lookup(app, lookup_domain="nobody.test") == {
        "domains": [],
        "connections": [],
        "tenants": [],
    }


def test_an_unverified_domain_is_invisible_to_lookups(
    app: Engine, campus: TenantGraph
) -> None:
    with tenant_transaction(app, campus.tenant_id) as conn:
        conn.execute(
            text(
                "INSERT INTO tenant_domains (tenant_id, domain, verification_token)"
                " VALUES (:t, 'pending.test', 'tok')"
            ),
            {"t": campus.tenant_id},
        )
    assert _lookup(app, lookup_domain="pending.test")["domains"] == []


def test_provider_lookup_shows_its_connection_and_tenant(
    app: Engine, campus: TenantGraph
) -> None:
    seen = _lookup(app, sso_provider_id=f"campus-{campus.tenant_id.hex[:8]}")
    assert seen["connections"] == [f"campus-{campus.tenant_id.hex[:8]}"]
    assert seen["tenants"] == [str(campus.tenant_id)]
    assert seen["domains"] == []


def test_only_one_tenant_can_hold_a_verified_domain(
    app: Engine, campus: TenantGraph
) -> None:
    other = build_tenant(app, "rival")
    with pytest.raises(IntegrityError):
        with tenant_transaction(app, other.tenant_id) as conn:
            conn.execute(
                text(
                    "INSERT INTO tenant_domains (tenant_id, domain, verification_token,"
                    " verified_at) VALUES (:t, :d, 'tok', now())"
                ),
                {"t": other.tenant_id, "d": _domain(campus)},
            )
    # Claiming it unverified is allowed: whoever proves it first holds it.
    with tenant_transaction(app, other.tenant_id) as conn:
        conn.execute(
            text(
                "INSERT INTO tenant_domains (tenant_id, domain, verification_token)"
                " VALUES (:t, :d, :tok)"
            ),
            {"t": other.tenant_id, "d": _domain(campus), "tok": uuid.uuid4().hex},
        )


def test_platform_admin_read_is_for_auth_rw_only(
    owner: Engine, app: Engine, campus: TenantGraph
) -> None:
    with owner.connect() as conn:
        rows = conn.execute(
            text(
                "SELECT tablename, roles::text[] FROM pg_policies"
                " WHERE policyname = 'platform_admin_read' ORDER BY tablename"
            )
        ).all()
    assert [(r[0], list(r[1])) for r in rows] == [
        ("documents", ["auth_rw"]),
        ("jobs", ["auth_rw"]),
        ("memberships", ["auth_rw"]),
        ("tenants", ["auth_rw"]),
        ("usage_meters", ["auth_rw"]),
        ("user_identities", ["auth_rw"]),
        ("users", ["auth_rw"]),
    ]
    # The application role gains nothing by setting the flag.
    with app.begin() as conn:
        conn.execute(text("SELECT set_config('app.platform_admin', 'on', true)"))
        for table in ("users", "memberships", "tenants", "user_identities"):
            assert conn.execute(text(f"SELECT count(*) FROM {table}")).scalar() == 0


def test_auth_rw_sets_a_tenant_key_only_inside_that_tenant(
    owner: Engine, campus: TenantGraph
) -> None:
    """The platform admin data-key route (workers/auth admin.ts) as auth_rw."""
    other = uuid.uuid4()
    with owner.begin() as conn:
        conn.execute(text("GRANT auth_rw TO current_user"))
    with owner.connect() as conn, conn.begin() as tx:
        conn.execute(text("SET LOCAL ROLE auth_rw"))
        conn.execute(
            text("SELECT set_config('app.tenant_id', :t, true)"),
            {"t": str(campus.tenant_id)},
        )
        conn.execute(text("SELECT set_config('app.platform_admin', 'on', true)"))
        changed = conn.execute(
            text("UPDATE tenants SET kms_key_arn = 'alias/k' WHERE id = :t"),
            {"t": str(campus.tenant_id)},
        ).rowcount
        assert changed == 1
        # Another tenant's row is readable to an operator but never writable.
        conn.execute(
            text("SELECT set_config('app.tenant_id', :t, true)"), {"t": str(other)}
        )
        assert (
            conn.execute(
                text("UPDATE tenants SET kms_key_arn = 'alias/x' WHERE id = :t"),
                {"t": str(campus.tenant_id)},
            ).rowcount
            == 0
        )
        tx.rollback()
