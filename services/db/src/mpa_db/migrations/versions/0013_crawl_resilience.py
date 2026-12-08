"""Crawl resilience: frontier attempts, a failed crawl's reason, resumes.

Revision ID: 0013_crawl_resilience
Revises: 0012_billing
Create Date: 2026-12-08
"""

from mpa_db.migrations.sqlfile import run_sql_file

revision = "0013_crawl_resilience"
down_revision = "0012_billing"
branch_labels = None
depends_on = None


def upgrade() -> None:
    run_sql_file("0013_crawl_resilience.sql")


def downgrade() -> None:
    raise NotImplementedError("migrations are forward-only; restore a branch instead")
