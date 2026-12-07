"""Crawler state: alternate URLs on items, waiting referrers and order in
crawl_frontier.

Revision ID: 0007_crawler
Revises: 0006_inventory
Create Date: 2026-12-07
"""

from mpa_db.migrations.sqlfile import run_sql_file

revision = "0007_crawler"
down_revision = "0006_inventory"
branch_labels = None
depends_on = None


def upgrade() -> None:
    run_sql_file("0007_crawler.sql")


def downgrade() -> None:
    raise NotImplementedError("migrations are forward-only; restore a branch instead")
