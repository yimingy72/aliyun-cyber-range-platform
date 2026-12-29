# Shared validation and WireGuard setup helpers for scripts/openstack/tunnel/*.sh.
# Callers should set LOG_PREFIX before sourcing this file.

_WG_COMMON_DIR="$(CDPATH='' cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
for _c in "${_WG_COMMON_DIR}/../../lib/common.sh" "${_WG_COMMON_DIR}/../lib/common.sh"; do
  if [[ -r "$_c" ]]; then
    # shellcheck source=../../lib/common.sh
    source "$_c"
    break
  fi
done

log() { printf '[%s] %s\n' "${LOG_PREFIX:-wg}" "$*"; }
die() { printf '[%s] ERROR: %s\n' "${LOG_PREFIX:-wg}" "$*" >&2; exit 1; }

wg_parse_validate_only() {
  VALIDATE_ONLY="false"
  local arg
  for arg in "$@"; do
    [[ "$arg" == "--validate-only" ]] && VALIDATE_ONLY="true"
  done
}

require_root() {
  if [[ "${EUID:-$(id -u)}" -ne 0 ]]; then
    die "Please run this script as root (e.g. sudo bash $0)."
  fi
}

assert_no_control_chars() {
  local name="$1" value="$2"
  if [[ "$value" == *$'\n'* || "$value" == *$'\r'* || "$value" == *$'\t'* ]]; then
    die "Invalid ${name}: control characters or newlines are forbidden."
  fi
}

wg_validate_iface_name() {
  local name="$1" value="$2" allow_dot="${3:-false}"
  assert_no_control_chars "$name" "$value"
  local re='^[a-zA-Z0-9][a-zA-Z0-9_-]{0,14}$'
  [[ "$allow_dot" == "true" ]] && re='^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,14}$'
  if [[ ! "$value" =~ $re ]]; then
    die "Invalid ${name}: ${value}"
  fi
}

wg_validate_ipv4() {
  local name="$1" ip="$2"
  assert_no_control_chars "$name" "$ip"
  if declare -F validate_ipv4 >/dev/null 2>&1; then
    validate_ipv4 "$ip" || die "Invalid ${name} IPv4 address: ${ip}"
    return
  fi
  if [[ ! "$ip" =~ ^([0-9]{1,3})\.([0-9]{1,3})\.([0-9]{1,3})\.([0-9]{1,3})$ ]]; then
    die "Invalid ${name} IPv4 address: ${ip}"
  fi
  local o
  for o in "${BASH_REMATCH[1]}" "${BASH_REMATCH[2]}" "${BASH_REMATCH[3]}" "${BASH_REMATCH[4]}"; do
    if [[ "$o" =~ ^0[0-9]+$ ]] || (( 10#$o < 0 || 10#$o > 255 )); then
      die "Invalid ${name} IPv4 octet (${o}) in ${ip}"
    fi
  done
}

wg_validate_hostname_or_ipv4() {
  local name="$1" host="$2"
  assert_no_control_chars "$name" "$host"
  if [[ "$host" =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}$ ]]; then
    wg_validate_ipv4 "$name" "$host"
    return
  fi
  if [[ ! "$host" =~ ^[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$ ]] || (( ${#host} > 253 )); then
    die "Invalid ${name}: must be a valid IPv4 address or DNS hostname."
  fi
}

wg_validate_port() {
  local name="$1" port="$2"
  assert_no_control_chars "$name" "$port"
  if [[ ! "$port" =~ ^[1-9][0-9]{0,4}$ ]] || (( port < 1 || port > 65535 )); then
    die "Invalid ${name}: must be an integer between 1 and 65535."
  fi
}

wg_validate_mtu() {
  local mtu="$1"
  assert_no_control_chars "WG_MTU" "$mtu"
  if [[ ! "$mtu" =~ ^[0-9]{4}$ ]] || (( mtu < 1280 || mtu > 1500 )); then
    die "Invalid WG_MTU: must be an integer between 1280 and 1500."
  fi
}

wg_validate_cidr() {
  local name="$1" cidr="$2"
  assert_no_control_chars "$name" "$cidr"
  if [[ ! "$cidr" =~ ^([0-9.]+)/([0-9]{1,2})$ ]]; then
    die "Invalid ${name} CIDR: ${cidr}"
  fi
  local ip="${BASH_REMATCH[1]}" prefix="${BASH_REMATCH[2]}"
  wg_validate_ipv4 "$name" "$ip"
  if [[ "$prefix" =~ ^0[0-9]+$ ]] || (( 10#$prefix < 1 || 10#$prefix > 32 )); then
    die "Invalid ${name} CIDR prefix /${prefix}: wildcard /0 is forbidden to prevent SSH lockout."
  fi
  if [[ "$ip" == "0.0.0.0" ]]; then
    die "Invalid ${name} CIDR: 0.0.0.0 is forbidden."
  fi
}

wg_validate_cidr_list() {
  local name="$1" raw="$2"
  assert_no_control_chars "$name" "$raw"
  [[ -n "$raw" ]] || die "${name} must not be empty."
  local item count=0
  local items=()
  IFS=',' read -r -a items <<< "$raw"
  for item in "${items[@]}"; do
    [[ "$item" =~ [[:space:]] ]] && die "Invalid ${name}: whitespace is not allowed in CIDR list (${raw})."
    [[ -z "$item" ]] && die "Invalid ${name}: empty entry in CIDR list (${raw})."
    wg_validate_cidr "$name" "$item"
    count=$((count + 1))
  done
  (( count > 0 )) || die "${name} must contain at least one valid CIDR."
}

wg_validate_pubkey() {
  local name="$1" key="$2"
  assert_no_control_chars "$name" "$key"
  if [[ ! "$key" =~ ^[A-Za-z0-9+/]{43}=$ ]]; then
    die "Invalid ${name}: must be a 44-character base64 WireGuard public key."
  fi
}

wg_validate_bool() {
  local name="$1" value="$2"
  if [[ "$value" != "true" && "$value" != "false" ]]; then
    die "${name} must be 'true' or 'false'."
  fi
}

wg_install_wireguard() {
  if command -v wg >/dev/null 2>&1 && command -v wg-quick >/dev/null 2>&1; then
    log "WireGuard tools already installed."
    return
  fi
  log "Installing WireGuard tools..."
  if command -v apt-get >/dev/null 2>&1; then
    export DEBIAN_FRONTEND=noninteractive
    apt-get update -y
    apt-get install -y wireguard-tools iproute2 iptables
  elif command -v dnf >/dev/null 2>&1; then
    dnf install -y epel-release || true
    dnf install -y wireguard-tools iproute iptables
  elif command -v yum >/dev/null 2>&1; then
    yum install -y epel-release || true
    yum install -y wireguard-tools iproute iptables
  else
    die "Unsupported package manager. Install wireguard-tools, iproute2, and iptables manually."
  fi
}

wg_enable_ip_forward() {
  local comment="$1"
  local sysctl_file="/etc/sysctl.d/99-cyber-range-wg.conf"
  cat > "$sysctl_file" <<EOF
# ${comment}
net.ipv4.ip_forward = 1
net.ipv4.conf.all.src_valid_mark = 1
EOF
  sysctl -p "$sysctl_file" >/dev/null 2>&1 || sysctl -w net.ipv4.ip_forward=1 >/dev/null
  log "Enabled IPv4 forwarding via $sysctl_file."
}

wg_ensure_keys() {
  local role="$1" label="$2"
  umask 077
  mkdir -p "$WG_DIR"
  chmod 700 "$WG_DIR"

  local priv_key="${WG_DIR}/${WG_INTERFACE}_${role}.key"
  local pub_key="${WG_DIR}/${WG_INTERFACE}_${role}.pub"

  if [[ ! -f "$priv_key" ]]; then
    wg genkey > "$priv_key"
    chmod 600 "$priv_key"
    log "Generated new ${label} private key at $priv_key (mode 0600)."
  else
    chmod 600 "$priv_key"
    log "Reusing existing ${label} private key at $priv_key."
  fi

  wg pubkey < "$priv_key" > "$pub_key"
  chmod 644 "$pub_key"
}

wg_activate_tunnel() {
  local label="$1"
  if wg show "$WG_INTERFACE" >/dev/null 2>&1; then
    wg-quick down "$WG_INTERFACE" >/dev/null 2>&1 || true
  fi
  wg-quick up "$WG_INTERFACE"
  if [[ "$ENABLE_SYSTEMD" == "true" ]] && command -v systemctl >/dev/null 2>&1; then
    systemctl enable "wg-quick@${WG_INTERFACE}" >/dev/null 2>&1 || true
  fi
  log "WireGuard ${label} interface ${WG_INTERFACE} is up."
}
