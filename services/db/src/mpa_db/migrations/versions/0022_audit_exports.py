"""Audit exports: one row per tenant and month exported to the Object Lock bucket.

Revision ID: 0022_audit_exports
Revises: 0021_audit_log
Create Date: 2026-12-09
"""

from mpa_db.migrations.sqlfile import run_sql_file

revision = "0022_audit_exports"
down_revision = "0021_audit_log"
branch_labels = None
depends_on = None


def upgrade() -> None:
    run_sql_file("0022_audit_exports.sql")


def downgrade() -> None:
    raise NotImplementedError("migrations are forward-only; restore a branch instead")
