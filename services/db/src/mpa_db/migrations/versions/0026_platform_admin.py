"""Platform admin read: operators list users and memberships across tenants.

Revision ID: 0026_platform_admin
Revises: 0025_evidence_revisions
Create Date: 2026-12-10
"""

from mpa_db.migrations.sqlfile import run_sql_file

revision = "0026_platform_admin"
down_revision = "0025_evidence_revisions"
branch_labels = None
depends_on = None


def upgrade() -> None:
    run_sql_file("0026_platform_admin.sql")


def downgrade() -> None:
    raise NotImplementedError("migrations are forward-only; restore a branch instead")
