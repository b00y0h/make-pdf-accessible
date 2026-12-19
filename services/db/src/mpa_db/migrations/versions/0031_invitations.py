"""Team invitations for people who have not signed in yet.

Revision ID: 0031_invitations
Revises: 0030_usage_meters
Create Date: 2026-12-17
"""

from mpa_db.migrations.sqlfile import run_sql_file

revision = "0031_invitations"
down_revision = "0030_usage_meters"
branch_labels = None
depends_on = None


def upgrade() -> None:
    run_sql_file("0031_invitations.sql")


def downgrade() -> None:
    raise NotImplementedError("migrations are forward-only; restore a branch instead")
