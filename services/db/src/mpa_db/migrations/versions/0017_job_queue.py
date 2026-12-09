"""Job queue: jobs past the plan's concurrent-job limit wait their turn.

Revision ID: 0017_job_queue
Revises: 0016_plan_limits
Create Date: 2026-12-09
"""

from mpa_db.migrations.sqlfile import run_sql_file

revision = "0017_job_queue"
down_revision = "0016_plan_limits"
branch_labels = None
depends_on = None


def upgrade() -> None:
    run_sql_file("0017_job_queue.sql")


def downgrade() -> None:
    raise NotImplementedError("migrations are forward-only; restore a branch instead")
