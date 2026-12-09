#!/usr/bin/env bash
# Start the whole remediation pipeline locally with one command (docs/LOCAL-PIPELINE.md):
#
#   Postgres 17 (Docker Compose, migrated and seeded by services/db)
#   the Python pipeline service (split, OCR, tag-page, describe, merge, evidence) on :8080
#   the crawler service (services/crawler) on :8081, which the crawl Workflow calls in batches
#   the validator and evidence store (Docker Compose "pipeline" profile), when present
#   the pipeline Worker under `wrangler dev` on :8787: jobs API, remediate Workflow,
#   R2 buckets and the job-events Queue on the real Workers runtime, state in .wrangler/
#   the auth Worker under `wrangler dev` on :8788: sign-in, sessions, tenants and SSO
#   (docs/SIGN-IN.md); the console signs in through it, API keys work without it
#
# Nothing touches a cloud account. Ctrl-C stops everything this script started; Postgres keeps
# running (make dev-stop or docker compose stop postgres).
#
# Options:
#   --containers     run the Python steps as a Cloudflare Container (needs Docker) instead of
#                    a local process, as deployed stages do
#   --no-validation  skip the validator and evidence services even if they are available
#   --reset          delete local R2, Workflow and Queue state first (.wrangler/state)
#   --sso            also start Keycloak (:8180) with a SAML and an OIDC test campus, and
#                    set up their tenants (make local-sso)
#
# Tagging engines: ENGINE picks the one whose output is the job's (default fake); COMPARE lists
# others (comma-separated) that tag every page beside it, shown side by side in the job view
# (default inhouse when ENGINE is fake, else fake; COMPARE= turns it off):
#   make local                          fake, with the in-house engine beside it
#   make local ENGINE=inhouse COMPARE=  the in-house engine alone
# The in-house engine reads MPA_INHOUSE_LAYOUT (default hybrid: Docling plus the heuristic, installed
# here on first run; heuristic skips Docling; docling) and
# MPA_INHOUSE_ADVISOR (off, canned, anthropic, bedrock: the last two call Claude and cost money).
#
# OCR needs the tesseract binary (brew install tesseract); without it scanned pages are tagged
# without OCR. Alt text uses a canned stub; ALT_TEXT_MODE=bedrock make local calls Claude on
# Bedrock with your AWS credentials (costs money), ALT_TEXT_MODE=off skips the step.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
WORKER="$ROOT/workers/pipeline"
AUTH="$ROOT/workers/auth"
AUTH_PORT="${AUTH_PORT:-8788}"
PIPELINE="$ROOT/services/pipeline"
VENV="$PIPELINE/.venv"
API_PORT="${API_PORT:-8787}"
PIPELINE_PORT="${PIPELINE_PORT:-8080}"
CRAWLER_PORT="${CRAWLER_PORT:-8081}"
VALIDATOR_PORT="${VALIDATOR_PORT:-8090}"

use_containers=0
validation=1
reset=0
sso=0
for arg in "$@"; do
  case "$arg" in
    --containers) use_containers=1 ;;
    --no-validation) validation=0 ;;
    --reset) reset=1 ;;
    --sso) sso=1 ;;
    -h | --help)
      sed -n '2,34p' "$0" | sed 's/^# \{0,1\}//'
      exit 0
      ;;
    *)
      echo "unknown option: $arg (try --help)" >&2
      exit 2
      ;;
  esac
done

say() { printf '\033[1;34m==>\033[0m %s\n' "$*"; }
fail() {
  printf '\033[1;31mError:\033[0m %s\n' "$*" >&2
  exit 1
}

# --- Prerequisites ------------------------------------------------------------------------
command -v docker >/dev/null || fail "Docker is required for Postgres (https://docs.docker.com/get-docker/)"
docker info >/dev/null 2>&1 || fail "Docker is installed but not running; start Docker Desktop and retry"
command -v node >/dev/null || fail "Node.js 22.12 or later is required"
node -e 'const [a,b]=process.versions.node.split(".").map(Number); process.exit(a>22||(a===22&&b>=12)?0:1)' ||
  fail "Node.js 22.12 or later is required (found $(node -v))"
command -v pnpm >/dev/null || fail "pnpm is required (corepack enable)"

# Python for services/pipeline: the version in services/pipeline/.python-version (3.12).
# uv provides it (downloading it if needed); without uv, any Python 3.11+ on PATH or in the
# usual Homebrew and pyenv places will do. macOS's own python3 is 3.9, which is too old.
PY_VERSION="$(tr -d '[:space:]' <"$PIPELINE/.python-version")"
py_ok() { "$1" -c 'import sys; sys.exit(0 if sys.version_info >= (3, 11) else 1)' 2>/dev/null; }
UV=""
command -v uv >/dev/null && UV="$(command -v uv)"
[ -z "$UV" ] && [ -x "$HOME/.local/bin/uv" ] && UV="$HOME/.local/bin/uv"
[ -z "$UV" ] && [ -x "$HOME/.cargo/bin/uv" ] && UV="$HOME/.cargo/bin/uv"

PYTHON=""
if [ -x "$VENV/bin/python" ] && py_ok "$VENV/bin/python"; then
  PYTHON="$VENV/bin/python"
elif [ -n "$UV" ]; then
  PYTHON="uv"
else
  for candidate in python3.13 python3.12 python3.11 \
    /opt/homebrew/bin/python3.13 /opt/homebrew/bin/python3.12 /opt/homebrew/bin/python3.11 \
    /usr/local/bin/python3.13 /usr/local/bin/python3.12 /usr/local/bin/python3.11 \
    "$HOME/.pyenv/shims/python3" python3; do
    if command -v "$candidate" >/dev/null 2>&1 && py_ok "$candidate"; then
      PYTHON="$(command -v "$candidate")"
      break
    fi
  done
fi
[ -n "$PYTHON" ] || fail "Python 3.11 or later is required for services/pipeline. The easiest fix:
    brew install uv        (or: curl -LsSf https://astral.sh/uv/install.sh | sh)
  then run make local again; uv downloads Python $PY_VERSION for this project only."

if docker compose version >/dev/null 2>&1; then
  COMPOSE=(docker compose)
else
  COMPOSE=(docker-compose)
fi

# --- Postgres -----------------------------------------------------------------------------
say "Starting Postgres and applying migrations (services/db)"
(cd "$ROOT" && "${COMPOSE[@]}" up -d --wait postgres && "${COMPOSE[@]}" run --rm --build db-setup) ||
  fail "Postgres did not start; see: ${COMPOSE[*]} logs postgres"

# --- Python pipeline service ----------------------------------------------------------------
if [ -x "$VENV/bin/python" ] && ! py_ok "$VENV/bin/python"; then
  say "Replacing $VENV, which has an older Python"
  rm -rf "$VENV"
fi
if [ ! -x "$VENV/bin/python" ]; then
  if [ "$PYTHON" = "uv" ]; then
    say "Creating $VENV with Python $PY_VERSION (uv)"
    "$UV" venv --quiet --python "$PY_VERSION" "$VENV"
  else
    say "Creating $VENV with $PYTHON"
    "$PYTHON" -m venv "$VENV"
  fi
fi
# The in-house engine's default layout is hybrid, which needs Docling (the layout extra: about
# 1 GB of PyTorch and Docling the first time, then its models from Hugging Face on the first
# page). MPA_INHOUSE_LAYOUT=heuristic make local skips it.
extras="dev,aws"
stamp="$VENV/.installed"
if [ "${MPA_INHOUSE_LAYOUT:-auto}" != "heuristic" ]; then
  extras="dev,aws,layout"
  stamp="$VENV/.installed-layout"
fi
if [ ! -f "$stamp" ] || [ "$PIPELINE/pyproject.toml" -nt "$stamp" ]; then
  say "Installing services/pipeline[$extras] into its venv"
  if [ -n "$UV" ]; then
    "$UV" pip install --quiet --python "$VENV/bin/python" -e "$PIPELINE[$extras]"
  else
    "$VENV/bin/python" -m pip install --quiet --upgrade pip
    "$VENV/bin/python" -m pip install --quiet -e "$PIPELINE[$extras]"
  fi
  touch "$stamp"
fi
# The crawler, mpa_db and the triage rules share the venv (httpx, pikepdf, SQLAlchemy, psycopg).
crawler_stamp="$VENV/.installed-crawler"
if [ ! -f "$crawler_stamp" ] || [ "$ROOT/services/crawler/pyproject.toml" -nt "$crawler_stamp" ] ||
  [ "$ROOT/services/db/pyproject.toml" -nt "$crawler_stamp" ] ||
  [ "$ROOT/services/triage/pyproject.toml" -nt "$crawler_stamp" ]; then
  say "Installing services/db, services/triage and services/crawler into the venv"
  if [ -n "$UV" ]; then
    "$UV" pip install --quiet --python "$VENV/bin/python" -e "$ROOT/services/db" -e "$ROOT/services/triage[db]" -e "$ROOT/services/crawler"
  else
    "$VENV/bin/python" -m pip install --quiet -e "$ROOT/services/db" -e "$ROOT/services/triage[db]" -e "$ROOT/services/crawler"
  fi
  touch "$crawler_stamp"
fi

# --- Worker dependencies --------------------------------------------------------------------
if [ ! -d "$WORKER/node_modules" ] || [ "$WORKER/pnpm-lock.yaml" -nt "$WORKER/node_modules/.modules.yaml" ]; then
  say "Installing the Worker's dependencies"
  (cd "$WORKER" && pnpm install --ignore-workspace --frozen-lockfile)
fi
if [ ! -d "$AUTH/node_modules" ] || [ "$AUTH/pnpm-lock.yaml" -nt "$AUTH/node_modules/.modules.yaml" ]; then
  say "Installing the auth Worker's dependencies"
  (cd "$AUTH" && pnpm install --ignore-workspace --frozen-lockfile)
fi
# Our SAML service provider's signing key: made once per machine, kept in .dev.vars.
command -v openssl >/dev/null && "$AUTH/scripts/dev-sp-key.sh"
if [ "$reset" = 1 ]; then
  say "Deleting local Worker state"
  rm -rf "$WORKER/.wrangler/state"
fi

# --- Validator and evidence (Pipeline Spec 4) ------------------------------------------------
vars=()
pipeline_env=(MPA_DEBUG_FAULTS=1 EVIDENCE_ENABLED=0)
compose_services="$(cd "$ROOT" && "${COMPOSE[@]}" --profile pipeline config --services 2>/dev/null || true)"
has_service() { grep -qx "$1" <<<"$compose_services"; }
if [ "$validation" = 1 ]; then
  extra=()
  has_service moto && extra+=(moto)
  has_service validator-verapdf && extra+=(validator-verapdf)
  if [ "${#extra[@]}" -gt 0 ]; then
    say "Starting ${extra[*]} (Docker Compose profile pipeline; the first build takes a few minutes)"
    (cd "$ROOT" && "${COMPOSE[@]}" --profile pipeline up -d --build --wait "${extra[@]}") ||
      fail "the validator or evidence services did not start; retry with --no-validation to skip them"
  fi
  if has_service validator-verapdf; then
    vars+=(--var "VALIDATOR_URL:http://127.0.0.1:$VALIDATOR_PORT")
  else
    say "No validator service: validation is recorded as not_run"
  fi
  if has_service moto && "$VENV/bin/python" -c "import boto3, mpa_pipeline.evidence.service" 2>/dev/null; then
    vars+=(--var "EVIDENCE_ENABLED:1")
    # SSE-C data keys come from moto's KMS too (local R2 accepts the key but ignores it).
    vars+=(--var "R2_SSEC:1" --var "DATA_KEY_ALIAS_PREFIX:alias/mpa-local-data-")
    # The evidence step runs inside the pipeline service; these match the `evidence`
    # service in docker-compose.yml (moto stands in for S3 Object Lock and KMS).
    pipeline_env=(
      MPA_DEBUG_FAULTS=1
      EVIDENCE_ENABLED=1
      AWS_ENDPOINT_URL=http://127.0.0.1:5050
      AWS_ACCESS_KEY_ID=testing
      AWS_SECRET_ACCESS_KEY=testing
      AWS_DEFAULT_REGION=us-east-1
      EVIDENCE_BOOTSTRAP_LOCAL=1
      EVIDENCE_BUCKET=mpa-evidence-local
      EVIDENCE_KMS_KEY_ID=alias/mpa-evidence-local
      EVIDENCE_KMS_RAW_MESSAGES=1
      EVIDENCE_OBJECT_LOCK_MODE=GOVERNANCE
      EVIDENCE_RETENTION_DAYS=1
    )
  else
    say "No evidence store: evidence is recorded as not_run"
  fi
fi

# --- OCR and alt text -----------------------------------------------------------------------
if command -v tesseract >/dev/null 2>&1; then
  say "OCR on: $(tesseract --version 2>&1 | head -1)"
else
  say "tesseract is not installed: scanned pages are tagged without OCR (brew install tesseract)"
  vars+=(--var "OCR_ENGINE:")
fi
alt_text_mode="${ALT_TEXT_MODE:-stub}"
case "$alt_text_mode" in
  stub | off) ;;
  bedrock)
    say "Alt text from Claude on Bedrock (${BEDROCK_MODEL_ALT_TEXT:-us.anthropic.claude-opus-5-5}, AWS profile ${BEDROCK_AWS_PROFILE:-${AWS_PROFILE:-default}}): this calls AWS and costs money"
    pipeline_env+=(BEDROCK_AWS_PROFILE="${BEDROCK_AWS_PROFILE:-${AWS_PROFILE:-default}}")
    ;;
  *) fail "ALT_TEXT_MODE must be stub, bedrock or off" ;;
esac
vars+=(--var "ALT_TEXT_MODE:$alt_text_mode")
pipeline_env+=(ALT_TEXT_MODE="$alt_text_mode")
for name in BEDROCK_MODEL_ALT_TEXT BEDROCK_MODEL_ALT_TEXT_FALLBACK BEDROCK_REGION ALT_TEXT_GATEWAY_URL; do
  if [ -n "${!name:-}" ]; then
    pipeline_env+=("$name=${!name}")
    [ "$name" = BEDROCK_MODEL_ALT_TEXT ] && vars+=(--var "$name:${!name}")
  fi
done

# --- Tagging engines ------------------------------------------------------------------------
engine="${ENGINE:-fake}"
if [ "${COMPARE+set}" = set ]; then
  compare="$COMPARE"
elif [ "$engine" = fake ]; then
  compare=inhouse
else
  compare=fake
fi
for name in MPA_INHOUSE_LAYOUT MPA_INHOUSE_ADVISOR MPA_INHOUSE_ADVISOR_MODEL MPA_INHOUSE_ADVISOR_EFFORT MPA_INHOUSE_CANNED_DIR; do
  [ -n "${!name:-}" ] && pipeline_env+=("$name=${!name}")
done
pipeline_env+=(MPA_ENGINE="$engine" MPA_COMPARE_ENGINES="$compare")
# The Worker checks every tagged page's engine version against the recipe's, so read it from
# the engine as configured here (the in-house version names its layout and advisor).
engine_version="$(env "${pipeline_env[@]}" "$VENV/bin/python" -c \
  'import os; from mpa_pipeline.engines.registry import get_engine; print(get_engine(os.environ["MPA_ENGINE"]).version)')" ||
  fail "unknown ENGINE $engine"
vars+=(--var "ENGINE_NAME:$engine" --var "ENGINE_VERSION:$engine_version" --var "COMPARE_ENGINES:$compare")
say "Tagging engine: $engine $engine_version${compare:+ (compared with $compare)}"

# --- Run ------------------------------------------------------------------------------------
pids=()
cleanup() {
  trap - INT TERM EXIT
  say "Stopping"
  for pid in "${pids[@]}"; do kill "$pid" 2>/dev/null || true; done
  wait 2>/dev/null || true
}
trap cleanup INT TERM EXIT

# The crawler runs as a local process in both modes: as a Container it would need a database
# URL that reaches this machine's Postgres. MPA_CRAWLER_ALLOW_PRIVATE lets it crawl sites on
# localhost; deployed, it refuses private addresses.
say "Starting the crawler service on :$CRAWLER_PORT"
env DATABASE_URL="${MPA_LOCAL_APP_DATABASE_URL:-postgresql://app_rw:app_rw_dev@localhost:5432/mpa}" \
  MPA_CRAWLER_ALLOW_PRIVATE="${MPA_CRAWLER_ALLOW_PRIVATE:-1}" \
  "$VENV/bin/python" -m mpa_crawler.server --host 127.0.0.1 --port "$CRAWLER_PORT" &
pids+=($!)
vars+=(--var "CRAWLER_URL:http://127.0.0.1:$CRAWLER_PORT")

if [ "$use_containers" = 1 ]; then
  say "Python steps will run in the pipeline Container (first start builds the image)"
  vars+=(--var "PIPELINE_URL:")
  (cd "$WORKER" && pnpm exec wrangler dev --test-scheduled --port "$API_PORT" "${vars[@]}") &
  pids+=($!)
else
  say "Starting the pipeline service on :$PIPELINE_PORT"
  env "${pipeline_env[@]}" "$VENV/bin/python" -m mpa_pipeline.tasks.server \
    --host 127.0.0.1 --port "$PIPELINE_PORT" &
  pids+=($!)
  vars+=(--var "PIPELINE_URL:http://127.0.0.1:$PIPELINE_PORT")
  (cd "$WORKER" && pnpm exec wrangler dev --enable-containers=false --test-scheduled --port "$API_PORT" "${vars[@]}") &
  pids+=($!)
fi

for _ in $(seq 1 60); do
  curl -sf "http://127.0.0.1:$API_PORT/healthz" >/dev/null 2>&1 && break
  sleep 1
done
curl -sf "http://127.0.0.1:$API_PORT/healthz" >/dev/null 2>&1 || fail "the Worker did not start; see the output above"

# The auth Worker starts once the pipeline Worker is up: a second wrangler dev
# that starts first takes a local socket the pipeline Worker then cannot bind.
say "Starting the auth Worker on :$AUTH_PORT"
(cd "$AUTH" && pnpm exec wrangler dev --port "$AUTH_PORT") &
pids+=($!)
for _ in $(seq 1 60); do
  curl -sf "http://127.0.0.1:$AUTH_PORT/health" >/dev/null 2>&1 && break
  sleep 1
done
curl -sf "http://127.0.0.1:$AUTH_PORT/health" >/dev/null 2>&1 || fail "the auth Worker did not start; see the output above"

sso_lines=""
if [ "$sso" = 1 ]; then
  say "Starting Keycloak with the test campuses (Docker Compose profile sso; first start takes a minute)"
  (cd "$ROOT" && "${COMPOSE[@]}" --profile sso up -d --wait keycloak) ||
    fail "Keycloak did not start; see: ${COMPOSE[*]} logs keycloak"
  say "Setting up the campus tenants"
  node "$AUTH/scripts/seed-local-sso.mjs" "http://localhost:$AUTH_PORT" || fail "could not set up the campus tenants"
  sso_lines="
    Campus SSO     ada@stateu.test / campus-password-1     (State University, SAML)
                   grace@northwind.test / campus-password-1  (Northwind College, OIDC)
    Keycloak       http://localhost:8180  (admin / admin)
    SSO checks     make local-sso-e2e   (in another terminal)"
fi

cat <<EOF

  Local pipeline is running.

    Test console   http://localhost:$API_PORT/   (sign in: demo@example.com / demo-password-1)
    Sign-in        http://localhost:$AUTH_PORT/
    Jobs API       http://localhost:$API_PORT/v1/jobs   (API key mpa_dev_demo_0000000000000000000000000000)
    Crawls         POST http://localhost:$API_PORT/v1/sites/<site id>/crawls  (crawler on :$CRAWLER_PORT)
    Upload a PDF   curl -H 'Authorization: Bearer mpa_dev_demo_0000000000000000000000000000' \\
                     -F file=@services/pipeline/tests/fixtures/born-digital-40p.pdf http://localhost:$API_PORT/v1/jobs
    End-to-end     make local-e2e   (in another terminal)$sso_lines

  Press Ctrl-C to stop.

EOF
wait -n "${pids[@]}"
