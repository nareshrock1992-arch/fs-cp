#!/usr/bin/env bash
# esl-password-check.test.sh — self-test for the FreeSWITCH ESL password rules
# (KF-34). Runs prepare-freeswitch.sh and validate-deployment.sh end to end in a
# throw-away sandbox: temp .env, temp FreeSWITCH conf dir, stub fs_cli / docker /
# curl / timeout on PATH. Needs no root, no FreeSWITCH, no Docker, no network.
#
# Usage:  bash deploy/scripts/tests/esl-password-check.test.sh
# Exit 0 = all checks passed. Test passwords are random throw-away values made
# here; they are never printed.

set -uo pipefail

TEST_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SRC_SCRIPTS="$(cd "${TEST_DIR}/.." && pwd)"
WORK="$(mktemp -d)"
trap 'rm -rf "${WORK}"' EXIT

PASSED=0; FAILED=0
ok()  { echo "  ok    $1"; PASSED=$((PASSED+1)); }
bad() { echo "  FAIL  $1"; FAILED=$((FAILED+1)); }
check() { if eval "$2"; then ok "$1"; else bad "$1"; fi; }

rand_hex()    { od -An -N"$1" -tx1 /dev/urandom | tr -d ' \n'; }
# 32 chars using the allowed special characters too (like openssl rand -base64)
rand_mixed()  { printf '%s' "$(rand_hex 12)/+=Ab.-_@%:,~9"; }

# Stub tools so nothing touches a real FreeSWITCH, Docker or network.
STUB="${WORK}/stub-bin"
mkdir -p "${STUB}"
for t in fs_cli docker-compose curl timeout; do
  printf '#!/usr/bin/env bash\nexit 1\n' > "${STUB}/${t}"
  chmod +x "${STUB}/${t}"
done
# docker: a FAKE docker compose (round 5: prepare-freeswitch.sh needs
# `docker compose config`). It answers "compose version" and
# "compose config --format json"; everything else exits 1. The config JSON is
#   - the file FAKE_CFG_JSON, if set, or
#   - made from ./.env (cwd = deploy dir) with the scripts' own reader
#     (dotenv_value), a value set in the environment winning, like compose.
# So here compose and .env never differ unless a case says so; the real
# docker compose is tested in compose-parity.test.sh.
# FAKE_NO_COMPOSE=1: no compose at all. FAKE_CFG_RC: exit code of config.
# FAKE_CFG_STDERR: text compose prints as a warning. ARGV_LOG: every call's
# arguments are added to that file (for the "no value on a command line" test).
{
  echo '#!/usr/bin/env bash'
  echo '[[ -n "${ARGV_LOG:-}" ]] && printf "docker %s\n" "$*" >> "${ARGV_LOG}"'
  echo '[[ "${FAKE_NO_COMPOSE:-0}" == 1 ]] && exit 1'
  echo 'case "$1 $2" in'
  echo '  "compose version") echo "Docker Compose version v0.0.0-fake"; exit 0 ;;'
  echo '  "compose config")'
  echo '    [[ -n "${FAKE_CFG_STDERR:-}" ]] && echo "WARN[0000] The \"${FAKE_CFG_STDERR}\" variable is not set. Defaulting to a blank string." >&2'
  echo '    [[ "${FAKE_CFG_RC:-0}" == 0 ]] || exit "${FAKE_CFG_RC}"'
  echo '    if [[ -n "${FAKE_CFG_JSON:-}" ]]; then cat "${FAKE_CFG_JSON}"; exit 0; fi'
  echo '    [[ -f .env && -f scripts/lib/esl-password.sh ]] || exit 1'
  echo '    source scripts/lib/esl-password.sh'
  echo '    j() { local v="$1"; v="${v//\\/\\\\}"; v="${v//\"/\\\"}"; v="${v//$'"'"'\t'"'"'/\\t}"; v="${v//\$/\$\$}"; v="${v//</\\u003c}"; v="${v//>/\\u003e}"; v="${v//&/\\u0026}"; printf "%s" "$v"; }'
  echo '    e="${FS_ESL_PASSWORD-$(dotenv_value .env FS_ESL_PASSWORD)}"; k="${INTERNAL_API_KEY-$(dotenv_value .env INTERNAL_API_KEY)}"; u="${ENRS_API_URL-$(dotenv_value .env ENRS_API_URL)}"'
  echo '    printf "{\n  \"name\": \"deploy\",\n  \"services\": {\n    \"cc-backend\": {\n      \"environment\": {\n        \"FS_ESL_PASSWORD\": \"%s\"\n      }\n    },\n    \"enrs-backend\": {\n      \"environment\": {\n        \"ENRS_API_URL\": \"%s\",\n        \"ESL_PASSWORD\": \"%s\",\n        \"INTERNAL_API_KEY\": \"%s\"\n      }\n    }\n  }\n}\n" "$(j "$e")" "$(j "$u")" "$(j "$e")" "$(j "$k")"'
  echo '    exit 0 ;;'
  echo 'esac'
  echo 'exit 1'
} > "${STUB}/docker"
chmod +x "${STUB}/docker"
export PATH="${STUB}:${PATH}"

SAMPLE_CONF='<configuration name="event_socket.conf" description="Socket Client">
  <settings>
    <param name="nat-map" value="false"/>
    <param name="listen-ip" value="127.0.0.1"/>
    <param name="listen-port" value="8021"/>
    <param name="password" value="ClueCon"/>
    <param name="apply-inbound-acl" value="loopback.auto"/>
  </settings>
</configuration>'

# new_sandbox NAME ESL_PASSWORD [CONF_PASSWORD|-none-]
# Builds WORK/NAME/{deploy/scripts,fsconf} and a .env. Prints the sandbox dir.
new_sandbox() {
  local name="$1" esl="$2" confpw="${3-ClueCon}" sb="${WORK}/$1"
  mkdir -p "${sb}/deploy" "${sb}/fsconf/autoload_configs"
  cp -r "${SRC_SCRIPTS}" "${sb}/deploy/scripts"
  find "${sb}/deploy/scripts" -name '*.sh' -exec sed -i 's/\r$//' {} +
  # prepare-freeswitch.sh insists on root; drop only that one line in the copy.
  sed -i 's/^\[\[ "\${EUID}" -eq 0 \]\].*$/: # root check removed for test/' \
    "${sb}/deploy/scripts/prepare-freeswitch.sh"
  printf '<include>\n</include>\n' > "${sb}/fsconf/vars.xml"
  if [[ "${confpw}" != "-none-" ]]; then
    printf '%s\n' "${SAMPLE_CONF}" | sed "s/value=\"ClueCon\"/value=\"${confpw}\"/" \
      > "${sb}/fsconf/autoload_configs/event_socket.conf.xml"
  fi
  {
    echo "SERVER_NAME=omni.invalid"
    echo "FS_CONF_DIR=${sb}/fsconf"
    echo "FS_SCRIPT_DIR=${sb}/fsconf"
    echo "FS_RECORDING_DIR=${sb}/fsconf"
    echo "FS_ESL_PORT=8021"
    echo "FS_ESL_PASSWORD=${esl}"
    echo "REDIS_PASSWORD=${REDIS_SECRET}"
    echo "INTERNAL_API_KEY=$(rand_hex 32)"
    echo "ENRS_API_URL=http://127.0.0.1:4100"
    echo "CC_API_BASE=/cc/api"
    echo "ENRS_API_BASE=/enrs/api"
    echo "ENRS_BACKEND_PORT=4100"
    echo "CC_BACKEND_PORT=4000"
  } > "${sb}/deploy/.env"
  echo "${sb}"
}

conf_pw() { grep 'name="password"' "$1/fsconf/autoload_configs/event_socket.conf.xml" | head -1 | sed -E 's/.*value="([^"]*)".*/\1/'; }
run_prepare()  { bash "$1/deploy/scripts/prepare-freeswitch.sh" > "$1/out.txt" 2>&1; }
run_validate() { bash "$1/deploy/scripts/validate-deployment.sh" > "$1/out.txt" 2>&1; }
no_secret_in() { ! grep -qF -- "$2" "$1/out.txt"; }

REDIS_SECRET="$(rand_hex 20)"

if [[ "${ONLY_ROUND5:-0}" != 1 ]]; then  # rounds 0-4 (skipped with ONLY_ROUND5=1)

echo "== prepare-freeswitch.sh refuses weak ESL passwords"
for pw in CHANGE_ME_esl_password ClueCon clueCON CLUECON abc123def456 "$(rand_hex 12)&x|y#z"; do
  label="$pw"; [[ "$pw" == *"&"* ]] && label="24+ chars with & | #"
  sb="$(new_sandbox "p-$RANDOM" "${pw}")"
  run_prepare "${sb}"; rc=$?
  check "refused: ${label} (exit ${rc})" '[[ ${rc} -ne 0 ]]'
  check "  conf left unchanged for: ${label}" '[[ "$(conf_pw "${sb}")" == "ClueCon" ]]'
  check "  message says how to generate one" 'grep -q "openssl rand -hex 24" "${sb}/out.txt"'
done

echo "== prepare-freeswitch.sh accepts a good random password and writes it exactly"
for kind in hex mixed; do
  if [[ "${kind}" == hex ]]; then GOOD="$(rand_hex 24)"; else GOOD="$(rand_mixed)"; fi
  sb="$(new_sandbox "g-${kind}" "${GOOD}")"
  cp "${sb}/fsconf/autoload_configs/event_socket.conf.xml" "${sb}/before.xml"
  run_prepare "${sb}"; rc=$?
  check "accepted (${kind}, ${#GOOD} chars, exit ${rc})" '[[ ${rc} -eq 0 ]]'
  check "  password written exactly (${kind})" '[[ "$(conf_pw "${sb}")" == "${GOOD}" ]]'
  check "  only the password line changed (${kind})" \
    '[[ "$(diff "${sb}/before.xml" "${sb}/fsconf/autoload_configs/event_socket.conf.xml" | grep -c "^[<>]")" == 2 ]]'
  check "  output does not show the password (${kind})" 'no_secret_in "${sb}" "${GOOD}"'
done

echo "== prepare-freeswitch.sh creates a loopback-only config when none exists"
GOOD="$(rand_hex 24)"
sb="$(new_sandbox "g-new" "${GOOD}" -none-)"
run_prepare "${sb}"; rc=$?
X="${sb}/fsconf/autoload_configs/event_socket.conf.xml"
check "created (exit ${rc})" '[[ ${rc} -eq 0 && -f "${X}" ]]'
check "  password written exactly" '[[ "$(conf_pw "${sb}")" == "${GOOD}" ]]'
check "  listen-ip 127.0.0.1 and ACL loopback.auto" \
  'grep -q "listen-ip\" value=\"127.0.0.1\"" "${X}" && grep -q "apply-inbound-acl\" value=\"loopback.auto\"" "${X}"'

echo "== validate-deployment.sh"
GOOD="$(rand_hex 24)"
sb="$(new_sandbox "v-match" "${GOOD}" "${GOOD}")"
run_validate "${sb}"
check "good matching password: rules PASS" 'grep -q "PASS.*FS_ESL_PASSWORD meets the password rules" "${sb}/out.txt"'
check "  matches PASS" 'grep -q "PASS.*password matches .env FS_ESL_PASSWORD" "${sb}/out.txt"'
check "  ESL password not in output" 'no_secret_in "${sb}" "${GOOD}"'
check "  REDIS_PASSWORD not in output" 'no_secret_in "${sb}" "${REDIS_SECRET}"'

for pw in ClueCon clueCON short1234 CHANGE_ME_esl_password; do
  sb="$(new_sandbox "v-weak-$RANDOM" "${pw}" "${pw}")"
  run_validate "${sb}"
  check "weak password '${pw}' is a FAIL" 'grep -q "FAIL.*FS_ESL_PASSWORD is" "${sb}/out.txt"'
done

ENVPW="$(rand_hex 24)"; XMLPW="$(rand_hex 24)"
sb="$(new_sandbox "v-mismatch" "${ENVPW}" "${XMLPW}")"
run_validate "${sb}"
check "mismatch is a FAIL" 'grep -q "FAIL.*does NOT match" "${sb}/out.txt"'
check "  .env password not in output" 'no_secret_in "${sb}" "${ENVPW}"'
check "  XML password not in output" 'no_secret_in "${sb}" "${XMLPW}"'
check "  shows lengths/fingerprints instead" 'grep -q "XML has:  (48 chars" "${sb}/out.txt"'
check "  REDIS_PASSWORD not in output" 'no_secret_in "${sb}" "${REDIS_SECRET}"'


# ---------------------------------------------------------------------------
# Fix round 1 (review of 53b0824): .env quoting like docker compose, CRLF .env,
# lower-case placeholder, no hash for weak values, honest listen-ip and fs_cli
# messages.
# ---------------------------------------------------------------------------
conf_x() { echo "$1/fsconf/autoload_configs/event_socket.conf.xml"; }
sha8() { printf '%s' "$1" | sha256sum | cut -c1-8; }
CR="$(printf '\r')"
# fs_cli stubs: a login failure prints the real fs_cli 1.10 text (fs_cli.c:1699).
AUTHFAIL="${WORK}/stub-authfail"; mkdir -p "${AUTHFAIL}"
printf '#!/usr/bin/env bash\necho "[ERROR] fs_cli.c:1699 main() Error Connecting [Authentication Error]" >&2\nexit 255\n' > "${AUTHFAIL}/fs_cli"
# status + reload work (old password), later calls fail (new password loaded)
AFTERRELOAD="${WORK}/stub-afterreload"; mkdir -p "${AFTERRELOAD}"
{
  echo '#!/usr/bin/env bash'
  echo 'case "$2" in'
  echo '  status|reloadxml|"reload mod_event_socket") echo "UP 0 years, 0 days"; exit 0 ;;'
  echo '  *) echo "[ERROR] fs_cli.c:1699 main() Error Connecting [Authentication Error]" >&2; exit 255 ;;'
  echo 'esac'
} > "${AFTERRELOAD}/fs_cli"
chmod +x "${AUTHFAIL}/fs_cli" "${AFTERRELOAD}/fs_cli"
run_prepare_with()  { PATH="$2:${PATH}" bash "$1/deploy/scripts/prepare-freeswitch.sh" > "$1/out.txt" 2>&1; }
run_validate_with() { PATH="$2:${PATH}" bash "$1/deploy/scripts/validate-deployment.sh" > "$1/out.txt" 2>&1; }

echo "== .env quotes are read like docker compose (one outer pair only)"
for q in DQ SQ; do
  if [[ "${q}" == DQ ]]; then qc='"'; else qc="'"; fi
  P="$(rand_hex 9)${qc}$(rand_hex 9)"
  sb="$(new_sandbox "q-mid-$RANDOM" "${P}")"
  run_prepare "${sb}"; rc=$?
  check "embedded ${q} quote is refused, not dropped (exit ${rc})" '[[ ${rc} -ne 0 && "$(conf_pw "${sb}")" == "ClueCon" ]]'
  check "  says the character is not allowed" 'grep -q "character that is not allowed" "${sb}/out.txt"'
  check "  password not in output" 'no_secret_in "${sb}" "${P}"'
  GOOD="$(rand_hex 24)"
  sb="$(new_sandbox "q-outer-$RANDOM" "${qc}${GOOD}${qc}")"
  run_prepare "${sb}"; rc=$?
  check "outer ${q} quote pair accepted, written without quotes (exit ${rc})" '[[ ${rc} -eq 0 && "$(conf_pw "${sb}")" == "${GOOD}" ]]'
done
GOOD="$(rand_hex 24)"
sb="$(new_sandbox "q-outer-cm" "\"${GOOD}\"   # (REQUIRED)")"
run_prepare "${sb}"; rc=$?
check "outer quotes + #comment accepted, exact (exit ${rc})" '[[ ${rc} -eq 0 && "$(conf_pw "${sb}")" == "${GOOD}" ]]'
P="$(rand_hex 24)"; SQ1="'"
sb="$(new_sandbox "q-mixed" "\"${P}${SQ1}")"
run_prepare "${sb}"; rc=$?
check "mismatched outer quotes refused (exit ${rc})" '[[ ${rc} -ne 0 && "$(conf_pw "${sb}")" == "ClueCon" ]]'
P="$(rand_hex 9)\"$(rand_hex 9)"; PS="${P//\"/}"
sb="$(new_sandbox "q-val" "${P}" "${PS}")"
run_validate "${sb}"
check "validate: embedded quote is a rules FAIL" 'grep -q "FAIL.*character that is not allowed" "${sb}/out.txt"'
check "  and no false match PASS against the quote-less conf" '! grep -q "PASS.*password matches" "${sb}/out.txt" && grep -q "FAIL.*does NOT match" "${sb}/out.txt"'

echo "== .env saved with Windows CRLF line endings"
GOOD="$(rand_hex 24)"
sb="$(new_sandbox "crlf-p" "${GOOD}")"; sed -i 's/$/\r/' "${sb}/deploy/.env"
run_prepare "${sb}"; rc=$?
check "CRLF .env accepted (exit ${rc})" '[[ ${rc} -eq 0 ]]'
check "  password written exactly, no CR in the conf" '[[ "$(conf_pw "${sb}")" == "${GOOD}" ]] && ! grep -qF "${CR}" "$(conf_x "${sb}")"'
GOOD="$(rand_hex 24)"
sb="$(new_sandbox "crlf-v" "${GOOD}" "${GOOD}")"; sed -i 's/$/\r/' "${sb}/deploy/.env"
run_validate "${sb}"
check "CRLF .env: validate rules PASS + match PASS" 'grep -q "PASS.*meets the password rules" "${sb}/out.txt" && grep -q "PASS.*password matches" "${sb}/out.txt"'

echo "== placeholder in any upper/lower case"
for pw in change_me_esl_password_long Change_Me_esl_password_xx; do
  sb="$(new_sandbox "ph-$RANDOM" "${pw}")"
  run_prepare "${sb}"; rc=$?
  check "prepare refuses ${pw} as placeholder (exit ${rc})" '[[ ${rc} -ne 0 && "$(conf_pw "${sb}")" == "ClueCon" ]] && grep -q "still the placeholder" "${sb}/out.txt"'
  sb="$(new_sandbox "phv-$RANDOM" "${pw}" "${pw}")"
  run_validate "${sb}"
  check "validate FAILs ${pw} as placeholder" 'grep -q "FAIL.*still the placeholder" "${sb}/out.txt"'
done

echo "== mismatch output: hash only for values that meet the rules"
XMLPW="$(rand_hex 24)"
sb="$(new_sandbox "fp-weak" "ClueCon" "${XMLPW}")"
run_validate "${sb}"
check "good XML value: length + sha256 prefix" 'grep -qF "XML has:  (48 chars, sha256 $(sha8 "${XMLPW}"))" "${sb}/out.txt"'
check "weak .env value (ClueCon): length only, no hash" 'grep -qF ".env has: (7 chars, does not meet the password rules)" "${sb}/out.txt"'
check "  sha256 prefix of ClueCon not in output" '! grep -q "$(sha8 ClueCon)" "${sb}/out.txt"'
sb="$(new_sandbox "fp-weak2" "$(rand_hex 24)" "short1234")"
run_validate "${sb}"
check "weak XML value (short1234): length only, no hash" 'grep -qF "XML has:  (9 chars, does not meet the password rules)" "${sb}/out.txt" && ! grep -q "$(sha8 short1234)" "${sb}/out.txt"'

echo "== listen-ip messages (message only, conf listen-ip/ACL untouched)"
GOOD="$(rand_hex 24)"
sb="$(new_sandbox "li-lo" "${GOOD}")"
run_prepare "${sb}"
check "127.0.0.1: says right for same-host (pm2) backends" 'grep -q "right when the backends run on this same host" "${sb}/out.txt"'
check "  says Docker cannot reach it, points to TROUBLESHOOTING" 'grep -q "Docker containers cannot reach 127.0.0.1" "${sb}/out.txt" && grep -q "ESL from Docker" "${sb}/out.txt"'
check "  no longer claims it is fine for Docker" '! grep -q "acceptable for Docker" "${sb}/out.txt"'
for ip in 0.0.0.0 '::'; do
  sb="$(new_sandbox "li-any-$RANDOM" "${GOOD}")"
  sed -i "s/name=\"listen-ip\" value=\"127.0.0.1\"/name=\"listen-ip\" value=\"${ip}\"/" "$(conf_x "${sb}")"
  cp "$(conf_x "${sb}")" "${sb}/before.xml"
  run_prepare "${sb}"; rc=$?
  check "listen-ip ${ip}: reminds esl_clients ACL + firewall (exit ${rc})" 'grep -q "esl_clients ACL" "${sb}/out.txt" && grep -q "firewall" "${sb}/out.txt"'
  check "  listen-ip and ACL lines unchanged" '[[ "$(diff "${sb}/before.xml" "$(conf_x "${sb}")" | grep -c "^[<>]")" == 2 ]] && grep -qF "listen-ip\" value=\"${ip}\"" "$(conf_x "${sb}")" && grep -q "apply-inbound-acl\" value=\"loopback.auto\"" "$(conf_x "${sb}")"'
done

echo "== fs_cli login failure is not reported as FreeSWITCH not running"
GOOD="$(rand_hex 24)"
sb="$(new_sandbox "fc-auth" "${GOOD}")"
run_prepare_with "${sb}" "${AUTHFAIL}"; rc=$?
check "prepare: says fs_cli could not log in (exit ${rc})" '[[ ${rc} -eq 0 ]] && grep -q "fs_cli could not log in" "${sb}/out.txt"'
check "  points to /etc/fs_cli.conf" 'grep -q "/etc/fs_cli.conf" "${sb}/out.txt"'
check "  does not say FreeSWITCH is not running" '! grep -q "FreeSWITCH is not running" "${sb}/out.txt"'
check "  password not in output" 'no_secret_in "${sb}" "${GOOD}"'
sb="$(new_sandbox "fc-after" "${GOOD}")"
run_prepare_with "${sb}" "${AFTERRELOAD}"; rc=$?
check "prepare: reload ok, then fs_cli login fails -> fs_cli hint, no FS-restart hint (exit ${rc})" \
  'grep -q "Configuration reloaded" "${sb}/out.txt" && grep -q "fs_cli could not log in" "${sb}/out.txt" && ! grep -q "may need FS restart" "${sb}/out.txt"'
check "  password not in output" 'no_secret_in "${sb}" "${GOOD}"'
sb="$(new_sandbox "fc-down" "${GOOD}")"
run_prepare "${sb}"
check "prepare: fs_cli fails without login error -> still not running" 'grep -q "FreeSWITCH is not running" "${sb}/out.txt" && ! grep -q "fs_cli could not log in" "${sb}/out.txt"'
sb="$(new_sandbox "fc-val" "${GOOD}" "${GOOD}")"
run_validate_with "${sb}" "${AUTHFAIL}"
check "validate: fs_cli login failure reported as such" 'grep -q "FAIL.*fs_cli could not log in" "${sb}/out.txt" && ! grep -q "password mismatch or FS not running" "${sb}/out.txt"'
check "  password not in output" 'no_secret_in "${sb}" "${GOOD}"'


# ---------------------------------------------------------------------------
# Fix round 2 (review of 193216c): real fs_cli login-failure text (stubs above
# print it), duplicate .env names, TAB before #, FS_ESL_PASSWORD in the shell,
# unsafe characters in the vars.xml values.
# ---------------------------------------------------------------------------
TAB=$'\t'
# set_env SANDBOX NAME RAW_VALUE — replace the NAME= line (value written as is)
set_env() { grep -v "^$2=" "$1/deploy/.env" > "$1/env.tmp"; printf '%s=%s\n' "$2" "$3" >> "$1/env.tmp"; mv "$1/env.tmp" "$1/deploy/.env"; }
VARS_ORIG="$(printf '<include>\n</include>')"
vars_unchanged() { [[ "$(cat "$1/fsconf/vars.xml")" == "${VARS_ORIG}" ]]; }

echo "== lib: fs_cli_login_failed knows the real fs_cli 1.10 text"
# shellcheck source=../lib/esl-password.sh
if ( source "${SRC_SCRIPTS}/lib/esl-password.sh"; fs_cli_login_failed "[ERROR] fs_cli.c:1699 main() Error Connecting [Authentication Error]" ); then
  ok "real text 'Error Connecting [Authentication Error]' detected"; else bad "real text 'Error Connecting [Authentication Error]' detected"; fi
if ( source "${SRC_SCRIPTS}/lib/esl-password.sh"; ! fs_cli_login_failed "[ERROR] fs_cli.c:1699 main() Error Connecting [Socket Connection Error]" ); then
  ok "  a connection error is not a login failure"; else bad "  a connection error is not a login failure"; fi

echo "== duplicate names in .env are refused"
GOOD="$(rand_hex 24)"; OTHER="$(rand_hex 24)"
sb="$(new_sandbox "dup-p" "${GOOD}")"; echo "FS_ESL_PASSWORD=${OTHER}" >> "${sb}/deploy/.env"
run_prepare "${sb}"; rc=$?
check "prepare: FS_ESL_PASSWORD twice refused, conf + vars.xml unchanged (exit ${rc})" '[[ ${rc} -ne 0 && "$(conf_pw "${sb}")" == "ClueCon" ]] && vars_unchanged "${sb}"'
check "  says 'FS_ESL_PASSWORD is set 2 times in .env — keep one line'" 'grep -qF "FS_ESL_PASSWORD is set 2 times in .env — keep one line" "${sb}/out.txt"'
check "  neither password in output" 'no_secret_in "${sb}" "${GOOD}" && no_secret_in "${sb}" "${OTHER}"'
sb="$(new_sandbox "dup-p2" "${GOOD}")"; echo "INTERNAL_API_KEY=$(rand_hex 32)" >> "${sb}/deploy/.env"; echo "ENRS_API_URL=http://127.0.0.1:4100" >> "${sb}/deploy/.env"
run_prepare "${sb}"; rc=$?
check "prepare: INTERNAL_API_KEY + ENRS_API_URL twice refused, both named (exit ${rc})" '[[ ${rc} -ne 0 && "$(conf_pw "${sb}")" == "ClueCon" ]] && vars_unchanged "${sb}" && grep -qF "INTERNAL_API_KEY is set 2 times in .env" "${sb}/out.txt" && grep -qF "ENRS_API_URL is set 2 times in .env" "${sb}/out.txt"'
sb="$(new_sandbox "dup-v" "${GOOD}" "${GOOD}")"; echo "FS_ESL_PASSWORD=${OTHER}" >> "${sb}/deploy/.env"; echo "REDIS_PASSWORD=$(rand_hex 20)" >> "${sb}/deploy/.env"
run_validate "${sb}"
check "validate: FAIL for each name set twice" 'grep -qF "FS_ESL_PASSWORD is set 2 times in .env — keep one line" "${sb}/out.txt" && grep -q "FAIL.*REDIS_PASSWORD is set 2 times" "${sb}/out.txt"'
check "  passwords not in output" 'no_secret_in "${sb}" "${GOOD}" && no_secret_in "${sb}" "${OTHER}"'
sb="$(new_sandbox "dup-v0" "${GOOD}" "${GOOD}")"
run_validate "${sb}"
check "validate: single lines -> PASS 'No name is set twice'" 'grep -q "PASS.*No name is set twice in .env" "${sb}/out.txt"'

echo "== comment after the value: SPACE + # stripped, TAB + # kept (like docker compose)"
GOOD="$(rand_hex 24)"
sb="$(new_sandbox "cm-space" "${GOOD} # (REQUIRED)")"
run_prepare "${sb}"; rc=$?
check "SPACE # comment stripped: accepted, written exactly (exit ${rc})" '[[ ${rc} -eq 0 && "$(conf_pw "${sb}")" == "${GOOD}" ]]'
sb="$(new_sandbox "cm-tab" "${GOOD}${TAB}# (REQUIRED)")"
run_prepare "${sb}"; rc=$?
check "TAB # comment: refused, conf unchanged (exit ${rc})" '[[ ${rc} -ne 0 && "$(conf_pw "${sb}")" == "ClueCon" ]] && grep -q "character that is not allowed" "${sb}/out.txt"'
check "  password not in output" 'no_secret_in "${sb}" "${GOOD}"'
sb="$(new_sandbox "cm-tab-v" "${GOOD}${TAB}# (REQUIRED)" "${GOOD}")"
run_validate "${sb}"
check "validate: TAB # comment is a FAIL, no match PASS" '! grep -q "PASS.*password matches" "${sb}/out.txt" && ! grep -q "PASS.*meets the password rules" "${sb}/out.txt"'

echo "== FS_ESL_PASSWORD set in the shell: validate warns, never shows it"
GOOD="$(rand_hex 24)"; SHELLPW="$(rand_hex 24)"
sb="$(new_sandbox "shell-env" "${GOOD}" "${GOOD}")"
FS_ESL_PASSWORD="${SHELLPW}" run_validate "${sb}"
check "WARN: docker compose will use the shell value instead of .env" 'grep -q "WARN.*FS_ESL_PASSWORD is set in your shell environment.*instead of the one in .env" "${sb}/out.txt" && grep -q "unset FS_ESL_PASSWORD" "${sb}/out.txt"'
check "  shell value not in output" 'no_secret_in "${sb}" "${SHELLPW}"'
check "  validate still checks the .env value (match PASS)" 'grep -q "PASS.*password matches" "${sb}/out.txt"'
sb="$(new_sandbox "shell-none" "${GOOD}" "${GOOD}")"
( unset FS_ESL_PASSWORD; run_validate "${sb}" )
check "no shell value: no warning" '! grep -q "set in your shell environment" "${sb}/out.txt"'

echo "== INTERNAL_API_KEY / ENRS_API_URL with unsafe characters: refused before vars.xml is written"
GOOD="$(rand_hex 24)"
i=0
for mid in '"' "'" '<' '>' '&' ' ' "${TAB}"; do
  i=$((i+1)); K="$(rand_hex 12)${mid}$(rand_hex 12)"; lbl="${mid}"; [[ "${mid}" == "${TAB}" ]] && lbl="TAB"
  sb="$(new_sandbox "ik-${i}" "${GOOD}")"; set_env "${sb}" INTERNAL_API_KEY "${K}"
  run_prepare "${sb}"; rc=$?
  check "INTERNAL_API_KEY with [${lbl}]: refused, vars.xml + conf unchanged (exit ${rc})" '[[ ${rc} -ne 0 && "$(conf_pw "${sb}")" == "ClueCon" ]] && vars_unchanged "${sb}"'
  check "  says generate with openssl rand -hex 32, key not shown" 'grep -q "INTERNAL_API_KEY has a character that is not allowed" "${sb}/out.txt" && grep -q "openssl rand -hex 32" "${sb}/out.txt" && no_secret_in "${sb}" "${K}"'
  sb="$(new_sandbox "url-${i}" "${GOOD}")"; set_env "${sb}" ENRS_API_URL "http://127.0.0.1:4100/a${mid}b"
  run_prepare "${sb}"; rc=$?
  check "ENRS_API_URL with [${lbl}]: refused, vars.xml + conf unchanged (exit ${rc})" '[[ ${rc} -ne 0 && "$(conf_pw "${sb}")" == "ClueCon" ]] && vars_unchanged "${sb}" && grep -q "ENRS_API_URL has a character that is not allowed" "${sb}/out.txt"'
done
K="$(rand_hex 32)"
sb="$(new_sandbox "ik-ok" "${GOOD}")"; set_env "${sb}" INTERNAL_API_KEY "${K}"
run_prepare "${sb}"; rc=$?
check "good INTERNAL_API_KEY + ENRS_API_URL still written to vars.xml (exit ${rc})" '[[ ${rc} -eq 0 ]] && grep -qF "FS_INTERNAL_KEY=${K}\"" "${sb}/fsconf/vars.xml" && grep -qF "ENRS_API_URL=http://127.0.0.1:4100\"" "${sb}/fsconf/vars.xml"'
check "  key not in output" 'no_secret_in "${sb}" "${K}"'


# ---------------------------------------------------------------------------
# Fix round 3 (review of d212721): every assignment form docker compose reads
# (export, leading spaces/TABs, spaces around =, NAME: v) counts as a setting;
# only a plain NAME=value line is accepted. $ ` and backslash refused in the
# vars.xml values; $ in other values compose would change is refused / FAILed.
# ---------------------------------------------------------------------------
# set_line SANDBOX NAME RAW_LINE — drop the plain NAME= line, append RAW_LINE
set_line() { grep -v "^$2=" "$1/deploy/.env" > "$1/env.tmp"; printf '%s\n' "$3" >> "$1/env.tmp"; mv "$1/env.tmp" "$1/deploy/.env"; }
dotenv_value_of() { grep "^$2=" "$1/deploy/.env" | head -1 | cut -d= -f2-; }
FORM_MSG() { echo "$1 is not written as a plain line in .env (export, spaces, TABs or a colon). Write it as $1=value on its own line"; }

echo "== non-plain forms of FS_ESL_PASSWORD are refused (prepare) and FAIL (validate)"
GOOD="$(rand_hex 24)"
i=0
for form in "export %s=%s" " %s=%s" "${TAB}%s=%s" "%s = %s" "%s =%s" "%s: %s" "export${TAB}%s=%s"; do
  i=$((i+1)); line="$(printf "${form}" FS_ESL_PASSWORD "${GOOD}")"
  lbl="${form//%s/X}"; lbl="${lbl//${TAB}/<TAB>}"; lbl="${lbl// /<SP>}"
  sb="$(new_sandbox "form-p-${i}" "${GOOD}")"; set_line "${sb}" FS_ESL_PASSWORD "${line}"
  run_prepare "${sb}"; rc=$?
  check "prepare: [${lbl}] alone refused, conf + vars.xml unchanged (exit ${rc})" '[[ ${rc} -ne 0 && "$(conf_pw "${sb}")" == "ClueCon" ]] && vars_unchanged "${sb}"'
  check "  says 'Write it as FS_ESL_PASSWORD=value on its own line', password not shown" 'grep -qF "$(FORM_MSG FS_ESL_PASSWORD)" "${sb}/out.txt" && no_secret_in "${sb}" "${GOOD}"'
  sb="$(new_sandbox "form-v-${i}" "${GOOD}" "${GOOD}")"; set_line "${sb}" FS_ESL_PASSWORD "${line}"
  run_validate "${sb}"
  check "validate: [${lbl}] is a FAIL, no 'No name is set twice' PASS" 'grep -qF "$(FORM_MSG FS_ESL_PASSWORD)" "${sb}/out.txt" && grep -q "FAIL.*FS_ESL_PASSWORD is not written as a plain line" "${sb}/out.txt" && ! grep -q "PASS.*No name is set twice" "${sb}/out.txt" && no_secret_in "${sb}" "${GOOD}"'
done

echo "== plain line + another form of the same name = set twice"
OTHER="$(rand_hex 24)"
for form in "export %s=%s" " %s=%s" "%s = %s" "%s: %s"; do
  lbl="${form//%s/X}"; lbl="${lbl// /<SP>}"
  sb="$(new_sandbox "dup2-$RANDOM" "${GOOD}")"; printf "${form}\n" FS_ESL_PASSWORD "${OTHER}" >> "${sb}/deploy/.env"
  run_prepare "${sb}"; rc=$?
  check "prepare: plain + [${lbl}] refused as 'set 2 times' (exit ${rc})" '[[ ${rc} -ne 0 && "$(conf_pw "${sb}")" == "ClueCon" ]] && vars_unchanged "${sb}" && grep -qF "FS_ESL_PASSWORD is set 2 times in .env — keep one line" "${sb}/out.txt"'
  check "  neither password in output" 'no_secret_in "${sb}" "${GOOD}" && no_secret_in "${sb}" "${OTHER}"'
done
sb="$(new_sandbox "dup2-v" "${GOOD}" "${GOOD}")"; printf 'export FS_ESL_PASSWORD=%s\n' "${OTHER}" >> "${sb}/deploy/.env"
run_validate "${sb}"
check "validate: plain + export is 'set 2 times' FAIL" 'grep -q "FAIL.*FS_ESL_PASSWORD is set 2 times" "${sb}/out.txt" && no_secret_in "${sb}" "${OTHER}"'

echo "== the other names prepare reads: non-plain forms refused too"
for name in INTERNAL_API_KEY ENRS_API_URL FS_CONF_DIR; do
  sb="$(new_sandbox "form-o-${name}" "${GOOD}")"
  v="$(dotenv_value_of "${sb}" "${name}")"; set_line "${sb}" "${name}" "export ${name}=${v}"
  run_prepare "${sb}"; rc=$?
  check "prepare: export ${name}= refused, nothing written (exit ${rc})" '[[ ${rc} -ne 0 && "$(conf_pw "${sb}")" == "ClueCon" ]] && vars_unchanged "${sb}" && grep -qF "$(FORM_MSG "${name}")" "${sb}/out.txt"'
done
sb="$(new_sandbox "form-o-redis" "${GOOD}" "${GOOD}")"; set_line "${sb}" REDIS_PASSWORD "REDIS_PASSWORD: ${REDIS_SECRET}"
run_validate "${sb}"
check "validate: 'REDIS_PASSWORD: v' is a FAIL, value not shown" 'grep -qF "$(FORM_MSG REDIS_PASSWORD)" "${sb}/out.txt" && no_secret_in "${sb}" "${REDIS_SECRET}"'

echo "== comment lines do not count"
for cm in "#FS_ESL_PASSWORD=%s" "# FS_ESL_PASSWORD=%s" "  #FS_ESL_PASSWORD=%s"; do
  sb="$(new_sandbox "cmline-$RANDOM" "${GOOD}")"
  { printf "${cm}\n" "${OTHER}"; cat "${sb}/deploy/.env"; } > "${sb}/env.tmp"; mv "${sb}/env.tmp" "${sb}/deploy/.env"
  run_prepare "${sb}"; rc=$?
  check "prepare: commented line + plain line accepted, plain value written (exit ${rc})" '[[ ${rc} -eq 0 && "$(conf_pw "${sb}")" == "${GOOD}" ]] && no_secret_in "${sb}" "${OTHER}"'
done
sb="$(new_sandbox "cmline-v" "${GOOD}" "${GOOD}")"; printf '#FS_ESL_PASSWORD=%s\n' "${OTHER}" >> "${sb}/deploy/.env"
run_validate "${sb}"
check "validate: commented line + plain -> 'No name is set twice' PASS + match PASS" 'grep -q "PASS.*No name is set twice" "${sb}/out.txt" && grep -q "PASS.*password matches" "${sb}/out.txt"'
sb="$(new_sandbox "near-name" "${GOOD}")"; printf 'FS_ESL_PASSWORD_OLD=%s\nXFS_ESL_PASSWORD=%s\n' "${OTHER}" "${OTHER}" >> "${sb}/deploy/.env"
run_prepare "${sb}"; rc=$?
check "prepare: FS_ESL_PASSWORD_OLD= / XFS_ESL_PASSWORD= are other names, accepted (exit ${rc})" '[[ ${rc} -eq 0 && "$(conf_pw "${sb}")" == "${GOOD}" ]]'

echo "== \$ backtick backslash in INTERNAL_API_KEY / ENRS_API_URL: refused, vars.xml unchanged"
i=0
BT='`'; BS='\'; DL='$'
for mid in "${DL}" "${DL}${DL}" "${DL}{HOME}" "${BT}" "${BS}"; do
  i=$((i+1)); lbl="${mid//${BS}/<backslash>}"
  for q in none single double; do
    K="$(rand_hex 12)${mid}$(rand_hex 12)"
    case "${q}" in single) KV="'${K}'" ;; double) KV="\"${K}\"" ;; *) KV="${K}" ;; esac
    sb="$(new_sandbox "ikd-${i}-${q}" "${GOOD}")"; set_env "${sb}" INTERNAL_API_KEY "${KV}"
    run_prepare "${sb}"; rc=$?
    check "INTERNAL_API_KEY with [${lbl}] (${q} quotes): refused, vars.xml + conf unchanged (exit ${rc})" '[[ ${rc} -ne 0 && "$(conf_pw "${sb}")" == "ClueCon" ]] && vars_unchanged "${sb}" && grep -q "INTERNAL_API_KEY has a character that is not allowed" "${sb}/out.txt" && no_secret_in "${sb}" "${K}"'
    sb="$(new_sandbox "urld-${i}-${q}" "${GOOD}")"; U="http://127.0.0.1:4100/a${mid}b"
    case "${q}" in single) U="'${U}'" ;; double) U="\"${U}\"" ;; esac
    set_env "${sb}" ENRS_API_URL "${U}"
    run_prepare "${sb}"; rc=$?
    check "ENRS_API_URL with [${lbl}] (${q} quotes): refused, vars.xml + conf unchanged (exit ${rc})" '[[ ${rc} -ne 0 && "$(conf_pw "${sb}")" == "ClueCon" ]] && vars_unchanged "${sb}" && grep -q "ENRS_API_URL has a character that is not allowed" "${sb}/out.txt"'
  done
done

echo "== \$ in FS_CONF_DIR (prepare) and other values validate reads"
sb="$(new_sandbox "confdir-dollar" "${GOOD}")"; set_env "${sb}" FS_CONF_DIR "${sb}/fsconf${DL}X"
run_prepare "${sb}"; rc=$?
check "prepare: FS_CONF_DIR with \$ refused before any write (exit ${rc})" '[[ ${rc} -ne 0 && "$(conf_pw "${sb}")" == "ClueCon" ]] && vars_unchanged "${sb}" && grep -q "FS_CONF_DIR has a \\$ sign" "${sb}/out.txt"'
RP="$(rand_hex 10)${DL}$(rand_hex 10)"
sb="$(new_sandbox "redis-dollar" "${GOOD}" "${GOOD}")"; set_env "${sb}" REDIS_PASSWORD "${RP}"
run_validate "${sb}"
check "validate: REDIS_PASSWORD with \$ (no quotes) is a FAIL, value not shown" 'grep -q "FAIL.*REDIS_PASSWORD has a \\$ sign" "${sb}/out.txt" && no_secret_in "${sb}" "${RP}"'
sb="$(new_sandbox "redis-dollar-dq" "${GOOD}" "${GOOD}")"; set_env "${sb}" REDIS_PASSWORD "\"${RP}\""
run_validate "${sb}"
check "validate: REDIS_PASSWORD with \$ in double quotes is a FAIL" 'grep -q "FAIL.*REDIS_PASSWORD has a \\$ sign" "${sb}/out.txt"'
sb="$(new_sandbox "redis-dollar-sq" "${GOOD}" "${GOOD}")"; set_env "${sb}" REDIS_PASSWORD "'${RP}'"
run_validate "${sb}"
check "validate: REDIS_PASSWORD with \$ in single quotes is fine (compose keeps it as is)" '! grep -q "REDIS_PASSWORD has a" "${sb}/out.txt" && grep -q "PASS.*No \\$ or escapes" "${sb}/out.txt"'
RB="$(rand_hex 10)${BS}n$(rand_hex 10)"
sb="$(new_sandbox "redis-bs-dq" "${GOOD}" "${GOOD}")"; set_env "${sb}" REDIS_PASSWORD "\"${RB}\""
run_validate "${sb}"
check "validate: REDIS_PASSWORD with backslash in double quotes is a FAIL" 'grep -q "FAIL.*REDIS_PASSWORD has a backslash inside double quotes" "${sb}/out.txt" && no_secret_in "${sb}" "${RB}"'
sb="$(new_sandbox "redis-bs-unq" "${GOOD}" "${GOOD}")"; set_env "${sb}" REDIS_PASSWORD "${RB}"
run_validate "${sb}"
check "validate: REDIS_PASSWORD with backslash, no quotes, is fine (compose keeps it as is)" '! grep -q "REDIS_PASSWORD has a" "${sb}/out.txt"'
sb="$(new_sandbox "interp-none" "${GOOD}" "${GOOD}")"
run_validate "${sb}"
check "validate: normal .env -> 'No \$ or escapes' PASS" 'grep -q "PASS.*No \\$ or escapes in .env values" "${sb}/out.txt"'

echo "== FS_ESL_PASSWORD in the shell (kept as a WARN, regression)"
SHELLPW="$(rand_hex 24)"
sb="$(new_sandbox "shell-r3" "${GOOD}" "${GOOD}")"
FS_ESL_PASSWORD="${SHELLPW}" run_validate "${sb}"
check "validate: WARN, not FAIL, shell value not shown" 'grep -q "WARN.*FS_ESL_PASSWORD is set in your shell environment" "${sb}/out.txt" && ! grep -q "FAIL.*shell environment" "${sb}/out.txt" && no_secret_in "${sb}" "${SHELLPW}"'
sb="$(new_sandbox "shell-r3p" "${GOOD}")"
FS_ESL_PASSWORD="${SHELLPW}" run_prepare "${sb}"; rc=$?
# round 5: docker compose would give the backends the shell value -> refused
check "prepare: shell value differs from .env -> refused, conf unchanged, no value shown (exit ${rc})" '[[ ${rc} -ne 0 && "$(conf_pw "${sb}")" == "ClueCon" ]] && grep -q "different FS_ESL_PASSWORD than this script reads" "${sb}/out.txt" && no_secret_in "${sb}" "${SHELLPW}" && no_secret_in "${sb}" "${GOOD}"'

echo "== legit configs still work"
for kind in hex b64; do
  if [[ "${kind}" == hex ]]; then P="$(rand_hex 24)"; else P="$(rand_mixed)"; fi
  sb="$(new_sandbox "legit-${kind}" "${P}")"
  run_prepare "${sb}"; rc=$?
  cp "$(conf_x "${sb}")" "${sb}/first.xml"
  run_prepare "${sb}"; rc2=$?
  check "${kind}: accepted, re-run leaves event_socket.conf.xml byte-identical (exit ${rc}/${rc2})" '[[ ${rc} -eq 0 && ${rc2} -eq 0 && "$(conf_pw "${sb}")" == "${P}" ]] && cmp -s "${sb}/first.xml" "$(conf_x "${sb}")"'
done
sb="$(new_sandbox "legit-example" "${GOOD}")"
cp "${SRC_SCRIPTS}/../.env.example" "${sb}/deploy/.env"
run_validate "${sb}"
check ".env.example: no duplicate / form / \$ FAIL (placeholders FAIL as before)" 'grep -q "PASS.*No name is set twice" "${sb}/out.txt" && grep -q "PASS.*No \\$ or escapes" "${sb}/out.txt" && grep -q "FAIL.*still the placeholder" "${sb}/out.txt"'


# ---------------------------------------------------------------------------
# Fix round 4 (review of 6e743b6): strict whole-file .env lint (SEC-8 #1/#2,
# FS-R4/Q8-1), shell INTERNAL_API_KEY / ENRS_API_URL warning (Q8-2), validate
# compares what docker compose resolves with .env and the FreeSWITCH files.
# ---------------------------------------------------------------------------
NBSP=$'\xc2\xa0'; NEL=$'\xc2\x85'; BOM=$'\xef\xbb\xbf'
# add_line SANDBOX RAW_LINE [top] — add a raw line at the end (or the top) of .env
add_line() {
  if [[ "${3-}" == top ]]; then { printf '%s\n' "$2"; cat "$1/deploy/.env"; } > "$1/env.tmp"
  else { cat "$1/deploy/.env"; printf '%s\n' "$2"; } > "$1/env.tmp"; fi
  mv "$1/env.tmp" "$1/deploy/.env"
}
# refused_clean SANDBOX — prepare failed and wrote nothing
refused_clean() { [[ ${rc} -ne 0 && "$(conf_pw "$1")" == "ClueCon" ]] && vars_unchanged "$1"; }
LINT_FAIL_RE='FAIL.*(line [0-9]+|is set [0-9]+ times)'

echo "== SEC-8 #1: text after a closing quote is refused (compose reads it as another setting)"
GOOD="$(rand_hex 24)"; OTHER="$(rand_hex 24)"; OKEY="$(rand_hex 32)"
for q in DQ SQ; do
  if [[ "${q}" == DQ ]]; then qc='"'; else qc="'"; fi
  for tgt in "FS_ESL_PASSWORD=${OTHER}" "INTERNAL_API_KEY=${OKEY}"; do
    tname="${tgt%%=*}"
    sb="$(new_sandbox "s81-${q}-${tname}" "${GOOD}")"; set_line "${sb}" SERVER_NAME "SERVER_NAME=${qc}omni.invalid${qc} ${tgt}"
    run_prepare "${sb}"; rc=$?
    check "prepare: SERVER_NAME=${q}x${q} ${tname}=... refused, nothing written (exit ${rc})" 'refused_clean "${sb}"'
    check "  names the line and the rule, no value shown" 'grep -qE "line [0-9]+: SERVER_NAME has more text after the closing quote" "${sb}/out.txt" && no_secret_in "${sb}" "${OTHER}" && no_secret_in "${sb}" "${OKEY}" && no_secret_in "${sb}" "${GOOD}"'
    sb="$(new_sandbox "s81v-${q}-${tname}" "${GOOD}" "${GOOD}")"; set_line "${sb}" SERVER_NAME "SERVER_NAME=${qc}omni.invalid${qc} ${tgt}"
    run_validate "${sb}"
    check "validate: same line is a FAIL, no 'No name is set twice' PASS" 'grep -qE "FAIL.*line [0-9]+: SERVER_NAME has more text after the closing quote" "${sb}/out.txt" && ! grep -q "PASS.*No name is set twice" "${sb}/out.txt" && no_secret_in "${sb}" "${OTHER}" && no_secret_in "${sb}" "${OKEY}"'
  done
done

echo "== SEC-8 #1: a value read from a wrong line is never shown (it can hold another setting)"
for nm in SERVER_NAME FS_CONF_DIR; do
  v="$(dotenv_value_of "$(new_sandbox "s81leak-probe-${nm}" "${GOOD}")" "${nm}")"
  sb="$(new_sandbox "s81leak-p-${nm}" "${GOOD}")"; set_line "${sb}" "${nm}" "${nm}=\"${v}\" FS_ESL_PASSWORD=${OTHER}"
  run_prepare "${sb}"; rc=$?
  check "prepare: ${nm}=\"..\" FS_ESL_PASSWORD=.. refused, the other password not shown (exit ${rc})" 'refused_clean "${sb}" && no_secret_in "${sb}" "${OTHER}"'
  sb="$(new_sandbox "s81leak-v-${nm}" "${GOOD}" "${GOOD}")"; set_line "${sb}" "${nm}" "${nm}=\"${v}\" FS_ESL_PASSWORD=${OTHER}"
  run_validate "${sb}"
  check "validate: ${nm} same line: other password not shown, stops after 2b" 'no_secret_in "${sb}" "${OTHER}" && grep -q "FAIL.*Stopped after section 2b" "${sb}/out.txt" && ! grep -q "3. FreeSWITCH Directories" "${sb}/out.txt" && grep -q "RESULT: FAILED" "${sb}/out.txt"'
done
sb="$(new_sandbox "s81leak-clean" "${GOOD}" "${GOOD}")"
run_validate "${sb}"
check "validate: clean .env still runs all sections and shows SERVER_NAME" 'grep -q "3. FreeSWITCH Directories" "${sb}/out.txt" && grep -q "parse_var SERVER_NAME: \[omni.invalid\]" "${sb}/out.txt" && ! grep -q "Stopped after section 2b" "${sb}/out.txt"'

echo "== SEC-8 #2: no-break space (C2 A0) and C2 85 before the name or before = are refused"
for ch in NBSP NEL; do
  if [[ "${ch}" == NBSP ]]; then b="${NBSP}"; else b="${NEL}"; fi
  for where in before-name before-eq; do
    if [[ "${where}" == before-name ]]; then line="${b}FS_ESL_PASSWORD=${OTHER}"; else line="FS_ESL_PASSWORD${b}=${OTHER}"; fi
    sb="$(new_sandbox "s82-${ch}-${where}" "${GOOD}")"; add_line "${sb}" "${line}"
    run_prepare "${sb}"; rc=$?
    check "prepare: ${ch} ${where} refused, nothing written (exit ${rc})" 'refused_clean "${sb}"'
    check "  says 'not plain ASCII' with the line number, no value" 'grep -qE "line [0-9]+ has a character that is not plain ASCII" "${sb}/out.txt" && no_secret_in "${sb}" "${OTHER}" && no_secret_in "${sb}" "${GOOD}"'
    sb="$(new_sandbox "s82v-${ch}-${where}" "${GOOD}" "${GOOD}")"; add_line "${sb}" "${line}"
    run_validate "${sb}"
    check "validate: ${ch} ${where} is a FAIL" 'grep -qE "FAIL.*line [0-9]+ has a character that is not plain ASCII" "${sb}/out.txt" && ! grep -q "PASS.*No name is set twice" "${sb}/out.txt"'
  done
done
sb="$(new_sandbox "s82-val" "${GOOD}")"; add_line "${sb}" "OTHER_NAME=abc${NBSP}def"
run_prepare "${sb}"; rc=$?
# round 5 (tiered lint): only a WARN for a name the scripts do not read
check "prepare: no-break space inside another name's value: WARN, accepted (exit ${rc})" '[[ ${rc} -eq 0 && "$(conf_pw "${sb}")" == "${GOOD}" ]] && grep -qE "WARN.*line [0-9]+: OTHER_NAME has a character that is not plain ASCII" "${sb}/out.txt"'
sb="$(new_sandbox "s82-val2" "${GOOD}")"; add_line "${sb}" "SERVER_NAME=abc${NBSP}def"
run_prepare "${sb}"; rc=$?
check "prepare: no-break space inside SERVER_NAME (read by the scripts) refused (exit ${rc})" 'refused_clean "${sb}" && grep -qE "line [0-9]+: SERVER_NAME has a character that is not plain ASCII" "${sb}/out.txt"'

echo "== FS-R4 / Q8-1: a quote not closed on its line (multi-line value) is refused"
sb="$(new_sandbox "r4-unclosed" "${GOOD}")"
add_line "${sb}" 'CC_ADMIN_NAME="Platform Admin' top; add_line "${sb}" 'FOOTER=end"'
run_prepare "${sb}"; rc=$?
check "prepare: unclosed quote above the password refused, nothing written (exit ${rc})" 'refused_clean "${sb}"'
check "  says line 1 opens a quote that is not closed, no value" 'grep -qF ".env line 1: CC_ADMIN_NAME opens a quote that is not closed on the same line" "${sb}/out.txt" && no_secret_in "${sb}" "${GOOD}"'
sb="$(new_sandbox "r4-unclosed-v" "${GOOD}" "${GOOD}")"
add_line "${sb}" 'CC_ADMIN_NAME="Platform Admin' top; add_line "${sb}" 'FOOTER=end"'
run_validate "${sb}"
check "validate: unclosed quote is a FAIL (no clean pass any more)" 'grep -q "FAIL.*CC_ADMIN_NAME opens a quote" "${sb}/out.txt" && ! grep -q "PASS.*No name is set twice" "${sb}/out.txt"'
sb="$(new_sandbox "r4-unclosed-sq" "${GOOD}")"; add_line "${sb}" "NOTE='it is" top
run_prepare "${sb}"; rc=$?
check "prepare: unclosed single quote refused (exit ${rc})" 'refused_clean "${sb}" && grep -q "NOTE opens a quote that is not closed" "${sb}/out.txt"'
sb="$(new_sandbox "r4-pem" "${GOOD}")"
add_line "${sb}" '-----END PRIVATE KEY-----"' top; add_line "${sb}" 'MIIBVQIBADANBgkqhkiG9w0BAQEFAASCAT8wggE7AgEAAkEA' top; add_line "${sb}" 'TLS_KEY="-----BEGIN PRIVATE KEY-----' top
run_prepare "${sb}"; rc=$?
check "prepare: multi-line PEM-style quoted value refused, each line named (exit ${rc})" 'refused_clean "${sb}" && grep -q "line 1: TLS_KEY opens a quote" "${sb}/out.txt" && grep -q "line 2 is not a plain NAME=value line" "${sb}/out.txt" && grep -q "line 3 is not a plain NAME=value line" "${sb}/out.txt"'

echo "== BOM, lone CR, bare name"
sb="$(new_sandbox "bom" "${GOOD}")"; { printf '%s' "${BOM}"; cat "${sb}/deploy/.env"; } > "${sb}/env.tmp"; mv "${sb}/env.tmp" "${sb}/deploy/.env"
run_prepare "${sb}"; rc=$?
check "prepare: BOM at the start refused (exit ${rc})" 'refused_clean "${sb}" && grep -q "line 1 starts with an invisible byte order mark" "${sb}/out.txt"'
sb="$(new_sandbox "lonecr" "${GOOD}")"; add_line "${sb}" "A_NAME=1${CR}FS_ESL_PASSWORD=${OTHER}"
run_prepare "${sb}"; rc=$?
check "prepare: a CR inside a line refused (exit ${rc})" 'refused_clean "${sb}" && grep -qE "line [0-9]+ has a carriage return" "${sb}/out.txt" && no_secret_in "${sb}" "${OTHER}"'
sb="$(new_sandbox "barename" "${GOOD}")"; add_line "${sb}" "FS_ESL_PASSWORD"
run_prepare "${sb}"; rc=$?
check "prepare: a bare name without = refused (exit ${rc})" 'refused_clean "${sb}" && grep -qE "line [0-9]+ is not a plain NAME=value line" "${sb}/out.txt"'
sb="$(new_sandbox "dup-lines" "${GOOD}")"; add_line "${sb}" "SERVER_NAME=omni2.invalid"
run_prepare "${sb}"; rc=$?
check "prepare: any name set twice (SERVER_NAME) refused, lines named (exit ${rc})" 'refused_clean "${sb}" && grep -qE "SERVER_NAME is set 2 times in .env — keep one line \(lines 1, [0-9]+\)" "${sb}/out.txt"'

echo "== Q8-2: INTERNAL_API_KEY / ENRS_API_URL set in the shell: WARN, never shown"
SHKEY="$(rand_hex 32)"
sb="$(new_sandbox "q82-v" "${GOOD}" "${GOOD}")"
INTERNAL_API_KEY="${SHKEY}" ENRS_API_URL="http://127.0.0.1:4999" run_validate "${sb}"
check "validate: WARN for INTERNAL_API_KEY and ENRS_API_URL in the shell" 'grep -q "WARN.*INTERNAL_API_KEY is set in your shell environment.*instead of the one in .env" "${sb}/out.txt" && grep -q "WARN.*ENRS_API_URL is set in your shell environment" "${sb}/out.txt" && grep -q "unset INTERNAL_API_KEY" "${sb}/out.txt"'
check "  shell key not in output, not a FAIL" 'no_secret_in "${sb}" "${SHKEY}" && ! grep -q "FAIL.*shell environment" "${sb}/out.txt"'
sb="$(new_sandbox "q82-v-empty" "${GOOD}" "${GOOD}")"
INTERNAL_API_KEY="" run_validate "${sb}"
check "validate: WARN also when set to empty in the shell" 'grep -q "WARN.*INTERNAL_API_KEY is set in your shell environment" "${sb}/out.txt"'
sb="$(new_sandbox "q82-v-none" "${GOOD}" "${GOOD}")"
( unset INTERNAL_API_KEY ENRS_API_URL; run_validate "${sb}" )
check "validate: no shell value -> no INTERNAL_API_KEY / ENRS_API_URL warning" '! grep -qE "(INTERNAL_API_KEY|ENRS_API_URL) is set in your shell" "${sb}/out.txt"'
sb="$(new_sandbox "q82-p" "${GOOD}")"; K="$(dotenv_value_of "${sb}" INTERNAL_API_KEY)"
INTERNAL_API_KEY="${SHKEY}" FS_ESL_PASSWORD="${OTHER}" run_prepare "${sb}"; rc=$?
check "prepare: warns for shell INTERNAL_API_KEY + FS_ESL_PASSWORD, refuses (compose differs), nothing written (exit ${rc})" '[[ ${rc} -ne 0 && "$(conf_pw "${sb}")" == "ClueCon" ]] && vars_unchanged "${sb}" && grep -q "WARN.*INTERNAL_API_KEY is set in your shell environment" "${sb}/out.txt" && grep -q "WARN.*FS_ESL_PASSWORD is set in your shell environment" "${sb}/out.txt"'
check "  shell values not in output" 'no_secret_in "${sb}" "${SHKEY}" && no_secret_in "${sb}" "${OTHER}"'

echo "== validate: what docker compose resolves vs .env and the FreeSWITCH files (fake docker)"
FAKED="${WORK}/stub-fakecompose"; mkdir -p "${FAKED}"
{
  echo '#!/usr/bin/env bash'
  echo 'case "$1 $2" in'
  echo '  "compose version") echo "Docker Compose version v0.0.0-fake"; exit 0 ;;'
  echo '  "compose config")'
  echo '    [[ -n "${FAKE_CFG_STDERR:-}" ]] && echo "WARN[0000] The \"${FAKE_CFG_STDERR}\" variable is not set. Defaulting to a blank string." >&2'
  echo '    [[ "${FAKE_CFG_RC:-0}" == 0 ]] || exit "${FAKE_CFG_RC}"'
  # FROM_ENV mode: like real compose, a name set in the environment of the
  # docker process wins over the .env value (FAKE_ENV_* = the .env values)
  echo '    if [[ "${FAKE_CFG_FROM_ENV:-0}" == 1 ]]; then'
  echo '      e="${FS_ESL_PASSWORD-${FAKE_ENV_ESL}}"; k="${INTERNAL_API_KEY-${FAKE_ENV_KEY}}"; u="${ENRS_API_URL-${FAKE_ENV_URL}}"'
  echo '      printf "{\n  \"services\": {\n    \"cc-backend\": {\n      \"environment\": {\n        \"FS_ESL_PASSWORD\": \"%s\"\n      }\n    },\n    \"enrs-backend\": {\n      \"environment\": {\n        \"ENRS_API_URL\": \"%s\",\n        \"ESL_PASSWORD\": \"%s\",\n        \"INTERNAL_API_KEY\": \"%s\"\n      }\n    }\n  }\n}\n" "$e" "$u" "$e" "$k"; exit 0'
  echo '    fi'
  echo '    cat "${FAKE_CFG_JSON}"; exit 0 ;;'
  echo 'esac'
  echo 'exit 1'
} > "${FAKED}/docker"; chmod +x "${FAKED}/docker"
# fake_json FILE CC_ESL ENRS_ESL KEY URL — compose-style indented JSON (a decoy
# service with the same names comes first: only the right service may count)
fake_json() {
  cat > "$1" <<JSON
{
  "name": "deploy",
  "services": {
    "aaa-decoy": {
      "environment": {
        "ESL_PASSWORD": "decoy-value-not-used-0000",
        "INTERNAL_API_KEY": "decoy-value-not-used-0000"
      },
      "image": "x"
    },
    "cc-backend": {
      "command": null,
      "environment": {
        "FS_ESL_HOST": "host.docker.internal",
        "FS_ESL_PASSWORD": "$2",
        "FS_ESL_PORT": "8021"
      },
      "image": "x"
    },
    "enrs-backend": {
      "environment": {
        "ENRS_API_URL": "$5",
        "ESL_PASSWORD": "$3",
        "INTERNAL_API_KEY": "$4"
      },
      "image": "x"
    }
  }
}
JSON
}
STDERR_SECRET="$(rand_hex 16)"
# cmp_sandbox NAME — prepare run (conf + vars.xml written), .env values in E_ESL/E_KEY/E_URL
cmp_sandbox() {
  sb="$(new_sandbox "$1" "${GOOD}")"; run_prepare "${sb}"
  E_ESL="${GOOD}"; E_KEY="$(dotenv_value_of "${sb}" INTERNAL_API_KEY)"; E_URL="$(dotenv_value_of "${sb}" ENRS_API_URL)"
}
run_validate_cfg() { FAKE_CFG_JSON="$1/cfg.json" FAKE_CFG_STDERR="${STDERR_SECRET}" PATH="${FAKED}:${PATH}" bash "$1/deploy/scripts/validate-deployment.sh" > "$1/out.txt" 2>&1; }
CMP_FAIL='FAIL.*docker compose gives'

cmp_sandbox cfg-match; fake_json "${sb}/cfg.json" "${E_ESL}" "${E_ESL}" "${E_KEY}" "${E_URL}"
run_validate_cfg "${sb}"
check "compose = .env = files: 4 PASS (cc-backend + enrs-backend ESL, key, URL), no compose FAIL" '[[ "$(grep -c "PASS.*docker compose gives .* the same value as .env and" "${sb}/out.txt")" == 4 ]] && ! grep -q "${CMP_FAIL}" "${sb}/out.txt"'
check "  compose warnings counted, not shown (stderr text not in output)" 'grep -q "docker compose printed 1 warning line" "${sb}/out.txt" && no_secret_in "${sb}" "${STDERR_SECRET}"'
check "  no value in output" 'no_secret_in "${sb}" "${E_ESL}" && no_secret_in "${sb}" "${E_KEY}"'

cmp_sandbox cfg-esl; fake_json "${sb}/cfg.json" "${OTHER}" "${E_ESL}" "${E_KEY}" "${E_URL}"
run_validate_cfg "${sb}"
check "compose gives cc-backend another ESL password: FAIL vs .env and vs event_socket.conf.xml (names only)" 'grep -q "FAIL.*docker compose gives cc-backend FS_ESL_PASSWORD a different value than FS_ESL_PASSWORD in .env" "${sb}/out.txt" && grep -q "FAIL.*docker compose gives cc-backend FS_ESL_PASSWORD a different value than event_socket.conf.xml" "${sb}/out.txt" && grep -q "PASS.*enrs-backend ESL_PASSWORD the same value" "${sb}/out.txt"'
check "  neither value shown, usual causes shown" 'no_secret_in "${sb}" "${OTHER}" && no_secret_in "${sb}" "${E_ESL}" && grep -q "Usual causes" "${sb}/out.txt"'

cmp_sandbox cfg-empty; fake_json "${sb}/cfg.json" "${E_ESL}" "" "${E_KEY}" "${E_URL}"
run_validate_cfg "${sb}"
check "compose gives enrs-backend an EMPTY ESL password (Q8-1 effect): FAIL" 'grep -q "FAIL.*docker compose gives enrs-backend ESL_PASSWORD a different value than FS_ESL_PASSWORD in .env" "${sb}/out.txt"'

cmp_sandbox cfg-key; fake_json "${sb}/cfg.json" "${E_ESL}" "${E_ESL}" "${SHKEY}" "${E_URL}"
run_validate_cfg "${sb}"
check "compose gives enrs-backend another INTERNAL_API_KEY (shell, Q8-2): FAIL vs .env and vars.xml" 'grep -q "FAIL.*enrs-backend INTERNAL_API_KEY a different value than INTERNAL_API_KEY in .env" "${sb}/out.txt" && grep -q "FAIL.*enrs-backend INTERNAL_API_KEY a different value than vars.xml FS_INTERNAL_KEY" "${sb}/out.txt" && no_secret_in "${sb}" "${SHKEY}" && no_secret_in "${sb}" "${E_KEY}"'

cmp_sandbox cfg-url; fake_json "${sb}/cfg.json" "${E_ESL}" "${E_ESL}" "${E_KEY}" "http://127.0.0.1:4999"
run_validate_cfg "${sb}"
check "compose gives enrs-backend another ENRS_API_URL: FAIL" 'grep -q "FAIL.*enrs-backend ENRS_API_URL a different value than ENRS_API_URL in .env" "${sb}/out.txt"'

cmp_sandbox cfg-vars; fake_json "${sb}/cfg.json" "${E_ESL}" "${E_ESL}" "${E_KEY}" "${E_URL}"
NEWK="$(rand_hex 32)"; sed -i "s/FS_INTERNAL_KEY=[0-9a-f]*\"/FS_INTERNAL_KEY=${NEWK}\"/" "${sb}/fsconf/vars.xml"
run_validate_cfg "${sb}"
check "vars.xml FS_INTERNAL_KEY differs from compose (= .env): FAIL vs vars.xml only" 'grep -q "FAIL.*INTERNAL_API_KEY a different value than vars.xml FS_INTERNAL_KEY" "${sb}/out.txt" && ! grep -q "FAIL.*INTERNAL_API_KEY a different value than INTERNAL_API_KEY in .env" "${sb}/out.txt" && no_secret_in "${sb}" "${NEWK}"'

sb="$(new_sandbox "cfg-novars" "${GOOD}" "${GOOD}")"; E_KEY="$(dotenv_value_of "${sb}" INTERNAL_API_KEY)"
fake_json "${sb}/cfg.json" "${GOOD}" "${GOOD}" "${E_KEY}" "http://127.0.0.1:4100"
run_validate_cfg "${sb}"
check "vars.xml without FS_INTERNAL_KEY: FAIL 'has no value' (prepare not run)" 'grep -q "FAIL.*vars.xml FS_INTERNAL_KEY has no value" "${sb}/out.txt"'

cmp_sandbox cfg-fails; fake_json "${sb}/cfg.json" "${E_ESL}" "${E_ESL}" "${E_KEY}" "${E_URL}"
FAKE_CFG_RC=1 run_validate_cfg "${sb}"
check "docker compose config fails: WARN 'could not check what Docker resolves', its stderr not shown" 'grep -q "WARN.*Could not check what Docker resolves" "${sb}/out.txt" && no_secret_in "${sb}" "${STDERR_SECRET}" && ! grep -q "${CMP_FAIL}" "${sb}/out.txt"'

echo "== validate asks docker compose with the shell as it is (before setting its own variables)"
run_validate_env() { FAKE_CFG_FROM_ENV=1 FAKE_ENV_ESL="${E_ESL}" FAKE_ENV_KEY="${E_KEY}" FAKE_ENV_URL="${E_URL}" PATH="${FAKED}:${PATH}" bash "$1/deploy/scripts/validate-deployment.sh" > "$1/out.txt" 2>&1; }
cmp_sandbox env-none
( unset FS_ESL_PASSWORD INTERNAL_API_KEY ENRS_API_URL; run_validate_env "${sb}" )
check "no shell values: compose (env-aware fake) = .env = files, 4 PASS" '[[ "$(grep -c "PASS.*docker compose gives .* the same value as .env and" "${sb}/out.txt")" == 4 ]] && ! grep -q "${CMP_FAIL}" "${sb}/out.txt"'
SHPW="$(rand_hex 24)"
cmp_sandbox env-esl
( unset INTERNAL_API_KEY ENRS_API_URL; export FS_ESL_PASSWORD="${SHPW}"; run_validate_env "${sb}" )
check "exported FS_ESL_PASSWORD in the shell: compose check FAILs for both backends (WARN + FAIL)" 'grep -q "FAIL.*cc-backend FS_ESL_PASSWORD a different value than FS_ESL_PASSWORD in .env" "${sb}/out.txt" && grep -q "FAIL.*enrs-backend ESL_PASSWORD a different value than event_socket.conf.xml" "${sb}/out.txt" && grep -q "WARN.*FS_ESL_PASSWORD is set in your shell environment" "${sb}/out.txt" && no_secret_in "${sb}" "${SHPW}"'
cmp_sandbox env-key
( unset FS_ESL_PASSWORD ENRS_API_URL; export INTERNAL_API_KEY="${SHKEY}"; run_validate_env "${sb}" )
check "exported INTERNAL_API_KEY in the shell (Q8-2): compose check FAILs vs .env and vars.xml" 'grep -q "FAIL.*enrs-backend INTERNAL_API_KEY a different value than INTERNAL_API_KEY in .env" "${sb}/out.txt" && grep -q "FAIL.*INTERNAL_API_KEY a different value than vars.xml FS_INTERNAL_KEY" "${sb}/out.txt" && grep -q "PASS.*cc-backend FS_ESL_PASSWORD the same value" "${sb}/out.txt" && no_secret_in "${sb}" "${SHKEY}"'
cmp_sandbox env-url
( unset FS_ESL_PASSWORD INTERNAL_API_KEY; export ENRS_API_URL="http://127.0.0.1:4999"; run_validate_env "${sb}" )
check "exported ENRS_API_URL in the shell: compose check FAILs" 'grep -q "FAIL.*enrs-backend ENRS_API_URL a different value than vars.xml ENRS_API_URL" "${sb}/out.txt"'

cmp_sandbox cfg-missing
FAKE_NO_COMPOSE=1 run_validate "${sb}"
check "docker compose not available: WARN 'could not check what Docker resolves'" 'grep -q "WARN.*Could not check what Docker resolves: docker compose is not available" "${sb}/out.txt"'

cmp_sandbox cfg-noservice; printf '{\n  "name": "deploy",\n  "services": {\n    "other": {\n      "image": "x"\n    }\n  }\n}\n' > "${sb}/cfg.json"
run_validate_cfg "${sb}"
check "compose output without the backends: WARN, no PASS" 'grep -q "WARN.*Could not check what Docker resolves: no ESL password" "${sb}/out.txt" && ! grep -q "PASS.*docker compose gives" "${sb}/out.txt"'

echo "== lib: compose_env_value reads only the right service, turns \$\$ back into \$"
J="${WORK}/j.json"; fake_json "${J}" "cc-v" "enrs-v" 'k$$v' "u"
if ( source "${SRC_SCRIPTS}/lib/esl-password.sh"; [[ "$(compose_env_value enrs-backend ESL_PASSWORD < "${J}")" == "enrs-v" && "$(compose_env_value cc-backend FS_ESL_PASSWORD < "${J}")" == "cc-v" && "$(compose_env_value enrs-backend INTERNAL_API_KEY < "${J}")" == 'k$v' ]] ); then
  ok "right service, decoy ignored, \$\$ -> \$"; else bad "right service, decoy ignored, \$\$ -> \$"; fi
if ( source "${SRC_SCRIPTS}/lib/esl-password.sh"; ! compose_env_value cc-backend ESL_PASSWORD < "${J}" >/dev/null ); then
  ok "  name not in that service -> not found (exit 3)"; else bad "  name not in that service -> not found (exit 3)"; fi

echo "== round 4: legit configs still pass the whole-file check"
for form in plain b64 dq sq comment crlf hashline emdash; do
  P="$(rand_hex 24)"; [[ "${form}" == b64 ]] && P="$(rand_mixed)"
  case "${form}" in
    dq) V="\"${P}\"" ;; sq) V="'${P}'" ;; comment) V="${P}   # (REQUIRED)" ;;
    emdash) V="${P}   # (REQUIRED — openssl rand -hex 24)" ;; *) V="${P}" ;;
  esac
  sb="$(new_sandbox "r4-legit-${form}" "${V}")"
  [[ "${form}" == hashline ]] && add_line "${sb}" "#FS_ESL_PASSWORD=${OTHER}" top && add_line "${sb}" "  # INTERNAL_API_KEY=x — old"
  add_line "${sb}" 'INITIAL_ADMIN_NAME="System Administrator"'; add_line "${sb}" ""; add_line "${sb}" "EMPTY_ONE="
  [[ "${form}" == crlf ]] && sed -i 's/$/\r/' "${sb}/deploy/.env"
  run_prepare "${sb}"; rc=$?
  check "prepare ${form}: accepted, written exactly, no ERROR (exit ${rc})" '[[ ${rc} -eq 0 && "$(conf_pw "${sb}")" == "${P}" ]] && ! grep -q "ERROR" "${sb}/out.txt" && no_secret_in "${sb}" "${P}"'
  run_validate "${sb}"
  check "validate ${form}: no .env line FAIL, PASS 'No name is set twice', match PASS" '! grep -qE "${LINT_FAIL_RE}" "${sb}/out.txt" && grep -q "PASS.*No name is set twice" "${sb}/out.txt" && grep -q "PASS.*password matches" "${sb}/out.txt" && no_secret_in "${sb}" "${P}"'
done
sb="$(new_sandbox "r4-example" "${GOOD}")"
KX="$(rand_hex 32)"; RX="$(rand_hex 20)"
sed -E "s|^FS_ESL_PASSWORD=CHANGE_ME_esl_password|FS_ESL_PASSWORD=${GOOD}|; s|^FS_CONF_DIR=[^ ]*|FS_CONF_DIR=${sb}/fsconf|; \
  s|^INTERNAL_API_KEY=REPLACE_WITH_RANDOM_HEX_32|INTERNAL_API_KEY=${KX}|; s|^REDIS_PASSWORD=CHANGE_ME_redis|REDIS_PASSWORD=${RX}|" \
  "${SRC_SCRIPTS}/../.env.example" > "${sb}/deploy/.env"
run_prepare "${sb}"; rc=$?
check "filled .env.example: prepare accepted, password + key written (exit ${rc})" '[[ ${rc} -eq 0 && "$(conf_pw "${sb}")" == "${GOOD}" ]] && grep -qF "FS_INTERNAL_KEY=${KX}\"" "${sb}/fsconf/vars.xml" && no_secret_in "${sb}" "${KX}"'
run_validate "${sb}"
check "filled .env.example: validate has no .env line FAIL" '! grep -qE "${LINT_FAIL_RE}" "${sb}/out.txt" && grep -q "PASS.*No name is set twice" "${sb}/out.txt" && no_secret_in "${sb}" "${RX}"'

fi  # end of the rounds 0-4 sections (ONLY_ROUND5=1 skips them)


# ---------------------------------------------------------------------------
# Round 5 (KF-34 redesign, review of b5f8617): Docker is the source of truth.
# prepare takes the ESL password, INTERNAL_API_KEY and ENRS_API_URL from
# `docker compose config` and refuses on any difference with .env; tiered
# .env lint (structure: ERROR everywhere; value oddities: ERROR for the names
# the scripts read or secrets, WARN for others). Self-contained (helpers of
# its own), so it also runs alone: ONLY_ROUND5=1 (used to run these cases
# against older script versions).
# ---------------------------------------------------------------------------
R5_VARS_ORIG="$(printf '<include>\n</include>')"
r5_x()       { echo "$1/fsconf/autoload_configs/event_socket.conf.xml"; }
r5_clean()   { [[ ${rc} -ne 0 && "$(conf_pw "$1")" == "ClueCon" && "$(cat "$1/fsconf/vars.xml")" == "${R5_VARS_ORIG}" ]]; }
r5_get()     { grep "^$2=" "$1/deploy/.env" | head -1 | cut -d= -f2-; }
r5_drop()    { grep -v "^$2=" "$1/deploy/.env" > "$1/env.tmp"; mv "$1/env.tmp" "$1/deploy/.env"; }
r5_add()     { if [[ "${3-}" == top ]]; then { printf '%s\n' "$2"; cat "$1/deploy/.env"; } > "$1/env.tmp"
               else { cat "$1/deploy/.env"; printf '%s\n' "$2"; } > "$1/env.tmp"; fi; mv "$1/env.tmp" "$1/deploy/.env"; }
r5_json()    { # FILE CC_ESL ENRS_ESL KEY URL
  printf '{\n  "name": "deploy",\n  "services": {\n    "cc-backend": {\n      "environment": {\n        "FS_ESL_PASSWORD": "%s"\n      }\n    },\n    "enrs-backend": {\n      "environment": {\n        "ENRS_API_URL": "%s",\n        "ESL_PASSWORD": "%s",\n        "INTERNAL_API_KEY": "%s"\n      }\n    }\n  }\n}\n' "$2" "$5" "$3" "$4" > "$1"
}
# FAIL lines of validate sections 1, 2 and 2b (the .env / ESL / compose part)
r5_env_fails() { sed -n '/1\. \.env Parsing/,/3\. FreeSWITCH Directories/p' "$1/out.txt" | grep -c "FAIL" || true; }
# fs_cli that answers like a running FreeSWITCH (so section 2 has no fs_cli FAIL)
R5_FSUP="${WORK}/stub-fsup"; mkdir -p "${R5_FSUP}"
printf '#!/usr/bin/env bash\necho "UP 0 years, 0 days, 0 hours"\nexit 0\n' > "${R5_FSUP}/fs_cli"; chmod +x "${R5_FSUP}/fs_cli"
BSL='\'

echo "== round 5 / SEC-9 + FS-R5: backslash inside quotes is refused everywhere (compose reads it as an escape)"
GOOD="$(rand_hex 24)"; OTHER="$(rand_hex 24)"; OKEY="$(rand_hex 32)"
for c in c1 c2 c3 c4 fsr5 fsr5sq; do
  sb="$(new_sandbox "r5-${c}" "${GOOD}")"
  case "${c}" in
    c1)   r5_drop "${sb}" SERVER_NAME; r5_add "${sb}" "SERVER_NAME=\"x${BSL}\" #\" FS_ESL_PASSWORD=${OTHER}" top ;;
    c2)   r5_drop "${sb}" SERVER_NAME; r5_add "${sb}" "SERVER_NAME=\"x${BSL}\" #\" FS_ESL_PASSWORD=${OTHER}" ;;
    c3)   r5_drop "${sb}" SERVER_NAME; r5_add "${sb}" "SERVER_NAME='x${BSL}' #' INTERNAL_API_KEY=${OKEY}" ;;
    c4)   r5_drop "${sb}" SERVER_NAME; r5_add "${sb}" "SERVER_NAME='x${BSL}' #"; r5_add "${sb}" "FS_ESL_PASSWORD=${OTHER}"; r5_add "${sb}" "# '" ;;
    fsr5) r5_add "${sb}" "FS_NOTE=\"abc${BSL}\"" top; r5_add "${sb}" '# end "' ;;
    fsr5sq) r5_add "${sb}" "FS_NOTE='abc${BSL}'" top; r5_add "${sb}" "# end '" ;;
  esac
  cp "${sb}/deploy/.env" "${sb}/env.case"
  run_prepare "${sb}"; rc=$?
  check "prepare ${c}: refused, event_socket.conf.xml + vars.xml unchanged (exit ${rc})" 'r5_clean "${sb}"'
  check "  says 'has a backslash inside quotes' with the line, no value shown" 'grep -qE "line [0-9]+: (SERVER_NAME|FS_NOTE) has a backslash inside quotes" "${sb}/out.txt" && no_secret_in "${sb}" "${GOOD}" && no_secret_in "${sb}" "${OTHER}" && no_secret_in "${sb}" "${OKEY}"'
  sb2="$(new_sandbox "r5-${c}-v" "${GOOD}" "${GOOD}")"; cp "${sb}/env.case" "${sb2}/deploy/.env"
  sed -i "s|${sb}/fsconf|${sb2}/fsconf|g" "${sb2}/deploy/.env"
  run_validate "${sb2}"
  check "validate ${c}: FAIL backslash line, stops after 2b, no value shown" 'grep -qE "FAIL.*has a backslash inside quotes" "${sb2}/out.txt" && grep -q "Stopped after section 2b" "${sb2}/out.txt" && no_secret_in "${sb2}" "${GOOD}" && no_secret_in "${sb2}" "${OTHER}" && no_secret_in "${sb2}" "${OKEY}"'
done
for v in "\"a${BSL}nb\"" "'a${BSL}nb'" "\"${BSL}\"" "\"ab${BSL}${BSL}\""; do
  sb="$(new_sandbox "r5-bsx-$RANDOM" "${GOOD}")"; r5_add "${sb}" "CC_ADMIN_NAME=${v}"
  run_prepare "${sb}"; rc=$?
  check "prepare: CC_ADMIN_NAME=${v} (not a name the scripts read) still refused (exit ${rc})" 'r5_clean "${sb}" && grep -q "CC_ADMIN_NAME has a backslash inside quotes" "${sb}/out.txt"'
done

echo "== round 5 / SEC-9 note: NUL byte refused (value line and comment line)"
for where in value comment; do
  sb="$(new_sandbox "r5-nul-${where}" "${GOOD}")"
  if [[ "${where}" == value ]]; then
    K="$(r5_get "${sb}" INTERNAL_API_KEY)"; r5_drop "${sb}" INTERNAL_API_KEY
    { printf 'INTERNAL_API_KEY=%s' "${K:0:10}"; printf '\000'; printf '%s\n' "${K:10}"; } >> "${sb}/deploy/.env"
  else
    { printf '# '; printf '\000'; printf ' FS_ESL_PASSWORD=%s\n' "${OTHER}"; } >> "${sb}/deploy/.env"
  fi
  run_prepare "${sb}"; rc=$?
  check "prepare: NUL byte in a ${where} line refused, nothing written (exit ${rc})" 'r5_clean "${sb}" && grep -q "has a NUL byte" "${sb}/out.txt" && no_secret_in "${sb}" "${OTHER}"'
  sb2="$(new_sandbox "r5-nul-${where}-v" "${GOOD}" "${GOOD}")"; cp "${sb}/deploy/.env" "${sb2}/deploy/.env"
  sed -i "s|${sb}/fsconf|${sb2}/fsconf|g" "${sb2}/deploy/.env"
  run_validate "${sb2}"
  check "validate: NUL byte (${where}) is a FAIL" 'grep -q "FAIL.*has a NUL byte" "${sb2}/out.txt" && grep -q "Stopped after section 2b" "${sb2}/out.txt"'
done

echo "== round 5 / SEC-9 LOW: \" #\" inside quotes is read like docker compose (part of the value)"
if ( source "${SRC_SCRIPTS}/lib/esl-password.sh"; f="${WORK}/r5-hashq.env"
     printf '%s\n' 'CC_ADMIN_NAME="Ops #1 team"' "SITE='a #b' # c" 'PLAIN=v # c' 'TR=v   ' > "${f}"
     [[ "$(dotenv_value "${f}" CC_ADMIN_NAME)" == "Ops #1 team" && "$(dotenv_value "${f}" SITE)" == "a #b" \
        && "$(dotenv_value "${f}" PLAIN)" == "v" && "$(dotenv_value "${f}" TR)" == "v" ]] ); then
  ok "dotenv_value: \"a #b\" -> a #b, 'a #b' # c -> a #b, v # c -> v, trailing spaces dropped (as compose v5.4.0)"
else bad "dotenv_value: \"a #b\" -> a #b, 'a #b' # c -> a #b, v # c -> v, trailing spaces dropped (as compose v5.4.0)"; fi
sb="$(new_sandbox "r5-hashq" "${GOOD}")"; r5_add "${sb}" 'CC_ADMIN_NAME="Ops #1 team"'
run_prepare "${sb}"; rc=$?
check "prepare: CC_ADMIN_NAME=\"Ops #1 team\" accepted, no ERROR/WARN for it (exit ${rc})" '[[ ${rc} -eq 0 && "$(conf_pw "${sb}")" == "${GOOD}" ]] && ! grep -q "CC_ADMIN_NAME" "${sb}/out.txt"'
sb="$(new_sandbox "r5-hashq-esl" "\"${GOOD} #x\"")"
run_prepare "${sb}"; rc=$?
check "prepare: FS_ESL_PASSWORD=\"<pw> #x\" refused by the password rules (whole quoted text is the value) (exit ${rc})" 'r5_clean "${sb}" && grep -q "character that is not allowed" "${sb}/out.txt" && no_secret_in "${sb}" "${GOOD}"'

echo "== round 5 / AC5: docker compose missing or broken"
sb="$(new_sandbox "r5-nocompose" "${GOOD}")"
FAKE_NO_COMPOSE=1 run_prepare "${sb}"; rc=$?
check "prepare: no docker compose -> refused, nothing written, clear message (exit ${rc})" 'r5_clean "${sb}" && grep -q "docker compose is not available, so this script cannot check" "${sb}/out.txt" && grep -q "Nothing was changed" "${sb}/out.txt"'
sb="$(new_sandbox "r5-nocompose-v" "${GOOD}" "${GOOD}")"
FAKE_NO_COMPOSE=1 run_validate "${sb}"
check "validate: no docker compose -> WARN, no compose PASS" 'grep -q "WARN.*Could not check what Docker resolves: docker compose is not available" "${sb}/out.txt" && ! grep -q "PASS.*docker compose gives" "${sb}/out.txt"'
R5_ERR="$(rand_hex 16)"
sb="$(new_sandbox "r5-broken" "${GOOD}")"
FAKE_CFG_RC=1 FAKE_CFG_STDERR="${R5_ERR}" run_prepare "${sb}"; rc=$?
check "prepare: 'docker compose config' fails -> refused, its stderr not shown (exit ${rc})" 'r5_clean "${sb}" && grep -q "docker compose config. failed" "${sb}/out.txt" && no_secret_in "${sb}" "${R5_ERR}"'
sb="$(new_sandbox "r5-broken-v" "${GOOD}" "${GOOD}")"
FAKE_CFG_RC=1 FAKE_CFG_STDERR="${R5_ERR}" run_validate "${sb}"
check "validate: compose config fails -> WARN, stderr not shown, never PASS" 'grep -q "WARN.*Could not check what Docker resolves: .docker compose config. failed" "${sb}/out.txt" && no_secret_in "${sb}" "${R5_ERR}" && ! grep -q "PASS.*docker compose gives" "${sb}/out.txt"'
sb="$(new_sandbox "r5-warnonly" "${GOOD}")"
FAKE_CFG_STDERR="${R5_ERR}" run_prepare "${sb}"; rc=$?
check "prepare: compose prints a warning but works -> accepted, warning text not shown (exit ${rc})" '[[ ${rc} -eq 0 && "$(conf_pw "${sb}")" == "${GOOD}" ]] && no_secret_in "${sb}" "${R5_ERR}"'
sb="$(new_sandbox "r5-noservice" "${GOOD}")"
printf '{\n  "name": "deploy",\n  "services": {\n    "cc-backend": {\n      "environment": {\n        "FS_ESL_PASSWORD": "x"\n      }\n    }\n  }\n}\n' > "${sb}/cfg.json"
FAKE_CFG_JSON="${sb}/cfg.json" run_prepare "${sb}"; rc=$?
check "prepare: compose output without enrs-backend -> refused 'does not pass' (exit ${rc})" 'r5_clean "${sb}" && grep -q "docker compose does not pass ESL_PASSWORD to enrs-backend" "${sb}/out.txt"'

echo "== round 5: what docker compose resolves must equal .env (prepare refuses on any difference)"
sb="$(new_sandbox "r5-esl2" "${GOOD}")"; K="$(r5_get "${sb}" INTERNAL_API_KEY)"
r5_json "${sb}/cfg.json" "${GOOD}" "${OTHER}" "${K}" "http://127.0.0.1:4100"
FAKE_CFG_JSON="${sb}/cfg.json" run_prepare "${sb}"; rc=$?
check "prepare: cc-backend and enrs-backend ESL passwords differ -> refused (exit ${rc})" 'r5_clean "${sb}" && grep -q "different ESL passwords" "${sb}/out.txt" && no_secret_in "${sb}" "${GOOD}" && no_secret_in "${sb}" "${OTHER}"'
for what in ESL KEY URL; do
  sb="$(new_sandbox "r5-diff-${what}" "${GOOD}")"; K="$(r5_get "${sb}" INTERNAL_API_KEY)"
  case "${what}" in
    ESL) r5_json "${sb}/cfg.json" "${OTHER}" "${OTHER}" "${K}" "http://127.0.0.1:4100"; nm=FS_ESL_PASSWORD ;;
    KEY) r5_json "${sb}/cfg.json" "${GOOD}" "${GOOD}" "${OKEY}" "http://127.0.0.1:4100"; nm=INTERNAL_API_KEY ;;
    URL) r5_json "${sb}/cfg.json" "${GOOD}" "${GOOD}" "${K}" "http://127.0.0.1:4999"; nm=ENRS_API_URL ;;
  esac
  ln="$(grep -n "^${nm}=" "${sb}/deploy/.env" | cut -d: -f1)"
  FAKE_CFG_JSON="${sb}/cfg.json" run_prepare "${sb}"; rc=$?
  check "prepare: compose ${nm} != .env -> refused, names setting + 'line ${ln}', no value (exit ${rc})" 'r5_clean "${sb}" && grep -qF "different ${nm} than this script reads from ${sb}/deploy/.env (line ${ln})" "${sb}/out.txt" && no_secret_in "${sb}" "${GOOD}" && no_secret_in "${sb}" "${OTHER}" && no_secret_in "${sb}" "${OKEY}" && no_secret_in "${sb}" "${K}"'
done

echo "== round 5: empty values"
sb="$(new_sandbox "r5-empty-c" "${GOOD}")"; K="$(r5_get "${sb}" INTERNAL_API_KEY)"
r5_json "${sb}/cfg.json" "${GOOD}" "" "${K}" "http://127.0.0.1:4100"
FAKE_CFG_JSON="${sb}/cfg.json" run_prepare "${sb}"; rc=$?
check "prepare: compose gives enrs-backend an empty ESL_PASSWORD -> refused (exit ${rc})" 'r5_clean "${sb}" && grep -q "docker compose gives enrs-backend an empty ESL_PASSWORD" "${sb}/out.txt"'
for nm in FS_ESL_PASSWORD INTERNAL_API_KEY ENRS_API_URL; do
  for ev in "" '""'; do
    sb="$(new_sandbox "r5-empty-${nm}-$RANDOM" "${GOOD}")"; r5_drop "${sb}" "${nm}"; r5_add "${sb}" "${nm}=${ev}"
    run_prepare "${sb}"; rc=$?
    check "prepare: ${nm}=${ev} (empty) refused, nothing written (exit ${rc})" 'r5_clean "${sb}" && grep -qE "${nm} (is not set|is empty)" "${sb}/out.txt"'
  done
done

echo "== round 5: a name set in the shell (compose would give the backends that value)"
SHPW="$(rand_hex 24)"
sb="$(new_sandbox "r5-shell" "${GOOD}")"
FS_ESL_PASSWORD="${SHPW}" run_prepare "${sb}"; rc=$?
check "prepare: shell FS_ESL_PASSWORD -> WARN + refused, nothing written, no value (exit ${rc})" 'r5_clean "${sb}" && grep -q "WARN.*FS_ESL_PASSWORD is set in your shell environment" "${sb}/out.txt" && grep -q "unset FS_ESL_PASSWORD" "${sb}/out.txt" && no_secret_in "${sb}" "${SHPW}" && no_secret_in "${sb}" "${GOOD}"'
sb="$(new_sandbox "r5-shell-same" "${GOOD}")"
FS_ESL_PASSWORD="${GOOD}" run_prepare "${sb}"; rc=$?
check "prepare: shell value equal to .env -> WARN, accepted (exit ${rc})" '[[ ${rc} -eq 0 && "$(conf_pw "${sb}")" == "${GOOD}" ]] && grep -q "WARN.*FS_ESL_PASSWORD is set in your shell environment" "${sb}/out.txt"'

echo "== round 5 / AC4: legit values in other names are accepted (WARN only)"
AR=$'\xd9\x85\xd8\xaf\xd9\x8a\xd8\xb1 \xd8\xa7\xd9\x84\xd9\x86\xd8\xb8\xd8\xa7\xd9\x85'   # Arabic "system administrator"
ACC=$'Jos\xc3\xa9 M\xc3\xbcller'
for c in arabic accented unquoted-space trailing trailing-comment; do
  sb="$(new_sandbox "r5-legit-${c}" "${GOOD}")"
  case "${c}" in
    arabic)   r5_add "${sb}" "INITIAL_ADMIN_NAME=\"${AR}\""; want="WARN.*INITIAL_ADMIN_NAME has a character that is not plain ASCII" ;;
    accented) r5_add "${sb}" "CC_ADMIN_NAME='${ACC}'"; want="WARN.*CC_ADMIN_NAME has a character that is not plain ASCII" ;;
    unquoted-space) r5_add "${sb}" "INITIAL_ADMIN_NAME=System Administrator"; want="WARN.*INITIAL_ADMIN_NAME has spaces in a value without quotes.*pair of quotes" ;;
    trailing) r5_add "${sb}" "SITE_LABEL=Main office   "; want="WARN.*SITE_LABEL has spaces or TABs at the end of the line. Remove them \(docker compose ignores them\)" ;;
    trailing-comment) r5_add "${sb}" "SITE_LABEL=Main   # the label"; want="" ;;
  esac
  run_prepare "${sb}"; rc=$?
  check "prepare ${c}: accepted, password written, no ERROR (exit ${rc})" '[[ ${rc} -eq 0 && "$(conf_pw "${sb}")" == "${GOOD}" ]] && ! grep -q "ERROR" "${sb}/out.txt"'
  if [[ -n "${want}" ]]; then check "  WARN names the line and the right advice" 'grep -qE "${want}" "${sb}/out.txt"'
  else check "  no WARN for a value + spaces + #comment" '! grep -q "SITE_LABEL" "${sb}/out.txt"'; fi
  run_validate "${sb}"
  check "validate ${c}: no FAIL in sections 1/2b for .env lines, runs on to section 3 (WARN only)" '! grep -qE "FAIL.*(line [0-9]+|is set [0-9]+ times)" "${sb}/out.txt" && grep -q "3. FreeSWITCH Directories" "${sb}/out.txt" && ! grep -q "Stopped after section 2b" "${sb}/out.txt"'
done
for c in trailing space nonascii quote; do
  sb="$(new_sandbox "r5-strict-${c}" "${GOOD}")"; RP="$(r5_get "${sb}" REDIS_PASSWORD)"; r5_drop "${sb}" REDIS_PASSWORD
  case "${c}" in
    trailing) r5_add "${sb}" "REDIS_PASSWORD=${RP}   "; want="REDIS_PASSWORD has spaces or TABs at the end of the line. Remove them" ;;
    space)    r5_add "${sb}" "REDIS_PASSWORD=${RP} x"; want="REDIS_PASSWORD has a space or TAB in its value" ;;
    nonascii) r5_add "${sb}" "REDIS_PASSWORD=\"${RP}${ACC}\""; want="REDIS_PASSWORD has a character that is not plain ASCII" ;;
    quote)    r5_add "${sb}" "REDIS_PASSWORD=${RP}'x"; want="REDIS_PASSWORD has a quote character inside a value without quotes" ;;
  esac
  run_prepare "${sb}"; rc=$?
  check "prepare: ${c} in REDIS_PASSWORD (a secret) still refused, right message, no value (exit ${rc})" 'r5_clean "${sb}" && grep -qF "${want}" "${sb}/out.txt" && no_secret_in "${sb}" "${RP}"'
  [[ "${c}" == trailing ]] && check "  trailing-space message no longer says to add quotes" '! grep "REDIS_PASSWORD has spaces" "${sb}/out.txt" | grep -q "quotes"'
done
sb="$(new_sandbox "r5-tab-sp-hash" "${GOOD}"$'\t'" # (REQUIRED)")"
run_prepare "${sb}"; rc=$?
check "prepare: password + TAB + SPACE # comment (TAB before the comment) refused (exit ${rc})" 'r5_clean "${sb}" && grep -q "FS_ESL_PASSWORD has a space or TAB in its value" "${sb}/out.txt" && no_secret_in "${sb}" "${GOOD}"'
sb="$(new_sandbox "r5-tab-sp-hash-o" "${GOOD}")"; r5_add "${sb}" "SITE_LABEL=Main"$'\t'" # label"
run_prepare "${sb}"; rc=$?
check "prepare: same TAB before ' #' in another name: WARN, accepted (exit ${rc})" '[[ ${rc} -eq 0 && "$(conf_pw "${sb}")" == "${GOOD}" ]] && grep -q "WARN.*SITE_LABEL has spaces in a value without quotes" "${sb}/out.txt"'
sb="$(new_sandbox "r5-strict-server" "${GOOD}")"; r5_drop "${sb}" SERVER_NAME; r5_add "${sb}" "SERVER_NAME=omni invalid"
run_prepare "${sb}"; rc=$?
check "prepare: SERVER_NAME (read by validate) with an unquoted space refused (exit ${rc})" 'r5_clean "${sb}" && grep -q "SERVER_NAME has a space or TAB in its value" "${sb}/out.txt"'

echo "== round 5 / AC3: every shipped deploy/.env.example (filled with valid throwaway values)"
# Versions: from git (git log --all) when this runs inside the repo, or from
# KF34_ENV_HISTORY (a folder of <commit>.env files) for copies without .git.
HIST="${WORK}/env-history"; mkdir -p "${HIST}"
if [[ -n "${KF34_ENV_HISTORY:-}" && -d "${KF34_ENV_HISTORY}" ]]; then
  cp "${KF34_ENV_HISTORY}"/*.env "${HIST}/" 2>/dev/null
elif git -C "${TEST_DIR}" rev-parse --git-dir >/dev/null 2>&1; then
  for c in $(git -C "${TEST_DIR}" log --all --format=%h -- ../../.env.example); do
    git -C "${TEST_DIR}" show "${c}:deploy/.env.example" > "${HIST}/${c}.env" 2>/dev/null || rm -f "${HIST}/${c}.env"
  done
fi
# r5_fill SRC DST SANDBOX — placeholders (CHANGE_ME / REPLACE_WITH) replaced by
# random values, FS_* folders pointed at the sandbox, the names prepare needs
# added when an old version has no such line. Comments after values are kept.
r5_fill() {
  local line nm rest tok suf v seen=" "
  while IFS= read -r line || [[ -n "${line}" ]]; do
    line="${line%$'\r'}"
    if [[ "${line}" =~ ^([A-Za-z_][A-Za-z0-9_]*)=(.*)$ ]]; then
      nm="${BASH_REMATCH[1]}"; rest="${BASH_REMATCH[2]}"; seen+="${nm} "
      tok="${rest%%[ $'\t']*}"; suf="${rest:${#tok}}"; v=""
      case "${nm}" in
        FS_ESL_PASSWORD)  v="${R5H_ESL}" ;;
        INTERNAL_API_KEY) v="${R5H_KEY}" ;;
        FS_CONF_DIR|FS_SCRIPT_DIR|FS_RECORDING_DIR) v="$3/fsconf" ;;
        *) if [[ "${tok}" == *CHANGE_ME* || "${tok}" == *REPLACE_WITH* ]]; then
             if [[ "${nm}" == *PASSWORD* ]]; then v="$(rand_hex 20)"; else v="$(rand_hex 32)"; fi
           fi ;;
      esac
      [[ -n "${v}" ]] && line="${nm}=${v}${suf}"
    fi
    printf '%s\n' "${line}"
  done < "$1" > "$2"
  [[ "${seen}" == *" FS_CONF_DIR "* ]]      || printf 'FS_CONF_DIR=%s/fsconf\n' "$3" >> "$2"
  [[ "${seen}" == *" FS_ESL_PASSWORD "* ]]  || printf 'FS_ESL_PASSWORD=%s\n' "${R5H_ESL}" >> "$2"
  [[ "${seen}" == *" INTERNAL_API_KEY "* ]] || printf 'INTERNAL_API_KEY=%s\n' "${R5H_KEY}" >> "$2"
  [[ "${seen}" == *" ENRS_API_URL "* ]]     || printf 'ENRS_API_URL=http://127.0.0.1:4100\n' >> "$2"
  [[ "${seen}" == *" FS_SCRIPT_DIR "* ]]    || printf 'FS_SCRIPT_DIR=%s/fsconf\n' "$3" >> "$2"
  [[ "${seen}" == *" FS_RECORDING_DIR "* ]] || printf 'FS_RECORDING_DIR=%s/fsconf\n' "$3" >> "$2"
  [[ "${seen}" == *" CC_API_BASE "* ]]      || printf 'CC_API_BASE=/cc/api\n' >> "$2"
  [[ "${seen}" == *" ENRS_API_BASE "* ]]    || printf 'ENRS_API_BASE=/enrs/api\n' >> "$2"
  return 0
}
NHIST=0
for h in "${HIST}"/*.env; do
  [[ -f "${h}" ]] || continue
  NHIST=$((NHIST+1)); c="$(basename "${h}" .env)"
  R5H_ESL="$(rand_hex 24)"; R5H_KEY="$(rand_hex 32)"
  sb="$(new_sandbox "r5-hist-${c}" "${R5H_ESL}")"; r5_fill "${h}" "${sb}/deploy/.env" "${sb}"
  run_prepare "${sb}"; rc=$?
  check "history ${c}: prepare accepted (WARN allowed), password + key written (exit ${rc})" '[[ ${rc} -eq 0 && "$(conf_pw "${sb}")" == "${R5H_ESL}" ]] && grep -qF "FS_INTERNAL_KEY=${R5H_KEY}\"" "${sb}/fsconf/vars.xml" && ! grep -q "ERROR" "${sb}/out.txt" && no_secret_in "${sb}" "${R5H_ESL}" && no_secret_in "${sb}" "${R5H_KEY}"'
  PATH="${R5_FSUP}:${PATH}" run_validate "${sb}"
  check "  validate: no FAIL in sections 1, 2, 2b; compose check 4x PASS; runs on to section 3 (warnings: $(grep -c "WARN" "${sb}/out.txt"))" '[[ "$(r5_env_fails "${sb}")" == 0 && "$(grep -c "PASS.*docker compose gives .* the same value as .env and" "${sb}/out.txt")" == 4 ]] && grep -q "3. FreeSWITCH Directories" "${sb}/out.txt" && no_secret_in "${sb}" "${R5H_ESL}" && no_secret_in "${sb}" "${R5H_KEY}"'
done
if [[ ${NHIST} -gt 0 ]]; then ok "history: ${NHIST} .env.example versions checked"
else echo "  SKIP  history: no git and no KF34_ENV_HISTORY folder (not counted)"; fi

echo "== round 5 / AC6: no secret on any command line (argv of every external tool logged)"
ARGVW="${WORK}/stub-argv"; mkdir -p "${ARGVW}"; ARGV_FILE="${WORK}/argv.log"; : > "${ARGV_FILE}"
for t in sed grep awk tr cut head tail cat cp mv rm mktemp date dirname basename sha256sum openssl wc od diff cmp sort uniq env printf echo tee xargs find chmod chown ls; do
  real="$(PATH="${PATH#"${STUB}:"}" command -v "${t}" 2>/dev/null)" || continue
  [[ "${real}" == /* ]] || continue
  printf '#!/usr/bin/env bash\nprintf "%%s %%s\\n" "%s" "$*" >> "%s"\nexec "%s" "$@"\n' "${t}" "${ARGV_FILE}" "${real}" > "${ARGVW}/${t}"
  chmod +x "${ARGVW}/${t}"
done
sb="$(new_sandbox "r5-argv" "${GOOD}")"; K="$(r5_get "${sb}" INTERNAL_API_KEY)"
ARGV_LOG="${ARGV_FILE}" PATH="${ARGVW}:${PATH}" bash "${sb}/deploy/scripts/prepare-freeswitch.sh" > "${sb}/out.txt" 2>&1; rc=$?
check "prepare (argv logged): accepted, password + key written (exit ${rc}, $(wc -l < "${ARGV_FILE}") tool calls logged)" '[[ ${rc} -eq 0 && "$(conf_pw "${sb}")" == "${GOOD}" ]] && grep -qF "FS_INTERNAL_KEY=${K}\"" "${sb}/fsconf/vars.xml" && [[ "$(wc -l < "${ARGV_FILE}")" -gt 10 ]]'
check "  ESL password and INTERNAL_API_KEY on no command line" '! grep -qF "${GOOD}" "${ARGV_FILE}" && ! grep -qF "${K}" "${ARGV_FILE}"'
: > "${ARGV_FILE}"
ARGV_LOG="${ARGV_FILE}" PATH="${ARGVW}:${PATH}" bash "${sb}/deploy/scripts/validate-deployment.sh" > "${sb}/out.txt" 2>&1
check "validate (argv logged): ESL password and INTERNAL_API_KEY on no command line ($(wc -l < "${ARGV_FILE}") calls)" '[[ "$(wc -l < "${ARGV_FILE}")" -gt 10 ]] && ! grep -qF "${GOOD}" "${ARGV_FILE}" && ! grep -qF "${K}" "${ARGV_FILE}"'
: > "${ARGV_FILE}"; sb="$(new_sandbox "r5-argv-bad" "${GOOD}")"; r5_add "${sb}" "SERVER_NAME=\"x${BSL}\" #\" FS_ESL_PASSWORD=${OTHER}"
ARGV_LOG="${ARGV_FILE}" PATH="${ARGVW}:${PATH}" bash "${sb}/deploy/scripts/prepare-freeswitch.sh" > "${sb}/out.txt" 2>&1
check "prepare refusing a tricky .env (argv logged): no password on a command line" '! grep -qF "${GOOD}" "${ARGV_FILE}" && ! grep -qF "${OTHER}" "${ARGV_FILE}"'

echo "== round 5 / AC7: FreeSWITCH files written as before"
sb="$(new_sandbox "r5-rerun" "${GOOD}")"; cp "$(r5_x "${sb}")" "${sb}/before.xml"
run_prepare "${sb}"; rc=$?; cp "$(r5_x "${sb}")" "${sb}/first.xml"
run_prepare "${sb}"; rc2=$?
check "event_socket.conf.xml: only the password line changed; re-run byte-identical (exit ${rc}/${rc2})" '[[ ${rc} -eq 0 && ${rc2} -eq 0 ]] && [[ "$(diff "${sb}/before.xml" "${sb}/first.xml" | grep -c "^[<>]")" == 2 ]] && cmp -s "${sb}/first.xml" "$(r5_x "${sb}")" && grep -q "listen-ip\" value=\"127.0.0.1\"" "$(r5_x "${sb}")" && grep -q "apply-inbound-acl\" value=\"loopback.auto\"" "$(r5_x "${sb}")"'
# write_var is now pure bash: same bytes as the old sed version (kept here)
old_write_var() {
  local FILE="$1" NAME="$2" VALUE="$3" ESCAPED_VALUE
  ESCAPED_VALUE=$(printf '%s\n' "${VALUE}" | sed 's/[[\.*^$()+?{|]/\\&/g')
  if grep -q "\"${NAME}\"" "${FILE}" 2>/dev/null; then
    sed -i "s|name=\"${NAME}\" data=\"[^\"]*\"|name=\"${NAME}\" data=\"${ESCAPED_VALUE}\"|g" "${FILE}"
  else
    sed -i "s|</include>|  <X-PRE-PROCESS cmd=\"set\" data=\"${NAME}=${ESCAPED_VALUE}\"/>\n</include>|" "${FILE}"
  fi
}
i=0
for shape in default existing update update2 noinclude crlf twoinclude nofinalnl; do
  i=$((i+1)); sb="$(new_sandbox "r5-wv-${shape}" "$(rand_mixed)")"; K="$(r5_get "${sb}" INTERNAL_API_KEY)"; V="${sb}/fsconf/vars.xml"
  case "${shape}" in
    existing)   printf '<include>\n  <X-PRE-PROCESS cmd="set" data="domain=$${local_ip_v4}"/>\n  <X-PRE-PROCESS cmd="set" data="FS_INTERNAL_KEY=old"/>\n</include>\n' > "${V}" ;;
    update)     printf '<include>\n  <X-PRE-PROCESS cmd="set" name="FS_INTERNAL_KEY" data="old1"/>\n  <x name="ENRS_API_URL" data="u"/>\n</include>\n' > "${V}" ;;
    update2)    printf '<include>\n  <a name="FS_INTERNAL_KEY" data="o1"/><b name="FS_INTERNAL_KEY" data="o2"/> name="FS_INTERNAL_KEY" data="open\n  "FS_INTERNAL_KEY"\n</include>\n' > "${V}" ;;
    noinclude)  printf '<root>\n</root>\n' > "${V}" ;;
    crlf)       printf '<include>\r\n  <X-PRE-PROCESS cmd="set" data="a=b"/>\r\n</include>\r\n' > "${V}" ;;
    twoinclude) printf '<include></include>\n<include>\n</include>x</include>\n' > "${V}" ;;
    nofinalnl)  printf '<include>\n</include>' > "${V}" ;;
  esac
  cp "${V}" "${sb}/old.xml"
  if [[ "${shape}" == crlf ]]; then
    # expected bytes written out (= GNU sed on Linux, the deploy target; the
    # MSYS sed of Git Bash would also drop the CRs, the product keeps them)
    printf '<include>\r\n  <X-PRE-PROCESS cmd="set" data="a=b"/>\r\n  <X-PRE-PROCESS cmd="set" data="FS_INTERNAL_KEY=%s"/>\n  <X-PRE-PROCESS cmd="set" data="ENRS_API_URL=http://127.0.0.1:4100"/>\n</include>\r\n' "${K}" > "${sb}/old.xml"
  else
    old_write_var "${sb}/old.xml" FS_INTERNAL_KEY "${K}"; old_write_var "${sb}/old.xml" ENRS_API_URL "http://127.0.0.1:4100"
  fi
  run_prepare "${sb}"; rc=$?
  check "vars.xml shape '${shape}': prepare writes the same bytes as the old sed write_var (exit ${rc})" '[[ ${rc} -eq 0 ]] && cmp -s "${sb}/old.xml" "${V}"'
done

echo ""
echo "RESULT: ${PASSED} passed, ${FAILED} failed"
if [[ ${FAILED} -eq 0 ]]; then exit 0; else exit 1; fi
