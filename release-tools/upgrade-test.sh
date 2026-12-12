#!/usr/bin/env bash
# =============================================================================
# upgrade-test.sh — OPS-5: prove "release A can be upgraded to release B" on Docker.
#
#   bash release-tools/upgrade-test.sh --from releases/2026-12-05 --to releases/2026-12-12 [--keep]
#
# Runs on the build machine (Docker Desktop + Git Bash, or Linux with Docker). Nothing real
# is touched: an isolated compose project "upgtest" (own network, own volumes, own ports
# 127.0.0.1:14402/14102/15002), a fake FreeSWITCH folder tree in /var/omni-upg inside
# Docker, generated test secrets (never printed, deleted at the end). No FreeSWITCH, no calls.
#
#   T1  release A: its compose + images + a .env made from ITS .env.example → backends healthy,
#       a test queue is saved.
#   T2  release B: its compose + images with the SAME old .env (what an admin does) →
#       backends healthy, 0 restarts, database updates applied (schema_migrations grew or
#       stayed), the test queue is still there. If B has the pre-start backup (db-backup):
#       both dumps exist.
#   T3  rollback (only when B made backups): restore both dumps per BACKUP_GUIDE, start
#       release A again → backends healthy on the restored data, test queue present.
#
# Images: taken from the local Docker, or loaded from <release>/images/*.tar.gz when missing.
# Exit 0 = all checks passed. --keep leaves the stack running for a look (then:
# docker compose -p upgtest down -v).
# =============================================================================
set -uo pipefail
export MSYS_NO_PATHCONV=1

FROM="" TO="" KEEP=no
while [[ $# -gt 0 ]]; do
  case "$1" in
    --from|--to) [[ $# -ge 2 ]] || { echo "$1 needs a release folder"; exit 2; }
                 if [[ "$1" == --from ]]; then FROM="$2"; else TO="$2"; fi; shift 2 ;;
    --keep) KEEP=yes; shift ;;
    -h|--help) sed -n 2,26p "$0"; exit 0 ;;
    *) echo "unknown option $1"; exit 2 ;;
  esac
done
die() { echo "upgrade-test: STOP: $*" >&2; exit 2; }
for r in "${FROM}" "${TO}"; do
  [[ -n "${r}" && -f "${r}/deploy/docker-compose.yml" && -f "${r}/deploy/IMAGE_TAG" ]] \
    || die "--from and --to must be release folders (with deploy/docker-compose.yml and deploy/IMAGE_TAG)."
done
FROM="$(cd "${FROM}" && pwd)"; TO="$(cd "${TO}" && pwd)"
TAG_A="$(tr -d ' \r\n' < "${FROM}/deploy/IMAGE_TAG")"; TAG_B="$(tr -d ' \r\n' < "${TO}/deploy/IMAGE_TAG")"
command -v docker >/dev/null || die "docker not found."
winpath() { if command -v cygpath >/dev/null; then cygpath -w "$1"; else echo "$1"; fi; }

P=0; F=0
pass() { echo "PASS  $*"; P=$((P+1)); }
fail() { echo "FAIL  $*"; F=$((F+1)); }
health() { docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{end}}' "$1" 2>/dev/null; }
running() { [[ "$(docker inspect -f '{{.State.Running}}' "$1" 2>/dev/null)" == true ]]; }
wait_h() { local i; for i in $(seq 1 60); do running "$1" && [[ "$(health "$1")" == healthy ]] && return 0; sleep 5; done; return 1; }
psqlc() { docker exec upg-postgres psql -U postgres -tAc "$2" -d "$1" 2>&1; }
SVCS="postgres redis piper enrs-data-init cc-backend enrs-backend"
declare -A IMG=([CC_BACKEND_IMAGE]=cc-backend [CC_FRONTEND_IMAGE]=cc-frontend [AGENT_IMAGE]=agent-desktop
                [ENRS_BACKEND_IMAGE]=enrs-backend [ENRS_FRONTEND_IMAGE]=enrs-frontend [NGINX_IMAGE]=nginx [PIPER_IMAGE]=piper)

W="$(mktemp -d)"; B=/var/omni-upg
cleanup() {
  [[ "${KEEP}" == yes ]] && { echo "Kept running (project upgtest). Work folder: ${W}"; return; }
  for d in new old; do [[ -f "${W}/${d}/docker-compose.yml" ]] && (cd "${W}/${d}" && docker compose -f docker-compose.yml -f override.yml down -v >/dev/null 2>&1); done
  docker run --rm -v /var:/v alpine rm -rf /v/omni-upg >/dev/null 2>&1
  rm -rf "${W}"
}
echo "Upgrade test: ${TAG_A} ($(basename "${FROM}")) -> ${TAG_B} ($(basename "${TO}"))"
# Checked before the cleanup trap is set, so a kept earlier run (--keep) is never wiped by this one.
docker ps -a --format '{{.Names}}' | grep -q '^upg-' && { rm -rf "${W}"; die "containers named upg-* exist (an earlier run?). Remove them: docker compose -p upgtest down -v"; }
trap cleanup EXIT

# ── images ───────────────────────────────────────────────────────────────────
for rel in "${FROM}:${TAG_A}" "${TO}:${TAG_B}"; do
  dir="${rel%:*}"; tag="${rel##*:}"
  for s in cc-backend enrs-backend piper; do
    docker image inspect "omni/${s}:${tag}" >/dev/null 2>&1 && continue
    f="${dir}/images/omni-${s}-${tag}.tar.gz"; [[ -f "${f}" ]] || die "omni/${s}:${tag} not in Docker and ${f} missing."
    echo "   loading ${f##*/}"; docker load -i "${f}" >/dev/null || die "docker load ${f} failed."
  done
done
for b in postgres:16-alpine redis:7-alpine alpine ubuntu:24.04; do
  docker image inspect "${b}" >/dev/null 2>&1 || docker pull -q "${b}" >/dev/null || die "cannot get ${b}."
done

# ── T0: fake FreeSWITCH tree + test .env (from release A's template) ─────────
echo "== T0 fake FreeSWITCH tree, test settings"
MODELS="$(ls -d "${FROM}/piper-models" 2>/dev/null || ls -d "${TO}/piper-models" 2>/dev/null)"
[[ -n "${MODELS}" ]] || die "no piper-models folder in either release."
docker run --rm -v /var:/v -v "$(winpath "${MODELS}"):/models:ro" ubuntu:24.04 bash -c '
  set -e; b=/v/omni-upg
  mkdir -p $b/etc/freeswitch/{autoload_configs,dialplan/default,directory/default,sip_profiles/external,tls} \
           $b/usr/share/freeswitch/{scripts,sounds} $b/var/lib/freeswitch/{recordings,storage/cc-hours,db} $b/var/log/freeswitch $b/piper/models
  printf "<include>\n  <context name=\"default\">\n    <X-PRE-PROCESS cmd=\"include\" data=\"default/*.xml\"/>\n  </context>\n</include>\n" > $b/etc/freeswitch/dialplan/default.xml
  echo "<configuration name=\"callcenter.conf\"/>" > $b/etc/freeswitch/autoload_configs/callcenter.conf.xml
  cp /models/* $b/piper/models/; chown -R 1001:1001 $b/piper/models; chmod -R a+rwX $b/etc $b/usr $b/var' \
  || die "could not prepare /var/omni-upg."

rnd() { openssl rand -hex "${1:-24}"; }
make_env() { # $1 = template, $2 = image tag
  local line k v
  while IFS= read -r line || [[ -n "${line}" ]]; do
    line="${line%$'\r'}"
    if [[ "${line}" =~ ^([A-Z_][A-Z0-9_]*)=(.*)$ ]]; then
      k="${BASH_REMATCH[1]}"; v="${BASH_REMATCH[2]}"
      if [[ -n "${IMG[${k}]:-}" ]]; then v="omni/${IMG[${k}]}:$2"
      elif [[ "${k}" == COMPOSE_PROJECT_NAME ]]; then v=upgtest
      elif [[ "${k}" == FS_ESL_HOST ]]; then v=127.0.0.1   # never the real FreeSWITCH on this host
      elif [[ "${k}" == FS_ESL_PORT ]]; then v=1
      elif [[ "${k}" == FS_PIPER_MODEL_DIR ]]; then v="${B}/piper/models"
      elif [[ "${k}" == FS_BASE_DIR ]]; then v="${B}"
      elif [[ "${k}" =~ ^FS_(CONF|DIALPLAN|DIRECTORY|SIP_PROFILE)_DIR$ ]]; then
        v="$(sed -E 's#^/opt/freeswitch/etc/freeswitch#'"${B}"'/etc/freeswitch#' <<< "${v%%[[:space:]]#*}")"; v="${v%%[[:space:]]*}"
      elif [[ "${k}" =~ ^FS_(SCRIPT|SOUND)_DIR$ ]]; then v="${B}/usr/share/freeswitch/$( [[ ${k} == FS_SCRIPT_DIR ]] && echo scripts || echo sounds)"
      elif [[ "${k}" =~ ^FS_(RECORDING|STORAGE|DB)_DIR$ ]]; then v="${B}/var/lib/freeswitch/$(tr 'A-Z' 'a-z' <<< "${BASH_REMATCH[1]}" | sed 's/recording/recordings/')"
      elif [[ "${k}" == FS_LOG_DIR ]]; then v="${B}/var/log/freeswitch"
      elif [[ "${k}" == INITIAL_ADMIN_EMAIL ]]; then v="upg-admin@example.test"
      elif [[ "${k}" == CC_INITIAL_ADMIN_USERNAME ]]; then v="upgadmin"
      elif [[ "${k}" =~ ADMIN_PASSWORD$ && "${k}" != POSTGRES_ADMIN_PASSWORD ]]; then v="Upg$(rnd 8)!x9"
      elif [[ "${v}" =~ ^(CHANGE|REPLACE) ]]; then v="$(rnd 24)"   # every template placeholder (CHANGE_ME…, CHANGE-IN-PRODUCTION, REPLACE_WITH…)
      fi
      line="${k}=${v}"
    fi
    printf '%s\n' "${line}"
  done < "$1"
}
mkdir -p "${W}/old" "${W}/new"
cp -r "${FROM}/deploy/." "${W}/old/"; cp -r "${TO}/deploy/." "${W}/new/"
rm -f "${W}/old/.env" "${W}/new/.env"; rm -rf "${W}/new/backups/postgres/auto"
make_env "${FROM}/deploy/.env.example" "${TAG_A}" > "${W}/old/.env"; chmod 600 "${W}/old/.env"
grep -q '^INITIAL_ADMIN_PASSWORD=' "${W}/old/.env" || printf 'INITIAL_ADMIN_EMAIL=upg-admin@example.test\nINITIAL_ADMIN_PASSWORD=Upg%s!x9\nCC_INITIAL_ADMIN_USERNAME=upgadmin\nCC_INITIAL_ADMIN_PASSWORD=Upg%s!x9\n' "$(rnd 8)" "$(rnd 8)" >> "${W}/old/.env"
# Safety: every FreeSWITCH folder must point into the fake tree, and ESL away from the real FreeSWITCH.
bad="$(grep -E '^FS_[A-Z_]*_DIR=.' "${W}/old/.env" | grep -vE "^FS_[A-Z_]*_DIR=${B}(/|$)" | cut -d= -f1 | tr '\n' ' ')"
[[ -z "${bad}" ]] || die "these folders would point outside ${B}: ${bad}(template changed? update make_env)"
grep -qE '^FS_ESL_HOST=127\.0\.0\.1$' "${W}/old/.env" || die "FS_ESL_HOST was not redirected away from the real FreeSWITCH"
sed -E "s#^([A-Z_]+_IMAGE)=omni/([a-z-]+):${TAG_A}\$#\\1=omni/\\2:${TAG_B}#" "${W}/old/.env" > "${W}/new/.env"; chmod 600 "${W}/new/.env"
cat > "${W}/override.yml" <<'EOF'
name: upgtest
networks:
  omni-net:
    ipam:
      config: !override
        - subnet: 172.31.251.0/24
volumes:
  enrs-platform-data:
    name: upgtest_enrs_platform_data
services:
  postgres:       { container_name: upg-postgres }
  redis:          { container_name: upg-redis }
  cc-backend:
    container_name: upg-cc-backend
    ports: !override ["127.0.0.1:14402:4000"]
  enrs-data-init: { container_name: upg-enrs-data-init }
  enrs-backend:
    container_name: upg-enrs-backend
    ports: !override ["127.0.0.1:14102:4100"]
  piper:
    container_name: upg-piper
    ports: !override ["127.0.0.1:15002:5000"]
EOF
cp "${W}/override.yml" "${W}/old/"; cp "${W}/override.yml" "${W}/new/"
grep -q '^  db-backup:' "${W}/old/docker-compose.yml" && printf '  db-backup: { container_name: upg-db-backup }\n' >> "${W}/old/override.yml"
grep -q '^  db-backup:' "${W}/new/docker-compose.yml" && { printf '  db-backup: { container_name: upg-db-backup }\n' >> "${W}/new/override.yml"; HASBACKUP=yes; } || HASBACKUP=no
dc() { docker compose -f docker-compose.yml -f override.yml "$@"; }
img_is() { local c="$1" t="$2" i; i="$(docker inspect -f '{{.Config.Image}}' "upg-${c}" 2>/dev/null)"; [[ "${i}" == *":${t}" ]] && pass "upg-${c} runs ${t}" || fail "upg-${c} runs '${i:-nothing}', expected tag ${t}"; }
mig() { psqlc "$1" "SELECT count(*) FROM schema_migrations" | grep -E '^[0-9]+$' || echo "?"; }
DBCC="$(grep -E '^CC_DB_NAME=' "${W}/old/.env" | cut -d= -f2 | sed 's/[[:space:]].*//')"; DBCC="${DBCC:-fs_cc}"
DBEN="$(grep -E '^ENRS_DB_NAME=' "${W}/old/.env" | cut -d= -f2 | sed 's/[[:space:]].*//')"; DBEN="${DBEN:-fs_enrs}"

# ── T1 ───────────────────────────────────────────────────────────────────────
echo "== T1 release ${TAG_A}"
cd "${W}/old" || exit 2
dc up -d --no-build ${SVCS} >/dev/null 2>&1; sleep 20; dc up -d --no-build ${SVCS} >/dev/null 2>&1   # first-init restart of postgres (guide)
for c in cc-backend enrs-backend; do wait_h "upg-${c}" && pass "${TAG_A} ${c} healthy" || { fail "${TAG_A} ${c} $(health "upg-${c}")"; docker logs --tail 20 "upg-${c}" 2>&1 | sed 's/^/   /'; }; done
M1CC="$(mig "${DBCC}")"; M1EN="$(mig "${DBEN}")"; echo "   database updates applied: ${DBCC}=${M1CC} ${DBEN}=${M1EN}"
psqlc "${DBCC}" "INSERT INTO queues (name, display_name) VALUES ('UpgKeep','Upgrade keep')" | grep -q INSERT && pass "test queue saved" || fail "could not save test queue"

# ── T2 ───────────────────────────────────────────────────────────────────────
echo "== T2 release ${TAG_B} with the same .env"
cd "${W}/new" || exit 2
dc up -d --no-build ${SVCS} >"${W}/up-new.log" 2>&1 || { fail "starting ${TAG_B} failed"; tail -5 "${W}/up-new.log" | sed 's/^/   /'; }
for c in cc-backend enrs-backend; do img_is "${c}" "${TAG_B}"; done
for c in cc-backend enrs-backend; do wait_h "upg-${c}" && pass "${TAG_B} ${c} healthy" || { fail "${TAG_B} ${c} $(health "upg-${c}")"; docker logs --tail 30 "upg-${c}" 2>&1 | sed 's/^/   /'; }; done
for c in cc-backend enrs-backend; do n="$(docker inspect -f '{{.RestartCount}}' "upg-${c}" 2>/dev/null)"; [[ "${n}" == 0 ]] && pass "${c} 0 restarts" || fail "${c} restarts=${n}"; done
M2CC="$(mig "${DBCC}")"; M2EN="$(mig "${DBEN}")"; echo "   database updates applied: ${DBCC}=${M2CC} ${DBEN}=${M2EN}"
[[ "${M2CC}" =~ ^[0-9]+$ && "${M1CC}" =~ ^[0-9]+$ && ${M2CC} -ge ${M1CC} ]] && pass "${DBCC} updates kept/added (${M1CC} -> ${M2CC})" || fail "${DBCC} updates ${M1CC} -> ${M2CC}"
[[ "${M2EN}" =~ ^[0-9]+$ && "${M1EN}" =~ ^[0-9]+$ && ${M2EN} -ge ${M1EN} ]] && pass "${DBEN} updates kept/added (${M1EN} -> ${M2EN})" || fail "${DBEN} updates ${M1EN} -> ${M2EN}"
[[ "$(psqlc "${DBCC}" "SELECT count(*) FROM queues WHERE name='UpgKeep'")" == 1 ]] && pass "test queue still there" || fail "test queue lost"
psqlc "${DBCC}" "INSERT INTO queues (name, display_name) VALUES ('UpgPost','Made after upgrade')" | grep -q INSERT || fail "could not save the after-upgrade marker"
docker exec upg-cc-backend wget -qO- -T 5 http://piper:5000/health >/dev/null 2>&1 && pass "cc-backend reaches the voice service" || echo "   (cc-backend -> piper not checked: not reachable or not used by ${TAG_B})"

# ── T3 rollback ──────────────────────────────────────────────────────────────
if [[ "${HASBACKUP}" == yes ]]; then
  echo "== T3 roll back to ${TAG_A} from the automatic backup"
  fcc="$(ls -1 backups/postgres/auto/*-"${DBCC}".dump 2>/dev/null | head -1)"; fen="$(ls -1 backups/postgres/auto/*-"${DBEN}".dump 2>/dev/null | head -1)"
  if [[ -n "${fcc}" && -n "${fen}" ]]; then
    pass "pre-start backups of both databases exist"
    CCU="$(grep -E '^CC_DB_USER=' .env | cut -d= -f2 | sed 's/[[:space:]].*//')"; ENU="$(grep -E '^ENRS_DB_USER=' .env | cut -d= -f2 | sed 's/[[:space:]].*//')"
    dc stop cc-backend enrs-backend >/dev/null 2>&1
    for pair in "${DBCC}:${CCU}:${fcc}" "${DBEN}:${ENU}:${fen}"; do
      db="${pair%%:*}"; rest="${pair#*:}"; user="${rest%%:*}"; file="${rest#*:}"
      dc exec -T postgres psql -U postgres -q -c "DROP DATABASE ${db} WITH (FORCE);" -c "CREATE DATABASE ${db} OWNER ${user};" >/dev/null 2>&1
      dc exec -T postgres pg_restore -U postgres -d "${db}" --no-owner --role="${user}" < "${file}" >"${W}/restore-${db}.log" 2>&1
      # BACKUP_GUIDE: the only expected errors are the two default-privilege lines (set again just below).
      other="$(grep -E '^pg_restore: error' "${W}/restore-${db}.log" | grep -vc 'permission denied to change default privileges')"
      [[ "${other}" == 0 ]] && pass "${db} restored (only the 2 expected default-privilege notes)" \
        || { fail "restore of ${db}: ${other} unexpected error(s)"; grep -E '^pg_restore: error' "${W}/restore-${db}.log" | head -3 | sed 's/^/   /'; }
      dc exec -T postgres psql -U postgres -q -d "${db}" -c "ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO ${user}; ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON SEQUENCES TO ${user};" >/dev/null 2>&1
    done
    [[ "$(mig "${DBCC}")" == "${M1CC}" ]] && pass "restored ${DBCC} is the pre-upgrade state (${M1CC} updates)" || fail "restored ${DBCC} has $(mig "${DBCC}") updates, expected ${M1CC}"
    [[ "$(mig "${DBEN}")" == "${M1EN}" ]] && pass "restored ${DBEN} is the pre-upgrade state (${M1EN} updates)" || fail "restored ${DBEN} has $(mig "${DBEN}") updates, expected ${M1EN}"
    [[ "$(psqlc "${DBCC}" "SELECT count(*) FROM queues WHERE name='UpgPost'")" == 0 ]] && pass "data made after the upgrade is gone (real restore)" || fail "after-upgrade marker still there: the restore did not replace the data"
    cd "${W}/old" || exit 2
    dc up -d --no-build ${SVCS} >"${W}/up-old.log" 2>&1 || { fail "starting ${TAG_A} again failed"; tail -5 "${W}/up-old.log" | sed 's/^/   /'; }
    for c in cc-backend enrs-backend; do img_is "${c}" "${TAG_A}"; done
    for c in cc-backend enrs-backend; do wait_h "upg-${c}" && pass "${TAG_A} ${c} healthy again on the restored data" || fail "rollback ${c} $(health "upg-${c}")"; done
    [[ "$(psqlc "${DBCC}" "SELECT count(*) FROM queues WHERE name='UpgKeep'")" == 1 ]] && pass "test queue present after rollback" || fail "test queue missing after rollback"
  else
    fail "release ${TAG_B} has the backup step but no dumps were made"
  fi
else
  echo "== T3 skipped: release ${TAG_B} has no automatic pre-start backup"
fi

echo "SUMMARY: ${P} PASS / ${F} FAIL"
[[ ${F} -eq 0 ]]
