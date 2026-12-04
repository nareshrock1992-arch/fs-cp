#!/usr/bin/env bash
# ============================================================================
# provision-fs-ownership.sh
#
# ONE-TIME host-side provisioning of the ENRS-managed FreeSWITCH directories so
# that a NON-ROOT host FreeSWITCH process can read the artifacts FS-ENRS writes
# and write the recordings FS-ENRS reads — WITHOUT any per-deployment chown/chmod.
#
# Run ONCE on the HOST, as root (or via sudo), after setting FS_GID + FS_*_DIR
# in this directory's .env. Safe to re-run (idempotent). Re-run after an upgrade
# that could introduce a new ENRS directory.
#
# WHAT IT DOES (and, importantly, what it does NOT do):
#   • Creates ONLY the ENRS-managed sub-directories (never a FreeSWITCH root).
#   • Sets group = FS_GID + setgid + the required mode on each of those dirs.
#   • Is NON-RECURSIVE: it touches ONLY the directory node, never the files
#     inside it. Existing recordings / media / customer files are left exactly
#     as they are. There is NO `chown -R` / `chmod -R` anywhere in this script.
#   • Derives every path from the SAME FS_*_DIR values FS-ENRS uses. No FS path
#     is hardcoded here.
#
# MODES:
#   FS_GID unset  → Mode 1 (FreeSWITCH runs as root): nothing to enforce; exits 0.
#   FS_GID=<gid>  → Mode 2 (non-root FreeSWITCH): applies the group/setgid model.
#
# Boundary (least privilege):
#   Backend-write / FreeSWITCH-read   → 2750 (setgid, group r-x, no world)
#       ${FS_SOUND_DIR}/enrs
#       ${FS_RECORDING_DIR}/tts
#   Backend + FreeSWITCH read/write   → 2770 (setgid, group rwx, no world)
#       ${FS_RECORDING_DIR}/ivr
#       ${FS_RECORDING_DIR}/ens
#       ${FS_RECORDING_DIR}/ers
#       ${FS_RECORDING_DIR}/conf
# ============================================================================
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ENV_FILE="${ENV_FILE:-$SCRIPT_DIR/.env}"

# Load FS_* / FS_GID from the deploy .env unless already provided in the env.
# Read ONLY the three values this script needs (never run .env as shell code: a value
# such as FS_TTS_ENGINE=flite|kal is valid for Docker Compose but not for the shell).
env_get() { grep -E "^$1=" "$ENV_FILE" | tail -1 | cut -d= -f2- | sed -E 's/[[:space:]]+#.*$//; s/^"(.*)"$/\1/'; }
if [ -f "$ENV_FILE" ]; then
  for _k in FS_GID FS_SOUND_DIR FS_RECORDING_DIR; do
    if [ -z "${!_k:-}" ]; then _v="$(env_get "$_k" || true)"; [ -n "$_v" ] && export "$_k=$_v"; fi
  done
fi

err()  { printf '\033[31m[provision] ERROR: %s\033[0m\n' "$1" >&2; }
warn() { printf '\033[33m[provision] WARN:  %s\033[0m\n' "$1" >&2; }
ok()   { printf '\033[32m[provision] %s\033[0m\n' "$1"; }
info() { printf '[provision] %s\n' "$1"; }

# ── Mode 1: FS_GID unset → nothing to enforce ────────────────────────────────
if [ -z "${FS_GID:-}" ]; then
  ok "FS_GID is not set → Mode 1 (root FreeSWITCH). No ownership enforcement needed. Nothing to do."
  exit 0
fi

# ── Validate FS_GID is a bare numeric GID (never a name, never a guess) ───────
if ! printf '%s' "$FS_GID" | grep -Eq '^[0-9]+$'; then
  err "FS_GID='$FS_GID' is not a numeric group id. Set FS_GID to the host FreeSWITCH group's numeric GID (see: id -g <freeswitch-user>)."
  exit 2
fi

# The GID should exist on the host (the group FreeSWITCH actually runs under).
if command -v getent >/dev/null 2>&1; then
  if ! getent group "$FS_GID" >/dev/null 2>&1; then
    err "FS_GID=$FS_GID does not correspond to any group on this host. Provisioning aborted (refusing to apply an unknown group)."
    exit 2
  fi
fi

# ── Required parent roots must already exist (we never invent an FS tree) ─────
: "${FS_SOUND_DIR:?FS_SOUND_DIR must be set (in .env) — the FreeSWITCH sounds root}"
: "${FS_RECORDING_DIR:?FS_RECORDING_DIR must be set (in .env) — the FreeSWITCH recordings root}"

for root in "$FS_SOUND_DIR" "$FS_RECORDING_DIR"; do
  if [ ! -d "$root" ]; then
    err "Required parent directory does not exist: '$root'. Create/verify your FreeSWITCH install and FS_*_DIR before provisioning (this script will NOT create FreeSWITCH roots)."
    exit 3
  fi
done

# ── The ENRS-managed directories + their target mode ─────────────────────────
#    "path|mode"   (mode carries the setgid bit: 2750 / 2770)
DIRS=(
  "$FS_SOUND_DIR/enrs|2770"      # backend-write, FreeSWITCH-read (backend reaches it via group → needs group write)
  "$FS_RECORDING_DIR/tts|2770"   # backend-write (TTS), FreeSWITCH-read (backend reaches it via group → needs group write)
  "$FS_RECORDING_DIR/ivr|2770"   # shared read/write
  "$FS_RECORDING_DIR/ens|2770"   # shared read/write
  "$FS_RECORDING_DIR/ers|2770"   # shared read/write
  "$FS_RECORDING_DIR/conf|2770"  # shared read/write
)

info "Applying group=$FS_GID + setgid to ENRS directories (non-recursive; files untouched)…"

rc=0
for entry in "${DIRS[@]}"; do
  dir="${entry%%|*}"
  mode="${entry##*|}"

  # Create ONLY this directory (and any missing parents *under* the verified
  # root). mkdir -p is safe: the roots above are proven to exist.
  if [ ! -d "$dir" ]; then
    if mkdir -p "$dir"; then
      info "created $dir"
    else
      err "could not create $dir"; rc=1; continue
    fi
  fi

  # NON-RECURSIVE: operate on the directory node only. No trailing -R anywhere.
  if ! chgrp "$FS_GID" "$dir"; then warn "chgrp $FS_GID failed on $dir"; rc=1; fi
  if ! chmod "$mode"   "$dir"; then warn "chmod $mode failed on $dir";  rc=1; fi

  # Report the resulting state so success is never assumed.
  if command -v stat >/dev/null 2>&1; then
    info "  $dir  →  $(stat -c 'group=%g mode=%a' "$dir" 2>/dev/null || echo '??')"
  fi
done

if [ "$rc" -eq 0 ]; then
  ok "Provisioning complete. New files created by the backend or FreeSWITCH in these directories will inherit group $FS_GID (setgid). Existing files were NOT modified."
else
  err "Provisioning finished with one or more failures (see above). Fix privileges/ownership and re-run."
fi
exit "$rc"
