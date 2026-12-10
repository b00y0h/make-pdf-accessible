"""Evidence pack revisions: a reviewed job gets a new signed pack beside its first.

Revision ID: 0025_evidence_revisions
Revises: 0024_stalled_jobs
Create Date: 2026-12-10
"""

from mpa_db.migrations.sqlfile import run_sql_file

revision = "0025_evidence_revisions"
down_revision = "0024_stalled_jobs"
branch_labels = None
depends_on = None


def upgrade() -> None:
    run_sql_file("0025_evidence_revisions.sql")


def downgrade() -> None:
    raise NotImplementedError("migrations are forward-only; restore a branch instead")
