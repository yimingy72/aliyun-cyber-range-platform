# OpenStack Platform Host Deployment (OpenTofu)

Provisions a standalone OpenStack VM (recommended **8 vCPU / 16 GiB RAM, Ubuntu 24.04 LTS**) with a persistent Cinder data volume (`/data/cyber-range`) to host the Cyber Range teaching & competition platform (`docker-compose.yml`, Postgres, Keycloak, OpenTofu workspaces, teaching attachments, and offline provider mirror).

## What Gets Created

- **Network** (`create_network = true`): Neutron network, IPv4 subnet with DHCP/DNS, external SNAT router, and router interface. Set `create_network = false` and pass `existing_network_id` + `existing_subnet_id` to reuse an existing project network.
- **Security Group**: `delete_default_rules = true`; allows TCP `22` (`ssh_allowed_cidrs`), `80` (`http_allowed_cidrs`), `443` (`https_allowed_cidrs`), optional ICMP and `extra_ingress_rules`, plus full IPv4 egress for OpenStack control plane APIs and noVNC.
- **Persistent Cinder Data Volume**: `openstack_blockstorage_volume_v3` (default `150 GiB`, attached to `/dev/vdb`). Pass `existing_data_volume_id` to re-attach an existing volume during host rebuilds.
- **Cloud-init Bootstrap (`templates/cloud-init.yaml.tftpl`)**:
  - Safely locates the attached Cinder volume and inspects `blkid` before formatting — **only formats blank disks**, never overwrites existing data.
  - Persists a `UUID=... /data/cyber-range ... defaults,nofail,x-systemd.device-timeout=30 0 2` entry in `/etc/fstab`.
  - Initializes `/data/cyber-range/{postgres,keycloak-postgres,opentofu-workspaces,teaching-attachments,provider-mirror,backups}`.
  - Installs Docker Engine + Docker Compose v2 plugin (configurable `docker_apt_repo_url` and `docker_registry_mirrors`; set `install_docker = false` for air-gapped golden images).
  - Applies baseline `sysctl` tuning and log rotation.

## Quick Start

```sh
cd infra/opentofu/platform-host-openstack
cp terraform.tfvars.example terraform.tfvars
# Edit terraform.tfvars and export OS_* OpenStack credentials (or set openstack_cloud)

tofu init
tofu plan -out=platform-host.tfplan
tofu apply platform-host.tfplan
```

## Validation

```sh
tofu fmt -check -recursive infra/opentofu/platform-host-openstack
tofu -chdir=infra/opentofu/platform-host-openstack init -backend=false
tofu -chdir=infra/opentofu/platform-host-openstack validate
tofu -chdir=infra/opentofu/platform-host-openstack test -no-color
```
