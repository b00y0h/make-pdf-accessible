# mpa-db: the Postgres system of record

Migrations, row-level security and the tenant transaction helper for the API,
the pipeline Containers and scripts (Enterprise Specs 1 and 2, ADR-0006,
ADR-0008). Production runs on Neon; local development runs Postgres 17 in
Docker Compose with the same roles.

## Local quick start

```bash
make db-up        # start Postgres, migrate, enable app_rw, check RLS, seed
make db-psql      # psql as app_rw
make test-db      # this package's tests against the local server
make db-reset     # throw the local database away and start again
```

`make dev` and `make up` do `db-up` for you.

| What                | Value                                                              |
| ------------------- | ------------------------------------------------------------------ |
| App connection      | `postgresql://app_rw:app_rw_dev@localhost:5432/mpa`                |
| Migrator connection | `postgresql://migrator:migrator_dev@localhost:5432/mpa`            |
| Demo tenant         | `00000000-0000-4000-8000-000000000001` (slug `demo`)               |
| Demo user           | `00000000-0000-4000-8000-000000000002` (`demo@example.com`, owner) |
| Demo API key        | `mpa_dev_demo_0000000000000000000000000000`                        |

Try the API as the demo tenant: `curl -H "X-API-Key: mpa_dev_demo_0000000000000000000000000000" localhost:8000/v1/documents`.

The demo data is for local databases only; `mpa-db seed` refuses any other host.

## Roles

| Role       | Who                                  | Can                                               |
| ---------- | ------------------------------------ | ------------------------------------------------- |
| `migrator` | Database owner (Neon console role)   | DDL; runs `mpa-db migrate` on the direct endpoint |
| `app_rw`   | API, pipeline Containers, Hyperdrive | Data access only, always under RLS                |

Migration `0001_core` creates `app_rw` with `NOLOGIN`, no password and
`NOBYPASSRLS`, and fails if it is a superuser, can bypass RLS or belongs to any
other role (Neon console roles join `neon_superuser`, which can). It is turned
on once per database branch:

```bash
DATABASE_MIGRATOR_URL=... APP_RW_PASSWORD=... mpa-db set-app-password
```

The password is sent as a SCRAM-SHA-256 verifier computed locally, so the
plaintext never reaches the server. A Neon branch copies its parent's roles and
passwords, which is why staging is created empty rather than branched from dev.

## Tenant context

Every table has row-level security **enabled and forced**. Policies read
transaction-local settings:

| Setting                                         | Set by                    | Opens                                          |
| ----------------------------------------------- | ------------------------- | ---------------------------------------------- |
| `app.tenant_id`                                 | every tenant transaction  | the tenant's rows in every table               |
| `app.user_id`                                   | signed-in user requests   | the user's own row, identities and memberships |
| `app.api_key_hash`                              | API key resolution        | the one `api_keys` row with that hash          |
| `app.identity_provider`, `app.identity_subject` | sign-in                   | the one matching `user_identities` row         |
| `app.integration_id`                            | plugin registration check | the one matching `client_registrations` record |

The first statement of every transaction is

```sql
SELECT set_config('app.tenant_id', $1, true);  -- true = SET LOCAL
```

never a session-level `SET`, so a pooled connection (Hyperdrive, Neon's
PgBouncer, SQLAlchemy's pool) cannot carry one tenant into another's request.
With no context a query sees no rows and a write fails its policy check.

Python callers use the helper:

```python
from mpa_db import make_engine, tenant_transaction

engine = make_engine()                      # DATABASE_URL, as app_rw
with tenant_transaction(engine, tenant_id) as conn:
    conn.execute(...)
```

`make_engine(pooled=True)` is for Neon's `-pooler` endpoint. TypeScript Workers
issue the same `set_config` call at the start of each transaction through
Hyperdrive.

The API and worker don't call it directly: `services/shared/tenancy.py` keeps
the caller's tenant in a request-scoped context (set by the API's auth
dependencies, or by the worker from its task's `tenant_id`), and the
repositories in `services/shared/repositories/` open every transaction with
`tenant_tx()`. Their tests (`services/shared/tests`) run against the same
throwaway database.

Foreign keys between tenant-scoped tables are composite (`tenant_id`, `id`), so
a row cannot reference another tenant's parent even with a wrong id.

## Migrations

Alembic, with each revision running a plain SQL file from
`src/mpa_db/migrations/sql/`. Migrations are forward-only.

| Revision              | Creates                                                                                                                                                                                                                                                                         |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `0001_core`           | `app_rw`; `tenants`, `users`, `user_identities`, `memberships`, `api_keys`; context helpers and policies                                                                                                                                                                        |
| `0002_documents_jobs` | `documents`, `jobs`, `page_tasks`, `artifact_index`, `artifacts`, `review_items`, `evidence_packs`, `document_locations`, `idempotency_keys`                                                                                                                                    |
| `0003_api_cutover`    | The columns the existing API reads on `documents` and `api_keys` (`documents.sha256` becomes nullable until the bytes are hashed); `demo_sessions`; `api_records` (alt text, AI feedback and calibration, client registrations); the `public-demo` tenant for anonymous uploads |
| `0004_job_events`     | `job_events`: the job timeline the job-events Queue consumer mirrors (stage, page attempt and retry events, with timings and the engine per page)                                                                                                                               |

To add one: write `sql/NNNN_name.sql` and a revision file beside the others
(copy one; `down_revision` is the previous revision). Every new table needs
`ENABLE` and `FORCE ROW LEVEL SECURITY`, a policy and explicit grants to
`app_rw`; `mpa-db check-rls` (run by `setup` and by CI) fails otherwise, and
fails a table with a `tenant_id` column whose policies never mention
`app_current_tenant_id()`.

## Commands

```text
mpa-db setup              local: migrate, enable app_rw, check RLS, seed
mpa-db migrate            upgrade to head as DATABASE_MIGRATOR_URL
mpa-db check-rls          fail if a table lacks forced RLS or a tenant policy
mpa-db set-app-password   enable app_rw with APP_RW_PASSWORD
mpa-db seed               demo tenant, user and API key (local hosts only)
```

Running against Neon is a deliberate, manual step with the migrator URL from
the environment's GitHub secrets (`DATABASE_MIGRATOR_URL`); nothing in CI
touches a Neon branch.

## Tests

`pytest` creates a throwaway database, migrates it as a non-superuser owner and
connects as `app_rw`. It reads `MPA_DB_TEST_URL` (default: the local
`migrator`) and skips when no server answers, unless
`MPA_DB_REQUIRE_DATABASE=1`, as in CI.
