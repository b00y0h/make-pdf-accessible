"""The migrations, the role they create and the RLS check."""

from __future__ import annotations

from sqlalchemy import Engine, text

from mpa_db import resolve_api_key
from mpa_db.cli import migrate
from mpa_db.rls_check import find_problems
from mpa_db.roles import scram_sha256_verifier
from mpa_db.seed import DEMO_API_KEY, DEMO_TENANT_ID, seed_demo


def test_rls_check_passes_after_migrations(owner: Engine) -> None:
    with owner.connect() as conn:
        assert find_problems(conn) == []


def test_app_rw_cannot_bypass_rls(owner: Engine) -> None:
    with owner.connect() as conn:
        role = conn.execute(
            text(
                "SELECT rolsuper, rolbypassrls, rolcreaterole, rolcreatedb, rolcanlogin"
                " FROM pg_roles WHERE rolname = 'app_rw'"
            )
        ).one()
    assert not (role.rolsuper or role.rolbypassrls or role.rolcreaterole)
    assert not role.rolcreatedb
    assert role.rolcanlogin  # enabled by set-app-password in the fixture


def test_migrations_are_idempotent(owner: Engine) -> None:
    migrate()  # already at head: nothing to do
    with owner.connect() as conn:
        assert (
            conn.execute(text("SELECT version_num FROM alembic_version")).scalar_one()
            == "0027_site_output_preference"
        )


def test_rls_check_flags_an_unprotected_table(owner: Engine) -> None:
    with owner.connect() as conn:
        with conn.begin() as tx:
            conn.execute(text("CREATE TABLE leaky (tenant_id uuid)"))
            issues = {str(p) for p in find_problems(conn)}
            tx.rollback()
    assert "leaky: row level security is not enabled" in issues
    assert "leaky: row level security is not forced" in issues
    assert "leaky: has no policy" in issues


def test_rls_check_flags_a_policy_that_ignores_the_tenant(owner: Engine) -> None:
    with owner.connect() as conn:
        with conn.begin() as tx:
            conn.execute(text("CREATE TABLE loose (tenant_id uuid)"))
            conn.execute(text("ALTER TABLE loose ENABLE ROW LEVEL SECURITY"))
            conn.execute(text("ALTER TABLE loose FORCE ROW LEVEL SECURITY"))
            conn.execute(text("CREATE POLICY anything ON loose USING (true)"))
            issues = {str(p) for p in find_problems(conn)}
            tx.rollback()
    assert "loose: has tenant_id but no policy on app_current_tenant_id()" in issues


def test_seed_is_idempotent_and_usable(app: Engine) -> None:
    first = seed_demo(app)
    second = seed_demo(app)
    assert first == second
    match = resolve_api_key(app, DEMO_API_KEY)
    assert match is not None and match.tenant_id == DEMO_TENANT_ID


def test_scram_verifier_shape() -> None:
    v = scram_sha256_verifier("correct horse", salt=b"0123456789abcdef")
    assert v.startswith("SCRAM-SHA-256$4096:MDEyMzQ1Njc4OWFiY2RlZg==$")
    assert v.count(":") == 2
