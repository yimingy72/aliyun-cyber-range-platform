#!/usr/bin/env bash
# Golden image builder for OpenStack Ubuntu + Docker (containerd) container hosts.
# Enforces architecture & security redlines #4, #5, #9, #10, and #13:
#   - Pre-installs Docker CE / containerd, nftables, xfsprogs, jq, curl (zero apt-get at VM boot)
#   - Enables ipvlan, br_netfilter, overlay kernel modules
#   - Configures XFS + pquota mount for /var/lib/docker so --storage-opt size=<N>G works
#   - Pre-creates dockremap subuid/subgid mappings for shared_single userns-remap
#   - Installs MAC-only hotplug NIC helper & anti-DHCP netplan/udev guards (Redline #9)
#   - Optionally injects private registry mirror and pre-pulls challenge images into offline qcow2

set -euo pipefail

BASE_IMAGE=""
OUTPUT_IMAGE=""
HOST_ROLE="warm"
PRIVATE_REGISTRY_MIRROR=""
DRY_RUN="0"
declare -a PREPULL_IMAGES=()

usage() {
  cat <<'EOF'
Usage: build-container-host-image.sh --base-image <ubuntu-cloud.img> --output-image <out.qcow2> [options]

Options:
  --base-image <path>              Source Ubuntu 24.04 cloud qcow2/img file (required)
  --output-image <path>            Target golden qcow2 image path (required)
  --host-role <warm|shared_single> Target pool role defaults (default: warm)
  --private-registry-mirror <url>  Optional private container registry mirror URL
  --prepull-image <image:tag>      Image to pre-pull into image (repeatable)
  --dry-run                        Print customization plan without running virt-customize
  -h, --help                       Show this help
EOF
}

while [ $# -gt 0 ]; do
  case "$1" in
    --base-image)
      BASE_IMAGE="${2:-}"
      shift 2
      ;;
    --output-image)
      OUTPUT_IMAGE="${2:-}"
      shift 2
      ;;
    --host-role)
      HOST_ROLE="${2:-}"
      shift 2
      ;;
    --private-registry-mirror)
      PRIVATE_REGISTRY_MIRROR="${2:-}"
      shift 2
      ;;
    --prepull-image)
      PREPULL_IMAGES+=("${2:-}")
      shift 2
      ;;
    --dry-run)
      DRY_RUN="1"
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      usage >&2
      exit 1
      ;;
  esac
done

if [ -z "$BASE_IMAGE" ] || [ -z "$OUTPUT_IMAGE" ]; then
  echo "Error: --base-image and --output-image are required." >&2
  usage >&2
  exit 1
fi

if [ "$HOST_ROLE" != "warm" ] && [ "$HOST_ROLE" != "shared_single" ]; then
  echo "Error: --host-role must be 'warm' or 'shared_single'." >&2
  exit 1
fi

WORK_DIR="$(mktemp -d)"
cleanup() {
  rm -rf "$WORK_DIR"
}
trap cleanup EXIT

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

# Redline #9: Never run DHCP or install default routes on hot-attached range NICs.
cat >"$WORK_DIR/80-cyber-range-range-nic.rules" <<'EOF'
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
  # Range NIC: ensure no DHCP client and no accidental IP/default route.
  ip -4 addr flush dev "$DEV" >/dev/null 2>&1 || true
  ip -6 addr flush dev "$DEV" >/dev/null 2>&1 || true
  ip link set dev "$DEV" up >/dev/null 2>&1 || true
fi
EOF

# Redline #9: Match hot-attached Neutron port strictly by MAC and bring link UP only (ipvlan parent).
cat >"$WORK_DIR/cyber-range-prepare-ipvlan-parent.sh" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
TARGET_MAC="$(printf '%s' "${1:-}" | tr '[:upper:]' '[:lower:]')"
if [ -z "$TARGET_MAC" ]; then
  echo "Usage: cyber-range-prepare-ipvlan-parent.sh <mac_address>" >&2
  exit 1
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
ip link set dev "$FOUND_DEV" up
printf '%s\n' "$FOUND_DEV"
EOF

# Redline #10: Ensure dedicated XFS + pquota backing filesystem for /var/lib/docker.
cat >"$WORK_DIR/cyber-range-ensure-xfs-pquota.sh" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
DOCKER_ROOT="${1:-/var/lib/docker}"
mkdir -p "$DOCKER_ROOT"
if findmnt -n -o FSTYPE,OPTIONS "$DOCKER_ROOT" 2>/dev/null | grep -qE 'xfs.*(pquota|prjquota)'; then
  exit 0
fi
if [ -b /dev/vdb ]; then
  if ! blkid /dev/vdb >/dev/null 2>&1; then
    mkfs.xfs -f -n ftype=1 /dev/vdb
  fi
  mount -o defaults,pquota /dev/vdb "$DOCKER_ROOT"
  grep -q "$DOCKER_ROOT" /etc/fstab || echo "/dev/vdb $DOCKER_ROOT xfs defaults,pquota 0 2" >>/etc/fstab
fi
EOF

# Disable cloud-init network DHCP auto-reconfiguration on secondary hot-attached interfaces.
cat >"$WORK_DIR/99-disable-secondary-network-config.cfg" <<'EOF'
network:
  config: disabled
EOF

PREPULL_SCRIPT="$WORK_DIR/prepull-images.sh"
cat >"$PREPULL_SCRIPT" <<EOF
#!/usr/bin/env bash
set -euo pipefail
mkdir -p /etc/docker
cat >/etc/docker/daemon.json <<'DAEMONEOF'
{
  "storage-driver": "overlay2",
  "icc": false,
  "registry-mirrors": $([ -n "$PRIVATE_REGISTRY_MIRROR" ] && printf '["%s"]' "$PRIVATE_REGISTRY_MIRROR" || printf '[]')
}
DAEMONEOF
EOF

if [ "${#PREPULL_IMAGES[@]}" -gt 0 ]; then
  {
    echo 'systemctl start containerd docker || true'
    for img in "${PREPULL_IMAGES[@]}"; do
      printf 'docker pull %q\n' "$img"
    done
    echo 'systemctl stop docker containerd || true'
  } >>"$PREPULL_SCRIPT"
fi

if [ "$DRY_RUN" = "1" ]; then
  echo "[dry-run] base_image=$BASE_IMAGE output_image=$OUTPUT_IMAGE host_role=$HOST_ROLE"
  echo "[dry-run] registry_mirror=${PRIVATE_REGISTRY_MIRROR:-none} prepull_count=${#PREPULL_IMAGES[@]}"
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

cp -f "$BASE_IMAGE" "$OUTPUT_IMAGE"

virt-customize -a "$OUTPUT_IMAGE" \
  --install "ca-certificates,curl,jq,nftables,xfsprogs,containerd,docker.io" \
  --copy-in "$WORK_DIR/cyber-range-container-host.conf:/etc/modules-load.d/" \
  --copy-in "$WORK_DIR/99-cyber-range-container-host.conf:/etc/sysctl.d/" \
  --copy-in "$WORK_DIR/80-cyber-range-range-nic.rules:/etc/udev/rules.d/" \
  --copy-in "$WORK_DIR/cyber-range-guard-hotplug-nic.sh:/usr/local/sbin/" \
  --copy-in "$WORK_DIR/cyber-range-prepare-ipvlan-parent.sh:/usr/local/sbin/" \
  --copy-in "$WORK_DIR/cyber-range-ensure-xfs-pquota.sh:/usr/local/sbin/" \
  --copy-in "$WORK_DIR/99-disable-secondary-network-config.cfg:/etc/cloud/cloud.cfg.d/" \
  --run-command "chmod 0755 /usr/local/sbin/cyber-range-guard-hotplug-nic.sh /usr/local/sbin/cyber-range-prepare-ipvlan-parent.sh /usr/local/sbin/cyber-range-ensure-xfs-pquota.sh" \
  --run-command "id -u dockremap >/dev/null 2>&1 || useradd --system --no-create-home --shell /usr/sbin/nologin dockremap" \
  --run-command "grep -q '^dockremap:' /etc/subuid || echo 'dockremap:165536:65536' >>/etc/subuid" \
  --run-command "grep -q '^dockremap:' /etc/subgid || echo 'dockremap:165536:65536' >>/etc/subgid" \
  --run-command "systemctl disable docker.socket || true" \
  --run-command "systemctl enable nftables || true" \
  --run "$PREPULL_SCRIPT" \
  --run-command "rm -f /etc/docker/key.json && truncate -s 0 /etc/machine-id"

echo "Built golden container host image: $OUTPUT_IMAGE (role=$HOST_ROLE)"
