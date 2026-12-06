#!/usr/bin/env bash
# =============================================================================
# prepare-webrtc.sh — certificates for the browser phone (TELEPHONY_MODE
# FREESWITCH_WEBRTC or HYBRID). Does nothing when TELEPHONY_MODE=EXTERNAL_PBX.
#
# How the browser phone connects:
#   browser ──https/wss :443──▶ nginx ──▶ cc-backend SIP relay ──wss :7443──▶ FreeSWITCH
# The relay only trusts FreeSWITCH's certificate if it is signed by the CA in
# SIP_RELAY_CA_FILE. This script uses ONE certificate for everything (the web
# certificate in deploy/ssl), as the WebRTC production runbook recommends:
#   1. FreeSWITCH WSS: <FreeSWITCH certs_dir>/wss.pem (FS_CERTS_DIR; on most installs <FS_CONF_DIR>/tls) = deploy/ssl/privkey.pem + fullchain.pem
#      (the old wss.pem is kept as wss.pem.bak-<date>; dtls-srtp.pem is not touched)
#   2. Relay trust:    SIP_RELAY_CA_FILE = deploy/ssl/ca.pem if you put your company /
#      mkcert CA there, otherwise the certificate itself (self-signed certificate)
#   3. Checks that the certificate covers the host in SIP_RELAY_UPSTREAM_URL and
#      shows the FreeSWITCH "internal" profile settings the phone needs.
#
# It does NOT edit sip_profiles/internal.xml and does NOT restart FreeSWITCH.
# The guide shows the two lines to check and the restart command.
#
# Usage (from the deploy folder, as root, AFTER the certificate exists in deploy/ssl):
#   sudo bash scripts/prepare-webrtc.sh
# =============================================================================
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DEPLOY_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
ENV_FILE="${DEPLOY_DIR}/.env"
SSL_DIR="${DEPLOY_DIR}/ssl"

RED='\033[0;31m'; GREEN='\033[0;32m'; YELLOW='\033[1;33m'; NC='\033[0m'
ok()   { echo -e "${GREEN}  OK  ${NC} $1"; }
warn() { echo -e "${YELLOW}  NOTE${NC} $1"; }
die()  { echo -e "${RED}  ERROR${NC} $1" >&2; exit 1; }

[[ $(id -u) -eq 0 ]] || die "Run as root: sudo bash scripts/prepare-webrtc.sh"
[[ -f "${ENV_FILE}" ]] || die "${ENV_FILE} not found. Create it first: bash scripts/make-env.sh"
command -v openssl >/dev/null 2>&1 || die "openssl is not installed. Run: sudo apt-get install -y openssl"
env_get() { { grep -E "^$1=" "${ENV_FILE}" || true; } | tail -1 | cut -d= -f2- | sed -E 's/[[:space:]]+#.*$//; s/^"(.*)"$/\1/; s/^'"'"'(.*)'"'"'$/\1/'; }

MODE="$(env_get TELEPHONY_MODE)"; MODE="${MODE:-EXTERNAL_PBX}"
if [[ "${MODE}" == "EXTERNAL_PBX" ]]; then
  ok "TELEPHONY_MODE=EXTERNAL_PBX: the browser phone is off. Nothing to do."; exit 0
fi
UPSTREAM="$(env_get SIP_RELAY_UPSTREAM_URL)"
CA_DEST="$(env_get SIP_RELAY_CA_FILE)"
CONF="$(env_get FS_CONF_DIR)"
[[ "${UPSTREAM}" =~ ^wss://([^/:]+)(:([0-9]+))?/?$ ]] || die "SIP_RELAY_UPSTREAM_URL must look like wss://<server-ip>:7443 (now: '${UPSTREAM}')."
UP_HOST="${BASH_REMATCH[1]}"; UP_PORT="${BASH_REMATCH[3]:-443}"
[[ -n "${CONF}" && -d "${CONF}" ]] || die "FS_CONF_DIR '${CONF}' does not exist."
[[ -n "${CA_DEST}" ]] || die "SIP_RELAY_CA_FILE is empty in .env. Set it to ${CONF}/tls/omni-relay-ca.pem"
case "${CA_DEST}" in "${CONF}"/*) ;; *) die "SIP_RELAY_CA_FILE must be inside FS_CONF_DIR (${CONF}) — that folder is the one the cc-backend container can read.";; esac

CERT="${SSL_DIR}/fullchain.pem"; KEY="${SSL_DIR}/privkey.pem"
[[ -f "${CERT}" && -f "${KEY}" ]] || die "No certificate in ${SSL_DIR}. Do the certificate step of the guide first."
[[ "$(openssl x509 -in "${CERT}" -noout -pubkey | sha256sum)" == "$(openssl pkey -in "${KEY}" -pubout | sha256sum)" ]] \
  || die "fullchain.pem and privkey.pem do not belong together."
ok "Certificate and key belong together"

if [[ "${UP_HOST}" =~ ^[0-9.]+$ ]]; then CHECK=(-checkip "${UP_HOST}"); else CHECK=(-checkhost "${UP_HOST}"); fi
if openssl x509 -in "${CERT}" -noout "${CHECK[@]}" 2>/dev/null | grep -q 'does match'; then
  ok "Certificate covers ${UP_HOST} (the relay connects to wss://${UP_HOST}:${UP_PORT})"
else
  die "The certificate does not include ${UP_HOST}. Make a certificate that lists it (guide, certificate step), or change SIP_RELAY_UPSTREAM_URL."
fi
openssl x509 -in "${CERT}" -noout -checkend 2592000 >/dev/null || warn "The certificate expires within 30 days."

# ── 1. FreeSWITCH wss.pem ────────────────────────────────────────────────────
# The folder the "internal" SIP profile really reads wss.pem from: FS_CERTS_DIR in .env if
# set (manual override), else the profile's tls-cert-dir, else FreeSWITCH's certs_dir, else
# the old default <FS_CONF_DIR>/tls.
# shellcheck source=lib/fs-dirs.sh
source "${SCRIPT_DIR}/lib/fs-dirs.sh"
PROFILE_XML="$(env_get FS_SIP_PROFILE_DIR)"; PROFILE_XML="${PROFILE_XML:-${CONF}/sip_profiles}/internal.xml"
TLS_DIR="$(env_get FS_CERTS_DIR)"
[[ "${TLS_DIR}" == /* ]] || TLS_DIR="$(fs_wss_cert_dir "${PROFILE_XML}")"
[[ "${TLS_DIR}" == /* ]] || { TLS_DIR="${CONF}/tls"; warn "Could not ask FreeSWITCH for its certificate folder; using ${TLS_DIR}. Check: fs_cli -x 'global_getvar certs_dir'"; }
ok "FreeSWITCH certificate folder: ${TLS_DIR}"
if [[ ! -d "${TLS_DIR}" ]]; then
  # New folder: give it FreeSWITCH's group (from FS_CONF_DIR) so a non-root FreeSWITCH can read wss.pem.
  install -d -m 750 "${TLS_DIR}"; chgrp "$(stat -c %g "${CONF}")" "${TLS_DIR}"
fi
STAMP="$(date +%Y%m%d-%H%M%S)"
if [[ -f "${TLS_DIR}/wss.pem" ]]; then
  cp -p "${TLS_DIR}/wss.pem" "${TLS_DIR}/wss.pem.bak-${STAMP}"; chmod 600 "${TLS_DIR}/wss.pem.bak-${STAMP}"
  warn "Old FreeSWITCH wss.pem kept as ${TLS_DIR}/wss.pem.bak-${STAMP}"
fi
GRP="$(stat -c %G "${TLS_DIR}")"
T="$(mktemp "${TLS_DIR}/.wss.XXXXXX")"
cat "${KEY}" "${CERT}" > "${T}"
chown "root:${GRP}" "${T}"; chmod 640 "${T}"; mv "${T}" "${TLS_DIR}/wss.pem"
ok "FreeSWITCH WSS certificate: ${TLS_DIR}/wss.pem (group ${GRP}, mode 640)"

# ── 2. CA the relay trusts ───────────────────────────────────────────────────
if [[ -f "${SSL_DIR}/ca.pem" ]]; then SRC="${SSL_DIR}/ca.pem"; WHAT="your CA (deploy/ssl/ca.pem)"; else SRC="${CERT}"; WHAT="the self-signed certificate itself"; fi
openssl verify -CAfile "${SRC}" "${CERT}" >/dev/null 2>&1 \
  || die "${SRC} does not verify ${CERT}. Put the CA that signed the certificate in deploy/ssl/ca.pem."
install -d -m 755 "$(dirname "${CA_DEST}")"
install -m 644 "${SRC}" "${CA_DEST}"
ok "Relay trusts ${WHAT}: ${CA_DEST}"

# ── 3. FreeSWITCH internal profile (checked, not changed) ────────────────────
PROFILE="$(env_get FS_SIP_PROFILE_DIR)"; PROFILE="${PROFILE:-${CONF}/sip_profiles}/internal.xml"
if [[ -f "${PROFILE}" ]]; then
  for p in wss-binding apply-candidate-acl; do
    line="$( { grep -E "<param[[:space:]]+name=\"${p}\"" "${PROFILE}" || true; } | { grep -v '<!--' || true; } | head -1 | sed -E 's/^[[:space:]]+//')"
    if [[ -n "${line}" ]]; then ok "internal.xml: ${line}"; else warn "internal.xml has no active '${p}' line — add it (guide, browser phone step)."; fi
  done
else
  warn "${PROFILE} not found — check the FreeSWITCH internal profile by hand (guide)."
fi

echo
warn "Apply in FreeSWITCH (phones on the internal profile drop for a few seconds):"
echo "        fs_cli -x reloadxml && fs_cli -x 'sofia profile internal restart'"
echo "     Check after ~10 s (must show your certificate's subject):"
echo "        echo | openssl s_client -connect ${UP_HOST}:${UP_PORT} 2>/dev/null | openssl x509 -noout -subject"
