"""Free website crawls from the marketing site, claimed with an account.

Revision ID: 0027_free_crawls
Revises: 0026_platform_admin
Create Date: 2026-12-11
"""

from mpa_db.migrations.sqlfile import run_sql_file

revision = "0027_free_crawls"
down_revision = "0026_platform_admin"
branch_labels = None
depends_on = None


def upgrade() -> None:
    run_sql_file("0027_free_crawls.sql")


def downgrade() -> None:
    raise NotImplementedError("migrations are forward-only; restore a branch instead")
