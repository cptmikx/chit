#!/bin/sh
# Test and deploy exactly the committed HEAD, from a clean copy with its own packages, so unfinished edits or stale
# packages in the working tree can never reach a live server. Usage (from the repo root):
#   sh scripts/deploy-checked.sh <fly-app-name>
# Needs your fly.toml (copied from fly.example.toml, see docs/SELF_HOST.md); git ignores it, so it is copied in.
set -eu
APP=${1:?usage: sh scripts/deploy-checked.sh <fly-app-name>}
[ $# -eq 1 ] || { echo "usage: sh scripts/deploy-checked.sh <fly-app-name>"; exit 2; }
[ -f fly.toml ] || { echo "no fly.toml here: copy fly.example.toml to fly.toml and fill it in (docs/SELF_HOST.md)"; exit 1; }
LIVE=https://$APP.fly.dev

# a folder of its own, made here: the only thing this script ever deletes. The logs stay when something fails.
T=$(mktemp -d "${TMPDIR:-/tmp}/chit-deploy.XXXXXX")
DONE=no
cleanup() {
  if [ "$DONE" = yes ]; then rm -rf "$T"; else rm -rf "$T/src"; echo "logs kept in $T"; fi
}
trap cleanup EXIT
trap 'exit 130' INT TERM
SRC=$T/src
mkdir "$SRC"
git archive --output="$T/head.tar" HEAD
tar -x -f "$T/head.tar" -C "$SRC"
rm "$T/head.tar"
cp fly.toml "$SRC/fly.toml"
echo "commit $(git rev-parse --short HEAD)"
cd "$SRC"

npm ci --no-audit --no-fund > "$T/install.log" 2>&1 || { tail -5 "$T/install.log"; echo "INSTALL FAILED, not deploying"; exit 1; }
npm run typecheck > "$T/types.log" 2>&1 || { grep error "$T/types.log" | head -5; echo "TYPE CHECK FAILED, not deploying"; exit 1; }
npm test > "$T/test.log" 2>&1 || { grep -E "^. (pass|fail) " "$T/test.log"; echo "TESTS FAILED, not deploying"; exit 1; }
grep -E "^. (pass|fail) " "$T/test.log"
npm run e2e > "$T/e2e.log" 2>&1 || { grep FAIL "$T/e2e.log" | cut -c1-300 | head -5; echo "E2E FAILED, not deploying"; exit 1; }
tail -1 "$T/e2e.log"

ok=0
for i in 1 2 3 4 5; do
  if fly deploy -a "$APP" --ha=false --remote-only --depot=false --yes > "$T/deploy.log" 2>&1; then echo "deployed on try $i"; ok=1; break; fi
  echo "try $i failed: $(tail -3 "$T/deploy.log" | tr '\n' ' ' | cut -c1-300)"; sleep 20
done
[ "$ok" = 1 ] || { echo "DEPLOY FAILED"; exit 1; }

# the new version answers as healthy (it may still be starting: a few tries)
HEALTH=$(curl -fsS -m 40 --retry 5 --retry-delay 3 --retry-all-errors "$LIVE/health") || { echo "LIVE SERVER NOT HEALTHY: $LIVE/health"; exit 1; }
[ "$HEALTH" = '{"ok":true}' ] || { echo "LIVE SERVER NOT HEALTHY: /health says $(printf %s "$HEALTH" | cut -c1-200)"; exit 1; }
echo "health ok"
# every file the live page names, and the ones its service worker installs, must be there
PAGE=$(curl -fsS -m 40 "$LIVE/") || { echo "LIVE PAGE MISSING"; exit 1; }
FILES=$(printf '%s' "$PAGE" | grep -o '\(href\|src\)="/[^"]*"' | sed 's/^[a-z]*="//; s/"$//')
[ -n "$FILES" ] || { echo "LIVE PAGE IS NOT CHIT'S: it names no files"; exit 1; }
for f in $FILES /sw.js /icon.svg /apple-touch-icon.png /icon-512.png /manifest.webmanifest; do
  curl -fsS -m 40 -o /dev/null "$LIVE$f" || { echo "LIVE FILE MISSING: $f"; exit 1; }
done
echo "live files all there"
DONE=yes
