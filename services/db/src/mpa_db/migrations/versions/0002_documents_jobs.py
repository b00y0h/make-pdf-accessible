"""Documents, jobs, artifacts, review, evidence and pipeline state tables.

Revision ID: 0002_documents_jobs
Revises: 0001_core
Create Date: 2026-12-06
"""

from mpa_db.migrations.sqlfile import run_sql_file

revision = "0002_documents_jobs"
down_revision = "0001_core"
branch_labels = None
depends_on = None


def upgrade() -> None:
    run_sql_file("0002_documents_jobs.sql")


def downgrade() -> None:
    raise NotImplementedError("migrations are forward-only; restore a branch instead")
