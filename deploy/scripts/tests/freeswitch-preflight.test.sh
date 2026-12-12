#!/usr/bin/env bash
# Tests for scripts/freeswitch-preflight.sh with a fake fs_cli (no FreeSWITCH needed).
#   bash deploy/scripts/tests/freeswitch-preflight.test.sh
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PF="${HERE}/../freeswitch-preflight.sh"
T="$(mktemp -d)"; trap 'rm -rf "${T}"' EXIT
P=0; F=0
ok()  { echo "PASS  $1"; P=$((P+1)); }
bad() { echo "FAIL  $1"; F=$((F+1)); }

# fake FreeSWITCH layout
C="${T}/conf"; mkdir -p "${C}/autoload_configs" "${C}/sip_profiles" "${C}/dialplan/default" "${T}/scripts" "${T}/tls" "${T}/bin"
cat > "${C}/sip_profiles/internal.xml" <<'EOF'
<profile name="internal"><settings>
  <!-- <param name="apply-candidate-acl" value="commented.out"/> -->
  <param name="apply-candidate-acl" value="agents"/>
</settings></profile>
EOF
echo '<configuration><settings><param name="listen-ip" value="10.0.0.5"/><param name="apply-inbound-acl" value="esl_clients"/></settings></configuration>' > "${C}/autoload_configs/event_socket.conf.xml"
echo '<configuration/>' > "${C}/autoload_configs/switch.conf.xml"
openssl req -x509 -newkey rsa:2048 -nodes -days 400 -subj "/CN=10.0.0.5" -keyout "${T}/k" -out "${T}/c" >/dev/null 2>&1
cat "${T}/k" "${T}/c" > "${T}/tls/wss.pem"; cp "${T}/tls/wss.pem" "${T}/tls/dtls-srtp.pem"

# fake fs_cli: answers from env FAKE_* so each case can change one thing
cat > "${T}/bin/fs_cli" <<EOF
#!/usr/bin/env bash
cmd="\$2"
case "\${cmd}" in
  status) printf 'UP 0 years, 1 days\nFreeSWITCH (Version 1.10.12 fake) is ready\n' ;;
  "module_exists mod_opus") echo "\${FAKE_OPUS:-true}" ;;
  module_exists*) echo true ;;
  "global_getvar conf_dir") echo "${C}" ;;
  "global_getvar script_dir") echo "${T}/scripts" ;;
  "global_getvar certs_dir") echo "${T}/tls" ;;
  "global_getvar domain") echo "example.test" ;;
  global_getvar*) echo "" ;;
  "sofia status profile internal") printf 'Name             \tinternal\nContext          \tpublic\nExt-RTP-IP       \t10.0.0.5\nExt-SIP-IP       \t10.0.0.5\nWSS-BIND-URL     \tsips:mod_sofia@10.0.0.5:7443;transport=wss\nCODECS IN        \tOPUS,PCMU\n' ;;
  "acl 192.168.10.1 agents") echo true ;;
  acl*) echo false ;;
  *) echo "-ERR fake" ;;
esac
EOF
chmod +x "${T}/bin/fs_cli"
run() { PATH="${T}/bin:${PATH}" bash "${PF}" --env "${T}/none.env" "$@" 2>&1; }

out="$(run --agent-subnet 192.168.10.0/24)"; rc=$?
[[ ${rc} == 0 ]] && ok "healthy fake: exit 0" || { bad "healthy fake: exit ${rc}"; echo "${out}" | grep -E "FAIL"; }
echo "${out}" | grep -q "allows media candidates from ACL 'agents'" && ok "reads the active candidate ACL, ignores the commented one" || bad "candidate ACL not read"
echo "${out}" | grep -q "ESL listens on 10.0.0.5" && ok "reads ESL listen-ip" || bad "ESL listen-ip"

out="$(run --agent-subnet 172.16.0.0/16)"; rc=$?
[[ ${rc} == 1 ]] && echo "${out}" | grep -q "Agents on 172.16.0.0/16 are NOT allowed" && ok "agent subnet outside the ACL: FAIL with fix, exit 1" || bad "subnet outside ACL not flagged (rc=${rc})"

out="$(FAKE_OPUS=false run --agent-subnet 192.168.10.0/24)"; rc=$?
[[ ${rc} == 1 ]] && echo "${out}" | grep -q "mod_opus is not loaded" && ok "missing module: FAIL, exit 1" || bad "missing module not flagged"

printf 'FS_SCRIPT_DIR=/elsewhere\nFS_ESL_PASSWORD=ClueCon\nSIP_DOMAIN=other.test\n' > "${T}/bad.env"
out="$(PATH="${T}/bin:${PATH}" bash "${PF}" --env "${T}/bad.env" --agent-subnet 192.168.10.0/24 2>&1)"
echo "${out}" | grep -q "FS_SCRIPT_DIR in .env is /elsewhere" && ok ".env folder differs from FreeSWITCH: FAIL" || bad "folder mismatch"
echo "${out}" | grep -q "FreeSWITCH default (ClueCon)" && ok "default ESL password: FAIL" || bad "ClueCon not flagged"
echo "${out}" | grep -q "ClueCon" && ! echo "${out}" | grep -qE "auth |Password=" && ok "password not echoed beyond the default-name warning" || bad "password echo check"
echo "${out}" | grep -q "SIP_DOMAIN in .env is other.test" && ok "SIP domain mismatch noted" || bad "domain mismatch"

PATH="/usr/bin:/bin" bash "${PF}" --env "${T}/none.env" >/dev/null 2>&1; rc=$?
[[ ${rc} == 1 ]] && ok "no fs_cli: FAIL, exit 1" || bad "no fs_cli rc=${rc}"

echo "SUMMARY: ${P} PASS / ${F} FAIL"
[[ ${F} == 0 ]]
