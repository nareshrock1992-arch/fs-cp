#!/usr/bin/env bash
# lib/esl-password.sh
# Shared helpers for the FreeSWITCH ESL password (FS_ESL_PASSWORD).
# Sourced by prepare-freeswitch.sh, validate-deployment.sh and the self-test
# deploy/scripts/tests/esl-password-check.test.sh. No root, no FreeSWITCH,
# no network needed.
#
# Rules for FS_ESL_PASSWORD:
#   - not empty, not the CHANGE_ME placeholder (any upper/lower case)
#   - not "ClueCon" (the FreeSWITCH default, any upper/lower case)
#   - at least 16 characters
#   - only these characters:  A-Z a-z 0-9 . _ - + = / @ % : , ~
#     Anything else (space, quotes, # & | < > $ backslash ...) can break .env
#     parsing, docker compose, the XML file or the ESL "auth" line, so it is
#     REFUSED with a clear message (not escaped).
# Generate a good one with:  openssl rand -hex 24
#
# These helpers never print the password itself.

ESL_PASSWORD_MIN_LEN=16
ESL_PASSWORD_HINT="Generate one with: openssl rand -hex 24"
ESL_PASSWORD_ALLOWED_RE='^[A-Za-z0-9._+=/@%:,~-]+$'

# esl_password_problem PASSWORD
# Prints a plain reason and returns 1 if the password must be refused.
# Prints nothing and returns 0 if the password is acceptable.
esl_password_problem() {
  local pw="${1-}"
  local lower
  lower="$(printf '%s' "${pw}" | tr '[:upper:]' '[:lower:]')"

  if [[ -z "${pw}" ]]; then
    echo "FS_ESL_PASSWORD is empty. ${ESL_PASSWORD_HINT}"
    return 1
  fi
  if [[ "${lower}" == *"change_me"* ]]; then
    echo "FS_ESL_PASSWORD is still the placeholder. ${ESL_PASSWORD_HINT}"
    return 1
  fi
  if [[ "${lower}" == "cluecon" ]]; then
    echo "FS_ESL_PASSWORD is the FreeSWITCH default (ClueCon), which everyone knows. ${ESL_PASSWORD_HINT}"
    return 1
  fi
  if (( ${#pw} < ESL_PASSWORD_MIN_LEN )); then
    echo "FS_ESL_PASSWORD is too short (${#pw} characters, need at least ${ESL_PASSWORD_MIN_LEN}). ${ESL_PASSWORD_HINT}"
    return 1
  fi
  if [[ ! "${pw}" =~ ${ESL_PASSWORD_ALLOWED_RE} ]]; then
    echo "FS_ESL_PASSWORD has a character that is not allowed. Use only letters, digits and . _ - + = / @ % : , ~ (spaces, quotes, # & | < > \$ and backslash break the config files). ${ESL_PASSWORD_HINT}"
    return 1
  fi
  return 0
}

# secret_fingerprint VALUE
# Safe description of a secret: its length and the first 8 hex characters of
# its sha256. Admins can compare two values without showing them:
#   printf '%s' 'the-value' | sha256sum | cut -c1-8
secret_fingerprint() {
  local v="${1-}" sum=""
  if [[ -z "${v}" ]]; then
    echo "empty"
    return 0
  fi
  if command -v sha256sum >/dev/null 2>&1; then
    sum="$(printf '%s' "${v}" | sha256sum | cut -c1-8)"
  elif command -v openssl >/dev/null 2>&1; then
    sum="$(printf '%s' "${v}" | openssl dgst -sha256 -r | cut -c1-8)"
  fi
  if [[ -n "${sum}" ]]; then
    echo "${#v} chars, sha256 ${sum}"
  else
    echo "${#v} chars"
  fi
}

# esl_conf_password FILE
# Prints the password value from the first <param name="password" value="..."/>.
esl_conf_password() {
  grep 'name="password"' "${1}" 2>/dev/null | head -1 | tr -d '\r' \
    | sed -E 's/.*value="([^"]*)".*/\1/' || true
}

# esl_render_minimal_conf PASSWORD
# Prints a minimal, safe event_socket.conf.xml (loopback only).
esl_render_minimal_conf() {
  cat <<XMLEOF
<configuration name="event_socket.conf" description="Socket Client">
  <settings>
    <param name="nat-map" value="false"/>
    <param name="listen-ip" value="127.0.0.1"/>
    <param name="listen-port" value="8021"/>
    <param name="password" value="${1}"/>
    <param name="apply-inbound-acl" value="loopback.auto"/>
  </settings>
</configuration>
XMLEOF
}

# esl_set_password_in_conf FILE PASSWORD
# Sets the value of every <param name="password" value="..."> line in FILE
# (same lines the old sed changed). Pure bash string handling, no sed/regex,
# so no character in the password is treated as a command. Keeps the file's
# owner and mode (rewrites the content in place).
# Returns 2 if the file has no password param (nothing changed).
esl_set_password_in_conf() {
  local file="${1}" pw="${2}" tmp line pre rest mid after post found=0
  grep -q 'name="password"' "${file}" || return 2
  tmp="$(mktemp "${file}.tmp.XXXXXX")"
  while IFS= read -r line || [[ -n "${line}" ]]; do
    if [[ "${line}" == *'name="password"'*'value="'* ]]; then
      pre="${line%%'name="password"'*}"
      rest="${line#*'name="password"'}"
      mid="${rest%%'value="'*}"
      after="${rest#*'value="'}"
      post="${after#*'"'}"
      line="${pre}"'name="password"'"${mid}"'value="'"${pw}"'"'"${post}"
      found=1
    fi
    printf '%s\n' "${line}"
  done < "${file}" > "${tmp}"
  if [[ "${found}" -eq 1 ]]; then
    cat "${tmp}" > "${file}"
  fi
  rm -f "${tmp}"
  [[ "${found}" -eq 1 ]] || return 2
}

# esl_password_fingerprint VALUE
# Like secret_fingerprint, but shows the sha256 prefix only for a value that
# passes the password rules. A weak value (ClueCon, short, placeholder) has so
# few possibilities that even a short hash would give it away, so only its
# length is shown.
esl_password_fingerprint() {
  local v="${1-}"
  if [[ -z "${v}" ]]; then
    echo "empty"
  elif esl_password_problem "${v}" >/dev/null; then
    secret_fingerprint "${v}"
  else
    echo "${#v} chars, does not meet the password rules"
  fi
}

# dotenv_setting_re NAME
# Extended regex for every line docker compose reads as a setting of NAME:
#   NAME=v   export NAME=v   leading spaces/TABs   NAME = v   NAME: v
# (Compose v5.4.0 accepts all of these; the last one wins.) "#NAME=..." is a
# comment and does not match.
dotenv_setting_re() {
  printf '^[[:space:]]*(export[[:space:]]+)?%s[[:space:]]*[=:]' "${1}"
}

# dotenv_raw_value FILE NAME
# The value part of the LAST setting line of NAME (any form above), with a
# trailing CR and a " #comment" (space(s) then #) removed. Quotes are kept.
dotenv_raw_value() {
  local file="${1}" name="${2}"
  grep -E "$(dotenv_setting_re "${name}")" "${file}" 2>/dev/null | tail -n 1 \
    | sed -E "s/^[[:space:]]*(export[[:space:]]+)?${name}[[:space:]]*[=:]//; s/\r\$//; s/ +#.*\$//" || true
}

# dotenv_value FILE NAME
# Prints the value of NAME from a .env file, read the way docker compose
# reads it, so the scripts see the same value the containers get:
#   - the LAST setting line wins (like docker compose). The scripts refuse a
#     .env that sets the same name twice, or in any other form than a plain
#     NAME=value line (see dotenv_duplicate_problem), so in practice there is
#     exactly one plain line.
#   - a trailing CR is removed (file saved with Windows CRLF line endings)
#   - " #comment" (space(s) then #) after the value is removed. A TAB before
#     # is NOT a comment for docker compose either: the TAB and # stay in the
#     value (and the password rules then refuse it).
#   - ONE matching pair of outer quotes ("..." or '...') is removed
# Any other quote stays in the value (and the ESL password rules then refuse
# it), so the value written to FreeSWITCH is never silently different from
# the value docker compose passes to the backends. $ and backslash are
# checked separately (esl_password_problem, vars_xml_value_problem,
# dotenv_interpolation_problem).
dotenv_value() {
  local v
  v="$(dotenv_raw_value "${1}" "${2}")"
  if (( ${#v} >= 2 )); then
    if [[ "${v:0:1}" == '"' && "${v: -1}" == '"' ]] \
       || [[ "${v:0:1}" == "'" && "${v: -1}" == "'" ]]; then
      v="${v:1:${#v}-2}"
    fi
  fi
  printf '%s\n' "${v}"
}

# dotenv_duplicate_problem FILE NAME...
# Every line docker compose reads as a setting of NAME counts (see
# dotenv_setting_re; "#NAME=" comment lines do not). For every NAME that
#   - has 2 or more such lines, prints
#       "NAME is set N times in .env — keep one line"
#   - is written in any other form than "NAME=value" at the start of the line
#     (export, spaces/TABs before the name or around =, a colon), prints
#       "NAME is not written as a plain line in .env (...). Write it as NAME=value on its own line"
# and returns 1. Prints nothing and returns 0 if every NAME is set at most
# once, as NAME=value. (docker compose silently uses the last line; one plain
# line removes any doubt about which value the containers and FreeSWITCH
# get.) Never prints a value.
dotenv_duplicate_problem() {
  local file="${1}" name n plain rc=0
  shift
  for name in "$@"; do
    n="$(grep -cE "$(dotenv_setting_re "${name}")" "${file}" 2>/dev/null)" || true
    plain="$(grep -cE "^${name}=" "${file}" 2>/dev/null)" || true
    if (( ${n:-0} > 1 )); then
      echo "${name} is set ${n} times in $(basename "${file}") — keep one line"
      rc=1
    fi
    if (( ${n:-0} > ${plain:-0} )); then
      echo "${name} is not written as a plain line in $(basename "${file}") (export, spaces, TABs or a colon). Write it as ${name}=value on its own line"
      rc=1
    fi
  done
  return "${rc}"
}

# dotenv_interpolation_problem FILE NAME...
# docker compose changes some .env values on the way to the containers
# (checked with Compose v5.4.0):
#   - $ starts a variable ($X, ${X}) and $$ becomes $, unless the whole value
#     is in single quotes
#   - inside double quotes a backslash starts an escape (\n, \t, ...)
# The scripts read the value as written, so they would check or use a
# different value than the containers get. For every NAME where that can
# happen, prints a plain reason (never the value) and returns 1.
dotenv_interpolation_problem() {
  local file="${1}" name v rc=0
  shift
  for name in "$@"; do
    v="$(dotenv_raw_value "${file}" "${name}")"
    if (( ${#v} >= 2 )) && [[ "${v:0:1}" == "'" && "${v: -1}" == "'" ]]; then
      continue
    fi
    if [[ "${v}" == *'$'* ]]; then
      echo "${name} has a \$ sign in $(basename "${file}"). docker compose reads \$ as the start of a variable, so the containers would get a different value. Remove it, or put the whole value in single quotes"
      rc=1
    elif [[ "${v:0:1}" == '"' && "${v}" == *'\'* ]]; then
      echo "${name} has a backslash inside double quotes in $(basename "${file}"). docker compose reads it as an escape, so the containers would get a different value. Remove it, or use single quotes"
      rc=1
    fi
  done
  return "${rc}"
}

# vars_xml_value_problem NAME VALUE [HINT]
# Values written into FreeSWITCH vars.xml (an XML attribute) must not contain
# " ' < > & or whitespace, and also no $ ` or backslash: docker compose
# (.env) and FreeSWITCH ($${...} in vars.xml) read them as variables or
# escapes, so FreeSWITCH and the backends could get different values.
# Prints a plain reason (never the value) and returns 1 if VALUE has one of
# them; prints nothing and returns 0 otherwise.
vars_xml_value_problem() {
  local name="${1}" value="${2-}" hint="${3-}" bad_re="[\"'<>&[:space:]]"
  if [[ "${value}" =~ ${bad_re} ]]; then
    echo "${name} has a character that is not allowed in FreeSWITCH vars.xml (quotes \" ', < > &, spaces or tabs).${hint:+ ${hint}}"
    return 1
  fi
  if [[ "${value}" == *'$'* || "${value}" == *'`'* || "${value}" == *'\'* ]]; then
    echo "${name} has a character that is not allowed (\$, backtick or backslash): docker compose and FreeSWITCH read them as variables or escapes, so FreeSWITCH and the backends could get different values.${hint:+ ${hint}}"
    return 1
  fi
  return 0
}

# fs_cli_login_failed TEXT
# Returns 0 if fs_cli output TEXT shows that fs_cli reached FreeSWITCH but its
# password was refused. fs_cli 1.10 prints
#   [ERROR] fs_cli.c:1699 main() Error Connecting [Authentication Error]
# (the text comes from libs/esl/src/esl.c). fs_cli uses its own password
# (default ClueCon) from /etc/fs_cli.conf or ~/.fs_cli_conf, not the .env file.
fs_cli_login_failed() {
  printf '%s' "${1-}" \
    | grep -qiE 'Error Connecting \[Authentication Error\]|auth(entication)?[ _-]*(fail|error)|-ERR invalid'
}

FS_CLI_LOGIN_HINT="fs_cli could not log in to FreeSWITCH (so FreeSWITCH is probably running). fs_cli has its own copy of the ESL password: 'password => ...' under [default] in /etc/fs_cli.conf (or ~/.fs_cli_conf of the user running fs_cli; with sudo that is root). It must match the password FreeSWITCH is using now."
