"""Fail when a table can be read without a tenant boundary (ADR-0008 follow-up).

Every table in ``public`` except Alembic's bookkeeping must have row-level
security enabled and forced and at least one policy, and ``app_rw`` must not be
able to bypass it; nor may ``auth_rw``. CI runs this after ``alembic upgrade head``.
"""

from __future__ import annotations

from dataclasses import dataclass

from sqlalchemy import Connection, text

EXEMPT = frozenset({"alembic_version"})
# Roles that serve requests: neither may bypass row-level security. auth_rw
# (migration 0005) is the auth Worker's; it also reads the `auth` schema.
APP_ROLES = ("app_rw", "auth_rw")


@dataclass(frozen=True)
class Problem:
    table: str
    issue: str

    def __str__(self) -> str:
        return f"{self.table}: {self.issue}"


def find_problems(conn: Connection, schema: str = "public") -> list[Problem]:
    problems: list[Problem] = []
    rows = conn.execute(
        text("""
            SELECT c.relname AS table,
                   c.relrowsecurity AS enabled,
                   c.relforcerowsecurity AS forced,
                   (SELECT count(*) FROM pg_policy p WHERE p.polrelid = c.oid)
                     AS policies,
                   EXISTS (
                     SELECT 1 FROM pg_attribute a
                     WHERE a.attrelid = c.oid AND a.attname = 'tenant_id'
                       AND NOT a.attisdropped
                   ) AS has_tenant_id,
                   EXISTS (
                     SELECT 1 FROM pg_policy p
                     WHERE p.polrelid = c.oid
                       AND pg_get_expr(p.polqual, p.polrelid)
                           LIKE '%app_current_tenant_id()%'
                   ) AS tenant_policy
            FROM pg_class c
            JOIN pg_namespace n ON n.oid = c.relnamespace
            WHERE n.nspname = :schema AND c.relkind IN ('r', 'p')
            ORDER BY c.relname
            """),
        {"schema": schema},
    ).all()
    for r in rows:
        if r.table in EXEMPT:
            continue
        if not r.enabled:
            problems.append(Problem(r.table, "row level security is not enabled"))
        if not r.forced:
            problems.append(Problem(r.table, "row level security is not forced"))
        if r.policies == 0:
            problems.append(Problem(r.table, "has no policy"))
        elif r.has_tenant_id and not r.tenant_policy:
            problems.append(
                Problem(
                    r.table, "has tenant_id but no policy on app_current_tenant_id()"
                )
            )

    for name in APP_ROLES:
        role = conn.execute(
            text(
                "SELECT rolsuper, rolbypassrls,"
                " EXISTS (SELECT 1 FROM pg_auth_members m WHERE m.member = r.oid)"
                " AS is_member FROM pg_roles r WHERE rolname = :name"
            ),
            {"name": name},
        ).one_or_none()
        if role is None:
            problems.append(Problem(name, "role does not exist"))
            continue
        if role.rolsuper or role.rolbypassrls:
            problems.append(Problem(name, "can bypass row level security"))
        if role.is_member:
            problems.append(Problem(name, "is a member of another role"))
    return problems
