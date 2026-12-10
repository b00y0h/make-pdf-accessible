"""Stalled jobs: a lookup policy for the sweep that fails jobs whose Workflow died.

Revision ID: 0024_stalled_jobs
Revises: 0023_object_keys
Create Date: 2026-12-10
"""

from mpa_db.migrations.sqlfile import run_sql_file

revision = "0024_stalled_jobs"
down_revision = "0023_object_keys"
branch_labels = None
depends_on = None


def upgrade() -> None:
    run_sql_file("0024_stalled_jobs.sql")


def downgrade() -> None:
    raise NotImplementedError("migrations are forward-only; restore a branch instead")
