"""Core tenancy: app_rw role, tenants, users, identities, memberships, api_keys.

Revision ID: 0001_core
Revises:
Create Date: 2026-12-06
"""

from mpa_db.migrations.sqlfile import run_sql_file

revision = "0001_core"
down_revision = None
branch_labels = None
depends_on = None


def upgrade() -> None:
    run_sql_file("0001_core.sql")


def downgrade() -> None:
    raise NotImplementedError("migrations are forward-only; restore a branch instead")
