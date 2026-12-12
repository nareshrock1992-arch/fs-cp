#!/bin/sh
# Docker entrypoint for the fs-cc backend container.
#
# Sequence on every startup:
#   1. Run database migrations (idempotent — safe to run on every boot).
#   2. Run initial admin bootstrap (exits immediately if any admin already exists).
#   3. Hand off to CMD (node server.js) which also calls runMigrations() on
#      startup — that second call is a no-op and harmless.
#
# If any step exits non-zero this script also exits non-zero and the container
# does NOT start. Docker's restart policy will retry — correct behaviour for
# a transient DB connection failure at startup.
#
# OPS-4: the one-shot db-backup service dumps the database BEFORE this runs
# (deploy/backups/postgres/auto). A failed migration prints where that backup is.
set -e

echo "[entrypoint] Running database migrations ..."
if ! node scripts/migrate.js; then
  echo "[entrypoint] =================================================================="
  echo "[entrypoint] DATABASE UPDATE FAILED. The CC backend did not start."
  echo "[entrypoint] Each update runs in its own transaction: the failing one was rolled"
  echo "[entrypoint] back; updates that finished before it stay applied."
  echo "[entrypoint] A backup taken just before this start is in"
  echo "[entrypoint]   deploy/backups/postgres/auto/<date>-${DB_NAME:-fs_cc}.dump"
  echo "[entrypoint] (unless PRESTART_BACKUP=off). If the reason above is not a temporary"
  echo "[entrypoint] connection problem: stop the platform, go back to the previous release"
  echo "[entrypoint] (UPGRADE-EXISTING-SERVER.md 'Go back') and send this log to support."
  echo "[entrypoint] Restore steps: deploy/BACKUP_GUIDE.md."
  echo "[entrypoint] =================================================================="
  exit 1
fi

echo "[entrypoint] Running initial admin bootstrap ..."
node scripts/seed-initial-admin.js

echo "[entrypoint] Bootstrap complete. Starting server ..."
exec "$@"
