#!/usr/bin/env bash
# prepare-freeswitch.sh
# Apply Omni Platform integration settings to FreeSWITCH configuration.
#
# What this script does:
#   1. Updates event_socket.conf.xml with FS_ESL_PASSWORD from .env
#   2. Writes FS_INTERNAL_KEY and ENRS_API_URL into vars.xml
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

# The whole .env must be plain NAME=value lines (one line per name, no
# multi-line or half-quoted values, plain ASCII), so docker compose and this
# script read the same values. Every problem is listed; the script stops below,
# before anything is written.
ENV_LINT_BAD=0
if ! LINT_PROBLEM="$(dotenv_lint_problem "${ENV_FILE}")"; then
  ENV_LINT_BAD=1
  while IFS= read -r LINT_LINE; do
    [[ -n "${LINT_LINE}" ]] && echo -e "${RED}  ERROR${NC} ${LINT_LINE}" >&2
  done <<< "${LINT_PROBLEM}"
fi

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

write_var() {
  local FILE="$1" NAME="$2" VALUE="$3"
  local ESCAPED_VALUE
  ESCAPED_VALUE=$(printf '%s\n' "${VALUE}" | sed 's/[[\.*^$()+?{|]/\\&/g')

  if grep -q "\"${NAME}\"" "${FILE}" 2>/dev/null; then
    # Update existing data= attribute
    sed -i "s|name=\"${NAME}\" data=\"[^\"]*\"|name=\"${NAME}\" data=\"${ESCAPED_VALUE}\"|g" "${FILE}"
    success "Updated: \$\${${NAME}}"
  else
    # Append before </include>
    sed -i "s|</include>|  <X-PRE-PROCESS cmd=\"set\" data=\"${NAME}=${ESCAPED_VALUE}\"/>\n</include>|" "${FILE}"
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
