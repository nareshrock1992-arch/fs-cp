#!/usr/bin/env bash
# prepare-freeswitch.sh
# Apply Omni Platform integration settings to FreeSWITCH configuration.
#
# What this script does:
#   0. Checks .env and asks docker compose (`docker compose config`, starts
#      nothing) which ESL password, INTERNAL_API_KEY and ENRS_API_URL it gives
#      cc-backend / enrs-backend. They must be equal to the .env values, or
#      nothing is written (needs Docker with the compose plugin).
#   1. Updates event_socket.conf.xml with that ESL password (FS_ESL_PASSWORD)
#   2. Writes that key (FS_INTERNAL_KEY) and ENRS_API_URL into vars.xml
#   3. Reloads FreeSWITCH config if the process is running
#
# All edits are backed up before modification (.bak.YYYYMMDDHHMMSS suffix).
#
# Usage (from repo root):
#   sudo bash deploy/scripts/prepare-freeswitch.sh
#
# Run BEFORE: docker compose up -d
# Re-run after changing FS_ESL_PASSWORD or INTERNAL_API_KEY in .env.

set -euo pipefail

# ---------------------------------------------------------------------------
# Colors
# ---------------------------------------------------------------------------
RED='\033[0;31m'; GREEN='\033[0;32m'; YELLOW='\033[1;33m'
BLUE='\033[0;34m'; BOLD='\033[1m'; NC='\033[0m'

info()    { echo -e "${BLUE}  INFO${NC}  $1"; }
success() { echo -e "${GREEN}  OK  ${NC}  $1"; }
warn()    { echo -e "${YELLOW}  WARN${NC}  $1"; }
die()     { echo -e "${RED}  ERROR${NC} $1" >&2; exit 1; }
step()    { echo -e "\n${BOLD}==> $1${NC}"; }

# ---------------------------------------------------------------------------
# Must run as root
# ---------------------------------------------------------------------------
[[ "${EUID}" -eq 0 ]] || die "This script must be run as root.\n       Run: sudo bash $0"

# ---------------------------------------------------------------------------
# Locate .env
# ---------------------------------------------------------------------------
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DEPLOY_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
ENV_FILE="${DEPLOY_DIR}/.env"

[[ -f "${ENV_FILE}" ]] || die "${ENV_FILE} not found."

# shellcheck source=lib/esl-password.sh
source "${SCRIPT_DIR}/lib/esl-password.sh"

# Read a value from .env the way docker compose does (last line wins, trailing CR,
# " #comment" and one pair of outer quotes removed; see dotenv_value in
# lib/esl-password.sh). A name set twice is refused below.
parse_var() {
  dotenv_value "${ENV_FILE}" "${1}"
}

# Names set in the shell that runs this script (before they are overwritten
# below): docker compose would give the containers the shell value, while this
# script writes the .env value. Only "set or not" is kept, never the value.
SHELL_SET_NAMES=()
[[ -n "${FS_ESL_PASSWORD+yes}" ]]  && SHELL_SET_NAMES+=(FS_ESL_PASSWORD)
[[ -n "${INTERNAL_API_KEY+yes}" ]] && SHELL_SET_NAMES+=(INTERNAL_API_KEY)
[[ -n "${ENRS_API_URL+yes}" ]]     && SHELL_SET_NAMES+=(ENRS_API_URL)

# Docker is the source of truth: ask docker compose which ESL password,
# INTERNAL_API_KEY and ENRS_API_URL it gives the backends. Asked NOW, before
# this script sets FS_ESL_PASSWORD ... of its own (an exported shell variable
# would otherwise be replaced by the .env value). `docker compose config`
# starts no container. Its output stays in memory (never printed, never in a
# file, never on a command line); its stderr is not shown (warnings can echo
# text that follows a $ in a value).
COMPOSE=""
if docker compose version &>/dev/null; then COMPOSE="docker compose"
elif docker-compose version &>/dev/null; then COMPOSE="docker-compose"; fi
CFG_JSON=""; CFG_RC=1
if [[ -n "${COMPOSE}" ]]; then
  CFG_JSON="$(cd "${DEPLOY_DIR}" && ${COMPOSE} config --format json 2>/dev/null)" && CFG_RC=0 || CFG_RC=$?
fi

FS_CONF_DIR=$(parse_var FS_CONF_DIR)
FS_ESL_PASSWORD=$(parse_var FS_ESL_PASSWORD)
INTERNAL_API_KEY=$(parse_var INTERNAL_API_KEY)
ENRS_API_URL=$(parse_var ENRS_API_URL)

# ---------------------------------------------------------------------------
# Validate — reject placeholders
# ---------------------------------------------------------------------------
step "Validating .env"

for SHELL_NAME in "${SHELL_SET_NAMES[@]}"; do
  warn "${SHELL_NAME} is set in your shell environment — this script writes the value from .env, but docker compose would give the containers the shell value"
  warn "  Run: unset ${SHELL_NAME}   before docker compose up"
done

# The whole .env must be plain NAME=value lines (one line per name, quotes
# closed on the same line, no backslash in quotes ...), so docker compose and
# this script read the same lines (dotenv_lint in lib/esl-password.sh). Every
# ERROR is listed; the script stops below, before anything is written. A WARN
# (for example spaces without quotes in a display name) does not stop it.
ENV_LINT_BAD=0
LINT_OUT="$(dotenv_lint "${ENV_FILE}")" || ENV_LINT_BAD=1
while IFS= read -r LINT_LINE; do
  case "${LINT_LINE}" in
    "ERROR "*) echo -e "${RED}  ERROR${NC} ${LINT_LINE#ERROR }" >&2 ;;
    "WARN "*)  warn "${LINT_LINE#WARN }" ;;
  esac
done <<< "${LINT_OUT}"

# Each name only once, as a plain NAME=value line: docker compose silently uses
# the LAST line (and also reads "export NAME=", " NAME = v", "NAME: v"), so two
# lines could mean FreeSWITCH and the backends get different values.
if ! DUP_PROBLEM="$(dotenv_duplicate_problem "${ENV_FILE}" FS_CONF_DIR FS_ESL_PASSWORD INTERNAL_API_KEY ENRS_API_URL)"; then
  die "${DUP_PROBLEM}\n       Fix those lines in ${ENV_FILE} (one plain NAME=value line per name), then run this script again."
fi
# FS_CONF_DIR is also used by docker compose (volumes): a $ would make compose
# use a different folder than this script. (FS_ESL_PASSWORD, INTERNAL_API_KEY
# and ENRS_API_URL refuse $ ` and backslash in their own checks below.)
if ! INTERP_PROBLEM="$(dotenv_interpolation_problem "${ENV_FILE}" FS_CONF_DIR)"; then
  die "${INTERP_PROBLEM}\n       Fix it in ${ENV_FILE}, then run this script again."
fi

[[ -n "${FS_CONF_DIR}" ]]     || die "FS_CONF_DIR is not set in ${ENV_FILE}"
[[ -n "${FS_ESL_PASSWORD}" ]] || die "FS_ESL_PASSWORD is not set in ${ENV_FILE}"
[[ -n "${INTERNAL_API_KEY}" ]] || die "INTERNAL_API_KEY is not set in ${ENV_FILE}"
[[ -n "${ENRS_API_URL}" ]]    || die "ENRS_API_URL is not set in ${ENV_FILE}"

# ESL password: no placeholder, not ClueCon, 16+ characters, safe characters
# only (rules in lib/esl-password.sh). Unsafe characters are refused, not escaped.
if ! ESL_PROBLEM="$(esl_password_problem "${FS_ESL_PASSWORD}")"; then
  die "${ESL_PROBLEM}\n       Put it in ${ENV_FILE} as FS_ESL_PASSWORD=..., then run this script again."
fi
[[ "${INTERNAL_API_KEY}" != "REPLACE_WITH_RANDOM_HEX_32" ]] \
  || die "INTERNAL_API_KEY is still a placeholder.\n       Generate: openssl rand -hex 32"
# INTERNAL_API_KEY and ENRS_API_URL go into vars.xml as XML attributes: refuse
# quotes, < > & and whitespace (plain message, the value is never printed).
if ! VARS_PROBLEM="$(vars_xml_value_problem INTERNAL_API_KEY "${INTERNAL_API_KEY}" "Generate one with: openssl rand -hex 32")"; then
  die "${VARS_PROBLEM}\n       Fix it in ${ENV_FILE}, then run this script again."
fi
if ! VARS_PROBLEM="$(vars_xml_value_problem ENRS_API_URL "${ENRS_API_URL}" "Use a plain URL such as http://127.0.0.1:4100")"; then
  die "${VARS_PROBLEM}\n       Fix it in ${ENV_FILE}, then run this script again."
fi
# Stop here, before any value is shown or written: with a wrong .env line a
# value can hold text of another setting (for example a password).
[[ "${ENV_LINT_BAD}" -eq 0 ]] \
  || die "${ENV_FILE} has lines docker compose may read differently (listed above). Nothing was changed.\n       Fix those lines, then run this script again."

# What docker compose gives the backends must be exactly what this script
# read from .env: the two ESL passwords (cc-backend, enrs-backend), the
# internal key and the FS-ENRS URL. Any difference (a .env spelling compose
# reads differently, a value set in the shell, an edited docker-compose.yml)
# stops the script before anything is written. Compared in memory; no value
# is ever printed.
COMPOSE_FIX="Nothing was changed. Check it with: cd ${DEPLOY_DIR} && docker compose config -q"
[[ -n "${COMPOSE}" ]] \
  || die "docker compose is not available, so this script cannot check which ESL password, INTERNAL_API_KEY and ENRS_API_URL the backends get. Nothing was changed.\n       Install Docker with the compose plugin (see DEPLOYMENT_GUIDE.md), then run this script again."
[[ ${CFG_RC} -eq 0 && -n "${CFG_JSON}" ]] \
  || die "'docker compose config' failed in ${DEPLOY_DIR}, so this script cannot check which ESL password, INTERNAL_API_KEY and ENRS_API_URL the backends get (its messages are not shown: they can contain parts of .env values).\n       ${COMPOSE_FIX}"
compose_value() {  # VAR SERVICE KEY — sets VAR to the compose value (in memory)
  local _v
  _v="$(printf '%s\n' "${CFG_JSON}" | compose_env_value "${2}" "${3}")" \
    || die "docker compose does not pass ${3} to ${2} (docker-compose.yml was changed?), so this script cannot check it.\n       ${COMPOSE_FIX}"
  [[ -n "${_v}" ]] \
    || die "docker compose gives ${2} an empty ${3}. Nothing was changed.\n       Set it in ${ENV_FILE}, then run this script again."
  printf -v "${1}" '%s' "${_v}"
}
compose_value C_CC_ESL   cc-backend   FS_ESL_PASSWORD
compose_value C_ENRS_ESL enrs-backend ESL_PASSWORD
compose_value C_KEY      enrs-backend INTERNAL_API_KEY
compose_value C_URL      enrs-backend ENRS_API_URL
CFG_JSON=""
[[ "${C_CC_ESL}" == "${C_ENRS_ESL}" ]] \
  || die "docker compose gives cc-backend (FS_ESL_PASSWORD) and enrs-backend (ESL_PASSWORD) different ESL passwords (docker-compose.yml was changed?). FreeSWITCH can have only one.\n       ${COMPOSE_FIX}"
compose_same() {  # NAME ENV_VALUE COMPOSE_VALUE
  [[ "${2}" == "${3}" ]] && return 0
  die "docker compose gives the backends a different ${1} than this script reads from ${ENV_FILE} ($(dotenv_line_hint "${ENV_FILE}" "${1}")). Values are not shown. Nothing was changed.\n       Usual causes: ${1} is also set in the shell that runs docker compose (run: unset ${1}), or that .env line is written in a way docker compose reads differently.\n       Write it as one plain ${1}=value line, then run this script again."
}
compose_same FS_ESL_PASSWORD  "${FS_ESL_PASSWORD}"  "${C_CC_ESL}"
compose_same INTERNAL_API_KEY "${INTERNAL_API_KEY}" "${C_KEY}"
compose_same ENRS_API_URL     "${ENRS_API_URL}"     "${C_URL}"
# From here on the values written are the ones docker compose gives the
# backends (equal to the .env values, checked above).
FS_ESL_PASSWORD="${C_CC_ESL}"; INTERNAL_API_KEY="${C_KEY}"; ENRS_API_URL="${C_URL}"
unset C_CC_ESL C_ENRS_ESL C_KEY C_URL
success "docker compose gives cc-backend and enrs-backend the same ESL password, INTERNAL_API_KEY and ENRS_API_URL as ${ENV_FILE}"

[[ -d "${FS_CONF_DIR}" ]] \
  || die "FS_CONF_DIR does not exist: ${FS_CONF_DIR}\n       Run prepare-directories.sh first."

success "FS_CONF_DIR:      ${FS_CONF_DIR}"
success "FS_ESL_PASSWORD:  (set, ${#FS_ESL_PASSWORD} chars)"
success "INTERNAL_API_KEY: (set, ${#INTERNAL_API_KEY} chars)"
success "ENRS_API_URL:     ${ENRS_API_URL}"

# ---------------------------------------------------------------------------
# 1. event_socket.conf.xml — ESL password
# ---------------------------------------------------------------------------
step "event_socket.conf.xml — ESL password"

ESL_CONF="${FS_CONF_DIR}/autoload_configs/event_socket.conf.xml"
AUTOLOAD_DIR="$(dirname "${ESL_CONF}")"

if [[ ! -f "${ESL_CONF}" ]]; then
  warn "${ESL_CONF} not found — creating minimal config"
  mkdir -p "${AUTOLOAD_DIR}"
  esl_render_minimal_conf "${FS_ESL_PASSWORD}" > "${ESL_CONF}"
  success "Created: ${ESL_CONF}"
else
  BACKUP="${ESL_CONF}.bak.$(date +%Y%m%d%H%M%S)"
  cp "${ESL_CONF}" "${BACKUP}"
  info "Backup: ${BACKUP}"

  if esl_set_password_in_conf "${ESL_CONF}" "${FS_ESL_PASSWORD}"; then
    success "Updated ESL password in ${ESL_CONF}"
  else
    warn "Could not find <param name=\"password\"> — edit manually:"
    warn "  ${ESL_CONF}"
    warn "  Add <param name=\"password\" value=\"...\"/> with the FS_ESL_PASSWORD value from ${ENV_FILE}"
  fi
fi

# Verify listen-ip (message only; this script never changes listen-ip or the ACL)
LISTEN_IP=$(grep 'name="listen-ip"' "${ESL_CONF}" 2>/dev/null | grep -o 'value="[^"]*"' | cut -d'"' -f2 || echo "unset")
info "listen-ip is: ${LISTEN_IP}"
if [[ "${LISTEN_IP}" == "127.0.0.1" ]]; then
  success "listen-ip 127.0.0.1 is right when the backends run on this same host (pm2)"
  info "Backends in Docker containers cannot reach 127.0.0.1 — see deploy/TROUBLESHOOTING.md (ESL from Docker)"
elif [[ "${LISTEN_IP}" == "0.0.0.0" || "${LISTEN_IP}" == "::" ]]; then
  warn "listen-ip ${LISTEN_IP} listens on every network card of this server"
  warn "Allow only this host and the Docker network with the esl_clients ACL, and block port 8021 in the firewall"
  warn "  — see deploy/TROUBLESHOOTING.md (ESL from Docker)"
else
  warn "listen-ip is '${LISTEN_IP}' — Docker containers connect via host.docker.internal:8021"
  warn "Allow the Docker network (172.30.0.0/24) with the esl_clients ACL and the firewall — see deploy/TROUBLESHOOTING.md (ESL from Docker)"
fi

# ---------------------------------------------------------------------------
# 2. vars.xml — FS_INTERNAL_KEY and ENRS_API_URL
# ---------------------------------------------------------------------------
step "vars.xml — Lua integration variables"

VARS_XML="${FS_CONF_DIR}/vars.xml"
[[ -f "${VARS_XML}" ]] || die "${VARS_XML} not found.\n       Is FreeSWITCH installed at ${FS_CONF_DIR}?"

BACKUP="${VARS_XML}.bak.$(date +%Y%m%d%H%M%S)"
cp "${VARS_XML}" "${BACKUP}"
info "Backup: ${BACKUP}"

# write_var FILE NAME VALUE
# Same edit as before (the old sed lines), done in bash so the value (the
# internal key) never appears on a command line (`ps`, /proc/*/cmdline):
#   - a line with name="NAME" data="..."  -> every such data value replaced
#   - otherwise: a <X-PRE-PROCESS cmd="set" data="NAME=VALUE"/> line is added
#     before </include>
# The file keeps its owner and mode (content rewritten in place).
write_var() {
  local FILE="$1" NAME="$2" VALUE="$3"
  local mode tmp line nl out pre after key
  key="name=\"${NAME}\" data=\""
  if grep -q "\"${NAME}\"" "${FILE}" 2>/dev/null; then mode=update; else mode=append; fi
  tmp="$(mktemp "${FILE}.tmp.XXXXXX")"
  while true; do
    if IFS= read -r line; then nl=$'\n'; elif [[ -n "${line}" ]]; then nl=""; else break; fi
    if [[ "${mode}" == update ]]; then
      out=""
      while [[ "${line}" == *"${key}"* ]]; do
        pre="${line%%"${key}"*}"; after="${line#*"${key}"}"
        [[ "${after}" == *'"'* ]] || break
        out+="${pre}${key}${VALUE}\""; line="${after#*\"}"
      done
      line="${out}${line}"
    elif [[ "${line}" == *'</include>'* ]]; then
      pre="${line%%"</include>"*}"; after="${line#*"</include>"}"
      line="${pre}  <X-PRE-PROCESS cmd=\"set\" data=\"${NAME}=${VALUE}\"/>"$'\n'"</include>${after}"
    fi
    printf '%s%s' "${line}" "${nl}"
    [[ -n "${nl}" ]] || break
  done < "${FILE}" > "${tmp}"
  cat "${tmp}" > "${FILE}"
  rm -f "${tmp}"
  if [[ "${mode}" == update ]]; then
    success "Updated: \$\${${NAME}}"
  else
    success "Added:   \$\${${NAME}}"
  fi
}

write_var "${VARS_XML}" "FS_INTERNAL_KEY" "${INTERNAL_API_KEY}"
write_var "${VARS_XML}" "ENRS_API_URL"    "${ENRS_API_URL}"

# ---------------------------------------------------------------------------
# 3. Reload FreeSWITCH
# ---------------------------------------------------------------------------
step "FreeSWITCH reload"

FS_CLI_OUT=""
FS_CLI_RC=1
if command -v fs_cli &>/dev/null; then
  FS_CLI_OUT="$(fs_cli -x "status" 2>&1)" && FS_CLI_RC=0 || FS_CLI_RC=$?
fi

if [[ ${FS_CLI_RC} -eq 0 ]]; then
  info "FreeSWITCH is running — reloading configuration"
  fs_cli -x "reloadxml"            2>&1 | grep -v "^$" | sed 's/^/    /' || true
  fs_cli -x "reload mod_event_socket" 2>&1 | grep -v "^$" | sed 's/^/    /' || true
  success "Configuration reloaded"

  info "Verifying Lua variables:"
  # stdout = the value, stderr = fs_cli errors (kept apart so an error message
  # is never mistaken for a value).
  FS_CLI_ERR="$(mktemp)"
  KEY_CHECK=$(fs_cli -x "global_getvar FS_INTERNAL_KEY" 2>>"${FS_CLI_ERR}" | head -1 || true)
  URL_CHECK=$(fs_cli -x "global_getvar ENRS_API_URL"    2>>"${FS_CLI_ERR}" | head -1 || true)
  FS_CLI_ERRTEXT="$(cat "${FS_CLI_ERR}")"; rm -f "${FS_CLI_ERR}"
  if fs_cli_login_failed "${FS_CLI_ERRTEXT}${KEY_CHECK}${URL_CHECK}"; then
    # Expected right after a password change: mod_event_socket now uses the
    # new password, fs_cli still sends the old one.
    warn "${FS_CLI_LOGIN_HINT}"
    warn "FreeSWITCH now uses FS_ESL_PASSWORD from .env — put that one in the fs_cli config."
    info "Then check: fs_cli -x \"global_getvar FS_INTERNAL_KEY\" and fs_cli -x \"global_getvar ENRS_API_URL\""
  else
    [[ -n "${KEY_CHECK}" && "${KEY_CHECK}" != "REPLACE_WITH_RANDOM_HEX_32" ]] \
      && success "FS_INTERNAL_KEY is set" || warn "FS_INTERNAL_KEY not visible — may need FS restart"
    [[ -n "${URL_CHECK}" ]] \
      && success "ENRS_API_URL = ${URL_CHECK}" || warn "ENRS_API_URL not visible — may need FS restart"
  fi
  info "fs_cli has its own copy of the ESL password: keep /etc/fs_cli.conf (or ~/.fs_cli_conf) in step with FS_ESL_PASSWORD"
elif fs_cli_login_failed "${FS_CLI_OUT}"; then
  warn "${FS_CLI_LOGIN_HINT}"
  warn "Nothing was reloaded: FreeSWITCH still uses the password it had before this run."
  warn "Put that password in the fs_cli config and run this script again (it then reloads FreeSWITCH),"
  warn "then put the new FS_ESL_PASSWORD in the fs_cli config."
  warn "(The reload drops connected ESL clients for a moment — backends reconnect — but not calls.)"
else
  warn "FreeSWITCH is not running or fs_cli is unavailable"
  info "Configuration changes will take effect on next FreeSWITCH start"
fi

# ---------------------------------------------------------------------------
# Done
# ---------------------------------------------------------------------------
step "Done"
success "FreeSWITCH integration configured."
echo ""
info "After FreeSWITCH starts, verify with:"
info "  fs_cli -x \"global_getvar FS_INTERNAL_KEY\""
info "  fs_cli -x \"global_getvar ENRS_API_URL\""
echo ""
info "Next step:"
info "  bash deploy/scripts/generate-self-signed.sh"
