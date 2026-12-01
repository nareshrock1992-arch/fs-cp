#!/usr/bin/env bash
# compose-parity.test.sh — KF-34: real docker compose vs the deploy scripts.
#
# For each case it builds a scratch folder with a .env, a temp FreeSWITCH conf
# dir and a minimal compose file whose environment mirrors
# deploy/docker-compose.yml (ESL_PASSWORD/FS_ESL_PASSWORD: ${FS_ESL_PASSWORD},
# INTERNAL_API_KEY, ENRS_API_URL, REDIS_PASSWORD, FS_CONF_DIR). Then:
#   1. runs prepare-freeswitch.sh and validate-deployment.sh (copies, stub
#      fs_cli/docker/curl/... on their PATH, so they touch nothing real)
#   2. docker compose config --format json   (value docker compose computes)
#   3. docker compose run --rm  (value the CONTAINER really gets)
# and compares sha256 prefixes only. Values are never printed.
#
# Pass rule: every value the scripts ACCEPT equals the container value; every
# case where docker compose changes the value is REFUSED (or, for a name set
# in the shell, prepare + validate WARN). Each case also has an expected
# outcome. validate-deployment.sh runs with a docker that passes only
# "compose version/config" to the real docker, so its own compose check is
# tested too: 4x PASS for accepted cases, FAIL where compose changes a value
# (ROUND4=0 skips these checks, e.g. for a commit before round 4).
#
# Needs: docker with Compose v2+, the image below already on the machine (no
# pull, no network: network_mode none), bash, sha256sum; node (optional, for
# the config JSON). Cleans up its own scratch projects only (down -v).
#
# Usage:  bash deploy/scripts/tests/compose-parity.test.sh
#         PARITY_IMAGE=alpine:3 bash deploy/scripts/tests/compose-parity.test.sh
#         PARITY_ONLY='shell' bash deploy/scripts/tests/compose-parity.test.sh

set -uo pipefail

TEST_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SRC_SCRIPTS="$(cd "${TEST_DIR}/.." && pwd)"
IMAGE="${PARITY_IMAGE:-redis:7-alpine}"
DOCKER_BIN="$(command -v docker)" || { echo "docker not found"; exit 2; }
"${DOCKER_BIN}" image inspect "${IMAGE}" >/dev/null 2>&1 \
  || { echo "image ${IMAGE} is not on this machine (this test never pulls)"; exit 2; }
HAVE_NODE=0; command -v node >/dev/null 2>&1 && HAVE_NODE=1

WORK="$(mktemp -d)"
PREFIX="kf34parity$$"
REPORT="${WORK}/report.txt"; : > "${REPORT}"
SECRETS=()
say() { printf '%s\n' "$*" >> "${REPORT}"; }

# docker compose in a scratch deploy folder (cwd = project dir, .env there)
dc() { local dir="$1" proj="$2"; shift 2; ( cd "${dir}" && MSYS_NO_PATHCONV=1 "${DOCKER_BIN}" compose -p "${proj}" "$@" ); }

cleanup() {
  local d
  for d in "${WORK}"/c-*; do
    [[ -d "${d}/deploy" ]] || continue
    dc "${d}/deploy" "${PREFIX}$(basename "${d}" | tr -d -- '-')" down -v --remove-orphans >/dev/null 2>&1 || true
  done
  rm -rf "${WORK}"
}
trap cleanup EXIT

PASSED=0; FAILED=0
ok()  { say "  ok    $1"; PASSED=$((PASSED+1)); }
bad() { say "  FAIL  $1"; FAILED=$((FAILED+1)); }

hex()   { od -An -N"$1" -tx1 /dev/urandom | tr -d ' \n'; }
sha8()  { printf '%s' "$1" | sha256sum | cut -c1-8; }
mk()    { printf -v "$1" "%s" "$2"; SECRETS+=("$2"); }

# Stub tools for the scripts only (the test itself uses DOCKER_BIN).
STUB="${WORK}/stub-bin"; mkdir -p "${STUB}"
for t in fs_cli docker docker-compose curl timeout redis-cli psql; do
  printf '#!/usr/bin/env bash\nexit 1\n' > "${STUB}/${t}"; chmod +x "${STUB}/${t}"
done
# validate-deployment.sh gets a docker that only passes "compose version" and
# "compose config" to the real docker (no container is started by validate),
# so its "what docker compose resolves" check runs against real compose.
CFGSTUB="${WORK}/stub-cfg"; mkdir -p "${CFGSTUB}"
{
  echo '#!/usr/bin/env bash'
  echo 'case "$1 $2" in'
  printf '  "compose version"|"compose config") MSYS_NO_PATHCONV=1 exec "%s" "$@" ;;\n' "${DOCKER_BIN}"
  echo 'esac'
  echo 'exit 1'
} > "${CFGSTUB}/docker"; chmod +x "${CFGSTUB}/docker"

SAMPLE_CONF='<configuration name="event_socket.conf" description="Socket Client">
  <settings>
    <param name="nat-map" value="false"/>
    <param name="listen-ip" value="127.0.0.1"/>
    <param name="listen-port" value="8021"/>
    <param name="password" value="ClueCon"/>
    <param name="apply-inbound-acl" value="loopback.auto"/>
  </settings>
</configuration>'

TAB=$'\t'; DL='$'; BT='`'; BS='\'

# ---- per-case .env lines (defaults reset before every case) ----------------
defaults() {
  mk G_ESL "$(hex 24)"; mk G_KEY "$(hex 32)"; G_URL="http://127.0.0.1:4100"
  mk G_REDIS "$(hex 20)"; mk OTHER "$(hex 24)"
  L_ESL="FS_ESL_PASSWORD=${G_ESL}"; L_KEY="INTERNAL_API_KEY=${G_KEY}"; L_URL="ENRS_API_URL=${G_URL}"
  L_REDIS="REDIS_PASSWORD=${G_REDIS}"; L_CONF="FS_CONF_DIR=@SB@/fsconf"
  L_PRE=""; L_POST=""; CRLF=0; SHELLPW=""; SHELLKEY=""; SHELLURL=""; L_SERVER="SERVER_NAME=omni.invalid"
}

# shell_env — the shell-provided names of the case (run in a subshell: unset
# all three, then export the ones the case sets)
shell_env() {
  unset FS_ESL_PASSWORD INTERNAL_API_KEY ENRS_API_URL
  [[ -n "${SHELLPW}" ]]  && export FS_ESL_PASSWORD="${SHELLPW}"
  [[ -n "${SHELLKEY}" ]] && export INTERNAL_API_KEY="${SHELLKEY}"
  [[ -n "${SHELLURL}" ]] && export ENRS_API_URL="${SHELLURL}"
  return 0
}

conf_pw()  { grep 'name="password"' "$1/fsconf/autoload_configs/event_socket.conf.xml" | head -1 | sed -E 's/.*value="([^"]*)".*/\1/'; }
vars_get() { grep -o "data=\"$2=[^\"]*\"" "$1/fsconf/vars.xml" | head -1 | sed -E "s/^data=\"$2=//; s/\"\$//"; }

# hashes NAME=sha8 lines from the container / from compose config
container_hashes() {
  dc "$1" "$2" run --rm -T --no-deps t sh -c \
    'for n in ESL_PASSWORD FS_ESL_PASSWORD INTERNAL_API_KEY ENRS_API_URL REDIS_PASSWORD FS_CONF_DIR; do eval "v=\${$n-}"; printf "%s=%s\n" "$n" "$(printf %s "$v" | sha256sum | cut -c1-8)"; done' \
    2>>"$1/compose-stderr.txt" | tr -d '\r'
}
config_hashes() {
  [[ "${HAVE_NODE}" -eq 1 ]] || { echo "node=missing"; return; }
  dc "$1" "$2" config --format json 2>>"$1/compose-stderr.txt" | node -e '
    let s=""; process.stdin.on("data",d=>s+=d).on("end",()=>{
      const c=require("crypto"); let e={};
      try { e=JSON.parse(s).services.t.environment||{}; } catch(x) { console.log("config=ERR"); return; }
      for (const n of ["ESL_PASSWORD","FS_ESL_PASSWORD","INTERNAL_API_KEY","ENRS_API_URL","REDIS_PASSWORD","FS_CONF_DIR"]) {
        const v=(e[n]==null?"":String(e[n])).replace(/\$\$/g,"$");   // config output escapes $ as $$
        console.log(n+"="+c.createHash("sha256").update(v).digest("hex").slice(0,8));
      }});'
}
hget() { printf '%s\n' "$1" | grep "^$2=" | head -1 | cut -d= -f2; }

ROWS=0; R_ACC_EQ=0; R_REF=0; R_WARN=0; R_DIFF_REF=0; R_BAD=0

# run_case ID LABEL EXPECT(accept|refuse|warn) TARGET(ESL|KEY|URL|CONF|REDIS) INTENDED
run_case() {
  local id="$1" label="$2" expect="$3" target="$4" intended="$5"
  # PARITY_ONLY=<regex>: run only the cases whose label matches (quick re-check)
  [[ -z "${PARITY_ONLY:-}" || "${label}" =~ ${PARITY_ONLY} ]] || return 0
  local d="${WORK}/c-${id}" proj="${PREFIX}c${id}" rc_p rc_v outcome
  mkdir -p "${d}/deploy" "${d}/fsconf/autoload_configs"
  cp -r "${SRC_SCRIPTS}" "${d}/deploy/scripts"
  find "${d}/deploy/scripts" -name '*.sh' -exec sed -i 's/\r$//' {} +
  sed -i 's/^\[\[ "\${EUID}" -eq 0 \]\].*$/: # root check removed for test/' "${d}/deploy/scripts/prepare-freeswitch.sh"
  printf '<include>\n</include>\n' > "${d}/fsconf/vars.xml"
  printf '%s\n' "${SAMPLE_CONF}" > "${d}/fsconf/autoload_configs/event_socket.conf.xml"
  cp "${d}/fsconf/vars.xml" "${d}/vars.orig"
  {
    [[ -n "${L_PRE}" ]] && printf '%s\n' "${L_PRE}"
    printf '%s\n' "${L_SERVER}"
    printf '%s\n' "${L_CONF//@SB@/${d}}"
    echo "FS_SCRIPT_DIR=${d}/fsconf"
    echo "FS_RECORDING_DIR=${d}/fsconf"
    echo "FS_ESL_PORT=8021"
    printf '%s\n' "${L_ESL}" "${L_REDIS}" "${L_KEY}" "${L_URL}"
    echo "CC_API_BASE=/cc/api"
    echo "ENRS_API_BASE=/enrs/api"
    echo "ENRS_BACKEND_PORT=4100"
    echo "CC_BACKEND_PORT=4000"
    [[ -n "${L_POST}" ]] && printf '%s\n' "${L_POST}"
  } > "${d}/deploy/.env"
  [[ "${CRLF}" -eq 1 ]] && sed -i 's/$/\r/' "${d}/deploy/.env"
  cat > "${d}/deploy/compose.yml" <<YAML
services:
  t:
    image: ${IMAGE}
    pull_policy: never
    network_mode: none
    environment:
      ESL_PASSWORD: \${FS_ESL_PASSWORD}
      FS_ESL_PASSWORD: \${FS_ESL_PASSWORD}
      INTERNAL_API_KEY: \${INTERNAL_API_KEY}
      ENRS_API_URL: \${ENRS_API_URL}
      REDIS_PASSWORD: \${REDIS_PASSWORD}
      FS_CONF_DIR: \${FS_CONF_DIR}
  # same wiring as deploy/docker-compose.yml, for validate's compose check
  # (never started: only "docker compose config" reads them)
  cc-backend:
    image: ${IMAGE}
    pull_policy: never
    network_mode: none
    environment:
      FS_ESL_PASSWORD: \${FS_ESL_PASSWORD}
  enrs-backend:
    image: ${IMAGE}
    pull_policy: never
    network_mode: none
    environment:
      ESL_PASSWORD: \${FS_ESL_PASSWORD}
      INTERNAL_API_KEY: \${INTERNAL_API_KEY}
      ENRS_API_URL: \${ENRS_API_URL}
YAML

  # 1. the scripts (stubbed tools; shell-provided names only when the case says
  #    so). validate's docker passes only "compose version/config" to the real one.
  ( shell_env; PATH="${STUB}:${PATH}" bash "${d}/deploy/scripts/prepare-freeswitch.sh" ) > "${d}/out-prep.txt" 2>&1; rc_p=$?
  ( shell_env; cd "${d}/deploy" && COMPOSE_PROJECT_NAME="${proj}v" PATH="${CFGSTUB}:${STUB}:${PATH}" bash "${d}/deploy/scripts/validate-deployment.sh" ) > "${d}/out-val.txt" 2>&1; rc_v=$?

  # 2 + 3. docker compose config and the real container
  local cfg ctr
  cfg="$(shell_env; config_hashes "${d}/deploy" "${proj}")"
  ctr="$(shell_env; container_hashes "${d}/deploy" "${proj}")"
  dc "${d}/deploy" "${proj}" down -v --remove-orphans >/dev/null 2>&1 || true

  local cname script_val="" script_sha="-" accepted
  case "${target}" in
    ESL)   cname=FS_ESL_PASSWORD ;;
    KEY)   cname=INTERNAL_API_KEY ;;
    URL)   cname=ENRS_API_URL ;;
    CONF)  cname=FS_CONF_DIR ;;
    REDIS) cname=REDIS_PASSWORD ;;
  esac
  local c_sha cf_sha i_sha
  c_sha="$(hget "${ctr}" "${cname}")"; cf_sha="$(hget "${cfg}" "${cname}")"
  intended="${intended//@SB@/${d}}"; i_sha="$(sha8 "${intended}")"

  # what the scripts decided and wrote / read
  if [[ "${target}" == REDIS ]]; then
    if grep -qE "FAIL.*REDIS_PASSWORD (is set [0-9]+ times|is not written|has a)" "${d}/out-val.txt"; then accepted=0; else accepted=1
      script_val="$( source "${d}/deploy/scripts/lib/esl-password.sh"; dotenv_value "${d}/deploy/.env" REDIS_PASSWORD )"
    fi
  else
    if [[ ${rc_p} -eq 0 ]]; then accepted=1
      case "${target}" in
        ESL)  script_val="$(conf_pw "${d}")" ;;
        KEY)  script_val="$(vars_get "${d}" FS_INTERNAL_KEY)" ;;
        URL)  script_val="$(vars_get "${d}" ENRS_API_URL)" ;;
        CONF) script_val="${d}/fsconf" ;;
      esac
    else accepted=0; fi
  fi
  [[ ${accepted} -eq 1 ]] && script_sha="$(sha8 "${script_val}")"

  local verdict="ok" why=""
  local compose_changed=0; [[ "${c_sha}" != "${i_sha}" ]] && compose_changed=1
  # validate's own check of what docker compose resolves (round 4)
  local vcmp="none"
  if grep -q "FAIL.*docker compose gives" "${d}/out-val.txt"; then vcmp="FAIL"
  elif grep -q "WARN.*Could not check what Docker resolves" "${d}/out-val.txt"; then vcmp="WARN"
  elif grep -q "PASS.*docker compose gives" "${d}/out-val.txt"; then vcmp="PASS"; fi
  if [[ "${expect}" == warn ]]; then
    outcome="ACCEPTED+WARN"
    # prepare writes the .env value; the container gets the shell value;
    # prepare + validate must WARN, validate's compose check must FAIL
    local sname="${cname}" sval cctr="${cname}"
    case "${target}" in ESL) sval="${SHELLPW}"; cctr=ESL_PASSWORD ;; KEY) sval="${SHELLKEY}" ;; URL) sval="${SHELLURL}" ;; esac
    [[ ${accepted} -eq 1 && "${script_sha}" == "${i_sha}" ]] || { verdict="FAIL"; why+=" prepare-did-not-write-.env-value"; }
    [[ "$(hget "${ctr}" "${cctr}")" == "$(sha8 "${sval}")" ]] || { verdict="FAIL"; why+=" container-not-shell-value"; }
    grep -q "WARN.*${sname} is set in your shell environment" "${d}/out-val.txt" || { verdict="FAIL"; why+=" no-validate-WARN"; }
    if [[ "${ROUND4:-1}" -eq 1 ]]; then
      grep -q "WARN.*${sname} is set in your shell environment" "${d}/out-prep.txt" || { verdict="FAIL"; why+=" no-prepare-WARN"; }
      [[ "${vcmp}" == FAIL ]] || { verdict="FAIL"; why+=" validate-compose-check-not-FAIL"; }
    fi
    R_WARN=$((R_WARN+1))
  elif [[ ${accepted} -eq 1 ]]; then
    outcome="ACCEPTED"
    [[ "${expect}" == accept ]] || { verdict="FAIL"; why+=" expected-refuse"; }
    [[ "${script_sha}" == "${c_sha}" ]] || { verdict="FAIL"; why+=" script!=container"; }
    [[ "${HAVE_NODE}" -eq 0 || "${script_sha}" == "${cf_sha}" ]] || { verdict="FAIL"; why+=" script!=config"; }
    if [[ "${target}" == ESL ]]; then
      [[ "$(hget "${ctr}" ESL_PASSWORD)" == "${c_sha}" ]] || { verdict="FAIL"; why+=" ESL_PASSWORD!=FS_ESL_PASSWORD"; }
      grep -q "PASS.*password matches .env FS_ESL_PASSWORD" "${d}/out-val.txt" || { verdict="FAIL"; why+=" validate-no-match-PASS"; }
    fi
    # validate: real compose resolves the same values as .env and the files
    if [[ "${ROUND4:-1}" -eq 1 ]]; then
      [[ "${vcmp}" == PASS && "$(grep -c "PASS.*docker compose gives" "${d}/out-val.txt")" -eq 4 ]] \
        || { verdict="FAIL"; why+=" validate-compose-check-not-4xPASS(${vcmp})"; }
    fi
    [[ "${verdict}" == ok ]] && R_ACC_EQ=$((R_ACC_EQ+1))
  else
    outcome="REFUSED"
    [[ "${expect}" == refuse ]] || { verdict="FAIL"; why+=" expected-accept"; }
    if [[ "${target}" != REDIS ]]; then
      [[ "$(conf_pw "${d}")" == "ClueCon" ]] && cmp -s "${d}/vars.orig" "${d}/fsconf/vars.xml" \
        || { verdict="FAIL"; why+=" files-changed-on-refuse"; }
    fi
    # compose changed an ESL/key/URL value: validate's compose check must say so too
    if [[ "${ROUND4:-1}" -eq 1 && ${compose_changed} -eq 1 && "${target}" =~ ^(ESL|KEY|URL)$ && "${vcmp}" != FAIL ]]; then
      verdict="FAIL"; why+=" validate-compose-check-not-FAIL(${vcmp})"
    fi
    R_REF=$((R_REF+1)); [[ ${compose_changed} -eq 1 ]] && R_DIFF_REF=$((R_DIFF_REF+1))
  fi
  # global rule: compose changed the value but the scripts accepted it
  if [[ "${outcome}" == ACCEPTED && ${compose_changed} -eq 1 && "${script_sha}" != "${c_sha}" ]]; then verdict="FAIL"; why+=" ACCEPTED-BUT-COMPOSE-DIFFERS"; fi
  [[ "${verdict}" == ok ]] || R_BAD=$((R_BAD+1))
  ROWS=$((ROWS+1))
  say "$(printf '%-3s %-46s %-7s %-14s intended=%s config=%s container=%s script=%s compose-changed=%s validate-compose=%s %s%s' \
    "${id}" "${label}" "${expect}" "${outcome}" "${i_sha}" "${cf_sha:-n/a}" "${c_sha:-none}" "${script_sha}" \
    "$([[ ${compose_changed} -eq 1 ]] && echo yes || echo no)" "${vcmp}" "${verdict}" "${why}")"
  if [[ "${verdict}" == ok ]]; then ok "case ${id} ${label}"; else bad "case ${id} ${label}:${why}"; fi
  # container exit / prepare exit for the record (no values)
  say "      prepare exit ${rc_p}, validate exit ${rc_v}, container lines $(printf '%s\n' "${ctr}" | grep -c '=')"
}

say "compose-parity: image ${IMAGE}, $("${DOCKER_BIN}" compose version 2>/dev/null | head -1), node=${HAVE_NODE}"
say "columns: id case expect outcome | sha256 prefixes: intended (.env value as meant), docker compose config, container env, value the scripts wrote/read"
n=0; next() { n=$((n+1)); defaults; }

next; run_case $n "plain hex" accept ESL "${G_ESL}"
next; mk MIX "$(hex 12)/+=Ab.-_@%:,~9"; L_ESL="FS_ESL_PASSWORD=${MIX}"; run_case $n "base64-like (/+=@%:,~)" accept ESL "${MIX}"
next; L_ESL="FS_ESL_PASSWORD=\"${G_ESL}\""; run_case $n "double quoted" accept ESL "${G_ESL}"
next; L_ESL="FS_ESL_PASSWORD='${G_ESL}'"; run_case $n "single quoted" accept ESL "${G_ESL}"
next; L_ESL="FS_ESL_PASSWORD=${G_ESL} # (REQUIRED)"; run_case $n "value + SPACE # comment" accept ESL "${G_ESL}"
next; CRLF=1; run_case $n "CRLF .env" accept ESL "${G_ESL}"
next; L_PRE="#FS_ESL_PASSWORD=${OTHER}"; run_case $n "#NAME= comment line + plain" accept ESL "${G_ESL}"
next; L_ESL="export FS_ESL_PASSWORD=${G_ESL}"; run_case $n "export NAME= alone" refuse ESL "${G_ESL}"
next; L_POST="export FS_ESL_PASSWORD=${OTHER}"; run_case $n "plain + export (2 lines)" refuse ESL "${G_ESL}"
next; L_POST="FS_ESL_PASSWORD=${OTHER}"; run_case $n "plain twice" refuse ESL "${G_ESL}"
next; L_ESL=" FS_ESL_PASSWORD=${G_ESL}"; run_case $n "leading space" refuse ESL "${G_ESL}"
next; L_ESL="${TAB}FS_ESL_PASSWORD=${G_ESL}"; run_case $n "leading TAB" refuse ESL "${G_ESL}"
next; L_ESL="FS_ESL_PASSWORD = ${G_ESL}"; run_case $n "NAME = v" refuse ESL "${G_ESL}"
next; L_ESL="FS_ESL_PASSWORD =${G_ESL}"; run_case $n "NAME =v" refuse ESL "${G_ESL}"
next; L_ESL="FS_ESL_PASSWORD: ${G_ESL}"; run_case $n "NAME: v" refuse ESL "${G_ESL}"
next; L_ESL="FS_ESL_PASSWORD= ${G_ESL}"; run_case $n "NAME= v (space after =)" refuse ESL "${G_ESL}"
next; L_ESL="FS_ESL_PASSWORD=${G_ESL}  "; run_case $n "trailing spaces" refuse ESL "${G_ESL}"
next; L_ESL="FS_ESL_PASSWORD=${G_ESL}${TAB}# c"; run_case $n "value + TAB # comment" refuse ESL "${G_ESL}"
next; mk P "$(hex 10)${DL}q$(hex 10)"; L_ESL="FS_ESL_PASSWORD=${P}"; run_case $n "ESL password with \$" refuse ESL "${P}"
next; mk K "$(hex 12)${DL}q$(hex 12)"; L_KEY="INTERNAL_API_KEY=${K}"; run_case $n "INTERNAL_API_KEY with \$" refuse KEY "${K}"
next; mk K "$(hex 12)${DL}${DL}q$(hex 12)"; L_KEY="INTERNAL_API_KEY=${K}"; run_case $n "INTERNAL_API_KEY with \$\$" refuse KEY "${K}"
next; mk K "$(hex 12)${DL}{NOPE}$(hex 12)"; L_KEY="INTERNAL_API_KEY=${K}"; run_case $n "INTERNAL_API_KEY with \${VAR}" refuse KEY "${K}"
next; mk K "$(hex 12)${DL}q$(hex 12)"; L_KEY="INTERNAL_API_KEY=\"${K}\""; run_case $n "INTERNAL_API_KEY \"..\$..\"" refuse KEY "${K}"
next; mk K "$(hex 12)${DL}q$(hex 12)"; L_KEY="INTERNAL_API_KEY='${K}'"; run_case $n "INTERNAL_API_KEY '..\$..'" refuse KEY "${K}"
next; mk K "$(hex 12)${BT}$(hex 12)"; L_KEY="INTERNAL_API_KEY=${K}"; run_case $n "INTERNAL_API_KEY with backtick" refuse KEY "${K}"
next; mk K "$(hex 12)${BS}n$(hex 12)"; L_KEY="INTERNAL_API_KEY=\"${K}\""; run_case $n "INTERNAL_API_KEY \"..backslash..\"" refuse KEY "${K}"
next; mk K "$(hex 12)${BS}n$(hex 12)"; L_KEY="INTERNAL_API_KEY=${K}"; run_case $n "INTERNAL_API_KEY backslash, no quotes" refuse KEY "${K}"
next; L_KEY="INTERNAL_API_KEY=\"${G_KEY}\""; run_case $n "INTERNAL_API_KEY plain hex in quotes" accept KEY "${G_KEY}"
next; L_KEY="export INTERNAL_API_KEY=${G_KEY}"; run_case $n "export INTERNAL_API_KEY=" refuse KEY "${G_KEY}"
next; U="http://127.0.0.1:4100/a${DL}b"; L_URL="ENRS_API_URL=${U}"; run_case $n "ENRS_API_URL with \$" refuse URL "${U}"
next; U="http://127.0.0.1:4100/a${BT}b"; L_URL="ENRS_API_URL=${U}"; run_case $n "ENRS_API_URL with backtick" refuse URL "${U}"
next; U="http://127.0.0.1:4100/a${BS}nb"; L_URL="ENRS_API_URL=\"${U}\""; run_case $n "ENRS_API_URL \"..backslash..\"" refuse URL "${U}"
next; L_URL="ENRS_API_URL: ${G_URL}"; run_case $n "ENRS_API_URL: v" refuse URL "${G_URL}"
next; run_case $n "ENRS_API_URL plain" accept URL "${G_URL}"
next; L_CONF="FS_CONF_DIR=@SB@/fsconf${DL}X"; run_case $n "FS_CONF_DIR with \$" refuse CONF "@SB@/fsconf${DL}X"
next; mk RP "$(hex 10)${DL}q$(hex 10)"; L_REDIS="REDIS_PASSWORD=${RP}"; run_case $n "REDIS_PASSWORD with \$ (validate)" refuse REDIS "${RP}"
next; mk RP "$(hex 10)${DL}${DL}q$(hex 10)"; L_REDIS="REDIS_PASSWORD=${RP}"; run_case $n "REDIS_PASSWORD with \$\$ (validate)" refuse REDIS "${RP}"
next; mk RP "$(hex 10)${DL}q$(hex 10)"; L_REDIS="REDIS_PASSWORD='${RP}'"; run_case $n "REDIS_PASSWORD '..\$..' (validate)" accept REDIS "${RP}"
next; mk RP "$(hex 10)${BS}n$(hex 10)"; L_REDIS="REDIS_PASSWORD=\"${RP}\""; run_case $n "REDIS_PASSWORD \"..backslash..\" (validate)" refuse REDIS "${RP}"
next; mk RP "$(hex 10)${BS}n$(hex 10)"; L_REDIS="REDIS_PASSWORD=${RP}"; run_case $n "REDIS_PASSWORD backslash, no quotes (validate)" accept REDIS "${RP}"
next; run_case $n "REDIS_PASSWORD plain hex (validate)" accept REDIS "${G_REDIS}"
next; mk SHELLPW "$(hex 24)"; run_case $n "FS_ESL_PASSWORD also set in the shell" warn ESL "${G_ESL}"
# round 4 (review of 6e743b6): strict whole-file .env check, shell overrides
NB=$'\xc2\xa0'; NL85=$'\xc2\x85'; BOM=$'\xef\xbb\xbf'; CRc=$'\r'
next; L_SERVER=""; L_POST="SERVER_NAME=\"omni.invalid\" FS_ESL_PASSWORD=${OTHER}"; run_case $n "SEC-8#1 \"x\" FS_ESL_PASSWORD= same line, last" refuse ESL "${G_ESL}"
next; L_SERVER=""; L_POST="SERVER_NAME='omni.invalid' FS_ESL_PASSWORD=${OTHER}"; run_case $n "SEC-8#1 'x' FS_ESL_PASSWORD= same line, last" refuse ESL "${G_ESL}"
next; mk OKEY "$(hex 32)"; L_SERVER=""; L_POST="SERVER_NAME=\"omni.invalid\" INTERNAL_API_KEY=${OKEY}"; run_case $n "SEC-8#1 \"x\" INTERNAL_API_KEY= same line, last" refuse KEY "${G_KEY}"
next; mk OKEY "$(hex 32)"; L_SERVER=""; L_POST="SERVER_NAME='omni.invalid' INTERNAL_API_KEY=${OKEY}"; run_case $n "SEC-8#1 'x' INTERNAL_API_KEY= same line, last" refuse KEY "${G_KEY}"
next; L_SERVER="SERVER_NAME=\"omni.invalid\" FS_ESL_PASSWORD=${OTHER}"; run_case $n "SEC-8#1 \"x\" FS_ESL_PASSWORD= same line, first" refuse ESL "${G_ESL}"
next; L_POST="${NB}FS_ESL_PASSWORD=${OTHER}"; run_case $n "SEC-8#2 no-break space before name" refuse ESL "${G_ESL}"
next; L_POST="FS_ESL_PASSWORD${NB}=${OTHER}"; run_case $n "SEC-8#2 no-break space before =" refuse ESL "${G_ESL}"
next; L_POST="${NL85}FS_ESL_PASSWORD=${OTHER}"; run_case $n "SEC-8#2 C2 85 before name" refuse ESL "${G_ESL}"
next; L_POST="FS_ESL_PASSWORD${NL85}=${OTHER}"; run_case $n "SEC-8#2 C2 85 before =" refuse ESL "${G_ESL}"
next; L_PRE='CC_ADMIN_NAME="Platform Admin'; L_POST='FOOTER=end"'; run_case $n "FS-R4/Q8-1 unclosed quote above (whole file)" refuse ESL "${G_ESL}"
next; L_ESL="CC_ADMIN_NAME=\"Platform Admin"$'\n'"FS_ESL_PASSWORD=${G_ESL}"$'\n'"FOOTER=end\""; run_case $n "FS-R4/Q8-1 unclosed quote around password" refuse ESL "${G_ESL}"
next; L_PRE=$'TLS_KEY="-----BEGIN PRIVATE KEY-----\nMIIBVQIBADANBgkqhkiG9w0BAQEFAASCAT8wggE7AgEAAkEA\n-----END PRIVATE KEY-----"'; run_case $n "multi-line quoted PEM-style value" refuse ESL "${G_ESL}"
next; L_PRE="${BOM}BOM_FIRST=1"; run_case $n "BOM at the start of .env" refuse ESL "${G_ESL}"
next; L_POST="A_NAME=1${CRc}FS_ESL_PASSWORD=${OTHER}"; run_case $n "lone CR inside a line" refuse ESL "${G_ESL}"
next; L_POST="FS_ESL_PASSWORD"; run_case $n "bare name line (no =)" refuse ESL "${G_ESL}"
next; mk SHELLKEY "$(hex 32)"; run_case $n "Q8-2 INTERNAL_API_KEY also set in the shell" warn KEY "${G_KEY}"
next; SHELLURL="http://127.0.0.1:4999"; run_case $n "Q8-2 ENRS_API_URL also set in the shell" warn URL "${G_URL}"
next; L_PRE='INITIAL_ADMIN_NAME="System Administrator"'; run_case $n "legit: quoted value with a space elsewhere" accept ESL "${G_ESL}"
next; L_ESL="FS_ESL_PASSWORD=${G_ESL}   # (REQUIRED — openssl rand -hex 24)"; run_case $n "legit: UTF-8 dash inside a #comment" accept ESL "${G_ESL}"
next; CRLF=1; L_ESL="FS_ESL_PASSWORD='${G_ESL}' # c"; L_KEY="INTERNAL_API_KEY=\"${G_KEY}\""; run_case $n "legit: CRLF + quotes + comment" accept ESL "${G_ESL}"

# no scratch container left behind
LEFT="$("${DOCKER_BIN}" ps -a --filter "name=${PREFIX}" --format '{{.Names}}' | grep -c . || true)"
if [[ "${LEFT}" -eq 0 ]]; then ok "no scratch containers left (name filter ${PREFIX})"; else bad "${LEFT} scratch containers left"; fi

say ""
say "SUMMARY: ${ROWS} cases; accepted and equal to the container: ${R_ACC_EQ}; refused: ${R_REF} (of which docker compose changed the value: ${R_DIFF_REF}); shell-override WARN cases: ${R_WARN}; bad rows: ${R_BAD}"

# secret scan: no test value in the report or in any script output
LEAK=0
for s in "${SECRETS[@]}"; do
  [[ ${#s} -ge 12 ]] || continue
  if grep -rqF -- "${s}" "${REPORT}" "${WORK}"/c-*/out-*.txt 2>/dev/null; then LEAK=$((LEAK+1)); fi
done
if [[ ${LEAK} -eq 0 ]]; then ok "secret scan: none of ${#SECRETS[@]} test values in the report or script outputs"; else bad "secret scan: ${LEAK} test values found in outputs"; fi
say "RESULT: ${PASSED} passed, ${FAILED} failed"

if [[ ${LEAK} -eq 0 ]]; then cat "${REPORT}"; else echo "RESULT: ${PASSED} passed, ${FAILED} failed (report withheld: secret scan failed)"; fi
[[ ${FAILED} -eq 0 ]]
