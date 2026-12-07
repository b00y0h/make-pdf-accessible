"""Turn on ``app_rw`` or ``auth_rw`` with a password (once per database branch).

The migration creates ``app_rw`` NOLOGIN with no password, so no secret lives in
a migration and a fresh branch cannot be used until someone sets one. The
password is sent as a SCRAM-SHA-256 verifier computed here, so the plaintext
never reaches the server or its statement log.
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import os

from psycopg import sql
from sqlalchemy import Connection

SCRAM_ITERATIONS = 4096


def scram_sha256_verifier(password: str, *, salt: bytes | None = None) -> str:
    """The value Postgres stores in ``pg_authid.rolpassword`` for SCRAM."""
    salt = salt if salt is not None else os.urandom(16)
    salted = hashlib.pbkdf2_hmac(
        "sha256", password.encode("utf-8"), salt, SCRAM_ITERATIONS
    )
    client_key = hmac.new(salted, b"Client Key", hashlib.sha256).digest()
    stored_key = hashlib.sha256(client_key).digest()
    server_key = hmac.new(salted, b"Server Key", hashlib.sha256).digest()

    def b64(b: bytes) -> str:
        return base64.b64encode(b).decode("ascii")

    return (
        f"SCRAM-SHA-256${SCRAM_ITERATIONS}:{b64(salt)}"
        f"${b64(stored_key)}:{b64(server_key)}"
    )


LOGIN_ROLES = ("app_rw", "auth_rw")


def enable_app_login(
    conn: Connection, password: str, role: str = "app_rw", *, plaintext: bool = False
) -> None:
    """``ALTER ROLE <role> LOGIN PASSWORD <verifier>``; run as the migrator.

    ``role`` is ``app_rw`` (API, pipeline) or ``auth_rw`` (the auth Worker).
    The password is sent as a SCRAM verifier, so it never reaches the server's
    statement log, except with ``plaintext``: Neon's control plane refuses
    verifiers ("Neon only supports being given plaintext passwords").
    """
    if role not in LOGIN_ROLES:
        raise ValueError(f"role must be one of {', '.join(LOGIN_ROLES)}")
    if len(password) < 8:
        raise ValueError(f"the {role} password must be at least 8 characters")
    statement = sql.SQL("ALTER ROLE {} WITH LOGIN PASSWORD {}").format(
        sql.Identifier(role),
        sql.Literal(password if plaintext else scram_sha256_verifier(password)),
    )
    dbapi = conn.connection.dbapi_connection
    if dbapi is None:  # pragma: no cover
        raise RuntimeError("no DBAPI connection")
    cur = dbapi.cursor()
    try:
        cur.execute(statement)
    finally:
        cur.close()
