#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"
SOURCE_DIR="${REPO_ROOT}/skills/multi"
DEST_DIR="${HOME}/.agents/skills"
MANIFEST_NAME=".cyber-range-skills-state.json"

DRY_RUN=0
FORCE=0
ACTION="install"

usage() {
  cat <<'EOF'
Usage: install-skills.sh [options]

Install, upgrade, inspect, or uninstall the Cyber Range companion MultiSkill suite.

Options:
  --dest <dir>   Target skills directory (default: ~/.agents/skills)
  --dry-run      Preview planned operations without modifying disk
  --force        Allow replacing unmanaged pre-existing cyber-range-* targets (preserved in .cyber-range-skill-backups/)
  --list         List available suite skills and currently managed installed skills
  --uninstall    Remove only skills proven managed by this suite's manifest
  -h, --help     Show this help message
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --dest)
      if [[ $# -lt 2 || -z "$2" ]]; then
        echo "Error: --dest requires a directory path" >&2
        exit 2
      fi
      DEST_DIR="$2"
      shift 2
      ;;
    --dest=*)
      DEST_DIR="${1#--dest=}"
      if [[ -z "${DEST_DIR}" ]]; then
        echo "Error: --dest requires a directory path" >&2
        exit 2
      fi
      shift
      ;;
    --dry-run)
      DRY_RUN=1
      shift
      ;;
    --force)
      FORCE=1
      shift
      ;;
    --list)
      ACTION="list"
      shift
      ;;
    --uninstall)
      ACTION="uninstall"
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Error: unknown option: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

# Normalize trailing slashes and strictly reject filesystem root
NORMALIZED_DEST="${DEST_DIR}"
while [[ "${NORMALIZED_DEST}" != "/" && "${NORMALIZED_DEST}" == */ ]]; do
  NORMALIZED_DEST="${NORMALIZED_DEST%/}"
done
if [[ -z "${NORMALIZED_DEST}" || "${NORMALIZED_DEST}" == "/" ]]; then
  echo "Error: refusing to operate on root or empty --dest path: '${DEST_DIR}'" >&2
  exit 2
fi
DEST_DIR="${NORMALIZED_DEST}"
MANIFEST_PATH="${DEST_DIR}/${MANIFEST_NAME}"

discover_source_skills() {
  if [[ ! -d "${SOURCE_DIR}" ]]; then
    echo "Error: source skills directory not found: ${SOURCE_DIR}" >&2
    return 1
  fi
  local dir
  local found=()
  for dir in "${SOURCE_DIR}"/cyber-range-*; do
    if [[ -d "${dir}" && -f "${dir}/SKILL.md" ]]; then
      found+=("$(basename "${dir}")")
    fi
  done
  if [[ "${#found[@]}" -eq 0 ]]; then
    echo "Error: no cyber-range-* skills found in ${SOURCE_DIR}" >&2
    return 1
  fi
  printf '%s\n' "${found[@]}" | LC_ALL=C sort
}

read_manifest_skills() {
  if [[ ! -e "${MANIFEST_PATH}" && ! -L "${MANIFEST_PATH}" ]]; then
    return 0
  fi
  if [[ ! -f "${MANIFEST_PATH}" ]]; then
    echo "Error: manifest path exists but is not a regular file: ${MANIFEST_PATH}" >&2
    return 3
  fi
  node -e '
    const fs = require("node:fs");
    let raw;
    try {
      raw = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
    } catch (err) {
      console.error("Error: corrupt manifest JSON:", process.argv[1]);
      process.exit(3);
    }
    if (!raw || typeof raw !== "object" || raw.managedBy !== "aliyun-cyber-range-platform" || !Array.isArray(raw.skills)) {
      console.error("Error: foreign or invalid manifest ownership:", process.argv[1]);
      process.exit(3);
    }
    const strictRe = /^cyber-range-[a-z0-9-]+$/;
    for (const s of raw.skills) {
      if (typeof s !== "string" || !strictRe.test(s)) {
        console.error("Error: invalid skill entry in manifest:", String(s));
        process.exit(3);
      }
      process.stdout.write(s + "\n");
    }
  ' "${MANIFEST_PATH}"
}

write_manifest() {
  local target="$1"
  shift
  node -e '
    const fs = require("node:fs");
    const target = process.argv[1];
    const skills = process.argv.slice(2);
    const payload = {
      managedBy: "aliyun-cyber-range-platform",
      version: 1,
      updatedAt: new Date().toISOString(),
      skills,
    };
    fs.writeFileSync(target, JSON.stringify(payload, null, 2) + "\n", "utf8");
  ' "${target}" "$@"
}

load_lines_into_array() {
  local raw="$1"
  local array_name="$2"
  eval "${array_name}=()"
  if [[ -n "${raw}" ]]; then
    local line
    while IFS= read -r line; do
      [[ -n "${line}" ]] && eval "${array_name}+=(\"\${line}\")"
    done <<< "${raw}"
  fi
}

is_in_array() {
  local needle="$1"
  shift
  local item
  for item in "$@"; do
    [[ "${item}" == "${needle}" ]] && return 0
  done
  return 1
}

if [[ "${ACTION}" == "list" ]]; then
  source_out="$(discover_source_skills)"
  load_lines_into_array "${source_out}" SOURCE_SKILLS
  echo "Source skills (${SOURCE_DIR}):"
  for name in "${SOURCE_SKILLS[@]}"; do
    echo "  - ${name}"
  done
  echo "Managed installed skills (${DEST_DIR}):"
  if [[ -e "${MANIFEST_PATH}" || -L "${MANIFEST_PATH}" ]]; then
    manifest_out="$(read_manifest_skills)"
    load_lines_into_array "${manifest_out}" MANAGED_SKILLS
    if [[ "${#MANAGED_SKILLS[@]}" -gt 0 ]]; then
      for name in "${MANAGED_SKILLS[@]}"; do
        echo "  - ${name}"
      done
    else
      echo "  (none)"
    fi
  else
    echo "  (none)"
  fi
  exit 0
fi

if [[ "${ACTION}" == "uninstall" ]]; then
  if [[ ! -e "${MANIFEST_PATH}" && ! -L "${MANIFEST_PATH}" ]]; then
    echo "No managed Cyber Range skill manifest found at ${MANIFEST_PATH}; nothing to uninstall."
    exit 0
  fi
  # Command substitution ensures non-zero exit (foreign/corrupt manifest) aborts immediately under set -e
  manifest_out="$(read_manifest_skills)"
  load_lines_into_array "${manifest_out}" MANAGED_SKILLS

  echo "Uninstall plan (dest=${DEST_DIR}, dry_run=${DRY_RUN}):"
  if [[ "${#MANAGED_SKILLS[@]}" -gt 0 ]]; then
    for skill in "${MANAGED_SKILLS[@]}"; do
      if [[ -e "${DEST_DIR}/${skill}" || -L "${DEST_DIR}/${skill}" ]]; then
        echo "  [remove] ${skill}"
      else
        echo "  [skip-missing] ${skill}"
      fi
    done
  fi
  echo "  [remove-manifest] ${MANIFEST_NAME}"

  if [[ "${DRY_RUN}" -eq 1 ]]; then
    exit 0
  fi

  if [[ "${#MANAGED_SKILLS[@]}" -gt 0 ]]; then
    for skill in "${MANAGED_SKILLS[@]}"; do
      if [[ -e "${DEST_DIR}/${skill}" || -L "${DEST_DIR}/${skill}" ]]; then
        rm -rf "${DEST_DIR:?}/${skill}"
      fi
    done
  fi
  rm -f "${MANIFEST_PATH}"
  echo "Uninstalled ${#MANAGED_SKILLS[@]} managed Cyber Range skill(s) from ${DEST_DIR}."
  exit 0
fi

# Install / upgrade path
source_out="$(discover_source_skills)"
load_lines_into_array "${source_out}" SOURCE_SKILLS

PREV_MANAGED=()
if [[ -e "${MANIFEST_PATH}" || -L "${MANIFEST_PATH}" ]]; then
  manifest_out="$(read_manifest_skills)"
  load_lines_into_array "${manifest_out}" PREV_MANAGED
fi

UNMANAGED_CONFLICTS=()
for skill in "${SOURCE_SKILLS[@]}"; do
  if [[ -e "${DEST_DIR}/${skill}" || -L "${DEST_DIR}/${skill}" ]]; then
    if [[ "${#PREV_MANAGED[@]}" -eq 0 ]] || ! is_in_array "${skill}" "${PREV_MANAGED[@]}"; then
      UNMANAGED_CONFLICTS+=("${skill}")
    fi
  fi
done

if [[ "${#UNMANAGED_CONFLICTS[@]}" -gt 0 && "${FORCE}" -eq 0 ]]; then
  echo "Error: unmanaged pre-existing target(s) found in ${DEST_DIR}: ${UNMANAGED_CONFLICTS[*]}" >&2
  echo "Refusing to overwrite without --force. Inspect them or re-run with --force to back them up and replace." >&2
  exit 1
fi

BACKUP_STAMP="$(date -u +%Y%m%dT%H%M%SZ)-$$"
FORCE_BACKUP_DIR="${DEST_DIR}/.cyber-range-skill-backups/${BACKUP_STAMP}"

echo "Install plan (dest=${DEST_DIR}, dry_run=${DRY_RUN}, force=${FORCE}):"
for skill in "${SOURCE_SKILLS[@]}"; do
  if [[ -e "${DEST_DIR}/${skill}" || -L "${DEST_DIR}/${skill}" ]]; then
    if [[ "${#PREV_MANAGED[@]}" -gt 0 ]] && is_in_array "${skill}" "${PREV_MANAGED[@]}"; then
      echo "  [upgrade] ${skill}"
    else
      echo "  [replace-with-backup] ${skill} -> ${FORCE_BACKUP_DIR}/${skill}"
    fi
  else
    echo "  [install] ${skill}"
  fi
done
if [[ "${#PREV_MANAGED[@]}" -gt 0 ]]; then
  for old_skill in "${PREV_MANAGED[@]}"; do
    if ! is_in_array "${old_skill}" "${SOURCE_SKILLS[@]}"; then
      echo "  [prune-retired] ${old_skill}"
    fi
  done
fi
echo "  [write-manifest] ${MANIFEST_NAME}"

if [[ "${DRY_RUN}" -eq 1 ]]; then
  exit 0
fi

mkdir -p "${DEST_DIR}"
STAGE_DIR="$(mktemp -d "${DEST_DIR}/.cr-skills-stage.XXXXXX")"
BACKUP_DIR="$(mktemp -d "${DEST_DIR}/.cr-skills-backup.XXXXXX")"
INSTALLED_NOW=()
USED_FORCE_BACKUP=0

rollback() {
  local s
  if [[ "${#INSTALLED_NOW[@]}" -gt 0 ]]; then
    for s in "${INSTALLED_NOW[@]}"; do
      rm -rf "${DEST_DIR:?}/${s}"
    done
  fi
  local backed
  for backed in "${BACKUP_DIR}"/cyber-range-*; do
    if [[ -e "${backed}" || -L "${backed}" ]]; then
      s="$(basename "${backed}")"
      rm -rf "${DEST_DIR:?}/${s}"
      mv "${backed}" "${DEST_DIR}/${s}"
    fi
  done
  if [[ "${USED_FORCE_BACKUP}" -eq 1 && -d "${FORCE_BACKUP_DIR}" ]]; then
    for backed in "${FORCE_BACKUP_DIR}"/cyber-range-*; do
      if [[ -e "${backed}" || -L "${backed}" ]]; then
        s="$(basename "${backed}")"
        rm -rf "${DEST_DIR:?}/${s}"
        mv "${backed}" "${DEST_DIR}/${s}"
      fi
    done
    rmdir "${FORCE_BACKUP_DIR}" 2>/dev/null || true
  fi
  rm -rf "${STAGE_DIR}" "${BACKUP_DIR}"
}

trap 'rollback; echo "Error: install failed; rolled back changes." >&2; exit 1' ERR

for skill in "${SOURCE_SKILLS[@]}"; do
  cp -R "${SOURCE_DIR}/${skill}" "${STAGE_DIR}/${skill}"
done

for skill in "${SOURCE_SKILLS[@]}"; do
  if [[ -e "${DEST_DIR}/${skill}" || -L "${DEST_DIR}/${skill}" ]]; then
    if [[ "${#PREV_MANAGED[@]}" -gt 0 ]] && is_in_array "${skill}" "${PREV_MANAGED[@]}"; then
      mv "${DEST_DIR}/${skill}" "${BACKUP_DIR}/${skill}"
    else
      mkdir -p "${FORCE_BACKUP_DIR}"
      USED_FORCE_BACKUP=1
      mv "${DEST_DIR}/${skill}" "${FORCE_BACKUP_DIR}/${skill}"
    fi
  fi
  mv "${STAGE_DIR}/${skill}" "${DEST_DIR}/${skill}"
  INSTALLED_NOW+=("${skill}")
done

if [[ "${#PREV_MANAGED[@]}" -gt 0 ]]; then
  for old_skill in "${PREV_MANAGED[@]}"; do
    if ! is_in_array "${old_skill}" "${SOURCE_SKILLS[@]}" && [[ -e "${DEST_DIR}/${old_skill}" || -L "${DEST_DIR}/${old_skill}" ]]; then
      rm -rf "${DEST_DIR:?}/${old_skill}"
    fi
  done
fi

write_manifest "${MANIFEST_PATH}" "${SOURCE_SKILLS[@]}"

trap - ERR
rm -rf "${STAGE_DIR}" "${BACKUP_DIR}"
if [[ "${USED_FORCE_BACKUP}" -eq 1 ]]; then
  echo "Preserved unmanaged pre-existing backup(s) under ${FORCE_BACKUP_DIR}."
fi
echo "Installed ${#SOURCE_SKILLS[@]} Cyber Range skill(s) into ${DEST_DIR}."
