"""Usage meters: per job, stage and meter (pages, busy time, model tokens).

Revision ID: 0030_usage_meters
Revises: 0029_prospect_crawls
Create Date: 2026-12-17
"""

from mpa_db.migrations.sqlfile import run_sql_file

revision = "0030_usage_meters"
down_revision = "0029_prospect_crawls"
branch_labels = None
depends_on = None


def upgrade() -> None:
    run_sql_file("0030_usage_meters.sql")


def downgrade() -> None:
    raise NotImplementedError("migrations are forward-only; restore a branch instead")
