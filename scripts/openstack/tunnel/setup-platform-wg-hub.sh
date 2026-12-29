#!/usr/bin/env bash
# Initialize WireGuard Hub on the cloud-hosted Cyber Range platform server.
# Standalone script (safe for single-file scp or `ssh host 'sudo bash -s' < setup-platform-wg-hub.sh`).
#
# Usage:
#   sudo PLATFORM_PUBLIC_HOST=39.107.114.93 \
#        OPENSTACK_MGMT_CIDR=192.168.100.0/24 \
#        OPENSTACK_FIP_CIDR=10.37.129.0/24 \
#        [WG_SPOKE_PUBLIC_KEY="<spoke-public-key>"] \
#        bash scripts/openstack/tunnel/setup-platform-wg-hub.sh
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
for arg in "$@"; do [[ "$arg" == "--validate-only" ]] && VALIDATE_ONLY="true"; done

log() { printf '[wg-hub] %s\n' "$*"; }
die() { printf '[wg-hub] ERROR: %s\n' "$*" >&2; exit 1; }
require_root() { [[ "${EUID:-$(id -u)}" -eq 0 ]] || die "Please run this script as root (e.g. sudo bash $0)."; }

assert_no_ctrl() {
  [[ "$2" != *$'\n'* && "$2" != *$'\r'* && "$2" != *$'\t'* ]] || die "Invalid ${1}: control characters or newlines are forbidden."
}

validate_ipv4() {
  assert_no_ctrl "$1" "$2"
  [[ "$2" =~ ^([0-9]{1,3})\.([0-9]{1,3})\.([0-9]{1,3})\.([0-9]{1,3})$ ]] || die "Invalid ${1} IPv4 address: ${2}"
  local o
  for o in "${BASH_REMATCH[1]}" "${BASH_REMATCH[2]}" "${BASH_REMATCH[3]}" "${BASH_REMATCH[4]}"; do
    [[ ! "$o" =~ ^0[0-9]+$ ]] && (( 10#$o >= 0 && 10#$o <= 255 )) || die "Invalid ${1} IPv4 octet (${o}) in ${2}"
  done
}

validate_cidr() {
  assert_no_ctrl "$1" "$2"
  [[ "$2" =~ ^([0-9.]+)/([0-9]{1,2})$ ]] || die "Invalid ${1} CIDR: ${2}"
  local ip="${BASH_REMATCH[1]}" prefix="${BASH_REMATCH[2]}"
  validate_ipv4 "$1" "$ip"
  [[ ! "$prefix" =~ ^0[0-9]+$ ]] && (( 10#$prefix >= 1 && 10#$prefix <= 32 )) || die "Invalid ${1} CIDR prefix /${prefix}: wildcard /0 is forbidden to prevent SSH lockout."
  [[ "$ip" != "0.0.0.0" ]] || die "Invalid ${1} CIDR: 0.0.0.0 is forbidden."
}

validate_cidr_list() {
  assert_no_ctrl "$1" "$2"
  [[ -n "$2" ]] || die "${1} must not be empty."
  local items=() item count=0
  IFS=',' read -r -a items <<< "$2"
  for item in "${items[@]}"; do
    [[ ! "$item" =~ [[:space:]] ]] || die "Invalid ${1}: whitespace is not allowed in CIDR list (${2})."
    [[ -n "$item" ]] || die "Invalid ${1}: empty entry in CIDR list (${2})."
    validate_cidr "$1" "$item"
    count=$((count + 1))
  done
  (( count > 0 )) || die "${1} must contain at least one valid CIDR."
}

validate_hostname_or_ipv4() {
  assert_no_ctrl "$1" "$2"
  if [[ "$2" =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}$ ]]; then validate_ipv4 "$1" "$2"; return; fi
  if [[ ! "$2" =~ ^[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$ ]] || (( ${#2} > 253 )); then
    die "Invalid ${1}: must be a valid IPv4 address or DNS hostname."
  fi
}

validate_all_inputs() {
  assert_no_ctrl "WG_INTERFACE" "$WG_INTERFACE"
  [[ "$WG_INTERFACE" =~ ^[a-zA-Z0-9][a-zA-Z0-9_-]{0,14}$ ]] || die "Invalid WG_INTERFACE: ${WG_INTERFACE}"
  assert_no_ctrl "WG_LISTEN_PORT" "$WG_LISTEN_PORT"
  [[ "$WG_LISTEN_PORT" =~ ^[1-9][0-9]{0,4}$ ]] && (( WG_LISTEN_PORT >= 1 && WG_LISTEN_PORT <= 65535 )) || die "Invalid WG_LISTEN_PORT: ${WG_LISTEN_PORT}"
  assert_no_ctrl "WG_MTU" "$WG_MTU"
  [[ "$WG_MTU" =~ ^[0-9]{4}$ ]] && (( WG_MTU >= 1280 && WG_MTU <= 1500 )) || die "Invalid WG_MTU: must be an integer between 1280 and 1500."
  validate_cidr "WG_HUB_TUNNEL_CIDR" "$WG_HUB_TUNNEL_CIDR"
  validate_ipv4 "WG_SPOKE_TUNNEL_IP" "$WG_SPOKE_TUNNEL_IP"
  validate_cidr_list "OPENSTACK_MGMT_CIDR" "$OPENSTACK_MGMT_CIDR"
  validate_cidr_list "OPENSTACK_FIP_CIDR" "$OPENSTACK_FIP_CIDR"
  [[ -z "$PLATFORM_PUBLIC_HOST" ]] || validate_hostname_or_ipv4 "PLATFORM_PUBLIC_HOST" "$PLATFORM_PUBLIC_HOST"
  if [[ -n "$WG_SPOKE_PUBLIC_KEY" ]]; then
    assert_no_ctrl "WG_SPOKE_PUBLIC_KEY" "$WG_SPOKE_PUBLIC_KEY"
    [[ "$WG_SPOKE_PUBLIC_KEY" =~ ^[A-Za-z0-9+/]{43}=$ ]] || die "Invalid WG_SPOKE_PUBLIC_KEY: must be a 44-character base64 WireGuard public key."
  fi
  [[ "$ENABLE_SYSTEMD" == "true" || "$ENABLE_SYSTEMD" == "false" ]] || die "ENABLE_SYSTEMD must be 'true' or 'false'."
}

install_wireguard() {
  if command -v wg >/dev/null 2>&1 && command -v wg-quick >/dev/null 2>&1; then
    log "WireGuard tools already installed."; return
  fi
  log "Installing WireGuard tools..."
  if command -v apt-get >/dev/null 2>&1; then
    export DEBIAN_FRONTEND=noninteractive
    apt-get update -y && apt-get install -y wireguard-tools iproute2 iptables
  elif command -v dnf >/dev/null 2>&1; then
    dnf install -y epel-release || true; dnf install -y wireguard-tools iproute iptables
  elif command -v yum >/dev/null 2>&1; then
    yum install -y epel-release || true; yum install -y wireguard-tools iproute iptables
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
  umask 077; mkdir -p "$WG_DIR"; chmod 700 "$WG_DIR"
  local priv_key="${WG_DIR}/${WG_INTERFACE}_hub.key" pub_key="${WG_DIR}/${WG_INTERFACE}_hub.pub"
  if [[ ! -f "$priv_key" ]]; then
    wg genkey > "$priv_key"; chmod 600 "$priv_key"
    log "Generated new Hub private key at $priv_key (mode 0600)."
  else
    chmod 600 "$priv_key"; log "Reusing existing Hub private key at $priv_key."
  fi
  wg pubkey < "$priv_key" > "$pub_key"; chmod 644 "$pub_key"
}

write_config() {
  umask 077
  local priv_key="${WG_DIR}/${WG_INTERFACE}_hub.key" conf_file="${WG_DIR}/${WG_INTERFACE}.conf" hub_private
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
  chmod 600 "$conf_file"; unset hub_private
  log "Wrote WireGuard Hub config to $conf_file (mode 0600)."
}

activate_tunnel() {
  wg show "$WG_INTERFACE" >/dev/null 2>&1 && wg-quick down "$WG_INTERFACE" >/dev/null 2>&1 || true
  wg-quick up "$WG_INTERFACE"
  if [[ "$ENABLE_SYSTEMD" == "true" ]] && command -v systemctl >/dev/null 2>&1; then
    systemctl enable "wg-quick@${WG_INTERFACE}" >/dev/null 2>&1 || true
  fi
  log "WireGuard Hub interface ${WG_INTERFACE} is up."
}

print_summary() {
  local hub_pub hub_ip="${WG_HUB_TUNNEL_CIDR%%/*}"
  hub_pub="$(tr -d '\r\n' < "${WG_DIR}/${WG_INTERFACE}_hub.pub")"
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
  if [[ "$VALIDATE_ONLY" == "true" ]]; then log "Validation passed (--validate-only)."; return 0; fi
  require_root
  install_wireguard
  enable_ip_forward
  ensure_keys
  write_config
  activate_tunnel
  print_summary
}

main "$@"
