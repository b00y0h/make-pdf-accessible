# Pipeline Worker

The `remediate` Workflow, the `/v1/jobs` API and the `job-events` consumer (ADR-0013, Pipeline Spec 5), in TypeScript on Cloudflare Workers.

| File               | What it holds                                                                                             |
| ------------------ | --------------------------------------------------------------------------------------------------------- |
| `src/api.ts`       | Ingest (hash, encrypted-PDF check, content-hash cache) and the jobs routes                                |
| `src/remediate.ts` | The Workflow: split, per-page tag steps bounded by the tier's page concurrency, merge, validate, evidence |
| `src/pipeline.ts`  | The `pipeline` Container class and the client that calls it (or `PIPELINE_URL` locally)                   |
| `src/store.ts`     | SQL for `documents`, `jobs`, `page_tasks`, `artifact_index`, `evidence_packs` (schema in `services/db`)   |
| `src/db.ts`        | Postgres through Hyperdrive; every transaction sets `app.tenant_id` first for row-level security          |
| `src/keys.ts`      | The tenant-prefixed R2 key layout, kept identical to `mpa_pipeline.storage.keys`                          |
| `src/recipe.ts`    | The recipe fingerprint, kept identical to `mpa_pipeline.recipe`                                           |
| `src/console.ts`   | The local test console served at `/`                                                                      |

Run the whole pipeline with `make local` from the repository root; see `docs/LOCAL-PIPELINE.md`.

```bash
pnpm install --ignore-workspace   # this package is not in the pnpm workspace, like infra/alchemy
pnpm typecheck
pnpm test                         # unit tests; make local-e2e tests the running stack
```

`wrangler.jsonc` is the local configuration only. Deployed stages get their bindings from Alchemy (`infra/alchemy`).
