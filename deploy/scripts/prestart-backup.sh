#!/bin/sh
# prestart-backup.sh — OPS-4: back up both databases BEFORE the backends start (and run migrations).
#
# Runs in the one-shot "db-backup" service (image postgres:16-alpine, already shipped with every
# release) on every `docker compose up -d`. cc-backend and enrs-backend wait for it to finish OK.
#   - Dumps fs_cc and fs_enrs (pg_dump custom format) to /backups/auto (= deploy/backups/postgres/auto).
#   - Keeps the newest PRESTART_BACKUP_KEEP (default 5) per database; files 600, folder 700.
#   - A database that does not exist yet (very first start) is skipped.
#   - Any failure → exit 1: the backends do NOT start and nothing else changes.
#   - PRESTART_BACKUP=off skips the backup (for a very large database; take one by hand then).
# Never prints a password (it comes in PGPASSWORD from .env).
set -u
OUT=/backups/auto
KEEP="${PRESTART_BACKUP_KEEP:-5}"
say() { echo "[db-backup] $*"; }
stop() {
  say "FAILED: $*"
  say "The backends were NOT started and nothing was changed."
  say "Fix the cause and run 'docker compose up -d' again. To start without this backup (only if you have"
  say "your own fresh backup): set PRESTART_BACKUP=off in .env, then 'docker compose up -d'."
  exit 1
}

case "${PRESTART_BACKUP:-on}" in
  off|OFF|false|0|no) say "PRESTART_BACKUP=off: backup skipped on purpose."; exit 0 ;;
esac
case "$KEEP" in ''|*[!0-9]*) stop "PRESTART_BACKUP_KEEP must be a number (got '$KEEP')." ;; esac
[ "$KEEP" -ge 1 ] || stop "PRESTART_BACKUP_KEEP must be at least 1."

umask 077
mkdir -p "$OUT" || stop "cannot create $OUT (check deploy/backups/postgres exists and is writable)."
chmod 700 "$OUT" 2>/dev/null || true

# Wait for PostgreSQL (the compose health check already waits; this covers a slow first start).
i=0
until pg_isready -q; do
  i=$((i+1)); [ "$i" -ge 30 ] && stop "PostgreSQL did not answer within 60 s."
  sleep 2
done

TS=$(date -u +%Y%m%d-%H%M%S)
EXISTING=$(psql -At -d postgres -c "SELECT datname FROM pg_database" 2>&1) || stop "cannot sign in to PostgreSQL as ${PGUSER:-?} (wrong POSTGRES_ADMIN_PASSWORD in .env?)."
done_any=0
for DB in "${CC_DB_NAME:-fs_cc}" "${ENRS_DB_NAME:-fs_enrs}"; do
  if ! echo "$EXISTING" | grep -qx "$DB"; then say "$DB does not exist yet (first start): nothing to back up."; continue; fi
  F="$OUT/$TS-$DB.dump"
  if ! pg_dump -Fc -d "$DB" -f "$F.part" 2>/tmp/err; then
    rm -f "$F.part"; stop "backup of $DB: $(head -c 300 /tmp/err | tr '\n' ' ')"
  fi
  [ -s "$F.part" ] || { rm -f "$F.part"; stop "backup of $DB is empty."; }
  mv "$F.part" "$F" && chmod 600 "$F"
  say "$DB backed up: backups/postgres/auto/$(basename "$F") ($(du -k "$F" | cut -f1) KB)"
  done_any=1
  # retention: newest $KEEP for this database
  ls -1 "$OUT"/*-"$DB".dump 2>/dev/null | sort -r | tail -n +$((KEEP+1)) | while read -r old; do rm -f "$old"; done
done
[ "$done_any" = 1 ] && say "Done. Newest $KEEP backups per database are kept. Restore: deploy/BACKUP_GUIDE.md."
exit 0
