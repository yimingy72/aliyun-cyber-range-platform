#!/usr/bin/env bash
set -euo pipefail

# Generate an offline internal Root CA + server certificate with DNS/IP SANs,
# or import a customer-provided internal CA / pre-issued server certificate.
# Private key files are always created with strict 0600 permissions.

SCRIPT_NAME=$(basename "$0")
SCRIPT_DIR=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
LOG_PREFIX="tls"
for _c in "${SCRIPT_DIR}/lib/common.sh" "${SCRIPT_DIR}/../lib/common.sh"; do
  [[ -r "$_c" ]] && { # shellcheck source=../lib/common.sh
    source "$_c"; break; }
done
declare -F log_info >/dev/null || { printf '[tls] ERROR: missing scripts/lib/common.sh\n' >&2; exit 1; }

OUTPUT_DIR="" PRIMARY_HOST="" SAN_RAW=""
CA_CN="Cyber Range Internal Root CA" ORG_NAME="Cyber Range Platform"
CA_DAYS=3650 SERVER_DAYS=825 CA_KEY_BITS=4096 SERVER_KEY_BITS=2048
IMPORT_CA_CERT="" IMPORT_CA_KEY="" IMPORT_SERVER_CERT="" IMPORT_SERVER_KEY=""
FORCE=0 DRY_RUN=0

usage() {
  cat <<EOF
Usage: ${SCRIPT_NAME} [OPTIONS]

Generate an internal Root CA and TLS server certificate (with DNS/IP SANs) for
air-gapped intranet deployments, or import customer-provided internal CA/server
certificates.

Required (for generate or CA-sign modes):
  --output-dir <dir>            Directory to write certificates (e.g. /data/cyber-range/tls)
  --host <host-or-ip>           Primary hostname or IP (added to CN and SAN automatically)

Optional:
  --san <list>                  Comma-separated SANs (bare hostnames/IPs auto-prefixed DNS:/IP:)
  --ca-cn <name>                Root CA Common Name (default: "${CA_CN}")
  --org <name>                  Certificate Organization (default: "${ORG_NAME}")
  --ca-days <days>              Root CA validity in days (default: ${CA_DAYS})
  --server-days <days>          Server cert validity in days (default: ${SERVER_DAYS})
  --ca-key-bits <bits>          Root CA RSA key size, >= 2048 (default: ${CA_KEY_BITS})
  --server-key-bits <bits>      Server RSA key size, >= 2048 (default: ${SERVER_KEY_BITS})

Import Customer Certificates:
  --import-ca-cert <path>       Existing customer internal CA certificate (PEM)
  --import-ca-key <path>        Existing customer internal CA key (PEM) to sign a new server cert
  --import-server-cert <path>   Pre-issued customer server certificate (PEM)
  --import-server-key <path>    Pre-issued customer server private key (PEM)

Control Flags:
  --force                       Overwrite existing certificates in --output-dir
  --dry-run                     Print plan without creating or modifying files
  -h, --help                    Show this help message
EOF
}

validate_no_openssl_injection() {
  local label="$1" val="$2"
  if [[ "$val" == *$'\n'* || "$val" == *$'\r'* ]]; then
    log_err "${label} must not contain newline characters."
    exit 2
  fi
  case "$val" in
    *'#'*|*'$'*|*'['*|*']'*)
      log_err "${label} contains forbidden OpenSSL config character (#, \$, [, or ]): ${val}"
      exit 2 ;;
  esac
}

is_ipv6() {
  local val="$1"
  case "$val" in *:*:*) ;; *) return 1 ;; esac
  [[ "$val" =~ ^[0-9A-Fa-f:.]+$ ]] || return 1
  if [[ "$val" == *.* ]]; then validate_ipv4 "${val##*:}" || return 1; fi
  return 0
}

is_valid_dns() {
  local val="$1" check="$1"
  [[ -n "$val" && ${#val} -le 253 ]] || return 1
  [[ "$val" =~ ^[0-9.]+$ ]] && return 1
  if [[ "$check" == "*."* ]]; then
    check="${check#\*.}"
    [[ "$check" == *.* ]] || return 1
  fi
  [[ "$check" =~ ^([A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)*[A-Za-z]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?$ ]]
}

normalize_san_entry() {
  local raw="$1" prefix="" value=""
  validate_no_openssl_injection "SAN entry" "$raw"
  raw=$(printf '%s' "$raw" | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//')
  [[ -n "$raw" ]] || return 0

  case "$raw" in
    DNS:*|dns:*) prefix="DNS"; value="${raw#*:}" ;;
    IP:*|ip:*)   prefix="IP"; value="${raw#*:}" ;;
    *:*)
      is_ipv6 "$raw" && { printf 'IP:%s\n' "$raw"; return 0; }
      log_err "Invalid SAN entry '${raw}'. Use DNS:<hostname> or IP:<ip> (ports are not valid in SANs)."
      exit 2 ;;
    *)
      if [[ "$raw" =~ ^[0-9.]+$ ]]; then
        validate_ipv4 "$raw" && { printf 'IP:%s\n' "$raw"; return 0; }
        log_err "Invalid IPv4 address in SAN/host (check octets and leading zeros): ${raw}"
        exit 2
      elif is_valid_dns "$raw"; then
        printf 'DNS:%s\n' "$raw"; return 0
      else
        log_err "Invalid hostname/IP in SAN/host: ${raw}"; exit 2
      fi ;;
  esac

  if [[ "$prefix" == "DNS" ]]; then
    is_valid_dns "$value" || { log_err "Invalid DNS SAN value: ${raw}"; exit 2; }
    printf 'DNS:%s\n' "$value"
  else
    validate_ipv4 "$value" || is_ipv6 "$value" || { log_err "Invalid IP SAN value: ${raw}"; exit 2; }
    printf 'IP:%s\n' "$value"
  fi
}

validate_positive_int() {
  [[ "$2" =~ ^[1-9][0-9]*$ ]] || { log_err "${1} must be a positive integer, got: ${2}"; exit 2; }
}

validate_key_bits() {
  validate_positive_int "$1" "$2"
  if (( 10#$2 < 2048 || 10#$2 > 8192 )); then
    log_err "${1} must be between 2048 and 8192 bits, got: ${2}"
    exit 2
  fi
}

concat_pem_chain() {
  local out="$3" part
  : > "$out"
  for part in "$1" "$2"; do
    cat "$part" >> "$out"
    if [[ -s "$part" ]] && [[ "$(tail -c 1 "$part" | wc -l | tr -d '[:space:]')" -eq 0 ]]; then
      printf '\n' >> "$out"
    fi
  done
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --output-dir)         require_opt_arg "$1" $#; OUTPUT_DIR="$2"; shift 2 ;;
    --host)               require_opt_arg "$1" $#; PRIMARY_HOST="$2"; shift 2 ;;
    --san)                require_opt_arg "$1" $#; SAN_RAW="$2"; shift 2 ;;
    --ca-cn)              require_opt_arg "$1" $#; CA_CN="$2"; shift 2 ;;
    --org)                require_opt_arg "$1" $#; ORG_NAME="$2"; shift 2 ;;
    --ca-days)            require_opt_arg "$1" $#; CA_DAYS="$2"; shift 2 ;;
    --server-days)        require_opt_arg "$1" $#; SERVER_DAYS="$2"; shift 2 ;;
    --ca-key-bits)        require_opt_arg "$1" $#; CA_KEY_BITS="$2"; shift 2 ;;
    --server-key-bits)    require_opt_arg "$1" $#; SERVER_KEY_BITS="$2"; shift 2 ;;
    --import-ca-cert)     require_opt_arg "$1" $#; IMPORT_CA_CERT="$2"; shift 2 ;;
    --import-ca-key)      require_opt_arg "$1" $#; IMPORT_CA_KEY="$2"; shift 2 ;;
    --import-server-cert) require_opt_arg "$1" $#; IMPORT_SERVER_CERT="$2"; shift 2 ;;
    --import-server-key)  require_opt_arg "$1" $#; IMPORT_SERVER_KEY="$2"; shift 2 ;;
    --force)              FORCE=1; shift ;;
    --dry-run)            DRY_RUN=1; shift ;;
    -h|--help)            usage; exit 0 ;;
    *)                    log_err "Unknown argument: $1"; usage >&2; exit 2 ;;
  esac
done

command -v openssl >/dev/null 2>&1 || die "openssl is required but not installed."
[[ -n "$OUTPUT_DIR" ]] || { log_err "--output-dir is required."; exit 2; }

validate_no_openssl_injection "--ca-cn" "$CA_CN"
validate_no_openssl_injection "--org" "$ORG_NAME"
[[ -n "$PRIMARY_HOST" ]] && validate_no_openssl_injection "--host" "$PRIMARY_HOST"
[[ -n "$SAN_RAW" ]] && validate_no_openssl_injection "--san" "$SAN_RAW"
validate_positive_int "--ca-days" "$CA_DAYS"
validate_positive_int "--server-days" "$SERVER_DAYS"
validate_key_bits "--ca-key-bits" "$CA_KEY_BITS"
validate_key_bits "--server-key-bits" "$SERVER_KEY_BITS"

MODE="generate-self-ca"
if [[ -n "$IMPORT_SERVER_CERT" || -n "$IMPORT_SERVER_KEY" ]]; then
  [[ -n "$IMPORT_SERVER_CERT" && -n "$IMPORT_SERVER_KEY" ]] || { log_err "Both --import-server-cert and --import-server-key are required when importing a server certificate."; exit 2; }
  MODE="import-server"
elif [[ -n "$IMPORT_CA_CERT" || -n "$IMPORT_CA_KEY" ]]; then
  [[ -n "$IMPORT_CA_CERT" && -n "$IMPORT_CA_KEY" ]] || { log_err "Both --import-ca-cert and --import-ca-key are required to sign using an existing customer CA."; exit 2; }
  MODE="import-ca-sign"
fi

if [[ "$MODE" != "import-server" && -z "$PRIMARY_HOST" && -z "$SAN_RAW" ]]; then
  log_err "--host or --san is required in ${MODE} mode."
  exit 2
fi

SAN_ITEMS=()
add_san_unique() {
  local item="$1" existing
  [[ -n "$item" ]] || return 0
  for existing in "${SAN_ITEMS[@]+"${SAN_ITEMS[@]}"}"; do [[ "$existing" == "$item" ]] && return 0; done
  SAN_ITEMS+=("$item")
}

if [[ -n "$PRIMARY_HOST" ]]; then
  norm_host=$(normalize_san_entry "$PRIMARY_HOST")
  add_san_unique "$norm_host"
  PRIMARY_HOST="${norm_host#DNS:}"; PRIMARY_HOST="${PRIMARY_HOST#IP:}"
fi
if [[ -n "$SAN_RAW" ]]; then
  IFS=',' read -r -a raw_san_parts <<< "$SAN_RAW"
  for part in "${raw_san_parts[@]}"; do
    norm=$(normalize_san_entry "$part")
    add_san_unique "$norm"
  done
fi

if [[ "$MODE" != "import-server" && ${#SAN_ITEMS[@]} -eq 0 ]]; then
  log_err "No valid SAN entries found."
  exit 2
fi
if [[ -z "$PRIMARY_HOST" && ${#SAN_ITEMS[@]} -gt 0 ]]; then
  PRIMARY_HOST="${SAN_ITEMS[0]#DNS:}"; PRIMARY_HOST="${PRIMARY_HOST#IP:}"
fi
SAN_JOINED=$(IFS=,; printf '%s' "${SAN_ITEMS[*]+"${SAN_ITEMS[*]}"}")

for pair in "IMPORT_CA_CERT:${IMPORT_CA_CERT}" "IMPORT_CA_KEY:${IMPORT_CA_KEY}" "IMPORT_SERVER_CERT:${IMPORT_SERVER_CERT}" "IMPORT_SERVER_KEY:${IMPORT_SERVER_KEY}"; do
  fpath="${pair#*:}"
  [[ -z "$fpath" || -r "$fpath" ]] || die "Cannot read file for ${pair%%:*}: ${fpath}"
done

if [[ "$DRY_RUN" -eq 1 ]]; then
  log_info "[dry-run] Mode: ${MODE}"
  log_info "[dry-run] Output directory: ${OUTPUT_DIR}"
  [[ -n "$PRIMARY_HOST" ]] && log_info "[dry-run] Primary host (CN): ${PRIMARY_HOST}"
  [[ -n "$SAN_JOINED" ]] && log_info "[dry-run] SubjectAltName: ${SAN_JOINED}"
  case "$MODE" in
    generate-self-ca)
      log_info "[dry-run] Would generate Root CA (${CA_CN}, ${CA_KEY_BITS}-bit RSA, ${CA_DAYS} days)"
      log_info "[dry-run] Would generate Server cert (${SERVER_KEY_BITS}-bit RSA, ${SERVER_DAYS} days)" ;;
    import-ca-sign)
      log_info "[dry-run] Would sign Server cert using CA cert=${IMPORT_CA_CERT}, key=${IMPORT_CA_KEY}" ;;
    import-server)
      log_info "[dry-run] Would import Server cert=${IMPORT_SERVER_CERT}, key=${IMPORT_SERVER_KEY}, ca=${IMPORT_CA_CERT:-<none>}" ;;
  esac
  log_info "[dry-run] Private keys would be locked to mode 0600."
  exit 0
fi

if [[ "$FORCE" -ne 1 ]] && [[ -e "${OUTPUT_DIR}/server.crt" || -e "${OUTPUT_DIR}/server.key" ]]; then
  die "Certificates already exist in ${OUTPUT_DIR}. Pass --force to overwrite."
fi

umask 077
mkdir -p "$OUTPUT_DIR"
chmod 0755 "$OUTPUT_DIR"

TMP_DIR=$(mktemp -d "${TMPDIR:-/tmp}/cyber-range-tls.XXXXXX")
cleanup() { rm -rf "$TMP_DIR"; }
trap cleanup EXIT HUP INT TERM

run_openssl() {
  local err_log="${TMP_DIR}/openssl.err"
  if ! openssl "$@" >/dev/null 2>"$err_log"; then
    log_err "openssl $1 failed:"
    cat "$err_log" >&2
    exit 1
  fi
}

verify_key_matches_cert() {
  local cert_file="$1" key_file="$2" err_log="${TMP_DIR}/openssl-verify.err" cert_pub key_pub
  cert_pub=$(openssl x509 -in "$cert_file" -pubkey -noout 2>"$err_log" | openssl dgst -sha256 | awk '{print $NF}') || {
    log_err "Invalid certificate PEM: ${cert_file}"; cat "$err_log" >&2; exit 1
  }
  key_pub=$(openssl pkey -in "$key_file" -pubout 2>"$err_log" | openssl dgst -sha256 | awk '{print $NF}') || {
    log_err "Invalid private key PEM: ${key_file}"; cat "$err_log" >&2; exit 1
  }
  [[ -n "$cert_pub" && "$cert_pub" == "$key_pub" ]] || die "Private key ${key_file} does not match certificate ${cert_file}."
}

install_server_outputs() {
  install -m 0644 "${TMP_DIR}/server.crt" "${OUTPUT_DIR}/server.crt"
  install -m 0600 "${TMP_DIR}/server.key" "${OUTPUT_DIR}/server.key"
  install -m 0644 "${TMP_DIR}/fullchain.pem" "${OUTPUT_DIR}/fullchain.pem"
}

if [[ "$MODE" == "import-server" ]]; then
  log_info "Importing customer-provided server certificate and private key..."
  cp "$IMPORT_SERVER_CERT" "${TMP_DIR}/server.crt"
  cp "$IMPORT_SERVER_KEY" "${TMP_DIR}/server.key"
  verify_key_matches_cert "${TMP_DIR}/server.crt" "${TMP_DIR}/server.key"
  if [[ -n "$IMPORT_CA_CERT" ]]; then
    cp "$IMPORT_CA_CERT" "${TMP_DIR}/ca.crt"
    run_openssl verify -CAfile "${TMP_DIR}/ca.crt" "${TMP_DIR}/server.crt"
    concat_pem_chain "${TMP_DIR}/server.crt" "${TMP_DIR}/ca.crt" "${TMP_DIR}/fullchain.pem"
    install -m 0644 "${TMP_DIR}/ca.crt" "${OUTPUT_DIR}/ca.crt"
  else
    cp "${TMP_DIR}/server.crt" "${TMP_DIR}/fullchain.pem"
  fi
  install_server_outputs
else
  if [[ "$MODE" == "generate-self-ca" ]]; then
    log_info "Generating internal Root CA (${CA_KEY_BITS}-bit RSA, ${CA_DAYS} days)..."
    cat > "${TMP_DIR}/ca.cnf" <<EOF
[req]
distinguished_name = req_dn
x509_extensions = v3_ca
prompt = no

[req_dn]
O = ${ORG_NAME}
CN = ${CA_CN}

[v3_ca]
basicConstraints = critical, CA:TRUE, pathlen:0
keyUsage = critical, keyCertSign, cRLSign
subjectKeyIdentifier = hash
authorityKeyIdentifier = keyid:always,issuer
EOF
    run_openssl genrsa -out "${TMP_DIR}/ca.key" "$CA_KEY_BITS"
    chmod 0600 "${TMP_DIR}/ca.key"
    run_openssl req -x509 -new -nodes -key "${TMP_DIR}/ca.key" -sha256 -days "$CA_DAYS" \
      -config "${TMP_DIR}/ca.cnf" -extensions v3_ca -out "${TMP_DIR}/ca.crt"
    CA_SIGN_CERT="${TMP_DIR}/ca.crt"
    CA_SIGN_KEY="${TMP_DIR}/ca.key"
    install -m 0644 "${TMP_DIR}/ca.crt" "${OUTPUT_DIR}/ca.crt"
    install -m 0600 "${TMP_DIR}/ca.key" "${OUTPUT_DIR}/ca.key"
  else
    log_info "Validating customer internal CA certificate and key..."
    verify_key_matches_cert "$IMPORT_CA_CERT" "$IMPORT_CA_KEY"
    CA_SIGN_CERT="$IMPORT_CA_CERT"
    CA_SIGN_KEY="$IMPORT_CA_KEY"
    install -m 0644 "$IMPORT_CA_CERT" "${OUTPUT_DIR}/ca.crt"
  fi

  log_info "Generating server certificate for CN=${PRIMARY_HOST} (SAN=${SAN_JOINED}, ${SERVER_DAYS} days)..."
  cat > "${TMP_DIR}/server.cnf" <<EOF
[req]
distinguished_name = req_dn
req_extensions = req_ext
prompt = no

[req_dn]
O = ${ORG_NAME}
CN = ${PRIMARY_HOST}

[req_ext]
basicConstraints = critical, CA:FALSE
keyUsage = critical, digitalSignature, keyEncipherment
extendedKeyUsage = serverAuth
subjectAltName = ${SAN_JOINED}

[v3_server]
basicConstraints = critical, CA:FALSE
keyUsage = critical, digitalSignature, keyEncipherment
extendedKeyUsage = serverAuth
subjectKeyIdentifier = hash
authorityKeyIdentifier = keyid,issuer
subjectAltName = ${SAN_JOINED}
EOF
  run_openssl genrsa -out "${TMP_DIR}/server.key" "$SERVER_KEY_BITS"
  chmod 0600 "${TMP_DIR}/server.key"
  run_openssl req -new -key "${TMP_DIR}/server.key" -config "${TMP_DIR}/server.cnf" -out "${TMP_DIR}/server.csr"
  run_openssl x509 -req -in "${TMP_DIR}/server.csr" -CA "$CA_SIGN_CERT" -CAkey "$CA_SIGN_KEY" \
    -CAcreateserial -CAserial "${TMP_DIR}/ca.srl" -out "${TMP_DIR}/server.crt" \
    -days "$SERVER_DAYS" -sha256 -extfile "${TMP_DIR}/server.cnf" -extensions v3_server

  verify_key_matches_cert "${TMP_DIR}/server.crt" "${TMP_DIR}/server.key"
  run_openssl verify -CAfile "${OUTPUT_DIR}/ca.crt" "${TMP_DIR}/server.crt"
  concat_pem_chain "${TMP_DIR}/server.crt" "${OUTPUT_DIR}/ca.crt" "${TMP_DIR}/fullchain.pem"
  install_server_outputs
fi

chmod 0600 "${OUTPUT_DIR}/server.key"
[[ -f "${OUTPUT_DIR}/ca.key" ]] && chmod 0600 "${OUTPUT_DIR}/ca.key"

{
  printf 'mode=%s\noutput_dir=%s\ngenerated_at=%s\n\n--- Server Certificate ---\n' \
    "$MODE" "$OUTPUT_DIR" "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  openssl x509 -in "${OUTPUT_DIR}/server.crt" -noout -subject -issuer -dates -fingerprint -sha256
  openssl x509 -in "${OUTPUT_DIR}/server.crt" -noout -ext subjectAltName 2>/dev/null || true
  if [[ -f "${OUTPUT_DIR}/ca.crt" ]]; then
    printf '\n--- Root CA Certificate ---\n'
    openssl x509 -in "${OUTPUT_DIR}/ca.crt" -noout -subject -dates -fingerprint -sha256
  fi
} > "${OUTPUT_DIR}/tls-summary.txt"
chmod 0644 "${OUTPUT_DIR}/tls-summary.txt"

log_info "TLS artifacts ready in ${OUTPUT_DIR}:"
log_info "  - server.crt    (0644)"
log_info "  - server.key    (0600)"
log_info "  - fullchain.pem (0644)"
if [[ -f "${OUTPUT_DIR}/ca.crt" ]]; then
  log_info "  - ca.crt        (0644) -> Distribute to browsers & container hosts (/etc/docker/certs.d)"
fi
if [[ -f "${OUTPUT_DIR}/ca.key" ]]; then
  log_info "  - ca.key        (0600) -> Keep offline / restrict access"
fi
