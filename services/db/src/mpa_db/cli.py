"""``mpa-db``: migrate, check, set the app password and seed.

mpa-db setup              local one-shot: migrate, enable app_rw, check, seed
mpa-db migrate            alembic upgrade head as DATABASE_MIGRATOR_URL
mpa-db check-rls          fail if any table lacks forced RLS and a policy
mpa-db set-app-password   give app_rw LOGIN and the password in APP_RW_PASSWORD
                          (--role auth_rw: the auth Worker's role, AUTH_RW_PASSWORD)
mpa-db seed               demo tenant, user and API key (local databases only)

Deployed (the ``database`` workflow and the infrastructure deploy; mpa_db.deployed):
mpa-db deploy             migrate, enable app_rw and auth_rw (passwords derived from
                          the migrator URL unless APP_RW_PASSWORD is set), check RLS
mpa-db app-env            put DATABASE_APP_URL, DATABASE_APP_POOLED_URL and
                          DATABASE_AUTH_URL, masked, in $GITHUB_ENV for later steps
mpa-db provision-test-tenant --slug S --plan P --api-key-sha256 H [--site URL]
                          a tenant and an API key (given by its hash) for trying a stage
mpa-db smoke-env --site URL
                          the CI smoke tenant (ci-smoke) and site; exports SMOKE_API_KEY
                          (derived, masked) and SMOKE_SITE_ID to $GITHUB_ENV
"""

from __future__ import annotations

import argparse
import os
import sys
from importlib import resources
from urllib.parse import unquote, urlsplit

from alembic.config import Config
from sqlalchemy import create_engine, pool
from sqlalchemy.engine import make_url

from mpa_db.engine import make_engine
from mpa_db.rls_check import find_problems
from mpa_db.roles import enable_app_login
from mpa_db.seed import DEMO_PASSWORD, seed_demo, seed_demo_sign_in
from mpa_db.urls import LOCAL_APP_PASSWORD, LOCAL_AUTH_PASSWORD, app_url, migrator_url

LOCAL_HOSTS = frozenset(
    {"localhost", "127.0.0.1", "::1", "postgres", "host.docker.internal"}
)


def _alembic_config() -> Config:
    cfg = Config()
    cfg.set_main_option(
        "script_location", str(resources.files("mpa_db") / "migrations")
    )
    cfg.set_main_option("sqlalchemy.url", migrator_url().replace("%", "%%"))
    return cfg


def migrate() -> None:
    from alembic import command

    command.upgrade(_alembic_config(), "head")


def check_rls() -> int:
    engine = create_engine(migrator_url(), poolclass=pool.NullPool)
    with engine.connect() as conn:
        problems = find_problems(conn)
    engine.dispose()
    for p in problems:
        print(f"RLS check: {p}", file=sys.stderr)
    if problems:
        return 1
    print("RLS check: every table has forced row level security and a policy")
    return 0


def needs_plaintext_password(url: str) -> bool:
    """Neon takes role passwords only in plain text (over TLS); see enable_app_login."""
    host = (make_url(url).host or "").lower()
    return host.endswith(".neon.tech")


def set_app_password(password: str, role: str = "app_rw") -> None:
    url = migrator_url()
    engine = create_engine(url, poolclass=pool.NullPool)
    with engine.begin() as conn:
        enable_app_login(conn, password, role, plaintext=needs_plaintext_password(url))
    engine.dispose()


def _require_local(url: str) -> None:
    host = make_url(url).host or "localhost"
    if host not in LOCAL_HOSTS and os.environ.get("MPA_DB_ALLOW_REMOTE_SEED") != "1":
        raise SystemExit(
            f"refusing to seed {host}: the demo data and API key are for local "
            "databases only (set MPA_DB_ALLOW_REMOTE_SEED=1 to override)"
        )


def seed() -> None:
    _require_local(app_url())
    _require_local(migrator_url())
    engine = make_engine()
    owner = create_engine(migrator_url(), poolclass=pool.NullPool)
    result = seed_demo(engine)
    seed_demo_sign_in(owner, engine)
    owner.dispose()
    engine.dispose()
    print("Seeded local demo data:")
    print(f"  tenant   {result.tenant_id}  (slug {result.tenant_slug})")
    print(f"  user     {result.user_id}  ({result.user_email}, owner)")
    print(f"  sign in  {result.user_email} / {DEMO_PASSWORD}  (auth Worker, :8788)")
    print(f"  API key  {result.api_key}")
    print(f"  app URL  {app_url().replace('+psycopg', '')}")


def _deployed(args: argparse.Namespace) -> int:
    from mpa_db import deployed

    raw = os.environ.get("DATABASE_MIGRATOR_URL")
    if not raw:
        raise SystemExit("set DATABASE_MIGRATOR_URL")
    urls = deployed.app_urls(raw, os.environ.get("APP_RW_PASSWORD") or None)
    if args.command == "deploy":
        migrate()
        set_app_password(unquote(urlsplit(urls.direct).password or ""))
        set_app_password(unquote(urlsplit(urls.auth).password or ""), "auth_rw")
        print("migrated; app_rw and auth_rw can log in")
        return check_rls()
    if args.command == "app-env":
        deployed.export_github_env(urls)
        return 0
    engine = make_engine(urls.direct)
    try:
        if args.command == "smoke-env":
            key = deployed.smoke_api_key(raw)
            smoke = deployed.provision_test_tenant(
                engine,
                slug="ci-smoke",
                name="CI smoke test",
                plan="team",  # not capped by the free 50 pages (allowance.ts)
                api_key_sha256=deployed.sha256_hex(key),
                site_url=args.site,
            )
            assert smoke.site_id is not None
            deployed.export_smoke_env(key, smoke.site_id)
            print(f"smoke tenant {smoke.tenant_id}, site {smoke.site_id}")
            return 0
        result = deployed.provision_test_tenant(
            engine,
            slug=args.slug,
            name=args.name,
            plan=args.plan,
            api_key_sha256=args.api_key_sha256,
            site_url=args.site,
        )
    finally:
        engine.dispose()
    print(f"test tenant {result.tenant_id} ({args.slug}, {args.plan}) and its key")
    if result.site_id:
        print(f"site {result.site_id}")
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="mpa-db", description=__doc__.splitlines()[0])
    sub = parser.add_subparsers(dest="command", required=True)
    sub.add_parser("setup", help="local: migrate, enable app_rw, check, seed")
    sub.add_parser("migrate", help="apply migrations up to head")
    sub.add_parser("check-rls", help="fail if a table lacks forced RLS or a policy")
    pw = sub.add_parser(
        "set-app-password",
        help="enable app_rw (or --role auth_rw) with the password in"
        " APP_RW_PASSWORD (AUTH_RW_PASSWORD)",
    )
    pw.add_argument("--role", choices=("app_rw", "auth_rw"), default="app_rw")
    sub.add_parser("seed", help="seed the local demo tenant")
    sub.add_parser("deploy", help="deployed: migrate, enable app_rw, check RLS")
    sub.add_parser("app-env", help="deployed: export the app URLs to $GITHUB_ENV")
    pt = sub.add_parser(
        "provision-test-tenant", help="deployed: a test tenant and API key"
    )
    pt.add_argument("--slug", required=True)
    pt.add_argument("--name", default="Deployed test tenant")
    pt.add_argument(
        "--plan",
        choices=("free", "starter", "team", "campus", "system"),
        default="team",
    )
    pt.add_argument("--api-key-sha256", required=True)
    pt.add_argument("--site", help="also add this site to the tenant")
    sm = sub.add_parser("smoke-env", help="deployed: the CI smoke tenant, site and key")
    sm.add_argument("--site", required=True)
    args = parser.parse_args(argv)

    if args.command == "migrate":
        migrate()
        return 0
    if args.command == "check-rls":
        return check_rls()
    if args.command == "set-app-password":
        var = "AUTH_RW_PASSWORD" if args.role == "auth_rw" else "APP_RW_PASSWORD"
        password = os.environ.get(var)
        if not password:
            raise SystemExit(f"set {var} to the new {args.role} password")
        set_app_password(password, args.role)
        print(f"{args.role} can now log in")
        return 0
    if args.command == "seed":
        seed()
        return 0
    if args.command in ("deploy", "app-env", "provision-test-tenant", "smoke-env"):
        return _deployed(args)
    if args.command == "setup":
        _require_local(migrator_url())
        migrate()
        set_app_password(os.environ.get("APP_RW_PASSWORD", LOCAL_APP_PASSWORD))
        set_app_password(
            os.environ.get("AUTH_RW_PASSWORD", LOCAL_AUTH_PASSWORD), "auth_rw"
        )
        if check_rls() != 0:
            return 1
        seed()
        return 0
    parser.error(f"unknown command {args.command}")  # pragma: no cover
    return 2


if __name__ == "__main__":  # pragma: no cover
    sys.exit(main())
