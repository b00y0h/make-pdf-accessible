#!/usr/bin/env bash
# Checks the plugin as it ships (dist/<slug>/, from bin/build.sh) against the WordPress.org
# detailed plugin guidelines that Plugin Check does not cover:
#   4  the readme links the public source code,
#   6/7 every host the plugin's code names is named in readme.txt, which has an
#       "External services" section linking terms of service and a privacy policy,
#   8  no remote scripts or styles, no iframes, no code built from strings (eval, create_function),
#   9  no promise of legal compliance (the marketing site's banned phrases),
#   10 no "powered by" credits,
#   12 at most 5 tags, and a short description of at most 150 characters,
#   13 no copies of libraries WordPress already ships (jQuery, PHPMailer, SimplePie, PHPass).
# With --online it also checks that the terms and privacy links answer 200.
# Usage: bin/check-guidelines.sh [--online]   (run bin/build.sh first)
set -euo pipefail

cd "$(dirname "$0")/.."
SLUG="${SLUG:-make-pdf-accessible}"
DIR="dist/$SLUG"
README="$DIR/readme.txt"
fail=0
error() {
  echo "::error::$1"
  fail=1
}

[ -f "$README" ] || { echo "::error::$README missing: run bin/build.sh first."; exit 1; }
code_files=$(find "$DIR" -type f \( -name '*.php' -o -name '*.js' -o -name '*.css' \))

# 4: public source code.
grep -q 'https://github.com/[^ ]*integrations/wordpress' "$README" \
  || error "readme.txt doesn't link the plugin's public source code (guideline 4)."

# 6/7: hosts named in the code are disclosed in the readme.
hosts=$(grep -ohE 'https?://[a-zA-Z0-9.-]+' $code_files | sed -E 's#https?://##' | sort -u \
  | grep -vE '^(www\.gnu\.org|localhost|127\.0\.0\.1|example\.(com|org)|www\.w3\.org)$' || true)
for host in $hosts; do
  grep -qF "$host" "$README" || error "The code names $host, which readme.txt doesn't mention (guidelines 6 and 7)."
done
section=$(sed -n '/^== External services ==/,/^== /p' "$README")
[ -n "$section" ] || error "readme.txt has no == External services == section (guideline 6)."
terms=$(grep -oE 'Terms of service: https://[^ ]+' <<< "$section" | sed 's/.*: //' || true)
privacy=$(grep -oE 'Privacy policy: https://[^ ]+' <<< "$section" | sed 's/.*: //' || true)
[ -n "$terms" ] || error "External services doesn't link terms of service (guideline 6)."
[ -n "$privacy" ] || error "External services doesn't link a privacy policy (guideline 7)."
if [ "${1:-}" = "--online" ]; then
  for url in $terms $privacy; do
    status=$(curl -s -o /dev/null -w '%{http_code}' -L --max-time 20 "$url" || echo 000)
    [ "$status" = 200 ] || error "$url answered $status, not 200 (guidelines 6 and 7)."
  done
fi

# 8: nothing executable from elsewhere.
if grep -nE "wp_(enqueue|register)_(script|style)\([^;]*['\"]https?://" $code_files; then
  error "A script or style is loaded from another host (guideline 8)."
fi
if grep -niE '<iframe' $code_files; then
  error "The plugin uses an iframe (guideline 8)."
fi
if grep -nE '\b(eval|create_function|assert)\s*\(' $(find "$DIR" -name '*.php'); then
  error "PHP builds code from strings (guideline 8)."
fi

# 9: no implied guarantee of legal compliance, using the marketing site's list.
BANNED=../../apps/marketing/src/content/banned-phrases.json
if [ -f "$BANNED" ]; then
  while IFS= read -r phrase; do
    [ -n "$phrase" ] || continue
    if grep -rniF -- "$phrase" "$DIR"; then
      error "The plugin says \"$phrase\", which implies guaranteed legal compliance (guideline 9)."
    fi
  done < <(python3 -c 'import json,sys; print("\n".join(json.load(open(sys.argv[1]))["phrases"]))' "$BANNED")
fi

# 10: no credits.
if grep -niE 'powered by|built with make pdf' $code_files; then
  error "The plugin prints a credit, which must be opt-in (guideline 10)."
fi

# 12: tags and short description.
tags=$(sed -n 's/^Tags: *//p' "$README" | tr ',' '\n' | sed '/^ *$/d' | wc -l)
[ "$tags" -le 5 ] || error "readme.txt has $tags tags; the limit is 5 (guideline 12)."
short=$(awk '/^=== /{h=1;next} h&&/^$/{b=1;next} h&&b&&NF{print;exit}' "$README")
[ "${#short}" -le 150 ] || error "The short description is ${#short} characters; the limit is 150."

# 13: WordPress's own libraries.
if find "$DIR" -type f | grep -iE '(^|/)(jquery[^/]*\.js|class-phpmailer\.php|phpmailer|simplepie|class-phpass\.php)'; then
  error "The plugin bundles a library WordPress already ships (guideline 13)."
fi

[ "$fail" = 0 ] && echo "Guideline checks passed."
exit $fail
