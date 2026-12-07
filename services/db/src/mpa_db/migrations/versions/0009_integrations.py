"""Integrations: webhook endpoints and deliveries, connectors and publications.

Revision ID: 0009_integrations
Revises: 0008_schedules
Create Date: 2026-12-07
"""

from mpa_db.migrations.sqlfile import run_sql_file

revision = "0009_integrations"
down_revision = "0008_schedules"
branch_labels = None
depends_on = None


def upgrade() -> None:
    run_sql_file("0009_integrations.sql")


def downgrade() -> None:
    raise NotImplementedError("migrations are forward-only; restore a branch instead")
