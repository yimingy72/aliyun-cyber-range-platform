#!/usr/bin/env bash
# Initialize WireGuard Spoke on a remote IDC OpenStack controller/network/jump node.
# Connects outbound to the cloud platform Hub with PersistentKeepalive=25.
# Standalone script (safe for single-file scp or `ssh host 'sudo bash -s' < setup-openstack-wg-spoke.sh`).
#
# Usage:
#   sudo WG_HUB_PUBLIC_KEY="<hub-public-key>" \
#        WG_HUB_ENDPOINT="39.107.114.93:51820" \
#        OPENSTACK_MGMT_CIDR="192.168.100.0/24" \
#        OPENSTACK_FIP_CIDR="10.37.129.0/24" \
#        bash scripts/openstack/tunnel/setup-openstack-wg-spoke.sh
#   bash scripts/openstack/tunnel/setup-openstack-wg-spoke.sh --validate-only

set -euo pipefail

WG_INTERFACE="${WG_INTERFACE:-wg0}"
WG_DIR="${WG_DIR:-/etc/wireguard}"
WG_HUB_PUBLIC_KEY="${WG_HUB_PUBLIC_KEY:-}"
WG_HUB_ENDPOINT="${WG_HUB_ENDPOINT:-}"
WG_HUB_TUNNEL_IP="${WG_HUB_TUNNEL_IP:-10.250.0.1}"
WG_HUB_TUNNEL_SUBNET="${WG_HUB_TUNNEL_SUBNET:-10.250.0.0/24}"
WG_SPOKE_TUNNEL_CIDR="${WG_SPOKE_TUNNEL_CIDR:-10.250.0.2/24}"
OPENSTACK_MGMT_CIDR="${OPENSTACK_MGMT_CIDR:-10.0.0.0/24}"
OPENSTACK_FIP_CIDR="${OPENSTACK_FIP_CIDR:-10.37.129.0/24}"
OPENSTACK_OUT_IFACE="${OPENSTACK_OUT_IFACE:-}"
WG_PERSISTENT_KEEPALIVE="${WG_PERSISTENT_KEEPALIVE:-25}"
WG_MTU="${WG_MTU:-1420}"
ENABLE_SYSTEMD="${ENABLE_SYSTEMD:-true}"

VALIDATE_ONLY="false"
for arg in "$@"; do [[ "$arg" == "--validate-only" ]] && VALIDATE_ONLY="true"; done

log() { printf '[wg-spoke] %s\n' "$*"; }
die() { printf '[wg-spoke] ERROR: %s\n' "$*" >&2; exit 1; }
require_root() { [[ "${EUID:-$(id -u)}" -eq 0 ]] || die "Please run this script as root (e.g. sudo bash $0)."; }

assert_no_ctrl() {
  [[ "$2" != *$'\n'* && "$2" != *$'\r'* && "$2" != *$'\t'* ]] || die "Invalid ${1}: control characters or newlines are forbidden."
}

validate_iface() {
  assert_no_ctrl "$1" "$2"
  [[ "$2" =~ ^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,14}$ ]] || die "Invalid ${1}: ${2}"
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

validate_endpoint() {
  assert_no_ctrl "WG_HUB_ENDPOINT" "$1"
  [[ "$1" =~ ^([^:[:space:]]+):([1-9][0-9]{0,4})$ ]] || die "WG_HUB_ENDPOINT must be in strict host:port format (e.g. 39.107.114.93:51820)."
  local host="${BASH_REMATCH[1]}" port="${BASH_REMATCH[2]}"
  (( port >= 1 && port <= 65535 )) || die "Invalid port in WG_HUB_ENDPOINT: ${port}"
  if [[ "$host" =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}$ ]]; then
    validate_ipv4 "WG_HUB_ENDPOINT host" "$host"
  elif [[ ! "$host" =~ ^[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$ ]] || (( ${#host} > 253 )); then
    die "Invalid host in WG_HUB_ENDPOINT: ${host}"
  fi
}

validate_inputs() {
  validate_iface "WG_INTERFACE" "$WG_INTERFACE"
  [[ -n "$WG_HUB_PUBLIC_KEY" ]] || die "WG_HUB_PUBLIC_KEY is required (copied from setup-platform-wg-hub.sh output)."
  assert_no_ctrl "WG_HUB_PUBLIC_KEY" "$WG_HUB_PUBLIC_KEY"
  [[ "$WG_HUB_PUBLIC_KEY" =~ ^[A-Za-z0-9+/]{43}=$ ]] || die "Invalid WG_HUB_PUBLIC_KEY: must be a 44-character base64 WireGuard public key."
  [[ -n "$WG_HUB_ENDPOINT" ]] || die "WG_HUB_ENDPOINT is required in host:port format (e.g. 39.107.114.93:51820)."
  validate_endpoint "$WG_HUB_ENDPOINT"
  validate_ipv4 "WG_HUB_TUNNEL_IP" "$WG_HUB_TUNNEL_IP"
  validate_cidr "WG_HUB_TUNNEL_SUBNET" "$WG_HUB_TUNNEL_SUBNET"
  validate_cidr "WG_SPOKE_TUNNEL_CIDR" "$WG_SPOKE_TUNNEL_CIDR"
  validate_cidr_list "OPENSTACK_MGMT_CIDR" "$OPENSTACK_MGMT_CIDR"
  validate_cidr_list "OPENSTACK_FIP_CIDR" "$OPENSTACK_FIP_CIDR"
  [[ -z "$OPENSTACK_OUT_IFACE" ]] || validate_iface "OPENSTACK_OUT_IFACE" "$OPENSTACK_OUT_IFACE"
  assert_no_ctrl "WG_PERSISTENT_KEEPALIVE" "$WG_PERSISTENT_KEEPALIVE"
  [[ "$WG_PERSISTENT_KEEPALIVE" =~ ^[0-9]+$ ]] && (( WG_PERSISTENT_KEEPALIVE >= 5 && WG_PERSISTENT_KEEPALIVE <= 120 )) || die "WG_PERSISTENT_KEEPALIVE must be between 5 and 120 seconds."
  assert_no_ctrl "WG_MTU" "$WG_MTU"
  [[ "$WG_MTU" =~ ^[0-9]{4}$ ]] && (( WG_MTU >= 1280 && WG_MTU <= 1500 )) || die "Invalid WG_MTU: must be an integer between 1280 and 1500."
  [[ "$ENABLE_SYSTEMD" == "true" || "$ENABLE_SYSTEMD" == "false" ]] || die "ENABLE_SYSTEMD must be 'true' or 'false'."
}

detect_outbound_interface_for_cidr() {
  local target_cidr="${1:-}"
  if [[ -n "$OPENSTACK_OUT_IFACE" ]]; then printf '%s' "$OPENSTACK_OUT_IFACE"; return; fi
  local probe_ip="${target_cidr%%/*}" detected=""
  [[ -n "$probe_ip" ]] || return
  detected="$(ip -4 route get "$probe_ip" 2>/dev/null | awk '{for(i=1;i<=NF;i++) if($i=="dev") {print $(i+1); exit}}' || true)"
  if [[ -n "$detected" && "$detected" =~ ^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,14}$ && "$detected" != "$WG_INTERFACE" ]]; then
    printf '%s' "$detected"
  fi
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
# Managed by Cyber Range OpenStack WireGuard spoke setup
net.ipv4.ip_forward = 1
net.ipv4.conf.all.src_valid_mark = 1
EOF
  sysctl -p "$sysctl_file" >/dev/null 2>&1 || sysctl -w net.ipv4.ip_forward=1 >/dev/null
  log "Enabled IPv4 forwarding via $sysctl_file."
}

ensure_keys() {
  umask 077; mkdir -p "$WG_DIR"; chmod 700 "$WG_DIR"
  local priv_key="${WG_DIR}/${WG_INTERFACE}_spoke.key" pub_key="${WG_DIR}/${WG_INTERFACE}_spoke.pub"
  if [[ ! -f "$priv_key" ]]; then
    wg genkey > "$priv_key"; chmod 600 "$priv_key"
    log "Generated new Spoke private key at $priv_key (mode 0600)."
  else
    chmod 600 "$priv_key"; log "Reusing existing Spoke private key at $priv_key."
  fi
  wg pubkey < "$priv_key" > "$pub_key"; chmod 644 "$pub_key"
}

write_config() {
  umask 077
  local priv_key="${WG_DIR}/${WG_INTERFACE}_spoke.key" conf_file="${WG_DIR}/${WG_INTERFACE}.conf" spoke_private
  spoke_private="$(tr -d '\r\n' < "$priv_key")"

  local mgmt_items=() fip_items=()
  IFS=',' read -r -a mgmt_items <<< "$OPENSTACK_MGMT_CIDR"
  IFS=',' read -r -a fip_items <<< "$OPENSTACK_FIP_CIDR"
  local all_cidrs=("${mgmt_items[@]}" "${fip_items[@]}")
  local post_up_lines=() post_down_lines=() cidr
  for cidr in "${all_cidrs[@]}"; do
    local cidr_out_iface="" out_flag=""
    cidr_out_iface="$(detect_outbound_interface_for_cidr "$cidr")"
    if [[ -n "$cidr_out_iface" ]]; then
      validate_iface "detected outbound interface for ${cidr}" "$cidr_out_iface"
      out_flag="-o ${cidr_out_iface} "
    fi
    log "Outbound interface for ${cidr}: ${cidr_out_iface:-<auto by routing table>}"
    post_up_lines+=("iptables -C FORWARD -i %i ${out_flag}-d ${cidr} -j ACCEPT 2>/dev/null || iptables -A FORWARD -i %i ${out_flag}-d ${cidr} -j ACCEPT")
    post_up_lines+=("iptables -t nat -C POSTROUTING ${out_flag}-s ${WG_HUB_TUNNEL_SUBNET} -d ${cidr} -j MASQUERADE 2>/dev/null || iptables -t nat -A POSTROUTING ${out_flag}-s ${WG_HUB_TUNNEL_SUBNET} -d ${cidr} -j MASQUERADE")
    post_down_lines+=("iptables -D FORWARD -i %i ${out_flag}-d ${cidr} -j ACCEPT 2>/dev/null || true")
    post_down_lines+=("iptables -t nat -D POSTROUTING ${out_flag}-s ${WG_HUB_TUNNEL_SUBNET} -d ${cidr} -j MASQUERADE 2>/dev/null || true")
  done
  post_up_lines+=("iptables -C FORWARD -o %i -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT 2>/dev/null || iptables -A FORWARD -o %i -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT")
  post_down_lines+=("iptables -D FORWARD -o %i -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT 2>/dev/null || true")

  {
    cat <<EOF
# Cyber Range Remote OpenStack WireGuard Spoke (${WG_INTERFACE})
# Managed by scripts/openstack/tunnel/setup-openstack-wg-spoke.sh
[Interface]
Address = ${WG_SPOKE_TUNNEL_CIDR}
MTU = ${WG_MTU}
PrivateKey = ${spoke_private}
EOF
    local line
    for line in "${post_up_lines[@]}"; do printf 'PostUp = %s\n' "$line"; done
    for line in "${post_down_lines[@]}"; do printf 'PostDown = %s\n' "$line"; done
    cat <<EOF

[Peer]
PublicKey = ${WG_HUB_PUBLIC_KEY}
Endpoint = ${WG_HUB_ENDPOINT}
AllowedIPs = ${WG_HUB_TUNNEL_SUBNET}
PersistentKeepalive = ${WG_PERSISTENT_KEEPALIVE}
EOF
  } > "$conf_file"
  chmod 600 "$conf_file"; unset spoke_private
  log "Wrote WireGuard Spoke config to $conf_file (mode 0600)."
}

activate_tunnel() {
  wg show "$WG_INTERFACE" >/dev/null 2>&1 && wg-quick down "$WG_INTERFACE" >/dev/null 2>&1 || true
  wg-quick up "$WG_INTERFACE"
  if [[ "$ENABLE_SYSTEMD" == "true" ]] && command -v systemctl >/dev/null 2>&1; then
    systemctl enable "wg-quick@${WG_INTERFACE}" >/dev/null 2>&1 || true
  fi
  log "WireGuard Spoke interface ${WG_INTERFACE} is up."
}

print_summary() {
  local spoke_pub
  spoke_pub="$(tr -d '\r\n' < "${WG_DIR}/${WG_INTERFACE}_spoke.pub")"
  cat <<EOF

========================================================================
WireGuard Spoke Initialization Complete (${WG_INTERFACE})
========================================================================
Spoke Public Key   : ${spoke_pub}
Spoke Tunnel IP    : ${WG_SPOKE_TUNNEL_CIDR}
Hub Endpoint       : ${WG_HUB_ENDPOINT}
Keepalive          : ${WG_PERSISTENT_KEEPALIVE}s
Forwarded Subnets  : ${OPENSTACK_MGMT_CIDR}, ${OPENSTACK_FIP_CIDR}
Private Key Path   : ${WG_DIR}/${WG_INTERFACE}_spoke.key (mode 0600, hidden)

Next step on the cloud platform Hub server (register this Spoke public key):
  sudo WG_SPOKE_PUBLIC_KEY='${spoke_pub}' \\
       OPENSTACK_MGMT_CIDR='${OPENSTACK_MGMT_CIDR}' \\
       OPENSTACK_FIP_CIDR='${OPENSTACK_FIP_CIDR}' \\
       bash scripts/openstack/tunnel/setup-platform-wg-hub.sh

Then verify end-to-end connectivity from the cloud platform server:
  bash scripts/openstack/tunnel/verify-tunnel.sh
========================================================================
EOF
}

main() {
  validate_inputs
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
