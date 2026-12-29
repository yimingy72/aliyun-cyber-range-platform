#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"
SOURCE_DIR="${REPO_ROOT}/skills/multi"
DEST_DIR="${HOME}/.agents/skills"
MANIFEST_NAME=".cyber-range-skills-state.json"

DRY_RUN=0
ACTION="install"

usage() {
  cat <<'EOF'
Usage: install-skills.sh [options]

Install, upgrade, inspect, or uninstall the Cyber Range companion MultiSkill suite.

Options:
  --dest <dir>   Target skills directory (default: ~/.agents/skills)
  --dry-run      Preview planned operations without modifying disk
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

MANIFEST_PATH="${DEST_DIR}/${MANIFEST_NAME}"

discover_source_skills() {
  if [[ ! -d "${SOURCE_DIR}" ]]; then
    echo "Error: source skills directory not found: ${SOURCE_DIR}" >&2
    exit 1
  fi
  local dir
  for dir in "${SOURCE_DIR}"/cyber-range-*; do
    if [[ -d "${dir}" && -f "${dir}/SKILL.md" ]]; then
      basename "${dir}"
    fi
  done | LC_ALL=C sort
}

read_manifest_skills() {
  if [[ ! -f "${MANIFEST_PATH}" ]]; then
    return 0
  fi
  node -e '
    const fs = require("node:fs");
    const raw = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
    if (raw.managedBy !== "aliyun-cyber-range-platform" || !Array.isArray(raw.skills)) {
      process.exit(3);
    }
    for (const s of raw.skills) {
      if (typeof s === "string" && /^[a-z0-9][a-z0-9-]*$/.test(s)) {
        process.stdout.write(s + "\n");
      }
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

if [[ "${ACTION}" == "list" ]]; then
  echo "Source skills (${SOURCE_DIR}):"
  while IFS= read -r name; do
    [[ -n "${name}" ]] && echo "  - ${name}"
  done < <(discover_source_skills)
  echo "Managed installed skills (${DEST_DIR}):"
  if [[ -f "${MANIFEST_PATH}" ]]; then
    while IFS= read -r name; do
      [[ -n "${name}" ]] && echo "  - ${name}"
    done < <(read_manifest_skills)
  else
    echo "  (none)"
  fi
  exit 0
fi

if [[ "${ACTION}" == "uninstall" ]]; then
  if [[ ! -f "${MANIFEST_PATH}" ]]; then
    echo "No managed Cyber Range skill manifest found at ${MANIFEST_PATH}; nothing to uninstall."
    exit 0
  fi
  MANAGED_SKILLS=()
  while IFS= read -r line; do
    [[ -n "${line}" ]] && MANAGED_SKILLS+=("${line}")
  done < <(read_manifest_skills)

  echo "Uninstall plan (dest=${DEST_DIR}, dry_run=${DRY_RUN}):"
  if [[ "${#MANAGED_SKILLS[@]}" -gt 0 ]]; then
    for skill in "${MANAGED_SKILLS[@]}"; do
      if [[ -d "${DEST_DIR}/${skill}" ]]; then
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
      if [[ -d "${DEST_DIR}/${skill}" ]]; then
        rm -rf "${DEST_DIR:?}/${skill}"
      fi
    done
  fi
  rm -f "${MANIFEST_PATH}"
  echo "Uninstalled ${#MANAGED_SKILLS[@]} managed Cyber Range skill(s) from ${DEST_DIR}."
  exit 0
fi

SOURCE_SKILLS=()
while IFS= read -r line; do
  [[ -n "${line}" ]] && SOURCE_SKILLS+=("${line}")
done < <(discover_source_skills)

if [[ "${#SOURCE_SKILLS[@]}" -eq 0 ]]; then
  echo "Error: no skills found under ${SOURCE_DIR}" >&2
  exit 1
fi

PREV_MANAGED=()
if [[ -f "${MANIFEST_PATH}" ]]; then
  while IFS= read -r line; do
    [[ -n "${line}" ]] && PREV_MANAGED+=("${line}")
  done < <(read_manifest_skills)
fi

is_in_array() {
  local needle="$1"
  shift
  local item
  for item in "$@"; do
    [[ "${item}" == "${needle}" ]] && return 0
  done
  return 1
}

echo "Install plan (dest=${DEST_DIR}, dry_run=${DRY_RUN}):"
for skill in "${SOURCE_SKILLS[@]}"; do
  if [[ -d "${DEST_DIR}/${skill}" ]]; then
    if [[ "${#PREV_MANAGED[@]}" -gt 0 ]] && is_in_array "${skill}" "${PREV_MANAGED[@]}"; then
      echo "  [upgrade] ${skill}"
    else
      echo "  [replace-with-backup] ${skill}"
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

rollback() {
  local s
  if [[ "${#INSTALLED_NOW[@]}" -gt 0 ]]; then
    for s in "${INSTALLED_NOW[@]}"; do
      rm -rf "${DEST_DIR:?}/${s}"
      if [[ -d "${BACKUP_DIR}/${s}" ]]; then
        mv "${BACKUP_DIR}/${s}" "${DEST_DIR}/${s}"
      fi
    done
  fi
  rm -rf "${STAGE_DIR}" "${BACKUP_DIR}"
}

trap 'rollback; echo "Error: install failed; rolled back changes." >&2; exit 1' ERR

for skill in "${SOURCE_SKILLS[@]}"; do
  cp -R "${SOURCE_DIR}/${skill}" "${STAGE_DIR}/${skill}"
done

for skill in "${SOURCE_SKILLS[@]}"; do
  if [[ -d "${DEST_DIR}/${skill}" ]]; then
    mv "${DEST_DIR}/${skill}" "${BACKUP_DIR}/${skill}"
  fi
  mv "${STAGE_DIR}/${skill}" "${DEST_DIR}/${skill}"
  INSTALLED_NOW+=("${skill}")
done

if [[ "${#PREV_MANAGED[@]}" -gt 0 ]]; then
  for old_skill in "${PREV_MANAGED[@]}"; do
    if ! is_in_array "${old_skill}" "${SOURCE_SKILLS[@]}" && [[ -d "${DEST_DIR}/${old_skill}" ]]; then
      rm -rf "${DEST_DIR:?}/${old_skill}"
    fi
  done
fi

write_manifest "${MANIFEST_PATH}" "${SOURCE_SKILLS[@]}"

trap - ERR
rm -rf "${STAGE_DIR}" "${BACKUP_DIR}"
echo "Installed ${#SOURCE_SKILLS[@]} Cyber Range skill(s) into ${DEST_DIR}."
