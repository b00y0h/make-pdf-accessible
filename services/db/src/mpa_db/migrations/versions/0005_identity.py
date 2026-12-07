"""Sign-in and campus SSO: the auth schema, auth_rw, tenant_domains, sso_connections.

Revision ID: 0005_identity
Revises: 0004_job_events
Create Date: 2026-12-07
"""

from mpa_db.migrations.sqlfile import run_sql_file

revision = "0005_identity"
down_revision = "0004_job_events"
branch_labels = None
depends_on = None


def upgrade() -> None:
    run_sql_file("0005_identity.sql")


def downgrade() -> None:
    raise NotImplementedError("migrations are forward-only; restore a branch instead")
