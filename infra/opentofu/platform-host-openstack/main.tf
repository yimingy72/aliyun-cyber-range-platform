locals {
  base_metadata = merge(
    {
      PlatformManaged = "true"
      CreatedBy       = "cyber-range-platform"
      CloudProvider   = "openstack"
      PlatformRole    = "platform-host"
    },
    var.tags,
  )

  neutron_tags = toset([
    for k, v in local.base_metadata :
    substr(replace("${k}=${v}", ",", "_"), 0, 60)
    if trimspace(v) != ""
  ])

  effective_network_id = var.create_network ? openstack_networking_network_v2.platform[0].id : trimspace(var.existing_network_id)
  effective_subnet_id  = var.create_network ? openstack_networking_subnet_v2.platform[0].id : trimspace(var.existing_subnet_id)
  effective_router_id  = var.create_network ? openstack_networking_router_v2.platform[0].id : null

  create_data_volume       = trimspace(var.existing_data_volume_id) == ""
  effective_data_volume_id = local.create_data_volume ? openstack_blockstorage_volume_v3.data[0].id : trimspace(var.existing_data_volume_id)

  need_external_network_id_lookup = (
    var.create_network &&
    trimspace(var.external_network_id) == "" &&
    trimspace(var.external_network_name) != ""
  )

  effective_external_network_id = trimspace(var.external_network_id) != "" ? trimspace(var.external_network_id) : (
    local.need_external_network_id_lookup ? data.openstack_networking_network_v2.external_by_name[0].id : ""
  )

  need_external_network_name_lookup = (
    var.allocate_floating_ip &&
    trimspace(var.external_network_name) == "" &&
    trimspace(var.external_network_id) != ""
  )

  resolved_floating_ip_pool = trimspace(var.external_network_name) != "" ? trimspace(var.external_network_name) : (
    local.need_external_network_name_lookup ? (
      try(data.openstack_networking_network_v2.external_by_id[0].name, null) != null ? trimspace(data.openstack_networking_network_v2.external_by_id[0].name) : ""
    ) : ""
  )

  associate_floating_ip = var.allocate_floating_ip || trimspace(var.existing_floating_ip) != ""
  effective_floating_ip = var.allocate_floating_ip ? openstack_networking_floatingip_v2.platform[0].address : (
    trimspace(var.existing_floating_ip) != "" ? trimspace(var.existing_floating_ip) : null
  )

  ssh_rules = {
    for idx, cidr in var.ssh_allowed_cidrs :
    format("ssh-%02d", idx) => {
      cidr        = cidr
      port_min    = 22
      port_max    = 22
      protocol    = "tcp"
      description = "Platform host SSH"
    }
  }

  http_rules = {
    for idx, cidr in var.http_allowed_cidrs :
    format("http-%02d", idx) => {
      cidr        = cidr
      port_min    = 80
      port_max    = 80
      protocol    = "tcp"
      description = "Platform host HTTP"
    }
  }

  https_rules = {
    for idx, cidr in var.https_allowed_cidrs :
    format("https-%02d", idx) => {
      cidr        = cidr
      port_min    = 443
      port_max    = 443
      protocol    = "tcp"
      description = "Platform host HTTPS"
    }
  }

  extra_rules = {
    for r in var.extra_ingress_rules :
    "extra-${r.key}" => {
      cidr        = r.cidr
      port_min    = lower(r.protocol) == "icmp" ? null : r.port_min
      port_max    = lower(r.protocol) == "icmp" ? null : (r.port_max != null ? r.port_max : r.port_min)
      protocol    = lower(r.protocol)
      description = r.description != "" ? r.description : "Custom rule ${r.key}"
    }
  }

  all_ingress_rules = merge(local.ssh_rules, local.http_rules, local.https_rules, local.extra_rules)

  cloud_init_rendered = templatefile("${path.module}/templates/cloud-init.yaml.tftpl", {
    timezone                        = var.timezone
    ssh_user                        = var.ssh_user
    admin_ssh_public_keys           = var.admin_ssh_public_keys
    data_volume_id                  = local.effective_data_volume_id
    data_volume_device              = var.data_volume_device
    data_mount_path                 = var.data_mount_path
    install_docker                  = var.install_docker
    docker_apt_repo_url             = var.docker_apt_repo_url
    docker_registry_mirrors         = var.docker_registry_mirrors
    docker_data_root_on_data_volume = var.docker_data_root_on_data_volume
  })
}

data "openstack_networking_network_v2" "external_by_id" {
  count      = local.need_external_network_name_lookup ? 1 : 0
  network_id = var.external_network_id
}

data "openstack_networking_network_v2" "external_by_name" {
  count    = local.need_external_network_id_lookup ? 1 : 0
  name     = trimspace(var.external_network_name)
  external = true
}

# -----------------------------------------------------------------------------
# Optional Dedicated Network, Subnet, and SNAT Router
# -----------------------------------------------------------------------------

resource "openstack_networking_network_v2" "platform" {
  count = var.create_network ? 1 : 0

  name           = "${var.resource_name_prefix}-net"
  description    = "Cyber Range platform host network"
  admin_state_up = true
  tags           = setunion(local.neutron_tags, toset(["PlatformResourceType=network"]))
}

resource "openstack_networking_subnet_v2" "platform" {
  count = var.create_network ? 1 : 0

  name            = "${var.resource_name_prefix}-subnet"
  description     = "Cyber Range platform host subnet"
  network_id      = openstack_networking_network_v2.platform[0].id
  cidr            = var.subnet_cidr
  ip_version      = 4
  enable_dhcp     = true
  dns_nameservers = var.dns_nameservers
  tags            = setunion(local.neutron_tags, toset(["PlatformResourceType=subnet"]))
}

resource "openstack_networking_router_v2" "platform" {
  count = var.create_network ? 1 : 0

  name                = "${var.resource_name_prefix}-router"
  description         = "Cyber Range platform host router"
  admin_state_up      = true
  external_network_id = local.effective_external_network_id != "" ? local.effective_external_network_id : null
  # Omit enable_snat so non-admin tenants use Neutron's default enable_snat_by_default = True without triggering 403 Forbidden.
  enable_snat = null
  tags        = setunion(local.neutron_tags, toset(["PlatformResourceType=router"]))
}

resource "openstack_networking_router_interface_v2" "platform" {
  count = var.create_network ? 1 : 0

  router_id = openstack_networking_router_v2.platform[0].id
  subnet_id = openstack_networking_subnet_v2.platform[0].id
}

# -----------------------------------------------------------------------------
# Security Group (22 / 80 / 443 + optional custom ingress; open IPv4 egress)
# -----------------------------------------------------------------------------

resource "openstack_networking_secgroup_v2" "platform" {
  name                 = "${var.resource_name_prefix}-sg"
  description          = "Cyber Range platform host security group"
  delete_default_rules = true
  tags                 = setunion(local.neutron_tags, toset(["PlatformResourceType=security-group"]))
}

resource "openstack_networking_secgroup_rule_v2" "ingress" {
  for_each = local.all_ingress_rules

  direction         = "ingress"
  ethertype         = "IPv4"
  protocol          = each.value.protocol
  port_range_min    = each.value.port_min
  port_range_max    = each.value.port_max
  remote_ip_prefix  = each.value.cidr
  description       = each.value.description
  security_group_id = openstack_networking_secgroup_v2.platform.id
}

resource "openstack_networking_secgroup_rule_v2" "ingress_icmp" {
  count = var.allow_icmp ? 1 : 0

  direction         = "ingress"
  ethertype         = "IPv4"
  protocol          = "icmp"
  remote_ip_prefix  = "0.0.0.0/0"
  description       = "Allow IPv4 ICMP"
  security_group_id = openstack_networking_secgroup_v2.platform.id
}

resource "openstack_networking_secgroup_rule_v2" "egress_all" {
  direction         = "egress"
  ethertype         = "IPv4"
  remote_ip_prefix  = "0.0.0.0/0"
  description       = "Allow all IPv4 egress for OpenStack control plane and noVNC"
  security_group_id = openstack_networking_secgroup_v2.platform.id
}

# -----------------------------------------------------------------------------
# Neutron Port & Persistent Cinder Data Volume
# -----------------------------------------------------------------------------

resource "openstack_networking_port_v2" "platform" {
  name               = "${var.resource_name_prefix}-port"
  description        = "Cyber Range platform host primary NIC"
  network_id         = local.effective_network_id
  admin_state_up     = true
  security_group_ids = toset([openstack_networking_secgroup_v2.platform.id])
  tags               = setunion(local.neutron_tags, toset(["PlatformResourceType=port"]))

  fixed_ip {
    subnet_id  = local.effective_subnet_id
    ip_address = trimspace(var.fixed_ip) != "" ? trimspace(var.fixed_ip) : null
  }

  depends_on = [
    openstack_networking_secgroup_rule_v2.ingress,
    openstack_networking_secgroup_rule_v2.egress_all,
  ]

  lifecycle {
    precondition {
      condition     = var.create_network || (trimspace(var.existing_network_id) != "" && trimspace(var.existing_subnet_id) != "")
      error_message = "When create_network = false, both existing_network_id and existing_subnet_id must be provided."
    }
  }
}

resource "openstack_blockstorage_volume_v3" "data" {
  count = local.create_data_volume ? 1 : 0

  name                 = "${var.resource_name_prefix}-data"
  description          = "Persistent data volume for Cyber Range platform (Postgres, Keycloak, OpenTofu workspaces, attachments, provider mirror)"
  size                 = var.data_volume_size_gb
  volume_type          = trimspace(var.data_volume_type) != "" ? trimspace(var.data_volume_type) : null
  availability_zone    = trimspace(var.availability_zone) != "" ? trimspace(var.availability_zone) : null
  enable_online_resize = true
  metadata             = merge(local.base_metadata, { PlatformResourceType = "cinder-data-volume" })
}

# -----------------------------------------------------------------------------
# Compute Instance (Atomic Boot-Time Data Volume Attachment via block_device)
# -----------------------------------------------------------------------------

resource "openstack_compute_instance_v2" "platform" {
  name              = var.instance_name
  image_id          = null
  flavor_id         = trimspace(var.flavor_id) != "" ? trimspace(var.flavor_id) : null
  flavor_name       = trimspace(var.flavor_id) == "" && trimspace(var.flavor_name) != "" ? trimspace(var.flavor_name) : null
  availability_zone = trimspace(var.availability_zone) != "" ? trimspace(var.availability_zone) : null
  key_pair          = trimspace(var.key_pair) != "" ? trimspace(var.key_pair) : null
  config_drive      = var.config_drive
  user_data         = local.cloud_init_rendered
  metadata          = merge(local.base_metadata, { PlatformResourceType = "platform-host-vm" })

  # Root boot disk (ephemeral local disk or Cinder volume depending on boot_from_volume).
  block_device {
    uuid                  = var.image_id
    source_type           = "image"
    destination_type      = var.boot_from_volume ? "volume" : "local"
    volume_size           = var.boot_from_volume ? var.root_volume_size_gb : null
    volume_type           = var.boot_from_volume && trimspace(var.root_volume_type) != "" ? trimspace(var.root_volume_type) : null
    boot_index            = 0
    delete_on_termination = true
  }

  # Persistent Cinder data volume attached atomically at boot (eliminates post-boot attachment race with cloud-init).
  block_device {
    uuid                  = local.effective_data_volume_id
    source_type           = "volume"
    destination_type      = "volume"
    boot_index            = -1
    delete_on_termination = false
  }

  network {
    port           = openstack_networking_port_v2.platform.id
    access_network = true
  }

  vendor_options {
    detach_ports_before_destroy = true
  }

  lifecycle {
    # Prevent ForceNew host replacement when SSH keys, timezone, or mirror settings change after initial bootstrap.
    ignore_changes = [user_data]

    precondition {
      condition     = trimspace(var.flavor_id) != "" || trimspace(var.flavor_name) != ""
      error_message = "Either flavor_id or flavor_name must be provided."
    }
  }
}

# -----------------------------------------------------------------------------
# Floating IP Allocation & Association
# -----------------------------------------------------------------------------

resource "openstack_networking_floatingip_v2" "platform" {
  count = var.allocate_floating_ip ? 1 : 0

  pool        = local.resolved_floating_ip_pool
  description = "Cyber Range platform host Floating IP"
  tags        = setunion(local.neutron_tags, toset(["PlatformResourceType=floating-ip"]))

  lifecycle {
    precondition {
      condition     = length(trimspace(local.resolved_floating_ip_pool)) > 0
      error_message = "external_network_name (or external_network_id) is required when allocate_floating_ip = true."
    }
  }
}

resource "openstack_networking_floatingip_associate_v2" "platform" {
  count = local.associate_floating_ip ? 1 : 0

  floating_ip = local.effective_floating_ip
  port_id     = openstack_networking_port_v2.platform.id
  fixed_ip    = trimspace(var.fixed_ip) != "" ? trimspace(var.fixed_ip) : null

  depends_on = [
    openstack_networking_router_interface_v2.platform,
    openstack_compute_instance_v2.platform,
  ]
}
