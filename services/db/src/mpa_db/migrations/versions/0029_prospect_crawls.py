"""Prospect crawls started by an operator, and claiming crawls by e-mail sign-in.

Revision ID: 0029_prospect_crawls
Revises: 0028_free_crawls
Create Date: 2026-12-17
"""

from mpa_db.migrations.sqlfile import run_sql_file

revision = "0029_prospect_crawls"
down_revision = "0028_free_crawls"
branch_labels = None
depends_on = None


def upgrade() -> None:
    run_sql_file("0029_prospect_crawls.sql")


def downgrade() -> None:
    raise NotImplementedError("migrations are forward-only; restore a branch instead")
