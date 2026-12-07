"""Scheduled re-crawls: sites.schedule presets, next_crawl_at and the
due-sites lookup policy.

Revision ID: 0008_schedules
Revises: 0007_crawler
Create Date: 2026-12-07
"""

from mpa_db.migrations.sqlfile import run_sql_file

revision = "0008_schedules"
down_revision = "0007_crawler"
branch_labels = None
depends_on = None


def upgrade() -> None:
    run_sql_file("0008_schedules.sql")


def downgrade() -> None:
    raise NotImplementedError("migrations are forward-only; restore a branch instead")
