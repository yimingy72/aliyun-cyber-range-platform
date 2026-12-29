#!/usr/bin/env bash
# Golden image builder for OpenStack Ubuntu + Docker (containerd) container hosts.
# Enforces architecture & security redlines #4, #5, #9, #10, #12 (VXLAN MTU 1450), and #13:
#   - Pre-installs Docker CE / containerd, nftables, xfsprogs, jq, curl (zero apt-get at VM boot)
#   - Does NOT disable cloud-init network config in golden image (P0-5: first boot MUST get management IP first!)
#   - Enables ipvlan, br_netfilter, overlay kernel modules
#   - Installs fail-fast XFS + pquota helper for /var/lib/docker on local/Cinder data disk (P0-6; never Swift)
#   - Pre-creates dockremap subuid/subgid mappings and role config for shared_single userns-remap (P0-4/P1-9)
#   - Installs 90-cyber-range-range-nic.rules (after 80-net-setup-link.rules) + MAC-only ipvlan parent helper refusing MGMT_MAC (P1-9)
#   - Installs parent netdev nftables fallback guard for ipvlan L2 metadata isolation (P0-2)
#   - Supports offline preloaded image tarballs (docker save on build host -> docker load on first boot into XFS /var/lib/docker, P1-9)

set -euo pipefail

SCRIPT_DIR="$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)"
LOG_PREFIX="golden-image"
for _c in "${SCRIPT_DIR}/lib/common.sh" "${SCRIPT_DIR}/../lib/common.sh"; do
  [[ -r "$_c" ]] && { # shellcheck source=../lib/common.sh
    source "$_c"; break; }
done

BASE_IMAGE="" OUTPUT_IMAGE="" HOST_ROLE="warm" DOCKER_MTU="1450" PRIVATE_REGISTRY_MIRROR="" DRY_RUN="0"
declare -a PREPULL_IMAGES=() PRELOADED_TARS=()

usage() {
  cat <<'EOF'
Usage: build-container-host-image.sh --base-image <ubuntu-cloud.img> --output-image <out.qcow2> [options]

Options:
  --base-image <path>              Source Ubuntu 24.04 cloud qcow2/img file (required)
  --output-image <path>            Target golden qcow2 image path (required)
  --host-role <warm|shared_single> Target pool role defaults baked into image (default: warm)
  --docker-mtu <1280..9000>        Default Docker MTU aligned to OpenStack VXLAN MTU (default: 1450)
  --private-registry-mirror <url>  Optional private container registry mirror URL
  --preloaded-image-tar <file.tar> Offline docker-save tarball baked into /var/lib/cyber-range/preloaded-images/ (repeatable)
  --prepull-image <image:tag>      Pull & docker-save image on the build host into /var/lib/cyber-range/preloaded-images/ (repeatable)
  --dry-run                        Print customization plan without running virt-customize
  -h, --help                       Show this help
EOF
}

while [ $# -gt 0 ]; do
  case "$1" in
    --base-image)              BASE_IMAGE="${2:-}"; shift 2 ;;
    --output-image)            OUTPUT_IMAGE="${2:-}"; shift 2 ;;
    --host-role)               HOST_ROLE="${2:-}"; shift 2 ;;
    --docker-mtu)              DOCKER_MTU="${2:-}"; shift 2 ;;
    --private-registry-mirror) PRIVATE_REGISTRY_MIRROR="${2:-}"; shift 2 ;;
    --preloaded-image-tar)     PRELOADED_TARS+=("${2:-}"); shift 2 ;;
    --prepull-image)           PREPULL_IMAGES+=("${2:-}"); shift 2 ;;
    --dry-run)                 DRY_RUN="1"; shift ;;
    -h|--help)                 usage; exit 0 ;;
    *)                         echo "Unknown option: $1" >&2; usage >&2; exit 1 ;;
  esac
done

[ -n "$BASE_IMAGE" ] && [ -n "$OUTPUT_IMAGE" ] || { echo "Error: --base-image and --output-image are required." >&2; usage >&2; exit 1; }
[ "$HOST_ROLE" = "warm" ] || [ "$HOST_ROLE" = "shared_single" ] || { echo "Error: --host-role must be 'warm' or 'shared_single'." >&2; exit 1; }
if ! [[ "$DOCKER_MTU" =~ ^[0-9]+$ ]] || [ "$DOCKER_MTU" -lt 1280 ] || [ "$DOCKER_MTU" -gt 9000 ]; then
  echo "Error: --docker-mtu must be an integer between 1280 and 9000." >&2
  exit 1
fi

WORK_DIR="$(mktemp -d)"
cleanup() {
  rm -rf "$WORK_DIR"
}
trap cleanup EXIT

mkdir -p "$WORK_DIR/preloaded-images"

cat >"$WORK_DIR/cyber-range-container-host.conf" <<'EOF'
overlay
br_netfilter
ipvlan
EOF

cat >"$WORK_DIR/99-cyber-range-container-host.conf" <<'EOF'
net.ipv4.ip_forward = 1
net.ipv4.conf.all.rp_filter = 0
net.ipv4.conf.default.rp_filter = 0
net.bridge.bridge-nf-call-iptables = 1
EOF

# P1-9: Ordered at 90- (strictly after 80-net-setup-link.rules) so final predictable interface names exist.
cat >"$WORK_DIR/90-cyber-range-range-nic.rules" <<'EOF'
ACTION=="add", SUBSYSTEM=="net", KERNEL=="en*|eth*", RUN+="/usr/local/sbin/cyber-range-guard-hotplug-nic.sh %k"
EOF

cat >"$WORK_DIR/cyber-range-guard-hotplug-nic.sh" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
DEV="${1:-}"
[ -n "$DEV" ] || exit 0
MGMT_MAC_FILE="/etc/cyber-range/mgmt-interface.mac"
[ -f "$MGMT_MAC_FILE" ] || exit 0
MGMT_MAC="$(tr '[:upper:]' '[:lower:]' <"$MGMT_MAC_FILE")"
DEV_MAC="$(tr '[:upper:]' '[:lower:]' <"/sys/class/net/$DEV/address" 2>/dev/null || true)"
if [ -n "$DEV_MAC" ] && [ "$DEV_MAC" != "$MGMT_MAC" ]; then
  ip -4 addr flush dev "$DEV" >/dev/null 2>&1 || true
  ip -6 addr flush dev "$DEV" >/dev/null 2>&1 || true
  ip link set dev "$DEV" up >/dev/null 2>&1 || true
fi
EOF

# Redline #9 & P1-9: Match hot-attached Neutron port strictly by MAC, refuse to touch MGMT_MAC, bring link UP only.
cat >"$WORK_DIR/cyber-range-prepare-ipvlan-parent.sh" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
TARGET_MAC="$(printf '%s' "${1:-}" | tr '[:upper:]' '[:lower:]')"
REQUESTED_MTU="${2:-}"
if [ -z "$TARGET_MAC" ]; then
  echo "Usage: cyber-range-prepare-ipvlan-parent.sh <mac_address> [mtu]" >&2
  exit 1
fi

if [ -f /etc/cyber-range/mgmt-interface.mac ]; then
  MGMT_MAC="$(tr '[:upper:]' '[:lower:]' </etc/cyber-range/mgmt-interface.mac)"
  if [ "$TARGET_MAC" = "$MGMT_MAC" ]; then
    echo "Refusing to flush or repurpose primary management interface MAC $MGMT_MAC as ipvlan parent." >&2
    exit 1
  fi
fi

FOUND_DEV=""
for path in /sys/class/net/*; do
  dev="$(basename "$path")"
  [ "$dev" = "lo" ] && continue
  mac="$(tr '[:upper:]' '[:lower:]' <"$path/address" 2>/dev/null || true)"
  if [ "$mac" = "$TARGET_MAC" ]; then
    FOUND_DEV="$dev"
    break
  fi
done

if [ -z "$FOUND_DEV" ]; then
  echo "No network interface found for MAC $TARGET_MAC" >&2
  exit 1
fi

ip -4 addr flush dev "$FOUND_DEV" || true
ip -6 addr flush dev "$FOUND_DEV" || true
if [ -n "$REQUESTED_MTU" ]; then
  CURRENT_MTU="$(cat "/sys/class/net/$FOUND_DEV/mtu" 2>/dev/null || echo 1500)"
  if [ "$REQUESTED_MTU" -le "$CURRENT_MTU" ]; then
    ip link set dev "$FOUND_DEV" mtu "$REQUESTED_MTU" || true
  fi
fi
ip link set dev "$FOUND_DEV" up
printf '%s\n' "$FOUND_DEV"
EOF

# P0-2: Defense-in-depth netdev ingress/egress fallback guard on range ipvlan parent interface.
cat >"$WORK_DIR/cyber-range-apply-parent-netdev-guard.sh" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
PARENT_DEV="${1:-}"
if [ -z "$PARENT_DEV" ]; then
  echo "Usage: cyber-range-apply-parent-netdev-guard.sh <parent_dev> [forbidden_cidr...]" >&2
  exit 1
fi
shift || true
TABLE_NAME="cyber_range_netdev_${PARENT_DEV//[^a-zA-Z0-9_]/_}"

ELEMENTS="169.254.169.254/32"
for cidr in "$@"; do
  [ -n "$cidr" ] && ELEMENTS="${ELEMENTS}, ${cidr}"
done

nft -f - <<NFTEOF
table netdev ${TABLE_NAME}
flush table netdev ${TABLE_NAME}
table netdev ${TABLE_NAME} {
  set forbidden_targets {
    type ipv4_addr
    flags interval
    auto-merge
    elements = { ${ELEMENTS} }
  }
  chain egress_guard {
    type filter hook egress device "${PARENT_DEV}" priority 0; policy accept;
    ip daddr @forbidden_targets drop
  }
  chain ingress_guard {
    type filter hook ingress device "${PARENT_DEV}" priority 0; policy accept;
    ip saddr 169.254.169.254/32 drop
  }
}
NFTEOF
EOF

# P0-6 & Redline #10: Format/mount dedicated XFS + pquota volume for /var/lib/docker and fail-fast if missing.
cat >"$WORK_DIR/cyber-range-ensure-xfs-pquota.sh" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
DOCKER_ROOT="${1:-/var/lib/docker}"
DATA_DEVICE="${2:-/dev/vdb}"
mkdir -p "$DOCKER_ROOT"

if findmnt -n -o FSTYPE,OPTIONS "$DOCKER_ROOT" 2>/dev/null | grep -qE 'xfs.*(pquota|prjquota)'; then
  exit 0
fi

if [ -b "$DATA_DEVICE" ]; then
  if ! blkid "$DATA_DEVICE" >/dev/null 2>&1; then
    mkfs.xfs -f -n ftype=1 "$DATA_DEVICE"
  fi
  mount -o defaults,pquota "$DATA_DEVICE" "$DOCKER_ROOT"
  grep -qE "[[:space:]]${DOCKER_ROOT}[[:space:]]" /etc/fstab || \
    echo "${DATA_DEVICE} ${DOCKER_ROOT} xfs defaults,pquota 0 2" >>/etc/fstab
fi

if ! findmnt -n -o FSTYPE,OPTIONS "$DOCKER_ROOT" 2>/dev/null | grep -qE 'xfs.*(pquota|prjquota)'; then
  echo "ERROR: ${DOCKER_ROOT} is not mounted as XFS with pquota/prjquota (checked ${DATA_DEVICE})." >&2
  exit 1
fi
EOF

USERNS_JSON_LINE=""
if [ "$HOST_ROLE" = "shared_single" ]; then
  USERNS_JSON_LINE='  "userns-remap": "default",'
fi

cat >"$WORK_DIR/daemon.json" <<EOF
{
  "storage-driver": "overlay2",
  "mtu": $DOCKER_MTU,
$USERNS_JSON_LINE
  "icc": false,
  "registry-mirrors": $([ -n "$PRIVATE_REGISTRY_MIRROR" ] && printf '["%s"]' "$PRIVATE_REGISTRY_MIRROR" || printf '[]')
}
EOF

printf '%s\n' "$HOST_ROLE" >"$WORK_DIR/host-role"

if [ "$DRY_RUN" = "1" ]; then
  echo "[dry-run] base_image=$BASE_IMAGE output_image=$OUTPUT_IMAGE host_role=$HOST_ROLE docker_mtu=$DOCKER_MTU"
  echo "[dry-run] registry_mirror=${PRIVATE_REGISTRY_MIRROR:-none} prepull_count=${#PREPULL_IMAGES[@]} tar_count=${#PRELOADED_TARS[@]}"
  echo "[dry-run] staged artifacts: $(ls -1 "$WORK_DIR" | tr '\n' ' ')"
  exit 0
fi

if [ ! -f "$BASE_IMAGE" ]; then
  echo "Error: base image not found: $BASE_IMAGE" >&2
  exit 1
fi

if ! command -v virt-customize >/dev/null 2>&1; then
  echo "Error: virt-customize (libguestfs-tools) is required to build golden qcow2 images." >&2
  exit 1
fi

# P1-9: Pull & docker-save requested images on the build host (never running systemctl inside virt-customize).
for tar_path in "${PRELOADED_TARS[@]}"; do
  [ -f "$tar_path" ] || { echo "Error: preloaded tar not found: $tar_path" >&2; exit 1; }
  cp -f "$tar_path" "$WORK_DIR/preloaded-images/"
done

if [ "${#PREPULL_IMAGES[@]}" -gt 0 ]; then
  if ! command -v docker >/dev/null 2>&1; then
    echo "Error: host 'docker' CLI is required to save --prepull-image tarballs offline." >&2
    exit 1
  fi
  idx=0
  for img in "${PREPULL_IMAGES[@]}"; do
    idx=$((idx + 1))
    docker pull "$img"
    docker save -o "$WORK_DIR/preloaded-images/preloaded-${idx}.tar" "$img"
  done
fi

cp -f "$BASE_IMAGE" "$OUTPUT_IMAGE"

CUSTOMIZE_ARGS=(
  -a "$OUTPUT_IMAGE"
  --install "ca-certificates,curl,jq,nftables,xfsprogs,containerd,docker.io"
  --mkdir /etc/cyber-range
  --mkdir /etc/docker
  --mkdir /var/lib/cyber-range/preloaded-images
  --copy-in "$WORK_DIR/cyber-range-container-host.conf:/etc/modules-load.d/"
  --copy-in "$WORK_DIR/99-cyber-range-container-host.conf:/etc/sysctl.d/"
  --copy-in "$WORK_DIR/90-cyber-range-range-nic.rules:/etc/udev/rules.d/"
  --copy-in "$WORK_DIR/cyber-range-guard-hotplug-nic.sh:/usr/local/sbin/"
  --copy-in "$WORK_DIR/cyber-range-prepare-ipvlan-parent.sh:/usr/local/sbin/"
  --copy-in "$WORK_DIR/cyber-range-apply-parent-netdev-guard.sh:/usr/local/sbin/"
  --copy-in "$WORK_DIR/cyber-range-ensure-xfs-pquota.sh:/usr/local/sbin/"
  --copy-in "$WORK_DIR/daemon.json:/etc/docker/"
  --copy-in "$WORK_DIR/host-role:/etc/cyber-range/"
  --run-command "chmod 0755 /usr/local/sbin/cyber-range-guard-hotplug-nic.sh /usr/local/sbin/cyber-range-prepare-ipvlan-parent.sh /usr/local/sbin/cyber-range-apply-parent-netdev-guard.sh /usr/local/sbin/cyber-range-ensure-xfs-pquota.sh"
  --run-command "id -u dockremap >/dev/null 2>&1 || useradd --system --no-create-home --shell /usr/sbin/nologin dockremap"
  --run-command "grep -q '^dockremap:' /etc/subuid || echo 'dockremap:165536:65536' >>/etc/subuid"
  --run-command "grep -q '^dockremap:' /etc/subgid || echo 'dockremap:165536:65536' >>/etc/subgid"
  --run-command "systemctl disable docker.service docker.socket containerd.service || true"
  --run-command "systemctl enable nftables || true"
  --run-command "rm -f /etc/docker/key.json && truncate -s 0 /etc/machine-id"
)

for tar_file in "$WORK_DIR"/preloaded-images/*.tar; do
  [ -f "$tar_file" ] || continue
  CUSTOMIZE_ARGS+=(--copy-in "$tar_file:/var/lib/cyber-range/preloaded-images/")
done

virt-customize "${CUSTOMIZE_ARGS[@]}"

echo "Built golden container host image: $OUTPUT_IMAGE (role=$HOST_ROLE, mtu=$DOCKER_MTU)"
