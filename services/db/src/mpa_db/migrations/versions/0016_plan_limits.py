"""Plan limits: one row per plan (pages, concurrency, crawl cap).

Revision ID: 0016_plan_limits
Revises: 0015_two_factor
Create Date: 2026-12-08
"""

from mpa_db.migrations.sqlfile import run_sql_file

revision = "0016_plan_limits"
down_revision = "0015_two_factor"
branch_labels = None
depends_on = None


def upgrade() -> None:
    run_sql_file("0016_plan_limits.sql")


def downgrade() -> None:
    raise NotImplementedError("migrations are forward-only; restore a branch instead")
