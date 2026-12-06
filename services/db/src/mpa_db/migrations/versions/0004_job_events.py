"""The job timeline: job_events, mirrored from the job-events Queue.

Revision ID: 0004_job_events
Revises: 0003_api_cutover
Create Date: 2026-12-06
"""

from mpa_db.migrations.sqlfile import run_sql_file

revision = "0004_job_events"
down_revision = "0003_api_cutover"
branch_labels = None
depends_on = None


def upgrade() -> None:
    run_sql_file("0004_job_events.sql")


def downgrade() -> None:
    raise NotImplementedError("migrations are forward-only; restore a branch instead")
