#!/usr/bin/env bash
set -euo pipefail

# ==============================================================================
# generate-internal-tls.sh
#
# Generate an offline internal Root CA + server certificate with DNS/IP SANs,
# or import a customer-provided internal CA / pre-issued server certificate for
# air-gapped OpenStack deployments (where Let's Encrypt is unreachable).
#
# Key files are always created with strict 0600 permissions.
# ==============================================================================

SCRIPT_NAME=$(basename "$0")

OUTPUT_DIR=""
PRIMARY_HOST=""
SAN_RAW=""
CA_CN="Cyber Range Internal Root CA"
ORG_NAME="Cyber Range Platform"
CA_DAYS=3650
SERVER_DAYS=825
CA_KEY_BITS=4096
SERVER_KEY_BITS=2048
IMPORT_CA_CERT=""
IMPORT_CA_KEY=""
IMPORT_SERVER_CERT=""
IMPORT_SERVER_KEY=""
FORCE=0
DRY_RUN=0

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
  --san <list>                  Comma-separated SANs, e.g.:
                                  "DNS:range.internal,IP:10.37.129.105"
                                Bare hostnames/IPs are auto-prefixed with DNS:/IP:.
  --ca-cn <name>                Root CA Common Name (default: "${CA_CN}")
  --org <name>                  Certificate Organization (default: "${ORG_NAME}")
  --ca-days <days>              Root CA validity in days (default: ${CA_DAYS})
  --server-days <days>          Server cert validity in days (default: ${SERVER_DAYS})
  --ca-key-bits <bits>          Root CA RSA key size (default: ${CA_KEY_BITS})
  --server-key-bits <bits>      Server RSA key size (default: ${SERVER_KEY_BITS})

Import Customer Certificates:
  --import-ca-cert <path>       Existing customer internal CA certificate (PEM)
  --import-ca-key <path>        Existing customer internal CA key (PEM) to sign a new server cert
  --import-server-cert <path>   Pre-issued customer server certificate (PEM)
  --import-server-key <path>    Pre-issued customer server private key (PEM)

Control Flags:
  --force                       Overwrite existing certificates in --output-dir
  --dry-run                     Print plan without creating or modifying files
  -h, --help                    Show this help message

Examples:
  # 1. Generate new self-signed internal Root CA + server cert with DNS & IP SAN
  ${SCRIPT_NAME} \\
    --output-dir /data/cyber-range/tls \\
    --host range.internal \\
    --san "DNS:range.internal,IP:10.37.129.105"

  # 2. Sign server cert with customer's existing internal CA
  ${SCRIPT_NAME} \\
    --output-dir /data/cyber-range/tls \\
    --host range.internal \\
    --san "DNS:range.internal,IP:10.37.129.105" \\
    --import-ca-cert /etc/pki/org-ca.crt \\
    --import-ca-key /etc/pki/org-ca.key

  # 3. Import pre-issued customer server cert + key + CA chain
  ${SCRIPT_NAME} \\
    --output-dir /data/cyber-range/tls \\
    --import-server-cert /tmp/server.crt \\
    --import-server-key /tmp/server.key \\
    --import-ca-cert /tmp/org-ca.crt
EOF
}

log_info() {
  printf '[tls] %s\n' "$*"
}

log_err() {
  printf '[tls] ERROR: %s\n' "$*" >&2
}

is_ipv4() {
  local val="$1"
  [[ "$val" =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}$ ]] || return 1
  local IFS='.'
  # shellcheck disable=SC2206
  local octets=($val)
  local o
  for o in "${octets[@]}"; do
    if (( o < 0 || o > 255 )); then
      return 1
    fi
  done
  return 0
}

is_ipv6() {
  local val="$1"
  [[ "$val" == *:* ]] && [[ "$val" =~ ^[0-9A-Fa-f:.]+$ ]]
}

normalize_san_entry() {
  local raw="$1"
  # Trim leading/trailing whitespace
  raw=$(printf '%s' "$raw" | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//')
  [ -n "$raw" ] || return 0
  case "$raw" in
    DNS:*|IP:*)
      printf '%s\n' "$raw"
      ;;
    dns:*)
      printf 'DNS:%s\n' "${raw#dns:}"
      ;;
    ip:*)
      printf 'IP:%s\n' "${raw#ip:}"
      ;;
    *)
      if is_ipv4 "$raw" || is_ipv6 "$raw"; then
        printf 'IP:%s\n' "$raw"
      else
        printf 'DNS:%s\n' "$raw"
      fi
      ;;
  esac
}

validate_positive_int() {
  local name="$1"
  local value="$2"
  if ! [[ "$value" =~ ^[1-9][0-9]*$ ]]; then
    log_err "${name} must be a positive integer, got: ${value}"
    exit 2
  fi
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --output-dir)
      OUTPUT_DIR="${2:-}"
      shift 2
      ;;
    --host)
      PRIMARY_HOST="${2:-}"
      shift 2
      ;;
    --san)
      SAN_RAW="${2:-}"
      shift 2
      ;;
    --ca-cn)
      CA_CN="${2:-}"
      shift 2
      ;;
    --org)
      ORG_NAME="${2:-}"
      shift 2
      ;;
    --ca-days)
      CA_DAYS="${2:-}"
      shift 2
      ;;
    --server-days)
      SERVER_DAYS="${2:-}"
      shift 2
      ;;
    --ca-key-bits)
      CA_KEY_BITS="${2:-}"
      shift 2
      ;;
    --server-key-bits)
      SERVER_KEY_BITS="${2:-}"
      shift 2
      ;;
    --import-ca-cert)
      IMPORT_CA_CERT="${2:-}"
      shift 2
      ;;
    --import-ca-key)
      IMPORT_CA_KEY="${2:-}"
      shift 2
      ;;
    --import-server-cert)
      IMPORT_SERVER_CERT="${2:-}"
      shift 2
      ;;
    --import-server-key)
      IMPORT_SERVER_KEY="${2:-}"
      shift 2
      ;;
    --force)
      FORCE=1
      shift
      ;;
    --dry-run)
      DRY_RUN=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      log_err "Unknown argument: $1"
      usage >&2
      exit 2
      ;;
  esac
done

if ! command -v openssl >/dev/null 2>&1; then
  log_err "openssl is required but not installed."
  exit 1
fi

if [[ -z "$OUTPUT_DIR" ]]; then
  log_err "--output-dir is required."
  exit 2
fi

validate_positive_int "--ca-days" "$CA_DAYS"
validate_positive_int "--server-days" "$SERVER_DAYS"
validate_positive_int "--ca-key-bits" "$CA_KEY_BITS"
validate_positive_int "--server-key-bits" "$SERVER_KEY_BITS"

# Determine operating mode
MODE="generate-self-ca"
if [[ -n "$IMPORT_SERVER_CERT" || -n "$IMPORT_SERVER_KEY" ]]; then
  if [[ -z "$IMPORT_SERVER_CERT" || -z "$IMPORT_SERVER_KEY" ]]; then
    log_err "Both --import-server-cert and --import-server-key are required when importing a server certificate."
    exit 2
  fi
  MODE="import-server"
elif [[ -n "$IMPORT_CA_CERT" || -n "$IMPORT_CA_KEY" ]]; then
  if [[ -z "$IMPORT_CA_CERT" || -z "$IMPORT_CA_KEY" ]]; then
    log_err "Both --import-ca-cert and --import-ca-key are required to sign using an existing customer CA."
    exit 2
  fi
  MODE="import-ca-sign"
fi

if [[ "$MODE" != "import-server" ]]; then
  if [[ -z "$PRIMARY_HOST" && -z "$SAN_RAW" ]]; then
    log_err "--host or --san is required in ${MODE} mode."
    exit 2
  fi
fi

# Build deduplicated SAN list
SAN_ITEMS=()
add_san_unique() {
  local item="$1"
  [ -n "$item" ] || return 0
  local existing
  for existing in "${SAN_ITEMS[@]+"${SAN_ITEMS[@]}"}"; do
    if [[ "$existing" == "$item" ]]; then
      return 0
    fi
  done
  SAN_ITEMS+=("$item")
}

if [[ -n "$PRIMARY_HOST" ]]; then
  add_san_unique "$(normalize_san_entry "$PRIMARY_HOST")"
fi

if [[ -n "$SAN_RAW" ]]; then
  IFS=',' read -r -a raw_san_parts <<< "$SAN_RAW"
  for part in "${raw_san_parts[@]}"; do
    norm=$(normalize_san_entry "$part")
    if [[ -n "$norm" ]]; then
      add_san_unique "$norm"
    fi
  done
fi

if [[ -z "$PRIMARY_HOST" && ${#SAN_ITEMS[@]} -gt 0 ]]; then
  PRIMARY_HOST="${SAN_ITEMS[0]#DNS:}"
  PRIMARY_HOST="${PRIMARY_HOST#IP:}"
fi

SAN_JOINED=""
for item in "${SAN_ITEMS[@]+"${SAN_ITEMS[@]}"}"; do
  if [[ -z "$SAN_JOINED" ]]; then
    SAN_JOINED="$item"
  else
    SAN_JOINED="${SAN_JOINED},${item}"
  fi
done

# Validate input files when importing
for pair in \
  "IMPORT_CA_CERT:${IMPORT_CA_CERT}" \
  "IMPORT_CA_KEY:${IMPORT_CA_KEY}" \
  "IMPORT_SERVER_CERT:${IMPORT_SERVER_CERT}" \
  "IMPORT_SERVER_KEY:${IMPORT_SERVER_KEY}"; do
  label="${pair%%:*}"
  fpath="${pair#*:}"
  if [[ -n "$fpath" && ! -r "$fpath" ]]; then
    log_err "Cannot read file for ${label}: ${fpath}"
    exit 1
  fi
done

if [[ "$DRY_RUN" -eq 1 ]]; then
  log_info "[dry-run] Mode: ${MODE}"
  log_info "[dry-run] Output directory: ${OUTPUT_DIR}"
  if [[ -n "$PRIMARY_HOST" ]]; then
    log_info "[dry-run] Primary host (CN): ${PRIMARY_HOST}"
  fi
  if [[ -n "$SAN_JOINED" ]]; then
    log_info "[dry-run] SubjectAltName: ${SAN_JOINED}"
  fi
  if [[ "$MODE" == "generate-self-ca" ]]; then
    log_info "[dry-run] Would generate Root CA (${CA_CN}, ${CA_KEY_BITS}-bit RSA, ${CA_DAYS} days)"
    log_info "[dry-run] Would generate Server cert (${SERVER_KEY_BITS}-bit RSA, ${SERVER_DAYS} days)"
  elif [[ "$MODE" == "import-ca-sign" ]]; then
    log_info "[dry-run] Would sign Server cert using CA cert=${IMPORT_CA_CERT}, key=${IMPORT_CA_KEY}"
  else
    log_info "[dry-run] Would import Server cert=${IMPORT_SERVER_CERT}, key=${IMPORT_SERVER_KEY}, ca=${IMPORT_CA_CERT:-<none>}"
  fi
  log_info "[dry-run] Private keys would be locked to mode 0600."
  exit 0
fi

# Prevent accidental overwrite unless --force
if [[ "$FORCE" -ne 1 ]]; then
  if [[ -e "${OUTPUT_DIR}/server.crt" || -e "${OUTPUT_DIR}/server.key" ]]; then
    log_err "Certificates already exist in ${OUTPUT_DIR}. Pass --force to overwrite."
    exit 1
  fi
fi

umask 077
mkdir -p "$OUTPUT_DIR"
chmod 0755 "$OUTPUT_DIR"

TMP_DIR=$(mktemp -d "${TMPDIR:-/tmp}/cyber-range-tls.XXXXXX")
cleanup() {
  rm -rf "$TMP_DIR"
}
trap cleanup EXIT HUP INT TERM

verify_key_matches_cert() {
  local cert_file="$1"
  local key_file="$2"
  local cert_pub key_pub
  cert_pub=$(openssl x509 -in "$cert_file" -pubkey -noout | openssl dgst -sha256 | awk '{print $NF}')
  key_pub=$(openssl pkey -in "$key_file" -pubout 2>/dev/null | openssl dgst -sha256 | awk '{print $NF}')
  if [[ -z "$cert_pub" || "$cert_pub" != "$key_pub" ]]; then
    log_err "Private key ${key_file} does not match certificate ${cert_file}."
    exit 1
  fi
}

write_openssl_server_ext() {
  local ext_file="$1"
  cat > "$ext_file" <<EOF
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
}

write_openssl_ca_conf() {
  local conf_file="$1"
  cat > "$conf_file" <<EOF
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
}

if [[ "$MODE" == "import-server" ]]; then
  log_info "Importing customer-provided server certificate and private key..."
  cp "$IMPORT_SERVER_CERT" "${TMP_DIR}/server.crt"
  cp "$IMPORT_SERVER_KEY" "${TMP_DIR}/server.key"
  verify_key_matches_cert "${TMP_DIR}/server.crt" "${TMP_DIR}/server.key"

  if [[ -n "$IMPORT_CA_CERT" ]]; then
    cp "$IMPORT_CA_CERT" "${TMP_DIR}/ca.crt"
    openssl verify -CAfile "${TMP_DIR}/ca.crt" "${TMP_DIR}/server.crt" >/dev/null
    cat "${TMP_DIR}/server.crt" "${TMP_DIR}/ca.crt" > "${TMP_DIR}/fullchain.pem"
    install -m 0644 "${TMP_DIR}/ca.crt" "${OUTPUT_DIR}/ca.crt"
  else
    cp "${TMP_DIR}/server.crt" "${TMP_DIR}/fullchain.pem"
  fi

  install -m 0644 "${TMP_DIR}/server.crt" "${OUTPUT_DIR}/server.crt"
  install -m 0600 "${TMP_DIR}/server.key" "${OUTPUT_DIR}/server.key"
  install -m 0644 "${TMP_DIR}/fullchain.pem" "${OUTPUT_DIR}/fullchain.pem"
else
  CA_SIGN_CERT=""
  CA_SIGN_KEY=""

  if [[ "$MODE" == "generate-self-ca" ]]; then
    log_info "Generating internal Root CA (${CA_KEY_BITS}-bit RSA, ${CA_DAYS} days)..."
    write_openssl_ca_conf "${TMP_DIR}/ca.cnf"
    openssl genrsa -out "${TMP_DIR}/ca.key" "$CA_KEY_BITS" >/dev/null 2>&1
    chmod 0600 "${TMP_DIR}/ca.key"
    openssl req -x509 -new -nodes \
      -key "${TMP_DIR}/ca.key" \
      -sha256 \
      -days "$CA_DAYS" \
      -config "${TMP_DIR}/ca.cnf" \
      -extensions v3_ca \
      -out "${TMP_DIR}/ca.crt"
    CA_SIGN_CERT="${TMP_DIR}/ca.crt"
    CA_SIGN_KEY="${TMP_DIR}/ca.key"
    install -m 0644 "${TMP_DIR}/ca.crt" "${OUTPUT_DIR}/ca.crt"
    install -m 0600 "${TMP_DIR}/ca.key" "${OUTPUT_DIR}/ca.key"
  else
    log_info "Validating customer internal CA certificate and key..."
    verify_key_matches_cert "$IMPORT_CA_CERT" "$IMPORT_CA_KEY"
    CA_SIGN_CERT="$IMPORT_CA_CERT"
    CA_SIGN_KEY="$IMPORT_CA_KEY"
    # Copy only the public CA cert into OUTPUT_DIR; keep customer CA private key in place.
    install -m 0644 "$IMPORT_CA_CERT" "${OUTPUT_DIR}/ca.crt"
  fi

  log_info "Generating server certificate for CN=${PRIMARY_HOST} (SAN=${SAN_JOINED}, ${SERVER_DAYS} days)..."
  write_openssl_server_ext "${TMP_DIR}/server.cnf"
  openssl genrsa -out "${TMP_DIR}/server.key" "$SERVER_KEY_BITS" >/dev/null 2>&1
  chmod 0600 "${TMP_DIR}/server.key"

  openssl req -new \
    -key "${TMP_DIR}/server.key" \
    -config "${TMP_DIR}/server.cnf" \
    -out "${TMP_DIR}/server.csr"

  openssl x509 -req \
    -in "${TMP_DIR}/server.csr" \
    -CA "$CA_SIGN_CERT" \
    -CAkey "$CA_SIGN_KEY" \
    -CAcreateserial \
    -CAserial "${TMP_DIR}/ca.srl" \
    -out "${TMP_DIR}/server.crt" \
    -days "$SERVER_DAYS" \
    -sha256 \
    -extfile "${TMP_DIR}/server.cnf" \
    -extensions v3_server >/dev/null 2>&1

  verify_key_matches_cert "${TMP_DIR}/server.crt" "${TMP_DIR}/server.key"
  openssl verify -CAfile "${OUTPUT_DIR}/ca.crt" "${TMP_DIR}/server.crt" >/dev/null

  cat "${TMP_DIR}/server.crt" "${OUTPUT_DIR}/ca.crt" > "${TMP_DIR}/fullchain.pem"
  install -m 0644 "${TMP_DIR}/server.crt" "${OUTPUT_DIR}/server.crt"
  install -m 0600 "${TMP_DIR}/server.key" "${OUTPUT_DIR}/server.key"
  install -m 0644 "${TMP_DIR}/fullchain.pem" "${OUTPUT_DIR}/fullchain.pem"
fi

# Double-check private key permissions are strictly 0600
chmod 0600 "${OUTPUT_DIR}/server.key"
if [[ -f "${OUTPUT_DIR}/ca.key" ]]; then
  chmod 0600 "${OUTPUT_DIR}/ca.key"
fi

# Write human-readable certificate summary
{
  printf 'mode=%s\n' "$MODE"
  printf 'output_dir=%s\n' "$OUTPUT_DIR"
  printf 'generated_at=%s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  printf '\n--- Server Certificate ---\n'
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
