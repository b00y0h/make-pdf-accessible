#!/usr/bin/env bash
# The SAML service provider key and certificate of the auth Worker (workers/auth), one pair
# per environment, kept in the account's Secrets Store as
#   pdf-accessibility-<env>-saml-sp-key    RSA-3072 private key (PKCS#8 PEM)
#   pdf-accessibility-<env>-saml-sp-cert   self-signed certificate, 5 years
# The auth Worker binds both (infra/alchemy/src/platform/auth.ts). The certificate is in each
# campus connection's SP metadata; signed AuthnRequests (Shibboleth, Keycloak) use the key.
#
#   saml-sp-key.sh ensure <dev|staging|prod>   create the pair if it does not exist (deploys run this)
#   saml-sp-key.sh rotate <dev|staging|prod>   replace it: campuses that pinned the old
#                                              certificate must load the new SP metadata
#   saml-sp-key.sh show   <dev|staging|prod>   the certificate's subject, dates and fingerprint
#
# Needs OpenSSL 3, curl and jq, and CLOUDFLARE_API_TOKEN (or a `wrangler login`). The key
# is generated in a temporary directory and removed; it is never printed.
set -euo pipefail

die() { echo "error: $*" >&2; exit 1; }

find_openssl() {
  local candidates=("${OPENSSL:-}" openssl /opt/homebrew/opt/openssl@3/bin/openssl
    /usr/local/opt/openssl@3/bin/openssl)
  for c in "${candidates[@]}"; do
    [[ -n "$c" ]] && command -v "$c" >/dev/null 2>&1 || continue
    if "$c" version 2>/dev/null | grep -Eq '^OpenSSL [3-9]\.'; then echo "$c"; return; fi
  done
  die "OpenSSL 3 not found. On macOS: brew install openssl@3 (or set OPENSSL=/path/to/openssl)"
}

# Cloudflare account ids and Secrets Store ids, as in src/config.ts.
account_of() {
  case "$1" in
    dev | staging) echo 8bdf17844823b3a670768deba26d5021 ;;
    prod) echo d752af9db393a2e9fac43f60af3edcf8 ;;
    *) die "unknown environment '$1' (dev, staging or prod)" ;;
  esac
}
store_of() {
  case "$1" in
    dev | staging) echo 491e413b219a45b0a5877dc99d464f89 ;;
    prod) echo 12bc57ea55e24d1b9072e0ce5d30a3d5 ;;
  esac
}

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

# Cloudflare API: the token goes in through a curl config on a pipe and bodies on stdin, so
# neither appears in a command line.
cf() {
  local method=$1 path=$2
  shift 2
  curl -sS --fail-with-body -X "$method" "https://api.cloudflare.com/client/v4$path" \
    -K <(printf 'header = "Authorization: Bearer %s"\n' "$CF_TOKEN") \
    -H "Content-Type: application/json" "$@"
}

secret_id() {
  local base=$1 name=$2
  cf GET "$base?search=$name&per_page=100" |
    jq -r --arg n "$name" '.result[] | select(.name == $n) | .id' | head -n1
}

put_secret() {
  local base=$1 name=$2 file=$3 comment=$4 existing
  existing=$(secret_id "$base" "$name")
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

generate() {
  local env=$1 dir=$2 ossl
  ossl=$(find_openssl)
  "$ossl" genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:3072 -out "$dir/key.pem" 2>/dev/null
  "$ossl" req -new -x509 -key "$dir/key.pem" -out "$dir/cert.pem" -days 1826 -sha256 \
    -subj "/O=Make PDF Accessible/CN=pdf-accessibility-$env SAML service provider" 2>/dev/null
}

main() {
  local cmd=${1:-} env=${2:-}
  [[ -n "$cmd" && -n "$env" ]] || die "usage: $0 ensure|rotate|show <dev|staging|prod>"
  command -v jq >/dev/null || die "jq not found"
  local acct store base key_name cert_name
  acct=$(account_of "$env")
  store=$(store_of "$env")
  base="/accounts/$acct/secrets_store/stores/$store/secrets"
  key_name="pdf-accessibility-$env-saml-sp-key"
  cert_name="pdf-accessibility-$env-saml-sp-cert"
  CF_TOKEN=$(cloudflare_token)

  case "$cmd" in
    show)
      # Secrets Store never returns a value, so only whether the pair exists.
      for name in "$key_name" "$cert_name"; do
        if [[ -n "$(secret_id "$base" "$name")" ]]; then echo "$name: set"; else echo "$name: missing"; fi
      done
      ;;
    ensure | rotate)
      if [[ "$cmd" == ensure && -n "$(secret_id "$base" "$key_name")" &&
        -n "$(secret_id "$base" "$cert_name")" ]]; then
        echo "SAML SP key for $env: already set"
        return
      fi
      local dir
      dir=$(mktemp -d)
      # Expanded now: $dir is local, and an EXIT trap runs after main returns.
      # shellcheck disable=SC2064
      trap "rm -rf '$dir'" EXIT
      generate "$env" "$dir"
      echo "SAML SP key for $env:"
      put_secret "$base" "$key_name" "$dir/key.pem" "SAML SP private key ($env)"
      put_secret "$base" "$cert_name" "$dir/cert.pem" "SAML SP certificate ($env)"
      ;;
    *) die "unknown command '$cmd' (ensure, rotate, show)" ;;
  esac
}

main "$@"
