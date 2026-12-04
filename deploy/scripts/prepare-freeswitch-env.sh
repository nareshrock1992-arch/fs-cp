#!/usr/bin/env bash
# =============================================================================
# prepare-freeswitch-env.sh — give FreeSWITCH the settings the ENRS call scripts need.
#
# The ENRS Lua scripts (ens_blast_trigger.lua, ens_playback_handler.lua,
# ers_conference_bridge.lua) read these from FreeSWITCH's OWN process environment
# (os.getenv), not from vars.xml:
#   FS_INTERNAL_KEY    = INTERNAL_API_KEY from .env (the key the ENRS backend checks)
#   ENRS_INTERNAL_API  = http://127.0.0.1:<ENRS_BACKEND_PORT>/api/v1/internal
#   PIPER_LUA_URL      = http://127.0.0.1:<PIPER_HOST_PORT>   (spoken prompts)
#   ENRS_REC_DIR       = <FS_RECORDING_DIR>/ens
#   ENRS_ERS_REC_DIR   = <FS_RECORDING_DIR>/ers
#
# It writes them as a systemd drop-in for the FreeSWITCH service:
#   /etc/systemd/system/<unit>.service.d/omni-enrs.conf   (root only, mode 600)
# An existing file is kept as omni-enrs.conf.bak-<date>. Then `systemctl daemon-reload`.
#
# It does NOT restart FreeSWITCH (that drops live calls). The new values apply at
# the next FreeSWITCH restart, which the guide does once, before go-live.
#
# Usage (from the deploy folder, as root):
#   sudo bash scripts/prepare-freeswitch-env.sh
# =============================================================================
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DEPLOY_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
ENV_FILE="${DEPLOY_DIR}/.env"

RED='\033[0;31m'; GREEN='\033[0;32m'; YELLOW='\033[1;33m'; NC='\033[0m'
ok()   { echo -e "${GREEN}  OK  ${NC} $1"; }
warn() { echo -e "${YELLOW}  NOTE${NC} $1"; }
die()  { echo -e "${RED}  ERROR${NC} $1" >&2; exit 1; }

[[ $(id -u) -eq 0 ]] || die "Run as root: sudo bash scripts/prepare-freeswitch-env.sh"
[[ -f "${ENV_FILE}" ]] || die "${ENV_FILE} not found. Create it first: bash scripts/make-env.sh"
command -v systemctl >/dev/null 2>&1 || die "systemd is required (systemctl not found)."

env_get() { grep -E "^$1=" "${ENV_FILE}" | tail -1 | cut -d= -f2- | sed -E 's/[[:space:]]+#.*$//; s/^"(.*)"$/\1/; s/^'"'"'(.*)'"'"'$/\1/'; }

KEY="$(env_get INTERNAL_API_KEY)"
ENRS_PORT="$(env_get ENRS_BACKEND_PORT)"; ENRS_PORT="${ENRS_PORT:-4100}"
PIPER_PORT="$(env_get PIPER_HOST_PORT)";  PIPER_PORT="${PIPER_PORT:-5001}"
REC="$(env_get FS_RECORDING_DIR)"

[[ -n "${KEY}" && "${KEY}" != REPLACE_WITH_RANDOM_HEX_32 ]] || die "INTERNAL_API_KEY is not set in .env."
[[ ${#KEY} -ge 32 ]] || die "INTERNAL_API_KEY in .env is shorter than 32 characters."
[[ -n "${REC}" ]] || die "FS_RECORDING_DIR is not set in .env."
# Values go inside Environment="..." lines: refuse characters systemd would treat specially.
for pair in "INTERNAL_API_KEY=${KEY}" "ENRS_BACKEND_PORT=${ENRS_PORT}" "PIPER_HOST_PORT=${PIPER_PORT}" "FS_RECORDING_DIR=${REC}"; do
  [[ "${pair#*=}" =~ ^[A-Za-z0-9._/:+=@,~-]+$ ]] || die "${pair%%=*} in .env contains a character that is not allowed here (\" \\ % \$ space)."
done
[[ "${ENRS_PORT}" =~ ^[0-9]+$ && "${PIPER_PORT}" =~ ^[0-9]+$ ]] || die "ENRS_BACKEND_PORT / PIPER_HOST_PORT must be numbers."

UNIT=""
for u in freeswitch.service freeswitch; do
  if systemctl cat "${u}" >/dev/null 2>&1; then UNIT="$(systemctl show -p Id --value "${u}")"; break; fi
done
[[ -n "${UNIT}" ]] || die "No systemd service named 'freeswitch' was found.\n       If FreeSWITCH is started another way, set these 5 variables in its environment by hand (see the guide)."
ok "FreeSWITCH service: ${UNIT}"

DIR="/etc/systemd/system/${UNIT}.d"
FILE="${DIR}/omni-enrs.conf"
install -d -m 755 "${DIR}"
if [[ -f "${FILE}" ]]; then
  BAK="${FILE}.bak-$(date +%Y%m%d-%H%M%S)"; cp -p "${FILE}" "${BAK}"; chmod 600 "${BAK}"
  warn "Previous file kept as ${BAK}"
fi
TMP="$(mktemp "${DIR}/.omni-enrs.XXXXXX")"; chmod 600 "${TMP}"
cat > "${TMP}" <<EOF
# Written by fs-cp deploy/scripts/prepare-freeswitch-env.sh on $(date -u +%FT%TZ).
# Settings for the ENRS Lua scripts (read with os.getenv). Root-only: holds a key.
[Service]
Environment="FS_INTERNAL_KEY=${KEY}"
Environment="ENRS_INTERNAL_API=http://127.0.0.1:${ENRS_PORT}/api/v1/internal"
Environment="PIPER_LUA_URL=http://127.0.0.1:${PIPER_PORT}"
Environment="ENRS_REC_DIR=${REC}/ens"
Environment="ENRS_ERS_REC_DIR=${REC}/ers"
EOF
mv "${TMP}" "${FILE}"; chmod 600 "${FILE}"
systemctl daemon-reload
ok "Written: ${FILE} (mode 600)"

# Prove systemd sees all five names (values are not printed: one is a key).
SEEN="$(systemctl show -p Environment --value "${UNIT}" | tr ' ' '\n' | cut -d= -f1 | grep -cE '^(FS_INTERNAL_KEY|ENRS_INTERNAL_API|PIPER_LUA_URL|ENRS_REC_DIR|ENRS_ERS_REC_DIR)$' || true)"
[[ "${SEEN}" -ge 5 ]] && ok "systemd sees all 5 settings for ${UNIT}" || die "systemd shows only ${SEEN} of 5 settings. Check ${FILE}."

if systemctl is-active --quiet "${UNIT}"; then
  warn "FreeSWITCH is running with its OLD settings. They apply after a restart:"
  echo "        sudo systemctl restart ${UNIT}      (drops any live call — do it before go-live)"
fi
