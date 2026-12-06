#!/usr/bin/env bash
# Plan every stack for every stage with no AWS account: the stacks run against a local AWS
# emulator (moto, through scripts/offline_aws.py) with fake credentials, and state stays in
# .alchemy/. Nothing is created anywhere and nothing costs money.
#
# Needs Python with moto[server] (MOTO_PYTHON, default python3) and Node 24.11.1 or later.
#   pip install "moto[server]==5.2.6" && pnpm plan:offline
set -euo pipefail

cd "$(dirname "$0")/.."
PORT="${OFFLINE_AWS_PORT:-5055}"
PYTHON="${MOTO_PYTHON:-python3}"
LOG="$(mktemp)"

"$PYTHON" -I scripts/offline_aws.py "$PORT" >"$LOG" 2>&1 &
EMULATOR=$!
trap 'kill "$EMULATOR" 2>/dev/null || true; rm -rf .alchemy "$LOG"' EXIT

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
  if ! pnpm exec alchemy plan --config "$config" --stage "$stage"; then
    echo "::error::Offline plan failed for $config ($stage)"
    status=1
  fi
  echo "::endgroup::"
}

plan stacks/account.ts nonprod
plan stacks/account.ts prod
for stage in dev staging prod; do plan stacks/platform.ts "$stage"; done
plan stacks/marketing-preview.ts dev

if [ "$status" -ne 0 ]; then
  echo "Emulator calls that moto does not implement (add a shim to scripts/offline_aws.py):"
  grep -o "The [a-z_]* action has not been implemented" "$LOG" | sort -u || true
fi
exit "$status"
