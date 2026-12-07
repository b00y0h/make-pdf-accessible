"""inventory.drift: webhook endpoints may subscribe to drift after a re-crawl.

Revision ID: 0011_inventory_drift
Revises: 0010_frontier_purge
Create Date: 2026-12-07
"""

from mpa_db.migrations.sqlfile import run_sql_file

revision = "0011_inventory_drift"
down_revision = "0010_frontier_purge"
branch_labels = None
depends_on = None


def upgrade() -> None:
    run_sql_file("0011_inventory_drift.sql")


def downgrade() -> None:
    raise NotImplementedError("migrations are forward-only; restore a branch instead")
