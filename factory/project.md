# Factory profile — Make PDF Accessible

Written by the factory's surveyor on 2026-12-06; resurveyed by hand on 2026-12-10, after the
move to Cloudflare Workers (ADR-0013), Postgres on Neon and the auth Worker. **Edit it freely.** Every factory agent reads
this file before working, and it wins over their generic briefs wherever they differ.

## Settings

| Setting | Value | Evidence |
|---|---|---|
| Name | Make PDF Accessible (repo `b00y0h/make-pdf-accessible`; the dashboard package is branded AccessPDF) | `README.md`, `apps/marketing` (makepdfaccessible.com) |
| Base branch | `main` on `origin` | `gh api repos/b00y0h/make-pdf-accessible` `default_branch: main` (2026-12-10) |
| Host | `github` + `gh` | `origin` = `https://github.com/b00y0h/make-pdf-accessible.git` |
| Merge mode | `auto-merge`, merge commits (`gh pr merge --auto --merge`) | Ruleset "main required checks" (id 24866920, active, target `~DEFAULT_BRANCH`, no bypass actors) requires status check `All Required Checks` (from `.github/workflows/required-checks.yml`, runs on every `pull_request`). `allow_auto_merge: true`. Allowed methods: merge, squash, rebase; `CLAUDE.md` says use a merge commit. `delete_branch_on_merge: true`. The "main branch protection" ruleset (id 8046071: deletion, non-fast-forward, pull request, Copilot review) still has an empty `include`, so it targets nothing (checked 2026-12-10). |
| Branch names | `<type>/<kebab-summary>` with type `feature`, `fix`, `docs` or `chore` (history also shows `ci/` and `update/`). No functional prefixes: no workflow filters on branch name. **Never** `factory/`, and never any name containing `claude` or another AI tool or model name. | `CLAUDE.md` "Git Identity and Attribution"; merged PRs #280–#298 (`feature/dashboard-on-cloudflare`, `fix/pipeline-subrequest-limit`, `chore/retire-celery-worker`, `ci/job-report`, `docs/pdfix-call-2026-12-10`); no `head_ref`/branch-name rules in `.github/workflows/*` |
| Previews | Marketing site only, manual: `gh workflow run marketing-site.yml --ref <branch> -f environment=dev` (or `staging`) deploys any branch to that stage's Cloudflare Worker on `workers.dev` (the URL is on the deploy job's `<env>-web` environment). Nothing deploys automatically for a PR. The pipeline, auth and API Workers and the dashboard deploy only through `infra-ci.yml` dispatch, which refuses any ref but `main` ("Deploy only from main"), so they have no branch previews; locally, `make local` runs them. | `.github/workflows/marketing-site.yml` header; `infra-ci.yml` "Resolve stage and role"; `infra/alchemy/README.md` |
| ADR runs | Branch `feature/<adr file name without .md>` (e.g. `feature/0009-marketing-site-static-export-on-s3-cloudfront`); PR opens as a draft: no (Danger skips drafts, `danger.yml` `if: github.event.pull_request.draft == false`, and its triggers omit `ready_for_review`, so a draft marked ready gets no Danger run until the next push or edit; GitHub also won't auto-merge a draft); units ship: `as the plan says` | ADR-0009 landed in several PRs (scaffold `9f71109`, then redesign PR #67); other multi-part work (Next 16, Tailwind 4) landed as one PR each. `docs/ADR-COMPLETION-PLAN.md` sections 4–7 set the build order per ADR. `.github/pull_request_template.md` asks for one concern per PR; `dangerfile.ts` warns above 500 changed lines. |
| Spec approval | `off` | No CODEOWNERS file; ruleset requires 0 approvals; no doc requires sign-off on auth, data or CI changes. See *Always escalate* for owner-only actions. |
| Bays | `yes` | Bay check passed 2026-12-06, software-factory 0.16.1 |
| CI shepherd | `on`; wait up to 25 minutes for checks after a push | `required-checks.yml`, `ci.yml`, `danger.yml` and path-filtered workflows run on PRs. Recent PR runs (2026-12-10): Required Status Checks 0–4 min, but 16–17 min when the `pipeline-worker` or `auth-worker` end-to-end jobs run; Marketing Site 4–6 min; Infrastructure CI 2–3 min; CI/CD Pipeline 1–5 min. |

## Stack

- pnpm workspace monorepo (`pnpm-workspace.yaml`: `apps/*`, `web`, `dashboard`, `integrations/*`, `packages/*`). `packageManager: pnpm@8.15.0`; root `engines.node >=22`; CI uses Node 24 (marketing workflow: Node 22). No `.nvmrc`.
- **Outside the workspace**, each with its own `pnpm-lock.yaml`, installed with `pnpm install --ignore-workspace --frozen-lockfile` in its folder: `workers/pipeline`, `workers/auth`, `workers/edge` (Node `>=22.12`) and `infra/alchemy` (Node `>=24.11.1`). The root `pnpm install`, `pnpm -r …` and `pnpm run type-check|lint|test:unit` never touch them.
- Cloudflare Workers in TypeScript (ADR-0013), Vitest tests, `wrangler.jsonc` for local runs only (deployed stages get bindings from Alchemy):
  - `workers/pipeline` (`@mpa/pipeline-worker`): the `/v1/jobs` API, the `remediate` and `crawl` Workflows, the `job-events` Queue consumer, webhooks, connectors, billing (Stripe), inventory, reports, the review/apply-review routes, and outside prod the customer dashboard on its origin. R2 buckets, Hyperdrive to Postgres (every transaction sets `app.tenant_id` for RLS), Workers Rate Limiting. `workflow-contract.json` pins every Workflow step name and parameter.
  - `workers/auth` (`@mpa/auth-worker`): BetterAuth sign-in, sessions, per-tenant SAML and OIDC, tenant and platform-admin APIs, sign-in pages (ADR-0007, accepted 2026-12-07). Port 8788 locally.
  - `workers/edge` (`@mpa/edge-worker`): the API's edge Worker in front of the `api` Container (`infra/alchemy/stacks/api.ts`).
- Python 3.11 (`pyproject.toml` `requires-python >=3.11`; Black/Ruff target py39, 88-char lines). Each package under `services/` installs into the root `venv/` in editable mode:
  - `services/pipeline` (`mpa_pipeline`): the Python steps the Workflow calls in Containers (split, tag engines incl. the in-house/Docling engine, merge, OCR, HTML export, plan PDF, evidence); validator images (veraPDF, `validator-html` axe-core + vnu). mypy `--strict`.
  - `services/db` (`mpa-db`): Alembic migrations for Postgres (Neon in the cloud, Postgres 17 locally), roles, RLS check, seed. Migrations in `services/db/src/mpa_db/migrations/versions/`.
  - `services/crawler` and `services/triage` (Inventory specs), mypy `--strict`.
  - `services/api`: FastAPI gateway (public PDF check, leads, older routes), shipped as the `api` Container behind `workers/edge`. `services/shared/`: tenancy, quota and repositories, tested against the migrated database.
  - Celery, Redis, MongoDB/DocumentDB, `services/worker` and `services/functions/*` are **retired** (`2b615e1`, Enterprise Spec 2). Async work is Workflows and Queues.
- `dashboard/` — package `accesspdf-dashboard`: Next.js 16, React 19, Tailwind 4, Radix UI, Jest 30 unit tests, Playwright. Keeps no accounts: `src/lib/session.ts` asks the auth Worker's `GET /v1/session`. Built for Cloudflare with OpenNext (`build:cloudflare`) and served from the pipeline Worker outside prod.
- `apps/marketing/` — package `mpa-marketing`: Next.js 16 static export, Tailwind 4, Playwright + `@axe-core/playwright`, Lighthouse CI. Served by a Cloudflare Worker with static assets (`stacks/marketing.ts`).
- `web/` — package `pdf-accessibility-web`: legacy public upload app (Next.js 16, Jest + `jest-axe`). Slated for retirement once `/check` is live (`docs/ADR-COMPLETION-PLAN.md` Spec 6); don't build new features here.
- `integrations/wordpress/` (PHP plugin, own CI, npm-based Playwright e2e in `tests/e2e`; `make wordpress` runs it in WordPress Playground against `make local`), `integrations/drupal/` (`drupal-module.yml`), `integrations/html-snippets/`.
- `packages/schemas/`, `packages/test-utils/`, `packages/scripts/`.
- `infra/alchemy/` — Cloudflare and the AWS slice in TypeScript with Alchemy v2 (ADR-0012): `stacks/{account,platform,marketing,api,pipeline,zone}.ts`, `src/platform/*`; `pnpm typecheck && pnpm test && pnpm plan:offline` (moto + offline Cloudflare API, no credentials). `infra/step-functions/` is pre-ADR-0013 leftovers.
- Local stack: `make local` (`scripts/local/start.sh`: Postgres, pipeline service, crawler, both Workers under `wrangler dev`; see `docs/LOCAL-PIPELINE.md`), `make local-sso` (Keycloak), `make db-up|db-reset|db-psql`, `make pipeline-up` (moto, veraPDF, evidence).

## Set up a fresh worktree

```bash
# Hooks: a worktree must use its own .husky/_ (CLAUDE.md). Worktrees here inherit the main
# checkout's absolute path at worktree scope, so drop that:
git config --worktree --unset core.hooksPath
pnpm install --frozen-lockfile          # workspace only; also runs `husky` (postinstall), creating .husky/_
# Workers and infra are outside the workspace; install only the ones the job touches:
(cd workers/pipeline && pnpm install --ignore-workspace --frozen-lockfile)
(cd workers/auth && pnpm install --ignore-workspace --frozen-lockfile)
(cd workers/edge && pnpm install --ignore-workspace --frozen-lockfile)
(cd infra/alchemy && pnpm install --ignore-workspace --frozen-lockfile)
# Python tooling (what CI installs), plus the service packages the job touches:
python3 -m venv venv
./venv/bin/pip install -r requirements.txt -r services/api/requirements.txt
./venv/bin/pip install -e "services/db[dev]" -e "services/triage[dev]"
./venv/bin/pip install -e "services/pipeline[dev]" -e "services/crawler[dev]"   # if touched
# Identity, before the first commit (CLAUDE.md):
git config user.name "Bob Smith"
git config user.email "reversetype@gmail.com"
# Verify before the first commit: hooks must resolve to THIS worktree's .husky/_
git config --show-scope --get-all core.hooksPath
```

On 2026-12-06 the shared (local) scope in `.git/config` also held the main checkout's absolute
path (`/Users/bobsmith/source/github/b00y0h/make-pdf-accessible/.husky/_`), so unsetting the
worktree value alone falls back to the main checkout's hooks. If the check still shows that
path, set a worktree-scoped relative one: `git config --worktree core.hooksPath .husky/_`.
Never change the shared value: other sessions' worktrees use it.

Do **not** run `make init` in a worktree: it runs `git config --unset-all core.hooksPath` on
the shared config (breaking every worktree's hooks), `./venv/bin/pre-commit install` (writes
pre-commit-framework hooks into the shared `.git/hooks`, while commits use `.husky/`),
`pnpm add -g concurrently` (global state) and `docker-compose build`.

Without `node_modules` or `venv/` the pre-commit hook skips those checks with a warning, so
commits can pass locally and then fail CI.

## Tests and gates

- Test one package or module:
  - pipeline Worker: `cd workers/pipeline && pnpm check` (tsc + vitest; also fails on a `workflow-contract.json` break; record intended additions with `UPDATE_WORKFLOW_CONTRACT=1 pnpm test`)
  - auth Worker: `cd workers/auth && pnpm check`
  - edge Worker: `cd workers/edge && pnpm check`
  - infra: `cd infra/alchemy && pnpm typecheck && pnpm test && pnpm plan:offline` (needs Node 24 and `moto[server]`)
  - pipeline service: `make test-pipeline` and `make typecheck-pipeline` (or `cd services/pipeline && ../../venv/bin/pytest -q`; Tesseract and Pango are needed for the OCR and plan-PDF tests)
  - db: `make test-db` (starts Postgres with `make db-up`, needs Docker); `make typecheck-db`
  - crawler / triage: `make test-crawler`, `make test-triage` (mypy + pytest)
  - API: `DATABASE_URL=postgresql://testuser:testpass@localhost:5432/testdb TESTING=true ./venv/bin/pytest services/api/tests/ -v --tb=short`
  - dashboard: `pnpm --filter accesspdf-dashboard run test:unit`
  - marketing: `pnpm --filter mpa-marketing test` (banned phrases, script tests, unit tests) and `pnpm --filter mpa-marketing test:a11y` (needs `pnpm --filter mpa-marketing build` first)
  - web: `pnpm --filter pdf-accessibility-web test`
  - end to end against the running stack: `make local` in one terminal, `make local-e2e` in another (remediate, crawl, webhooks, connectors, billing against fake Stripe, restarts mid-job)
  - all workspace unit tests: `pnpm run test:unit` (workspace packages only)
- Run a single test file:
  - Workers / infra: `pnpm exec vitest run <path>` in that folder
  - dashboard: `pnpm --filter accesspdf-dashboard exec jest <path relative to dashboard/>`
  - web: `pnpm --filter pdf-accessibility-web test <path relative to web/>`
  - Python: `./venv/bin/pytest <path/to/test_file.py> -q` (run from the package folder for `services/{pipeline,db,crawler,triage}` so its own `pyproject.toml` config applies)
- Typecheck and lint:
  - JS/TS workspace: `pnpm run type-check && pnpm run lint && pnpm run format:check`. Per app: `pnpm --filter <package> run type-check` / `lint`. Dashboard's `type-check` is `next build` (slow).
  - Workers: `pnpm typecheck` in each folder.
  - Python: `./venv/bin/black --check --diff . && ./venv/bin/ruff check .`; `services/{pipeline,db,crawler,triage}` also run `mypy` (strict, blocking in CI) from their folder. Root `mypy services/ packages/ || true` is non-blocking.
  - Workflows: `actionlint <file>` (pre-commit hook).
- What CI runs on a PR: `Required Status Checks` runs a `changes` job and then only the areas the diff touches (fail closed; a change to `required-checks.yml` runs all): quick-checks, security-scan (Trivy, TruffleHog), python-tests, pipeline-tests, triage-tests, crawler-tests, db-tests (fails on any table without forced RLS), pipeline-containers (evidence e2e, plan PDF passes veraPDF PDF/UA-1, tagging-engine eval against the committed baseline), pipeline-worker (Worker check plus the `tests/test_*_local.py` end-to-end suites), auth-worker (Keycloak SAML/OIDC browser sign-ins), javascript-tests, dashboard-auth-tests, build-verification (workspace build, API Docker image), marketing-checks, wordpress-plugin → **`All Required Checks`**, the only required check. Also: `CI/CD Pipeline`, `Danger PR Review`, and path-filtered `Infrastructure CI` (infra + all three Workers), `Dashboard CI/CD`, `Web Application CI`, `API CI`, `Marketing Site`, `Docling layout eval`, `Drupal module`, `WordPress Plugin`, `Compliance and Accessibility Checks`.
- Never run locally: `make init` (rewrites shared git hook config; see above); any `alchemy deploy` (real Cloudflare and AWS, costs money); `make clean` (deletes `venv/` and docker volumes); `pnpm run clean` (runs `docker-compose down -v`); `make db-reset` outside your own throwaway database. `make test` needs Docker and builds the test stack: prefer the targeted commands above.

## Git and PR rules

- Commit messages: Conventional Commits, `type(scope): description`; types `feat|fix|docs|style|refactor|perf|test|chore|ci|build|revert`; first line ≤ 72 chars, lowercase after the colon, no trailing period, `!` before the colon for breaking changes. Enforced by `.husky/commit-msg`, merge commits included (`CLAUDE.md`). Scopes describe the code (recent: `pipeline`, `dashboard`, `auth`, `infra`, `marketing`, `adr`, `services`), never the tool; `CLAUDE.md` changes use `docs(agents)`.
- Author and committer must be `Bob Smith <reversetype@gmail.com>`. No AI attribution anywhere (no `Co-Authored-By` naming Claude/Anthropic, no `Claude-Session` trailers, no "Generated with Claude Code", no model names) in commits, PR titles/bodies, comments or repo content (`CLAUDE.md`).
- Never sign commits: commit with `--no-gpg-sign` (signing key is the owner's, `CLAUDE.md`).
- PR title: same Conventional Commits format; `dangerfile.ts` warns if it doesn't match. PR body follows `.github/pull_request_template.md` (What, Why, How, Testing, Risk and rollout); Danger **fails** a body under 10 chars and warns if what/why/how are missing.
- Open PRs with `gh pr create` only (not integrations that append footers). Then `gh pr merge --auto --merge`. If a non-required check (e.g. Danger) fails, `gh pr merge --disable-auto` until fixed. Never `--admin`, never bypass a ruleset, never weaken a check (`CLAUDE.md`).
- Push notes: pre-push hook runs lint (and Ruff on changed Python) on feature branches; on `main`/`develop` it runs type-check and lint. Never push to `main` directly. Danger warns on PRs over 500 lines.

## Generated files

- `pnpm-lock.yaml` (root): `pnpm install`
- `workers/{pipeline,auth,edge}/pnpm-lock.yaml`, `infra/alchemy/pnpm-lock.yaml`: `pnpm install --ignore-workspace` in that folder
- `workers/pipeline/workflow-contract.json`: `UPDATE_WORKFLOW_CONTRACT=1 pnpm test` in `workers/pipeline` (only for additive changes; see *Rules that bite*)
- `integrations/wordpress/tests/e2e/package-lock.json`: `npm install` (run in `integrations/wordpress/tests/e2e`)

## Test quality

- Mutation tool: none (no Stryker, mutmut or similar in manifests or CI). The reviewer makes mutants by hand and runs the single-file commands above.
- Scratch checkout setup: `git worktree add <dir> HEAD`, then `ln -s <floor>/node_modules <dir>/node_modules` plus each app's own (`web`, `dashboard`, `apps/marketing`) and each out-of-workspace package the job touches (`workers/pipeline`, `workers/auth`, `workers/edge`, `infra/alchemy`), and `ln -s <floor>/venv <dir>/venv` for Python. Editable installs in `venv/` point at the floor's `services/*`, so for Python mutants either mutate on the floor and revert, or `pip install -e` the scratch copy into a separate venv. If the links fail, run *Set up a fresh worktree*.
- Test files: `workers/*/test/**`, `infra/alchemy/test/**`, `web/__tests__/**`, `dashboard/tests/**`, `dashboard/src/**/__tests__/**`, `dashboard/src/**/*.{test,spec}.{ts,tsx}`, `apps/marketing/tests/**`, `e2e/**`, `services/**/tests/**`, `packages/schemas/tests/**`, `tests/**`, `test_*.py`, `*_test.py`, `integrations/wordpress/tests/**`, `**/*.{test,spec}.{ts,tsx,js}` (matches `dangerfile.ts` `isTestFile`).

## UI paths

- `dashboard/src/app/**` (except `dashboard/src/app/api/**`)
- `dashboard/src/components/**`
- `dashboard/src/hooks/**`
- `dashboard/src/contexts/**`
- `dashboard/postcss.config.js`
- `apps/marketing/src/**`
- `apps/marketing/public/**`
- `apps/marketing/postcss.config.js`
- `workers/auth/src/pages.ts`, `workers/auth/src/theme.ts` (sign-in, sign-up and account pages)
- `workers/pipeline/src/connect.ts` (WordPress connect approval page), `workers/pipeline/src/console.ts` (local test console)
- `services/pipeline/src/mpa_pipeline/exports/**` (accessible HTML and the remediation plan PDF delivered to end users)
- `services/api/app/services/preview.py`
- `web/app/**`, `web/components/**`, `web/hooks/**`, `web/public/**`, `web/postcss.config.js` (legacy)
- `**/*.css`
- `integrations/wordpress/includes/**` (admin pages and list tables render HTML)
- `integrations/wordpress/assets/**`
- `integrations/wordpress/make-pdf-accessible.php`
- `integrations/drupal/**`
- `integrations/html-snippets/**`

## Accessibility checks

- Existing checks:
  - Marketing: Playwright + axe on every route, `pnpm --filter mpa-marketing build && pnpm --filter mpa-marketing test:a11y` (`apps/marketing/tests/a11y.spec.ts`; required via `marketing-checks`); Lighthouse budgets in `marketing-site.yml` (`npx --yes @lhci/cli@0.14.x autorun --config=lighthouserc.json` in `apps/marketing`, on the built `out/`).
  - Pipeline output: the remediation plan PDF must pass veraPDF PDF/UA-1 (`services/pipeline/scripts/plan_pdf_check.py`, required via `pipeline-containers`); HTML exports are validated with axe-core + vnu (`services/pipeline/validator-html`).
  - Web: `jest-axe` in `web/__tests__/accessibility.test.tsx`.
  - CI `compliance-check.yml` (PRs touching `web/**` or `services/api/**`): `@axe-core/cli` and pa11y against `http://localhost:3000`. It has been failing; don't treat it as a gate.
  - Lint: `eslint-config-next/core-web-vitals` (Next's `jsx-a11y` subset) in web, dashboard and marketing.
  - Dashboard: no committed axe test; PR #293 fixed an axe audit run by hand on every page. Sign-in pages in `workers/auth`: none.
- Browser scan: yes. `@playwright/test` and `@axe-core/playwright` are in the root `node_modules`; `workers/auth` has its own `playwright`. Browsers may need `pnpm exec playwright install chromium`.
- Rendering UI locally for a scan:
  - Marketing: `pnpm --filter mpa-marketing build`, then `pnpm --filter mpa-marketing start` (serves `out/` on `http://127.0.0.1:3100`), or `pnpm --filter mpa-marketing dev` on port 3002.
  - Dashboard and sign-in: `make local` (auth Worker on `http://localhost:8788`, pipeline Worker on `:8787`), then `pnpm --filter accesspdf-dashboard dev` → `http://localhost:3001`; sign in on the auth Worker (cookies are shared across localhost ports). For a component alone, render it in a Jest test with `jest-axe`.
  - Web: `pnpm --filter pdf-accessibility-web dev --port 3000`.

## Sentry

off — no `@sentry/*`, `sentry_sdk`, `Sentry.init`, `SENTRY_DSN`, `.sentryclirc` or `sentry-cli` step in the repo (rechecked 2026-12-10). Workers use Cloudflare observability (`observability.enabled`).

## Rules that bite

- `workers/*` and `infra/alchemy` are not in the pnpm workspace: root `pnpm install`, `pnpm -r` and `pnpm --filter` never reach them. Install and test inside each folder with `--ignore-workspace`, and commit that folder's own `pnpm-lock.yaml` after a dependency change.
- Filter web by its package name: `pnpm --filter pdf-accessibility-web …`. `pnpm --filter web` (as in `CLAUDE.md`, root `dev:web` and `required-checks.yml` build-verification) matches nothing and silently succeeds.
- Workflow compatibility: never rename or drop a `remediate` or `crawl` Workflow step, and never add a required step parameter; running instances resume on new code by step name. Keep old names (or list them under `retired` in `workflow-contract.json`), make new parameters optional, read older step-result shapes too (`docs/LOCAL-PIPELINE.md` "Deploys never fail running work").
- Constants mirrored across languages must change together: `workers/pipeline/src/keys.ts` ↔ `mpa_pipeline.storage.keys`, `src/recipe.ts` ↔ `mpa_pipeline.recipe`, `HTML_BUILDER_VERSION` in `wrangler.jsonc` ↔ `mpa_pipeline/exports/html.py`, and `wrangler.jsonc` vars (limits, crons, rate limits, page concurrency) ↔ `infra/alchemy/src/platform/pipeline.ts` / `src/config.ts`.
- Every new table needs forced row-level security; `db-tests` fails on any table without it. Every Postgres transaction from a Worker sets `app.tenant_id` first (`workers/pipeline/src/db.ts`).
- `wrangler.jsonc` is local-only config: a new binding, var or limit must also be added in `infra/alchemy` or deployed stages won't have it. Never put a real secret in `wrangler.jsonc` vars (local fakes only).
- In a worktree, `core.hooksPath` must point at that worktree's `.husky/_`; unset the inherited value (`CLAUDE.md`).
- Python formatting uses the root config: `./venv/bin/black --config pyproject.toml <file>`; subprojects may carry their own `[tool.black]`.
- All Python tooling runs from `./venv/bin/` (`CLAUDE.md`, `Makefile`).
- Apps with their own `eslint.config.mjs` (web, dashboard, apps/marketing) lint with their own ESLint 9 config; the root `.eslintrc.js` (ESLint 8) covers the rest (`.husky/pre-commit`).
- `pnpm install --frozen-lockfile` in CI: any dependency change must commit the regenerated lockfile.
- `next-env.d.ts` is generated and gitignored: never commit it or format it.
- `required-checks.yml` fails on any `debugger;` statement and any merge-conflict marker in `.py/.ts/.tsx/.js/.jsx`; warns on `console.log`/`console.error` in `dashboard/src`.
- Trivy (CRITICAL/HIGH, exit 1) and TruffleHog run on every PR: a new vulnerable dependency or a committed secret blocks merge. The pre-commit hook also blocks secret-like literals.
- The tagging-engine eval in `pipeline-containers` fails on any regression against the committed baseline; `Docling layout eval` runs on engine changes.
- Marketing copy must pass `pnpm --filter mpa-marketing check:copy` (`apps/marketing/src/content/banned-phrases.json`).
- Merge only when every check on the latest commit has finished and passed or skipped; never `--admin` (`CLAUDE.md`).
- Some docs still describe the old AWS/Celery/Mongo stack (`dashboard/README.md`, parts of `CLAUDE.md`'s port and Docker notes, `.github/workflows/rollback.yml` options). Trust the code, `docs/LOCAL-PIPELINE.md`, `infra/alchemy/README.md` and the ADRs' 2026-12-06 amendments over them.
- Check for peer sessions before planning: the owner runs many sessions at once; compare HEAD to `origin/main` and look at open branches (`docs/ADR-COMPLETION-PLAN.md` section 6 lists in-flight work).

## Security hot spots

- Identity: `workers/auth/src/**` (`auth.ts`, `identity.ts`, `saml.ts`, `oidc.ts`, `tenants.ts`, `admin.ts`, `roles.ts`, `domains.ts`); the pipeline Worker's session and key checks (`workers/pipeline/src/auth.ts`, `authproxy.ts`, `apikeys.ts`, `actor.ts`); the dashboard's trust of the session answer (`dashboard/src/lib/session.ts`, `dashboard/src/middleware.ts`, `rbac-middleware.ts`, `dashboard-api-proxy.ts`, `pipeline-proxy.ts`, `dashboard/src/app/api/**`).
- Tenancy and data: RLS and roles in `services/db` (migrations, `roles.py`, `rls_check.py`, `tenant.py`), `workers/pipeline/src/db.ts`, `store.ts`, `keys.ts`/`objectkeys.ts` (tenant-prefixed R2 keys), `services/shared/tenancy.py` and repositories. ADR-0008 governs tenant keys. A user must never see another tenant's rows or objects.
- Externally reachable surfaces: public Accessible Links and their rate limit (`links.ts`), webhooks and their signing-secret encryption (`webhooks.ts`, `WEBHOOK_KEK`), the WordPress connect flow (`connect.ts`: PKCE, return-URL host checks), connectors (`connectors.ts`: outbound calls to customer sites), scanner and analytics imports (`imports.ts`: uploaded CSV and log files up to 20 MB), Stripe webhooks (`billing.ts`, `stripe.ts`), the crawler (`services/crawler`: SSRF), the public API routes in `services/api/app/routes/public.py`.
- User input: PDF uploads and parsing (`workers/pipeline/src/api.ts` ingest, `services/pipeline`), WordPress and Drupal admin pages.
- Infra and CI credentials: `infra/alchemy/**` (OIDC and Roles Anywhere in `stacks/account.ts`, `stacks/platform.ts`, `src/github.ts`, `src/platform/roles-anywhere.ts`, `kms.ts`), `.github/workflows/**` (deploy roles, environments, Cloudflare tokens).

## Users and UI

- `apps/marketing`: the public (higher-ed accessibility buyers); static site, lead-capture forms, own components in `apps/marketing/src/components`. WCAG 2.2 AA and Lighthouse budgets are gated in CI.
- `dashboard`: customers and admins (`(admin)` and `(dashboard)` route groups): jobs, review workbench, reports, evidence, audit log, settings, team, SSO, billing, API keys. Radix UI primitives under `dashboard/src/components/ui`, Tailwind 4.
- Sign-in and account pages: rendered by `workers/auth` (`pages.ts`), not the dashboard.
- `web`: legacy end-user upload app, to be retired.
- WordPress and Drupal plugins: site admins.
- The product sells accessibility, so every surface must itself meet WCAG 2.2 AA. A user must never see another tenant's documents or reach admin routes without the admin role.

## Always escalate

- Any `alchemy deploy` or deploy dispatch of `infra-ci.yml` / `marketing-site.yml`, changes to `infra/alchemy/stacks/account.ts`, the state configuration in `infra/alchemy/src/runtime.ts` / `state.ts`, IAM/OIDC/Roles Anywhere trust, Cloudflare account or token setup, or GitHub environments and secrets (`docs/ADR-COMPLETION-PLAN.md` section 3: owner actions).
- Deploy workflows and production deploy paths (`infra-ci.yml` `aws` job, `marketing-site.yml` deploy, `release.yml`, `rollback.yml`, `roles-anywhere-renew.yml`, deploy jobs in `ci.yml`, `web-ci.yml`, `api-ci.yml`).
- Changing the required-check workflow (`required-checks.yml`) or rulesets.
- Database migrations in `services/db` that drop or rewrite data, or change roles or RLS policies; anything touching the Neon production database.
- Changes to sign-in, sessions, SSO trust or role checks in `workers/auth`.
- A change to `workflow-contract.json` that retires a step.
- Billing behavior that charges real customers (Stripe products, prices, metering in prod).
- Anything needing third parties or licences (PDFix, Bedrock access, Stripe live keys; see `docs/ADR-COMPLETION-PLAN.md`).
