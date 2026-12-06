#!/usr/bin/env bash
# =============================================================================
# install-freeswitch-files.sh — copy the platform's FreeSWITCH files into the
# folders THIS server's FreeSWITCH really uses (any install type).
#
#   1. Lua scripts   <release>/freeswitch/lua/*.lua    → FreeSWITCH script folder
#      (ENS/ERS scripts + cc_hours.lua for business hours). A changed file is kept
#      as <name>.bak-<date> first.
#   2. Sounds        <release>/freeswitch/sounds/*.wav → <FreeSWITCH sounds>/cc/
#      (standard "we are closed" message)
#   3. Only with --queue-hours: business hours for queue numbers. In every
#      dialplan file with exactly ONE  <action application="answer"/>  and ONE
#      <action application="callcenter" data="QUEUE"/>  it adds, before answer:
#         <action application="lua" data="cc_hours.lua QUEUE"/>
#      Backup first (deploy/backups/dialplan-<date>/), then reloadxml. Files that do
#      not match are listed, never changed. A queue without opening hours in the
#      admin portal behaves exactly as before (no hours file → call goes to the queue).
#
# Safe to run again (same file = no change). Does not restart FreeSWITCH.
# Usage (deploy folder, as root):
#   sudo bash scripts/install-freeswitch-files.sh                 # steps 1-2
#   sudo bash scripts/install-freeswitch-files.sh --queue-hours   # steps 1-3
# Undo for step 3 is printed at the end.
# =============================================================================
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DEPLOY_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
ENV_FILE="${DEPLOY_DIR}/.env"
SRC_DIR="${FS_FILES_SRC:-$(cd "${DEPLOY_DIR}/.." && pwd)/freeswitch}"

RED='\033[0;31m'; GREEN='\033[0;32m'; YELLOW='\033[1;33m'; NC='\033[0m'
ok()   { echo -e "${GREEN}  OK  ${NC} $1"; }
warn() { echo -e "${YELLOW}  NOTE${NC} $1"; }
die()  { echo -e "${RED}  ERROR${NC} $1" >&2; exit 1; }

QUEUE_HOURS=0
[[ "${1:-}" == "--queue-hours" ]] && QUEUE_HOURS=1
[[ $(id -u) -eq 0 ]] || die "Run as root: sudo bash scripts/install-freeswitch-files.sh"
[[ -d "${SRC_DIR}/lua" ]] || die "Release folder freeswitch/lua not found next to deploy/ (${SRC_DIR})."
env_get() { [[ -f "${ENV_FILE}" ]] || return 0; { grep -E "^$1=" "${ENV_FILE}" || true; } | tail -1 | cut -d= -f2- | sed -E 's/[[:space:]]+#.*$//; s/^"(.*)"$/\1/'; }
# shellcheck source=lib/fs-dirs.sh
source "${SCRIPT_DIR}/lib/fs-dirs.sh"

# FreeSWITCH's own answer wins; .env is the fallback (FreeSWITCH stopped).
SCRIPTS="$(fs_var script_dir)"; [[ "${SCRIPTS}" == /* ]] || SCRIPTS="$(env_get FS_SCRIPT_DIR)"
SOUNDS="$(fs_var sounds_dir)";  [[ "${SOUNDS}" == /* ]]  || SOUNDS="$(env_get FS_SOUND_DIR)"
CONF="$(fs_var conf_dir)";      [[ "${CONF}" == /* ]]    || CONF="$(env_get FS_CONF_DIR)"
[[ -d "${SCRIPTS}" ]] || die "FreeSWITCH script folder not found ('${SCRIPTS}'). Start FreeSWITCH or run make-env.sh."
[[ -d "${SOUNDS}" ]]  || die "FreeSWITCH sounds folder not found ('${SOUNDS}')."
envs="$(env_get FS_SCRIPT_DIR)"
[[ -z "${envs}" || "${envs}" == "${SCRIPTS}" ]] || warn ".env FS_SCRIPT_DIR=${envs} but FreeSWITCH uses ${SCRIPTS}. Using FreeSWITCH's folder; fix .env (make-env.sh --force before first start)."
GRP="$(stat -c %g "${SCRIPTS}")"
STAMP="$(date +%Y%m%d-%H%M%S)"

# 1. Lua scripts
for f in "${SRC_DIR}"/lua/*.lua; do
  n="$(basename "${f}")"; d="${SCRIPTS}/${n}"
  if [[ -f "${d}" ]] && cmp -s "${f}" "${d}"; then ok "${n}: already up to date"; continue; fi
  [[ -f "${d}" ]] && cp -p "${d}" "${d}.bak-${STAMP}" && warn "${n}: old copy kept as ${n}.bak-${STAMP}"
  install -m 644 -o root -g "${GRP}" "${f}" "${d}"
  ok "${n} → ${SCRIPTS}"
done

# 2. Sounds
if compgen -G "${SRC_DIR}/sounds/*.wav" >/dev/null; then
  install -d -m 755 -o root -g "$(stat -c %g "${SOUNDS}")" "${SOUNDS}/cc"
  for f in "${SRC_DIR}"/sounds/*.wav; do
    install -m 644 -o root -g "$(stat -c %g "${SOUNDS}")" "${f}" "${SOUNDS}/cc/$(basename "${f}")"
    ok "$(basename "${f}") → ${SOUNDS}/cc"
  done
fi

[[ ${QUEUE_HOURS} -eq 1 ]] || { echo; ok "Done. (Business hours for queue numbers: run again with --queue-hours.)"; exit 0; }

# 3. Business-hours check in queue numbers
[[ -f "${SCRIPTS}/cc_hours.lua" ]] || die "cc_hours.lua is not in ${SCRIPTS}."
DP="${CONF}/dialplan"; [[ -d "${DP}" ]] || die "Dialplan folder ${DP} not found."
CLI="$(fs_cli_path)"; [[ -n "${CLI}" ]] || die "fs_cli not found — FreeSWITCH must be running for this step."
calls="$("${CLI}" -x 'show calls count' 2>/dev/null | grep -oE '^[0-9]+' || echo '?')"
[[ "${calls}" == 0 ]] || die "There are ${calls} call(s) now. Run this step when there are no calls. Nothing changed."
B="${DEPLOY_DIR}/backups/dialplan-${STAMP}"; CHANGED=(); SKIPPED=()
while IFS= read -r -d '' f; do
  grep -q 'application="callcenter"' "${f}" || continue
  if grep -q 'cc_hours.lua' "${f}"; then ok "already has the hours check: ${f#${DP}/}"; continue; fi
  # Count every occurrence (not lines), and require answer alone on its own line.
  na="$(grep -o '<action application="answer"/>' "${f}" | wc -l)"
  nl="$(grep -cE '^[[:space:]]*<action application="answer"/>[[:space:]]*$' "${f}" || true)"
  nq="$(grep -o 'application="callcenter"' "${f}" | wc -l)"
  q="$(grep -oE '<action application="callcenter" data="[A-Za-z0-9_.@-]+"/>' "${f}" | head -1 | sed -E 's/.*data="([^"]+)".*/\1/' || true)"
  if [[ "${na}" != 1 || "${nl}" != 1 || "${nq}" != 1 || -z "${q}" ]]; then SKIPPED+=("${f}"); continue; fi
  mkdir -p "${B}/$(dirname "${f#${DP}/}")"; cp -p "${f}" "${B}/${f#${DP}/}"
  sed -i "s#^\([[:space:]]*\)<action application=\"answer\"/>#\1<action application=\"lua\" data=\"cc_hours.lua ${q}\"/>\n\1<action application=\"answer\"/>#" "${f}"
  if ! grep -q "cc_hours.lua ${q}" "${f}"; then
    cp -p "${B}/${f#${DP}/}" "${f}"; SKIPPED+=("${f}"); continue   # put the original back
  fi
  CHANGED+=("${f}"); ok "hours check added for queue ${q}: ${f#${DP}/}"
done < <(find "${DP}" -name '*.xml' -type f -print0)

for f in "${SKIPPED[@]}"; do
  warn "not changed (add by hand before 'answer'):  ${f}"
  echo "        <action application=\"lua\" data=\"cc_hours.lua <queue name>\"/>"
done
if [[ ${#CHANGED[@]} -gt 0 ]]; then
  echo "  reloadxml: $("${CLI}" -x reloadxml 2>/dev/null | tr -d '\r')"
  echo; ok "Done. ${#CHANGED[@]} queue number(s) now follow their opening hours."
  echo "  Undo: sudo cp -a ${B}/. ${DP}/ && sudo fs_cli -x reloadxml"
else
  echo; ok "Done. No queue number needed a change."
fi
echo "  Switch the hours check off at once (all queues, next call): sudo fs_cli -x 'global_setvar CC_HOURS_ENFORCE=false'"
