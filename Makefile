.PHONY: local local-reset local-e2e wordpress local-sso local-sso-e2e test-worker init test test-dev test-pipeline typecheck-pipeline test-triage test-crawler test-db typecheck-db db-up db-setup db-reset db-psql build deploy clean lint format help up down seed dev dev-web dev-dashboard dev-frontend dev-full dev-stop dev-status dev-logs pipeline-up evidence-e2e

# Default target
help:
	@echo "🚀 PDF Accessibility Service - Development Commands:"
	@echo ""
	@echo "🎯 Quick Start:"
	@echo "  local         - Run the remediation pipeline locally: upload a PDF at http://localhost:8787"
	@echo "  local-e2e     - End-to-end test against a running 'make local' (second terminal)"
	@echo "  wordpress     - Local WordPress with the plugin, sample PDFs, connected to 'make local' (second terminal)"
	@echo "  local-sso     - 'make local' plus Keycloak with SAML and OIDC test campuses"
	@echo "  local-sso-e2e - Browser sign-in checks against a running 'make local-sso'"
	@echo "  up            - Start complete local development stack (one-command)"
	@echo "  down          - Stop all services started with 'up'"
	@echo "  seed          - Populate database with sample data"
	@echo "  seed-admin    - Create admin user from dashboard/.env.local"
	@echo ""
	@echo "🗄️  Postgres (system of record):"
	@echo "  db-up         - Start Postgres, migrate and seed the demo tenant"
	@echo "  db-setup      - Migrate and seed again (idempotent)"
	@echo "  db-reset      - Delete the local database and set it up from scratch"
	@echo "  db-psql       - Open psql as app_rw (row-level security applies)"
	@echo "  test-db       - Run the database package's tests against local Postgres"
	@echo ""
	@echo "📋 Setup & Maintenance:"
	@echo "  init          - Initialize development environment"
	@echo "  clean         - Clean build artifacts and volumes"
	@echo ""
	@echo "🏗️  Development:"
	@echo "  dev           - Start backend services only (Docker)"
	@echo "  dev-web       - Start public web app (port 3000)"
	@echo "  dev-dashboard - Start admin dashboard (port 3001)"
	@echo "  dev-frontend  - Start both frontend apps"
	@echo "  dev-full      - Start everything (backend + frontend)"
	@echo "  dev-stop      - Stop all development services"
	@echo "  dev-status    - Show development environment status"
	@echo "  dev-logs      - Follow logs from all services"
	@echo ""
	@echo "🔨 Build & Test:"
	@echo "  build         - Build all services"
	@echo "  test          - Run all tests"
	@echo "  test-dev      - Run development tests only"
	@echo "  test-pipeline - Run the pipeline package's tests"
	@echo "  typecheck-pipeline - Type-check the pipeline package (mypy --strict)"
	@echo "  test-triage   - Type-check and test the triage rules engine"
	@echo "  test-crawler  - Type-check and test the crawler (needs make db-up for its Postgres tests)"
	@echo "  test-worker   - Type-check and unit-test the pipeline Worker (workers/pipeline)"
	@echo "  pipeline-up       - Start moto, the veraPDF validator and the evidence service (Docker)"
	@echo "  evidence-e2e      - Validate, write and verify an evidence pack against pipeline-up"
	@echo ""
	@echo "✨ Code Quality:"
	@echo "  lint          - Run linters"
	@echo "  format        - Format code"
	@echo ""
	@echo "🚀 Deployment:"
	@echo "  deploy        - Deploy to production"
	@echo ""
	@echo "🌐 URLs:"
	@echo "  http://localhost:3000  - Public Web App"
	@echo "  http://localhost:3001  - Admin Dashboard" 
	@echo "  http://localhost:8000  - API"
	@echo "  http://localhost:4566  - LocalStack"

# Initialize development environment
init:
	@echo "🚀 Initializing development environment..."
	@echo "📦 Setting up Python virtual environment..."
	python3 -m venv venv
	./venv/bin/pip install -r requirements-dev.txt
	@echo "📦 Installing Node.js dependencies..."
	pnpm install
	pnpm add -g concurrently
	@echo "🔨 Building Docker services..."
	docker-compose build
	@echo "🪝 Installing pre-commit hooks..."
	git config --unset-all core.hooksPath || true
	./venv/bin/pre-commit install
	@echo "✅ Development environment initialized!"
	@echo "💡 To activate Python environment: source venv/bin/activate"

# Run all tests (should pass in CI/production)
test:
	@echo "🧪 Running all tests..."
	docker-compose -f docker-compose.test.yml run --rm api-test
	@echo "✅ All tests passed!"

# Run core/development tests only (should always pass during development)
test-dev:
	@echo "🧪 Running development tests..."
	docker-compose -f docker-compose.test.yml run --rm api-test pytest tests/test_models.py tests/test_auth.py tests/unit/ tests/api/test_endpoints.py -v
	@echo "✅ Development tests passed!"

# Build all services
build:
	@echo "🔨 Building all services..."
	docker-compose build
	pnpm -r build
	@echo "✅ All services built!"

# Infrastructure deploys are manual and per stack (infra/alchemy/README.md, ADR-0012)
deploy:
	@echo "Infrastructure is deployed with Alchemy, one stack at a time:"
	@echo "  cd infra/alchemy && pnpm alchemy deploy --config stacks/platform.ts --stage <env> --profile <profile>"
	@echo "See infra/alchemy/README.md for the order and the GitHub Infrastructure CI workflow."


# Local remediation pipeline (docs/LOCAL-PIPELINE.md): Postgres, the Python pipeline service
# and the Worker with the remediate Workflow under wrangler dev. No cloud account needed.
local:
	./scripts/local/start.sh

local-reset:
	./scripts/local/start.sh --reset

local-sso:
	./scripts/local/start.sh --sso

local-sso-e2e:
	cd workers/auth && pnpm exec playwright install chromium && pnpm e2e:sso

local-e2e:
	MPA_LOCAL_API=http://127.0.0.1:8787 services/pipeline/.venv/bin/pytest -c /dev/null -p no:cacheprovider -q tests/test_remediate_local.py tests/test_crawl_local.py tests/test_webhooks_local.py tests/test_connectors_local.py tests/test_billing_local.py tests/test_restarts_local.py

# Local WordPress (WordPress Playground) with the plugin from integrations/wordpress, sample PDFs
# and a connector key for the running `make local` stack. MPA_API=... points it elsewhere; see
# scripts/local/wordpress/start.mjs.
WP_E2E := integrations/wordpress/tests/e2e
wordpress: $(WP_E2E)/node_modules/.package-lock.json
	node scripts/local/wordpress/start.mjs

$(WP_E2E)/node_modules/.package-lock.json: $(WP_E2E)/package-lock.json
	cd $(WP_E2E) && npm ci --no-audit --no-fund

workers/pipeline/node_modules/.modules.yaml: workers/pipeline/pnpm-lock.yaml
	cd workers/pipeline && pnpm install --ignore-workspace --frozen-lockfile

test-worker: workers/pipeline/node_modules/.modules.yaml
	cd workers/pipeline && pnpm typecheck && pnpm test

# Pipeline package (services/pipeline): installs it into venv/ in editable mode
venv/.mpa-pipeline-installed: services/pipeline/pyproject.toml
	./venv/bin/pip install -e "services/pipeline[dev]"
	touch $@

test-pipeline: venv/.mpa-pipeline-installed
	cd services/pipeline && ../../venv/bin/pytest -q

typecheck-pipeline: venv/.mpa-pipeline-installed
	cd services/pipeline && ../../venv/bin/mypy

# Triage rules engine (services/triage, Inventory Spec 3)
venv/.mpa-triage-installed: services/triage/pyproject.toml
	./venv/bin/pip install -e "services/triage[dev]"
	touch $@

test-triage: venv/.mpa-triage-installed
	cd services/triage && ../../venv/bin/mypy && ../../venv/bin/pytest -q

# Crawler (services/crawler, Inventory Spec 2)
venv/.mpa-crawler-installed: services/crawler/pyproject.toml venv/.mpa-db-installed
	./venv/bin/pip install -e "services/crawler[dev]"
	touch $@

test-crawler: venv/.mpa-crawler-installed
	cd services/crawler && ../../venv/bin/mypy && ../../venv/bin/pytest -q

# Database package (services/db): migrations, RLS helpers, local seed
venv/.mpa-db-installed: services/db/pyproject.toml
	./venv/bin/pip install -e "services/db[dev]"
	touch $@

test-db: venv/.mpa-db-installed db-up
	cd services/db && ../../venv/bin/pytest -q

typecheck-db: venv/.mpa-db-installed
	cd services/db && ../../venv/bin/mypy

# Local Postgres 17 (stand-in for Neon). The app connects as app_rw:
#   postgresql://app_rw:app_rw_dev@localhost:5432/mpa
# Demo tenant 00000000-0000-4000-8000-000000000001 (slug demo)
db-up:
	docker-compose up -d --wait postgres
	docker-compose run --rm --build db-setup

db-setup:
	docker-compose run --rm --build db-setup

db-reset:
	docker-compose rm -sf postgres
	-docker volume rm pdf_accessibility_postgres17_data
	$(MAKE) db-up

db-psql:
	docker-compose exec -e PGPASSWORD=app_rw_dev postgres psql -h localhost -U app_rw -d mpa
# Pipeline Spec 4 services: moto (S3 Object Lock + KMS), validator-verapdf, evidence
pipeline-up:
	docker compose --profile pipeline up -d --build --wait moto validator-verapdf evidence

evidence-e2e: venv/.mpa-pipeline-installed
	./venv/bin/pip install -q -e "services/pipeline[aws]"
	./venv/bin/python services/pipeline/scripts/evidence_e2e.py

# Run linters
lint:
	@echo "🔍 Running linters..."
	./venv/bin/ruff check .
	pnpm -r lint
	@echo "✅ Linting complete!"

# Format code
format:
	@echo "✨ Formatting code..."
	./venv/bin/black .
	./venv/bin/ruff check . --fix
	pnpm -r format
	@echo "✅ Code formatted!"



# Start public web app only
dev-web:
	@echo "🌐 Starting public web app..."
	pnpm --filter=pdf-accessibility-web dev --port 3000
	@echo "✅ Web app running on http://localhost:3000"

# Start admin dashboard only
dev-dashboard:
	@echo "📊 Starting admin dashboard..."
	pnpm --filter=accesspdf-dashboard dev
	@echo "✅ Dashboard running on http://localhost:3001"

# Start both frontend apps
dev-frontend:
	@echo "🎨 Starting both frontend applications..."
	npx concurrently -p "[{name}]" -n "web,dashboard" -c "cyan,magenta" \
		"pnpm --filter=pdf-accessibility-web dev --port 3000" \
		"pnpm --filter=accesspdf-dashboard dev --port 3001"

# Start everything (backend + frontend)
dev-full:
	@echo "🚀 Starting full development stack..."
	@echo "📋 Backend services..."
	docker-compose up -d
# 	@sleep 3
# 	@echo "📋 Frontend applications..."
# 	npx concurrently -p "[{name}]" -n "web,dashboard" -c "cyan,magenta" \
# 		"pnpm --filter=pdf-accessibility-web dev --port 3000" \
# 		"pnpm --filter=accesspdf-dashboard dev --port 3001"

# Stop all development services
dev-stop:
	@echo "⏹️  Stopping all development services..."
	@echo "🔻 Stopping frontend processes..."
	-@pkill -f "next dev" || true
	@echo "🔻 Stopping backend services..."
	docker-compose down
	@echo "✅ All development services stopped!"


# Follow logs from all services
dev-logs:
	@echo "📋 Following logs from all services..."
	@echo "💡 Press Ctrl+C to stop"
	docker-compose logs -f

# =============================================================================
# ONE-COMMAND LOCAL DEVELOPMENT STACK
# =============================================================================

# Start complete local development stack with native pnpm frontends
up:
	@echo "🚀 Starting complete local development stack..."
	@echo ""
	@echo "📦 Starting infrastructure services..."
	docker-compose up -d localstack redis postgres postgres-auth clamav
	@echo ""
	@echo "⏳ Waiting for infrastructure to be ready..."
	@sleep 15
	@echo ""
	@echo "🗄️  Migrating Postgres and seeding the demo tenant..."
	docker-compose run --rm --build db-setup
	@echo ""
	@echo "🔧 Starting application services..."
	docker-compose up -d api worker
	@echo ""
	@echo "⚙️  Starting processing functions..."
	docker-compose up -d function-ocr function-structure function-tagger function-exporter function-validator function-notifier
	@echo ""
	@echo "🎨 Starting frontend applications with pnpm..."
	@echo "🔸 Starting dashboard and web apps in the background..."
	@nohup pnpm --filter=accesspdf-dashboard dev --port 3001 > dashboard.log 2>&1 &
	@nohup pnpm --filter=pdf-accessibility-web dev --port 3000 > web.log 2>&1 &
	@echo ""
	@echo "🎉 Complete local development stack started successfully!"
	@echo ""
	@echo "🌐 Available services:"
	@echo "  🔌 API:              http://localhost:8000"
	@echo "  📊 Admin Dashboard:  http://localhost:3001 (pnpm dev)"
	@echo "  🌐 Public Web App:   http://localhost:3000 (pnpm dev)"
	@echo "  ☁️  LocalStack:       http://localhost:4566"
	@echo "  🧰 Redis:            redis://localhost:6379"
	@echo "  🛡️  PostgreSQL:       postgresql://app_rw:app_rw_dev@localhost:5432/mpa (demo tenant 00000000-0000-4000-8000-000000000001)"
	@echo "  🔐 Auth PostgreSQL:  postgresql://postgres:password@localhost:5433/better_auth"
	@echo "  🔍 ClamAV:           localhost:3310"
	@echo "  ⚙️  Functions (8001-8007): Router, OCR, Structure, Tagger, Exporter, Validator, Notifier"
	@echo ""
	@echo "📋 Next steps:"
	@echo "  1. Run 'make seed-admin' to create admin user"
	@echo "  2. Frontend logs: tail -f dashboard.log (dashboard) or tail -f web.log (web)"
	@echo "  3. View data: make db-psql"
	@echo ""
	@echo "✅ All services running with optimal development experience!"

# Bring down all services started with 'make up'
down:
	@echo "⏹️ Shutting down complete local development stack..."
	@echo ""
	@echo "🔻 Stopping frontend pnpm processes..."
	-@pkill -f "pnpm.*dev" || true
	-@pkill -f "next.*dev" || true
	@echo ""
	@echo "🔻 Stopping Docker services..."
	docker-compose down
	@echo ""
	@echo "🧹 Cleaning up log files..."
	-@rm -f dashboard.log web.log
	@echo ""
	@echo "✅ All services have been stopped!"
	@echo ""
	@echo "💡 If you need to clean up volumes as well, use 'make clean' instead"

# Seed database with sample data
seed:
	@echo "🌱 Migrating Postgres and seeding the demo tenant (idempotent)..."
	docker-compose run --rm --build db-setup

# Seed admin user from dashboard/.env.local
seed-admin:
	@echo "👤 Creating admin user from dashboard/.env.local..."
	@cd dashboard && node seed-admin-better-auth.js
	@echo "✅ Admin user created successfully!"

# =============================================================================
# UPDATED TARGETS FOR LOCAL STACK
# =============================================================================

# Update dev target to use new infrastructure
dev:
	@echo "🏃 Starting backend services with local infrastructure..."
	docker-compose up -d --wait postgres
	docker-compose run --rm --build db-setup
	docker-compose up -d localstack redis api worker
	@echo ""
	@echo "✅ Backend services running:"
	@echo "  🔌 API: http://localhost:8000"
	@echo "  🗄️  Postgres: postgresql://app_rw:app_rw_dev@localhost:5432/mpa (make db-psql)"
	@echo "  ☁️  LocalStack: http://localhost:4566"
	@echo ""
	@echo "💡 Demo tenant is seeded; 'make seed' re-runs it"
	@echo "💡 Run 'make dev-dashboard' to start the frontend"

# Update clean target to include new volumes
clean:
	@echo "🧹 Cleaning build artifacts and volumes..."
	docker-compose down -v
	docker volume prune -f
	rm -rf node_modules
	rm -rf */node_modules
	rm -rf **/__pycache__
	rm -rf **/dist
	rm -rf **/build
	rm -rf **/.next
	rm -rf venv
	pnpm store prune
	@echo "✅ Cleanup complete!"

# Updated status check for all services
dev-status:
	@echo "📊 Development Environment Status:"
	@echo ""
	@echo "🐳 Infrastructure Services:"
	@docker-compose ps localstack redis postgres clamav 2>/dev/null || echo "  ❌ Infrastructure not running"
	@echo ""
	@echo "🔌 Application Services:"
	@docker-compose ps api worker 2>/dev/null || echo "  ❌ Applications not running"
	@echo ""
	@echo "⚙️  Processing Functions:"
	@docker-compose ps function-ocr function-structure function-tagger function-exporter function-validator function-notifier 2>/dev/null || echo "  ❌ Functions not running"
	@echo ""
	@echo "📱 Frontend Services:"
	@docker-compose ps dashboard web 2>/dev/null || echo "  ❌ Frontend apps not running"
	@echo ""
	@echo "🌐 Port Usage:"
	@echo "  Port 3000: $$(lsof -ti:3000 > /dev/null && echo "✅ In Use (Web App)" || echo "❌ Free")"
	@echo "  Port 3001: $$(lsof -ti:3001 > /dev/null && echo "✅ In Use (Dashboard)" || echo "❌ Free")"
	@echo "  Port 8000: $$(lsof -ti:8000 > /dev/null && echo "✅ In Use (API)" || echo "❌ Free")"
	@echo "  Port 4566: $$(lsof -ti:4566 > /dev/null && echo "✅ In Use (LocalStack)" || echo "❌ Free")"
	@echo "  Port 5432: $$(lsof -ti:5432 > /dev/null && echo "✅ In Use (PostgreSQL)" || echo "❌ Free")"
	@echo "  Port 6379: $$(lsof -ti:6379 > /dev/null && echo "✅ In Use (Redis)" || echo "❌ Free")"
	@echo "  Port 3310: $$(lsof -ti:3310 > /dev/null && echo "✅ In Use (ClamAV)" || echo "❌ Free")"
	@echo "  Ports 8001-8007: Function services"
	@echo ""
	@echo "🗄️  Database Status:"
	@echo -n "  PostgreSQL: "
	@docker exec pdf-accessibility-postgres pg_isready -U postgres --quiet 2>/dev/null && echo "✅ Connected" || echo "❌ Not connected"
	@echo ""
	@echo "☁️  LocalStack Status:"
	@curl -s http://localhost:4566/_localstack/health 2>/dev/null | grep -q '"s3": "available"' && echo "  ✅ S3 ready" || echo "  ❌ S3 not ready"
	@curl -s http://localhost:4566/_localstack/health 2>/dev/null | grep -q '"sqs": "available"' && echo "  ✅ SQS ready" || echo "  ❌ SQS not ready"
