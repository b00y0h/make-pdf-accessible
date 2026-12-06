"""Postgres repositories for the API and worker (Enterprise Spec 2).

They keep the method names and the dict shapes of the MongoDB repositories
they replace, so callers change only their imports, and they run every query
as the current tenant (:mod:`services.shared.tenancy`), under row-level
security.
"""
