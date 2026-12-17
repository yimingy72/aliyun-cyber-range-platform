#!/usr/bin/env bash
# =============================================================================
# OpenStack Stock Image Migration Tool (VM Images -> Glance/Swift SLO,
# ACR / MoGong Container Images -> Built-in Private OCI Registry)
#
# Automatically creates / updates `image-mapping.json` consumed by:
#   scripts/openstack/migrate-workspace-data.mjs
#
# Security guarantees:
#   - Credentials are ONLY read from environment variables (never CLI flags).
#   - Auth files / curl configs (including signed URLs) are created with chmod
#     0600 inside a temporary work directory and deleted unconditionally via
#     `trap cleanup EXIT INT TERM`.
#   - Logs are written exclusively to stderr so command substitutions never
#     pollute image-mapping.json.
#   - Credentials & presigned query tokens are NEVER logged or written to
#     image-mapping.json.
# =============================================================================

set -euo pipefail

VM_MANIFEST=""
CONTAINER_MANIFEST=""
MAPPING_FILE="./image-mapping.json"
VM_UPLOAD_MODE="platform-api"
API_BASE_URL="${PLATFORM_API_BASE_URL:-}"
CLOUD_WORKSPACE_ID="${OPENSTACK_CLOUD_WORKSPACE_ID:-}"
CLOUD_CONTEXT_ID="${OPENSTACK_CLOUD_CONTEXT_ID:-}"
UPLOAD_STRATEGY="auto"
SEGMENT_SIZE_BYTES="${OPENSTACK_SLO_SEGMENT_SIZE_BYTES:-134217728}"
TARGET_REGISTRY="${OPENSTACK_REGISTRY_HOST:-}"
TARGET_REGISTRY_URL="${OPENSTACK_REGISTRY_URL:-}"
DEST_CERT_DIR="${OPENSTACK_REGISTRY_CERT_DIR:-}"
CONTAINER_TOOL="auto"
SYNC_CONTAINER_REGISTRY="0"
CONVERT_TO_QCOW2="1"
FORCE="0"
DRY_RUN="0"
POLL_INTERVAL_SEC="5"
POLL_TIMEOUT_SEC="3600"
WORK_DIR_OVERRIDE=""

usage() {
  cat <<'EOF'
Usage: migrate-images-to-openstack.sh [options]

Image Manifests & Output:
  --vm-manifest <file.json|csv>          VM image manifest (Alibaba custom / MoGong exported images)
  --container-manifest <file.json|csv>   Container image manifest (Alibaba ACR / MoGong container images)
  --mapping-file <path>                  Output/resume image-mapping.json (default: ./image-mapping.json)

VM Upload Options:
  --vm-upload-mode <platform-api|glance-cli>  Upload via platform /admin/image-imports API or openstack CLI (default: platform-api)
  --api-base-url <url>                   Platform API base URL (or env PLATFORM_API_BASE_URL)
  --cloud-workspace-id <id>              Target OpenStack CloudWorkspace ID sent via X-Cloud-Workspace-Id (or env OPENSTACK_CLOUD_WORKSPACE_ID)
  --cloud-context-id <id>                Target OpenStack CloudAccountContext ID (optional)
  --upload-strategy <auto|swift_slo|stream>  Platform API upload strategy (default: auto)
  --segment-size-bytes <bytes>           Swift SLO segment size in bytes (default: 134217728 = 128 MiB)
  --no-convert                           Skip automatic qemu-img convert to qcow2
  --poll-interval <sec>                  Status poll interval for platform API import (default: 5)
  --poll-timeout <sec>                   Status poll timeout in seconds (default: 3600)

Container Migration Options:
  --target-registry <host[:port]>        Target built-in OCI Registry host (e.g. registry.internal:5000)
  --target-registry-url <http(s)://...>  Target Registry URL for platform sync API (optional)
  --dest-cert-dir <dir>                  CA certificate directory for skopeo --dest-cert-dir
  --container-tool <auto|skopeo|docker>  Container transfer tool (default: auto; prefers skopeo)
  --sync-container-registry              Call POST /admin/openstack/container-images/sync after pushing

Control Options:
  --dry-run                              Validate manifests, check resumable skips & print full plan without uploading/mutating
  --force                                Re-migrate images even if already present in --mapping-file
  --work-dir <dir>                       Custom temporary workspace parent directory
  -h, --help                             Show this help

Credentials (environment variables ONLY; never pass secrets on CLI):
  PLATFORM_API_TOKEN                     Bearer token for platform API (Authorization: Bearer)
  SOURCE_IMAGE_BEARER_TOKEN              Optional Bearer token for authenticated sourceUrl downloads
  SOURCE_REGISTRY_USERNAME / PASSWORD    Source ACR / MoGong registry credentials
  TARGET_REGISTRY_USERNAME / PASSWORD    Target built-in OCI registry credentials
  OS_AUTH_URL / OS_USERNAME / OS_PASSWORD / OS_PROJECT_NAME (when using --vm-upload-mode glance-cli)
EOF
}

while [ $# -gt 0 ]; do
  case "$1" in
    --vm-manifest)
      VM_MANIFEST="${2:-}"
      shift 2
      ;;
    --container-manifest)
      CONTAINER_MANIFEST="${2:-}"
      shift 2
      ;;
    --mapping-file)
      MAPPING_FILE="${2:-}"
      shift 2
      ;;
    --vm-upload-mode)
      VM_UPLOAD_MODE="${2:-}"
      shift 2
      ;;
    --api-base-url)
      API_BASE_URL="${2:-}"
      shift 2
      ;;
    --cloud-workspace-id)
      CLOUD_WORKSPACE_ID="${2:-}"
      shift 2
      ;;
    --cloud-context-id)
      CLOUD_CONTEXT_ID="${2:-}"
      shift 2
      ;;
    --upload-strategy)
      UPLOAD_STRATEGY="${2:-}"
      shift 2
      ;;
    --segment-size-bytes)
      SEGMENT_SIZE_BYTES="${2:-}"
      shift 2
      ;;
    --target-registry)
      TARGET_REGISTRY="${2:-}"
      shift 2
      ;;
    --target-registry-url)
      TARGET_REGISTRY_URL="${2:-}"
      shift 2
      ;;
    --dest-cert-dir)
      DEST_CERT_DIR="${2:-}"
      shift 2
      ;;
    --container-tool)
      CONTAINER_TOOL="${2:-}"
      shift 2
      ;;
    --sync-container-registry)
      SYNC_CONTAINER_REGISTRY="1"
      shift
      ;;
    --no-convert)
      CONVERT_TO_QCOW2="0"
      shift
      ;;
    --poll-interval)
      POLL_INTERVAL_SEC="${2:-}"
      shift 2
      ;;
    --poll-timeout)
      POLL_TIMEOUT_SEC="${2:-}"
      shift 2
      ;;
    --force)
      FORCE="1"
      shift
      ;;
    --dry-run)
      DRY_RUN="1"
      shift
      ;;
    --work-dir)
      WORK_DIR_OVERRIDE="${2:-}"
      shift 2
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Error: unknown option: $1" >&2
      usage >&2
      exit 1
      ;;
  esac
done

if [ -z "$VM_MANIFEST" ] && [ -z "$CONTAINER_MANIFEST" ]; then
  echo "Error: at least one of --vm-manifest or --container-manifest is required." >&2
  usage >&2
  exit 1
fi

if [ "$VM_UPLOAD_MODE" != "platform-api" ] && [ "$VM_UPLOAD_MODE" != "glance-cli" ]; then
  echo "Error: --vm-upload-mode must be 'platform-api' or 'glance-cli'." >&2
  exit 1
fi

if [ "$UPLOAD_STRATEGY" != "auto" ] && [ "$UPLOAD_STRATEGY" != "swift_slo" ] && [ "$UPLOAD_STRATEGY" != "stream" ]; then
  echo "Error: --upload-strategy must be 'auto', 'swift_slo', or 'stream'." >&2
  exit 1
fi

if [ "$CONTAINER_TOOL" != "auto" ] && [ "$CONTAINER_TOOL" != "skopeo" ] && [ "$CONTAINER_TOOL" != "docker" ]; then
  echo "Error: --container-tool must be 'auto', 'skopeo', or 'docker'." >&2
  exit 1
fi

if ! command -v node >/dev/null 2>&1; then
  echo "Error: 'node' is required for manifest parsing and atomic image-mapping.json updates." >&2
  exit 1
fi

if [ -n "$WORK_DIR_OVERRIDE" ]; then
  mkdir -p "$WORK_DIR_OVERRIDE"
  WORK_DIR="$(mktemp -d "${WORK_DIR_OVERRIDE%/}/openstack-img-mig.XXXXXX")"
else
  WORK_DIR="$(mktemp -d)"
fi
chmod 0700 "$WORK_DIR"

cleanup() {
  rm -rf "$WORK_DIR"
}
trap cleanup EXIT INT TERM

# P0-6: All log messages MUST go to stderr so command substitutions only capture return values.
log() {
  printf '[%s] %s\n' "$(date -u '+%Y-%m-%dT%H:%M:%SZ')" "$*" >&2
}

sanitize_url_for_log() {
  local raw="$1"
  local base="$raw"
  local suffix=""
  if [[ "$base" == *"?"* ]]; then
    base="${base%%\?*}"
    suffix="?<redacted>"
  elif [[ "$base" == *"#"* ]]; then
    base="${base%%#*}"
  fi
  if [[ "$base" =~ ^([a-zA-Z][a-zA-Z0-9+.-]*://)([^/@]+)@(.*)$ ]]; then
    base="${BASH_REMATCH[1]}<redacted>@${BASH_REMATCH[3]}"
  fi
  printf '%s%s' "$base" "$suffix"
}

# Safely append a curl -K directive (`header` or `url`) with strict CR/LF rejection and escaping.
# Sensitive values are passed via environment variable (/proc/<pid>/environ is 0400), never argv.
append_curl_cfg_kv() {
  local cfg_path="$1"
  local key="$2"
  local val="$3"
  CURL_CFG_VAL="$val" node - "$cfg_path" "$key" <<'NODE'
const fs = require('node:fs');
const [cfgPath, key] = process.argv.slice(2);
const val = process.env.CURL_CFG_VAL ?? '';
if (/[\r\n\0]/.test(val)) {
  console.error(`Error: forbidden control character in curl config value for '${key}'.`);
  process.exit(1);
}
const escaped = val.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
fs.appendFileSync(cfgPath, `${key} = "${escaped}"\n`, { mode: 0o600 });
NODE
}

validate_vm_format() {
  local fmt="$1"
  case "$fmt" in
    qcow2|raw|vhd|vmdk|iso) return 0 ;;
    *)
      echo "Error: unsupported VM image format '${fmt}' (allowed: qcow2, raw, vhd, vmdk, iso)." >&2
      return 1
      ;;
  esac
}

validate_source_scope() {
  local scope="$1"
  case "$scope" in
    custom|public) return 0 ;;
    *)
      echo "Error: invalid OpenStack sourceScope '${scope}' (allowed: custom, public)." >&2
      return 1
      ;;
  esac
}

qemu_input_format() {
  local fmt="$1"
  case "$fmt" in
    vhd) printf 'vpc' ;;
    qcow2|raw|vmdk) printf '%s' "$fmt" ;;
    *)
      echo "Error: format '${fmt}' cannot be converted via qemu-img." >&2
      return 1
      ;;
  esac
}

compute_sha256() {
  local file_path="$1"
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$file_path" | awk '{print $1}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$file_path" | awk '{print $1}'
  else
    node -e "
      const fs = require('node:fs');
      const crypto = require('node:crypto');
      const h = crypto.createHash('sha256');
      fs.createReadStream(process.argv[1]).on('data', c => h.update(c)).on('end', () => console.log(h.digest('hex')));
    " "$file_path"
  fi
}

file_size_bytes() {
  node -e "const fs = require('node:fs'); console.log(fs.statSync(process.argv[1]).size);" "$1"
}

# Write platform API auth & workspace headers into a 0600 curl config file (never on process argv)
CURL_API_AUTH_CFG="$WORK_DIR/curl-api-auth.cfg"
prepare_api_auth_cfg() {
  : >"$CURL_API_AUTH_CFG"
  chmod 0600 "$CURL_API_AUTH_CFG"
  if [ -n "${PLATFORM_API_TOKEN:-}" ]; then
    append_curl_cfg_kv "$CURL_API_AUTH_CFG" "header" "Authorization: Bearer ${PLATFORM_API_TOKEN}"
  fi
  if [ -n "$CLOUD_WORKSPACE_ID" ]; then
    append_curl_cfg_kv "$CURL_API_AUTH_CFG" "header" "X-Cloud-Workspace-Id: ${CLOUD_WORKSPACE_ID}"
  fi
}

# Write 0600 skopeo authfile using env credentials (never on process argv)
SKOPEO_AUTH_FILE="$WORK_DIR/skopeo-auth.json"
prepare_skopeo_authfile() {
  local src_host="$1"
  local dst_host="$2"
  node - "$SKOPEO_AUTH_FILE" "$src_host" "$dst_host" <<'NODE'
const fs = require('node:fs');
const [outPath, srcHost, dstHost] = process.argv.slice(2);
const auths = {};
const add = (host, user, pass) => {
  if (!host || !user || !pass) return;
  auths[host] = { auth: Buffer.from(`${user}:${pass}`, 'utf8').toString('base64') };
};
add(srcHost, process.env.SOURCE_REGISTRY_USERNAME, process.env.SOURCE_REGISTRY_PASSWORD);
add(dstHost, process.env.TARGET_REGISTRY_USERNAME, process.env.TARGET_REGISTRY_PASSWORD);
fs.writeFileSync(outPath, JSON.stringify({ auths }), { mode: 0o600 });
NODE
  chmod 0600 "$SKOPEO_AUTH_FILE"
}

# Parse JSON or CSV manifest into normalized JSON lines written to an output file
parse_manifest_to_ndjson_file() {
  local manifest_path="$1"
  local kind="$2"
  local out_file="$3"
  node - "$manifest_path" "$kind" "$out_file" <<'NODE'
const fs = require('node:fs');

const [manifestPath, kind, outFile] = process.argv.slice(2);
if (!fs.existsSync(manifestPath)) {
  console.error(`Error: manifest file not found: ${manifestPath}`);
  process.exit(1);
}
const raw = fs.readFileSync(manifestPath, 'utf8').trim();
if (!raw) {
  fs.writeFileSync(outFile, '', { mode: 0o600 });
  process.exit(0);
}

function parseCsv(text) {
  const lines = text.split(/\r?\n/).filter(l => l.trim().length > 0 && !l.trim().startsWith('#'));
  if (lines.length < 2) return [];
  const splitLine = (line) => {
    const out = [];
    let cur = '';
    let inQuotes = false;
    for (let i = 0; i < line.length; i += 1) {
      const ch = line[i];
      if (ch === '"') {
        if (inQuotes && line[i + 1] === '"') {
          cur += '"';
          i += 1;
        } else {
          inQuotes = !inQuotes;
        }
      } else if (ch === ',' && !inQuotes) {
        out.push(cur.trim());
        cur = '';
      } else {
        cur += ch;
      }
    }
    out.push(cur.trim());
    return out;
  };
  const headers = splitLine(lines[0]);
  return lines.slice(1).map((line) => {
    const vals = splitLine(line);
    const row = {};
    headers.forEach((h, idx) => {
      if (h) row[h] = vals[idx] ?? '';
    });
    return row;
  });
}

let items;
if (manifestPath.toLowerCase().endsWith('.csv') || (!raw.startsWith('[') && !raw.startsWith('{'))) {
  items = parseCsv(raw);
} else {
  const parsed = JSON.parse(raw);
  if (Array.isArray(parsed)) items = parsed;
  else if (kind === 'vm' && Array.isArray(parsed.vmImages)) items = parsed.vmImages;
  else if (kind === 'vm' && Array.isArray(parsed.images)) items = parsed.images;
  else if (kind === 'container' && Array.isArray(parsed.containerImages)) items = parsed.containerImages;
  else if (kind === 'container' && Array.isArray(parsed.images)) items = parsed.images;
  else {
    console.error(`Error: unsupported JSON structure in ${manifestPath}`);
    process.exit(1);
  }
}

const lines = [];
for (const item of items) {
  if (!item || typeof item !== 'object') continue;
  lines.push(JSON.stringify(item));
}
fs.writeFileSync(outFile, lines.length ? `${lines.join('\n')}\n` : '', { mode: 0o600 });
NODE
}

# Check whether an entry already exists in MAPPING_FILE (returns mapped target if present)
lookup_existing_mapping() {
  local section="$1"
  local key="$2"
  node - "$MAPPING_FILE" "$section" "$key" <<'NODE'
const fs = require('node:fs');
const [file, section, key] = process.argv.slice(2);
if (!fs.existsSync(file)) process.exit(0);
try {
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  const bucket = data && data[section];
  if (!bucket || typeof bucket !== 'object') process.exit(0);
  const entry = bucket[key];
  if (!entry) process.exit(0);
  const val = typeof entry === 'string' ? entry : entry.imageId;
  if (typeof val === 'string' && val.trim() && !val.startsWith('<REPLACE_')) {
    process.stdout.write(val.trim());
  }
} catch {
  process.exit(0);
}
NODE
}

# Atomically merge a VM or container mapping into MAPPING_FILE (strictly stripping any secret fields)
update_mapping_file() {
  local section="$1"
  local key="$2"
  local value_json="$3"
  node - "$MAPPING_FILE" "$section" "$key" "$value_json" <<'NODE'
const fs = require('node:fs');
const path = require('node:path');
const [file, section, key, valueJson] = process.argv.slice(2);

let data = { schemaVersion: '1.0.0', vmImages: {}, containerImages: {} };
if (fs.existsSync(file)) {
  const raw = fs.readFileSync(file, 'utf8').trim();
  if (raw) data = JSON.parse(raw);
}
if (!data.schemaVersion) data.schemaVersion = '1.0.0';
if (!data.vmImages || typeof data.vmImages !== 'object') data.vmImages = {};
if (!data.containerImages || typeof data.containerImages !== 'object') data.containerImages = {};

const parsedVal = JSON.parse(valueJson);
if (section === 'vmImages' && parsedVal && typeof parsedVal === 'object') {
  // Explicitly allowlist only non-sensitive metadata fields
  const clean = { imageId: String(parsedVal.imageId) };
  for (const field of ['name', 'osType', 'platform', 'architecture', 'sourceScope', 'systemDiskSize']) {
    if (parsedVal[field] !== undefined && parsedVal[field] !== null && parsedVal[field] !== '') {
      clean[field] = parsedVal[field];
    }
  }
  data.vmImages[key] = clean;
} else if (section === 'containerImages') {
  data.containerImages[key] = String(parsedVal);
}

const dir = path.dirname(path.resolve(file));
fs.mkdirSync(dir, { recursive: true });
const tmp = `${path.resolve(file)}.${process.pid}.tmp`;
fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
fs.renameSync(tmp, path.resolve(file));
NODE
}

extract_json_field() {
  local json_str="$1"
  local field="$2"
  local default_val="${3:-}"
  JSON_STR="$json_str" node - "$field" "$default_val" <<'NODE'
const [fieldPath, defVal] = process.argv.slice(2);
const obj = JSON.parse(process.env.JSON_STR || '{}');
let cur = obj;
for (const part of fieldPath.split('.')) {
  cur = cur != null && typeof cur === 'object' ? cur[part] : undefined;
}
if (cur === undefined || cur === null || cur === '') process.stdout.write(defVal);
else process.stdout.write(String(cur));
NODE
}

download_source_image() {
  local url="$1"
  local dest="$2"
  local dl_cfg="$WORK_DIR/curl-dl-auth.cfg"
  : >"$dl_cfg"
  chmod 0600 "$dl_cfg"
  append_curl_cfg_kv "$dl_cfg" "url" "$url"
  if [ -n "${SOURCE_IMAGE_BEARER_TOKEN:-}" ]; then
    append_curl_cfg_kv "$dl_cfg" "header" "Authorization: Bearer ${SOURCE_IMAGE_BEARER_TOKEN}"
  fi
  curl --proto '=https,http' --fail --silent --show-error --location -K "$dl_cfg" -o "$dest"
  rm -f "$dl_cfg"
}

upload_vm_via_platform_api() {
  local file_path="$1"
  local file_format="$2"
  local item_json="$3"

  if [ -z "$API_BASE_URL" ]; then
    echo "Error: --api-base-url (or PLATFORM_API_BASE_URL) is required for platform-api mode." >&2
    exit 1
  fi
  prepare_api_auth_cfg

  local size_bytes
  size_bytes="$(file_size_bytes "$file_path")"
  local raw_file_name lower_file_name file_name
  raw_file_name="$(basename "$file_path")"
  lower_file_name="$(printf '%s' "$raw_file_name" | tr '[:upper:]' '[:lower:]')"
  if [[ "$lower_file_name" == *".${file_format}" ]]; then
    file_name="$raw_file_name"
  else
    file_name="${raw_file_name}.${file_format}"
  fi

  local create_payload
  create_payload="$(node - "$item_json" "$file_format" "$file_name" "$size_bytes" "$CLOUD_CONTEXT_ID" "$UPLOAD_STRATEGY" "$SEGMENT_SIZE_BYTES" <<'NODE'
const [itemJson, fmt, fileName, sizeBytesStr, ctxId, strategy, segSizeStr] = process.argv.slice(2);
const item = JSON.parse(itemJson);
const payload = {
  displayName: item.name || item.displayName || item.oldImageId,
  osType: (item.osType || 'linux').toLowerCase(),
  architecture: item.architecture || 'x86_64',
  bootMode: (item.bootMode || 'BIOS').toUpperCase(),
  imageFormat: fmt,
  systemDiskSize: Number(item.systemDiskSize || 40),
  sourceFileName: fileName,
  sourceContentType: 'application/octet-stream',
  sourceSizeBytes: Number(sizeBytesStr),
  uploadStrategy: strategy,
};
if (ctxId) payload.cloudContextId = ctxId;
if (item.platform) payload.platform = item.platform;
if (item.osVersion) payload.osVersion = item.osVersion;
if (item.description) payload.description = item.description;
if (item.compatibilityPreset) payload.compatibilityPreset = item.compatibilityPreset;
if (item.hwDiskBus) payload.hwDiskBus = item.hwDiskBus;
if (item.hwVifModel) payload.hwVifModel = item.hwVifModel;
if (item.hwMachineType) payload.hwMachineType = item.hwMachineType;
if (item.hwVideoModel) payload.hwVideoModel = item.hwVideoModel;
if (item.hwQemuGuestAgent) payload.hwQemuGuestAgent = item.hwQemuGuestAgent;
if (strategy === 'swift_slo' || strategy === 'auto') {
  payload.segmentSizeBytes = Number(segSizeStr);
}
console.log(JSON.stringify(payload));
NODE
)"

  local base="${API_BASE_URL%/}"
  local create_resp
  create_resp="$(curl --proto '=https,http' --fail --silent --show-error -K "$CURL_API_AUTH_CFG" \
    -X POST "${base}/admin/image-imports" \
    -H "Content-Type: application/json" \
    -d "$create_payload")"

  local job_id strategy
  job_id="$(extract_json_field "$create_resp" "job.id")"
  strategy="$(extract_json_field "$create_resp" "upload.strategy")"
  if [ -z "$job_id" ]; then
    echo "Error: failed to create image import job via platform API." >&2
    exit 1
  fi
  log "Created platform import job id=${job_id} strategy=${strategy}"

  if [ "$strategy" = "swift_slo" ]; then
    local seg_count seg_size
    seg_count="$(extract_json_field "$create_resp" "upload.segmentCount")"
    seg_size="$(extract_json_field "$create_resp" "upload.segmentSizeBytes")"
    log "Uploading ${seg_count} Swift SLO segment(s) (${seg_size} bytes/part)..."

    local part_num=1
    while [ "$part_num" -le "$seg_count" ]; do
      local sign_resp seg_url
      sign_resp="$(curl --proto '=https,http' --fail --silent --show-error -K "$CURL_API_AUTH_CFG" \
        -X POST "${base}/admin/image-imports/${job_id}/slo/segment-url" \
        -H "Content-Type: application/json" \
        -d "{\"partNumber\":${part_num}}")"
      seg_url="$(extract_json_field "$sign_resp" "url")"

      local part_file="$WORK_DIR/part-${part_num}.bin"
      local offset=$(( (part_num - 1) * seg_size ))
      node - "$file_path" "$part_file" "$offset" "$seg_size" <<'NODE'
const fs = require('node:fs');
const [src, dst, offStr, lenStr] = process.argv.slice(2);
const off = Number(offStr);
const len = Number(lenStr);
const total = fs.statSync(src).size;
const toRead = Math.min(len, Math.max(0, total - off));
const fdIn = fs.openSync(src, 'r');
const fdOut = fs.openSync(dst, 'w', 0o600);
try {
  const buf = Buffer.allocUnsafe(Math.min(Math.max(toRead, 1), 8 * 1024 * 1024));
  let remaining = toRead;
  let pos = off;
  while (remaining > 0) {
    const n = fs.readSync(fdIn, buf, 0, Math.min(buf.length, remaining), pos);
    if (n <= 0) break;
    fs.writeSync(fdOut, buf, 0, n);
    pos += n;
    remaining -= n;
  }
} finally {
  fs.closeSync(fdIn);
  fs.closeSync(fdOut);
}
NODE
      # Pass signed Swift TempURL via 0600 curl -K file so temp_url_sig never appears in /proc argv
      local seg_cfg="$WORK_DIR/curl-seg-${part_num}.cfg"
      : >"$seg_cfg"
      chmod 0600 "$seg_cfg"
      append_curl_cfg_kv "$seg_cfg" "url" "$seg_url"
      curl --proto '=https,http' --fail --silent --show-error -K "$seg_cfg" \
        -X PUT \
        -H "Content-Type: application/octet-stream" \
        --upload-file "$part_file" >/dev/null
      rm -f "$seg_cfg" "$part_file"
      part_num=$((part_num + 1))
    done

    curl --proto '=https,http' --fail --silent --show-error -K "$CURL_API_AUTH_CFG" \
      -X POST -d '' "${base}/admin/image-imports/${job_id}/complete" >/dev/null
  else
    local upload_url session_token stream_cfg
    upload_url="$(extract_json_field "$create_resp" "upload.url")"
    session_token="$(extract_json_field "$create_resp" "upload.headers.X-Upload-Session-Token")"
    stream_cfg="$WORK_DIR/curl-stream-auth.cfg"
    cp "$CURL_API_AUTH_CFG" "$stream_cfg"
    chmod 0600 "$stream_cfg"
    if [ -n "$session_token" ]; then
      append_curl_cfg_kv "$stream_cfg" "header" "X-Upload-Session-Token: ${session_token}"
    fi
    log "Streaming image bytes directly to ${base}${upload_url}..."
    curl --proto '=https,http' --fail --silent --show-error -K "$stream_cfg" \
      -X PUT \
      -H "Content-Type: application/octet-stream" \
      --upload-file "$file_path" \
      "${base}${upload_url}" >/dev/null
    rm -f "$stream_cfg"
  fi

  # Poll until available
  local elapsed=0
  while [ "$elapsed" -le "$POLL_TIMEOUT_SEC" ]; do
    local poll_resp status glance_id err_msg
    poll_resp="$(curl --proto '=https,http' --fail --silent --show-error -K "$CURL_API_AUTH_CFG" \
      "${base}/admin/image-imports/${job_id}")"
    status="$(extract_json_field "$poll_resp" "status")"
    glance_id="$(extract_json_field "$poll_resp" "imageId")"
    if [ "$status" = "available" ] && [ -n "$glance_id" ]; then
      printf '%s' "$glance_id"
      return 0
    fi
    if [ "$status" = "failed" ] || [ "$status" = "cancelled" ]; then
      err_msg="$(extract_json_field "$poll_resp" "errorMessage" "unknown error")"
      echo "Error: platform import job ${job_id} ended with status=${status}: ${err_msg}" >&2
      return 1
    fi
    sleep "$POLL_INTERVAL_SEC"
    elapsed=$((elapsed + POLL_INTERVAL_SEC))
  done

  echo "Error: timed out waiting for platform import job ${job_id} after ${POLL_TIMEOUT_SEC}s." >&2
  return 1
}

upload_vm_via_glance_cli() {
  local file_path="$1"
  local file_format="$2"
  local item_json="$3"

  if ! command -v openstack >/dev/null 2>&1; then
    echo "Error: 'openstack' CLI is required for --vm-upload-mode glance-cli." >&2
    exit 1
  fi

  local display_name os_type os_distro arch boot_mode sys_disk preset disk_bus vif_model machine_type video_model guest_agent
  display_name="$(extract_json_field "$item_json" "name" "$(extract_json_field "$item_json" "oldImageId")")"
  os_type="$(extract_json_field "$item_json" "osType" "linux")"
  os_distro="$(extract_json_field "$item_json" "osDistro" "$(extract_json_field "$item_json" "platform")")"
  arch="$(extract_json_field "$item_json" "architecture" "x86_64")"
  boot_mode="$(extract_json_field "$item_json" "bootMode" "BIOS")"
  sys_disk="$(extract_json_field "$item_json" "systemDiskSize")"
  preset="$(extract_json_field "$item_json" "compatibilityPreset" "default")"
  disk_bus="$(extract_json_field "$item_json" "hwDiskBus")"
  vif_model="$(extract_json_field "$item_json" "hwVifModel")"
  machine_type="$(extract_json_field "$item_json" "hwMachineType")"
  video_model="$(extract_json_field "$item_json" "hwVideoModel")"
  guest_agent="$(extract_json_field "$item_json" "hwQemuGuestAgent")"

  if [ "$preset" = "legacy_os" ]; then
    [ -n "$disk_bus" ] || disk_bus="ide"
    [ -n "$vif_model" ] || vif_model="e1000"
    [ -n "$machine_type" ] || machine_type="pc"
    [ -n "$video_model" ] || video_model="vga"
  fi

  local -a args=(
    image create "$display_name"
    --disk-format "$file_format"
    --container-format bare
    --file "$file_path"
    --property "os_type=${os_type}"
    --property "architecture=${arch}"
    -f value -c id
  )
  [ -n "$sys_disk" ] && args+=(--min-disk "$sys_disk")
  [ -n "$os_distro" ] && args+=(--property "os_distro=${os_distro}")
  [ -n "$disk_bus" ] && args+=(--property "hw_disk_bus=${disk_bus}")
  [ -n "$vif_model" ] && args+=(--property "hw_vif_model=${vif_model}")
  [ -n "$machine_type" ] && args+=(--property "hw_machine_type=${machine_type}")
  [ -n "$video_model" ] && args+=(--property "hw_video_model=${video_model}")
  [ -n "$guest_agent" ] && args+=(--property "hw_qemu_guest_agent=${guest_agent}")
  if [ "$boot_mode" = "UEFI" ]; then
    args+=(--property "hw_firmware_type=uefi")
  fi

  openstack "${args[@]}"
}

VM_MIGRATED=0
VM_SKIPPED=0
CONTAINER_MIGRATED=0
CONTAINER_SKIPPED=0

# =============================================================================
# Part A: VM Images (Alibaba Cloud Custom / MoGong -> OpenStack Glance / Swift SLO)
# =============================================================================
if [ -n "$VM_MANIFEST" ]; then
  log "Processing VM image manifest: $VM_MANIFEST (mode=${VM_UPLOAD_MODE}, dry_run=${DRY_RUN})"
  VM_NDJSON_FILE="$WORK_DIR/vm-manifest.ndjson"
  parse_manifest_to_ndjson_file "$VM_MANIFEST" "vm" "$VM_NDJSON_FILE"

  while IFS= read -r item_json; do
    [ -n "$item_json" ] || continue
    old_id="$(extract_json_field "$item_json" "oldImageId")"
    name="$(extract_json_field "$item_json" "name" "$old_id")"
    source_path="$(extract_json_field "$item_json" "sourcePath")"
    source_url="$(extract_json_field "$item_json" "sourceUrl")"
    raw_fmt="$(extract_json_field "$item_json" "format" "qcow2" | tr '[:upper:]' '[:lower:]')"
    source_scope="$(extract_json_field "$item_json" "sourceScope" "custom" | tr '[:upper:]' '[:lower:]')"
    expected_sha="$(extract_json_field "$item_json" "sha256")"
    os_type="$(extract_json_field "$item_json" "osType" "linux")"
    platform="$(extract_json_field "$item_json" "platform")"
    arch="$(extract_json_field "$item_json" "architecture" "x86_64")"
    sys_disk="$(extract_json_field "$item_json" "systemDiskSize" "40")"
    preset="$(extract_json_field "$item_json" "compatibilityPreset" "default")"
    hw_disk_bus="$(extract_json_field "$item_json" "hwDiskBus")"
    hw_vif_model="$(extract_json_field "$item_json" "hwVifModel")"
    hw_machine_type="$(extract_json_field "$item_json" "hwMachineType")"

    if [ -z "$old_id" ]; then
      echo "Error: VM manifest entry missing required field 'oldImageId'." >&2
      exit 1
    fi
    if [ -z "$source_path" ] && [ -z "$source_url" ]; then
      echo "Error: VM manifest entry '${old_id}' must provide either 'sourcePath' or 'sourceUrl'." >&2
      exit 1
    fi
    validate_vm_format "$raw_fmt"
    validate_source_scope "$source_scope"

    if [ "$FORCE" != "1" ]; then
      existing_uuid="$(lookup_existing_mapping "vmImages" "$old_id")"
      if [ -n "$existing_uuid" ]; then
        log "[skip] VM image ${old_id} (${name}) already mapped -> ${existing_uuid}"
        VM_SKIPPED=$((VM_SKIPPED + 1))
        continue
      fi
    fi

    target_fmt="$raw_fmt"
    need_convert="0"
    if [ "$CONVERT_TO_QCOW2" = "1" ] && [ "$raw_fmt" != "qcow2" ] && [ "$raw_fmt" != "iso" ]; then
      target_fmt="qcow2"
      need_convert="1"
    fi

    if [ "$DRY_RUN" = "1" ]; then
      local_check="remote"
      source_display="$source_path"
      if [ -n "$source_path" ]; then
        if [ -f "$source_path" ]; then
          actual_sha="$(compute_sha256 "$source_path")"
          if [ -n "$expected_sha" ] && [ "$actual_sha" != "$expected_sha" ]; then
            echo "Error: SHA-256 mismatch for ${source_path}: expected=${expected_sha} actual=${actual_sha}" >&2
            exit 1
          fi
          local_check="local_ok(sha256=${actual_sha:0:12}...)"
        else
          echo "Error: local VM image file not found: ${source_path}" >&2
          exit 1
        fi
      else
        source_display="$(sanitize_url_for_log "$source_url")"
      fi
      log "[dry-run] VM ${old_id} (${name}) source=${source_display} [${local_check}] fmt=${raw_fmt}->${target_fmt} convert=${need_convert} scope=${source_scope} preset=${preset} hw=(disk=${hw_disk_bus:-auto},vif=${hw_vif_model:-auto},machine=${hw_machine_type:-auto}) upload=${VM_UPLOAD_MODE}/${UPLOAD_STRATEGY}"
      VM_MIGRATED=$((VM_MIGRATED + 1))
      continue
    fi

    work_file="$source_path"
    if [ -z "$work_file" ]; then
      work_file="$WORK_DIR/download-${VM_MIGRATED}.${raw_fmt}"
      log "Downloading VM image ${old_id} from $(sanitize_url_for_log "$source_url")..."
      download_source_image "$source_url" "$work_file"
    elif [ ! -f "$work_file" ]; then
      echo "Error: local VM image file not found: ${work_file}" >&2
      exit 1
    fi

    actual_sha="$(compute_sha256 "$work_file")"
    log "Verified SHA-256 for ${old_id}: ${actual_sha}"
    if [ -n "$expected_sha" ] && [ "$actual_sha" != "$expected_sha" ]; then
      echo "Error: SHA-256 mismatch for ${old_id}: expected=${expected_sha} actual=${actual_sha}" >&2
      exit 1
    fi

    upload_file="$work_file"
    if [ "$need_convert" = "1" ]; then
      if ! command -v qemu-img >/dev/null 2>&1; then
        echo "Error: 'qemu-img' is required to convert ${raw_fmt} -> qcow2 (or pass --no-convert)." >&2
        exit 1
      fi
      qemu_src_fmt="$(qemu_input_format "$raw_fmt")"
      upload_file="$WORK_DIR/converted-${VM_MIGRATED}.qcow2"
      log "Converting ${old_id} (${raw_fmt}/${qemu_src_fmt} -> qcow2)..."
      qemu-img convert -f "$qemu_src_fmt" -O qcow2 -- "$work_file" "$upload_file"
    fi

    if [ "$VM_UPLOAD_MODE" = "platform-api" ]; then
      glance_uuid="$(upload_vm_via_platform_api "$upload_file" "$target_fmt" "$item_json")"
    else
      glance_uuid="$(upload_vm_via_glance_cli "$upload_file" "$target_fmt" "$item_json")"
    fi

    if [ -z "$glance_uuid" ]; then
      echo "Error: upload succeeded for ${old_id} but no Glance image UUID was returned." >&2
      exit 1
    fi

    mapping_entry_json="$(node - "$glance_uuid" "$name" "$os_type" "$platform" "$arch" "$source_scope" "$sys_disk" <<'NODE'
const [imageId, name, osType, platform, architecture, sourceScope, sysDisk] = process.argv.slice(2);
console.log(JSON.stringify({
  imageId,
  name,
  osType,
  ...(platform ? { platform } : {}),
  architecture,
  sourceScope,
  systemDiskSize: Number(sysDisk) || 40,
}));
NODE
)"
    update_mapping_file "vmImages" "$old_id" "$mapping_entry_json"
    log "[done] Mapped VM image ${old_id} -> ${glance_uuid}"

    # Remove per-image temp files immediately to keep disk usage bounded
    [ "$upload_file" != "$source_path" ] && rm -f "$upload_file"
    [ "$work_file" != "$source_path" ] && rm -f "$work_file"
    VM_MIGRATED=$((VM_MIGRATED + 1))
  done <"$VM_NDJSON_FILE"
fi

# =============================================================================
# Part B: Container Images (Alibaba ACR / MoGong -> Built-in Private OCI Registry)
# =============================================================================
resolve_container_tool() {
  if [ "$CONTAINER_TOOL" != "auto" ]; then
    printf '%s' "$CONTAINER_TOOL"
    return 0
  fi
  if command -v skopeo >/dev/null 2>&1; then
    printf 'skopeo'
  elif command -v docker >/dev/null 2>&1; then
    printf 'docker'
  else
    printf 'none'
  fi
}

if [ -n "$CONTAINER_MANIFEST" ]; then
  if [ -z "$TARGET_REGISTRY" ]; then
    echo "Error: --target-registry (or OPENSTACK_REGISTRY_HOST) is required when using --container-manifest." >&2
    exit 1
  fi

  selected_tool="$(resolve_container_tool)"
  if [ "$DRY_RUN" != "1" ] && [ "$selected_tool" = "none" ]; then
    echo "Error: neither 'skopeo' nor 'docker' is installed for container image migration." >&2
    exit 1
  fi

  log "Processing container image manifest: $CONTAINER_MANIFEST (tool=${selected_tool}, target=${TARGET_REGISTRY}, dry_run=${DRY_RUN})"
  CONTAINER_NDJSON_FILE="$WORK_DIR/container-manifest.ndjson"
  parse_manifest_to_ndjson_file "$CONTAINER_MANIFEST" "container" "$CONTAINER_NDJSON_FILE"

  DOCKER_ISOLATED_CFG="$WORK_DIR/docker-cfg"
  if [ "$DRY_RUN" != "1" ] && [ "$selected_tool" = "docker" ]; then
    mkdir -p "$DOCKER_ISOLATED_CFG"
    chmod 0700 "$DOCKER_ISOLATED_CFG"
    export DOCKER_CONFIG="$DOCKER_ISOLATED_CFG"
    if [ -n "${TARGET_REGISTRY_USERNAME:-}" ] && [ -n "${TARGET_REGISTRY_PASSWORD:-}" ]; then
      printf '%s' "$TARGET_REGISTRY_PASSWORD" | docker login "$TARGET_REGISTRY" -u "$TARGET_REGISTRY_USERNAME" --password-stdin >/dev/null
    fi
  fi

  declare -a DOCKER_LOGGED_IN_SOURCES=()

  while IFS= read -r item_json; do
    [ -n "$item_json" ] || continue
    old_ref="$(extract_json_field "$item_json" "oldRef" "$(extract_json_field "$item_json" "sourceRef")")"
    if [ -z "$old_ref" ]; then
      echo "Error: container manifest entry missing 'oldRef'." >&2
      exit 1
    fi

    if [ "$FORCE" != "1" ]; then
      existing_ref="$(lookup_existing_mapping "containerImages" "$old_ref")"
      if [ -n "$existing_ref" ]; then
        log "[skip] Container image ${old_ref} already mapped -> ${existing_ref}"
        CONTAINER_SKIPPED=$((CONTAINER_SKIPPED + 1))
        continue
      fi
    fi

    # Derive targetRepo and targetTag if not explicitly specified in manifest
    derived="$(node - "$old_ref" "$item_json" <<'NODE'
const [oldRef, itemJson] = process.argv.slice(2);
const item = JSON.parse(itemJson);
const stripped = oldRef.trim().replace(/^https?:\/\//i, '');
const slashIdx = stripped.indexOf('/');
const srcHost = slashIdx > 0 ? stripped.slice(0, slashIdx) : '';
const rest = slashIdx > 0 ? stripped.slice(slashIdx + 1) : stripped;
const noDigest = rest.split('@')[0];
const colonIdx = noDigest.lastIndexOf(':');
const lastSlash = noDigest.lastIndexOf('/');
const hasTag = colonIdx > lastSlash;
const repo = (item.targetRepo || (hasTag ? noDigest.slice(0, colonIdx) : noDigest)).toLowerCase();
const tag = item.targetTag || (hasTag ? noDigest.slice(colonIdx + 1) : 'latest');
console.log(JSON.stringify({ srcHost, repo, tag }));
NODE
)"
    src_host="$(extract_json_field "$derived" "srcHost")"
    target_repo="$(extract_json_field "$derived" "repo")"
    target_tag="$(extract_json_field "$derived" "tag" "latest")"
    target_ref="${TARGET_REGISTRY%/}/${target_repo}:${target_tag}"

    if [ "$DRY_RUN" = "1" ]; then
      log "[dry-run] Container ${old_ref} -> ${target_ref} (tool=${selected_tool}, cert_dir=${DEST_CERT_DIR:-system})"
      CONTAINER_MIGRATED=$((CONTAINER_MIGRATED + 1))
      continue
    fi

    if [ "$selected_tool" = "skopeo" ]; then
      prepare_skopeo_authfile "$src_host" "$TARGET_REGISTRY"
      skopeo_args=(copy --authfile "$SKOPEO_AUTH_FILE")
      if [ -n "$DEST_CERT_DIR" ]; then
        skopeo_args+=(--dest-cert-dir "$DEST_CERT_DIR")
      fi
      skopeo_args+=("docker://${old_ref}" "docker://${target_ref}")
      log "Copying container image via skopeo: ${old_ref} -> ${target_ref}"
      skopeo "${skopeo_args[@]}" >&2
      rm -f "$SKOPEO_AUTH_FILE"
    else
      if [ -n "$src_host" ] && [ -n "${SOURCE_REGISTRY_USERNAME:-}" ] && [ -n "${SOURCE_REGISTRY_PASSWORD:-}" ]; then
        already_logged="0"
        for h in "${DOCKER_LOGGED_IN_SOURCES[@]:-}"; do
          [ "$h" = "$src_host" ] && already_logged="1"
        done
        if [ "$already_logged" = "0" ]; then
          printf '%s' "$SOURCE_REGISTRY_PASSWORD" | docker login "$src_host" -u "$SOURCE_REGISTRY_USERNAME" --password-stdin >/dev/null
          DOCKER_LOGGED_IN_SOURCES+=("$src_host")
        fi
      fi
      log "Copying container image via docker: ${old_ref} -> ${target_ref}"
      docker pull "$old_ref" >&2
      docker tag "$old_ref" "$target_ref"
      docker push "$target_ref" >&2
    fi

    target_ref_json="$(node -e "console.log(JSON.stringify(process.argv[1]))" "$target_ref")"
    update_mapping_file "containerImages" "$old_ref" "$target_ref_json"
    log "[done] Mapped container image ${old_ref} -> ${target_ref}"
    CONTAINER_MIGRATED=$((CONTAINER_MIGRATED + 1))
  done <"$CONTAINER_NDJSON_FILE"

  if [ "$SYNC_CONTAINER_REGISTRY" = "1" ]; then
    if [ "$DRY_RUN" = "1" ]; then
      log "[dry-run] Would call POST ${API_BASE_URL:-<PLATFORM_API_BASE_URL>}/admin/openstack/container-images/sync"
    else
      if [ -z "$API_BASE_URL" ]; then
        echo "Error: --api-base-url (or PLATFORM_API_BASE_URL) is required for --sync-container-registry." >&2
        exit 1
      fi
      prepare_api_auth_cfg
      sync_payload="{}"
      if [ -n "$TARGET_REGISTRY_URL" ]; then
        sync_payload="$(node -e "console.log(JSON.stringify({ registryUrl: process.argv[1] }))" "$TARGET_REGISTRY_URL")"
      fi
      log "Syncing built-in private OCI Registry with platform image center..."
      curl --proto '=https,http' --fail --silent --show-error -K "$CURL_API_AUTH_CFG" \
        -X POST "${API_BASE_URL%/}/admin/openstack/container-images/sync" \
        -H "Content-Type: application/json" \
        -d "$sync_payload" >/dev/null
      log "Platform container image registry sync completed."
    fi
  fi
fi

log "Summary: vm_migrated=${VM_MIGRATED} vm_skipped=${VM_SKIPPED} container_migrated=${CONTAINER_MIGRATED} container_skipped=${CONTAINER_SKIPPED} mapping_file=${MAPPING_FILE} dry_run=${DRY_RUN}"
