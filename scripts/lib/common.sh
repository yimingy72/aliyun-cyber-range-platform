# Shared shell helpers for Cyber Range Platform deploy, OpenStack, and backup scripts.
# Intended to be sourced by bash scripts (macOS bash 3.2+ and Linux bash 4/5 compatible).

LOG_PREFIX="${LOG_PREFIX:-cyber-range}"

log_info() { printf '[%s] %s\n' "$LOG_PREFIX" "$*"; }
log_warn() { printf '[%s] WARN: %s\n' "$LOG_PREFIX" "$*" >&2; }
log_err() { printf '[%s] ERROR: %s\n' "$LOG_PREFIX" "$*" >&2; }
die() { log_err "$*"; exit 1; }

require_opt_arg() {
  local opt="$1" argc="$2" code="${3:-2}"
  if [[ "$argc" -lt 2 ]]; then
    log_err "Option ${opt} requires a value."
    exit "$code"
  fi
}

sha256_file() {
  local target="$1"
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$target" | awk '{print tolower($1)}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$target" | awk '{print tolower($1)}'
  else
    die "Neither sha256sum nor shasum is installed."
  fi
}

# Safe .env value reader (no source / eval, strips export/CRLF/quotes).
read_env_value() {
  local file="$1" key="$2"
  [[ -r "$file" ]] || return 0
  awk -v k="$key" '
    /^[[:space:]]*#/ || /^[[:space:]]*$/ { next }
    {
      line = $0
      sub(/^[[:space:]]*export[[:space:]]+/, "", line)
      idx = index(line, "=")
      if (idx == 0) next
      name = substr(line, 1, idx - 1)
      gsub(/^[[:space:]]+|[[:space:]]+$/, "", name)
      if (name != k) next
      val = substr(line, idx + 1)
      sub(/\r$/, "", val)
      gsub(/^[[:space:]]+|[[:space:]]+$/, "", val)
      if ((substr(val, 1, 1) == "\"" && substr(val, length(val), 1) == "\"") ||
          (substr(val, 1, 1) == "'"'"'" && substr(val, length(val), 1) == "'"'"'")) {
        val = substr(val, 2, length(val) - 2)
      }
      result = val
    }
    END { if (result != "") print result }
  ' "$file"
}

rand_hex_32() { openssl rand -hex 32; }

rand_password() {
  local raw=""
  while [[ ${#raw} -lt 24 ]]; do
    raw="${raw}$(openssl rand -base64 36 | tr -dc 'A-Za-z0-9')"
  done
  printf '%s' "${raw:0:24}"
}

validate_ipv4() {
  local val="$1"
  [[ "$val" =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}$ ]] || return 1
  local IFS='.'
  # shellcheck disable=SC2206
  local octets=($val)
  [[ ${#octets[@]} -eq 4 ]] || return 1
  local o
  for o in "${octets[@]}"; do
    [[ "$o" =~ ^0[0-9]+$ ]] && return 1
    (( 10#$o >= 0 && 10#$o <= 255 )) || return 1
  done
  return 0
}

validate_port() {
  local label="$1" port="$2"
  if ! [[ "$port" =~ ^[1-9][0-9]{0,4}$ ]] || (( 10#$port < 1 || 10#$port > 65535 )); then
    log_err "${label} must be an integer between 1 and 65535 (got '${port}')."
    exit 2
  fi
}

# Strict HTTP(S) origin validator (rejects whitespace, CRLF, shell metachars, credentials, paths).
validate_http_origin() {
  local label="$1" raw="$2" cleaned="${2%/}"
  if [[ -z "$cleaned" ]]; then
    log_err "${label} cannot be empty."
    exit 2
  fi
  if [[ "$cleaned" == *$'\n'* || "$cleaned" == *$'\r'* || "$cleaned" == *$'\t'* || "$cleaned" == *" "* ]]; then
    log_err "${label} must not contain whitespace or control characters."
    exit 2
  fi
  case "$cleaned" in
    *';'*|*'$'*|*'`'*|*'{'*|*'}'*|*'"'*|*"'"*|*'|'*|*'&'*|*'<'*|*'>'*|*'\\'*|*'('*|*')'*|*'*'*|*'?'*|*'#'*|*'@'*)
      log_err "${label} contains forbidden characters: ${raw}"
      exit 2
      ;;
  esac
  if ! [[ "$cleaned" =~ ^https?://(\[[0-9A-Fa-f:]+\]|[A-Za-z0-9._-]+)(:[0-9]{1,5})?$ ]]; then
    log_err "${label} must be a valid http(s)://host[:port] origin without path/query/credentials: ${raw}"
    exit 2
  fi
  local rest="${cleaned#http://}"
  rest="${rest#https://}"
  if [[ "$rest" =~ :([0-9]{1,5})$ ]]; then
    validate_port "${label} port" "${BASH_REMATCH[1]}"
  fi
  printf '%s' "$cleaned"
}

extract_url_authority() {
  local rest="${1#http://}"
  printf '%s' "${rest#https://}"
}

extract_url_host() {
  local rest
  rest=$(extract_url_authority "$1")
  if [[ "$rest" =~ ^\[([0-9A-Fa-f:]+)\](:[0-9]+)?$ ]]; then
    printf '%s' "${BASH_REMATCH[1]}"
  else
    printf '%s' "${rest%%:*}"
  fi
}

extract_url_port() {
  local rest
  rest=$(extract_url_authority "$1")
  if [[ "$rest" =~ ^\[[0-9A-Fa-f:]+\]:([0-9]{1,5})$ ]]; then
    printf '%s' "${BASH_REMATCH[1]}"
  elif [[ "$rest" =~ ^[^:]+:([0-9]{1,5})$ ]]; then
    printf '%s' "${BASH_REMATCH[1]}"
  else
    printf ''
  fi
}

extract_cert_sans() {
  local cert_file="$1" san_text
  [[ -r "$cert_file" ]] || return 0
  san_text=$(openssl x509 -in "$cert_file" -noout -ext subjectAltName 2>/dev/null || true)
  [[ -n "$san_text" ]] || return 0
  printf '%s\n' "$san_text" | awk '
    /X509v3 Subject Alternative Name/ { next }
    {
      n = split($0, parts, ",")
      for (i = 1; i <= n; i++) {
        item = parts[i]
        gsub(/^[[:space:]]+|[[:space:]]+$/, "", item)
        if (item ~ /^DNS:/) { v = substr(item, 5); if (v != "") print "DNS:" v }
        else if (item ~ /^IP Address:/) { v = substr(item, 12); if (v != "") print "IP:" v }
        else if (item ~ /^IP:/) { v = substr(item, 4); if (v != "") print "IP:" v }
      }
    }
  '
}

cert_covers_host() {
  local cert_file="$1" host="$2" sans
  [[ -r "$cert_file" ]] || return 1
  sans=$(extract_cert_sans "$cert_file")
  [[ -n "$sans" ]] || return 1
  if command -v python3 >/dev/null 2>&1; then
    CERT_SANS="$sans" TARGET_HOST="$host" python3 -c '
import ipaddress, os, sys
target = os.environ["TARGET_HOST"].strip()
try:
    target_ip = ipaddress.ip_address(target)
except ValueError:
    target_ip = None
for line in os.environ["CERT_SANS"].splitlines():
    line = line.strip()
    if line.startswith("IP:") and target_ip is not None:
        try:
            if ipaddress.ip_address(line[3:].strip()) == target_ip:
                sys.exit(0)
        except ValueError:
            pass
    elif line.startswith("DNS:") and target_ip is None:
        if line[4:].strip().lower() == target.lower():
            sys.exit(0)
sys.exit(1)
'
    return $?
  fi
  local host_lc line val val_lc
  host_lc=$(printf '%s' "$host" | tr '[:upper:]' '[:lower:]')
  while IFS= read -r line; do
    [[ -n "$line" ]] || continue
    val="${line#DNS:}"; val="${val#IP:}"
    val_lc=$(printf '%s' "$val" | tr '[:upper:]' '[:lower:]')
    [[ "$val_lc" == "$host_lc" ]] && return 0
  done <<< "$sans"
  return 1
}

compose_cmd() {
  local compose_dir="$1" env_file="$2" project_name="$3"
  shift 3
  COMPOSE_CMD=(docker compose)
  if [[ -n "$project_name" ]]; then
    COMPOSE_CMD+=(-p "$project_name")
  fi
  if [[ -n "$env_file" && -f "$env_file" ]]; then
    COMPOSE_CMD+=(--env-file "$env_file")
  fi
  if [[ $# -gt 0 ]]; then
    local cf
    for cf in "$@"; do
      COMPOSE_CMD+=(-f "$cf")
    done
  else
    local default_cf
    for default_cf in docker-compose.yml docker-compose.images.yml docker-compose.openstack.yml; do
      if [[ -f "${compose_dir%/}/${default_cf}" ]]; then
        COMPOSE_CMD+=(-f "${compose_dir%/}/${default_cf}")
      fi
    done
  fi
}

wait_http_ok() {
  local label="$1" url="$2" retries="${3:-30}" delay="${4:-2}"
  shift $(( $# >= 4 ? 4 : $# ))
  local attempt=1
  while [[ "$attempt" -le "$retries" ]]; do
    if curl -fsS --max-time 5 "$@" "$url" >/dev/null 2>&1; then
      log_info "Verified ${label}: ${url}"
      return 0
    fi
    sleep "$delay"
    attempt=$((attempt + 1))
  done
  log_err "Health check timed out: ${label} (${url})"
  return 1
}
