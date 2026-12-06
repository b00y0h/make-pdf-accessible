"""Run a migration's plain SQL file inside Alembic's transaction."""

from __future__ import annotations

from importlib import resources

from alembic import op


def read_sql(name: str) -> str:
    return (resources.files("mpa_db.migrations") / "sql" / name).read_text("utf-8")


def run_sql_file(name: str) -> None:
    """Execute every statement in ``sql/<name>``.

    The file goes to the driver as one simple-protocol query (no parameters),
    so it may hold many statements and dollar-quoted function bodies.
    """
    sql = read_sql(name)
    dbapi = op.get_bind().connection.dbapi_connection
    if dbapi is None:  # pragma: no cover - a live migration always has one
        raise RuntimeError("no DBAPI connection")
    cur = dbapi.cursor()
    try:
        cur.execute(sql)
    finally:
        cur.close()
