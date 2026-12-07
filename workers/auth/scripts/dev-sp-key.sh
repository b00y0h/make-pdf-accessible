#!/usr/bin/env bash
# Local only: make the SAML service provider's signing key and certificate, once, and put
# them in .dev.vars (git-ignored), where `wrangler dev` reads them. Deployed stages keep their
# own pair as Worker secrets (SAML_SP_PRIVATE_KEY, SAML_SP_CERTIFICATE).
set -euo pipefail
cd "$(dirname "$0")/.."
VARS=.dev.vars
if [ -f "$VARS" ] && grep -q '^SAML_SP_PRIVATE_KEY=' "$VARS"; then
  exit 0
fi
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
openssl req -x509 -newkey rsa:2048 -sha256 -days 3650 -nodes \
  -subj "/CN=Make PDF Accessible local SAML SP" \
  -keyout "$tmp/sp.key" -out "$tmp/sp.crt" >/dev/null 2>&1
{
  printf 'SAML_SP_PRIVATE_KEY="%s"\n' "$(awk '{printf "%s\\n", $0}' "$tmp/sp.key")"
  printf 'SAML_SP_CERTIFICATE="%s"\n' "$(awk '{printf "%s\\n", $0}' "$tmp/sp.crt")"
} >>"$VARS"
echo "Made a local SAML SP signing key in workers/auth/$VARS"
