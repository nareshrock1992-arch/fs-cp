#!/usr/bin/env bash
# =============================================================================
# lib/fs-dirs.sh — find FreeSWITCH's own folders on THIS server (sourced, not run).
#
# FreeSWITCH knows every folder it uses; asking it works for every install type
# (package /etc/freeswitch, source /opt/freeswitch, classic /usr/local/freeswitch,
# custom prefix). Only when FreeSWITCH cannot be asked (stopped, fs_cli missing)
# do we fall back to the known layouts.
#
#   fs_cli_path            → path of fs_cli or empty
#   fs_var <name>          → value of a FreeSWITCH global (e.g. conf_dir) or empty
#   fs_detect_dirs         → fills FSD[base|conf|script|sounds|recordings|storage|db|log|certs]
#                            and FSD_HOW ("asked FreeSWITCH" / "known layout: ...")
# =============================================================================

fs_cli_path() {
  local c
  for c in "$(command -v fs_cli 2>/dev/null || true)" /usr/bin/fs_cli /usr/local/bin/fs_cli \
           /opt/freeswitch/bin/fs_cli /usr/local/freeswitch/bin/fs_cli; do
    [[ -n "${c}" && -x "${c}" ]] && { echo "${c}"; return 0; }
  done
  return 0
}

fs_var() {
  local cli out
  cli="$(fs_cli_path)"; [[ -n "${cli}" ]] || return 0
  out="$(timeout 5 "${cli}" -x "global_getvar $1" 2>/dev/null | head -1 | tr -d '\r' || true)"
  # Only an absolute path or a plain value; never error text such as "-ERR no reply".
  [[ -n "${out}" && "${out}" != -ERR* && "${out}" != *"[ERROR]"* ]] && echo "${out}"
  return 0
}

# Folder the SIP profile reads wss.pem from: its tls-cert-dir param (literal path or
# $${variable}, comments ignored); empty or missing = FreeSWITCH's certs_dir.
# $1 = path of the profile XML (e.g. <conf>/sip_profiles/internal.xml). Prints a path or nothing.
fs_wss_cert_dir() {
  local xml="$1" v name
  if [[ -f "${xml}" ]]; then
    v="$(perl -0777 -ne 's/<!--.*?-->//gs; print $1 if /<param\s+name="tls-cert-dir"\s+value="([^"]*)"/' "${xml}" 2>/dev/null || true)"
    if [[ "${v}" =~ ^\$\$\{([A-Za-z0-9_]+)\}(.*)$ ]]; then
      name="${BASH_REMATCH[1]}"; local rest="${BASH_REMATCH[2]}" val
      val="$(fs_var "${name}")"; [[ "${val}" == /* ]] && v="${val}${rest}" || v=""
    fi
    [[ "${v}" == /* ]] && { echo "${v}"; return 0; }
  fi
  v="$(fs_var certs_dir)"; [[ "${v}" == /* ]] && echo "${v}"
  return 0
}

declare -gA FSD=()
FSD_HOW=""

fs_detect_dirs() {
  FSD=(); FSD_HOW=""
  local conf; conf="$(fs_var conf_dir)"
  if [[ "${conf}" == /* && -d "${conf}" ]]; then
    FSD[base]="$(fs_var base_dir)";        FSD[conf]="${conf}"
    FSD[script]="$(fs_var script_dir)";    FSD[sounds]="$(fs_var sounds_dir)"
    FSD[recordings]="$(fs_var recordings_dir)"; FSD[storage]="$(fs_var storage_dir)"
    FSD[db]="$(fs_var db_dir)";            FSD[log]="$(fs_var log_dir)"
    FSD[certs]="$(fs_var certs_dir)"
    FSD_HOW="asked FreeSWITCH"
    return 0
  fi
  # FreeSWITCH could not be asked: known layouts.
  if [[ -d /opt/freeswitch/etc/freeswitch ]]; then
    local b=/opt/freeswitch
    FSD=([base]=$b [conf]=$b/etc/freeswitch [script]=$b/share/freeswitch/scripts [sounds]=$b/share/freeswitch/sounds
         [recordings]=$b/var/lib/freeswitch/recordings [storage]=$b/var/lib/freeswitch/storage
         [db]=$b/var/lib/freeswitch/db [log]=$b/var/log/freeswitch [certs]=$b/etc/freeswitch/tls)
    FSD_HOW="known layout: source build in /opt/freeswitch"
  elif [[ -d /usr/local/freeswitch/conf ]]; then
    local b=/usr/local/freeswitch
    FSD=([base]=$b [conf]=$b/conf [script]=$b/scripts [sounds]=$b/sounds [recordings]=$b/recordings
         [storage]=$b/storage [db]=$b/db [log]=$b/log [certs]=$b/certs)
    FSD_HOW="known layout: source build in /usr/local/freeswitch"
  elif [[ -d /etc/freeswitch ]]; then
    FSD=([base]=/usr/share/freeswitch [conf]=/etc/freeswitch [script]=/usr/share/freeswitch/scripts
         [sounds]=/usr/share/freeswitch/sounds [recordings]=/var/lib/freeswitch/recordings
         [storage]=/var/lib/freeswitch/storage [db]=/var/lib/freeswitch/db [log]=/var/log/freeswitch
         [certs]=/etc/freeswitch/tls)
    FSD_HOW="known layout: package in /etc/freeswitch"
  fi
  return 0
}
