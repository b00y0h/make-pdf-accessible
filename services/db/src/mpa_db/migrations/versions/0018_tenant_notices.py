"""Tenant notices: when each kind of account email last went out.

Revision ID: 0018_tenant_notices
Revises: 0017_job_queue
Create Date: 2026-12-09
"""

from mpa_db.migrations.sqlfile import run_sql_file

revision = "0018_tenant_notices"
down_revision = "0017_job_queue"
branch_labels = None
depends_on = None


def upgrade() -> None:
    run_sql_file("0018_tenant_notices.sql")


def downgrade() -> None:
    raise NotImplementedError("migrations are forward-only; restore a branch instead")
