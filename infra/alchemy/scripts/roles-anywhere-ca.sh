#!/usr/bin/env bash
# IAM Roles Anywhere CA and workload certificates (ADR-0013, Deployment Spec 11).
#
# `ca` and `issuing-ca` run on the owner's own machine; `issue` runs there too, or in the
# roles-anywhere-renew workflow with the issuing CA. Needs OpenSSL 3 (macOS ships LibreSSL:
# `brew install openssl@3`), and for `issue`, curl, jq and Cloudflare access to the
# environment's account: CLOUDFLARE_API_TOKEN with Secrets Store Write, or else your
# `wrangler login` (the script asks `wrangler auth token` for its OAuth token).
#
#   scripts/roles-anywhere-ca.sh ca <nonprod|prod> <offline-dir>
#       Creates the account's CA: a passphrase-protected private key in <offline-dir> (any
#       directory outside this repository, such as a temporary one whose files then go to a
#       password manager, or an encrypted drive) and the public certificate
#       certs/roles-anywhere-ca-<account>.pem, which the account stack makes the trust anchor.
#
#   scripts/roles-anywhere-ca.sh issue <dev|staging|prod> <ca-key> [workload...]
#       Issues a certificate and key for each workload (default: pipeline api edge), signed by
#       the CA, and stores both in the account's Cloudflare Secrets Store as
#       pdf-accessibility-<env>-<workload>-roles-anywhere-cert and ...-key. Nothing is left on
#       disk. The account id comes from src/config.ts.
#       ISSUE_OUT_DIR=<dir> writes the files there instead of storing them (for a dry run).
#
#   scripts/roles-anywhere-ca.sh issuing-ca <nonprod|prod>
#       Creates the account's issuing CA for automatic renewal: a 2-year certificate,
#       certs/roles-anywhere-issuing-ca-<account>.pem (its own trust anchor), and a key that goes
#       straight into the GitHub secret ROLES_ANYWHERE_ISSUING_CA_KEY of each of the account's
#       <env>-infrastructure environments (needs `gh`). The key is never left on disk.
#
#   scripts/roles-anywhere-ca.sh show <nonprod|prod>
#       Prints the committed CA certificate's subject, validity and extensions.
#
#   CA_KIND=issuing selects the issuing CA for `issue` and `show` (default: the offline CA).
set -euo pipefail

PROJECT=pdf-accessibility
WORKLOADS=(pipeline api edge)
CA_DAYS=${CA_DAYS:-1826}             # five years; the trust anchor warns 30 days before expiry
WORKLOAD_DAYS=${WORKLOAD_DAYS:-90}   # reissue every 90 days (README, "IAM Roles Anywhere CA")
HERE=$(cd "$(dirname "$0")/.." && pwd)
REPO=$(git -C "$HERE" rev-parse --show-toplevel 2>/dev/null || echo "$HERE")

die() { echo "error: $*" >&2; exit 1; }

# OpenSSL 3, not macOS's LibreSSL (which lacks -addext and -copy_extensions).
find_openssl() {
  local candidates=("${OPENSSL:-}" openssl /opt/homebrew/opt/openssl@3/bin/openssl
    /usr/local/opt/openssl@3/bin/openssl)
  for c in "${candidates[@]}"; do
    [[ -n "$c" ]] && command -v "$c" >/dev/null 2>&1 || continue
    if "$c" version 2>/dev/null | grep -Eq '^OpenSSL [3-9]\.'; then echo "$c"; return; fi
  done
  die "OpenSSL 3 not found. On macOS: brew install openssl@3 (or set OPENSSL=/path/to/openssl)"
}
OPENSSL_BIN=$(find_openssl)
ossl() { "$OPENSSL_BIN" "$@"; }

account_of() {
  case "$1" in
    dev | staging) echo nonprod ;;
    prod) echo prod ;;
    *) die "unknown environment '$1' (dev, staging or prod)" ;;
  esac
}
# Cloudflare account ids, as in src/config.ts.
cloudflare_account_of() {
  case "$1" in
    nonprod) echo 8bdf17844823b3a670768deba26d5021 ;;
    prod) echo d752af9db393a2e9fac43f60af3edcf8 ;;
  esac
}
case "${CA_KIND:-offline}" in
  offline) CA_NAME=roles-anywhere-ca ;;
  issuing) CA_NAME=roles-anywhere-issuing-ca ;;
  *) die "CA_KIND must be offline or issuing" ;;
esac
ca_cn() { echo "$PROJECT-$1 $CA_NAME"; }
ca_pem() { echo "$HERE/certs/$CA_NAME-$1.pem"; }
GITHUB_REPO=${GITHUB_REPO:-b00y0h/make-pdf-accessible}
ISSUING_DAYS=${ISSUING_DAYS:-730}    # two years; its trust anchor warns 45 days before expiry
envs_of() {
  case "$1" in
    nonprod) echo dev staging ;;
    prod) echo prod ;;
  esac
}

inside_repo() {
  local dir
  dir=$(cd "$1" && pwd -P)
  [[ "$dir/" == "$(cd "$REPO" && pwd -P)/"* ]]
}

cmd_ca() {
  local account=${1:-} dir=${2:-}
  [[ "$account" == nonprod || "$account" == prod ]] || die "usage: ca <nonprod|prod> <offline-dir>"
  [[ -n "$dir" && -d "$dir" ]] || die "usage: ca <nonprod|prod> <offline-dir> (the directory must exist)"
  inside_repo "$dir" && die "$dir is inside the repository; keep the CA key offline"
  local key="$dir/roles-anywhere-ca-$account.key" pem
  pem=$(ca_pem "$account")
  [[ -e "$key" ]] && die "$key already exists; to rotate, see the README"
  [[ -e "$pem" ]] && die "$pem already exists; to rotate, see the README"

  echo "Creating the $account CA key (P-384). Choose a long passphrase and save it in your password manager."
  (umask 077 && ossl genpkey -algorithm EC -pkeyopt ec_paramgen_curve:P-384 -aes-256-cbc -out "$key")
  ossl req -x509 -new -key "$key" -sha384 -days "$CA_DAYS" \
    -subj "/CN=$(ca_cn "$account")" \
    -addext "basicConstraints=critical,CA:TRUE,pathlen:0" \
    -addext "keyUsage=critical,keyCertSign,cRLSign" \
    -addext "subjectKeyIdentifier=hash" \
    -out "$pem"
  echo
  echo "CA key (private, keep offline): $key"
  echo "CA certificate (public, commit): ${pem#"$REPO"/}"
  cmd_show "$account"
}

cmd_issuing_ca() {
  local account=${1:-}
  [[ "$account" == nonprod || "$account" == prod ]] || die "usage: issuing-ca <nonprod|prod>"
  [[ "${CA_KIND:-offline}" == offline ]] || die "issuing-ca takes no CA_KIND"
  CA_NAME=roles-anywhere-issuing-ca
  command -v gh >/dev/null || die "gh not found (brew install gh, then gh auth login)"
  local pem
  pem=$(ca_pem "$account")
  if [[ -e "$pem" && -z "${ROTATE:-}" ]]; then
    die "$pem exists; to replace it, run again with ROTATE=1 (README, \"Automatic renewal\")"
  fi
  local work
  WORK=$(umask 077 && mktemp -d)
  trap 'rm -rf "$WORK"' EXIT
  work=$WORK
  (umask 077 && ossl genpkey -algorithm EC -pkeyopt ec_paramgen_curve:P-256 -out "$work/ca.key")
  ossl req -x509 -new -key "$work/ca.key" -sha256 -days "$ISSUING_DAYS" \
    -subj "/CN=$(ca_cn "$account")" \
    -addext "basicConstraints=critical,CA:TRUE,pathlen:0" \
    -addext "keyUsage=critical,keyCertSign,cRLSign" \
    -addext "subjectKeyIdentifier=hash" \
    -out "$pem"
  for env in $(envs_of "$account"); do
    gh secret set ROLES_ANYWHERE_ISSUING_CA_KEY --repo "$GITHUB_REPO" --env "$env-infrastructure" \
      <"$work/ca.key"
    echo "Set ROLES_ANYWHERE_ISSUING_CA_KEY on $env-infrastructure"
  done
  echo "Issuing CA certificate (public, commit): ${pem#"$REPO"/}"
  ossl x509 -in "$pem" -noout -subject -enddate
}

cmd_show() {
  local pem
  pem=$(ca_pem "${1:-}")
  [[ -f "$pem" ]] || die "no CA certificate at $pem"
  ossl x509 -in "$pem" -noout -subject -dates -fingerprint -sha256 -ext basicConstraints,keyUsage
}

# The Cloudflare credential: CLOUDFLARE_API_TOKEN if set, else the wrangler login's OAuth token.
WRANGLER=${WRANGLER:-npx --yes wrangler@4.171.0}
cloudflare_token() {
  if [[ -n "${CLOUDFLARE_API_TOKEN:-}" ]]; then
    echo "$CLOUDFLARE_API_TOKEN"
    return
  fi
  local token
  token=$($WRANGLER auth token 2>/dev/null | tail -n1) || true
  [[ -n "$token" ]] ||
    die "no Cloudflare credential: run '$WRANGLER login' (or set CLOUDFLARE_API_TOKEN)"
  echo "$token"
}

# Cloudflare API. The token goes in through a curl config on a pipe, and
# request bodies come on stdin, so neither appears in a command line.
cf() {
  local method=$1 path=$2
  shift 2
  curl -sS --fail-with-body -X "$method" "https://api.cloudflare.com/client/v4$path" \
    -K <(printf 'header = "Authorization: Bearer %s"\n' "$CF_TOKEN") \
    -H "Content-Type: application/json" "$@"
}

store_id() {
  local acct=$1 id
  id=$(cf GET "/accounts/$acct/secrets_store/stores" | jq -r '.result[0].id // empty')
  if [[ -z "$id" ]]; then
    id=$(jq -n '{name: "default"}' | cf POST "/accounts/$acct/secrets_store/stores" --data @- |
      jq -r '.result.id')
  fi
  [[ -n "$id" && "$id" != null ]] || die "could not find or create the Secrets Store"
  echo "$id"
}

# Create the secret, or replace its value if it exists.
put_secret() {
  local acct=$1 store=$2 name=$3 file=$4 comment=$5 base existing
  base="/accounts/$acct/secrets_store/stores/$store/secrets"
  existing=$(cf GET "$base?search=$name&per_page=100" |
    jq -r --arg n "$name" '.result[] | select(.name == $n) | .id' | head -n1)
  if [[ -n "$existing" ]]; then
    jq -n --rawfile v "$file" --arg c "$comment" '{value: $v, comment: $c}' |
      cf PATCH "$base/$existing" --data @- >/dev/null
    echo "  updated $name"
  else
    jq -n --rawfile v "$file" --arg n "$name" --arg c "$comment" \
      '[{name: $n, value: $v, scopes: ["workers"], comment: $c}]' |
      cf POST "$base" --data @- >/dev/null
    echo "  created $name"
  fi
}

cmd_issue() {
  local env=${1:-} ca_key=${2:-}
  [[ -n "$env" && -n "$ca_key" ]] || die "usage: issue <dev|staging|prod> <ca-key> [workload...]"
  shift 2
  local account pem
  account=$(account_of "$env")
  pem=$(ca_pem "$account")
  [[ -f "$pem" ]] || die "no CA certificate at $pem; run 'ca $account' first"
  [[ -f "$ca_key" ]] || die "no CA key at $ca_key"
  # $# rather than an empty-array test: macOS's bash 3.2 treats an empty array as unset.
  local workloads
  if [[ $# -gt 0 ]]; then workloads=("$@"); else workloads=("${WORKLOADS[@]}"); fi
  for w in "${workloads[@]}"; do
    [[ " ${WORKLOADS[*]} " == *" $w "* ]] || die "unknown workload '$w' (${WORKLOADS[*]})"
  done

  local out=${ISSUE_OUT_DIR:-} acct="" store=""
  if [[ -z "$out" ]]; then
    command -v jq >/dev/null || die "jq not found (brew install jq)"
    CF_TOKEN=$(cloudflare_token)
    acct=$(cloudflare_account_of "$account")
    store=$(store_id "$acct")
  fi

  WORK=$(umask 077 && mktemp -d)
  trap 'rm -rf "$WORK"' EXIT
  local work=$WORK

  # Unlock the CA key once, into the temporary directory, so the passphrase is asked once.
  echo "Unlocking the $account CA key."
  (umask 077 && ossl pkey -in "$ca_key" -out "$work/ca.key")
  ossl pkey -in "$work/ca.key" -pubout | cmp -s - <(ossl x509 -in "$pem" -noout -pubkey) ||
    die "$ca_key does not match $(basename "$pem")"

  local expires
  for w in "${workloads[@]}"; do
    local cn="$PROJECT-$env-$w" name="$PROJECT-$env-$w-roles-anywhere"
    (umask 077 && ossl genpkey -algorithm EC -pkeyopt ec_paramgen_curve:P-256 -out "$work/$w.key")
    ossl req -new -key "$work/$w.key" -subj "/CN=$cn" -out "$work/$w.csr"
    cat >"$work/$w.ext" <<EOF
basicConstraints=critical,CA:FALSE
keyUsage=critical,digitalSignature
extendedKeyUsage=clientAuth
subjectKeyIdentifier=hash
authorityKeyIdentifier=keyid
EOF
    ossl x509 -req -in "$work/$w.csr" -CA "$pem" -CAkey "$work/ca.key" -CAcreateserial \
      -CAserial "$work/ca.srl" -sha384 -days "$WORKLOAD_DAYS" -extfile "$work/$w.ext" \
      -out "$work/$w.pem" 2>/dev/null
    ossl verify -x509_strict -purpose sslclient -CAfile "$pem" "$work/$w.pem" >/dev/null ||
      die "the $w certificate does not verify against the CA"
    expires=$(ossl x509 -in "$work/$w.pem" -noout -enddate | cut -d= -f2)
    echo "$cn: issued, expires $expires"

    if [[ -n "$out" ]]; then
      mkdir -p "$out"
      (umask 077 && cp "$work/$w.pem" "$out/$name-cert.pem" && cp "$work/$w.key" "$out/$name-key.pem")
    else
      put_secret "$acct" "$store" "$name-cert" "$work/$w.pem" "$cn certificate, expires $expires"
      put_secret "$acct" "$store" "$name-key" "$work/$w.key" "$cn private key"
    fi
  done
  [[ -n "$out" ]] && echo "Wrote the certificates and keys to $out. Delete them once used."
  [[ -z "$out" ]] && echo "Stored in Secrets Store $store of the $account Cloudflare account."
  echo "Reissue before they expire (every $WORKLOAD_DAYS days)."
}

case "${1:-}" in
  ca) shift; cmd_ca "$@" ;;
  issuing-ca) shift; cmd_issuing_ca "$@" ;;
  issue) shift; cmd_issue "$@" ;;
  show) shift; cmd_show "$@" ;;
  *) sed -n '2,/^set -euo/p' "$0" | sed '$d' | sed 's/^# \{0,1\}//'; exit 1 ;;
esac
