#!/usr/bin/env bash
# Initialize WireGuard Hub on the cloud-hosted Cyber Range platform server.
# Supports Ubuntu/Debian (apt-get) and CentOS/Rocky/Alma/RHEL (dnf/yum).
#
# Security guarantees:
# - Strict whitelist validation on every input (blocks newlines, shell metacharacters, /0 CIDRs).
# - Private keys are generated under umask 077 and enforced chmod 600.
# - Private keys are NEVER printed to stdout or stderr.
#
# Usage examples:
#   # Step 1: Initialize Hub and print Hub public key (run before Spoke setup)
#   sudo PLATFORM_PUBLIC_HOST=39.107.114.93 \
#        OPENSTACK_MGMT_CIDR=192.168.100.0/24 \
#        OPENSTACK_FIP_CIDR=10.37.129.0/24 \
#        bash scripts/openstack/tunnel/setup-platform-wg-hub.sh
#
#   # Step 2: Register Spoke public key after running setup-openstack-wg-spoke.sh
#   sudo PLATFORM_PUBLIC_HOST=39.107.114.93 \
#        OPENSTACK_MGMT_CIDR=192.168.100.0/24 \
#        OPENSTACK_FIP_CIDR=10.37.129.0/24 \
#        WG_SPOKE_PUBLIC_KEY="<spoke-public-key>" \
#        bash scripts/openstack/tunnel/setup-platform-wg-hub.sh
#
#   # Dry-run input validation only (no root required):
#   bash scripts/openstack/tunnel/setup-platform-wg-hub.sh --validate-only

set -euo pipefail

WG_INTERFACE="${WG_INTERFACE:-wg0}"
WG_DIR="${WG_DIR:-/etc/wireguard}"
WG_LISTEN_PORT="${WG_LISTEN_PORT:-51820}"
WG_HUB_TUNNEL_CIDR="${WG_HUB_TUNNEL_CIDR:-10.250.0.1/24}"
WG_SPOKE_TUNNEL_IP="${WG_SPOKE_TUNNEL_IP:-10.250.0.2}"
OPENSTACK_MGMT_CIDR="${OPENSTACK_MGMT_CIDR:-10.0.0.0/24}"
OPENSTACK_FIP_CIDR="${OPENSTACK_FIP_CIDR:-10.37.129.0/24}"
PLATFORM_PUBLIC_HOST="${PLATFORM_PUBLIC_HOST:-}"
WG_SPOKE_PUBLIC_KEY="${WG_SPOKE_PUBLIC_KEY:-}"
WG_MTU="${WG_MTU:-1420}"
ENABLE_SYSTEMD="${ENABLE_SYSTEMD:-true}"

VALIDATE_ONLY="false"
for arg in "$@"; do
  if [[ "$arg" == "--validate-only" ]]; then
    VALIDATE_ONLY="true"
  fi
done

log() {
  printf '[wg-hub] %s\n' "$*"
}

die() {
  printf '[wg-hub] ERROR: %s\n' "$*" >&2
  exit 1
}

require_root() {
  if [[ "${EUID:-$(id -u)}" -ne 0 ]]; then
    die "Please run this script as root (e.g. sudo bash $0)."
  fi
}

assert_no_control_chars() {
  local name="$1"
  local value="$2"
  if [[ "$value" == *$'\n'* || "$value" == *$'\r'* || "$value" == *$'\t'* ]]; then
    die "Invalid ${name}: control characters or newlines are forbidden."
  fi
}

validate_interface() {
  assert_no_control_chars "WG_INTERFACE" "$WG_INTERFACE"
  if [[ ! "$WG_INTERFACE" =~ ^[a-zA-Z0-9][a-zA-Z0-9_-]{0,14}$ ]]; then
    die "Invalid WG_INTERFACE: $WG_INTERFACE"
  fi
}

validate_port() {
  assert_no_control_chars "WG_LISTEN_PORT" "$WG_LISTEN_PORT"
  if [[ ! "$WG_LISTEN_PORT" =~ ^[1-9][0-9]{0,4}$ ]] || (( WG_LISTEN_PORT < 1 || WG_LISTEN_PORT > 65535 )); then
    die "Invalid WG_LISTEN_PORT: $WG_LISTEN_PORT"
  fi
}

validate_mtu() {
  assert_no_control_chars "WG_MTU" "$WG_MTU"
  if [[ ! "$WG_MTU" =~ ^[0-9]{4}$ ]] || (( WG_MTU < 1280 || WG_MTU > 1500 )); then
    die "Invalid WG_MTU: must be an integer between 1280 and 1500."
  fi
}

validate_ipv4() {
  local name="$1"
  local ip="$2"
  assert_no_control_chars "$name" "$ip"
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

validate_cidr() {
  local name="$1"
  local cidr="$2"
  assert_no_control_chars "$name" "$cidr"
  if [[ ! "$cidr" =~ ^([0-9.]+)/([0-9]{1,2})$ ]]; then
    die "Invalid ${name} CIDR: ${cidr}"
  fi
  local ip="${BASH_REMATCH[1]}"
  local prefix="${BASH_REMATCH[2]}"
  validate_ipv4 "$name" "$ip"
  if [[ "$prefix" =~ ^0[0-9]+$ ]] || (( 10#$prefix < 1 || 10#$prefix > 32 )); then
    die "Invalid ${name} CIDR prefix /${prefix}: wildcard /0 is forbidden to prevent SSH lockout."
  fi
  if [[ "$ip" == "0.0.0.0" ]]; then
    die "Invalid ${name} CIDR: 0.0.0.0 is forbidden."
  fi
}

validate_cidr_list() {
  local name="$1"
  local raw="$2"
  assert_no_control_chars "$name" "$raw"
  if [[ -z "$raw" ]]; then
    die "${name} must not be empty."
  fi
  local item count=0
  local items=()
  IFS=',' read -r -a items <<< "$raw"
  for item in "${items[@]}"; do
    if [[ "$item" =~ [[:space:]] ]]; then
      die "Invalid ${name}: whitespace is not allowed in CIDR list (${raw})."
    fi
    [[ -z "$item" ]] && die "Invalid ${name}: empty entry in CIDR list (${raw})."
    validate_cidr "$name" "$item"
    count=$((count + 1))
  done
  if (( count == 0 )); then
    die "${name} must contain at least one valid CIDR."
  fi
}

validate_wg_pubkey() {
  local name="$1"
  local key="$2"
  assert_no_control_chars "$name" "$key"
  if [[ ! "$key" =~ ^[A-Za-z0-9+/]{43}=$ ]]; then
    die "Invalid ${name}: must be a 44-character base64 WireGuard public key."
  fi
}

validate_hostname_or_ipv4() {
  local name="$1"
  local host="$2"
  assert_no_control_chars "$name" "$host"
  if [[ "$host" =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}$ ]]; then
    validate_ipv4 "$name" "$host"
    return
  fi
  if [[ ! "$host" =~ ^[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$ ]] || (( ${#host} > 253 )); then
    die "Invalid ${name}: must be a valid IPv4 address or DNS hostname."
  fi
}

validate_all_inputs() {
  validate_interface
  validate_port
  validate_mtu
  validate_cidr "WG_HUB_TUNNEL_CIDR" "$WG_HUB_TUNNEL_CIDR"
  validate_ipv4 "WG_SPOKE_TUNNEL_IP" "$WG_SPOKE_TUNNEL_IP"
  validate_cidr_list "OPENSTACK_MGMT_CIDR" "$OPENSTACK_MGMT_CIDR"
  validate_cidr_list "OPENSTACK_FIP_CIDR" "$OPENSTACK_FIP_CIDR"
  if [[ -n "$PLATFORM_PUBLIC_HOST" ]]; then
    validate_hostname_or_ipv4 "PLATFORM_PUBLIC_HOST" "$PLATFORM_PUBLIC_HOST"
  fi
  if [[ -n "$WG_SPOKE_PUBLIC_KEY" ]]; then
    validate_wg_pubkey "WG_SPOKE_PUBLIC_KEY" "$WG_SPOKE_PUBLIC_KEY"
  fi
  if [[ "$ENABLE_SYSTEMD" != "true" && "$ENABLE_SYSTEMD" != "false" ]]; then
    die "ENABLE_SYSTEMD must be 'true' or 'false'."
  fi
}

install_wireguard() {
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

enable_ip_forward() {
  local sysctl_file="/etc/sysctl.d/99-cyber-range-wg.conf"
  cat > "$sysctl_file" <<'EOF'
# Managed by Cyber Range OpenStack WireGuard tunnel setup
net.ipv4.ip_forward = 1
net.ipv4.conf.all.src_valid_mark = 1
EOF
  sysctl -p "$sysctl_file" >/dev/null 2>&1 || sysctl -w net.ipv4.ip_forward=1 >/dev/null
  log "Enabled IPv4 forwarding via $sysctl_file."
}

ensure_keys() {
  umask 077
  mkdir -p "$WG_DIR"
  chmod 700 "$WG_DIR"

  local priv_key="${WG_DIR}/${WG_INTERFACE}_hub.key"
  local pub_key="${WG_DIR}/${WG_INTERFACE}_hub.pub"

  if [[ ! -f "$priv_key" ]]; then
    wg genkey > "$priv_key"
    chmod 600 "$priv_key"
    log "Generated new Hub private key at $priv_key (mode 0600)."
  else
    chmod 600 "$priv_key"
    log "Reusing existing Hub private key at $priv_key."
  fi

  wg pubkey < "$priv_key" > "$pub_key"
  chmod 644 "$pub_key"
}

write_config() {
  umask 077
  local priv_key="${WG_DIR}/${WG_INTERFACE}_hub.key"
  local conf_file="${WG_DIR}/${WG_INTERFACE}.conf"
  local hub_private
  hub_private="$(tr -d '\r\n' < "$priv_key")"

  local allowed_ips="${WG_SPOKE_TUNNEL_IP}/32, ${OPENSTACK_MGMT_CIDR}, ${OPENSTACK_FIP_CIDR}"

  cat > "$conf_file" <<EOF
# Cyber Range Cloud Platform WireGuard Hub (${WG_INTERFACE})
# Managed by scripts/openstack/tunnel/setup-platform-wg-hub.sh
[Interface]
Address = ${WG_HUB_TUNNEL_CIDR}
ListenPort = ${WG_LISTEN_PORT}
MTU = ${WG_MTU}
PrivateKey = ${hub_private}
# Allow forwarding between Docker containers/host and OpenStack subnets via ${WG_INTERFACE}
PostUp = iptables -C FORWARD -i %i -j ACCEPT 2>/dev/null || iptables -A FORWARD -i %i -j ACCEPT
PostUp = iptables -C FORWARD -o %i -j ACCEPT 2>/dev/null || iptables -A FORWARD -o %i -j ACCEPT
PostUp = iptables -t nat -C POSTROUTING -o %i -j MASQUERADE 2>/dev/null || iptables -t nat -A POSTROUTING -o %i -j MASQUERADE
PostDown = iptables -D FORWARD -i %i -j ACCEPT 2>/dev/null || true
PostDown = iptables -D FORWARD -o %i -j ACCEPT 2>/dev/null || true
PostDown = iptables -t nat -D POSTROUTING -o %i -j MASQUERADE 2>/dev/null || true
EOF

  if [[ -n "$WG_SPOKE_PUBLIC_KEY" ]]; then
    cat >> "$conf_file" <<EOF

[Peer]
# Remote OpenStack Spoke (connects outbound; no static public IP needed on IDC side)
PublicKey = ${WG_SPOKE_PUBLIC_KEY}
AllowedIPs = ${allowed_ips}
EOF
  fi

  chmod 600 "$conf_file"
  unset hub_private
  log "Wrote WireGuard Hub config to $conf_file (mode 0600)."
}

activate_tunnel() {
  if wg show "$WG_INTERFACE" >/dev/null 2>&1; then
    wg-quick down "$WG_INTERFACE" >/dev/null 2>&1 || true
  fi
  wg-quick up "$WG_INTERFACE"
  if [[ "$ENABLE_SYSTEMD" == "true" ]] && command -v systemctl >/dev/null 2>&1; then
    systemctl enable "wg-quick@${WG_INTERFACE}" >/dev/null 2>&1 || true
  fi
  log "WireGuard Hub interface ${WG_INTERFACE} is up."
}

print_summary() {
  local pub_key_file="${WG_DIR}/${WG_INTERFACE}_hub.pub"
  local hub_pub
  hub_pub="$(tr -d '\r\n' < "$pub_key_file")"
  local hub_ip="${WG_HUB_TUNNEL_CIDR%%/*}"
  local endpoint_hint="${PLATFORM_PUBLIC_HOST:-<PLATFORM_PUBLIC_IP>}:${WG_LISTEN_PORT}"

  cat <<EOF

========================================================================
WireGuard Hub Initialization Complete (${WG_INTERFACE})
========================================================================
Hub Public Key     : ${hub_pub}
Hub Endpoint (UDP) : ${endpoint_hint}
Hub Tunnel IP      : ${WG_HUB_TUNNEL_CIDR}
Spoke Tunnel IP    : ${WG_SPOKE_TUNNEL_IP}/24
Routed OpenStack   : ${OPENSTACK_MGMT_CIDR}, ${OPENSTACK_FIP_CIDR}
Private Key Path   : ${WG_DIR}/${WG_INTERFACE}_hub.key (mode 0600, hidden)

Firewall Reminder (Cloud Security Group / Host Firewall):
  - Open UDP ${WG_LISTEN_PORT} inbound (restrict source IP if IDC has fixed egress IP).
  - Open TCP 30000-39999 (or your configured OPENSTACK_PORT_MAPPING_RANGE) for target access.

Next step on the remote IDC OpenStack host:
  sudo WG_HUB_PUBLIC_KEY='${hub_pub}' \\
       WG_HUB_ENDPOINT='${endpoint_hint}' \\
       WG_HUB_TUNNEL_IP='${hub_ip}' \\
       WG_SPOKE_TUNNEL_CIDR='${WG_SPOKE_TUNNEL_IP}/24' \\
       OPENSTACK_MGMT_CIDR='${OPENSTACK_MGMT_CIDR}' \\
       OPENSTACK_FIP_CIDR='${OPENSTACK_FIP_CIDR}' \\
       bash scripts/openstack/tunnel/setup-openstack-wg-spoke.sh
========================================================================
EOF

  if [[ -z "$WG_SPOKE_PUBLIC_KEY" ]]; then
    log "NOTE: No WG_SPOKE_PUBLIC_KEY was provided yet. Re-run this script with WG_SPOKE_PUBLIC_KEY=<spoke_pub_key> after configuring the Spoke."
  fi
}

main() {
  validate_all_inputs
  if [[ "$VALIDATE_ONLY" == "true" ]]; then
    log "Validation passed (--validate-only)."
    return 0
  fi
  require_root
  install_wireguard
  enable_ip_forward
  ensure_keys
  write_config
  activate_tunnel
  print_summary
}

main "$@"
