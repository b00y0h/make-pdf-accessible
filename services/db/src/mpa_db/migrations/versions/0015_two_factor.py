"""Two-step sign-in: BetterAuth two-factor (TOTP) tables in the auth schema.

Revision ID: 0015_two_factor
Revises: 0014_crawl_url_outcomes
Create Date: 2026-12-08
"""

from mpa_db.migrations.sqlfile import run_sql_file

revision = "0015_two_factor"
down_revision = "0014_crawl_url_outcomes"
branch_labels = None
depends_on = None


def upgrade() -> None:
    run_sql_file("0015_two_factor.sql")


def downgrade() -> None:
    raise NotImplementedError("migrations are forward-only; restore a branch instead")
