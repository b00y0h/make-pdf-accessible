"""Alembic environment: online migrations only, one transaction per migration."""

from __future__ import annotations

from alembic import context
from sqlalchemy import create_engine, pool

from mpa_db.urls import migrator_url

config = context.config
url = config.get_main_option("sqlalchemy.url") or migrator_url()

engine = create_engine(url, poolclass=pool.NullPool)
with engine.connect() as connection:
    context.configure(
        connection=connection,
        transaction_per_migration=True,
    )
    with context.begin_transaction():
        context.run_migrations()
engine.dispose()
