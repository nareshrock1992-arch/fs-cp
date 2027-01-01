#!/usr/bin/env bash
# =============================================================================
# freeswitch-preflight.sh — ONE read-only check of FreeSWITCH for the Omni platform (OPS-2 + OPS-6).
#
# Run on the FreeSWITCH server, from the deploy folder, before go-live, after an upgrade,
# or when calls misbehave:
#   sudo bash scripts/freeswitch-preflight.sh [--agent-subnet 192.168.20.0/24 ...] [--profile internal]
#
# It changes NOTHING (no file writes, no reload, no restart). It only asks FreeSWITCH
# (fs_cli -x ...) and reads files. Every problem comes with the action to take.
# Result: PASS / NOTE / FAIL lines, a summary, exit 0 when there is no FAIL, else 1.
#
# Agent subnets: the networks the agents' browsers are on. If the browser phone's network
# is not allowed by the profile's candidate ACL, calls drop right after Answer (SOP-001).
# Give them with --agent-subnet (repeat it) or AGENT_SUBNETS="cidr cidr" in .env.
# Without them only the server's own network is checked. Each network is checked at its first and
# last usable address (a list that allows only part of a network can still pass).
# Without sudo, the FreeSWITCH environment (ENS key) and the ufw firewall are not checked.
#
# Secrets: the ESL password is read from .env and sent to FreeSWITCH over a local socket
# (never on a command line, never printed). FS_INTERNAL_KEY is only checked for "set".
# =============================================================================
set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DEPLOY_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
ENV_FILE="${DEPLOY_DIR}/.env"
PROFILE="internal"
SUBNETS=()
while [[ $# -gt 0 ]]; do
  case "$1" in
    --agent-subnet|--profile|--env)
      [[ $# -ge 2 && -n "$2" ]] || { echo "$1 needs a value (see --help)"; exit 2; }
      case "$1" in --agent-subnet) SUBNETS+=("$2") ;; --profile) PROFILE="$2" ;; --env) ENV_FILE="$2" ;; esac
      shift 2 ;;
    -h|--help)      sed -n 2,23p "$0"; exit 0 ;;
    *) echo "Unknown option $1 (see --help)"; exit 2 ;;
  esac
done

[[ "${PROFILE}" =~ ^[A-Za-z0-9_.-]+$ ]] || { echo "--profile: letters, digits, . _ - only"; exit 2; }

if [[ -t 1 ]]; then G='\033[0;32m'; Y='\033[1;33m'; R='\033[0;31m'; N='\033[0m'; else G=''; Y=''; R=''; N=''; fi
NP=0; NN=0; NF=0
pass() { echo -e "${G}PASS${N}  $1"; NP=$((NP+1)); }
note() { echo -e "${Y}NOTE${N}  $1"; [[ -n "${2:-}" ]] && echo "      Fix: $2"; NN=$((NN+1)); }
fail() { echo -e "${R}FAIL${N}  $1"; [[ -n "${2:-}" ]] && echo "      Fix: $2"; NF=$((NF+1)); }
head_() { echo; echo "── $1"; }

env_get() {
  [[ -f "${ENV_FILE}" ]] || return 0
  { grep -E "^$1=" "${ENV_FILE}" || true; } | tail -1 | cut -d= -f2- \
    | sed -E 's/[[:space:]]+#.*$//; s/^"(.*)"$/\1/; s/^'"'"'(.*)'"'"'$/\1/'
}

# shellcheck source=lib/fs-dirs.sh
source "${SCRIPT_DIR}/lib/fs-dirs.sh"
CLI="$(fs_cli_path)"
fsx() { timeout 8 "${CLI}" -x "$1" 2>/dev/null | tr -d '\r'; }
# every value of <param name="$2" value="..."/> in file $1, comments ignored, one per line
xml_params() { perl -0777 -ne 's/<!--.*?-->//gs; print "$1\n" while /<param\s+name="'"$2"'"\s+value="([^"]*)"/g' "$1" 2>/dev/null; }
xml_param()  { xml_params "$1" "$2" | head -1; }

echo "FreeSWITCH preflight — $(date '+%Y-%m-%d %H:%M') — read-only, changes nothing"
[[ -f "${ENV_FILE}" ]] && echo "Settings: ${ENV_FILE}" || echo "Settings: no .env found (${ENV_FILE}); only FreeSWITCH itself is checked"

# ── 1. FreeSWITCH running ────────────────────────────────────────────────────
head_ "FreeSWITCH"
if [[ -z "${CLI}" ]]; then
  fail "fs_cli not found on this server." "Run this script on the FreeSWITCH server (fs_cli is in <freeswitch>/bin)."
  echo; echo "SUMMARY: ${NP} PASS / ${NN} NOTE / ${NF} FAIL"; exit 1
fi
ST="$(fsx status)"
if [[ "${ST}" == UP* ]]; then
  pass "FreeSWITCH is running ($(echo "${ST}" | sed -n 2p | sed -E 's/ is ready//'))"
else
  fail "FreeSWITCH does not answer fs_cli." "Start it (systemctl start freeswitch) or check fs_cli's own event_socket password (~/.fs_cli_conf)."
  echo; echo "SUMMARY: ${NP} PASS / ${NN} NOTE / ${NF} FAIL"; exit 1
fi

# ── 2. Modules ───────────────────────────────────────────────────────────────
head_ "Modules"
for m in mod_sofia:"phones and trunks" mod_event_socket:"platform control (ESL)" mod_lua:"IVR, ENS, queue hours" \
         mod_callcenter:"queues" mod_conference:"ERS conference, barge" mod_opus:"browser phone audio" \
         mod_sndfile:"prompts and recordings"; do
  name="${m%%:*}"; why="${m#*:}"
  if [[ "$(fsx "module_exists ${name}")" == true ]]; then pass "${name} loaded (${why})"
  else fail "${name} is not loaded — needed for ${why}." "Add <load module=\"${name}\"/> to autoload_configs/modules.conf.xml, then: fs_cli -x 'load ${name}'"; fi
done

# ── 3. Folders: what FreeSWITCH uses = what the platform writes to ───────────
head_ "Folders"
for pair in conf_dir:FS_CONF_DIR script_dir:FS_SCRIPT_DIR sounds_dir:FS_SOUND_DIR recordings_dir:FS_RECORDING_DIR storage_dir:FS_STORAGE_DIR; do
  var="${pair%%:*}"; key="${pair#*:}"
  real="$(fs_var "${var}")"; set_="$(env_get "${key}")"
  if [[ -z "${real}" ]]; then note "FreeSWITCH did not report ${var}."; continue; fi
  if [[ -z "${set_}" ]]; then note "${var} = ${real} (${key} not set in .env)"
  elif [[ "${real%/}" == "${set_%/}" ]]; then pass "${key} = ${real}"
  else fail "${key} in .env is ${set_}, but FreeSWITCH uses ${real}. The platform would write where FreeSWITCH never looks." \
            "Set ${key}=${real} in .env, then: docker compose up -d"; fi
  [[ -d "${real}" ]] || fail "${real} does not exist." "Create it with FreeSWITCH's owner, or fix the FreeSWITCH setting."
done

# ── 4. ESL (how the backends control FreeSWITCH) ─────────────────────────────
head_ "Control connection (ESL)"
ESL_CONF="$(fs_var conf_dir)/autoload_configs/event_socket.conf.xml"
ESL_PORT="$(env_get FS_ESL_PORT)"; ESL_PORT="${ESL_PORT:-8021}"
[[ "${ESL_PORT}" =~ ^[0-9]{1,5}$ ]] || { fail "FS_ESL_PORT in .env is not a port number." "Set FS_ESL_PORT=8021 (or the port in event_socket.conf.xml)."; ESL_PORT=""; }
ESL_HOST="$(env_get FS_ESL_HOST)"
# How the backends reach ESL: host.docker.internal = Docker (bridge network), 127.0.0.1/localhost = PM2 on this host.
DOCKER_ESL=no; [[ "${ESL_HOST}" == host.docker.internal ]] && DOCKER_ESL=yes
LISTEN=""
if [[ -f "${ESL_CONF}" ]]; then
  LISTEN="$(xml_param "${ESL_CONF}" listen-ip)"
  case "${LISTEN}" in
    0.0.0.0|::|"[::]") note "ESL listens on all addresses (${LISTEN}): fine only if port ${ESL_PORT} is blocked from outside." "Firewall: allow ${ESL_PORT}/tcp only from this server and the Docker network." ;;
    127.0.0.1|::1)
      if [[ "${DOCKER_ESL}" == yes ]]; then
        fail "ESL listens on ${LISTEN} only, but the Docker backends (FS_ESL_HOST=host.docker.internal) connect from the Docker network: they cannot control calls." \
             "Set listen-ip in event_socket.conf.xml to the address host.docker.internal resolves to (usually 172.17.0.1) or 0.0.0.0 with an esl_clients ACL, then restart FreeSWITCH in a quiet moment."
      else pass "ESL listens on ${LISTEN}:${ESL_PORT} (backends on this host)"; fi ;;
    "") note "event_socket.conf.xml has no listen-ip." ;;
    *) pass "ESL listens on ${LISTEN}:${ESL_PORT}" ;;
  esac
  ACLP="$(xml_param "${ESL_CONF}" apply-inbound-acl)"
  [[ -n "${ACLP}" ]] && pass "ESL accepts connections only from ACL '${ACLP}'" || note "ESL has no apply-inbound-acl: any host that reaches port ${ESL_PORT} may try the password." "Add <param name=\"apply-inbound-acl\" value=\"esl_clients\"/> and list the Docker network in acl.conf.xml."
else
  note "Could not read ${ESL_CONF}."
fi
ESL_PW="$(env_get FS_ESL_PASSWORD)"
if [[ -n "${ESL_PW}" && -n "${ESL_PORT}" ]]; then
  [[ "${ESL_PW}" == ClueCon ]] && fail "FS_ESL_PASSWORD is the FreeSWITCH default (ClueCon)." "Run: sudo bash scripts/prepare-freeswitch.sh (sets a strong password on both sides)."
  # Test where FreeSWITCH listens (this script runs on the FreeSWITCH host). Never traced: the password is in this block.
  { set +x; } 2>/dev/null
  TGT="${LISTEN}"; case "${TGT}" in ""|0.0.0.0|::|"[::]"|::1) TGT=127.0.0.1 ;; esac
  if exec 3<>"/dev/tcp/${TGT}/${ESL_PORT}" 2>/dev/null; then
    CT=""; while read -r -t 3 l <&3; do l="${l%$'\r'}"; [[ -z "${l}" ]] && break; [[ "${l}" == Content-Type:* ]] && CT="${l}"; done
    if [[ "${CT}" == *rude-rejection* ]]; then
      exec 3>&- 3<&-
      note "ESL refused this server's own address (${TGT}) by its ACL, so the password could not be tested here." "Normal when the ACL lists only the Docker network. Check the backend logs for 'ESL connected' instead."
    else
      printf 'auth %s\n\n' "${ESL_PW}" >&3
      REPLY_=""; while read -r -t 3 l <&3; do l="${l%$'\r'}"; [[ -z "${l}" ]] && break; [[ "${l}" == Reply-Text:* ]] && REPLY_="${l}"; done
      exec 3>&- 3<&-
      if [[ "${REPLY_}" == *"+OK"* ]]; then pass "The ESL password in .env is accepted by FreeSWITCH"
      else fail "FreeSWITCH refuses the ESL password in .env (backends cannot control calls)." "Run: sudo bash scripts/prepare-freeswitch.sh, then: docker compose up -d"; fi
    fi
  else
    note "Could not connect to ${TGT}:${ESL_PORT} to test the password." "Check listen-ip and the port in event_socket.conf.xml."
  fi
  unset ESL_PW
else
  note "FS_ESL_PASSWORD not in .env: ESL login not tested."
fi

# ── 5. SIP profile, browser phone transport, addresses ───────────────────────
head_ "SIP profile '${PROFILE}'"
PS="$(fsx "sofia status profile ${PROFILE}")"
pfield() { echo "${PS}" | awk -F'\t' -v k="$1" '{gsub(/[ \t]+$/,"",$1)} $1==k {gsub(/^[ \t]+/,"",$2); print $2; exit}'; }
if ! echo "${PS}" | grep -q "^Name"; then
  fail "Profile '${PROFILE}' is not running." "Check: fs_cli -x 'sofia status'. If your agents' profile has another name, run with --profile <name>."
else
  pass "Profile '${PROFILE}' is running (context $(pfield Context))"
  MODE="$(env_get TELEPHONY_MODE)"
  WSS="$(pfield WSS-BIND-URL)"
  if [[ -n "${WSS}" ]]; then pass "Browser phone port: ${WSS}"
  elif [[ "${MODE}" == EXTERNAL_PBX ]]; then note "No WSS port on '${PROFILE}' (TELEPHONY_MODE=EXTERNAL_PBX: browser phone not used)."
  else fail "No WSS port on '${PROFILE}' — the browser phone cannot connect." "Add <param name=\"wss-binding\" value=\":7443\"/> to the profile, then in a quiet moment: fs_cli -x 'sofia profile ${PROFILE} restart' (calls on this profile drop)"; fi
  SRVIP="$(env_get SERVER_IP)"
  for f in Ext-RTP-IP Ext-SIP-IP; do
    v="$(pfield "${f}")"
    if [[ -z "${v}" ]]; then note "${f} is not reported by FreeSWITCH."
    elif [[ -n "${SRVIP}" && "${v}" != "${SRVIP}" ]]; then note "${f} is ${v} but SERVER_IP in .env is ${SRVIP}." "If agents reach the server at ${SRVIP}, set ext-rtp-ip/ext-sip-ip to it (no audio / one-way audio otherwise)."
    else pass "${f} = ${v}"; fi
  done
  CIN="$(pfield 'CODECS IN')"
  [[ "${CIN}" == *OPUS* ]] && pass "OPUS codec offered (browser phone)" || note "OPUS is not in the profile's codecs (${CIN:-none})." "Add OPUS to global_codec_prefs in vars.xml."
fi

# ── 6. Candidate ACL: can agent browsers send media? (SOP-001) ───────────────
head_ "Browser phone networks (call drops after Answer)"
PXML="$(env_get FS_SIP_PROFILE_DIR)"; PXML="${PXML:-$(fs_var conf_dir)/sip_profiles}/${PROFILE}.xml"
CACLS=()
[[ -f "${PXML}" ]] && mapfile -t CACLS < <(xml_params "${PXML}" apply-candidate-acl)
if [[ ${#CACLS[@]} -eq 0 ]]; then
  note "No active apply-candidate-acl in ${PXML}: FreeSWITCH accepts media candidates from any network." "Fine for most sites; set it only to limit where media may come from."
else
  pass "Profile allows media candidates from ACL(s): ${CACLS[*]}"
  read -r -a extra <<< "$(env_get AGENT_SUBNETS)"
  SUBNETS+=("${extra[@]}")
  if [[ ${#SUBNETS[@]} -eq 0 ]]; then
    dev="$(ip -4 route show default 2>/dev/null | awk '{for(i=1;i<NF;i++) if($i=="dev"){print $(i+1); exit}}')"
    own="$(ip -4 -o addr show ${dev:+dev "${dev}"} scope global 2>/dev/null | awk '{print $4}' | head -1)"
    [[ -n "${own}" ]] && SUBNETS=("${own}")
    note "No agent networks given: checking only this server's network (${own:-unknown})." "Run again with --agent-subnet <cidr> for every network your agents use (office, VPN, home), or set AGENT_SUBNETS in .env."
  fi
  ip2n() { local IFS=.; set -- $1; echo $(( ($1<<24) + ($2<<16) + ($3<<8) + $4 )); }
  n2ip() { echo "$(( ($1>>24)&255 )).$(( ($1>>16)&255 )).$(( ($1>>8)&255 )).$(( $1&255 ))"; }
  allowed() { local l; for l in "${CACLS[@]}"; do [[ "$(fsx "acl $1 ${l}")" == true ]] && return 0; done; return 1; }
  for cidr in "${SUBNETS[@]}"; do
    if ! [[ "${cidr}" =~ ^([0-9]{1,3})\.([0-9]{1,3})\.([0-9]{1,3})\.([0-9]{1,3})(/([0-9]{1,2}))?$ ]] \
       || (( BASH_REMATCH[1] > 255 || BASH_REMATCH[2] > 255 || BASH_REMATCH[3] > 255 || BASH_REMATCH[4] > 255 || ${BASH_REMATCH[6]:-32} > 32 )); then
      note "'${cidr}' is not an IPv4 network: skipped (IPv6 not checked)."; continue
    fi
    bits="${BASH_REMATCH[6]:-32}"; addr="$(ip2n "${BASH_REMATCH[1]}.${BASH_REMATCH[2]}.${BASH_REMATCH[3]}.${BASH_REMATCH[4]}")"
    mask=$(( bits == 0 ? 0 : (0xFFFFFFFF << (32 - bits)) & 0xFFFFFFFF )); net=$(( addr & mask )); bc=$(( net | (~mask & 0xFFFFFFFF) ))
    # first and last usable address (whole network when it has no host part)
    if (( bits >= 31 )); then lo=${net}; hi=${bc}; else lo=$(( net + 1 )); hi=$(( bc - 1 )); fi
    a1="$(n2ip ${lo})"; a2="$(n2ip ${hi})"
    if allowed "${a1}" && allowed "${a2}"; then pass "Agents on ${cidr} are allowed (checked ${a1} and ${a2})"
    else fail "Agents on ${cidr} are NOT (fully) allowed by ${CACLS[*]}: their browser-phone calls drop right after Answer." \
              "Add <node type=\"allow\" cidr=\"${cidr}\"/> to the list '${CACLS[0]}' in autoload_configs/acl.conf.xml (or the file that list comes from), then: fs_cli -x reloadacl (no call drops). Only if you point apply-candidate-acl at a different list: fs_cli -x 'sofia profile ${PROFILE} restart' in a quiet moment."; fi
  done
fi

# ── 7. RTP ports ─────────────────────────────────────────────────────────────
head_ "Media ports (RTP)"
SW="$(fs_var conf_dir)/autoload_configs/switch.conf.xml"
RS="$(xml_param "${SW}" rtp-start-port)"; RE="$(xml_param "${SW}" rtp-end-port)"
if [[ -n "${RS}${RE}" ]]; then WHERE="set in switch.conf"; else WHERE="FreeSWITCH default"; fi
pass "RTP range ${RS:-16384}-${RE:-32768}/udp (${WHERE})"
if command -v ufw >/dev/null 2>&1 && [[ $(id -u) -ne 0 ]]; then
  note "Run with sudo to check the ufw firewall. Make sure UDP ${RS:-16384}-${RE:-32768} is open between agents and this server."
elif command -v ufw >/dev/null 2>&1 && ufw status 2>/dev/null | grep -q "Status: active"; then
  ufw status 2>/dev/null | grep -qE "${RS:-16384}:${RE:-32768}/udp" && pass "Firewall (ufw) opens the RTP range" \
    || fail "Firewall (ufw) is on but does not show the RTP range open — no audio." "sudo ufw allow ${RS:-16384}:${RE:-32768}/udp"
else
  note "No active ufw found — make sure UDP ${RS:-16384}-${RE:-32768} is open in any other firewall between agents and this server."
fi

# ── 8. Browser phone certificate ─────────────────────────────────────────────
head_ "Browser phone certificate"
CDIR="$(env_get FS_CERTS_DIR)"; [[ "${CDIR}" == /* ]] || CDIR="$(fs_wss_cert_dir "${PXML}")"
UP="$(env_get SIP_RELAY_UPSTREAM_URL)"
if [[ -z "${CDIR}" || ! -f "${CDIR}/wss.pem" ]]; then
  [[ "$(env_get TELEPHONY_MODE)" == EXTERNAL_PBX ]] && note "No wss.pem (browser phone not used)." \
    || fail "No wss.pem in ${CDIR:-the FreeSWITCH certificate folder}." "Run: sudo bash scripts/prepare-webrtc.sh"
elif ! command -v openssl >/dev/null 2>&1; then
  note "openssl not installed — certificate not checked."
else
  W="${CDIR}/wss.pem"
  if openssl x509 -in "${W}" -noout -checkend 0 >/dev/null 2>&1; then
    openssl x509 -in "${W}" -noout -checkend 2592000 >/dev/null 2>&1 && pass "wss.pem valid for 30+ days ($(openssl x509 -in "${W}" -noout -enddate | cut -d= -f2))" \
      || note "wss.pem expires within 30 days ($(openssl x509 -in "${W}" -noout -enddate | cut -d= -f2))." "Renew the certificate, then: sudo bash scripts/prepare-webrtc.sh"
  else
    fail "wss.pem is expired or unreadable." "Renew the certificate, then: sudo bash scripts/prepare-webrtc.sh"
  fi
  if [[ "${UP}" =~ ^wss://([^/:]+)(:([0-9]+))?/?$ ]]; then
    h="${BASH_REMATCH[1]}"; p="${BASH_REMATCH[3]:-443}"
    if [[ "${h}" =~ ^[0-9.]+$ ]]; then chk=(-checkip "${h}"); else chk=(-checkhost "${h}"); fi
    openssl x509 -in "${W}" -noout "${chk[@]}" 2>/dev/null | grep -q 'does match' && pass "wss.pem covers ${h} (SIP_RELAY_UPSTREAM_URL)" \
      || fail "wss.pem does not cover ${h} — the relay will refuse FreeSWITCH." "Make a certificate that lists ${h}, then: sudo bash scripts/prepare-webrtc.sh"
    live="$(echo | timeout 5 openssl s_client -connect "${h}:${p}" 2>/dev/null | openssl x509 -noout -fingerprint -sha256 2>/dev/null)"
    file="$(openssl x509 -in "${W}" -noout -fingerprint -sha256 2>/dev/null)"
    if [[ -z "${live}" ]]; then note "Could not read the certificate FreeSWITCH serves on ${h}:${p}."
    elif [[ "${live}" == "${file}" ]]; then pass "FreeSWITCH serves the current wss.pem on ${h}:${p}"
    else fail "FreeSWITCH still serves an OLD certificate on ${h}:${p}." "fs_cli -x 'sofia profile ${PROFILE} restart' (phones drop for a few seconds)"; fi
  else
    note "SIP_RELAY_UPSTREAM_URL not set — certificate name and live check skipped."
  fi
  [[ -f "${CDIR}/dtls-srtp.pem" ]] && pass "dtls-srtp.pem present (browser media encryption)" \
    || note "No dtls-srtp.pem in ${CDIR}." "FreeSWITCH creates it on start; restart FreeSWITCH once, or copy wss.pem to dtls-srtp.pem."
fi

# ── 9. Platform files inside FreeSWITCH ──────────────────────────────────────
head_ "Platform files"
SD="$(fs_var script_dir)"
for f in cc_hours.lua cc_overflow.lua ens_blast_trigger.lua ens_playback_handler.lua ers_conference_bridge.lua; do
  [[ -f "${SD}/${f}" ]] && pass "${f} installed" || note "${f} not in ${SD}." "Run: sudo bash scripts/install-freeswitch-files.sh"
done
CC="$(fs_var conf_dir)/autoload_configs/callcenter.conf.xml"
[[ -f "${CC}" ]] && pass "callcenter.conf.xml present ($(grep -c '<queue ' "${CC}" 2>/dev/null) queues)" || note "No callcenter.conf.xml — queues are written there on first save."
DD="$(env_get FS_DIALPLAN_DIR)"; DD="${DD:-$(fs_var conf_dir)/dialplan}"
if [[ -f "${DD}/default/enrs_ivr.xml" || -f "${DD}/enrs_ivr.xml" ]]; then pass "ENRS IVR dialplan file present"; else note "No enrs_ivr.xml yet — created on the first IVR Deploy."; fi
# ENS/ERS Lua scripts read FS_INTERNAL_KEY with os.getenv(): it must be in the FreeSWITCH PROCESS
# environment (systemd Environment=/EnvironmentFile=); a vars.xml global alone is not enough.
# Only presence is checked; the value is never kept or printed.
FSPID="$(pgrep -x freeswitch 2>/dev/null | head -1)"
INVARS=no; K="$(fsx 'global_getvar FS_INTERNAL_KEY')"; [[ -n "${K}" && "${K}" != -ERR* ]] && INVARS=yes; unset K
VARSNOTE=""; [[ "${INVARS}" == yes ]] && VARSNOTE=" (it is only in vars.xml, which these scripts do not read)"
if [[ -n "${FSPID}" && -r "/proc/${FSPID}/environ" ]]; then
  if tr '\0' '\n' < "/proc/${FSPID}/environ" | grep -q '^FS_INTERNAL_KEY=.'; then
    pass "FS_INTERNAL_KEY is in the FreeSWITCH environment (ENS/ERS scripts can report back)"
  else
    fail "FS_INTERNAL_KEY is not in the FreeSWITCH process environment${VARSNOTE}: ENS blasts and ERS calls cannot report back." \
         "Put FS_INTERNAL_KEY=<the INTERNAL_API_KEY value> in a root-only file (e.g. /etc/freeswitch.env, chmod 600), add 'EnvironmentFile=/etc/freeswitch.env' under [Service] with: systemctl edit freeswitch, then restart FreeSWITCH in a quiet moment. (Do not use Environment=: it is readable by every user.)"
  fi
else
  note "Cannot read the FreeSWITCH environment (run with sudo): FS_INTERNAL_KEY for the ENS/ERS scripts not checked (vars.xml: ${INVARS})."
fi
API="$(fsx 'global_getvar ENRS_API_URL')"; API_SHOW="$(echo "${API}" | sed -E 's#^([a-z]+://)([^/@]*@)?([^/]*).*#\1\3#')"
if [[ "${API}" == http* ]]; then
  code="$(curl -s -o /dev/null -m 5 -w '%{http_code}' "${API%/}/api/health" 2>/dev/null)"
  [[ "${code}" == 200 ]] && pass "FreeSWITCH can reach ENRS at ${API_SHOW} (health 200)" \
    || fail "FreeSWITCH cannot reach ENRS at ${API_SHOW} (health: ${code:-no answer})." "Check ENRS_API_URL in vars.xml and that enrs-backend is up (docker compose ps)."
else
  note "ENRS_API_URL is not set in FreeSWITCH." "Run: sudo bash scripts/prepare-freeswitch.sh"
fi

# ── 10. Directory / domain ───────────────────────────────────────────────────
head_ "Agent phones (directory)"
DOM="$(env_get SIP_DOMAIN)"; FSDOM="$(fs_var domain)"
if [[ -n "${DOM}" ]]; then
  [[ "${DOM}" == "${FSDOM}" ]] && pass "SIP_DOMAIN ${DOM} = FreeSWITCH domain" \
    || note "SIP_DOMAIN in .env is ${DOM}, FreeSWITCH's domain is ${FSDOM}." "Agents register and are called as <ext>@SIP_DOMAIN; make both the same."
else
  note "SIP_DOMAIN not in .env (FreeSWITCH domain is ${FSDOM})."
fi

# ── 11. Logging: keypad digits (ENS PINs) must not reach the FreeSWITCH log ────
# FreeSWITCH core writes every received DTMF digit at INFO ("RECV DTMF") and digits collected by
# getDigits at DEBUG, so an operator's ENS PIN lands in freeswitch.log below NOTICE. Production: NOTICE.
# Read-only: the saved setting, per-call overrides and the levels FreeSWITCH is writing right now.
# Never run "fsctl loglevel" without a value to read the level: on FreeSWITCH 1.10 that SETS it to DISABLE.
head_ "Logging (keypad digits)"
lvl_num() { case "$(echo "$1" | tr '[:upper:]' '[:lower:]')" in
  console|0) echo 0 ;; alert|1) echo 1 ;; crit|2) echo 2 ;; err|3) echo 3 ;; warning|4) echo 4 ;;
  notice|5) echo 5 ;; info|6) echo 6 ;; debug|7) echo 7 ;; *) echo "" ;; esac; }
CONF_D="$(fs_var conf_dir)"; SW_CONF="${CONF_D}/autoload_configs/switch.conf.xml"
LOGFIX="In ${SW_CONF}: <param name=\"loglevel\" value=\"notice\"/>, then apply without a restart: fs_cli -x 'fsctl loglevel notice'"
if [[ -r "${SW_CONF}" ]]; then
  LV="$(xml_param "${SW_CONF}" loglevel)"; LN="$(lvl_num "${LV}")"
  if [[ -z "${LV}" ]]; then fail "switch.conf.xml sets no loglevel: FreeSWITCH then logs at DEBUG, so keypad digits (ENS PINs) are written to its log." "${LOGFIX}"
  elif [[ -z "${LN}" ]]; then fail "switch.conf.xml loglevel '${LV}' is not a FreeSWITCH level name: FreeSWITCH then keeps DEBUG and logs keypad digits (ENS PINs)." "${LOGFIX} (valid names: console alert crit err warning notice info debug)"
  elif (( LN >= 6 )); then fail "Saved FreeSWITCH log level is ${LV}: keypad digits (ENS PINs) are written to the FreeSWITCH log." "${LOGFIX}"
  elif (( LN < 4 )); then note "Saved FreeSWITCH log level is ${LV}: warnings are not logged either." "Use notice: digits stay out, warnings and errors stay in."
  else pass "Saved FreeSWITCH log level is ${LV} (keypad digits not logged; warnings and errors kept)"; fi
else
  note "Could not read ${SW_CONF}: saved log level not checked."
fi
# Only an active setting counts: XML comments and Lua/shell comment lines are skipped. The level may follow the
# name anywhere on the same line (set data="session_loglevel=debug", application="session_loglevel" data="debug",
# uuid_loglevel <uuid> debug, Lua concatenation).
OVR=""
if command -v perl >/dev/null 2>&1; then
  while IFS= read -r -d '' f; do
    perl -0777 -ne 's/<!--.*?-->//gs; s/^\s*(--|#).*$//mg; exit(!/(session|uuid)_loglevel.{0,80}?(?<![\w-])(debug|info|[67])(?![\w-])/i)' "$f" 2>/dev/null \
      && OVR="${OVR}${f} "
  done < <(grep -rliIZE '(session|uuid)_loglevel' "${CONF_D}" "$(fs_var script_dir)" 2>/dev/null)
else
  note "perl is not installed: per-call log level overrides (session_loglevel / uuid_loglevel) were not checked."
fi
[[ -n "${OVR}" ]] && fail "A per-call log level override to info/debug is set in: ${OVR}(it would log that call's keypad digits)." "Remove the session_loglevel / uuid_loglevel line, or set it to notice."
LOG_D="$(fs_var log_dir)"; LOG_F="${LOG_D}/freeswitch.log"
if [[ -r "${LOG_F}" ]]; then
  # Lines written in the last 10 minutes at INFO/DEBUG prove the running level is too low (the file keeps older lines).
  # FreeSWITCH writes local server time; run this check on the FreeSWITCH server itself (same clock and time zone).
  WINDOW="$(tail -n 5000 "${LOG_F}" | awk -v since="$(date -d '-10 min' '+%Y-%m-%d %H:%M:%S' 2>/dev/null)" \
    '{ t = ""; if ($1 ~ /^[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]$/) t = $1 " " substr($2,1,8);
       else if ($2 ~ /^[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]$/) t = $2 " " substr($3,1,8);   # "<call uuid> <date> <time>"
       if (t != "" && since != "" && t >= since) print }')"
  LINES10="$(printf '%s' "${WINDOW}" | grep -c . || true)"
  RECENT="$(printf '%s' "${WINDOW}" | grep -cE '\[(INFO|DEBUG)\]' || true)"
  if [[ "${LINES10:-0}" -eq 0 ]]; then
    note "freeswitch.log has no lines from the last 10 minutes, so the running level could not be judged (the saved level above still applies)." "Check again after some calls, or after 10 minutes of normal traffic."
  elif [[ "${RECENT:-0}" -gt 0 ]]; then
    fail "FreeSWITCH wrote INFO/DEBUG lines in the last 10 minutes (${RECENT}): the running log level is below NOTICE (or was, less than 10 minutes ago)." "fs_cli -x 'fsctl loglevel notice' (no restart), set it in switch.conf.xml so it stays after a restart, then run this check again after 10 minutes."
  else
    pass "No INFO/DEBUG lines written to freeswitch.log in the last 10 minutes"
  fi
  PERM="$(stat -c '%a' "${LOG_F}" 2>/dev/null)"
  [[ -n "${PERM}" && "${PERM: -1}" =~ [4-7] ]] && note "freeswitch.log is readable by every user (mode ${PERM})." "chmod 640 ${LOG_D}/freeswitch.log* (owner freeswitch, group adm or root)."
else
  note "Cannot read ${LOG_F} (run with sudo): the running log level was not checked."
fi

echo
echo "SUMMARY: ${NP} PASS / ${NN} NOTE / ${NF} FAIL"
[[ ${NF} -eq 0 ]] && echo "Nothing blocks calls. Read the NOTE lines once." || echo "Fix the FAIL lines (each has its Fix), then run this again."
[[ ${NF} -eq 0 ]]
