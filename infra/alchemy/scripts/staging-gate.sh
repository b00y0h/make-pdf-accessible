#!/usr/bin/env bash
# The staging gate for production pipeline deploys (infra-ci.yml). Passes when the latest
# staging pipeline deploy that ran the survival check (scripts/deploy-survival.mjs) succeeded
# and nothing under JOB_PATHS changed between its commit and HEAD.
#
# Needs: GH_TOKEN (actions: read), REPO (owner/name), HEAD (the commit about to deploy).
set -euo pipefail

JOB_PATHS='^(workers/pipeline/|workers/auth/|services/(pipeline|crawler|db|triage)/|infra/alchemy/src/platform/)'
SURVIVAL_STEP='Check the job that ran across the deploy'

runs=$(gh api "repos/$REPO/actions/workflows/infra-ci.yml/runs?event=workflow_dispatch&branch=main&per_page=100" \
  --jq '.workflow_runs[] | select(.status == "completed") | "\(.id) \(.head_sha)"')

while read -r id sha; do
  [ -n "$id" ] || continue
  # The deploy job's name carries the inputs: "deploy pipeline (staging)".
  job=$(gh api "repos/$REPO/actions/runs/$id/jobs" \
    --jq '.jobs[] | select(.name == "deploy pipeline (staging)")
      | [.conclusion, ([.steps[] | select(.name == "'"$SURVIVAL_STEP"'") | .conclusion] | first // "none")]
      | @tsv')
  [ -n "$job" ] || continue
  read -r conclusion survival <<<"$job"
  # A staging pipeline deploy without the survival check proves nothing either way.
  [ "$survival" = none ] || [ "$survival" = skipped ] && continue
  if [ "$conclusion" != success ] || [ "$survival" != success ]; then
    echo "::error::The latest staging survival run ($id at ${sha:0:7}) did not pass. Fix it and deploy staging with survival_check before production."
    exit 1
  fi
  changed=$(gh api "repos/$REPO/compare/$sha...$HEAD" --jq '.files[].filename' | grep -E "$JOB_PATHS" | grep -vE '/(tests?|__tests__)/' || true)
  if [ -n "$changed" ]; then
    echo "::error::Job code changed since staging proved a deploy (run $id at ${sha:0:7}). Deploy staging with survival_check on this commit first. Changed:"
    echo "$changed" | head -20
    exit 1
  fi
  echo "Staging run $id at ${sha:0:7} kept a long job running across a deploy, and no job code changed since."
  exit 0
done <<<"$runs"

echo "::error::No staging pipeline deploy with survival_check found. Run one before production."
exit 1
