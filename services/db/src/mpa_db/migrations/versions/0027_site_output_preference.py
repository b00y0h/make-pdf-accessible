"""Per-site output preference: sites.output_preference (rules, convert_html or
remediate_pdf), read by triage ahead of R-HTML-01.

Revision ID: 0027_site_output_preference
Revises: 0026_platform_admin
Create Date: 2026-12-10
"""

from mpa_db.migrations.sqlfile import run_sql_file

revision = "0027_site_output_preference"
down_revision = "0026_platform_admin"
branch_labels = None
depends_on = None


def upgrade() -> None:
    run_sql_file("0027_site_output_preference.sql")


def downgrade() -> None:
    raise NotImplementedError("migrations are forward-only; restore a branch instead")
