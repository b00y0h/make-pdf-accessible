"""Columns and tables the existing API needs to leave MongoDB.

Revision ID: 0003_api_cutover
Revises: 0002_documents_jobs
Create Date: 2026-12-06
"""

from mpa_db.migrations.sqlfile import run_sql_file

revision = "0003_api_cutover"
down_revision = "0002_documents_jobs"
branch_labels = None
depends_on = None


def upgrade() -> None:
    run_sql_file("0003_api_cutover.sql")


def downgrade() -> None:
    raise NotImplementedError("migrations are forward-only; restore a branch instead")
