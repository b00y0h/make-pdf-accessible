"""Frontier purge: lookup policies that let the hourly cron delete expired
crawl_frontier rows of finished crawls.

Revision ID: 0010_frontier_purge
Revises: 0009_integrations
Create Date: 2026-12-07
"""

from mpa_db.migrations.sqlfile import run_sql_file

revision = "0010_frontier_purge"
down_revision = "0009_integrations"
branch_labels = None
depends_on = None


def upgrade() -> None:
    run_sql_file("0010_frontier_purge.sql")


def downgrade() -> None:
    raise NotImplementedError("migrations are forward-only; restore a branch instead")
