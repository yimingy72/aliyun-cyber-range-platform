#!/usr/bin/env bash
# Initialize WireGuard Hub on the cloud-hosted Cyber Range platform server.
# Supports Ubuntu/Debian (apt-get) and CentOS/Rocky/Alma/RHEL (dnf/yum).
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

SCRIPT_DIR="$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)"
LOG_PREFIX="wg-hub"
# shellcheck source=./wg-common.sh
source "${SCRIPT_DIR}/wg-common.sh"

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

wg_parse_validate_only "$@"

validate_all_inputs() {
  wg_validate_iface_name "WG_INTERFACE" "$WG_INTERFACE"
  wg_validate_port "WG_LISTEN_PORT" "$WG_LISTEN_PORT"
  wg_validate_mtu "$WG_MTU"
  wg_validate_cidr "WG_HUB_TUNNEL_CIDR" "$WG_HUB_TUNNEL_CIDR"
  wg_validate_ipv4 "WG_SPOKE_TUNNEL_IP" "$WG_SPOKE_TUNNEL_IP"
  wg_validate_cidr_list "OPENSTACK_MGMT_CIDR" "$OPENSTACK_MGMT_CIDR"
  wg_validate_cidr_list "OPENSTACK_FIP_CIDR" "$OPENSTACK_FIP_CIDR"
  [[ -n "$PLATFORM_PUBLIC_HOST" ]] && wg_validate_hostname_or_ipv4 "PLATFORM_PUBLIC_HOST" "$PLATFORM_PUBLIC_HOST"
  [[ -n "$WG_SPOKE_PUBLIC_KEY" ]] && wg_validate_pubkey "WG_SPOKE_PUBLIC_KEY" "$WG_SPOKE_PUBLIC_KEY"
  wg_validate_bool "ENABLE_SYSTEMD" "$ENABLE_SYSTEMD"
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
  if [[ "$VALIDATE_ONLY" == "true" ]]; then
    log "Validation passed (--validate-only)."
    return 0
  fi
  require_root
  wg_install_wireguard
  wg_enable_ip_forward "Managed by Cyber Range OpenStack WireGuard tunnel setup"
  wg_ensure_keys "hub" "Hub"
  write_config
  wg_activate_tunnel "Hub"
  print_summary
}

main "$@"
