#!/usr/bin/env bash
# What Bedrock lets this AWS account do with the Claude models the pipeline uses (ADR-0011):
# whether each model is available to the account (agreement, authorization, entitlement), the
# US inference profiles, the Claude 5.5 quotas as applied to the account next to AWS's defaults,
# and quota increase requests. Read-only: run it with the plan role
# (.github/workflows/bedrock-check.yml) or any ReadOnlyAccess session. Writes Markdown to stdout.
set -uo pipefail

REGION="${AWS_REGION:-us-east-1}"
MODELS=(anthropic.claude-opus-5-5 anthropic.claude-sonnet-5-5 anthropic.claude-haiku-5-5)
# Quota names mention the model by its display name, in more than one word order.
QUOTA_FILTER='claude.*(opus|sonnet|haiku).*5[. ]5|claude.*5[. ]5.*(opus|sonnet|haiku)'

run() { "$@" --region "$REGION" --output json 2>&1; }

account=$(aws sts get-caller-identity --query Account --output text 2>&1)
echo "## Bedrock in account ${account} (${REGION})"
echo

echo "### Model availability"
echo
echo "| Model | Agreement | Authorization | Entitlement | Region |"
echo "|---|---|---|---|---|"
for model in "${MODELS[@]}"; do
  out=$(run aws bedrock get-foundation-model-availability --model-id "$model")
  if jq -e . >/dev/null 2>&1 <<<"$out"; then
    jq -r --arg m "$model" '"| \($m) | \(.agreementAvailability.status // "?") | \(.authorizationStatus // "?") | \(.entitlementAvailability // "?") | \(.regionAvailability // "?") |"' <<<"$out"
  else
    echo "| ${model} | error: $(tr '\n|' '  ' <<<"$out" | cut -c1-160) | | | |"
  fi
done
echo

echo "### Anthropic use-case form"
echo
out=$(run aws bedrock get-use-case-for-model-access)
if jq -e . >/dev/null 2>&1 <<<"$out"; then
  echo "Submitted (a form is on file for this account or its organization)."
else
  echo "Not readable: $(tr '\n' ' ' <<<"$out" | cut -c1-200)"
fi
echo

echo "### US inference profiles"
echo
out=$(run aws bedrock list-inference-profiles --type-equals SYSTEM_DEFINED)
if jq -e . >/dev/null 2>&1 <<<"$out"; then
  jq -r '.inferenceProfileSummaries[]
    | select(.inferenceProfileId | test("^us\\.anthropic\\.claude-(opus|sonnet|haiku)-5-5"))
    | "- `\(.inferenceProfileId)`: \(.status), routes to \([.models[].modelArn | split(":")[3]] | unique | join(", "))"' <<<"$out"
else
  echo "error: $(tr '\n' ' ' <<<"$out" | cut -c1-200)"
fi
echo

echo "### Claude 5.5 quotas (applied vs AWS default)"
echo
applied=$(run aws service-quotas list-service-quotas --service-code bedrock \
  --query 'Quotas[].{n:QuotaName,v:Value,c:QuotaCode,a:Adjustable}')
defaults=$(run aws service-quotas list-aws-default-service-quotas --service-code bedrock \
  --query 'Quotas[].{n:QuotaName,v:Value,c:QuotaCode}')
if jq -e . >/dev/null 2>&1 <<<"$defaults"; then
  echo "| Quota | Code | Applied | Default |"
  echo "|---|---|---|---|"
  jq -r --argjson applied "$( (jq -e . <<<"$applied" >/dev/null 2>&1 && echo "$applied") || echo '[]')" \
    --arg f "$QUOTA_FILTER" '
    ($applied | map({(.c): .v}) | add // {}) as $a
    | map(select(.n | test($f; "i")))
    | sort_by(.n)[]
    | "| \(.n) | \(.c) | \($a[.c] // "default") | \(.v) |"' <<<"$defaults"
else
  echo "error: $(tr '\n' ' ' <<<"$defaults" | cut -c1-200)"
fi
echo

echo "### Quota increase requests"
echo
out=$(run aws service-quotas list-requested-service-quota-change-history --service-code bedrock)
if jq -e . >/dev/null 2>&1 <<<"$out"; then
  n=$(jq '.RequestedQuotas | length' <<<"$out")
  if [ "$n" = 0 ]; then
    echo "None filed through Service Quotas (a support case does not show here)."
  else
    jq -r '.RequestedQuotas[] | "- \(.QuotaName): \(.DesiredValue) (\(.Status), \(.Created))"' <<<"$out"
  fi
else
  echo "error: $(tr '\n' ' ' <<<"$out" | cut -c1-200)"
fi
