"""Deletions: requests to delete a tenant's data, kept as certificates.

Revision ID: 0019_deletions
Revises: 0018_tenant_notices
Create Date: 2026-12-09
"""

from mpa_db.migrations.sqlfile import run_sql_file

revision = "0019_deletions"
down_revision = "0018_tenant_notices"
branch_labels = None
depends_on = None


def upgrade() -> None:
    run_sql_file("0019_deletions.sql")


def downgrade() -> None:
    raise NotImplementedError("migrations are forward-only; restore a branch instead")
