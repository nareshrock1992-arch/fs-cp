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
for t in fs_cli docker docker-compose curl timeout; do
  printf '#!/usr/bin/env bash\nexit 1\n' > "${STUB}/${t}"
  chmod +x "${STUB}/${t}"
done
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
check "prepare: writes the .env value, not the shell value (exit ${rc})" '[[ ${rc} -eq 0 && "$(conf_pw "${sb}")" == "${GOOD}" ]] && no_secret_in "${sb}" "${SHELLPW}"'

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

echo ""
echo "RESULT: ${PASSED} passed, ${FAILED} failed"
if [[ ${FAILED} -eq 0 ]]; then exit 0; else exit 1; fi
