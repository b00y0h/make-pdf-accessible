# Factory profile — Make PDF Accessible

Written by the factory's surveyor on 2026-12-06. **Edit it freely.** Every factory agent reads
this file before working, and it wins over their generic briefs wherever they differ.

## Settings

| Setting | Value | Evidence |
|---|---|---|
| Name | Make PDF Accessible (repo `b00y0h/make-pdf-accessible`; the dashboard package is branded AccessPDF) | `README.md`, `apps/marketing` (makepdfaccessible.com) |
| Base branch | `main` on `origin` | `git symbolic-ref refs/remotes/origin/HEAD` = `refs/remotes/origin/main`; `gh api repos/b00y0h/make-pdf-accessible` `default_branch: main` |
| Host | `github` + `gh` | `origin` = `https://github.com/b00y0h/make-pdf-accessible.git`; `gh auth status`: logged in as `b00y0h`, scopes `repo`, `workflow` |
| Merge mode | `auto-merge`, merge commits (`gh pr merge --auto --merge`) | Ruleset "main required checks" (id 24866920, active, target `~DEFAULT_BRANCH`, no bypass actors) requires status check `All Required Checks` (from `.github/workflows/required-checks.yml`, runs on every `pull_request`). `allow_auto_merge: true`. Allowed methods: merge, squash, rebase; `CLAUDE.md` says use a merge commit. `delete_branch_on_merge: true`. Classic branch protection: none (404). The "main branch protection" ruleset has an empty `include`, so it targets nothing. |
| Branch names | `<type>/<kebab-summary>` with type `feature`, `fix`, `docs` or `chore` (history also shows `update/`). No functional prefixes: no workflow filters on branch name. **Never** `factory/`, and never any name containing `claude` or another AI tool or model name. | `CLAUDE.md` "Git Identity and Attribution"; merged PRs (`fix/health-check-lambda-payload`, `docs/adr-completion-plan`, `chore/remove-whatwg-node-holder`, `feature/shibboleth-cognito-prototype`); no `head_ref`/branch-name rules in `.github/workflows/*` |
| Previews | Marketing site only, manual: `gh workflow run marketing-site.yml --ref <branch> -f environment=dev` deploys any branch to the dev preview at a `https://<id>.cloudfront.net` address (the deploy job's `<env>-web` environment URL, shown on the workflow run). Nothing deploys automatically for a PR; web, dashboard and API have no previews. | `infra/alchemy/README.md`; `.github/workflows/marketing-site.yml` header and `deploy` job |
| ADR runs | Branch `feature/<adr file name without .md>` (e.g. `feature/0009-marketing-site-static-export-on-s3-cloudfront`); PR opens as a draft: no (Danger skips drafts, `danger.yml` `if: github.event.pull_request.draft == false`, and its triggers omit `ready_for_review`, so a draft marked ready gets no Danger run until the next push or edit; GitHub also won't auto-merge a draft); units ship: `as the plan says` | ADR-0009 landed in several PRs (scaffold `9f71109`, then redesign PR #67); other multi-part work (Next 16, Tailwind 4) landed as one PR each. `docs/ADR-COMPLETION-PLAN.md` sections 4–7 set the build order per ADR. `.github/pull_request_template.md` asks for one concern per PR; `dangerfile.ts` warns above 500 changed lines. |
| Spec approval | `off` | No CODEOWNERS file; ruleset requires 0 approvals; no doc requires sign-off on auth, data or CI changes. See *Always escalate* for owner-only actions. |
| Bays | `yes` | Bay check passed 2026-12-06, software-factory 0.16.1 |
| CI shepherd | `on`; wait up to 15 minutes for checks after a push | `required-checks.yml`, `ci.yml`, `danger.yml` and path-filtered workflows run on PRs; `gh pr checks` works (PR #94). Recent PR runs: Required Status Checks 2–3 min, Marketing Site 3–4 min, CI/CD Pipeline 3–13 min. |

## Stack

- pnpm workspace monorepo (`pnpm-workspace.yaml`: `apps/*`, `web`, `dashboard`, `integrations/*`, `packages/*`). `packageManager: pnpm@8.15.0`; `engines.node >=22`; CI uses Node 24 (marketing workflow: Node 22). No `.nvmrc`.
- Python 3.11 in CI (`pyproject.toml` `requires-python >=3.11`; Black/Ruff target py39, 88-char lines). FastAPI, Pydantic 2, SQLAlchemy 2, Celery, Redis, MongoDB/DocumentDB.
- `web/` — package `pdf-accessibility-web`: Next.js 16, React 19, Tailwind 4, Jest 30 + Testing Library + `jest-axe`. Public upload app (port 3000).
- `dashboard/` — package `accesspdf-dashboard`: Next.js 16, React 19, Tailwind 4, Radix UI, BetterAuth, Jest 30 unit tests, Playwright integration/e2e. Admin/customer dashboard (port 3001).
- `apps/marketing/` — package `mpa-marketing`: Next.js 16 static export, Tailwind 4, Playwright + `@axe-core/playwright`, Lighthouse CI. Deployed to S3 + CloudFront.
- `services/api/` — FastAPI gateway (port 8000). `services/worker/` — Celery worker. `services/functions/*` — router, ocr, structure, tagger, exporter, validator, notifier (Lambda/containers). `services/shared/`, `services/timeout-monitor/`.
- `integrations/wordpress/` — PHP WordPress plugin (own CI, npm-based Playwright e2e in `tests/e2e`). `integrations/html-snippets/`.
- `packages/schemas/` (Mongo JSON schemas), `packages/test-utils/` (Python fixtures, testcontainers), `packages/scripts/`.
- `infra/alchemy/` — AWS in TypeScript with Alchemy (ADR-0012): `stacks/account.ts`, `stacks/platform.ts`, `stacks/marketing.ts`, `stacks/api.ts`, `stacks/pipeline.ts`, `src/`; `pnpm typecheck && pnpm test && pnpm plan:offline` (needs Node 24 and `moto[server]`).
- Local stack: `docker-compose.yml` (`make dev`, `make up`).

## Set up a fresh worktree

```bash
# Hooks: a worktree must use its own .husky/_ (CLAUDE.md). Worktrees here inherit the main
# checkout's absolute path at worktree scope, so drop that:
git config --worktree --unset core.hooksPath
pnpm install --frozen-lockfile          # also runs `husky` (postinstall), creating .husky/_
# Python tooling (the install CI uses):
python3 -m venv venv
./venv/bin/pip install -r requirements.txt -r services/api/requirements.txt -r services/worker/requirements.txt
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
commits can pass locally and then fail CI. No `venv/` exists in the main checkout today.

## Tests and gates

- Test one package or module:
  - web: `pnpm --filter pdf-accessibility-web test`
  - dashboard: `pnpm --filter accesspdf-dashboard run test:unit`
  - marketing: `pnpm --filter mpa-marketing test` (banned-phrase check) and `pnpm --filter mpa-marketing test:a11y` (needs `pnpm --filter mpa-marketing build` first)
  - API: `DATABASE_URL=postgresql://testuser:testpass@localhost:5432/testdb REDIS_URL=redis://localhost:6379/0 TESTING=true ./venv/bin/pytest services/api/tests/ -v --tb=short`
  - worker: `TESTING=true ./venv/bin/pytest services/worker/tests/ -v --tb=short`
  - all workspace unit tests: `pnpm run test:unit`
- Run a single test file:
  - web: `pnpm --filter pdf-accessibility-web test <path relative to web/>`
  - dashboard: `pnpm --filter accesspdf-dashboard exec jest <path relative to dashboard/>`
  - Python: `./venv/bin/pytest <path/to/test_file.py> -v --tb=short`
- Typecheck and lint:
  - JS/TS: `pnpm run type-check && pnpm run lint && pnpm run format:check` (CI `lint` job). Per app: `pnpm --filter <package> run type-check` / `lint`. Dashboard's `type-check` is `next build` (slow).
  - Python: `./venv/bin/black --check --diff . && ./venv/bin/ruff check .` (mypy runs in CI as `mypy services/ packages/ || true`, non-blocking).
  - Workflows: `actionlint <file>` (pre-commit hook).
- What CI runs on a PR: `Required Status Checks` (quick-checks, python-tests, javascript-tests, dashboard-auth-tests, build-verification, security-scan → **`All Required Checks`**, the only required check); `CI/CD Pipeline` (changes, lint, test-unit, test-integration, test-e2e, security, build); `Danger PR Review`; path-filtered: `Web Application CI`, `Dashboard CI/CD`, `API CI`, `Marketing Site`, `Infrastructure CI`, `WordPress Plugin`, `Compliance and Accessibility Checks`.
- Never run locally: `make init` (rewrites shared git hook config; see above); any `alchemy deploy` (real AWS, costs money); `make clean` (deletes `venv/` and docker volumes); `pnpm run clean` (runs `docker-compose down -v`). `make test` needs Docker and builds the test stack: prefer the targeted commands above.

## Git and PR rules

- Commit messages: Conventional Commits, `type(scope): description`; types `feat|fix|docs|style|refactor|perf|test|chore|ci|build|revert`; first line ≤ 72 chars, lowercase after the colon, no trailing period, `!` before the colon for breaking changes. Enforced by `.husky/commit-msg`, merge commits included (`CLAUDE.md`). Scopes describe the code, never the tool; `CLAUDE.md` changes use `docs(agents)`.
- Author and committer must be `Bob Smith <reversetype@gmail.com>`. No AI attribution anywhere (no `Co-Authored-By` naming Claude/Anthropic, no "Generated with Claude Code", no model names) in commits, PR titles/bodies, comments or repo content (`CLAUDE.md`, user global instructions).
- Never sign commits: commit with `--no-gpg-sign` (signing key is the owner's, `CLAUDE.md`).
- PR title: same Conventional Commits format; `dangerfile.ts` warns if it doesn't match. PR body follows `.github/pull_request_template.md` (What, Why, How, Testing, Risk and rollout); Danger **fails** a body under 10 chars and warns if what/why/how are missing.
- Open PRs with `gh pr create` only (not integrations that append footers). Then `gh pr merge --auto --merge`. If a non-required check (e.g. Danger) fails, `gh pr merge --disable-auto` until fixed. Never `--admin`, never bypass a ruleset, never weaken a check (`CLAUDE.md`).
- Push notes: pre-push hook runs `pnpm run lint --quiet` and Ruff on changed Python files (feature branches); on `main`/`develop` it runs type-check and lint. Never push to `main` directly. Danger warns on PRs over 500 lines.

## Generated files

- `pnpm-lock.yaml`: `pnpm install`
- `integrations/wordpress/tests/e2e/package-lock.json`: `npm install` (run in `integrations/wordpress/tests/e2e`)

## Test quality

- Mutation tool: none (no Stryker, mutmut or similar in manifests or CI). The reviewer makes mutants by hand and runs the single-file commands above.
- Scratch checkout setup: `git worktree add <dir> HEAD`, then `ln -s <floor>/node_modules <dir>/node_modules` plus each app's own (`ln -s <floor>/web/node_modules <dir>/web/node_modules`, same for `dashboard`, `apps/marketing`), and `ln -s <floor>/venv <dir>/venv` for Python. If the links fail, run *Set up a fresh worktree*.
- Test files: `web/__tests__/**`, `dashboard/tests/**`, `dashboard/src/**/__tests__/**`, `dashboard/src/**/*.{test,spec}.{ts,tsx}`, `apps/marketing/tests/**`, `e2e/**`, `services/**/tests/**`, `packages/schemas/tests/**`, `tests/**`, `test_*.py`, `*_test.py`, `integrations/wordpress/tests/**`, `**/*.{test,spec}.{ts,tsx,js}` (matches `dangerfile.ts` `isTestFile`).

## UI paths

- `web/app/**`
- `web/components/**`
- `web/hooks/**`
- `web/public/**`
- `web/postcss.config.js`
- `dashboard/src/app/**` (except `dashboard/src/app/api/**`)
- `dashboard/src/components/**`
- `dashboard/src/hooks/**`
- `dashboard/src/contexts/**`
- `dashboard/postcss.config.js`
- `apps/marketing/src/**`
- `apps/marketing/public/**`
- `apps/marketing/postcss.config.js`
- `**/*.css`
- `integrations/wordpress/includes/**` (admin pages and list tables render HTML)
- `integrations/wordpress/assets/**`
- `integrations/wordpress/make-pdf-accessible.php`
- `integrations/html-snippets/**`
- `services/worker/src/pdf_worker/templates/**` (accessible HTML output delivered to end users)
- `services/api/app/services/preview.py`

## Accessibility checks

- Existing checks:
  - Marketing: Playwright + axe on every route, `pnpm --filter mpa-marketing build && pnpm --filter mpa-marketing test:a11y` (`apps/marketing/tests/a11y.spec.ts`); Lighthouse budgets in CI (`npx --yes @lhci/cli@0.14.x autorun --config=lighthouserc.json` in `apps/marketing`, on the built `out/`).
  - Web: `jest-axe` in `web/__tests__/accessibility.test.tsx`, run by `pnpm --filter pdf-accessibility-web test`; `web-ci.yml` runs `pnpm run test --testPathPatterns="a11y|accessibility"`.
  - CI `compliance-check.yml` (PRs touching `web/**` or `services/api/**`): `@axe-core/cli` and pa11y against `http://localhost:3000`, WCAG 2 AA. It has been failing on recent runs; don't treat it as a gate.
  - Lint: `eslint-config-next/core-web-vitals` (includes Next's `jsx-a11y` subset) in web, dashboard and marketing.
  - Dashboard: none specific.
- Browser scan: yes. `@playwright/test`/`playwright@1.63.0`, `@axe-core/playwright@4.13.0` and `axe-core@4.13.0` are in `node_modules` (root `.pnpm`; `apps/marketing/node_modules/@axe-core/playwright` linked). Browsers may need `pnpm exec playwright install chromium`.
- Rendering UI locally for a scan:
  - Marketing: `pnpm --filter mpa-marketing build`, then `pnpm --filter mpa-marketing start` (serves `out/` on `http://127.0.0.1:3100`), or `pnpm --filter mpa-marketing dev` on port 3002.
  - Web: `pnpm --filter pdf-accessibility-web dev --port 3000` → `http://localhost:3000`.
  - Dashboard: `pnpm --filter accesspdf-dashboard dev` → `http://localhost:3001`; most pages need sign-in and the backend (`make dev`, plus `AUTH_DATABASE_URL`, `BETTER_AUTH_SECRET`, `BETTER_AUTH_URL`). For a component alone, render it in a Jest test with `jest-axe`.

## Sentry

off — no `@sentry/*`, `sentry_sdk`, `Sentry.init`, `SENTRY_DSN`, `.sentryclirc` or `sentry-cli` step in the repo (only a planning mention in `docs/implementation-plan.md`).

## Rules that bite

- Filter web by its package name: `pnpm --filter pdf-accessibility-web …`. `pnpm --filter web` (as in `CLAUDE.md` and `required-checks.yml`) matches nothing and silently succeeds (verified).
- In a worktree, `core.hooksPath` must point at that worktree's `.husky/_`; unset the inherited value (`CLAUDE.md`).
- Python formatting uses the root config: `./venv/bin/black --config pyproject.toml <file>`; subprojects may carry their own `[tool.black]` (`.husky/pre-commit`, PRs #78, #81, #90).
- All Python tooling runs from `./venv/bin/` (`CLAUDE.md`, `Makefile`).
- Apps with their own `eslint.config.mjs` (web, dashboard, apps/marketing) lint with their own ESLint 9 config; the root `.eslintrc.js` (ESLint 8) covers the rest (`.husky/pre-commit`).
- `pnpm install --frozen-lockfile` in CI: any dependency change must commit the regenerated `pnpm-lock.yaml`.
- `next-env.d.ts` is generated by `next build`/`next dev` and gitignored (`.gitignore`, commit `5484f25`): never commit it or format it.
- `required-checks.yml` fails on any `debugger;` statement and any merge-conflict marker in `.py/.ts/.tsx/.js/.jsx`; warns on `console.log`/`console.error` in `dashboard/src`.
- Trivy (CRITICAL/HIGH, exit 1) and TruffleHog run on every PR: a new vulnerable dependency or a committed secret blocks merge. The pre-commit hook also blocks secret-like literals.
- Shared schemas in `packages/schemas/` affect all services (`CLAUDE.md`).
- Marketing copy must pass `pnpm --filter mpa-marketing check:copy` (`apps/marketing/src/content/banned-phrases.json`).
- Merge only when every check on the latest commit has finished and passed or skipped; never `--admin` (`CLAUDE.md`).
- Check for peer sessions before planning: the owner runs many sessions at once; compare HEAD to `origin/main` and look at open branches (`docs/ADR-COMPLETION-PLAN.md` section 6 lists in-flight work).

## Security hot spots

- API auth: `services/api/app/auth.py`, `security.py`, `middleware/api_key_auth.py`, `quota.py`, routes `auth.py`, `api_keys.py`, `admin.py`, `registration.py`, `webhooks.py`, `client.py`, `documents.py`.
- Dashboard auth (BetterAuth): `dashboard/auth.ts`, `dashboard/src/lib/auth-*.ts`, `auth.ts`, `rbac-middleware.ts`, `dashboard-api-proxy.ts`, `dashboard/src/middleware.ts`, `dashboard/src/app/api/**`, `dashboard/better-auth_migrations/`.
- Tenancy and data: Mongo/DocumentDB access (`dashboard/src/lib/mongodb.ts`, `packages/schemas/`), the worker's S3 client, uploads (`web/components/*Upload*`, `dashboard/src/hooks/useS3Upload.ts`). ADR-0008 (pooled multi-tenancy) governs tenant keys.
- Infra and CI credentials: `infra/alchemy/**` (IAM and OIDC roles in `stacks/platform.ts`, trust in `src/github.ts`, `stacks/account.ts`), `.github/workflows/**` (deploy roles, environments).
- User input: PDF uploads and parsing (`services/functions/*`, `services/worker`), WordPress plugin admin pages (`integrations/wordpress/includes/**`).

## Users and UI

- `apps/marketing`: the public (higher-ed accessibility buyers); static site, lead-capture forms (`PdfCheckForm`, `SiteReportForm`), own components in `apps/marketing/src/components` (Button, FormField, SkipLink…). WCAG 2.2 AA and Lighthouse budgets are gated in CI.
- `web`: end users uploading PDFs; Tailwind 4, `lucide-react` icons.
- `dashboard`: customers and admins (`(admin)` and `(dashboard)` route groups); Radix UI primitives under `dashboard/src/components/ui`, Tailwind 4 (`globals.css`, `tailwind-v3-colors.css`).
- WordPress plugin: site admins in wp-admin.
- The product sells accessibility, so every surface must itself meet WCAG 2.2 AA. A user must never see another tenant's documents or reach admin routes without the admin role.

## Always escalate

- Any `alchemy deploy`, changes to `infra/alchemy/stacks/account.ts`, the state configuration in `infra/alchemy/src/runtime.ts`, IAM/OIDC trust, or GitHub environments and secrets (`docs/ADR-COMPLETION-PLAN.md` section 3: owner actions).
- Deploy workflows and production deploy paths (`build-and-deploy-lambda.yml`, `release.yml`, `rollback.yml`, deploy jobs in `ci.yml`, `web-ci.yml`, `api-ci.yml`, `marketing-site.yml`).
- Changing the required-check workflow (`required-checks.yml`) or rulesets.
- Authentication and identity changes (ADR-0007 is on hold pending the owner), and database migrations (`dashboard/better-auth_migrations/`, ADR-0006).
- Anything needing third parties or licences (PDFix, Bedrock access; see `docs/ADR-COMPLETION-PLAN.md`).
