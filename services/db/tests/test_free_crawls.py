"""Free website crawls (migration 0027): the pipeline Worker starts one in a tenant of its
own before the visitor has an account, counts recent ones by host and by visitor across
tenants, and the visitor claims the tenant with the token they were given.
"""

from __future__ import annotations

import uuid

from sqlalchemy import Connection, Engine, text

from mpa_db import tenant_transaction


def _start(app: Engine, host: str, ip: str, token: str) -> uuid.UUID:
    """What POST /v1/public/free-crawls does: tenant, site, crawl and the claim."""
    tenant_id = uuid.uuid4()
    with tenant_transaction(app, tenant_id) as conn:
        conn.execute(
            text(
                "INSERT INTO tenants (id, slug, name, plan, status)"
                " VALUES (:t, :slug, :host, 'free', 'trial')"
            ),
            {"t": tenant_id, "slug": f"free-{tenant_id.hex[:8]}", "host": host},
        )
        site_id = conn.execute(
            text(
                "INSERT INTO sites (tenant_id, base_url) VALUES (:t, :u) RETURNING id"
            ),
            {"t": tenant_id, "u": f"https://{host}"},
        ).scalar_one()
        crawl_id = conn.execute(
            text(
                "INSERT INTO crawls (tenant_id, site_id) VALUES (:t, :s) RETURNING id"
            ),
            {"t": tenant_id, "s": site_id},
        ).scalar_one()
        conn.execute(
            text(
                "INSERT INTO free_crawls (tenant_id, site_id, crawl_id, host, email,"
                " ip_sha256, claim_token_sha256)"
                " VALUES (:t, :s, :c, :h, 'web@example.edu',"
                " sha256(convert_to(:ip, 'UTF8')), sha256(convert_to(:tok, 'UTF8')))"
            ),
            {
                "t": tenant_id,
                "s": site_id,
                "c": crawl_id,
                "h": host,
                "ip": ip,
                "tok": token,
            },
        )
    return tenant_id


def _count(conn: Connection, host: str, ip: str) -> list[uuid.UUID]:
    conn.execute(
        text("SELECT set_config('app.free_crawl_host', :h, true)"), {"h": host}
    )
    conn.execute(text("SELECT set_config('app.free_crawl_ip', :i, true)"), {"i": ip})
    return list(conn.execute(text("SELECT tenant_id FROM free_crawls")).scalars())


def test_the_limit_lookup_sees_one_host_or_one_visitor_only(app: Engine) -> None:
    host = f"{uuid.uuid4().hex[:8]}.example.edu"
    ip = uuid.uuid4().hex
    first = _start(app, host, ip, uuid.uuid4().hex)
    other = _start(
        app, f"{uuid.uuid4().hex[:8]}.example.org", uuid.uuid4().hex, uuid.uuid4().hex
    )
    with app.begin() as conn:
        assert _count(conn, host, "nobody") == [first]
    with app.begin() as conn:
        assert _count(conn, "nobody.example", ip) == [first]
    with app.begin() as conn:
        assert other not in _count(conn, host, ip)
    with app.begin() as conn:
        # No setting, no rows.
        assert (
            list(conn.execute(text("SELECT tenant_id FROM free_crawls")).scalars())
            == []
        )


def test_app_rw_cannot_find_a_crawl_by_its_claim_token(app: Engine) -> None:
    token = uuid.uuid4().hex
    _start(app, f"{uuid.uuid4().hex[:8]}.example.edu", uuid.uuid4().hex, token)
    with app.begin() as conn:
        conn.execute(
            text("SELECT set_config('app.claim_token', :t, true)"), {"t": token}
        )
        assert (
            list(conn.execute(text("SELECT tenant_id FROM free_crawls")).scalars())
            == []
        )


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
    tenant_id = _start(
        app, f"{uuid.uuid4().hex[:8]}.example.edu", uuid.uuid4().hex, uuid.uuid4().hex
    )
    with tenant_transaction(app, tenant_id) as conn:
        user_id = uuid.uuid4()
        conn.execute(
            text("SELECT set_config('app.user_id', :u, true)"), {"u": str(user_id)}
        )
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
