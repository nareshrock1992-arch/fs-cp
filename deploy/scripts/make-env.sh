#!/usr/bin/env bash
# =============================================================================
# make-env.sh — create deploy/.env for a NEW installation by asking plain questions.
#
# What it does
#   * Asks for the server address, time zone, admin logins and whether agents use
#     the browser phone. Every question has a sensible default (press Enter).
#   * Finds the FreeSWITCH folders on this server (package or /opt/freeswitch
#     install) and the user FreeSWITCH runs as (sets FS_GID for a non-root one).
#   * Generates every password and secret key (random, letters and digits only).
#   * Writes deploy/.env (mode 600) from deploy/.env.example, keeping its comments,
#     and deploy/FIRST-LOGIN.txt (mode 600) with the web addresses and admin logins.
#
# What it does NOT do
#   * It changes nothing outside the deploy folder. FreeSWITCH, Docker and the
#     database are not touched.
#   * It never overwrites an existing .env (use --force: the old one is kept as
#     .env.bak-<date>).
#
# Usage (from the deploy folder):
#   bash scripts/make-env.sh            # first install
#   bash scripts/make-env.sh --force    # start again (old .env is backed up)
# =============================================================================
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DEPLOY_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
ENV_FILE="${DEPLOY_DIR}/.env"
EXAMPLE="${DEPLOY_DIR}/.env.example"
LOGIN_FILE="${DEPLOY_DIR}/FIRST-LOGIN.txt"

RED='\033[0;31m'; GREEN='\033[0;32m'; YELLOW='\033[1;33m'; BOLD='\033[1m'; NC='\033[0m'
ok()   { echo -e "${GREEN}  OK  ${NC} $1"; }
warn() { echo -e "${YELLOW}  NOTE${NC} $1"; }
die()  { echo -e "${RED}  ERROR${NC} $1" >&2; exit 1; }
head1(){ echo -e "\n${BOLD}== $1${NC}"; }

FORCE=0
[[ "${1:-}" == "--force" ]] && FORCE=1

[[ -f "${EXAMPLE}" ]] || die "${EXAMPLE} not found. Run this from the release's deploy folder."
command -v openssl >/dev/null 2>&1 || die "openssl is not installed. Run: sudo apt-get install -y openssl"

if [[ -f "${ENV_FILE}" ]]; then
  if [[ ${FORCE} -eq 1 ]]; then
    BAK="${ENV_FILE}.bak-$(date +%Y%m%d-%H%M%S)"
    cp -p "${ENV_FILE}" "${BAK}"; chmod 600 "${BAK}"
    warn "Existing .env kept as ${BAK}"
  else
    die "${ENV_FILE} already exists. Nothing changed.\n       To create a new one (the old file is backed up): bash scripts/make-env.sh --force"
  fi
fi

# ── helpers ──────────────────────────────────────────────────────────────────
# ask "Question" "default" → answer in $REPLY_VALUE
ask() {
  local q="$1" def="${2:-}" a
  if [[ -n "${def}" ]]; then read -r -p "  ${q} [${def}]: " a || true; else read -r -p "  ${q}: " a || true; fi
  REPLY_VALUE="${a:-${def}}"
}
yesno() { # yesno "Question" "y|n"
  local a; while true; do ask "$1 (y/n)" "$2"; a="${REPLY_VALUE,,}"
    case "${a}" in y|yes) return 0;; n|no) return 1;; esac; echo "    Please answer y or n."; done
}
hex() { openssl rand -hex "$1"; }
# A password that meets both admin policies (upper, lower, digit, symbol) and
# is safe in .env (no $ # " ' \ or spaces).
admin_pw() { echo "Om-$(hex 6)-$(openssl rand -hex 3 | tr 'a-f' 'A-F')x"; }
safe_value() { [[ "$1" =~ ^[A-Za-z0-9._@%+=:,~/-]+$ ]]; }
strong_pw() { [[ ${#1} -ge 8 && "$1" =~ [A-Z] && "$1" =~ [a-z] && "$1" =~ [0-9] && "$1" =~ [^A-Za-z0-9] ]] && safe_value "$1"; }

declare -A V=()     # values to write
ORDER=()            # keep the order we set them in (for the summary)
set_v() { V["$1"]="$2"; ORDER+=("$1"); }

# ── 1. Server address ────────────────────────────────────────────────────────
head1 "1/7  Server address"
DETECTED_IP="$( { hostname -I 2>/dev/null || true; } | awk '{print $1}')"
while true; do
  ask "The server's IP address (agents' PCs must reach it)" "${DETECTED_IP}"
  [[ "${REPLY_VALUE}" =~ ^[0-9]{1,3}(\.[0-9]{1,3}){3}$ ]] && break
  echo "    That is not an IPv4 address like 192.168.1.50."
done
SERVER_IP="${REPLY_VALUE}"
echo "    Users will type this address in the browser. Use the IP, or a DNS name"
echo "    that points to this server (only if your network has one)."
while true; do
  ask "Address users type in the browser" "${SERVER_IP}"
  [[ "${REPLY_VALUE}" =~ ^[A-Za-z0-9.-]+$ ]] && break
  echo "    Use only letters, digits, dots and dashes (no http://, no port)."
done
SERVER_NAME="${REPLY_VALUE}"
set_v SERVER_IP "${SERVER_IP}"; set_v SERVER_NAME "${SERVER_NAME}"
set_v SIP_DOMAIN "${SERVER_IP}"

# ── 2. Time zone ─────────────────────────────────────────────────────────────
head1 "2/7  Business time zone (reports and dashboards use it)"
TZ_DEF="$(timedatectl show -p Timezone --value 2>/dev/null || cat /etc/timezone 2>/dev/null || echo UTC)"
while true; do
  ask "Time zone, for example Asia/Riyadh or Asia/Kolkata" "${TZ_DEF}"
  [[ -f "/usr/share/zoneinfo/${REPLY_VALUE}" && "${REPLY_VALUE}" =~ ^[A-Za-z_]+(/[A-Za-z0-9_+-]+)*$ ]] && break
  echo "    Unknown time zone. List them with: timedatectl list-timezones"
done
set_v BUSINESS_TIMEZONE "${REPLY_VALUE}"

# ── 3. FreeSWITCH on this server ─────────────────────────────────────────────
head1 "3/7  FreeSWITCH on this server"
# Ask FreeSWITCH for its folders (works for every install type); known layouts only
# when FreeSWITCH cannot be asked; otherwise ask the admin for the main folder.
# shellcheck source=lib/fs-dirs.sh
source "${SCRIPT_DIR}/lib/fs-dirs.sh"
fs_detect_dirs
if [[ -z "${FSD[conf]:-}" ]]; then
  die "FreeSWITCH did not answer and its folders are not in a known place.\n       Start FreeSWITCH (check: sudo fs_cli -x status) so this script can ask it, then run this script again."
fi
FS_LAYOUT="${FSD_HOW}"
set_v FS_BASE_DIR "${FSD[base]}"
set_v FS_CONF_DIR "${FSD[conf]}"
set_v FS_SCRIPT_DIR "${FSD[script]}"
set_v FS_SOUND_DIR "${FSD[sounds]}"
set_v FS_RECORDING_DIR "${FSD[recordings]}"
set_v FS_STORAGE_DIR "${FSD[storage]}"
set_v FS_DB_DIR "${FSD[db]}"
set_v FS_LOG_DIR "${FSD[log]}"
# FS_CERTS_DIR stays empty: prepare-webrtc.sh reads the SIP profile's own certificate folder.
set_v FS_CERTS_DIR ""
for k in FS_BASE_DIR FS_CONF_DIR FS_SCRIPT_DIR FS_SOUND_DIR FS_RECORDING_DIR FS_STORAGE_DIR FS_DB_DIR FS_LOG_DIR; do
  [[ "${V[$k]}" == /* ]] || die "FreeSWITCH gave no folder for ${k}. Check FreeSWITCH is running: fs_cli -x status"
done
set_v FS_DIALPLAN_DIR "${V[FS_CONF_DIR]}/dialplan"
set_v FS_DIRECTORY_DIR "${V[FS_CONF_DIR]}/directory"
set_v FS_SIP_PROFILE_DIR "${V[FS_CONF_DIR]}/sip_profiles"
ok "FreeSWITCH folders found (${FS_LAYOUT}):"
for k in FS_CONF_DIR FS_SCRIPT_DIR FS_SOUND_DIR FS_RECORDING_DIR FS_STORAGE_DIR FS_LOG_DIR; do
  printf "      %-17s %s\n" "${k}" "${V[$k]}"
done
yesno "Are these FreeSWITCH folders right?" "y" || die "Nothing written. Fix FreeSWITCH (or start it) and run this script again."
for d in FS_SCRIPT_DIR FS_SOUND_DIR FS_RECORDING_DIR FS_LOG_DIR; do
  [[ -d "${V[$d]}" ]] || warn "${d} folder ${V[$d]} does not exist yet (prepare-directories.sh will create it)."
done

FS_USER="$( { ps -o user= -C freeswitch 2>/dev/null || true; } | head -1 | tr -d ' ')"
if [[ -z "${FS_USER}" ]]; then
  warn "FreeSWITCH is not running, so its user is unknown."
  ask "User FreeSWITCH runs as (root or freeswitch)" "freeswitch"; FS_USER="${REPLY_VALUE}"
fi
FS_GID=""
if [[ "${FS_USER}" != "root" ]]; then
  FS_GID="$(id -g "${FS_USER}" 2>/dev/null || true)"
  [[ "${FS_GID}" =~ ^[0-9]+$ ]] || die "User '${FS_USER}' does not exist on this server. Check how FreeSWITCH runs: ps -o user= -C freeswitch"
  set_v FS_GID "${FS_GID}"
  # Plain "docker compose ..." then also uses the non-root override (enrs-backend joins that group).
  set_v COMPOSE_FILE "docker-compose.yml:docker-compose.fs-nonroot.yml"
  ok "FreeSWITCH runs as '${FS_USER}' (group id ${FS_GID}) → non-root mode (FS_GID set)."
else
  ok "FreeSWITCH runs as root → FS_GID stays empty."
fi
set_v FS_ESL_PASSWORD "$(hex 24)"

GW_LIST=""
if command -v fs_cli >/dev/null 2>&1; then GW_LIST="$( { fs_cli -x 'sofia status gateway' 2>/dev/null || true; } | awk 'NR>2 && $1 ~ /::/ {split($1,a,"::"); print a[2]}' | tr '\n' ' ')"; fi
[[ -n "${GW_LIST}" ]] && echo "    SIP trunks (gateways) FreeSWITCH knows: ${GW_LIST}"
ask "Name of the SIP trunk (gateway) used for outbound emergency calls" "${GW_LIST%% *}"
[[ -n "${REPLY_VALUE}" ]] || REPLY_VALUE="default"
safe_value "${REPLY_VALUE}" || die "Gateway name may only use letters, digits and . _ - characters."
set_v FS_DEFAULT_GATEWAY "${REPLY_VALUE}"

# ── 4. Browser phone ─────────────────────────────────────────────────────────
head1 "4/7  Browser phone (agents talk through Chrome/Edge with a headset)"
if yesno "Will agents use the browser phone?" "y"; then
  set_v TELEPHONY_MODE FREESWITCH_WEBRTC
  set_v SIP_RELAY_UPSTREAM_URL "wss://${SERVER_IP}:7443"
  set_v SIP_RELAY_CA_FILE "${V[FS_CONF_DIR]}/tls/omni-relay-ca.pem"
  ok "Browser phone ON. Later run: sudo bash scripts/prepare-webrtc.sh"
else
  set_v TELEPHONY_MODE EXTERNAL_PBX
  set_v SIP_RELAY_UPSTREAM_URL ""
  set_v SIP_RELAY_CA_FILE ""
  ok "Browser phone OFF (agents use desk phones)."
fi

# ── 5. Admin accounts ────────────────────────────────────────────────────────
head1 "5/7  First admin accounts (press Enter to let the script create strong passwords)"
ask "Contact Center admin user name" "admin"
[[ "${REPLY_VALUE}" =~ ^[A-Za-z0-9._-]{3,50}$ ]] || die "User name: 3-50 letters, digits, . _ -"
CC_USER="${REPLY_VALUE}"
while true; do
  ask "Contact Center admin password (Enter = generate)" ""
  CC_PW="${REPLY_VALUE:-$(admin_pw)}"; strong_pw "${CC_PW}" && break
  echo "    Needs 8+ characters with upper case, lower case, a digit and a symbol (. _ - @ % + = : , ~)."
done
while true; do
  ask "Emergency (ENRS) admin e-mail (used to sign in)" "admin@example.com"
  [[ "${REPLY_VALUE}" =~ ^[^[:space:]@\$\#\"\']+@[^[:space:]@\$\#\"\']+\.[A-Za-z]{2,}$ ]] && break
  echo "    That is not an e-mail address."
done
EN_MAIL="${REPLY_VALUE}"
while true; do
  ask "Emergency (ENRS) admin password (Enter = generate)" ""
  EN_PW="${REPLY_VALUE:-$(admin_pw)}"; strong_pw "${EN_PW}" && break
  echo "    Needs 8+ characters with upper case, lower case, a digit and a symbol (. _ - @ % + = : , ~)."
done
set_v CC_INITIAL_ADMIN_USERNAME "${CC_USER}"; set_v CC_INITIAL_ADMIN_PASSWORD "${CC_PW}"
set_v INITIAL_ADMIN_EMAIL "${EN_MAIL}";       set_v INITIAL_ADMIN_PASSWORD "${EN_PW}"

# ── 6. Images and secrets ────────────────────────────────────────────────────
head1 "6/7  Docker images and secret keys"
TAG="$(tr -d ' \r\n' < "${DEPLOY_DIR}/IMAGE_TAG" 2>/dev/null || true)"
[[ -n "${TAG}" ]] || { ask "Image version (from the release folder name list, e.g. 1.3.0)" ""; TAG="${REPLY_VALUE}"; }
[[ "${TAG}" =~ ^[A-Za-z0-9._-]+$ ]] || die "Image version looks wrong: '${TAG}'"
for k in CC_BACKEND CC_FRONTEND ENRS_BACKEND ENRS_FRONTEND NGINX PIPER; do
  n="$(echo "${k}" | tr 'A-Z_' 'a-z-')"; set_v "${k}_IMAGE" "omni/${n}:${TAG}"
done
set_v AGENT_IMAGE "omni/agent-desktop:${TAG}"
set_v POSTGRES_ADMIN_PASSWORD "$(hex 24)"; set_v CC_DB_PASSWORD "$(hex 24)"; set_v ENRS_DB_PASSWORD "$(hex 24)"
set_v REDIS_PASSWORD "$(hex 24)"
set_v CC_JWT_SECRET "$(hex 32)"; set_v JWT_ACCESS_SECRET "$(hex 32)"; set_v JWT_REFRESH_SECRET "$(hex 32)"
set_v INTERNAL_API_KEY "$(hex 32)"
set_v FS_PIPER_MODEL_DIR /opt/piper/models
ok "Images: omni/*:${TAG}. 9 secrets generated."

# ── 7. Write the files ───────────────────────────────────────────────────────
head1 "7/7  Writing .env"
TMP="$(mktemp "${DEPLOY_DIR}/.env.XXXXXX")"; chmod 600 "${TMP}"
cp "${EXAMPLE}" "${TMP}"
for k in "${!V[@]}"; do
  v="${V[$k]}"
  [[ -z "${v}" ]] || safe_value "${v}" || { rm -f "${TMP}"; die "Internal error: unsafe value for ${k}"; }
  awk -v k="${k}" -v v="${v}" '
    BEGIN { done = 0 }
    !done && ($0 ~ "^" k "=" || $0 ~ "^#" k "=") { print k "=" v; done = 1; next }
    { print }
    END { if (!done) print k "=" v }' "${TMP}" > "${TMP}.n" && cat "${TMP}.n" > "${TMP}" && rm -f "${TMP}.n"
done
mv "${TMP}" "${ENV_FILE}"; chmod 600 "${ENV_FILE}"
ok "Written: ${ENV_FILE} (only root and you can read it)"

umask 077
cat > "${LOGIN_FILE}" <<EOF
OMNI PLATFORM — FIRST LOGIN (keep private; delete this file after the first login)
Created: $(date)

Contact Center admin portal : https://${SERVER_NAME}/cc/
  user name                 : ${CC_USER}
  password                  : ${CC_PW}

Agent Desktop (for agents)  : https://${SERVER_NAME}/agent/

Emergency (ENRS) portal     : https://${SERVER_NAME}/enrs/
  e-mail                    : ${EN_MAIL}
  password                  : ${EN_PW}
EOF
chmod 600 "${LOGIN_FILE}"
ok "Admin logins saved in ${LOGIN_FILE} (only root and you can read it)"

if command -v docker >/dev/null 2>&1 && docker compose version >/dev/null 2>&1; then
  if (cd "${DEPLOY_DIR}" && docker compose config -q 2>/dev/null); then ok "docker compose accepts the new .env"; else warn "docker compose could not read the .env. Run: docker compose config -q"; fi
fi
echo -e "\n${GREEN}${BOLD}Done.${NC} Next step in the guide: prepare the folders (prepare-directories.sh)."
