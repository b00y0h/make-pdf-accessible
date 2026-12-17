"""Prospect crawls and claiming by e-mail (migration 0029): an operator's crawl is recorded
verified, only a checked operator lists the operator crawls, and the auth Worker finds the
crawls an address may claim, verified ones only.
"""

from __future__ import annotations

import uuid
from collections.abc import Iterator

import pytest
from sqlalchemy import Connection, Engine, create_engine, pool, text
from sqlalchemy.engine import URL
from sqlalchemy.exc import DBAPIError

from mpa_db import tenant_transaction
from mpa_db.cli import set_app_password

AUTH_PASSWORD = "auth_rw_test_password"


def _setting(conn: Connection, name: str, value: str) -> None:
    conn.execute(text("SELECT set_config(:n, :v, true)"), {"n": name, "v": value})


@pytest.fixture(scope="module")
def auth(database: URL) -> Iterator[Engine]:
    """Connected as ``auth_rw``, the auth Worker's role."""
    set_app_password(AUTH_PASSWORD, "auth_rw")
    engine = create_engine(
        database.set(username="auth_rw", password=AUTH_PASSWORD),
        poolclass=pool.NullPool,
    )
    yield engine
    engine.dispose()


def _crawl(
    app: Engine,
    email: str,
    *,
    source: str = "visitor",
    created_by: str | None = None,
    verified: bool = True,
) -> tuple[uuid.UUID, uuid.UUID]:
    """A request (with no tenant), then, if verified, its tenant and site."""
    verify = uuid.uuid4().hex
    host = f"{uuid.uuid4().hex[:8]}.example.edu"
    with app.begin() as conn:
        # RETURNING reads the new row back: the verification setting lets it be seen.
        _setting(conn, "app.free_crawl_verify", verify)
        row_id: uuid.UUID = conn.execute(
            text(
                "INSERT INTO free_crawls (site_url, host, email, source, created_by,"
                " verify_token_sha256)"
                " VALUES (:u, :h, :e, :s, :c, sha256(convert_to(:v, 'UTF8')))"
                " RETURNING id"
            ),
            {
                "u": f"https://{host}",
                "h": host,
                "e": email,
                "s": source,
                "c": created_by,
                "v": verify,
            },
        ).scalar_one()
    tenant_id = uuid.uuid4()
    if not verified:
        return row_id, tenant_id
    with tenant_transaction(app, tenant_id) as conn:
        _setting(conn, "app.free_crawl_verify", verify)
        conn.execute(
            text(
                "INSERT INTO tenants (id, slug, name, plan, status)"
                " VALUES (:t, :slug, :h, 'free', 'trial')"
            ),
            {"t": tenant_id, "slug": f"p-{tenant_id.hex[:8]}", "h": host},
        )
        site_id = conn.execute(
            text(
                "INSERT INTO sites (tenant_id, base_url) VALUES (:t, :u) RETURNING id"
            ),
            {"t": tenant_id, "u": f"https://{host}"},
        ).scalar_one()
        conn.execute(
            text(
                "UPDATE free_crawls SET verified_at = now(), tenant_id = :t,"
                " site_id = :s WHERE id = :id"
            ),
            {"t": tenant_id, "s": site_id, "id": row_id},
        )
    return row_id, tenant_id


def _email() -> str:
    return f"dean-{uuid.uuid4().hex[:8]}@example.edu"


def test_an_operator_crawl_names_its_operator(app: Engine) -> None:
    with pytest.raises(DBAPIError):
        _crawl(app, _email(), source="operator", created_by=None)


def test_only_a_checked_operator_lists_operator_crawls(app: Engine) -> None:
    mine, _ = _crawl(app, _email(), source="operator", created_by="ops@example.com")
    visitor, _ = _crawl(app, _email())
    with app.begin() as conn:
        assert list(conn.execute(text("SELECT id FROM free_crawls")).scalars()) == []
    with app.begin() as conn:
        _setting(conn, "app.platform_operator", "on")
        seen = set(conn.execute(text("SELECT id FROM free_crawls")).scalars())
    assert mine in seen
    assert visitor not in seen


def test_an_address_finds_its_verified_crawls_only(auth: Engine, app: Engine) -> None:
    email = _email()
    first, _ = _crawl(app, email, source="operator", created_by="ops@example.com")
    second, _ = _crawl(app, email.upper())
    _crawl(app, email, verified=False)
    _crawl(app, _email())
    with auth.begin() as conn:
        _setting(conn, "app.claim_email", email)
        found = set(conn.execute(text("SELECT id FROM free_crawls")).scalars())
    assert found == {first, second}
    with auth.begin() as conn:
        # No address, no rows.
        assert list(conn.execute(text("SELECT id FROM free_crawls")).scalars()) == []


def test_auth_rw_claims_a_found_crawl_in_its_tenant(auth: Engine, app: Engine) -> None:
    email = _email()
    row_id, tenant_id = _crawl(
        app, email, source="operator", created_by="ops@example.com"
    )
    user_id = uuid.uuid4()
    with app.begin() as conn:
        _setting(conn, "app.user_id", str(user_id))
        conn.execute(
            text("INSERT INTO users (id, email) VALUES (:u, :e)"),
            {"u": user_id, "e": email},
        )
    with auth.begin() as conn:
        _setting(conn, "app.tenant_id", str(tenant_id))
        _setting(conn, "app.user_id", str(user_id))
        claimed = conn.execute(
            text(
                "UPDATE free_crawls SET claimed_by = :u, claimed_at = now()"
                " WHERE id = :id AND claimed_at IS NULL RETURNING id"
            ),
            {"u": user_id, "id": row_id},
        ).scalar_one()
    assert claimed == row_id


def _expire(app: Engine, tenant_id: uuid.UUID) -> None:
    with tenant_transaction(app, tenant_id) as conn:
        conn.execute(
            text("UPDATE free_crawls SET expires_at = now() - interval '1 day'")
        )


def _purge(app: Engine, tenant_id: uuid.UUID) -> bool:
    with app.begin() as conn:
        done: bool = conn.execute(
            text("SELECT purge_unclaimed_free_crawl(:t)"), {"t": tenant_id}
        ).scalar_one()
        return done


def _tenant_exists(app: Engine, tenant_id: uuid.UUID) -> bool:
    with tenant_transaction(app, tenant_id) as conn:
        return bool(
            conn.execute(
                text("SELECT count(*) FROM tenants WHERE id = :t"), {"t": tenant_id}
            ).scalar_one()
        )


def _old_request(app: Engine, days: int) -> uuid.UUID:
    """An unverified request made `days` ago (back-dated through its own token)."""
    verify = uuid.uuid4().hex
    with app.begin() as conn:
        _setting(conn, "app.free_crawl_verify", verify)
        row_id: uuid.UUID = conn.execute(
            text(
                "INSERT INTO free_crawls (site_url, host, email, verify_token_sha256)"
                " VALUES ('https://x.example.edu', 'x.example.edu', :e,"
                " sha256(convert_to(:v, 'UTF8'))) RETURNING id"
            ),
            {"e": _email(), "v": verify},
        ).scalar_one()
        conn.execute(
            text(
                "UPDATE free_crawls SET created_at = now() - make_interval(days => :d)"
                " WHERE id = :id"
            ),
            {"d": days, "id": row_id},
        )
    return row_id


def test_the_sweep_deletes_requests_nobody_verified(app: Engine) -> None:
    old = _old_request(app, 3)
    fresh = _old_request(app, 1)
    with app.begin() as conn:
        assert list(conn.execute(text("SELECT id FROM free_crawls")).scalars()) == []
    with app.begin() as conn:
        _setting(conn, "app.free_crawl_sweep", "on")
        seen = set(conn.execute(text("SELECT id FROM free_crawls")).scalars())
        assert old in seen and fresh not in seen
        gone = set(
            conn.execute(
                text("DELETE FROM free_crawls WHERE id = ANY(:ids) RETURNING id"),
                {"ids": [old, fresh]},
            ).scalars()
        )
    assert gone == {old}


def test_an_expired_unclaimed_crawl_takes_its_tenant(app: Engine) -> None:
    row_id, tenant_id = _crawl(app, _email())
    assert not _purge(app, tenant_id)  # not expired yet
    _expire(app, tenant_id)
    with app.begin() as conn:
        _setting(conn, "app.free_crawl_sweep", "on")
        assert row_id in set(conn.execute(text("SELECT id FROM free_crawls")).scalars())
    assert _purge(app, tenant_id)
    assert not _tenant_exists(app, tenant_id)
    with tenant_transaction(app, tenant_id) as conn:
        assert conn.execute(text("SELECT count(*) FROM sites")).scalar_one() == 0


def test_the_purge_keeps_claimed_and_running_crawls(app: Engine) -> None:
    _, claimed = _crawl(app, _email())
    with tenant_transaction(app, claimed) as conn:
        user_id = uuid.uuid4()
        _setting(conn, "app.user_id", str(user_id))
        conn.execute(
            text("INSERT INTO users (id, email) VALUES (:u, :e)"),
            {"u": user_id, "e": _email()},
        )
        conn.execute(
            text(
                "INSERT INTO memberships (user_id, tenant_id, role)"
                " VALUES (:u, :t, 'owner')"
            ),
            {"u": user_id, "t": claimed},
        )
    _expire(app, claimed)
    assert not _purge(app, claimed)
    assert _tenant_exists(app, claimed)

    _, running = _crawl(app, _email())
    with tenant_transaction(app, running) as conn:
        site_id = conn.execute(text("SELECT id FROM sites")).scalar_one()
        conn.execute(
            text(
                "INSERT INTO crawls (tenant_id, site_id, status)"
                " VALUES (:t, :s, 'running')"
            ),
            {"t": running, "s": site_id},
        )
    _expire(app, running)
    assert not _purge(app, running)
    assert _tenant_exists(app, running)
