"""Free website crawls (migration 0027): the pipeline Worker records a request with no tenant,
starts the crawl in a tenant of its own once the visitor's e-mail is verified, counts recent
requests by host and by visitor across tenants, caps crawls per day, and the visitor claims
the tenant with the token they were given.
"""

from __future__ import annotations

import uuid
from datetime import date

import pytest
from sqlalchemy import Connection, Engine, text
from sqlalchemy.exc import DBAPIError

from mpa_db import tenant_transaction


def _setting(conn: Connection, name: str, value: str) -> None:
    conn.execute(text("SELECT set_config(:n, :v, true)"), {"n": name, "v": value})


def _request(app: Engine, host: str, ip: str, verify: str) -> uuid.UUID:
    """What POST /v1/public/free-crawls does: a request with no tenant yet."""
    with app.begin() as conn:
        _setting(conn, "app.free_crawl_verify", verify)
        row_id: uuid.UUID = conn.execute(
            text(
                "INSERT INTO free_crawls (site_url, host, email, ip_sha256,"
                " verify_token_sha256)"
                " VALUES (:u, :h, 'web@example.edu', sha256(convert_to(:ip, 'UTF8')),"
                " sha256(convert_to(:v, 'UTF8'))) RETURNING id"
            ),
            {"u": f"https://{host}", "h": host, "ip": ip, "v": verify},
        ).scalar_one()
        return row_id


def _verify(app: Engine, verify: str, claim: str) -> uuid.UUID:
    """What pressing Start on /free-crawl/verify does: tenant, site, crawl, then the row."""
    tenant_id = uuid.uuid4()
    with tenant_transaction(app, tenant_id) as conn:
        _setting(conn, "app.free_crawl_verify", verify)
        row = conn.execute(
            text(
                "UPDATE free_crawls SET verified_at = now()"
                " WHERE verified_at IS NULL RETURNING id, host"
            )
        ).one()
        conn.execute(
            text(
                "INSERT INTO tenants (id, slug, name, plan, status)"
                " VALUES (:t, :slug, :host, 'free', 'trial')"
            ),
            {"t": tenant_id, "slug": f"free-{tenant_id.hex[:8]}", "host": row.host},
        )
        site_id = conn.execute(
            text(
                "INSERT INTO sites (tenant_id, base_url) VALUES (:t, :u) RETURNING id"
            ),
            {"t": tenant_id, "u": f"https://{row.host}"},
        ).scalar_one()
        crawl_id = conn.execute(
            text(
                "INSERT INTO crawls (tenant_id, site_id) VALUES (:t, :s) RETURNING id"
            ),
            {"t": tenant_id, "s": site_id},
        ).scalar_one()
        conn.execute(
            text(
                "UPDATE free_crawls SET tenant_id = :t, site_id = :s, crawl_id = :c,"
                " claim_token_sha256 = sha256(convert_to(:claim, 'UTF8'))"
                " WHERE id = :id"
            ),
            {"t": tenant_id, "s": site_id, "c": crawl_id, "claim": claim, "id": row.id},
        )
    return tenant_id


def _count(conn: Connection, host: str, ip: str) -> list[uuid.UUID]:
    _setting(conn, "app.free_crawl_host", host)
    _setting(conn, "app.free_crawl_ip", ip)
    return list(conn.execute(text("SELECT id FROM free_crawls")).scalars())


def _host() -> str:
    return f"{uuid.uuid4().hex[:8]}.example.edu"


def test_a_verified_request_gets_its_tenant(app: Engine) -> None:
    verify = uuid.uuid4().hex
    _request(app, _host(), uuid.uuid4().hex, verify)
    tenant_id = _verify(app, verify, uuid.uuid4().hex)
    with tenant_transaction(app, tenant_id) as conn:
        row = conn.execute(text("SELECT verified_at, crawl_id FROM free_crawls")).one()
    assert row.verified_at is not None and row.crawl_id is not None


def test_a_request_cannot_be_made_with_a_tenant_or_verified(app: Engine) -> None:
    for column, value in (("tenant_id", "gen_random_uuid()"), ("verified_at", "now()")):
        with pytest.raises(DBAPIError):
            with app.begin() as conn:
                conn.execute(
                    text(
                        f"INSERT INTO free_crawls (site_url, host, email, {column})"
                        f" VALUES ('https://x.edu', 'x.edu', 'a@x.edu', {value})"
                    )
                )


def test_a_verification_link_finds_only_its_own_request(app: Engine) -> None:
    verify = uuid.uuid4().hex
    mine = _request(app, _host(), uuid.uuid4().hex, verify)
    _request(app, _host(), uuid.uuid4().hex, uuid.uuid4().hex)
    with app.begin() as conn:
        _setting(conn, "app.free_crawl_verify", verify)
        assert list(conn.execute(text("SELECT id FROM free_crawls")).scalars()) == [
            mine
        ]
    with app.begin() as conn:
        _setting(conn, "app.free_crawl_verify", verify + "x")
        assert list(conn.execute(text("SELECT id FROM free_crawls")).scalars()) == []


def test_the_limit_lookup_sees_one_host_or_one_visitor_only(app: Engine) -> None:
    host = _host()
    ip = uuid.uuid4().hex
    first = _request(app, host, ip, uuid.uuid4().hex)
    other = _request(app, _host(), uuid.uuid4().hex, uuid.uuid4().hex)
    with app.begin() as conn:
        assert _count(conn, host, "nobody") == [first]
    with app.begin() as conn:
        assert _count(conn, "nobody.example", ip) == [first]
    with app.begin() as conn:
        assert other not in _count(conn, host, ip)
    with app.begin() as conn:
        # No setting, no rows.
        assert list(conn.execute(text("SELECT id FROM free_crawls")).scalars()) == []


def test_app_rw_cannot_find_a_crawl_by_its_claim_token(app: Engine) -> None:
    verify, claim = uuid.uuid4().hex, uuid.uuid4().hex
    _request(app, _host(), uuid.uuid4().hex, verify)
    _verify(app, verify, claim)
    with app.begin() as conn:
        _setting(conn, "app.claim_token", claim)
        assert list(conn.execute(text("SELECT id FROM free_crawls")).scalars()) == []


def test_the_daily_counter_stops_at_the_cap(app: Engine) -> None:
    # A day no other test uses (the database is new for each run).
    day = date(2001, 1, 1)
    bump = text(
        "INSERT INTO free_crawl_days (day, started) VALUES (:d, 1)"
        " ON CONFLICT (day) DO UPDATE SET started = free_crawl_days.started + 1"
        " WHERE free_crawl_days.started < :cap RETURNING started"
    )
    got = []
    for _ in range(3):
        with app.begin() as conn:
            got.append(conn.execute(bump, {"d": day, "cap": 2}).scalar_one_or_none())
    assert got == [1, 2, None]


def test_auth_rw_may_only_record_the_claim(owner: Engine) -> None:
    with owner.connect() as conn:
        grants = set(
            conn.execute(
                text(
                    "SELECT privilege_type || ':' || column_name"
                    " FROM information_schema.column_privileges"
                    " WHERE grantee = 'auth_rw' AND table_name = 'free_crawls'"
                    " AND privilege_type IN ('UPDATE', 'INSERT', 'DELETE')"
                )
            ).scalars()
        )
    assert grants == {
        "UPDATE:claim_token_sha256",
        "UPDATE:claimed_by",
        "UPDATE:claimed_at",
    }


def test_memberships_start_without_a_preference(app: Engine) -> None:
    verify = uuid.uuid4().hex
    _request(app, _host(), uuid.uuid4().hex, verify)
    tenant_id = _verify(app, verify, uuid.uuid4().hex)
    with tenant_transaction(app, tenant_id) as conn:
        user_id = uuid.uuid4()
        _setting(conn, "app.user_id", str(user_id))
        conn.execute(
            text("INSERT INTO users (id, email) VALUES (:u, :e)"),
            {"u": user_id, "e": f"{user_id.hex[:8]}@example.edu"},
        )
        conn.execute(
            text(
                "INSERT INTO memberships (user_id, tenant_id, role)"
                " VALUES (:u, :t, 'owner')"
            ),
            {"u": user_id, "t": tenant_id},
        )
        assert (
            conn.execute(
                text("SELECT preferred_at FROM memberships WHERE user_id = :u"),
                {"u": user_id},
            ).scalar_one()
            is None
        )
