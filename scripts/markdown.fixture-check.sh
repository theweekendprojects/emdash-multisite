#!/usr/bin/env bash
# Checks the HTMLRewriter conversion in the real Workers runtime (it cannot run in plain Node, and workerd does not start on
# macOS older than 13.5). Deploys scripts/markdown-fixture/worker.ts as a throwaway Worker, asks it for Markdown, compares with
# expected.md, checks the Link header, Content Signals and the HTML fallback, then deletes the Worker.
#
#   WRANGLER=/path/to/node_modules/.bin/wrangler scripts/markdown.fixture-check.sh      (wrangler must be logged in)
set -euo pipefail
cd "$(dirname "$0")/markdown-fixture"
W=${WRANGLER:-wrangler}
trap '"$W" delete --name md-fixture-tmp --force >/dev/null 2>&1 || true' EXIT
URL=$("$W" deploy 2>&1 | grep -o 'https://md-fixture-tmp[^ ]*workers.dev' | head -1)
[ -n "$URL" ] || { echo "FAIL deploy (no URL)"; exit 1; }
sleep 10 # the new version needs a few seconds to be served everywhere
fail=0
ok() { echo "PASS  $1"; }
bad() { echo "FAIL  $1"; fail=1; }

got=$(curl -s -H 'Accept: text/markdown' "$URL/" | sed "s#$URL#https://fixture.test#g")
if [ "$got" = "$(cat expected.md)" ]; then ok "conversion matches expected.md"; else bad "conversion differs"; diff <(echo "$got") expected.md | head -20; fi

head=$(curl -s -D - -o /dev/null -H 'Accept: text/markdown' "$URL/" | tr -d '\r')
echo "$head" | grep -qi '^content-type: text/markdown; charset=utf-8' && ok "markdown content-type" || bad "markdown content-type"
echo "$head" | grep -qi '^vary: Accept' && ok "Vary: Accept" || bad "Vary: Accept"
echo "$head" | grep -qi '^link: </llms.txt>; rel="describedby"' && ok "Link header" || bad "Link header"

html=$(curl -s -D - -H 'Accept: text/html' "$URL/" | tr -d '\r')
echo "$html" | grep -qi '^content-type: text/html' && echo "$html" | grep -q '<table>' && ok "browser still gets HTML" || bad "browser still gets HTML"

curl -s "$URL/robots.txt" | grep -q '^Content-Signal: search=yes, ai-train=no$' && ok "Content Signals in robots.txt" || bad "Content Signals in robots.txt"
exit $fail
