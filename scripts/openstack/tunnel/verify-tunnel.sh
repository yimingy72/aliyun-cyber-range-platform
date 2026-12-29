#!/usr/bin/env bash
# End-to-end verification script for the Cyber Range <-> Remote OpenStack WireGuard tunnel.
# Standalone script (safe for single-file scp or `ssh host 'bash -s' < verify-tunnel.sh`).
#
# Usage:
#   OPENSTACK_CONTROLLER_IP=192.168.100.10 OPENSTACK_FIP_PROBE_IP=10.37.129.10 \
#     bash scripts/openstack/tunnel/verify-tunnel.sh
#   bash scripts/openstack/tunnel/verify-tunnel.sh --validate-only

set -euo pipefail

WG_INTERFACE="${WG_INTERFACE:-wg0}"
PEER_TUNNEL_IP="${PEER_TUNNEL_IP:-10.250.0.2}"
OPENSTACK_CONTROLLER_IP="${OPENSTACK_CONTROLLER_IP:-}"
KEYSTONE_URL="${KEYSTONE_URL:-}"
NOVA_URL="${NOVA_URL:-}"
NEUTRON_URL="${NEUTRON_URL:-}"
GLANCE_URL="${GLANCE_URL:-}"
SWIFT_URL="${SWIFT_URL:-}"
OPENSTACK_FIP_PROBE_IP="${OPENSTACK_FIP_PROBE_IP:-10.37.129.1}"
OPENSTACK_FIP_PROBE_PORT="${OPENSTACK_FIP_PROBE_PORT:-}"
CONNECT_TIMEOUT_SEC="${CONNECT_TIMEOUT_SEC:-4}"
MAX_HANDSHAKE_AGE_SEC="${MAX_HANDSHAKE_AGE_SEC:-180}"

VALIDATE_ONLY="false"
for arg in "$@"; do [[ "$arg" == "--validate-only" ]] && VALIDATE_ONLY="true"; done

PASS_COUNT=0 FAIL_COUNT=0 WARN_COUNT=0

die()  { printf '[verify-tunnel] ERROR: %s\n' "$*" >&2; exit 1; }
pass() { PASS_COUNT=$((PASS_COUNT + 1)); printf '[PASS] %s\n' "$*"; }
fail() { FAIL_COUNT=$((FAIL_COUNT + 1)); printf '[FAIL] %s\n' "$*" >&2; }
warn() { WARN_COUNT=$((WARN_COUNT + 1)); printf '[WARN] %s\n' "$*"; }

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

validate_host() {
  assert_no_ctrl "$1" "$2"
  if [[ "$2" =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}$ ]]; then validate_ipv4 "$1" "$2"; return; fi
  if [[ ! "$2" =~ ^[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$ ]] || (( ${#2} > 253 )); then
    die "Invalid ${1}: must be a valid IPv4 address or DNS hostname."
  fi
}

validate_port() {
  assert_no_ctrl "$1" "$2"
  [[ "$2" =~ ^[1-9][0-9]{0,4}$ ]] && (( $2 >= 1 && $2 <= 65535 )) || die "Invalid ${1}: must be an integer between 1 and 65535."
}

validate_url() {
  assert_no_ctrl "$1" "$2"
  [[ "$2" =~ ^https?://[A-Za-z0-9._:/-]+$ ]] || die "Invalid ${1}: must be an http(s) URL without whitespace or shell metacharacters."
}

validate_all_inputs() {
  assert_no_ctrl "WG_INTERFACE" "$WG_INTERFACE"
  [[ "$WG_INTERFACE" =~ ^[a-zA-Z0-9][a-zA-Z0-9_-]{0,14}$ ]] || die "Invalid WG_INTERFACE: ${WG_INTERFACE}"
  validate_ipv4 "PEER_TUNNEL_IP" "$PEER_TUNNEL_IP"
  [[ -z "$OPENSTACK_CONTROLLER_IP" ]] || validate_ipv4 "OPENSTACK_CONTROLLER_IP" "$OPENSTACK_CONTROLLER_IP"
  [[ -z "$OPENSTACK_FIP_PROBE_IP" ]] || validate_ipv4 "OPENSTACK_FIP_PROBE_IP" "$OPENSTACK_FIP_PROBE_IP"
  [[ -z "$OPENSTACK_FIP_PROBE_PORT" ]] || validate_port "OPENSTACK_FIP_PROBE_PORT" "$OPENSTACK_FIP_PROBE_PORT"
  [[ -z "$KEYSTONE_URL" ]] || validate_url "KEYSTONE_URL" "$KEYSTONE_URL"
  [[ -z "$NOVA_URL" ]] || validate_url "NOVA_URL" "$NOVA_URL"
  [[ -z "$NEUTRON_URL" ]] || validate_url "NEUTRON_URL" "$NEUTRON_URL"
  [[ -z "$GLANCE_URL" ]] || validate_url "GLANCE_URL" "$GLANCE_URL"
  [[ -z "$SWIFT_URL" ]] || validate_url "SWIFT_URL" "$SWIFT_URL"
  [[ "$CONNECT_TIMEOUT_SEC" =~ ^[1-9][0-9]?$ ]] && (( CONNECT_TIMEOUT_SEC >= 1 && CONNECT_TIMEOUT_SEC <= 60 )) || die "CONNECT_TIMEOUT_SEC must be between 1 and 60."
  [[ "$MAX_HANDSHAKE_AGE_SEC" =~ ^[1-9][0-9]{0,4}$ ]] && (( MAX_HANDSHAKE_AGE_SEC >= 1 && MAX_HANDSHAKE_AGE_SEC <= 86400 )) || die "MAX_HANDSHAKE_AGE_SEC must be between 1 and 86400."
}

tcp_probe() {
  local host="$1" port="$2" label="$3"
  validate_host "tcp_probe host" "$host"
  validate_port "tcp_probe port" "$port"
  if command -v timeout >/dev/null 2>&1; then
    if timeout "$CONNECT_TIMEOUT_SEC" bash -c 'exec 3<>"/dev/tcp/$1/$2"' _ "$host" "$port" 2>/dev/null; then
      pass "${label} TCP reachable (${host}:${port})"; return 0
    fi
  elif command -v nc >/dev/null 2>&1; then
    if nc -z -w "$CONNECT_TIMEOUT_SEC" "$host" "$port" >/dev/null 2>&1; then
      pass "${label} TCP reachable (${host}:${port})"; return 0
    fi
  fi
  fail "${label} TCP unreachable (${host}:${port})"
  return 1
}

http_probe() {
  local url="$1" label="$2" required="${3:-true}" code
  if ! command -v curl >/dev/null 2>&1; then
    warn "curl not installed; skipping HTTP check for ${label} (${url})"; return 0
  fi
  code="$(curl -skS -o /dev/null -w '%{http_code}' --connect-timeout "$CONNECT_TIMEOUT_SEC" --max-time "$((CONNECT_TIMEOUT_SEC + 2))" "$url" || printf '000')"
  if [[ "$code" != "000" ]]; then pass "${label} responded HTTP ${code} (${url})"
  elif [[ "$required" == "true" ]]; then fail "${label} unreachable (${url})"
  else warn "${label} optional endpoint unreachable (${url})"; fi
}

check_wireguard_interface() {
  if ! command -v wg >/dev/null 2>&1; then
    warn "wg command not found on this host; skipping local WireGuard interface inspection."; return
  fi
  if ! wg show "$WG_INTERFACE" >/dev/null 2>&1; then
    fail "WireGuard interface '${WG_INTERFACE}' is not active (try: sudo wg-quick up ${WG_INTERFACE})."; return
  fi
  pass "WireGuard interface '${WG_INTERFACE}' is active."

  local now latest_hs age
  now="$(date +%s)"
  latest_hs="$(wg show "$WG_INTERFACE" latest-handshakes | awk 'NF>=2 {print $2}' | sort -nr | head -n 1 || true)"
  if [[ -z "$latest_hs" || "$latest_hs" == "0" ]]; then
    fail "WireGuard '${WG_INTERFACE}' has no completed peer handshake yet."
  else
    age=$((now - latest_hs))
    if (( age <= MAX_HANDSHAKE_AGE_SEC )); then pass "WireGuard latest handshake ${age}s ago (threshold <= ${MAX_HANDSHAKE_AGE_SEC}s)."
    else warn "WireGuard latest handshake is stale (${age}s ago > ${MAX_HANDSHAKE_AGE_SEC}s)."; fi
  fi
}

check_tunnel_ping() {
  if ! command -v ping >/dev/null 2>&1; then warn "ping command not found; skipping latency probe."; return; fi
  local ping_out rtt
  if ping_out="$(ping -c 3 -W "$CONNECT_TIMEOUT_SEC" "$PEER_TUNNEL_IP" 2>&1)"; then
    rtt="$(printf '%s\n' "$ping_out" | awk -F'/' '/rtt|round-trip/ {print $5 " ms"}' | tail -n 1)"
    pass "Tunnel peer ${PEER_TUNNEL_IP} reachable (avg RTT: ${rtt:-ok})."
  else
    fail "Tunnel peer ${PEER_TUNNEL_IP} did not respond to ICMP ping."
  fi
}

check_openstack_endpoints() {
  local keystone="${KEYSTONE_URL:-${OPENSTACK_CONTROLLER_IP:+http://${OPENSTACK_CONTROLLER_IP}:5000/v3}}"
  local nova="${NOVA_URL:-${OPENSTACK_CONTROLLER_IP:+http://${OPENSTACK_CONTROLLER_IP}:8774/}}"
  local neutron="${NEUTRON_URL:-${OPENSTACK_CONTROLLER_IP:+http://${OPENSTACK_CONTROLLER_IP}:9696/}}"
  local glance="${GLANCE_URL:-${OPENSTACK_CONTROLLER_IP:+http://${OPENSTACK_CONTROLLER_IP}:9292/}}"
  local swift="${SWIFT_URL:-${OPENSTACK_CONTROLLER_IP:+http://${OPENSTACK_CONTROLLER_IP}:8080/info}}"
  if [[ -z "$keystone" && -z "$nova" && -z "$neutron" && -z "$glance" ]]; then
    warn "OPENSTACK_CONTROLLER_IP / KEYSTONE_URL not set; skipping OpenStack API endpoint checks."; return
  fi
  [[ -n "$keystone" ]] && http_probe "$keystone" "Keystone" "true"
  [[ -n "$nova" ]] && http_probe "$nova" "Nova" "true"
  [[ -n "$neutron" ]] && http_probe "$neutron" "Neutron" "true"
  [[ -n "$glance" ]] && http_probe "$glance" "Glance" "true"
  [[ -n "$swift" ]] && http_probe "$swift" "Swift" "false"
}

check_fip_routing() {
  [[ -n "$OPENSTACK_FIP_PROBE_IP" ]] || return
  if command -v ip >/dev/null 2>&1; then
    local route_info
    if route_info="$(ip -4 route get "$OPENSTACK_FIP_PROBE_IP" 2>/dev/null)"; then
      if [[ "$route_info" == *"dev ${WG_INTERFACE}"* ]]; then
        pass "Floating IP route verified: ${OPENSTACK_FIP_PROBE_IP} routes via ${WG_INTERFACE} (${route_info//$'\n'/ })."
      else
        warn "Floating IP ${OPENSTACK_FIP_PROBE_IP} does not route via ${WG_INTERFACE}: ${route_info//$'\n'/ }"
      fi
    else
      fail "Unable to resolve kernel route to Floating IP ${OPENSTACK_FIP_PROBE_IP}."
    fi
  fi
  [[ -n "$OPENSTACK_FIP_PROBE_PORT" ]] && tcp_probe "$OPENSTACK_FIP_PROBE_IP" "$OPENSTACK_FIP_PROBE_PORT" "Target VM Floating IP"
}

main() {
  validate_all_inputs
  if [[ "$VALIDATE_ONLY" == "true" ]]; then
    printf '[verify-tunnel] Validation passed (--validate-only).\n'
    return 0
  fi
  printf '=== Cyber Range OpenStack Tunnel Verification ===\n'
  check_wireguard_interface
  check_tunnel_ping
  check_openstack_endpoints
  check_fip_routing
  printf '=== Summary: %d passed, %d warnings, %d failed ===\n' "$PASS_COUNT" "$WARN_COUNT" "$FAIL_COUNT"
  (( FAIL_COUNT == 0 ))
}

main "$@"
