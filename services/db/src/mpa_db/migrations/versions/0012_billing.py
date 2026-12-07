"""Billing: the starter plan, Stripe billing accounts and per-job usage.

Revision ID: 0012_billing
Revises: 0011_inventory_drift
Create Date: 2026-12-07
"""

from mpa_db.migrations.sqlfile import run_sql_file

revision = "0012_billing"
down_revision = "0011_inventory_drift"
branch_labels = None
depends_on = None


def upgrade() -> None:
    run_sql_file("0012_billing.sql")


def downgrade() -> None:
    raise NotImplementedError("migrations are forward-only; restore a branch instead")
