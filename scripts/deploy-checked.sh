#!/bin/sh
# Test and deploy exactly the committed HEAD, from a clean export, so unfinished edits in the working tree can never
# reach a live server. Usage (from the repo root): sh scripts/deploy-checked.sh <fly-app-name> [scratch-dir]
# Needs your fly.toml (copied from fly.example.toml, see docs/SELF_HOST.md); git ignores it, so it is copied in.
set -e
APP=${1:?usage: sh scripts/deploy-checked.sh <fly-app-name> [scratch-dir]}
[ -f fly.toml ] || { echo "no fly.toml here: copy fly.example.toml to fly.toml and fill it in (docs/SELF_HOST.md)"; exit 1; }
T=${2:-${TMPDIR:-/tmp}/chit-deploy}
SRC=$T/src
rm -rf "$SRC"; mkdir -p "$SRC"
git archive HEAD | tar -x -C "$SRC"
cp fly.toml "$SRC/fly.toml"
ln -s "$PWD/node_modules" "$SRC/node_modules"
echo "commit $(git rev-parse --short HEAD)"
cd "$SRC"
npx tsc --noEmit
npm test > "$T/test.log" 2>&1 || { grep -E "^. (pass|fail) " "$T/test.log"; echo "TESTS FAILED, not deploying"; exit 1; }
grep -E "^. (pass|fail) " "$T/test.log"
npm run e2e > "$T/e2e.log" 2>&1 || { grep FAIL "$T/e2e.log" | cut -c1-300 | head -5; echo "E2E FAILED, not deploying"; exit 1; }
tail -1 "$T/e2e.log"
rm node_modules
ok=0
for i in 1 2 3 4 5; do
  if fly deploy -a "$APP" --ha=false --remote-only --depot=false --yes > "$T/deploy.log" 2>&1; then echo "deployed on try $i"; ok=1; break; fi
  echo "try $i failed: $(tail -3 "$T/deploy.log" | tr '\n' ' ' | cut -c1-300)"; sleep 20
done
[ "$ok" = 1 ] || { echo "DEPLOY FAILED"; exit 1; }
sleep 5
curl -s -m 40 -o /dev/null -w "health %{http_code}\n" "https://$APP.fly.dev/health"
# every file the live page names, and the service worker, must be there (a file left out of the image once broke
# notifications: the worker's install fetches them all)
PAGE=$(curl -s -m 40 "https://$APP.fly.dev/")
for f in $(printf '%s' "$PAGE" | grep -o '\(href\|src\)="/[^"]*"' | sed 's/^[a-z]*="//; s/"$//') /sw.js /icon.svg /apple-touch-icon.png /icon-512.png; do
  code=$(curl -s -m 40 -o /dev/null -w "%{http_code}" "https://$APP.fly.dev$f")
  [ "$code" = 200 ] || { echo "LIVE FILE MISSING: $f ($code)"; exit 1; }
done
echo "live files all there"
