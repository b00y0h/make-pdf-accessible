#!/usr/bin/env bash
# First-time setup of a nonprod environment (staging) that Infrastructure CI can then deploy.
# Run once, on a machine signed in to the nonprod AWS account and GitHub:
#
#   scripts/setup-stage.sh staging
#
# It
#   1. deploys the platform stack by hand (GitHub deploy and plan roles, Roles Anywhere roles,
#      R2 buckets, evidence bucket), since CI cannot assume a role that does not exist yet;
#   2. sets AWS_INFRASTRUCTURE_CI_ROLE_ARN and AWS_INFRASTRUCTURE_PLAN_ROLE_ARN on the
#      <env>-infrastructure GitHub environment;
#   3. sets DATABASE_MIGRATOR_URL there if it is missing: from the Neon branch named after the
#      environment (created from the project's default branch if needed) when neonctl is
#      signed in, otherwise from a pasted connection string;
#   4. sets CLOUDFLARE_ACCOUNT_ID if missing, and asks for CLOUDFLARE_API_TOKEN and the Stripe
#      test keys only if they are missing (Enter skips Stripe: billing stays off);
#   5. prints the Roles Anywhere profile ids to record in src/config.ts.
#
# Secrets are read without echo and passed to gh on stdin; nothing is printed or written to disk.
# Re-running is safe: each step checks first.
#
# Environment: AWS_PROFILE (default pdf-dev), ALCHEMY_PROFILE (default pdf-dev), REPO (default
# b00y0h/make-pdf-accessible).
set -euo pipefail

die() { echo "error: $*" >&2; exit 1; }
step() { printf '\n== %s\n' "$*"; }

ENV_NAME="${1:-}"
[[ "$ENV_NAME" == staging || "$ENV_NAME" == dev ]] ||
  die "usage: setup-stage.sh staging   (dev is set up already; prod has its own steps)"

ACCOUNT_ID=403030570295                       # nonprod AWS account (src/config.ts)
CLOUDFLARE_ACCOUNT=8bdf17844823b3a670768deba26d5021  # nonprod Cloudflare account
NEON_PROJECT=pdf-accessibility-nonprod
PREFIX="pdf-accessibility-$ENV_NAME"
GH_ENV="$ENV_NAME-infrastructure"
REPO="${REPO:-b00y0h/make-pdf-accessible}"
export AWS_PROFILE="${AWS_PROFILE:-pdf-dev}"
ALCHEMY_PROFILE="${ALCHEMY_PROFILE:-pdf-dev}"

cd "$(dirname "${BASH_SOURCE[0]}")/.."

for tool in aws gh pnpm node; do
  command -v "$tool" >/dev/null || die "$tool is not installed"
done
gh auth status >/dev/null 2>&1 || die "gh is not signed in: run gh auth login"
caller=$(aws sts get-caller-identity --query Account --output text 2>/dev/null) ||
  die "AWS profile $AWS_PROFILE is not signed in: run aws sso login --profile $AWS_PROFILE"
[[ "$caller" == "$ACCOUNT_ID" ]] || die "AWS profile $AWS_PROFILE is account $caller, not $ACCOUNT_ID"

have_secret() {
  gh secret list --repo "$REPO" --env "$GH_ENV" --json name --jq '.[].name' | grep -qx "$1"
}
set_secret() { # name, value on stdin
  gh secret set "$1" --repo "$REPO" --env "$GH_ENV" >/dev/null
  echo "set $1 on $GH_ENV"
}
ask_secret() { # prompt -> value on stdout, no echo; empty without a terminal
  local value=''
  if { : </dev/tty; } 2>/dev/null && [[ -t 1 || -t 2 ]]; then
    read -r -s -p "$1: " value </dev/tty || value=''
    echo >&2
  else
    echo "(no terminal: cannot ask for this; run the script in a terminal)" >&2
  fi
  printf '%s' "$value"
}
need() { # name: refuse to store an empty required secret
  local value
  value=$(cat)
  [[ -n "$value" ]] || die "$1 is required; run the script in a terminal to paste it"
  printf '%s' "$value" | set_secret "$1"
}

step "1/5 Deploy the $ENV_NAME platform stack"
[[ -d node_modules ]] || pnpm install --ignore-workspace --frozen-lockfile
pnpm alchemy deploy --config stacks/platform.ts --stage "$ENV_NAME" --profile "$ALCHEMY_PROFILE" --yes

step "2/5 GitHub deploy and plan roles"
for kind in deploy plan; do
  aws iam get-role --role-name "$PREFIX-github-$kind-role" >/dev/null ||
    die "role $PREFIX-github-$kind-role is missing after the deploy"
done
printf '%s' "arn:aws:iam::$ACCOUNT_ID:role/$PREFIX-github-deploy-role" |
  set_secret AWS_INFRASTRUCTURE_CI_ROLE_ARN
printf '%s' "arn:aws:iam::$ACCOUNT_ID:role/$PREFIX-github-plan-role" |
  set_secret AWS_INFRASTRUCTURE_PLAN_ROLE_ARN

step "3/5 Database"
if have_secret DATABASE_MIGRATOR_URL; then
  echo "DATABASE_MIGRATOR_URL is already set"
elif command -v neonctl >/dev/null && neonctl me >/dev/null 2>&1; then
  project=$(neonctl projects list --output json |
    node -e 'const p=JSON.parse(require("fs").readFileSync(0)); const l=p.projects||p;
      const m=l.find(x=>x.name===process.argv[1]); if(m) console.log(m.id)' "$NEON_PROJECT")
  [[ -n "$project" ]] || die "Neon project $NEON_PROJECT not found"
  if ! neonctl branches get "$ENV_NAME" --project-id "$project" >/dev/null 2>&1; then
    # From the default branch, so the mpa database and migrator role come along.
    neonctl branches create --name "$ENV_NAME" --project-id "$project" >/dev/null
    echo "created Neon branch $ENV_NAME"
  fi
  neonctl connection-string "$ENV_NAME" --project-id "$project" \
    --database-name mpa --role-name migrator | tr -d '\n' | set_secret DATABASE_MIGRATOR_URL
else
  echo "neonctl is not signed in. In the Neon console, project $NEON_PROJECT, branch $ENV_NAME"
  echo "(create it from the default branch if missing): Connect, database mpa, role migrator,"
  echo "pooling OFF. Copy the connection string."
  ask_secret "Paste the $ENV_NAME migrator connection string" | need DATABASE_MIGRATOR_URL
fi

step "4/5 Cloudflare and Stripe"
have_secret CLOUDFLARE_ACCOUNT_ID || printf '%s' "$CLOUDFLARE_ACCOUNT" | set_secret CLOUDFLARE_ACCOUNT_ID
if have_secret CLOUDFLARE_API_TOKEN; then
  echo "CLOUDFLARE_API_TOKEN is already set"
else
  echo "Use the same nonprod Cloudflare API token as dev-infrastructure."
  ask_secret "Paste the nonprod Cloudflare API token" | need CLOUDFLARE_API_TOKEN
fi
for name in STRIPE_SECRET_KEY STRIPE_PUBLISHABLE_KEY; do
  if have_secret "$name"; then
    echo "$name is already set"
    continue
  fi
  value=$(ask_secret "Paste the Stripe TEST $name (Enter skips; billing stays off)")
  [[ -z "$value" ]] && { echo "skipped $name"; continue; }
  [[ "$value" == sk_live_* || "$value" == pk_live_* ]] && die "that is a live key; use test keys"
  printf '%s' "$value" | set_secret "$name"
done

step "5/5 Roles Anywhere profile ids for src/config.ts (ROLES_ANYWHERE_PROFILE_IDS.$ENV_NAME)"
aws rolesanywhere list-profiles --region us-east-1 \
  --query "profiles[?starts_with(name, '$PREFIX-')].[name, profileId]" --output text

echo
echo "Done. Send the ids above back, then Infrastructure CI can deploy $ENV_NAME."
