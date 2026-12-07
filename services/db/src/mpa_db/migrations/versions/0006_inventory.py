"""Inventory and triage: sites, crawls, inventory_items, inventory_links,
triage_decisions, analytics_imports, crawl_frontier.

Revision ID: 0006_inventory
Revises: 0005_identity
Create Date: 2026-12-07
"""

from mpa_db.migrations.sqlfile import run_sql_file

revision = "0006_inventory"
down_revision = "0005_identity"
branch_labels = None
depends_on = None


def upgrade() -> None:
    run_sql_file("0006_inventory.sql")


def downgrade() -> None:
    raise NotImplementedError("migrations are forward-only; restore a branch instead")
