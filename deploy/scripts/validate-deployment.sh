#!/usr/bin/env bash
# validate-deployment.sh
# Comprehensive deployment validation — runs all runtime checks that require
# the live Docker/FreeSWITCH environment.
#
# Run from /opt/omni/deploy after post-install.sh completes:
#   bash scripts/validate-deployment.sh
#
# Produces a PASS/FAIL report for every item in the deployment checklist.

set -uo pipefail

RED='\033[0;31m'; GREEN='\033[0;32m'; YELLOW='\033[1;33m'
BLUE='\033[0;34m'; BOLD='\033[1m'; NC='\033[0m'

PASS=0; WARN=0; FAIL=0

pass() { echo -e "  ${GREEN}PASS${NC}  $1"; PASS=$((PASS+1)); }
warn() { echo -e "  ${YELLOW}WARN${NC}  $1"; WARN=$((WARN+1)); }
fail() { echo -e "  ${RED}FAIL${NC}  $1"; FAIL=$((FAIL+1)); }
step() { echo -e "\n${BOLD}[ $1 ]${NC}"; }
info() { echo -e "  ${BLUE}    ${NC}  $1"; }

print_summary() {
  echo ""
  echo -e "${BOLD}══════════════════════════════════════════════════════════${NC}"
  echo -e "${BOLD}   Summary${NC}"
  echo -e "${BOLD}══════════════════════════════════════════════════════════${NC}"
  echo -e "  ${GREEN}PASS${NC}  ${PASS}"
  echo -e "  ${YELLOW}WARN${NC}  ${WARN}"
  echo -e "  ${RED}FAIL${NC}  ${FAIL}"
  echo ""

  if [[ ${FAIL} -gt 0 ]]; then
    echo -e "  ${RED}${BOLD}RESULT: FAILED — address FAIL items before going live${NC}"
    exit 1
  elif [[ ${WARN} -gt 0 ]]; then
    echo -e "  ${YELLOW}${BOLD}RESULT: WARNINGS — review WARN items${NC}"
  else
    echo -e "  ${GREEN}${BOLD}RESULT: ALL VALIDATION CHECKS PASSED${NC}"
  fi
  echo ""
}

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DEPLOY_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
ENV_FILE="${DEPLOY_DIR}/.env"
cd "${DEPLOY_DIR}"

[[ -f "${ENV_FILE}" ]] || { echo "ERROR: ${ENV_FILE} not found"; exit 1; }

# shellcheck source=lib/esl-password.sh
source "${SCRIPT_DIR}/lib/esl-password.sh"

# Read a value from .env the way docker compose does (last line wins, trailing
# CR, " #comment" and one pair of outer quotes removed; see dotenv_value in
# lib/esl-password.sh). A name set twice is a FAIL in section 1.
parse_var() {
  dotenv_value "${ENV_FILE}" "${1}"
}

# Remember (before it is overwritten below) whether FS_ESL_PASSWORD is set in
# the shell that runs this check: docker compose would use that value instead
# of the one in .env. Only "set or not" is kept, never the value.
SHELL_ESL_PASSWORD_SET="${FS_ESL_PASSWORD+yes}"
SHELL_INTERNAL_API_KEY_SET="${INTERNAL_API_KEY+yes}"
SHELL_ENRS_API_URL_SET="${ENRS_API_URL+yes}"

# What docker compose resolves for the backends (compared in section 2b) is
# read NOW, before this script sets FS_ESL_PASSWORD, INTERNAL_API_KEY, ... of
# its own: an exported shell variable would otherwise be overwritten with the
# .env value and compose would never see the shell value. `docker compose
# config` starts no container. The output stays in memory (never printed or
# written to a file); stderr is not shown (warnings can echo text after a $).
COMPOSE="docker compose"
${COMPOSE} version &>/dev/null || COMPOSE="docker-compose"
COMPOSE_OK=0; ${COMPOSE} version &>/dev/null && COMPOSE_OK=1
CFG_JSON=""; CFG_RC=1; CFG_WARN_N=0
if [[ ${COMPOSE_OK} -eq 1 ]]; then
  CFG_JSON="$(${COMPOSE} config --format json 2>/dev/null)"; CFG_RC=$?
  CFG_WARN_N="$(${COMPOSE} config --format json 2>&1 >/dev/null | grep -c . || true)"
fi

# Every name this script reads from .env (checked for duplicate lines below;
# the .env value rules are strict for them: DOTENV_STRICT_NAMES in the lib).
ENV_NAMES_READ=("${DOTENV_STRICT_NAMES[@]}")

SERVER_NAME=$(parse_var SERVER_NAME)
CC_BACKEND_PORT=$(parse_var CC_BACKEND_PORT)
ENRS_BACKEND_PORT=$(parse_var ENRS_BACKEND_PORT)
REDIS_PASSWORD=$(parse_var REDIS_PASSWORD)
FS_ESL_PORT=$(parse_var FS_ESL_PORT)
FS_ESL_PASSWORD=$(parse_var FS_ESL_PASSWORD)
FS_CONF_DIR=$(parse_var FS_CONF_DIR)
FS_SCRIPT_DIR=$(parse_var FS_SCRIPT_DIR)
FS_RECORDING_DIR=$(parse_var FS_RECORDING_DIR)
POSTGRES_ADMIN_USER=$(parse_var POSTGRES_ADMIN_USER)
POSTGRES_ADMIN_USER="${POSTGRES_ADMIN_USER:-postgres}"
CC_DB_NAME=$(parse_var CC_DB_NAME)
CC_DB_NAME="${CC_DB_NAME:-fs_cc}"
ENRS_DB_NAME=$(parse_var ENRS_DB_NAME)
ENRS_DB_NAME="${ENRS_DB_NAME:-fs_enrs}"
CC_ADMIN_PASSWORD=$(parse_var CC_ADMIN_PASSWORD)
CC_ADMIN_PASSWORD="${CC_ADMIN_PASSWORD:-admin123}"
CC_API_BASE=$(parse_var CC_API_BASE)
ENRS_API_BASE=$(parse_var ENRS_API_BASE)
INTERNAL_API_KEY=$(parse_var INTERNAL_API_KEY)
ENRS_API_URL=$(parse_var ENRS_API_URL)

echo ""
echo -e "${BOLD}══════════════════════════════════════════════════════════${NC}"
echo -e "${BOLD}   Omni Platform — Deployment Validation                  ${NC}"
echo -e "${BOLD}   $(date)                                                ${NC}"
echo -e "${BOLD}══════════════════════════════════════════════════════════${NC}"

# ---------------------------------------------------------------------------
# 1. .env PARSING — verify no # artifacts in critical values
# ---------------------------------------------------------------------------
step "1. .env Parsing"

# The whole .env: plain NAME=value lines only (no multi-line or half-quoted
# values, nothing after a closing quote, plain ASCII), each name once. Plus,
# for the names read here, every form docker compose reads ("export NAME=",
# " NAME = v", "NAME: v") counts. Docker compose silently uses the LAST line.
# Checked first: when a line is wrong, a value read from it can contain the
# text of another setting (for example a password), so no value is shown then.
# A lint WARN (for example spaces without quotes in a display name, which
# docker compose reads as one value) is reported and does not stop anything.
LINT_OK=1; LINT_OUT="$(dotenv_lint "${ENV_FILE}")" || LINT_OK=0
LINT_PROBLEM="$(printf '%s\n' "${LINT_OUT}" | sed -n 's/^ERROR //p')"
LINT_WARNINGS="$(printf '%s\n' "${LINT_OUT}" | sed -n 's/^WARN //p')"
DUP_OK=1; DUP_PROBLEM="$(dotenv_duplicate_problem "${ENV_FILE}" "${ENV_NAMES_READ[@]}")" || DUP_OK=0
ENV_CLEAN=1; [[ ${LINT_OK} -eq 1 && ${DUP_OK} -eq 1 ]] || ENV_CLEAN=0

PARSE_VARS=(SERVER_NAME FS_CONF_DIR FS_SCRIPT_DIR FS_RECORDING_DIR \
            FS_ESL_PASSWORD REDIS_PASSWORD CC_API_BASE ENRS_API_BASE)
PARSE_FAIL=0
for VAR in "${PARSE_VARS[@]}"; do
  VAL=$(parse_var "$VAR")
  if [[ -z "$VAL" ]]; then
    fail "parse_var ${VAR}: empty (missing from .env)"
    PARSE_FAIL=1
  elif [[ "$VAL" == *"#"* ]]; then
    if [[ "$VAR" =~ (PASSWORD|SECRET|KEY) || ${ENV_CLEAN} -eq 0 ]]; then
      fail "parse_var ${VAR}: contains # artifact (value hidden, ${#VAL} chars)"
    else
      fail "parse_var ${VAR}: contains # artifact: [${VAL}]"
    fi
    PARSE_FAIL=1
  elif [[ "$VAR" =~ (PASSWORD|SECRET|KEY) ]]; then
    # Secrets: never print the value.
    pass "parse_var ${VAR}: (set, ${#VAL} chars)"
  elif [[ ${ENV_CLEAN} -eq 0 ]]; then
    pass "parse_var ${VAR}: (set, ${#VAL} chars; not shown until the .env lines below are fixed)"
  else
    pass "parse_var ${VAR}: [${VAL}]"
  fi
done
[[ $PARSE_FAIL -eq 0 ]] && info "All .env values parsed cleanly — no comment artifacts"

if [[ ${ENV_CLEAN} -eq 1 ]]; then
  pass "No name is set twice in .env (each one is a plain NAME=value line)"
else
  while IFS= read -r DUP_LINE; do
    [[ -n "${DUP_LINE}" ]] && fail "${DUP_LINE}"
  done <<< "${LINT_PROBLEM}"$'\n'"${DUP_PROBLEM}"
fi
while IFS= read -r LINT_LINE; do
  [[ -n "${LINT_LINE}" ]] && warn "${LINT_LINE}"
done <<< "${LINT_WARNINGS}"

# $ (and backslash inside double quotes) are changed by docker compose, so this
# check and the containers would see different values. FS_ESL_PASSWORD is
# covered by the password rules in section 2.
INTERP_NAMES=()
for VAR in "${ENV_NAMES_READ[@]}"; do
  [[ "${VAR}" == "FS_ESL_PASSWORD" ]] || INTERP_NAMES+=("${VAR}")
done
if INTERP_PROBLEM="$(dotenv_interpolation_problem "${ENV_FILE}" "${INTERP_NAMES[@]}")"; then
  pass "No \$ or escapes in .env values that docker compose would change"
else
  while IFS= read -r INTERP_LINE; do
    [[ -n "${INTERP_LINE}" ]] && fail "${INTERP_LINE}"
  done <<< "${INTERP_PROBLEM}"
fi

# A FS_ESL_PASSWORD in the shell environment wins over .env in docker compose.
if [[ -n "${SHELL_ESL_PASSWORD_SET}" ]]; then
  warn "FS_ESL_PASSWORD is set in your shell environment — docker compose will use that value instead of the one in .env"
  info "Run: unset FS_ESL_PASSWORD   then: docker compose up -d --no-deps cc-backend enrs-backend"
fi
# Same for the values FreeSWITCH gets through vars.xml (from .env).
if [[ -n "${SHELL_INTERNAL_API_KEY_SET}" ]]; then
  warn "INTERNAL_API_KEY is set in your shell environment — docker compose will use that value instead of the one in .env (FreeSWITCH vars.xml has the .env value)"
  info "Run: unset INTERNAL_API_KEY   then: docker compose up -d --no-deps enrs-backend"
fi
if [[ -n "${SHELL_ENRS_API_URL_SET}" ]]; then
  warn "ENRS_API_URL is set in your shell environment — docker compose will use that value instead of the one in .env (FreeSWITCH vars.xml has the .env value)"
  info "Run: unset ENRS_API_URL   then: docker compose up -d --no-deps enrs-backend"
fi

# ---------------------------------------------------------------------------
# 2. FREESWITCH ESL PASSWORD — verify event_socket.conf.xml and auth
# ---------------------------------------------------------------------------
step "2. FreeSWITCH ESL Password"

# Password rules: not the placeholder, not ClueCon, 16+ chars, safe characters.
if ESL_PROBLEM="$(esl_password_problem "${FS_ESL_PASSWORD}")"; then
  pass "FS_ESL_PASSWORD meets the password rules (not default, 16+ chars, safe characters)"
else
  fail "${ESL_PROBLEM}"
  info "Then: sudo bash scripts/prepare-freeswitch.sh"
fi

ESL_CONF="${FS_CONF_DIR}/autoload_configs/event_socket.conf.xml"
if [[ -f "${ESL_CONF}" ]]; then
  CONF_PASS="$(esl_conf_password "${ESL_CONF}")"
  if [[ "${CONF_PASS}" == "${FS_ESL_PASSWORD}" ]]; then
    pass "event_socket.conf.xml password matches .env FS_ESL_PASSWORD"
    info "Password length: ${#CONF_PASS} chars"
    if [[ "${CONF_PASS}" == *"#"* ]]; then
      fail "ESL password contains # — comment artifact leaked into XML"
    fi
  else
    fail "event_socket.conf.xml password does NOT match .env FS_ESL_PASSWORD"
    # Never print the passwords — only the length, plus a short sha256 prefix
    # for a value that meets the rules (a weak value would be easy to guess).
    info "XML has:  ($(esl_password_fingerprint "${CONF_PASS}"))"
    info ".env has: ($(esl_password_fingerprint "${FS_ESL_PASSWORD}"))"
    info "Fix: sudo bash scripts/prepare-freeswitch.sh"
  fi
else
  if [[ ${ENV_CLEAN} -eq 1 ]]; then
    fail "event_socket.conf.xml not found at ${ESL_CONF}"
  else
    fail "event_socket.conf.xml not found under FS_CONF_DIR (path not shown until the .env lines in section 1 are fixed)"
  fi
fi

# Live ESL authentication test
if command -v fs_cli &>/dev/null; then
  FS_AUTH_ALL=$(fs_cli -x "status" 2>&1 || true)
  FS_AUTH=$(printf '%s\n' "${FS_AUTH_ALL}" | head -1)
  [[ -n "${FS_AUTH}" ]] || FS_AUTH="auth_failed"
  if echo "${FS_AUTH}" | grep -q "UP"; then
    pass "FreeSWITCH ESL authentication: SUCCESS (fs_cli connected)"
    info "Status: ${FS_AUTH}"
  elif fs_cli_login_failed "${FS_AUTH_ALL}"; then
    fail "fs_cli could not log in to FreeSWITCH (FreeSWITCH is probably running)"
    info "fs_cli has its own copy of the ESL password: set FS_ESL_PASSWORD as 'password => ...'"
    info "under [default] in /etc/fs_cli.conf (or ~/.fs_cli_conf), then run this check again."
  else
    fail "FreeSWITCH ESL authentication FAILED — password mismatch or FS not running"
    info "Output: ${FS_AUTH}"
    info "Fix: sudo bash scripts/prepare-freeswitch.sh && sudo fs_cli -x 'reload mod_event_socket'"
  fi
else
  warn "fs_cli not found — skipping live ESL auth test"
fi

# ---------------------------------------------------------------------------
# 2b. WHAT DOCKER COMPOSE GIVES THE BACKENDS — vs .env and the FreeSWITCH files
# ---------------------------------------------------------------------------
# `docker compose config` resolves .env and the shell exactly like
# `docker compose up` (no container is started). Values stay in memory and are
# compared by sha256; they are never printed or written to a file. Its stderr
# is not shown: compose warnings can echo text that follows a $ in a value.
step "2b. Docker Compose values vs FreeSWITCH files"

CFG_CHECKED=0; CFG_BAD=0
compose_compare() {  # SERVICE KEY ENV_NAME ENV_VALUE FILE_LABEL FILE_VALUE FILE_FOUND(yes|no)
  local svc="$1" key="$2" en="$3" ev="$4" fl="$5" fv="$6" ff="$7" cv bad=0
  if ! cv="$(printf '%s\n' "${CFG_JSON}" | compose_env_value "${svc}" "${key}")"; then
    info "docker compose does not pass ${key} to ${svc} here (not compared)"
    return 0
  fi
  CFG_CHECKED=$((CFG_CHECKED+1))
  if ! same_secret "${cv}" "${ev}"; then
    fail "docker compose gives ${svc} ${key} a different value than ${en} in .env"; bad=1
  fi
  if [[ "${ff}" != yes ]]; then
    fail "${fl} has no value, so ${svc} ${key} could not be compared with it (run: sudo bash scripts/prepare-freeswitch.sh)"; bad=1
  elif ! same_secret "${cv}" "${fv}"; then
    fail "docker compose gives ${svc} ${key} a different value than ${fl}"; bad=1
  fi
  if [[ ${bad} -eq 0 ]]; then
    pass "docker compose gives ${svc} ${key} the same value as .env and ${fl}"
  else
    CFG_BAD=1
  fi
}

if [[ ${COMPOSE_OK} -ne 1 ]]; then
  warn "Could not check what Docker resolves: docker compose is not available here"
else
  # CFG_JSON / CFG_RC / CFG_WARN_N were read at the top (before this script
  # set any variable of its own).
  if [[ ${CFG_RC} -ne 0 || -z "${CFG_JSON}" ]]; then
    warn "Could not check what Docker resolves: 'docker compose config' failed"
    info "Its messages are not shown here (they can contain parts of .env values). Run: docker compose config -q"
  else
    [[ "${CFG_WARN_N:-0}" -eq 0 ]] \
      || info "docker compose printed ${CFG_WARN_N} warning line(s), not shown here (they can contain parts of .env values). Run: docker compose config -q"
    CONF_PASS_FOUND=no; [[ -f "${ESL_CONF}" ]] && grep -q 'name="password"' "${ESL_CONF}" && CONF_PASS_FOUND=yes
    CONF_PASS_VAL="$(esl_conf_password "${ESL_CONF}")"
    VARS_XML="${FS_CONF_DIR}/vars.xml"
    VARS_KEY_FOUND=yes; VARS_KEY="$(vars_xml_value "${VARS_XML}" FS_INTERNAL_KEY)" || VARS_KEY_FOUND=no
    VARS_URL_FOUND=yes; VARS_URL="$(vars_xml_value "${VARS_XML}" ENRS_API_URL)"    || VARS_URL_FOUND=no
    compose_compare cc-backend   FS_ESL_PASSWORD  FS_ESL_PASSWORD  "${FS_ESL_PASSWORD}" "event_socket.conf.xml" "${CONF_PASS_VAL}" "${CONF_PASS_FOUND}"
    compose_compare enrs-backend ESL_PASSWORD     FS_ESL_PASSWORD  "${FS_ESL_PASSWORD}" "event_socket.conf.xml" "${CONF_PASS_VAL}" "${CONF_PASS_FOUND}"
    compose_compare enrs-backend INTERNAL_API_KEY INTERNAL_API_KEY "${INTERNAL_API_KEY}" "vars.xml FS_INTERNAL_KEY" "${VARS_KEY}" "${VARS_KEY_FOUND}"
    compose_compare enrs-backend ENRS_API_URL     ENRS_API_URL     "${ENRS_API_URL}"     "vars.xml ENRS_API_URL"    "${VARS_URL}" "${VARS_URL_FOUND}"
    unset CFG_JSON CONF_PASS_VAL VARS_KEY VARS_URL
    if [[ ${CFG_CHECKED} -eq 0 ]]; then
      warn "Could not check what Docker resolves: no ESL password, INTERNAL_API_KEY or ENRS_API_URL found in the docker compose output"
    elif [[ ${CFG_BAD} -eq 1 ]]; then
      info "Usual causes: the name is also set in your shell (see the WARN in section 1), or a .env line docker compose reads differently (section 1)."
      info "Values are compared by sha256 only and are never shown. After fixing: sudo bash scripts/prepare-freeswitch.sh, then docker compose up -d --no-deps cc-backend enrs-backend"
    fi
  fi
fi

# The checks below print host names, paths and URLs read from .env. With a
# wrong .env line those values can hold text of another setting (for example
# a password), and the checks would test the wrong values anyway: stop here.
if [[ ${ENV_CLEAN} -eq 0 ]]; then
  fail "Stopped after section 2b: fix the .env lines named in section 1 first, then run this check again"
  print_summary
  exit 1
fi

# ---------------------------------------------------------------------------
# 3. FREESWITCH DIRECTORIES — verify configured paths exist and match FS
# ---------------------------------------------------------------------------
step "3. FreeSWITCH Directories"

for VAR_DIR_PAIR in \
  "FS_CONF_DIR:${FS_CONF_DIR}" \
  "FS_SCRIPT_DIR:${FS_SCRIPT_DIR}" \
  "FS_RECORDING_DIR:${FS_RECORDING_DIR}"; do
  VAR="${VAR_DIR_PAIR%%:*}"
  DIR="${VAR_DIR_PAIR##*:}"
  if [[ -d "${DIR}" ]]; then
    pass "${VAR}: ${DIR} — exists"
  else
    fail "${VAR}: ${DIR} — MISSING (fix: sudo bash scripts/prepare-directories.sh)"
  fi
done

if command -v fs_cli &>/dev/null && fs_cli -x "status" 2>/dev/null | grep -q "UP"; then
  FS_CONF_LIVE=$(fs_cli -x "global_getvar conf_dir" 2>/dev/null | head -1 | tr -d '\r' || echo "")
  FS_SCRIPT_LIVE=$(fs_cli -x "global_getvar scripts_dir" 2>/dev/null | head -1 | tr -d '\r' || echo "")
  FS_REC_LIVE=$(fs_cli -x "global_getvar recordings_dir" 2>/dev/null | head -1 | tr -d '\r' || echo "")

  [[ "${FS_CONF_DIR}" == "${FS_CONF_LIVE}" ]] \
    && pass "FS_CONF_DIR matches FreeSWITCH conf_dir" \
    || warn "FS_CONF_DIR=[${FS_CONF_DIR}] != FreeSWITCH conf_dir=[${FS_CONF_LIVE}]"

  [[ "${FS_SCRIPT_DIR}" == "${FS_SCRIPT_LIVE}" ]] \
    && pass "FS_SCRIPT_DIR matches FreeSWITCH scripts_dir" \
    || warn "FS_SCRIPT_DIR=[${FS_SCRIPT_DIR}] != FreeSWITCH scripts_dir=[${FS_SCRIPT_LIVE}]"

  [[ "${FS_RECORDING_DIR}" == "${FS_REC_LIVE}" ]] \
    && pass "FS_RECORDING_DIR matches FreeSWITCH recordings_dir" \
    || warn "FS_RECORDING_DIR=[${FS_RECORDING_DIR}] != FreeSWITCH recordings_dir=[${FS_REC_LIVE}]"
else
  warn "FreeSWITCH not running — skipping live FS directory verification"
fi

# ---------------------------------------------------------------------------
# 4. NGINX INTERNAL API BLOCK — must return 403
# ---------------------------------------------------------------------------
step "4. Nginx Internal API Block"

INTERNAL_CODE=$(curl -sk -o /dev/null -w "%{http_code}" --max-time 5 \
  "https://${SERVER_NAME}/enrs/api/v1/internal/ers/lookup" 2>/dev/null || echo "000")
if [[ "${INTERNAL_CODE}" == "403" ]]; then
  pass "Internal API blocked: HTTPS → HTTP 403"
else
  fail "Internal API returned HTTP ${INTERNAL_CODE} (expected 403)"
  info "Check: curl -k -i https://${SERVER_NAME}/enrs/api/v1/internal/ers/lookup"
fi

# ---------------------------------------------------------------------------
# 5. NGINX ROUTING — verify each sub-path (SERVER_NAME must be clean)
# ---------------------------------------------------------------------------
step "5. Nginx Routing (SERVER_NAME=[${SERVER_NAME}])"

for PATH_CHECK in "/cc/" "/agent/" "/enrs/" "/_health"; do
  URL="https://${SERVER_NAME}${PATH_CHECK}"
  CODE=$(curl -sk -o /dev/null -w "%{http_code}" --max-time 5 "${URL}" 2>/dev/null || echo "000")
  if [[ "${CODE}" =~ ^(200|301|302|304)$ ]]; then
    pass "${URL}: HTTP ${CODE}"
  else
    fail "${URL}: HTTP ${CODE}"
  fi
done

# ---------------------------------------------------------------------------
# 6. TLS VERIFICATION
# ---------------------------------------------------------------------------
step "6. TLS Certificate"

if [[ "${SERVER_NAME}" =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
  CERT_INFO=$(echo Q | timeout 5 openssl s_client \
    -connect "${SERVER_NAME}:443" 2>/dev/null \
    | openssl x509 -noout -subject -enddate 2>/dev/null || true)
else
  CERT_INFO=$(echo Q | timeout 5 openssl s_client \
    -connect "${SERVER_NAME}:443" -servername "${SERVER_NAME}" 2>/dev/null \
    | openssl x509 -noout -subject -enddate 2>/dev/null || true)
fi

if [[ -z "${CERT_INFO}" ]]; then
  warn "Could not retrieve TLS certificate from ${SERVER_NAME}:443"
  info "Check: echo Q | openssl s_client -connect ${SERVER_NAME}:443"
else
  EXPIRY=$(echo "${CERT_INFO}" | grep notAfter | cut -d= -f2)
  EXPIRY_EPOCH=$(date -d "${EXPIRY}" +%s 2>/dev/null || echo 0)
  DAYS=$(( (EXPIRY_EPOCH - $(date +%s)) / 86400 ))
  if   [[ ${DAYS} -lt 0 ]];  then fail "TLS certificate EXPIRED ${DAYS#-} days ago"
  elif [[ ${DAYS} -lt 14 ]]; then fail "TLS certificate expires in ${DAYS} days"
  elif [[ ${DAYS} -lt 30 ]]; then warn "TLS certificate expires in ${DAYS} days"
  else                             pass "TLS certificate valid — ${DAYS} days remaining"
  fi
  echo "${CERT_INFO}" | grep -q "O = Omni Platform" \
    && warn "Self-signed certificate (acceptable for Phase 1)" || true
fi

# ---------------------------------------------------------------------------
# 7. REDIS — verify password parses correctly and PING succeeds
# ---------------------------------------------------------------------------
step "7. Redis"

if [[ "${REDIS_PASSWORD}" == *"#"* ]]; then
  fail "REDIS_PASSWORD contains # — parse_var did not strip comment. Fix parse_var and re-run."
else
  REDIS_PING=$(${COMPOSE} exec -T redis \
    redis-cli --no-auth-warning -a "${REDIS_PASSWORD}" ping 2>/dev/null | tr -d '\r' || echo "FAIL")
  if [[ "${REDIS_PING}" == "PONG" ]]; then
    pass "Redis PING: PONG (password correct)"
  else
    fail "Redis PING returned [${REDIS_PING}] — check REDIS_PASSWORD in .env"
    info "Parsed REDIS_PASSWORD length: ${#REDIS_PASSWORD} chars"
    info "Test manually: docker compose exec redis redis-cli -a '<password>' ping"
  fi
fi

# ---------------------------------------------------------------------------
# 8. CC DATABASE + ADMIN USER
# ---------------------------------------------------------------------------
step "8. CC Database and Admin User"

CC_TABLES=$(${COMPOSE} exec -T postgres \
  psql -U "${POSTGRES_ADMIN_USER}" -d "${CC_DB_NAME}" -t -c \
  "SELECT COUNT(*) FROM information_schema.tables WHERE table_schema='public';" \
  2>/dev/null | tr -d ' \n' || echo "0")

if [[ "${CC_TABLES}" =~ ^[0-9]+$ ]] && [[ "${CC_TABLES}" -gt 0 ]]; then
  pass "CC database (${CC_DB_NAME}): ${CC_TABLES} tables"
else
  fail "CC database has no tables — run: bash scripts/post-install.sh"
fi

ADMIN_ROW=$(${COMPOSE} exec -T postgres \
  psql -U "${POSTGRES_ADMIN_USER}" -d "${CC_DB_NAME}" -t -c \
  "SELECT username, role FROM users WHERE username='admin';" \
  2>/dev/null | tr -d '\r' | grep -v '^$' || echo "")

if [[ -n "${ADMIN_ROW}" ]]; then
  pass "CC admin user exists: $(echo "${ADMIN_ROW}" | xargs)"
else
  fail "CC admin user not found — run: bash scripts/post-install.sh"
fi

# Test actual CC login API
info "Testing CC login API (admin / CC_ADMIN_PASSWORD) ..."
LOGIN_RESP=$(curl -sk --max-time 10 \
  -X POST "https://${SERVER_NAME}/cc/api/login" \
  -H "Content-Type: application/json" \
  -d "{\"username\":\"admin\",\"password\":\"${CC_ADMIN_PASSWORD}\"}" \
  -w "\nHTTP_CODE:%{http_code}" 2>/dev/null || echo "CURL_FAILED")

HTTP_CODE=$(echo "${LOGIN_RESP}" | grep "HTTP_CODE:" | cut -d: -f2)
BODY=$(echo "${LOGIN_RESP}" | grep -v "HTTP_CODE:")

if [[ "${HTTP_CODE}" == "200" ]]; then
  pass "CC login API: HTTP 200 (admin authenticated)"
elif [[ "${HTTP_CODE}" == "401" ]]; then
  fail "CC login API: HTTP 401 (wrong password or user missing)"
  info "Body: ${BODY}"
  info "Check CC_ADMIN_PASSWORD in .env and re-run post-install.sh"
elif [[ "${HTTP_CODE}" == "404" ]]; then
  fail "CC login API: HTTP 404 — nginx routing issue (CC_API_BASE not set?)"
  info "CC_API_BASE=[${CC_API_BASE}]"
  info "Rebuild: docker compose build cc-frontend agent-desktop && docker compose up -d"
else
  warn "CC login API: HTTP ${HTTP_CODE} — ${BODY}"
fi

# ---------------------------------------------------------------------------
# 9. CC SEEDING IDEMPOTENCY — run seed twice, confirm no duplicates
# ---------------------------------------------------------------------------
step "9. CC Seeding Idempotency"

PRE_COUNT=$(${COMPOSE} exec -T postgres \
  psql -U "${POSTGRES_ADMIN_USER}" -d "${CC_DB_NAME}" -t -c \
  "SELECT COUNT(*) FROM users WHERE username='admin';" \
  2>/dev/null | tr -d ' \n' || echo "0")

${COMPOSE} exec -T \
  -e CC_ADMIN_PASSWORD="${CC_ADMIN_PASSWORD}" \
  cc-backend node /app/scripts/seedUsers.js &>/dev/null || true

POST_COUNT=$(${COMPOSE} exec -T postgres \
  psql -U "${POSTGRES_ADMIN_USER}" -d "${CC_DB_NAME}" -t -c \
  "SELECT COUNT(*) FROM users WHERE username='admin';" \
  2>/dev/null | tr -d ' \n' || echo "0")

if [[ "${PRE_COUNT}" == "${POST_COUNT}" ]] && [[ "${POST_COUNT}" == "1" ]]; then
  pass "Second seed run: no duplicate admin created (count stayed at 1)"
else
  fail "Seed idempotency failed: count was ${PRE_COUNT}, now ${POST_COUNT}"
fi

# ---------------------------------------------------------------------------
# 10. ENRS MIGRATION
# ---------------------------------------------------------------------------
step "10. ENRS Migration"

ENRS_TABLES=$(${COMPOSE} exec -T postgres \
  psql -U "${POSTGRES_ADMIN_USER}" -d "${ENRS_DB_NAME}" -t -c \
  "SELECT COUNT(*) FROM information_schema.tables WHERE table_schema='public';" \
  2>/dev/null | tr -d ' \n' || echo "0")

if [[ "${ENRS_TABLES}" =~ ^[0-9]+$ ]] && [[ "${ENRS_TABLES}" -gt 10 ]]; then
  pass "ENRS database (${ENRS_DB_NAME}): ${ENRS_TABLES} tables"
else
  fail "ENRS database: ${ENRS_TABLES} tables (expected >10)"
  info "Check: docker compose logs enrs-backend | grep -i migrat"
fi

# ENRS health
ENRS_CODE=$(curl -s -o /dev/null -w "%{http_code}" --max-time 5 \
  "http://127.0.0.1:${ENRS_BACKEND_PORT}/health/ready" 2>/dev/null || echo "000")
[[ "${ENRS_CODE}" == "200" ]] \
  && pass "ENRS /health/ready: HTTP 200" \
  || fail "ENRS /health/ready: HTTP ${ENRS_CODE}"

# ---------------------------------------------------------------------------
# Summary
# ---------------------------------------------------------------------------
print_summary
