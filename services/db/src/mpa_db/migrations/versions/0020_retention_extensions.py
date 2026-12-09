"""Retention extensions: a raised evidence retention, applied to stored packs.

Revision ID: 0020_retention_extensions
Revises: 0019_deletions
Create Date: 2026-12-09
"""

from mpa_db.migrations.sqlfile import run_sql_file

revision = "0020_retention_extensions"
down_revision = "0019_deletions"
branch_labels = None
depends_on = None


def upgrade() -> None:
    run_sql_file("0020_retention_extensions.sql")


def downgrade() -> None:
    raise NotImplementedError("migrations are forward-only; restore a branch instead")
