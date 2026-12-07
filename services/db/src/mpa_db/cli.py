"""``mpa-db``: migrate, check, set the app password and seed.

mpa-db setup              local one-shot: migrate, enable app_rw, check, seed
mpa-db migrate            alembic upgrade head as DATABASE_MIGRATOR_URL
mpa-db check-rls          fail if any table lacks forced RLS and a policy
mpa-db set-app-password   give app_rw LOGIN and the password in APP_RW_PASSWORD
                          (--role auth_rw: the auth Worker's role, AUTH_RW_PASSWORD)
mpa-db seed               demo tenant, user and API key (local databases only)
"""

from __future__ import annotations

import argparse
import os
import sys
from importlib import resources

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


def set_app_password(password: str, role: str = "app_rw") -> None:
    engine = create_engine(migrator_url(), poolclass=pool.NullPool)
    with engine.begin() as conn:
        enable_app_login(conn, password, role)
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
