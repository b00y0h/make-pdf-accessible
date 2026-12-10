#!/usr/bin/env bash
# Plan every stack for every stage with no AWS or Cloudflare account: the stacks run against a
# local AWS emulator (moto, through scripts/offline_aws.py) with fake credentials, Cloudflare API
# requests are answered in process as an empty account (src/offline-cloudflare.ts), and state
# stays in .alchemy/. Nothing is created anywhere and nothing costs money.
#
# Needs Python with moto[server] (MOTO_PYTHON, default python3), openssl and Node 24.11.1 or later.
#   pip install "moto[server]==5.2.6" && pnpm plan:offline
set -euo pipefail
# pipefail also makes a failed plan fail its `| tee`.

cd "$(dirname "$0")/.."
PORT="${OFFLINE_AWS_PORT:-5055}"
PYTHON="${MOTO_PYTHON:-python3}"
LOG="$(mktemp)"
SCRATCH="$(mktemp -d)"

"$PYTHON" -I scripts/offline_aws.py "$PORT" >"$LOG" 2>&1 &
EMULATOR=$!
trap 'kill "$EMULATOR" 2>/dev/null || true; rm -rf .alchemy "$LOG" "$SCRATCH"' EXIT

# Throwaway CA certificates per account (offline and issuing), so the plan includes both Roles
# Anywhere trust anchors.
for account in nonprod prod; do
  for ca in roles-anywhere-ca roles-anywhere-issuing-ca; do
    openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 1 \
      -subj "/CN=pdf-accessibility-$account $ca" \
      -addext "basicConstraints=critical,CA:TRUE" -addext "keyUsage=critical,keyCertSign,cRLSign" \
      -keyout "$SCRATCH/$ca-$account.key" -out "$SCRATCH/$ca-$account.pem" 2>/dev/null
  done
done
export MPA_ROLES_ANYWHERE_CA_DIR="$SCRATCH"
# The marketing stack uploads the site's static export; plan against a small fixture.
export MPA_MARKETING_SITE_DIR="$PWD/test/fixtures/marketing-site"
export MPA_DASHBOARD_DIR="$PWD/test/fixtures/dashboard"

for _ in $(seq 1 50); do
  curl -fsS "http://127.0.0.1:$PORT/moto-api/" >/dev/null 2>&1 && break
  sleep 0.2
done

export MPA_AWS_ENDPOINT="http://127.0.0.1:$PORT"
export CI=true ALCHEMY_TELEMETRY_DISABLED=1 DO_NOT_TRACK=1

status=0
plan() {
  local config=$1 stage=$2
  echo "::group::alchemy plan --config $config --stage $stage"
  local out="$SCRATCH/plan-$(basename "$config" .ts)-$stage.log"
  if ! pnpm exec alchemy plan --config "$config" --stage "$stage" 2>&1 | tee "$out"; then
    echo "::error::Offline plan failed for $config ($stage)"
    status=1
  fi
  echo "::endgroup::"
}

plan stacks/account.ts nonprod
plan stacks/account.ts prod
# ADR-0013: no VPC, subnet, NAT gateway, Elastic IP or endpoint in any account.
if grep -E "AWS\.EC2\.|\[(Vpc|.*Subnet.*|NatGateway.*|NatEip.*|.*Endpoint)\]" "$SCRATCH"/plan-account-*.log; then
  echo "::error::The account stack plans network resources; ADR-0013 has none."
  status=1
fi
for stage in dev staging prod; do plan stacks/platform.ts "$stage"; done
for stage in dev staging prod; do plan stacks/marketing.ts "$stage"; done
for stage in dev staging prod; do plan stacks/api.ts "$stage"; done
# The zone stack is prod only: the zone sits in the prod Cloudflare account.
plan stacks/zone.ts prod
# The pipeline stack binds the platform stack's buckets by name; offline they "exist".
for stage in dev staging prod; do
  MPA_OFFLINE_R2_BUCKETS="$(printf 'pdf-accessibility-%s-%s,' "$stage" incoming "$stage" originals "$stage" artifacts "$stage" pages)" \
    plan stacks/pipeline.ts "$stage"
done
# The org stack adopts the organisation's root: give the emulator an organisation first.
"$PYTHON" -I - "$PORT" <<'PY'
import sys

import boto3

boto3.client(
    "organizations",
    endpoint_url=f"http://127.0.0.1:{sys.argv[1]}",
    region_name="us-east-1",
    aws_access_key_id="111111111111",
    aws_secret_access_key="offline",
).create_organization(FeatureSet="ALL")
PY
plan stacks/org.ts org

if [ "$status" -ne 0 ]; then
  echo "Emulator calls that moto does not implement (add a shim to scripts/offline_aws.py):"
  grep -o "The [a-z_]* action has not been implemented" "$LOG" | sort -u || true
fi
exit "$status"
