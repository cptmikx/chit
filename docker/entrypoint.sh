#!/bin/sh
# Fly mounts a volume owned by root. Hand /data (the SQLite ledger) to the unprivileged node user, then drop root for
# good: the server itself never runs as root.
set -e
if [ "$(id -u)" = "0" ]; then
  if [ -d /data ]; then chown node:node /data; fi
  exec setpriv --reuid=1000 --regid=1000 --init-groups "$@"
fi
exec "$@"
