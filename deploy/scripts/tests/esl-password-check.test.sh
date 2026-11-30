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

echo ""
echo "RESULT: ${PASSED} passed, ${FAILED} failed"
if [[ ${FAILED} -eq 0 ]]; then exit 0; else exit 1; fi
