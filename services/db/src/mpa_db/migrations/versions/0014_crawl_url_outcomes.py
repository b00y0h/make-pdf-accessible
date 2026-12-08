"""Crawl URL outcomes: why each URL failed or was skipped, and when it was done.

Revision ID: 0014_crawl_url_outcomes
Revises: 0013_crawl_resilience
Create Date: 2026-12-08
"""

from mpa_db.migrations.sqlfile import run_sql_file

revision = "0014_crawl_url_outcomes"
down_revision = "0013_crawl_resilience"
branch_labels = None
depends_on = None


def upgrade() -> None:
    run_sql_file("0014_crawl_url_outcomes.sql")


def downgrade() -> None:
    raise NotImplementedError("migrations are forward-only; restore a branch instead")
