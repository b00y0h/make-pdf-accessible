"""Audit log: a row for every change to the audited tables, written by triggers.

Revision ID: 0021_audit_log
Revises: 0020_retention_extensions
Create Date: 2026-12-09
"""

from mpa_db.migrations.sqlfile import run_sql_file

revision = "0021_audit_log"
down_revision = "0020_retention_extensions"
branch_labels = None
depends_on = None


def upgrade() -> None:
    run_sql_file("0021_audit_log.sql")


def downgrade() -> None:
    raise NotImplementedError("migrations are forward-only; restore a branch instead")
