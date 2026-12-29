#!/usr/bin/env bash
# Initialize WireGuard Spoke on a remote IDC OpenStack controller/network/jump node.
# Connects outbound to the cloud platform Hub with PersistentKeepalive=25.
# Requires NO campus/IDC router changes and NO public IP on the OpenStack side.
#
# Usage:
#   sudo WG_HUB_PUBLIC_KEY="<hub-public-key>" \
#        WG_HUB_ENDPOINT="39.107.114.93:51820" \
#        OPENSTACK_MGMT_CIDR="192.168.100.0/24" \
#        OPENSTACK_FIP_CIDR="10.37.129.0/24" \
#        bash scripts/openstack/tunnel/setup-openstack-wg-spoke.sh
#
#   # Dry-run input validation only (no root required):
#   bash scripts/openstack/tunnel/setup-openstack-wg-spoke.sh --validate-only

set -euo pipefail

SCRIPT_DIR="$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)"
LOG_PREFIX="wg-spoke"
# shellcheck source=./wg-common.sh
source "${SCRIPT_DIR}/wg-common.sh"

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

wg_parse_validate_only "$@"

validate_endpoint() {
  local raw="$1"
  assert_no_control_chars "WG_HUB_ENDPOINT" "$raw"
  if [[ ! "$raw" =~ ^([^:[:space:]]+):([1-9][0-9]{0,4})$ ]]; then
    die "WG_HUB_ENDPOINT must be in strict host:port format (e.g. 39.107.114.93:51820)."
  fi
  local host="${BASH_REMATCH[1]}" port="${BASH_REMATCH[2]}"
  wg_validate_hostname_or_ipv4 "WG_HUB_ENDPOINT host" "$host"
  wg_validate_port "WG_HUB_ENDPOINT port" "$port"
}

validate_inputs() {
  wg_validate_iface_name "WG_INTERFACE" "$WG_INTERFACE" true
  [[ -n "$WG_HUB_PUBLIC_KEY" ]] || die "WG_HUB_PUBLIC_KEY is required (copied from setup-platform-wg-hub.sh output)."
  wg_validate_pubkey "WG_HUB_PUBLIC_KEY" "$WG_HUB_PUBLIC_KEY"
  [[ -n "$WG_HUB_ENDPOINT" ]] || die "WG_HUB_ENDPOINT is required in host:port format (e.g. 39.107.114.93:51820)."
  validate_endpoint "$WG_HUB_ENDPOINT"
  wg_validate_ipv4 "WG_HUB_TUNNEL_IP" "$WG_HUB_TUNNEL_IP"
  wg_validate_cidr "WG_HUB_TUNNEL_SUBNET" "$WG_HUB_TUNNEL_SUBNET"
  wg_validate_cidr "WG_SPOKE_TUNNEL_CIDR" "$WG_SPOKE_TUNNEL_CIDR"
  wg_validate_cidr_list "OPENSTACK_MGMT_CIDR" "$OPENSTACK_MGMT_CIDR"
  wg_validate_cidr_list "OPENSTACK_FIP_CIDR" "$OPENSTACK_FIP_CIDR"
  [[ -n "$OPENSTACK_OUT_IFACE" ]] && wg_validate_iface_name "OPENSTACK_OUT_IFACE" "$OPENSTACK_OUT_IFACE" true
  assert_no_control_chars "WG_PERSISTENT_KEEPALIVE" "$WG_PERSISTENT_KEEPALIVE"
  if [[ ! "$WG_PERSISTENT_KEEPALIVE" =~ ^[0-9]+$ ]] || (( WG_PERSISTENT_KEEPALIVE < 5 || WG_PERSISTENT_KEEPALIVE > 120 )); then
    die "WG_PERSISTENT_KEEPALIVE must be between 5 and 120 seconds."
  fi
  wg_validate_mtu "$WG_MTU"
  wg_validate_bool "ENABLE_SYSTEMD" "$ENABLE_SYSTEMD"
}

detect_outbound_interface_for_cidr() {
  local target_cidr="${1:-}"
  if [[ -n "$OPENSTACK_OUT_IFACE" ]]; then
    printf '%s' "$OPENSTACK_OUT_IFACE"
    return
  fi
  local probe_ip="${target_cidr%%/*}"
  [[ -n "$probe_ip" ]] || return
  local detected=""
  detected="$(ip -4 route get "$probe_ip" 2>/dev/null | awk '{for(i=1;i<=NF;i++) if($i=="dev") {print $(i+1); exit}}' || true)"
  if [[ -n "$detected" && "$detected" =~ ^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,14}$ && "$detected" != "$WG_INTERFACE" ]]; then
    printf '%s' "$detected"
  fi
}

write_config() {
  umask 077
  local priv_key="${WG_DIR}/${WG_INTERFACE}_spoke.key"
  local conf_file="${WG_DIR}/${WG_INTERFACE}.conf"
  local spoke_private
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
      wg_validate_iface_name "detected outbound interface for ${cidr}" "$cidr_out_iface" true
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

  chmod 600 "$conf_file"
  unset spoke_private
  log "Wrote WireGuard Spoke config to $conf_file (mode 0600)."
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
  if [[ "$VALIDATE_ONLY" == "true" ]]; then
    log "Validation passed (--validate-only)."
    return 0
  fi
  require_root
  wg_install_wireguard
  wg_enable_ip_forward "Managed by Cyber Range OpenStack WireGuard spoke setup"
  wg_ensure_keys "spoke" "Spoke"
  write_config
  wg_activate_tunnel "Spoke"
  print_summary
}

main "$@"
