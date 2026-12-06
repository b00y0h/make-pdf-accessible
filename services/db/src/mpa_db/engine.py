"""Engine construction for the API, pipeline Containers and scripts."""

from __future__ import annotations

from typing import Any

from sqlalchemy import Engine, create_engine

from mpa_db.urls import app_url, sqlalchemy_url


def make_engine(
    url: str | None = None, *, pooled: bool = False, **kwargs: Any
) -> Engine:
    """Create an engine connected as ``app_rw``.

    ``pooled=True`` is for Neon's ``-pooler`` endpoint (PgBouncer in transaction
    mode): psycopg's server-side prepared statements are turned off, because
    consecutive transactions may land on different server connections.
    """
    connect_args: dict[str, Any] = dict(kwargs.pop("connect_args", {}))
    if pooled:
        connect_args.setdefault("prepare_threshold", None)
    return create_engine(
        sqlalchemy_url(url) if url else app_url(),
        pool_pre_ping=True,
        connect_args=connect_args,
        **kwargs,
    )
