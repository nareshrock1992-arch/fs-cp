#!/usr/bin/env bash
# =============================================================================
# grant-container-access.sh — let the two backend containers write the few
# FreeSWITCH files they manage, without changing who owns FreeSWITCH's folders.
#
# The cc-backend and enrs-backend containers run as user id 1000. They write:
#   cc-backend    <FS_CONF_DIR>/autoload_configs/callcenter.conf.xml   (queues)
#   cc-backend    <FS_STORAGE_DIR>/cc-hours/                            (business-hours files)
#   enrs-backend  <FS_SCRIPT_DIR>/ivr_executor.lua                      (IVR engine)
#                 <FS_DIALPLAN_DIR>[/default]/enrs_ivr.xml             (IVR numbers)
#                 <FS_SOUND_DIR>/enrs/                                  (audio library)
#                 <FS_RECORDING_DIR>/{tts,ivr,ens,ers,manual,conf}/     (recordings, TTS)
#
# This script gives user id 1000 read/write on exactly those folders (and the
# managed files if they already exist) using Linux ACLs (setfacl). Ownership and
# normal permissions stay as they are; nothing is recursive; no other file is
# touched. New files in those folders inherit the same access (default ACL), and
# FreeSWITCH (the folder's owner and group) can always read what the containers write.
#
# Scope: the access is per FOLDER (autoload_configs, scripts, dialplan[/default],
# sounds/enrs, recordings/*), because the backends replace files there. Those
# containers are therefore trusted with FreeSWITCH config in these folders —
# keep the Docker host and images under the same control as FreeSWITCH itself.
#
# Which access model to use: THIS script is the one for a Docker install (root or
# non-root FreeSWITCH). The older group model (FS_GID + provision-fs-ownership.sh)
# is optional: with a non-root FreeSWITCH, make-env.sh still sets FS_GID so
# enrs-backend joins the FreeSWITCH group, but provision-fs-ownership.sh is not
# needed. If someone runs it anyway the two do not conflict (it only adds the group
# + setgid on the ENRS folders; the ACLs here stay in place).
#
# Safe to re-run. Needs the 'acl' package (the script installs it if missing).
#
# Usage (from the deploy folder, as root, after .env exists):
#   sudo bash scripts/grant-container-access.sh
# =============================================================================
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DEPLOY_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
ENV_FILE="${ENV_FILE:-${DEPLOY_DIR}/.env}"
APP_UID=1000
# Run a command as the container user (works even if no host account has uid 1000).
as_app() { setpriv --reuid="${APP_UID}" --regid="${APP_UID}" --clear-groups -- "$@"; }

RED='\033[0;31m'; GREEN='\033[0;32m'; YELLOW='\033[1;33m'; NC='\033[0m'
ok()   { echo -e "${GREEN}  OK  ${NC} $1"; }
warn() { echo -e "${YELLOW}  NOTE${NC} $1"; }
die()  { echo -e "${RED}  ERROR${NC} $1" >&2; exit 1; }

[[ $(id -u) -eq 0 ]] || die "Run as root: sudo bash scripts/grant-container-access.sh"
[[ -f "${ENV_FILE}" ]] || die "${ENV_FILE} not found. Create it first: bash scripts/make-env.sh"
env_get() { { grep -E "^$1=" "${ENV_FILE}" || true; } | tail -1 | cut -d= -f2- | sed -E 's/[[:space:]]+#.*$//; s/^"(.*)"$/\1/; s/^'"'"'(.*)'"'"'$/\1/'; }

CONF="$(env_get FS_CONF_DIR)"; DIALPLAN="$(env_get FS_DIALPLAN_DIR)"; SCRIPTS="$(env_get FS_SCRIPT_DIR)"
SOUNDS="$(env_get FS_SOUND_DIR)"; RECS="$(env_get FS_RECORDING_DIR)"
for v in CONF DIALPLAN SCRIPTS SOUNDS RECS; do
  [[ -n "${!v}" ]] || die "A FreeSWITCH folder is empty in .env (FS_CONF_DIR, FS_DIALPLAN_DIR, FS_SCRIPT_DIR, FS_SOUND_DIR, FS_RECORDING_DIR)."
done
for d in "${CONF}" "${DIALPLAN}" "${SCRIPTS}" "${SOUNDS}" "${RECS}"; do
  [[ -d "${d}" ]] || die "Folder '${d}' does not exist. Check the FS_*_DIR lines in .env (make-env.sh fills them) and run prepare-directories.sh."
done

if ! command -v setfacl >/dev/null 2>&1; then
  warn "Installing the 'acl' package (setfacl)…"
  apt-get install -y acl >/dev/null || die "Could not install 'acl'. Run: sudo apt-get install -y acl"
fi

# Folders the containers write into. ENRS sub-folders are created if missing.
DIRS=("${CONF}/autoload_configs" "${DIALPLAN}" "${SCRIPTS}" "${SOUNDS}/enrs")
[[ -d "${DIALPLAN}/default" ]] && DIRS+=("${DIALPLAN}/default")
for sub in tts ivr ens ers manual conf; do DIRS+=("${RECS}/${sub}"); done
# Business hours (M4b): cc-backend writes the hours files, FreeSWITCH's cc_hours.lua reads them.
STORAGE="$(env_get FS_STORAGE_DIR)"
HOURS="$(env_get CC_HOURS_DIR)"; [[ -n "${HOURS}" ]] || HOURS="${STORAGE:+${STORAGE}/cc-hours}"
if [[ -n "${HOURS}" ]]; then
  [[ -d "${STORAGE}" || -d "$(dirname "${HOURS}")" ]] && DIRS+=("${HOURS}") \
    || warn "FS_STORAGE_DIR '${STORAGE}' does not exist — business-hours folder skipped (calls are not affected)."
fi

# Files the containers replace if they already exist.
FILES=("${CONF}/autoload_configs/callcenter.conf.xml" "${SCRIPTS}/ivr_executor.lua"
       "${DIALPLAN}/enrs_ivr.xml" "${DIALPLAN}/default/enrs_ivr.xml")

# Parent folders only need "pass through" (x) so the containers can reach the folders above.
TRAVERSE=("${CONF}" "${SOUNDS}" "${RECS}")

rc=0
for d in "${DIRS[@]}"; do
  if [[ ! -d "${d}" ]]; then
    mkdir -p "${d}"
    # New folder: same owner/group as its parent, so FreeSWITCH keeps owning it.
    chown "$(stat -c %u:%g "$(dirname "${d}")")" "${d}"
  fi
  # The folder's owner/group (FreeSWITCH) keep access to files the containers create.
  owner="$(stat -c %u "${d}")"; group="$(stat -c %g "${d}")"
  if setfacl -m "u:${APP_UID}:rwx" -m "d:u:${APP_UID}:rwx" -m "d:u:${owner}:rwx" -m "d:g:${group}:rx" "${d}"; then
    ok "write access for the containers: ${d}"
  else
    warn "could not set access on ${d}"; rc=1
  fi
done
for d in "${TRAVERSE[@]}"; do
  setfacl -m "u:${APP_UID}:rx" "${d}" || { warn "could not set access on ${d}"; rc=1; }
done
# Every folder above them (e.g. /opt, /opt/freeswitch) must be passable too.
for d in "${DIRS[@]}"; do
  p="$(dirname "${d}")"
  while [[ "${p}" != "/" ]]; do
    if ! as_app test -x "${p}" 2>/dev/null; then
      setfacl -m "u:${APP_UID}:x" "${p}" && ok "pass-through for the containers: ${p}"
    fi
    p="$(dirname "${p}")"
  done
done
for f in "${FILES[@]}"; do
  [[ -f "${f}" ]] || continue
  setfacl -m "u:${APP_UID}:rw" "${f}" && ok "write access for the containers: ${f}" || { warn "could not set access on ${f}"; rc=1; }
done

# Proof: try to create and delete a file as user 1000 in each folder.
echo
for d in "${DIRS[@]}"; do
  t="${d}/.omni-write-test-$$"
  if as_app sh -c "touch '${t}' && rm -f '${t}'" 2>/dev/null; then
    ok "tested: containers can write in ${d}"
  else
    warn "TEST FAILED: user ${APP_UID} cannot write in ${d}"; rc=1
  fi
done

[[ "${rc}" -eq 0 ]] && ok "Done. The containers can write the FreeSWITCH files they manage." \
                    || die "Some steps failed (see NOTE lines above). Fix them and run this script again."
