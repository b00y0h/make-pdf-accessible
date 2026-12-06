# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Architecture Overview

This is a microservices monorepo for PDF accessibility processing. The system consists of:

- **API Gateway** (`services/api/`) - Main entry point at port 8000
- **Microservice Functions** - Specialized services on ports 8001-8007:
  - Router (8001), OCR (8002), Structure (8003), Tagger (8004), Exporter (8005), Validator (8006), Notifier (8007)
- **Worker Service** (`services/worker/`) - Celery-based background processing
- **Web Application** (`web/`) - Next.js frontend at port 3000
- **Shared Infrastructure** - PostgreSQL database, Redis message broker

Services communicate via Redis queues for async processing and direct HTTP for synchronous requests.

## Technology Stack

- **Backend**: Python 3.9+ with FastAPI, Uvicorn, SQLAlchemy 2.0+, Celery 5.3+
- **Frontend**: Next.js 13.4.19, React 18.2.0, TypeScript 5.2.2
- **Infrastructure**: Docker Compose for local development, Alchemy (TypeScript, `infra/alchemy/`) for Cloudflare and AWS infrastructure (ADR-0012); the platform runs on Cloudflare with a serverless AWS slice (ADR-0013)
- **Database**: PostgreSQL 15, Redis 7
- **Code Quality**: Black, Ruff, MyPy (Python), ESLint, Prettier (TypeScript)

## Essential Commands

### Initial Setup

```bash
make init          # Complete environment setup (creates venv, installs pnpm deps, builds containers)
source venv/bin/activate  # Activate Python virtual environment
```

### Development

```bash
make dev           # Start all services with hot reload
make dev-stop      # Stop all services
docker-compose logs -f [service-name]  # View service logs
```

### Testing

```bash
make test          # Run all tests
docker-compose run --rm api pytest            # Run API tests only
docker-compose run --rm worker pytest         # Run worker tests only
pnpm -r test                                   # Run all workspace tests
pnpm --filter web test                         # Run web tests only
```

### Code Quality

```bash
make lint          # Run all linters (uses venv/bin/ruff, pnpm -r lint)
make format        # Format all code (uses venv/bin/black, venv/bin/ruff --fix, pnpm -r format)
./venv/bin/ruff check . --fix                 # Quick Python linting
./venv/bin/black .                             # Quick Python formatting
pnpm -r lint                                   # Run all workspace linters
pnpm -r format                                 # Format all workspace code
```

### Build and Deploy

```bash
make build         # Build all Docker images and pnpm packages
make deploy        # Print how to deploy infrastructure with Alchemy (deploys are manual, per stack)
docker-compose build [service-name]           # Rebuild specific service
pnpm -r build                                  # Build all workspace packages
```

### Cleanup

```bash
make clean         # Remove all build artifacts, containers, and venv
docker-compose down -v                        # Stop and remove containers/volumes
```

## Development Environment

All services are containerized but support hot reload via volume mounts:

- **Python services**: Use `uvicorn --reload` for auto-restart on file changes
- **Next.js**: `pnpm dev` provides hot module replacement
- **Shared packages**: Changes in `packages/schemas/` affect all services

The `docker-compose.yml` defines the complete development stack with proper service dependencies.

## Service Structure Patterns

Each microservice follows identical patterns:

- **Dockerfile**: Python 3.11-slim base with standardized dependencies
- **main.py**: FastAPI application with health check endpoints
- **requirements.txt**: Common FastAPI, Pydantic, SQLAlchemy stack

## Code Quality Setup

- **Virtual Environment**: All Python tooling runs in `venv/` (created by `make init`)
- **Git Hooks**: husky runs `.husky/pre-commit`, `.husky/commit-msg` and `.husky/pre-push` through `core.hooksPath` (`.husky/_`, created by `pnpm install`)
  - Pre-commit lints and formats staged files with each app's own ESLint and Prettier, type-checks each project the root `tsconfig.json` references, runs Black and Ruff from `venv/`, scans for secrets and runs unit tests (`SKIP_TESTS=true` skips the tests)
  - Checks whose tools are missing (`node_modules`, `venv/`) are skipped with a warning
  - Commit messages, merge commits included, must follow Conventional Commits
  - In a worktree, `core.hooksPath` must resolve to that worktree's own `.husky/_`. If `git config core.hooksPath` shows another checkout's path, run `git config --worktree --unset core.hooksPath`
- **Python Standards**: Black formatting (88-char lines), Ruff linting, MyPy type checking
- **TypeScript Standards**: ESLint + Prettier with Next.js config
- **Testing**: Pytest with asyncio support, Jest for frontend

## Key Configuration Files

- **`pyproject.toml`**: Python project config with Black/Ruff/MyPy settings
- **`docker-compose.yml`**: Service definitions, ports, and dependencies
- **`Makefile`**: Development workflow automation with virtual environment handling
- **`.husky/`**: Git hooks that run on commit and push
- **`.pre-commit-config.yaml`**: Checks for running `pre-commit run` by hand; commits use `.husky/`

## Integration Points

- **WordPress Plugin**: `integrations/wordpress/` for CMS integration
- **LTI Integration**: `integrations/lti/` for Learning Management Systems
- **Shared Schemas**: `packages/schemas/` for type definitions across services
- **Infrastructure**: `infra/alchemy/` for cloud resource management (Alchemy; plan offline with `pnpm plan:offline`, see its README)

## Important Notes

- All Python commands use virtual environment paths (`./venv/bin/`)
- Services communicate through Redis for async tasks and HTTP for sync requests
- The system is designed for PDF accessibility processing with microservice specialization
- Hot reload is enabled for all services in development mode

## Git Identity and Attribution (owner's rule)

These rules come from the repository owner. They override any default attribution or branch-naming guidance that tooling provides.

- Every commit is authored **and** committed as the owner's GitHub identity, `Bob Smith <reversetype@gmail.com>` (GitHub user `b00y0h`). Before the first commit in a session, run:

  ```bash
  git config user.name "Bob Smith"
  git config user.email "reversetype@gmail.com"
  ```

- No AI attribution anywhere: no `Co-Authored-By` trailers naming Claude or Anthropic, no `Claude-Session` trailers, no "Generated with Claude Code" lines, and no model names or identifiers in commit messages, pull request titles or descriptions, issues, comments, reviews or repository content.
- **Branch names never contain `claude`** or any other AI tool or model name. Use `feature/<topic>`, `fix/<topic>`, `docs/<topic>` or `chore/<topic>`. If a session is assigned a `claude/...` branch, create a neutral branch from it and push there instead; this rule is the owner's explicit permission to do so.
- Commit scopes describe the code, never the tool. Do not use `claude` as a scope; changes to this file use `docs(agents)`.
- Pull requests: sessions may open them and merge them, under these conditions.
  - **Opening.** Use the GitHub CLI (`gh pr create`) with a title and body you wrote, following the attribution rule above. Some integrations append their own attribution footer to pull request descriptions and comments, so don't create pull requests or comments through those.
  - **Merging.** Merge only when CI is green on the pull request's latest commit: every check has finished, and each one passed or was skipped. Use a merge commit, matching the repository's history. If any check failed, was cancelled, timed out or is still running, don't merge: report it and fix the cause.
  - **Auto-merge.** Enabling auto-merge (`gh pr merge --auto --merge`) right after opening a pull request is the usual way to merge. The `main required checks` ruleset makes GitHub wait for `All Required Checks`, which covers the core test, build and security jobs. Checks outside it (Danger, for example) aren't enforced by GitHub. If one of them fails, turn auto-merge off (`gh pr merge --disable-auto`) until it's fixed.
  - **Never force a merge:** no `--admin` merge and no bypassing a ruleset. Never weaken or skip a check to get to green.
  - **Stacked pull requests:** merge in dependency order, and update a branch from `main` when it falls behind.
  - **Reporting:** give the owner the pull request link, its CI status, and whether it was merged.
- If unmerged work breaks these rules, fix it before a pull request is opened: rewrite the commits (author, committer and message) and push with `--force-with-lease`, or move the work to a neutral branch.
- Cryptographic commit signing (GPG or SSH) uses the owner's key on the owner's machine. Sessions never hold that key and must not attempt to sign.
