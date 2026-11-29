#!/usr/bin/env bash
# =============================================================================
# R1 (owner decision 7) — FS-ENRS configuration backups survive a container re-create and can be restored.
#
# Run ONLY on a laptop or test machine with Docker (never on the lab or a customer system):
#   bash deploy/tests/backup-volume-restore.sh
# Optional: TEST_IMAGE=<fs-enrs backend image built from the R1 branch> to also check what the health check reports.
#
# Uses its own test volume (enrs_platform_data_r1test_<pid>) and removes it at the end. Never touches the real
# enrs_platform_data volume, FreeSWITCH, or any running service.
# Exit: 0 = all checks passed, 1 = a check failed, 2 = NOT RUN (Docker not available).
# =============================================================================
set -uo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
COMPOSE="${HERE}/../docker-compose.yml"
IMAGE="${TEST_IMAGE:-${ENRS_BACKEND_IMAGE:-node:22-alpine}}"
VOL="enrs_platform_data_r1test_$$"
DATA=/var/lib/fs-enrs/data
FAILS=0

pass() { echo "PASS  $*"; }
fail() { echo "FAIL  $*"; FAILS=$((FAILS + 1)); }

# ── 1. Static checks on the compose file (no Docker needed) ─────────────────
echo "== compose file: ${COMPOSE}"
grep -qE '^  enrs-platform-data:$' "$COMPOSE" && grep -qE '^    name: enrs_platform_data$' "$COMPOSE" \
  && pass "named volume enrs_platform_data declared" || fail "named volume enrs_platform_data not declared"
grep -qE '^      - enrs-platform-data:/var/lib/fs-enrs/data:rw$' "$COMPOSE" \
  && pass "enrs-backend mounts it at ${DATA}" || fail "enrs-backend does not mount the volume at ${DATA}"
grep -qE '^      PLATFORM_DATA_DIR: /var/lib/fs-enrs/data$' "$COMPOSE" \
  && pass "PLATFORM_DATA_DIR points at the volume" || fail "PLATFORM_DATA_DIR not set to ${DATA}"
grep -qE '^  enrs-data-init:$' "$COMPOSE" && grep -q 'condition: service_completed_successfully' "$COMPOSE" \
  && pass "one-shot owner fix runs before enrs-backend" || fail "enrs-data-init missing or not awaited"
grep -qE '^    pull_policy: never$' "$COMPOSE" \
  && pass "enrs-data-init never pulls its image" || fail "enrs-data-init may try to pull its image"
GUIDE="${HERE}/../BACKUP_GUIDE.md"
grep -q ':-omni-enrs-backend' "$GUIDE" \
  && fail "BACKUP_GUIDE uses a non-existent default image name" || pass "BACKUP_GUIDE takes the image from .env"
[ "$(grep -c -- '--entrypoint sh' "$GUIDE")" -ge 3 ] \
  && pass "BACKUP_GUIDE volume commands bypass the image start-up" || fail "BACKUP_GUIDE volume commands would run the app start-up"

if [ "${1:-}" = "--static-only" ]; then
  echo "== static checks only"; [ "$FAILS" -eq 0 ] && exit 0 || exit 1
fi

# ── 2. Docker available? ─────────────────────────────────────────────────────
if ! docker info >/dev/null 2>&1; then
  echo "NOT RUN  Docker is not available on this machine (start Docker Desktop or Docker Engine and run again)."
  [ "$FAILS" -eq 0 ] && exit 2 || exit 1
fi
cleanup() { docker volume rm -f "$VOL" >/dev/null 2>&1 || true; }
trap cleanup EXIT

echo "== docker: image ${IMAGE}, test volume ${VOL}"
docker volume create "$VOL" >/dev/null || { fail "could not create test volume"; exit 1; }

# ── 3. Owner fix (as enrs-data-init does) ────────────────────────────────────
docker run --rm --network none --user 0:0 -v "$VOL:$DATA" --entrypoint sh "$IMAGE" \
  -c "chown -R node:node $DATA && chmod 750 $DATA" \
  && pass "owner fix: volume given to node" || fail "owner fix failed"

# ── 4. Container A writes a backup as node ───────────────────────────────────
SUM_A=$(docker run --rm --network none --user node -v "$VOL:$DATA" --entrypoint sh "$IMAGE" -c "
  set -e; d=$DATA/config-backups/dialplan:default; mkdir -p \"\$d\"
  printf '<include><context name=\"default\"/></include>\n' > \"\$d/20261129T000000_default.xml\"
  echo lost > /tmp/container-layer-only.txt
  sha256sum \"\$d/20261129T000000_default.xml\" | cut -d' ' -f1") \
  && [ -n "$SUM_A" ] && pass "container A wrote a backup as node (sha256 ${SUM_A:0:12}…)" || fail "container A could not write a backup"

# ── 5. Container B (new container, same volume): backup still there, restore is identical ─
OUT_B=$(docker run --rm --network none --user node -v "$VOL:$DATA" --entrypoint sh "$IMAGE" -c "
  f=$DATA/config-backups/dialplan:default/20261129T000000_default.xml
  [ -f \"\$f\" ] || { echo missing; exit 0; }
  cp \"\$f\" /tmp/restored.xml
  echo \"\$(sha256sum \"\$f\" | cut -d' ' -f1) \$(sha256sum /tmp/restored.xml | cut -d' ' -f1) \$( [ -f /tmp/container-layer-only.txt ] && echo kept || echo gone)\"")
read -r SUM_B SUM_R LAYER <<<"$OUT_B"
[ "$SUM_B" = "$SUM_A" ] && pass "backup survived the container re-create" || fail "backup missing or changed after re-create (${OUT_B})"
[ "$SUM_R" = "$SUM_A" ] && pass "restored copy is byte-identical" || fail "restored copy differs"
[ "$LAYER" = "gone" ] && pass "control: a file on the container layer did NOT survive" || fail "control: container-layer file unexpectedly survived"

# ── 5b. BACKUP_GUIDE backup + restore commands, same options as the guide (QA OPS-1) ─
OUTDIR=$(mktemp -d)
OUTMNT="$OUTDIR"; command -v cygpath >/dev/null 2>&1 && OUTMNT=$(cygpath -w "$OUTDIR")
docker run --rm --network none --user 0:0 --entrypoint sh \
  -v "$VOL:/data:ro" -v "$OUTMNT:/out" "$IMAGE" \
  -c 'tar -czf /out/guide_backup.tar.gz -C /data .' \
  && [ -s "$OUTDIR/guide_backup.tar.gz" ] && pass "guide backup command writes a tar.gz" || fail "guide backup command produced no file"
docker run --rm --network none --user 0:0 --entrypoint sh -v "$VOL:$DATA" "$IMAGE" -c "rm -rf $DATA/config-backups"
docker run --rm --network none --user 0:0 --entrypoint sh \
  -v "$VOL:/data" -v "$OUTMNT:/in:ro" "$IMAGE" \
  -c 'tar -xzf /in/guide_backup.tar.gz -C /data && chown -R node:node /data'
SUM_G=$(docker run --rm --network none --user node -v "$VOL:$DATA" --entrypoint sh "$IMAGE" -c "
  sha256sum $DATA/config-backups/dialplan:default/20261129T000000_default.xml | cut -d' ' -f1
  touch $DATA/config-backups/dialplan:default/after-restore && echo writable")
[ "$(echo "$SUM_G" | head -1)" = "$SUM_A" ] && [ "$(echo "$SUM_G" | tail -1)" = "writable" ] \
  && pass "guide restore command: file identical and still writable by node" || fail "guide restore command failed (${SUM_G})"
rm -rf "$OUTDIR"

# ── 6. What the FS-ENRS health check reports (only with an R1 fs-enrs image) ─
if docker run --rm --network none --entrypoint sh "$IMAGE" -c 'test -f /app/platform/health/backupPersistence.js' 2>/dev/null; then
  probe='import("/app/platform/health/backupPersistence.js").then(async (m) => { const fs = await import("fs/promises");
    const io = { readText: (p) => fs.readFile(p, "utf8"), exists: async (p) => { try { await fs.access(p); return true; } catch { return false; } },
      writeText: (p, s) => fs.writeFile(p, s), env: process.env };
    const r = await m.checkBackupPersistence("/var/lib/fs-enrs/data/config-backups", io); console.log(r.kind); })'
  K1=$(docker run --rm --network none --user node -v "$VOL:$DATA" --entrypoint node "$IMAGE" -e "$probe" 2>&1 | tail -1)
  [ "$K1" = "persistent-volume" ] && pass "health: named volume → persistent-volume" || fail "health with named volume said: $K1"
  K2=$(docker run --rm --network none --user node --entrypoint node "$IMAGE" -e "$probe" 2>&1 | tail -1)
  [ "$K2" = "not-persistent" ] && pass "health: no volume → not-persistent" || fail "health without volume said: $K2"
  K3=$(docker run --rm --network none --user 0:0 -v "$DATA" --entrypoint node "$IMAGE" -e "$probe" 2>&1 | tail -1)
  [ "$K3" = "anonymous-volume" ] && pass "health: unnamed volume → anonymous-volume" || fail "health with unnamed volume said: $K3"
else
  echo "SKIP  health-check probe: image ${IMAGE} has no R1 backupPersistence.js (set TEST_IMAGE to an R1 fs-enrs image)"
fi

echo "== ${FAILS} failure(s)"
[ "$FAILS" -eq 0 ] && exit 0 || exit 1
