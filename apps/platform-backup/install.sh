#!/bin/sh
set -eu
# Run on the Linux Docker host for the installation being managed.
project=${1:?pass the Docker Compose project name}
case "$project" in *[!a-zA-Z0-9_-]*|'') exit 2;; esac
base=/opt/cyber-range-platform-backup
source_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
install -d -m 0755 "$base" /var/lib/cyber-range-backup/runtime/business
install -d -m 0700 /var/lib/cyber-range-backup/private
for file in agent.py database.py objects.py installation.py bundle.py receipt.py first_admin.py requirements.txt; do install -m 0644 "$source_dir/$file" "$base/$file"; done
locations=${2:-"$source_dir/../../deploy/current-system/platform-backup-locations.json"}
if [ -f "$locations" ]; then
    install -m 0644 "$locations" "$base/platform-backup-locations.json"
fi
python3 -m venv "$base/venv"
"$base/venv/bin/pip" --disable-pip-version-check install -r "$base/requirements.txt"
cat >/etc/systemd/system/cyber-range-platform-backup.service <<EOF
[Unit]
Description=Cyber range platform backup and fresh-install recovery
After=docker.service
Requires=docker.service
[Service]
Type=simple
Environment=PLATFORM_BACKUP_PROJECT=$project
Environment=PYTHONDONTWRITEBYTECODE=1
ExecStart=$base/venv/bin/python $base/agent.py
Restart=on-failure
RestartSec=5
RuntimeDirectory=cyber-range-backup
RuntimeDirectoryMode=0755
RuntimeDirectoryPreserve=yes
UMask=0077
PrivateTmp=yes
NoNewPrivileges=yes
[Install]
WantedBy=multi-user.target
EOF
systemctl daemon-reload
systemctl enable cyber-range-platform-backup.service
systemctl restart cyber-range-platform-backup.service
