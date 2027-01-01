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
  <param name="apply-candidate-acl" value="vpn"/>
</settings></profile>
EOF
echo '<configuration><settings><param name="listen-ip" value="127.0.0.1"/><param name="apply-inbound-acl" value="esl_clients"/></settings></configuration>' > "${C}/autoload_configs/event_socket.conf.xml"
echo '<configuration><settings><!-- <param name="loglevel" value="debug"/> --><param name="loglevel" value="notice"/></settings></configuration>' > "${C}/autoload_configs/switch.conf.xml"
mkdir -p "${T}/log"; : > "${T}/log/freeswitch.log"; chmod 640 "${T}/log/freeswitch.log"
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
  "global_getvar log_dir") echo "${T}/log" ;;
  fsctl*) echo "fsctl-called" >> "${T}/fsctl.calls"; echo "+OK" ;;
  global_getvar*) echo "" ;;
  "sofia status profile internal") printf 'Name             \tinternal\nContext          \tpublic\nExt-RTP-IP       \t10.0.0.5\nExt-SIP-IP       \t10.0.0.5\nWSS-BIND-URL     \tsips:mod_sofia@10.0.0.5:7443;transport=wss\nCODECS IN        \tOPUS,PCMU\n' ;;
  "acl 192.168.10.1 agents"|"acl 192.168.10.254 agents") echo true ;;
  "acl 10.8.0.1 vpn"|"acl 10.8.255.254 vpn") echo true ;;
  "acl 192.168.20.1 agents") echo true ;;
  "acl 192.168.10.77 agents") echo true ;;
  acl*) echo false ;;
  *) echo "-ERR fake" ;;
esac
EOF
chmod +x "${T}/bin/fs_cli"
run() { PATH="${T}/bin:${PATH}" bash "${PF}" --env "${T}/none.env" "$@" 2>&1; }

out="$(run --agent-subnet 192.168.10.0/24)"; rc=$?
[[ ${rc} == 0 ]] && ok "healthy fake: exit 0" || { bad "healthy fake: exit ${rc}"; echo "${out}" | grep -E "FAIL"; }
echo "${out}" | grep -q "candidates from ACL(s): agents vpn" && ok "reads every active candidate ACL, ignores the commented one" || bad "candidate ACLs not read"
echo "${out}" | grep -q "ESL listens on 127.0.0.1:8021 (backends on this host)" && ok "ESL on 127.0.0.1 is fine for backends on this host" || bad "ESL listen-ip (pm2)"

out="$(run --agent-subnet 10.8.0.0/16)"; [[ $? == 0 ]] && ok "network allowed only by the SECOND candidate ACL passes" || bad "second ACL not used"
out="$(run --agent-subnet 192.168.20.0/24)"; [[ $? == 1 ]] && echo "${out}" | grep -q "NOT (fully) allowed" && ok "network allowed only in part: FAIL" || bad "partial network not caught"
out="$(run --agent-subnet 192.168.10.77/32)"; [[ $? == 0 ]] && ok "/32 checks that exact address" || bad "/32 wrong address"
out="$(run --agent-subnet 300.1.1.0/24)"; echo "${out}" | grep -q "not an IPv4 network" && ok "invalid address skipped with a NOTE" || bad "invalid address"
out="$(run --agent-subnet)"; [[ $? == 2 ]] && ok "option without a value: exit 2" || bad "missing option value"
out="$(run --profile 'x;y')"; [[ $? == 2 ]] && ok "unsafe profile name refused" || bad "profile name not checked"
printf 'FS_ESL_HOST=host.docker.internal
' > "${T}/docker.env"
out="$(PATH="${T}/bin:${PATH}" bash "${PF}" --env "${T}/docker.env" --agent-subnet 192.168.10.0/24 2>&1)"
echo "${out}" | grep -q "Docker backends (FS_ESL_HOST=host.docker.internal)" && ok "ESL on 127.0.0.1 with Docker backends: FAIL" || bad "docker ESL listen-ip"

# fake ESL server on 127.0.0.1:18021 (one connection per call)
if command -v nc >/dev/null 2>&1; then
  esl() { # $1 = accepted password, $2 = "rude" to reject by ACL
    ( coproc NC { timeout 10 nc -l 127.0.0.1 18021; }
      if [[ "${2:-}" == rude ]]; then printf 'Content-Type: text/rude-rejection
Content-Length: 0

' >&"${NC[1]}"; sleep 1; exit 0; fi
      printf 'Content-Type: auth/request

' >&"${NC[1]}"
      read -r l <&"${NC[0]}"; [[ "${l}" == "auth $1" ]] && r='+OK accepted' || r='-ERR invalid'
      printf 'Content-Type: command/reply
Reply-Text: %s

' "${r}" >&"${NC[1]}"; sleep 1 ) &
    sleep 0.5
  }
  printf 'FS_ESL_PORT=18021
FS_ESL_PASSWORD=Right-Pass-123
' > "${T}/esl.env"
  esl Right-Pass-123; out="$(PATH="${T}/bin:${PATH}" bash "${PF}" --env "${T}/esl.env" --agent-subnet 192.168.10.0/24 2>&1)"; wait
  echo "${out}" | grep -q "ESL password in .env is accepted" && ok "ESL: right password PASS" || { bad "ESL right password"; echo "${out}" | grep -i esl; }
  echo "${out}" | grep -q "Right-Pass-123" && bad "ESL password printed" || ok "ESL password never printed"
  esl Other-Pass; out="$(PATH="${T}/bin:${PATH}" bash "${PF}" --env "${T}/esl.env" --agent-subnet 192.168.10.0/24 2>&1)"; wait
  echo "${out}" | grep -q "refuses the ESL password" && ok "ESL: wrong password FAIL" || bad "ESL wrong password"
  esl x rude; out="$(PATH="${T}/bin:${PATH}" bash "${PF}" --env "${T}/esl.env" --agent-subnet 192.168.10.0/24 2>&1)"; wait
  echo "${out}" | grep -q "refused this server's own address" && ok "ESL: ACL rejection is a NOTE, not a wrong-password FAIL" || bad "ESL rude rejection"
else
  echo "SKIP  ESL socket tests (no nc)"
fi

out="$(run --agent-subnet 172.16.0.0/16)"; rc=$?
[[ ${rc} == 1 ]] && echo "${out}" | grep -q "Agents on 172.16.0.0/16 are NOT (fully) allowed" && ok "agent subnet outside the ACL: FAIL with fix, exit 1" || bad "subnet outside ACL not flagged (rc=${rc})"

out="$(FAKE_OPUS=false run --agent-subnet 192.168.10.0/24)"; rc=$?
[[ ${rc} == 1 ]] && echo "${out}" | grep -q "mod_opus is not loaded" && ok "missing module: FAIL, exit 1" || bad "missing module not flagged"

printf 'FS_SCRIPT_DIR=/elsewhere\nFS_ESL_PASSWORD=ClueCon\nSIP_DOMAIN=other.test\n' > "${T}/bad.env"
out="$(PATH="${T}/bin:${PATH}" bash "${PF}" --env "${T}/bad.env" --agent-subnet 192.168.10.0/24 2>&1)"
echo "${out}" | grep -q "FS_SCRIPT_DIR in .env is /elsewhere" && ok ".env folder differs from FreeSWITCH: FAIL" || bad "folder mismatch"
echo "${out}" | grep -q "FreeSWITCH default (ClueCon)" && ok "default ESL password: FAIL" || bad "ClueCon not flagged"
echo "${out}" | grep -q "ClueCon" && ! echo "${out}" | grep -qE "auth |Password=" && ok "password not echoed beyond the default-name warning" || bad "password echo check"
echo "${out}" | grep -q "SIP_DOMAIN in .env is other.test" && ok "SIP domain mismatch noted" || bad "domain mismatch"

# ── logging (keypad digits / ENS PINs) ──
out="$(run --agent-subnet 192.168.10.0/24)"
echo "${out}" | grep -q "Saved FreeSWITCH log level is notice" && ok "log level notice: PASS (commented debug ignored)" || bad "notice not passed"
echo "${out}" | grep -q "no lines from the last 10 minutes, so the running level could not be judged" && ok "empty/rotated log: NOTE, not a PASS" || bad "empty log"
printf '%s 91.00%% [NOTICE] switch_core.c:1 fine\n' "$(date '+%Y-%m-%d %H:%M:%S.000000')" > "${T}/log/freeswitch.log"
out="$(run --agent-subnet 192.168.10.0/24)"; [[ $? == 0 ]] && echo "${out}" | grep -q "No INFO/DEBUG lines written" && ok "recent NOTICE lines only: PASS" || bad "recent NOTICE only"
: > "${T}/log/freeswitch.log"
SW="${C}/autoload_configs/switch.conf.xml"; cp "${SW}" "${T}/sw.bak"
for lv in debug info 7 DEBUG; do
  echo "<configuration><settings><param name=\"loglevel\" value=\"${lv}\"/></settings></configuration>" > "${SW}"
  out="$(run --agent-subnet 192.168.10.0/24)"; rc=$?
  [[ ${rc} == 1 ]] && echo "${out}" | grep -q "Saved FreeSWITCH log level is ${lv}: keypad digits" && ok "saved level ${lv}: FAIL, exit 1" || bad "saved level ${lv} not rejected"
done
echo '<configuration><settings/></configuration>' > "${SW}"
out="$(run --agent-subnet 192.168.10.0/24)"; [[ $? == 1 ]] && echo "${out}" | grep -q "sets no loglevel" && ok "no saved level (= DEBUG): FAIL" || bad "missing loglevel not rejected"
for lv in error warn debug5; do
  echo "<configuration><settings><param name=\"loglevel\" value=\"${lv}\"/></settings></configuration>" > "${SW}"
  out="$(run --agent-subnet 192.168.10.0/24)"; [[ $? == 1 ]] && echo "${out}" | grep -q "'${lv}' is not a FreeSWITCH level name" && ok "invalid level name ${lv}: FAIL (FreeSWITCH keeps DEBUG)" || bad "invalid level ${lv}"
done
echo '<configuration><settings><param name="loglevel" value="err"/></settings></configuration>' > "${SW}"
out="$(run --agent-subnet 192.168.10.0/24)"; [[ $? == 0 ]] && echo "${out}" | grep -q "warnings are not logged" && ok "level err: NOTE only (warnings hidden)" || bad "err level"
cp "${T}/sw.bak" "${SW}"
echo '<action application="set" data="session_loglevel=debug"/>' > "${C}/dialplan/default/zz.xml"
out="$(run --agent-subnet 192.168.10.0/24)"; [[ $? == 1 ]] && echo "${out}" | grep -q "per-call log level override" && ok "session_loglevel=debug in the dialplan: FAIL" || bad "per-call override not caught"
echo '<action application="export" data="{Session_LogLevel=DEBUG}"/>' > "${C}/dialplan/default/zz.xml"
out="$(run --agent-subnet 192.168.10.0/24)"; [[ $? == 1 ]] && ok "override in other letter case: FAIL" || bad "mixed-case override missed"
echo 'session:execute("set", "uuid_loglevel=7")' > "${T}/scripts/zz.lua"
out="$(run --agent-subnet 192.168.10.0/24)"; [[ $? == 1 ]] && echo "${out}" | grep -q "zz.lua" && ok "numeric override in a Lua script: FAIL" || bad "script override missed"
printf -- '-- session:execute("set", "session_loglevel=debug")\n' > "${T}/scripts/zz.lua"
printf '<!-- <action application="set" data="session_loglevel=debug"/> -->\n' > "${C}/dialplan/default/zz.xml"
out="$(run --agent-subnet 192.168.10.0/24)"; [[ $? == 0 ]] && ok "commented-out overrides (Lua and XML): ignored" || bad "commented override failed"
echo '<action application="session_loglevel" data="debug"/>' > "${C}/dialplan/default/zz.xml"; rm -f "${T}/scripts/zz.lua"
out="$(run --agent-subnet 192.168.10.0/24)"; [[ $? == 1 ]] && ok "application=session_loglevel data=debug: FAIL" || bad "application form missed"
echo 'api:execute("uuid_loglevel", uuid .. " debug")' > "${T}/scripts/zz.lua"; rm -f "${C}/dialplan/default/zz.xml"
out="$(run --agent-subnet 192.168.10.0/24)"; [[ $? == 1 ]] && ok "uuid_loglevel <uuid> debug (Lua concatenation): FAIL" || bad "uuid form missed"
echo 'api:execute("uuid_loglevel", "0123abcd-6a7b-4000-8000-000000000067 notice")' > "${T}/scripts/zz.lua"
out="$(run --agent-subnet 192.168.10.0/24)"; [[ $? == 0 ]] && ok "uuid_loglevel <uuid> notice (uuid has 6/7 digits): allowed" || bad "uuid digits false FAIL"
mkdir -p "${T}/scripts/my dir"; echo 'session:execute("set","session_loglevel=info")' > "${T}/scripts/my dir/zz.lua"
out="$(run --agent-subnet 192.168.10.0/24)"; [[ $? == 1 ]] && ok "override in a path with a space: FAIL" || bad "space in path"
rm -rf "${T}/scripts/zz.lua" "${T}/scripts/my dir"
echo '<action application="set" data="session_loglevel=notice"/>' > "${C}/dialplan/default/zz.xml"
out="$(run --agent-subnet 192.168.10.0/24)"; [[ $? == 0 ]] && ok "session_loglevel=notice: allowed" || bad "notice override rejected"
rm -f "${C}/dialplan/default/zz.xml"
L="${T}/log/freeswitch.log"
printf '%s 91.00%% [INFO] switch_channel.c:528 RECV DTMF x\n' "$(date -d '-2 hours' '+%Y-%m-%d %H:%M:%S.000000')" > "${L}"
out="$(run --agent-subnet 192.168.10.0/24)"; [[ $? == 0 ]] && ok "old INFO line only: PASS (level lowered since)" || bad "old INFO line wrongly failed"
printf '0123abcd-0000-4000-8000-000000000000 %s 91.00%% [DEBUG] switch_cpp.cpp:926 x\n' "$(date '+%Y-%m-%d %H:%M:%S.000000')" >> "${L}"
out="$(run --agent-subnet 192.168.10.0/24)"; [[ $? == 1 ]] && echo "${out}" | grep -q "in the last 10 minutes (1)" && ok "recent DEBUG line (uuid first): FAIL" || bad "recent DEBUG line not caught"
printf '%s 91.00%% [INFO] switch_channel.c:528 RECV DTMF x\n' "$(date '+%Y-%m-%d %H:%M:%S.000000')" > "${L}"
out="$(run --agent-subnet 192.168.10.0/24)"; [[ $? == 1 ]] && echo "${out}" | grep -q "in the last 10 minutes (1)" && ok "recent INFO line (time first): FAIL" || bad "recent time-first INFO line not caught"
chmod 000 "${L}"; out="$(run --agent-subnet 192.168.10.0/24)"; rc=$?; chmod 640 "${L}"
if [[ $(id -u) == 0 ]]; then echo "SKIP  unreadable log (running as root)"; else
  [[ ${rc} == 0 ]] && echo "${out}" | grep -q "Cannot read .*freeswitch.log" && ok "unreadable log: NOTE, exit 0" || bad "unreadable log"; fi
: > "${L}"; chmod 644 "${L}"
out="$(run --agent-subnet 192.168.10.0/24)"; echo "${out}" | grep -q "readable by every user (mode 644)" && ok "world-readable log: NOTE" || bad "log mode"
chmod 640 "${L}"
[[ ! -e "${T}/fsctl.calls" ]] && ok "never runs fsctl (no-value fsctl loglevel would DISABLE logging)" || bad "fsctl was called"

PATH="/usr/bin:/bin" bash "${PF}" --env "${T}/none.env" >/dev/null 2>&1; rc=$?
[[ ${rc} == 1 ]] && ok "no fs_cli: FAIL, exit 1" || bad "no fs_cli rc=${rc}"

echo "SUMMARY: ${P} PASS / ${F} FAIL"
[[ ${F} == 0 ]]
