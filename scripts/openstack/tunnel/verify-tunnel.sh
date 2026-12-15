#!/usr/bin/env bash
# End-to-end verification script for the Cyber Range <-> Remote OpenStack WireGuard tunnel.
# Checks:
#   1. WireGuard interface & latest handshake recency
#   2. Tunnel peer ICMP latency
#   3. OpenStack Keystone / Nova / Neutron / Glance / optional Swift connectivity
#   4. Kernel route to the OpenStack Floating IP subnet (e.g. 10.37.129.0/24) and optional target TCP probe
#
# Usage:
#   OPENSTACK_CONTROLLER_IP=192.168.100.10 \
#   OPENSTACK_FIP_PROBE_IP=10.37.129.10 \
#   bash scripts/openstack/tunnel/verify-tunnel.sh
#
#   # Dry-run input validation only:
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
for arg in "$@"; do
  if [[ "$arg" == "--validate-only" ]]; then
    VALIDATE_ONLY="true"
  fi
done

PASS_COUNT=0
FAIL_COUNT=0
WARN_COUNT=0

die() {
  printf '[verify-tunnel] ERROR: %s\n' "$*" >&2
  exit 1
}

pass() {
  PASS_COUNT=$((PASS_COUNT + 1))
  printf '[PASS] %s\n' "$*"
}

fail() {
  FAIL_COUNT=$((FAIL_COUNT + 1))
  printf '[FAIL] %s\n' "$*" >&2
}

warn() {
  WARN_COUNT=$((WARN_COUNT + 1))
  printf '[WARN] %s\n' "$*"
}

assert_no_control_chars() {
  local name="$1"
  local value="$2"
  if [[ "$value" == *$'\n'* || "$value" == *$'\r'* || "$value" == *$'\t'* ]]; then
    die "Invalid ${name}: control characters or newlines are forbidden."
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

validate_host() {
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

validate_port() {
  local name="$1"
  local port="$2"
  assert_no_control_chars "$name" "$port"
  if [[ ! "$port" =~ ^[1-9][0-9]{0,4}$ ]] || (( port < 1 || port > 65535 )); then
    die "Invalid ${name}: must be an integer between 1 and 65535."
  fi
}

validate_url() {
  local name="$1"
  local url="$2"
  assert_no_control_chars "$name" "$url"
  if [[ ! "$url" =~ ^https?://[A-Za-z0-9._:/-]+$ ]]; then
    die "Invalid ${name}: must be an http(s) URL without whitespace or shell metacharacters."
  fi
}

validate_all_inputs() {
  assert_no_control_chars "WG_INTERFACE" "$WG_INTERFACE"
  if [[ ! "$WG_INTERFACE" =~ ^[a-zA-Z0-9][a-zA-Z0-9_-]{0,14}$ ]]; then
    die "Invalid WG_INTERFACE: ${WG_INTERFACE}"
  fi
  validate_ipv4 "PEER_TUNNEL_IP" "$PEER_TUNNEL_IP"
  [[ -n "$OPENSTACK_CONTROLLER_IP" ]] && validate_ipv4 "OPENSTACK_CONTROLLER_IP" "$OPENSTACK_CONTROLLER_IP"
  [[ -n "$OPENSTACK_FIP_PROBE_IP" ]] && validate_ipv4 "OPENSTACK_FIP_PROBE_IP" "$OPENSTACK_FIP_PROBE_IP"
  [[ -n "$OPENSTACK_FIP_PROBE_PORT" ]] && validate_port "OPENSTACK_FIP_PROBE_PORT" "$OPENSTACK_FIP_PROBE_PORT"
  [[ -n "$KEYSTONE_URL" ]] && validate_url "KEYSTONE_URL" "$KEYSTONE_URL"
  [[ -n "$NOVA_URL" ]] && validate_url "NOVA_URL" "$NOVA_URL"
  [[ -n "$NEUTRON_URL" ]] && validate_url "NEUTRON_URL" "$NEUTRON_URL"
  [[ -n "$GLANCE_URL" ]] && validate_url "GLANCE_URL" "$GLANCE_URL"
  [[ -n "$SWIFT_URL" ]] && validate_url "SWIFT_URL" "$SWIFT_URL"
  if [[ ! "$CONNECT_TIMEOUT_SEC" =~ ^[1-9][0-9]?$ ]] || (( CONNECT_TIMEOUT_SEC < 1 || CONNECT_TIMEOUT_SEC > 60 )); then
    die "CONNECT_TIMEOUT_SEC must be between 1 and 60."
  fi
  if [[ ! "$MAX_HANDSHAKE_AGE_SEC" =~ ^[1-9][0-9]{0,4}$ ]] || (( MAX_HANDSHAKE_AGE_SEC < 1 || MAX_HANDSHAKE_AGE_SEC > 86400 )); then
    die "MAX_HANDSHAKE_AGE_SEC must be between 1 and 86400."
  fi
}

tcp_probe() {
  local host="$1"
  local port="$2"
  local label="$3"
  validate_host "tcp_probe host" "$host"
  validate_port "tcp_probe port" "$port"
  if command -v timeout >/dev/null 2>&1; then
    # Pass validated host and port as positional parameters to eliminate command injection.
    if timeout "$CONNECT_TIMEOUT_SEC" bash -c 'exec 3<>"/dev/tcp/$1/$2"' _ "$host" "$port" 2>/dev/null; then
      pass "${label} TCP reachable (${host}:${port})"
      return 0
    fi
  elif command -v nc >/dev/null 2>&1; then
    if nc -z -w "$CONNECT_TIMEOUT_SEC" "$host" "$port" >/dev/null 2>&1; then
      pass "${label} TCP reachable (${host}:${port})"
      return 0
    fi
  fi
  fail "${label} TCP unreachable (${host}:${port})"
  return 1
}

http_probe() {
  local url="$1"
  local label="$2"
  local required="${3:-true}"
  if ! command -v curl >/dev/null 2>&1; then
    warn "curl not installed; skipping HTTP check for ${label} (${url})"
    return 0
  fi
  local code
  code="$(curl -skS -o /dev/null -w '%{http_code}' --connect-timeout "$CONNECT_TIMEOUT_SEC" --max-time "$((CONNECT_TIMEOUT_SEC + 2))" "$url" || printf '000')"
  if [[ "$code" != "000" ]]; then
    pass "${label} responded HTTP ${code} (${url})"
  elif [[ "$required" == "true" ]]; then
    fail "${label} unreachable (${url})"
  else
    warn "${label} optional endpoint unreachable (${url})"
  fi
}

check_wireguard_interface() {
  if ! command -v wg >/dev/null 2>&1; then
    warn "wg command not found on this host; skipping local WireGuard interface inspection."
    return
  fi
  if ! wg show "$WG_INTERFACE" >/dev/null 2>&1; then
    fail "WireGuard interface '${WG_INTERFACE}' is not active (try: sudo wg-quick up ${WG_INTERFACE})."
    return
  fi
  pass "WireGuard interface '${WG_INTERFACE}' is active."

  local now latest_hs age
  now="$(date +%s)"
  latest_hs="$(wg show "$WG_INTERFACE" latest-handshakes | awk 'NF>=2 {print $2}' | sort -nr | head -n 1 || true)"
  if [[ -z "$latest_hs" || "$latest_hs" == "0" ]]; then
    fail "WireGuard '${WG_INTERFACE}' has no completed peer handshake yet."
  else
    age=$((now - latest_hs))
    if (( age <= MAX_HANDSHAKE_AGE_SEC )); then
      pass "WireGuard latest handshake ${age}s ago (threshold <= ${MAX_HANDSHAKE_AGE_SEC}s)."
    else
      warn "WireGuard latest handshake is stale (${age}s ago > ${MAX_HANDSHAKE_AGE_SEC}s)."
    fi
  fi
}

check_tunnel_ping() {
  if ! command -v ping >/dev/null 2>&1; then
    warn "ping command not found; skipping latency probe."
    return
  fi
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
    warn "OPENSTACK_CONTROLLER_IP / KEYSTONE_URL not set; skipping OpenStack API endpoint checks."
    return
  fi

  [[ -n "$keystone" ]] && http_probe "$keystone" "Keystone" "true"
  [[ -n "$nova" ]] && http_probe "$nova" "Nova" "true"
  [[ -n "$neutron" ]] && http_probe "$neutron" "Neutron" "true"
  [[ -n "$glance" ]] && http_probe "$glance" "Glance" "true"
  [[ -n "$swift" ]] && http_probe "$swift" "Swift" "false"
}

check_fip_routing() {
  if [[ -z "$OPENSTACK_FIP_PROBE_IP" ]]; then
    return
  fi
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

  if [[ -n "$OPENSTACK_FIP_PROBE_PORT" ]]; then
    tcp_probe "$OPENSTACK_FIP_PROBE_IP" "$OPENSTACK_FIP_PROBE_PORT" "Target VM Floating IP"
  fi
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
  if (( FAIL_COUNT > 0 )); then
    exit 1
  fi
}

main "$@"
