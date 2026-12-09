"""Object keys: the wrapped SSE-C data key of each R2 object prefix.

Revision ID: 0023_object_keys
Revises: 0022_audit_exports
Create Date: 2026-12-09
"""

from mpa_db.migrations.sqlfile import run_sql_file

revision = "0023_object_keys"
down_revision = "0022_audit_exports"
branch_labels = None
depends_on = None


def upgrade() -> None:
    run_sql_file("0023_object_keys.sql")


def downgrade() -> None:
    raise NotImplementedError("migrations are forward-only; restore a branch instead")
