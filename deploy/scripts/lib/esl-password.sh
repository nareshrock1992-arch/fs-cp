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
  grep -aE "$(dotenv_setting_re "${name}")" "${file}" 2>/dev/null | tail -n 1 \
    | sed -E "s/^[[:space:]]*(export[[:space:]]+)?${name}[[:space:]]*[=:]//; s/\r\$//; s/ +#.*\$//" || true
}

# dotenv_line_rest FILE NAME
# The text after "NAME=" (or "NAME:" ...) of the LAST setting line of NAME,
# with a trailing CR removed. Nothing else is removed. Never printed by the
# deploy scripts (it is a value).
dotenv_line_rest() {
  local file="${1}" name="${2}"
  grep -aE "$(dotenv_setting_re "${name}")" "${file}" 2>/dev/null | tail -n 1 \
    | sed -E "s/^[[:space:]]*(export[[:space:]]+)?${name}[[:space:]]*[=:]//; s/\r\$//" || true
}

# dotenv_value FILE NAME
# Prints the value of NAME from a .env file, read the way docker compose
# (v5.4.0, checked) reads the lines the deploy scripts accept:
#   - the LAST setting line wins (the scripts refuse a name set twice)
#   - a trailing CR is removed (file saved with Windows CRLF line endings)
#   - value in quotes ("..." or '...'): the text up to the closing quote.
#     (A backslash inside quotes is refused by dotenv_lint: compose reads it
#     as an escape.)
#   - value without quotes: cut at the first " #" (space then #: a comment),
#     then spaces/TABs at both ends removed. A TAB before # is NOT a comment
#     for docker compose: the TAB and # stay in the value.
# prepare-freeswitch.sh also compares this value with what `docker compose
# config` resolves and refuses on any difference, so a spelling read
# differently is never written to FreeSWITCH.
dotenv_value() {
  local v q body
  v="$(dotenv_line_rest "${1}" "${2}")"
  q="${v:0:1}"
  if [[ "${q}" == '"' || "${q}" == "'" ]]; then
    body="${v:1}"
    if [[ "${body}" == *"${q}"* ]]; then
      printf '%s\n' "${body%%"${q}"*}"
      return 0
    fi
  fi
  v="${v%% #*}"
  v="${v#"${v%%[!$' \t']*}"}"
  v="${v%"${v##*[!$' \t']}"}"
  printf '%s\n' "${v}"
}

# Names the deploy scripts read from .env, or that carry a secret: their
# lines must be read the same way by docker compose and the scripts, so the
# value rules of dotenv_lint are strict for them (refuse). For other names
# (display names, feature flags ...) a value oddity is only a warning.
DOTENV_STRICT_NAMES=(SERVER_NAME CC_BACKEND_PORT ENRS_BACKEND_PORT REDIS_PASSWORD \
                     FS_ESL_PORT FS_ESL_PASSWORD FS_CONF_DIR FS_SCRIPT_DIR \
                     FS_RECORDING_DIR POSTGRES_ADMIN_USER CC_DB_NAME ENRS_DB_NAME \
                     CC_ADMIN_PASSWORD CC_API_BASE ENRS_API_BASE \
                     INTERNAL_API_KEY ENRS_API_URL)

# dotenv_is_strict_name NAME — 0 for DOTENV_STRICT_NAMES and any name with
# PASSWORD, SECRET or KEY in it.
dotenv_is_strict_name() {
  local n
  [[ "${1}" == *PASSWORD* || "${1}" == *SECRET* || "${1}" == *KEY* ]] && return 0
  for n in "${DOTENV_STRICT_NAMES[@]}"; do [[ "${n}" == "${1}" ]] && return 0; done
  return 1
}

# dotenv_line_hint FILE NAME — "line N" of the last NAME= line, or
# "no NAME= line" (for messages; never a value).
dotenv_line_hint() {
  local n
  n="$(grep -anE "$(dotenv_setting_re "${2}")" "${1}" 2>/dev/null | tail -n 1 | cut -d: -f1)" || true
  if [[ -n "${n}" ]]; then echo "line ${n}"; else echo "no ${2}= line"; fi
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
    n="$(grep -acE "$(dotenv_setting_re "${name}")" "${file}" 2>/dev/null)" || true
    plain="$(grep -acE "^${name}=" "${file}" 2>/dev/null)" || true
    # Two or more plain NAME= lines are reported (with line numbers) by
    # dotenv_lint_problem; here only a repeat that involves another form.
    if (( ${n:-0} > 1 && ${plain:-0} < 2 )); then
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

# dotenv_lint FILE
# Check of the WHOLE .env file, so that every line means the same thing to
# docker compose and to these scripts. Runs with LC_ALL=C (bytes, the same on
# every system). Prints one line per problem, never a value:
#   "ERROR <message>"  the file must be fixed (prepare stops, validate FAILs)
#   "WARN <message>"   worth fixing, but docker compose and the scripts read
#                      the file the same way (nothing stops)
# Returns 1 if there is at least one ERROR, 0 otherwise.
#
# ERROR for every line (the structure of the file):
#   - byte order mark (BOM), a NUL byte, a CR that is not part of a CRLF end
#   - a line that is not blank, not a comment (# after optional spaces/TABs)
#     and not exactly NAME=value (NAME: letters, digits, _ at the very start
#     of the line, = right after it; no export, no spaces around =, no colon)
#   - a quote that is not closed on the same line (docker compose would read
#     the next lines as part of the value)
#   - a backslash inside quotes (docker compose reads it as an escape: \" does
#     not end the value, so the rest of the line or file can become part of
#     it, and a setting written after it is not seen by the scripts)
#   - text after the closing quote other than spaces or spaces + #comment
#   - a TAB before # in a value without quotes (not a comment for compose)
#   - the same NAME on two lines
# For DOTENV_STRICT_NAMES and names with PASSWORD/SECRET/KEY (read by the
# scripts or secrets): ERROR, for any other name: WARN
#   - spaces or TABs in a value without quotes (also at the start or end)
#   - a quote character inside a value without quotes
#   - a byte that is not plain ASCII in the value (non-English text, a
#     no-break space ...)
dotenv_lint() (
  export LC_ALL=C
  local file="${1}" f line n=0 rc=0 name rest q body val tail nm lvl v lead cut
  local -A seen_lines=()
  local order=()
  f="$(basename "${file}")"
  _hb() { [[ "${1}" == *[$'\x80'-$'\xff']* ]]; }
  _out() {  # LEVEL(E|S) MESSAGE — S = strict for this name: ERROR, else WARN
    if [[ "${1}" == E ]] || dotenv_is_strict_name "${name}"; then
      echo "ERROR ${2}"; rc=1
    else
      echo "WARN ${2}"
    fi
  }
  if [[ "$(tr -d '\000' < "${file}" | wc -c)" -ne "$(wc -c < "${file}")" ]]; then
    echo "ERROR ${f} has a NUL byte (an invisible zero character). Save the file again as plain text (UTF-8)"
    rc=1
  fi
  while IFS= read -r line || [[ -n "${line}" ]]; do
    n=$((n+1))
    line="${line%$'\r'}"
    if (( n == 1 )) && [[ "${line}" == $'\xef\xbb\xbf'* ]]; then
      echo "ERROR ${f} line 1 starts with an invisible byte order mark (BOM). Save the file as UTF-8 without BOM"
      rc=1; continue
    fi
    if [[ "${line}" == *$'\r'* ]]; then
      echo "ERROR ${f} line ${n} has a carriage return (CR) inside the line. Save the file with normal line endings"
      rc=1; continue
    fi
    [[ "${line}" =~ ^[[:blank:]]*$ ]] && continue
    [[ "${line}" =~ ^[[:blank:]]*# ]] && continue
    if [[ ! "${line}" =~ ^([A-Za-z_][A-Za-z0-9_]*)=(.*)$ ]]; then
      if _hb "${line}"; then
        echo "ERROR ${f} line ${n} has a character that is not plain ASCII (for example a no-break space). Retype the line with plain characters as NAME=value"
      else
        echo "ERROR ${f} line ${n} is not a plain NAME=value line. Start the line with the name, then = and the value (no export, no spaces before the name or around =, no colon)"
      fi
      rc=1; continue
    fi
    name="${BASH_REMATCH[1]}"; rest="${BASH_REMATCH[2]}"
    [[ -n "${seen_lines[${name}]+x}" ]] || order+=("${name}")
    seen_lines[${name}]+="${seen_lines[${name}]:+, }${n}"
    case "${rest:0:1}" in
      '"'|"'")
        q="${rest:0:1}"; body="${rest:1}"
        if [[ "${body}" != *"${q}"* ]]; then
          _out E "${f} line ${n}: ${name} opens a quote that is not closed on the same line. Keep the value on one line and close the quote (docker compose would read the next lines as part of this value)"
          continue
        fi
        val="${body%%"${q}"*}"; tail="${body#*"${q}"}"
        if [[ "${val}" == *'\'* ]]; then
          _out E "${f} line ${n}: ${name} has a backslash inside quotes. Remove the backslash (docker compose reads it as an escape, so it can read the following text, even other lines, as part of this value)"
        elif [[ -n "${tail}" && ! "${tail}" =~ ^\ *$ && ! "${tail}" =~ ^\ +# ]]; then
          _out E "${f} line ${n}: ${name} has more text after the closing quote. Only spaces and a #comment may follow it (docker compose could read that text as another setting)"
        elif _hb "${val}"; then
          _out S "${f} line ${n}: ${name} has a character that is not plain ASCII in its value (for example a non-English letter or a no-break space)$(dotenv_is_strict_name "${name}" && echo ". Retype it with plain characters" || echo ". docker compose reads it as written; check the value is what you meant")"
        fi
        ;;
      *)
        if [[ "${rest}" == *$'\t#'* ]]; then
          _out E "${f} line ${n}: ${name} has a TAB before #. docker compose does not read TAB + # as a comment (the # and the text after it stay in the value). Use a space before #, or remove the comment"
          continue
        fi
        cut="${rest%% #*}"            # value part (before a " #comment")
        lead="${cut%%[!$' \t']*}"     # spaces/TABs at the start
        v="${cut#"${lead}"}"
        if [[ "${v}" == *[\"\']* ]]; then
          _out S "${f} line ${n}: ${name} has a quote character inside a value without quotes. Put the whole value in one pair of quotes, or remove the quote"
        elif _hb "${v}"; then
          _out S "${f} line ${n}: ${name} has a character that is not plain ASCII in its value (for example a non-English letter or a no-break space)$(dotenv_is_strict_name "${name}" && echo ". Retype it with plain characters" || echo ". docker compose reads it as written; to be safe put the whole value in one pair of quotes")"
        elif [[ "${cut}" == "${rest}" && "${rest}" =~ [$' \t']$ ]]; then
          _out S "${f} line ${n}: ${name} has spaces or TABs at the end of the line. Remove them$(dotenv_is_strict_name "${name}" || echo " (docker compose ignores them)")"
        elif [[ -n "${v//[$' \t']/}" ]] && [[ -n "${lead}" || "${v%"${v##*[! ]}"}" == *[$' \t']* ]]; then
          # (an empty value followed by spaces and a #comment is fine; spaces
          # before " #comment" are fine, a TAB there is not)
          if dotenv_is_strict_name "${name}"; then
            _out S "${f} line ${n}: ${name} has a space or TAB in its value. Remove it (only spaces and a #comment may follow a value)"
          else
            _out S "${f} line ${n}: ${name} has spaces in a value without quotes. docker compose reads it as one value; to be safe put the whole value in one pair of quotes, for example ${name}=\"...\""
          fi
        fi
        ;;
    esac
  done < "${file}"
  for nm in "${order[@]}"; do
    if [[ "${seen_lines[${nm}]}" == *,* ]]; then
      echo "ERROR ${nm} is set $(( $(tr -cd ',' <<< "${seen_lines[${nm}]}" | wc -c) + 1 )) times in ${f} — keep one line (lines ${seen_lines[${nm}]})"
      rc=1
    fi
  done
  return "${rc}"
)

# dotenv_lint_problem FILE — only the ERROR messages of dotenv_lint (without
# the "ERROR " tag). Returns 1 if there is one.
dotenv_lint_problem() {
  local out rc=0
  out="$(dotenv_lint "${1}")" || rc=1
  printf '%s\n' "${out}" | sed -n 's/^ERROR //p'
  return "${rc}"
}

# compose_env_value SERVICE NAME   (reads `docker compose config --format json` on stdin)
# Prints the value docker compose gives NAME in SERVICE's environment, as the
# JSON text between the quotes with $$ turned back into $ (compose writes a
# literal $ as $$). Other JSON escapes (\" \\ & ...) are left as they are:
# values the deploy scripts accept never contain them, so such a value can
# only differ. Returns 3 if SERVICE/NAME is not in the output. Expects the
# indented JSON docker compose prints (one key per line). Output stays in
# memory (command substitution); never print it.
compose_env_value() {
  local v
  v="$(tr -d '\r' | awk -v s="${1}" -v k="${2}" '
    BEGIN { ss = "    \"" s "\": {"; ee = "      \"environment\": {"; kk = "        \"" k "\": \"" }
    $0 == ss { insvc = 1; next }
    insvc && /^    [^ ]/ { insvc = 0; inenv = 0 }
    insvc && $0 == ee { inenv = 1; next }
    inenv && /^      [^ ]/ { inenv = 0 }
    inenv && index($0, kk) == 1 { v = substr($0, length(kk) + 1); sub(/,$/, "", v); sub(/"$/, "", v); print v; found = 1; exit }
    END { if (!found) exit 3 }')" || return 3
  printf '%s\n' "${v//\$\$/\$}"
}

# vars_xml_value FILE NAME
# Value of the LAST <X-PRE-PROCESS cmd="set" data="NAME=..."/> in vars.xml
# (FreeSWITCH uses the last one). Returns 1 if there is none.
vars_xml_value() {
  local line
  line="$(grep -o "data=\"${2}=[^\"]*\"" "${1}" 2>/dev/null | tail -n 1)" || true
  [[ -n "${line}" ]] || return 1
  line="${line#data=\"${2}=}"
  printf '%s\n' "${line%\"}"
}

# same_secret A B
# Returns 0 if A and B are the same, compared by sha256 (prefix), in memory.
same_secret() {
  [[ "$(printf '%s' "${1-}" | sha256sum | cut -c1-16)" == "$(printf '%s' "${2-}" | sha256sum | cut -c1-16)" ]]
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
