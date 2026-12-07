"""mpa_db.deployed: derived app URLs and the deployed test tenant."""

from __future__ import annotations

import uuid
from pathlib import Path
from urllib.parse import urlsplit

import pytest
from sqlalchemy import Engine, create_engine, pool, text

from mpa_db import deployed
from mpa_db.tenant import hash_api_key, tenant_transaction

NEON = "postgresql://migrator:s3cret@ep-cool-sun-123.us-east-1.aws.neon.tech/mpa?sslmode=require"


def test_derived_password_is_stable_and_role_specific() -> None:
    first = deployed.derive_password(NEON)
    assert first == deployed.derive_password(NEON)
    assert len(first) == 43 and "=" not in first
    assert first != deployed.derive_password(NEON, "auth_rw")
    assert first != deployed.derive_password(NEON.replace("s3cret", "other"))


def test_app_urls_use_the_app_role_and_neons_pooler() -> None:
    urls = deployed.app_urls(NEON)
    direct, pooled = urlsplit(urls.direct), urlsplit(urls.pooled)
    assert direct.username == pooled.username == "app_rw"
    assert direct.password == deployed.derive_password(NEON)
    assert direct.hostname == "ep-cool-sun-123.us-east-1.aws.neon.tech"
    assert pooled.hostname == "ep-cool-sun-123-pooler.us-east-1.aws.neon.tech"
    assert direct.path == "/mpa" and direct.query == "sslmode=require"
    assert "s3cret" not in urls.direct
    auth = urlsplit(urls.auth)
    assert auth.username == "auth_rw"
    assert auth.password == deployed.derive_password(NEON, "auth_rw")
    assert auth.hostname == "ep-cool-sun-123.us-east-1.aws.neon.tech"


def test_an_explicit_password_wins() -> None:
    assert urlsplit(deployed.app_urls(NEON, "given-pass").direct).password == (
        "given-pass"
    )


def test_pooled_host_leaves_other_hosts_alone() -> None:
    assert deployed.pooled_host("localhost") == "localhost"
    assert deployed.pooled_host("ep-a-pooler.x.neon.tech") == "ep-a-pooler.x.neon.tech"


def test_export_masks_and_writes_github_env(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    env = tmp_path / "env"
    deployed.export_github_env(deployed.app_urls(NEON), str(env))
    out = capsys.readouterr().out
    assert f"::add-mask::{deployed.derive_password(NEON)}" in out
    written = env.read_text()
    assert written.startswith("DATABASE_APP_URL=postgresql://app_rw:")
    assert "DATABASE_APP_POOLED_URL=" in written
    assert f"::add-mask::{deployed.derive_password(NEON, 'auth_rw')}" in out
    assert "DATABASE_AUTH_URL=postgresql://auth_rw:" in written


def test_provision_test_tenant_is_idempotent(app: Engine) -> None:
    slug = f"deploytest-{uuid.uuid4().hex[:6]}"
    key1, key2 = f"mpa_{uuid.uuid4().hex}", f"mpa_{uuid.uuid4().hex}"
    first = deployed.provision_test_tenant(
        app, slug=slug, name="t", plan="team", api_key_sha256=hash_api_key(key1)
    )
    again = deployed.provision_test_tenant(
        app, slug=slug, name="t", plan="campus", api_key_sha256=hash_api_key(key2)
    )
    assert first.tenant_id == again.tenant_id
    assert first.api_key_id != again.api_key_id
    with tenant_transaction(app, first.tenant_id) as conn:
        plan = conn.execute(text("SELECT plan FROM tenants")).scalar_one()
        keys = conn.execute(text("SELECT key_hash, scopes FROM api_keys")).all()
    assert plan == "campus"
    # A second hash adds a key: the first one keeps working.
    assert sorted((k.key_hash, "inventory:write" in k.scopes) for k in keys) == sorted(
        [(hash_api_key(key1), True), (hash_api_key(key2), True)]
    )
    # The same hash again adds nothing.
    deployed.provision_test_tenant(
        app, slug=slug, name="t", plan="campus", api_key_sha256=hash_api_key(key2)
    )
    with tenant_transaction(app, first.tenant_id) as conn:
        assert conn.execute(text("SELECT count(*) FROM api_keys")).scalar_one() == 2


def test_provision_refuses_a_bad_hash(app: Engine) -> None:
    with pytest.raises(ValueError):
        deployed.provision_test_tenant(
            app, slug="x", name="x", plan="team", api_key_sha256="not-hex"
        )


def test_provision_adds_a_site_once(app: Engine) -> None:
    slug = f"deploysite-{uuid.uuid4().hex[:6]}"
    digest = hash_api_key(f"mpa_{uuid.uuid4().hex}")
    first = deployed.provision_test_tenant(
        app,
        slug=slug,
        name="t",
        plan="free",
        api_key_sha256=digest,
        site_url="https://www.example.edu/",
    )
    again = deployed.provision_test_tenant(
        app,
        slug=slug,
        name="t",
        plan="free",
        api_key_sha256=digest,
        site_url="https://www.example.edu",
    )
    assert first.site_id is not None and first.site_id == again.site_id


def test_smoke_key_is_derived_and_exported(tmp_path: Path) -> None:
    key = deployed.smoke_api_key(NEON)
    assert key.startswith("mpa_smoke_") and key == deployed.smoke_api_key(NEON)
    env = tmp_path / "env"
    site = uuid.uuid4()
    deployed.export_smoke_env(key, site, str(env))
    assert env.read_text() == f"SMOKE_API_KEY={key}\nSMOKE_SITE_ID={site}\n"


def test_neon_gets_a_plaintext_password() -> None:
    from mpa_db.cli import needs_plaintext_password

    assert needs_plaintext_password(
        "postgresql://migrator:x@ep-cool-1.us-east-1.aws.neon.tech/mpa?sslmode=require"
    )
    assert not needs_plaintext_password("postgresql://migrator:x@localhost:5432/mpa")


def test_a_plaintext_password_still_logs_in(owner: Engine, app: Engine) -> None:
    from mpa_db.roles import enable_app_login
    from mpa_db.urls import LOCAL_APP_PASSWORD as APP_PASSWORD

    with owner.begin() as conn:
        enable_app_login(conn, APP_PASSWORD, plaintext=True)
    url = app.url.set(username="app_rw", password=APP_PASSWORD)
    fresh = create_engine(url, poolclass=pool.NullPool)
    try:
        with fresh.connect() as conn:
            assert conn.execute(text("SELECT current_user")).scalar() == "app_rw"
    finally:
        fresh.dispose()


def test_a_key_from_before_per_hash_ids_is_kept(app: Engine) -> None:
    """A key whose row has the old per-slug id is refreshed, not inserted again."""
    slug = f"deploylegacy-{uuid.uuid4().hex[:6]}"
    digest = hash_api_key(f"mpa_{uuid.uuid4().hex}")
    first = deployed.provision_test_tenant(
        app, slug=slug, name="t", plan="team", api_key_sha256=digest
    )
    with tenant_transaction(app, first.tenant_id) as conn:
        conn.execute(
            text("UPDATE api_keys SET id = :old, revoked_at = now()"),
            {"old": uuid.uuid4()},
        )
    deployed.provision_test_tenant(
        app, slug=slug, name="t", plan="team", api_key_sha256=digest
    )
    with tenant_transaction(app, first.tenant_id) as conn:
        rows = conn.execute(text("SELECT revoked_at FROM api_keys")).all()
    assert len(rows) == 1 and rows[0].revoked_at is None
