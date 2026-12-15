#!/usr/bin/env bash
# Initialize WireGuard Spoke on a remote IDC OpenStack controller/network/jump node.
# Connects outbound to the cloud platform Hub with PersistentKeepalive=25.
# Requires NO campus/IDC router changes and NO public IP on the OpenStack side.
#
# Security guarantees:
# - Private keys are generated under umask 077 and enforced chmod 600.
# - Private keys are NEVER printed to stdout or stderr.
#
# Usage:
#   sudo WG_HUB_PUBLIC_KEY="<hub-public-key>" \
#        WG_HUB_ENDPOINT="39.107.114.93:51820" \
#        OPENSTACK_MGMT_CIDR="192.168.100.0/24" \
#        OPENSTACK_FIP_CIDR="10.37.129.0/24" \
#        bash scripts/openstack/tunnel/setup-openstack-wg-spoke.sh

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

log() {
  printf '[wg-spoke] %s\n' "$*"
}

die() {
  printf '[wg-spoke] ERROR: %s\n' "$*" >&2
  exit 1
}

require_root() {
  if [[ "${EUID:-$(id -u)}" -ne 0 ]]; then
    die "Please run this script as root (e.g. sudo bash $0)."
  fi
}

validate_inputs() {
  if [[ ! "$WG_INTERFACE" =~ ^[a-zA-Z0-9_-]{1,15}$ ]]; then
    die "Invalid WG_INTERFACE: $WG_INTERFACE"
  fi
  if [[ -z "$WG_HUB_PUBLIC_KEY" ]]; then
    die "WG_HUB_PUBLIC_KEY is required (copied from setup-platform-wg-hub.sh output)."
  fi
  if [[ -z "$WG_HUB_ENDPOINT" ]] || [[ "$WG_HUB_ENDPOINT" != *:* ]]; then
    die "WG_HUB_ENDPOINT is required in host:port format (e.g. 39.107.114.93:51820)."
  fi
  if [[ ! "$WG_PERSISTENT_KEEPALIVE" =~ ^[0-9]+$ ]] || (( WG_PERSISTENT_KEEPALIVE < 5 || WG_PERSISTENT_KEEPALIVE > 120 )); then
    die "WG_PERSISTENT_KEEPALIVE must be between 5 and 120 seconds."
  fi
}

detect_outbound_interface() {
  if [[ -n "$OPENSTACK_OUT_IFACE" ]]; then
    printf '%s' "$OPENSTACK_OUT_IFACE"
    return
  fi
  local probe_ip="${OPENSTACK_FIP_CIDR%%/*}"
  local detected
  detected="$(ip -4 route get "$probe_ip" 2>/dev/null | awk '{for(i=1;i<=NF;i++) if($i=="dev") {print $(i+1); exit}}')"
  if [[ -z "$detected" ]]; then
    detected="$(ip -4 route show default 2>/dev/null | awk '{for(i=1;i<=NF;i++) if($i=="dev") {print $(i+1); exit}}')"
  fi
  printf '%s' "$detected"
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
# Managed by Cyber Range OpenStack WireGuard spoke setup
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

  local priv_key="${WG_DIR}/${WG_INTERFACE}_spoke.key"
  local pub_key="${WG_DIR}/${WG_INTERFACE}_spoke.pub"

  if [[ ! -f "$priv_key" ]]; then
    wg genkey > "$priv_key"
    chmod 600 "$priv_key"
    log "Generated new Spoke private key at $priv_key (mode 0600)."
  else
    chmod 600 "$priv_key"
    log "Reusing existing Spoke private key at $priv_key."
  fi

  wg pubkey < "$priv_key" > "$pub_key"
  chmod 644 "$pub_key"
}

write_config() {
  umask 077
  local priv_key="${WG_DIR}/${WG_INTERFACE}_spoke.key"
  local conf_file="${WG_DIR}/${WG_INTERFACE}.conf"
  local spoke_private
  spoke_private="$(tr -d '\r\n' < "$priv_key")"

  local out_iface
  out_iface="$(detect_outbound_interface)"
  log "Detected outbound interface toward OpenStack subnets: ${out_iface:-<all non-wg interfaces>}"

  # Build MASQUERADE + FORWARD rules for OpenStack management and floating IP CIDRs.
  # MASQUERADE ensures return traffic from OpenStack services and target VMs always flows
  # back to this spoke node without modifying the IDC router's routing tables.
  local post_up_lines=()
  local post_down_lines=()

  post_up_lines+=("iptables -C FORWARD -i %i -d ${OPENSTACK_MGMT_CIDR} -j ACCEPT 2>/dev/null || iptables -A FORWARD -i %i -d ${OPENSTACK_MGMT_CIDR} -j ACCEPT")
  post_up_lines+=("iptables -C FORWARD -i %i -d ${OPENSTACK_FIP_CIDR} -j ACCEPT 2>/dev/null || iptables -A FORWARD -i %i -d ${OPENSTACK_FIP_CIDR} -j ACCEPT")
  post_up_lines+=("iptables -C FORWARD -o %i -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT 2>/dev/null || iptables -A FORWARD -o %i -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT")
  post_up_lines+=("iptables -t nat -C POSTROUTING -s ${WG_HUB_TUNNEL_SUBNET} -d ${OPENSTACK_MGMT_CIDR} -j MASQUERADE 2>/dev/null || iptables -t nat -A POSTROUTING -s ${WG_HUB_TUNNEL_SUBNET} -d ${OPENSTACK_MGMT_CIDR} -j MASQUERADE")
  post_up_lines+=("iptables -t nat -C POSTROUTING -s ${WG_HUB_TUNNEL_SUBNET} -d ${OPENSTACK_FIP_CIDR} -j MASQUERADE 2>/dev/null || iptables -t nat -A POSTROUTING -s ${WG_HUB_TUNNEL_SUBNET} -d ${OPENSTACK_FIP_CIDR} -j MASQUERADE")

  post_down_lines+=("iptables -D FORWARD -i %i -d ${OPENSTACK_MGMT_CIDR} -j ACCEPT 2>/dev/null || true")
  post_down_lines+=("iptables -D FORWARD -i %i -d ${OPENSTACK_FIP_CIDR} -j ACCEPT 2>/dev/null || true")
  post_down_lines+=("iptables -D FORWARD -o %i -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT 2>/dev/null || true")
  post_down_lines+=("iptables -t nat -D POSTROUTING -s ${WG_HUB_TUNNEL_SUBNET} -d ${OPENSTACK_MGMT_CIDR} -j MASQUERADE 2>/dev/null || true")
  post_down_lines+=("iptables -t nat -D POSTROUTING -s ${WG_HUB_TUNNEL_SUBNET} -d ${OPENSTACK_FIP_CIDR} -j MASQUERADE 2>/dev/null || true")

  {
    cat <<EOF
# Cyber Range Remote OpenStack WireGuard Spoke (${WG_INTERFACE})
# Managed by scripts/openstack/tunnel/setup-openstack-wg-spoke.sh
[Interface]
Address = ${WG_SPOKE_TUNNEL_CIDR}
MTU = ${WG_MTU}
PrivateKey = ${spoke_private}
EOF
    for line in "${post_up_lines[@]}"; do
      printf 'PostUp = %s\n' "$line"
    done
    for line in "${post_down_lines[@]}"; do
      printf 'PostDown = %s\n' "$line"
    done
    cat <<EOF

[Peer]
PublicKey = ${WG_HUB_PUBLIC_KEY}
Endpoint = ${WG_HUB_ENDPOINT}
AllowedIPs = ${WG_HUB_TUNNEL_SUBNET}
PersistentKeepalive = ${WG_PERSISTENT_KEEPALIVE}
EOF
  } > "$conf_file"

  chmod 600 "$conf_file"
  unset spoke_private
  log "Wrote WireGuard Spoke config to $conf_file (mode 0600)."
}

activate_tunnel() {
  if wg show "$WG_INTERFACE" >/dev/null 2>&1; then
    wg-quick down "$WG_INTERFACE" >/dev/null 2>&1 || true
  fi
  wg-quick up "$WG_INTERFACE"
  if [[ "$ENABLE_SYSTEMD" == "true" ]] && command -v systemctl >/dev/null 2>&1; then
    systemctl enable "wg-quick@${WG_INTERFACE}" >/dev/null 2>&1 || true
  fi
  log "WireGuard Spoke interface ${WG_INTERFACE} is up."
}

print_summary() {
  local pub_key_file="${WG_DIR}/${WG_INTERFACE}_spoke.pub"
  local spoke_pub
  spoke_pub="$(tr -d '\r\n' < "$pub_key_file")"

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
  require_root
  validate_inputs
  install_wireguard
  enable_ip_forward
  ensure_keys
  write_config
  activate_tunnel
  print_summary
}

main "$@"
