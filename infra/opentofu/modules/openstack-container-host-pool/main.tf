locals {
  management_network_name = coalesce(
    var.management_network_name,
    "${var.resource_name_prefix}-mgmt-net",
  )

  management_network_id = var.create_management_network ? openstack_networking_network_v2.management[0].id : var.existing_management_network_id
  management_subnet_id  = var.create_management_network ? openstack_networking_subnet_v2.management[0].id : var.existing_management_subnet_id

  management_security_group_id = var.create_management_security_group ? openstack_networking_secgroup_v2.management[0].id : var.existing_management_security_group_id

  keypair_name = var.create_keypair ? openstack_compute_keypair_v2.pool[0].name : var.existing_keypair_name

  server_group_id = var.create_server_group ? openstack_compute_servergroup_v2.pool[0].id : var.existing_server_group_id

  base_neutron_tags = distinct(concat(
    [
      "CreatedBy=cyber-range-platform",
      "ContainerHostPoolId=${var.pool_id}",
      "PlatformResourceType=container-host-pool-foundation",
    ],
    var.neutron_tags,
  ))

  control_plane_cidr_map = var.create_management_security_group ? {
    for idx, cidr in var.control_plane_cidrs :
    format("cidr-%02d", idx) => cidr
  } : {}

  tcp_forward_source_cidr_map = var.create_management_security_group && var.allow_single_container_tcp_forward_ports ? {
    for idx, cidr in var.single_container_tcp_forward_source_cidrs :
    format("tcp-src-%02d", idx) => cidr
  } : {}
}

# NOTE (Architecture Redline #7):
# This OpenTofu module intentionally manages ONLY durable shared pool infrastructure
# (management network/subnet, management security group, SSH keypair, Nova anti-affinity server group).
# Ephemeral warm/leased/shared container host VMs are dynamically created, reconciled, leased, and
# destroyed by ContainerHostPoolService via Nova API to prevent OpenTofu state drift.

resource "openstack_networking_network_v2" "management" {
  count = var.create_management_network ? 1 : 0

  name           = local.management_network_name
  description    = "Protected management network for OpenStack container host pool ${var.pool_id}"
  admin_state_up = true
  tags           = local.base_neutron_tags
}

resource "openstack_networking_subnet_v2" "management" {
  count = var.create_management_network ? 1 : 0

  name            = "${var.resource_name_prefix}-mgmt-subnet"
  description     = "Management subnet for OpenStack container host pool ${var.pool_id}"
  network_id      = openstack_networking_network_v2.management[0].id
  cidr            = var.management_subnet_cidr
  ip_version      = 4
  gateway_ip      = var.management_gateway_ip
  enable_dhcp     = var.management_enable_dhcp
  dns_nameservers = length(var.management_dns_nameservers) > 0 ? var.management_dns_nameservers : null
  tags            = local.base_neutron_tags

  dynamic "allocation_pool" {
    for_each = var.management_allocation_pools
    content {
      start = allocation_pool.value.start
      end   = allocation_pool.value.end
    }
  }
}

resource "openstack_networking_router_interface_v2" "management" {
  count = var.create_management_network && var.management_router_id != null && trimspace(var.management_router_id) != "" ? 1 : 0

  router_id = var.management_router_id
  subnet_id = openstack_networking_subnet_v2.management[0].id
}

resource "openstack_networking_secgroup_v2" "management" {
  count = var.create_management_security_group ? 1 : 0

  name                 = "${var.resource_name_prefix}-mgmt-sg"
  description          = "Restricts Docker mTLS (${var.docker_tls_port}), Caddy proxy ports (${var.single_container_proxy_port_min}-${var.single_container_proxy_port_max}), TCP forward ports (${var.single_container_tcp_forward_port_min}-${var.single_container_tcp_forward_port_max}), and SSH"
  delete_default_rules = false
  tags                 = local.base_neutron_tags
}

resource "openstack_networking_secgroup_rule_v2" "docker_mtls_ingress" {
  for_each = local.control_plane_cidr_map

  direction         = "ingress"
  ethertype         = "IPv4"
  protocol          = "tcp"
  port_range_min    = var.docker_tls_port
  port_range_max    = var.docker_tls_port
  remote_ip_prefix  = each.value
  security_group_id = openstack_networking_secgroup_v2.management[0].id
  description       = "Allow Docker mTLS from control plane ${each.value}"
}

resource "openstack_networking_secgroup_rule_v2" "single_container_proxy_ingress" {
  for_each = var.allow_single_container_proxy_ports ? local.control_plane_cidr_map : {}

  direction         = "ingress"
  ethertype         = "IPv4"
  protocol          = "tcp"
  port_range_min    = var.single_container_proxy_port_min
  port_range_max    = var.single_container_proxy_port_max
  remote_ip_prefix  = each.value
  security_group_id = openstack_networking_secgroup_v2.management[0].id
  description       = "Allow platform Caddy reverse proxy to single-container HTTP/WS high ports from ${each.value}"
}

resource "openstack_networking_secgroup_rule_v2" "single_container_tcp_forward_ingress" {
  for_each = local.tcp_forward_source_cidr_map

  direction         = "ingress"
  ethertype         = "IPv4"
  protocol          = "tcp"
  port_range_min    = var.single_container_tcp_forward_port_min
  port_range_max    = var.single_container_tcp_forward_port_max
  remote_ip_prefix  = each.value
  security_group_id = openstack_networking_secgroup_v2.management[0].id
  description       = "Allow Neutron Floating IP TCP port-forwarding ingress to dedicated single-container TCP range from ${each.value}"
}

resource "openstack_networking_secgroup_rule_v2" "ssh_ingress" {
  for_each = var.allow_ssh ? local.control_plane_cidr_map : {}

  direction         = "ingress"
  ethertype         = "IPv4"
  protocol          = "tcp"
  port_range_min    = var.ssh_port
  port_range_max    = var.ssh_port
  remote_ip_prefix  = each.value
  security_group_id = openstack_networking_secgroup_v2.management[0].id
  description       = "Allow SSH management from control plane ${each.value}"
}

resource "openstack_networking_secgroup_rule_v2" "icmp_ingress" {
  for_each = var.allow_icmp_from_control_plane ? local.control_plane_cidr_map : {}

  direction         = "ingress"
  ethertype         = "IPv4"
  protocol          = "icmp"
  remote_ip_prefix  = each.value
  security_group_id = openstack_networking_secgroup_v2.management[0].id
  description       = "Allow ICMP probe from control plane ${each.value}"
}

resource "openstack_compute_keypair_v2" "pool" {
  count = var.create_keypair ? 1 : 0

  name       = "${var.resource_name_prefix}-keypair"
  public_key = var.ssh_public_key
}

resource "openstack_compute_servergroup_v2" "pool" {
  count = var.create_server_group ? 1 : 0

  name     = "${var.resource_name_prefix}-sg-group"
  policies = [var.server_group_policy]
}

check "flavor_default_configured" {
  assert {
    condition     = (var.default_flavor_id != null && trimspace(var.default_flavor_id) != "") || (var.default_flavor_name != null && trimspace(var.default_flavor_name) != "")
    error_message = "Either default_flavor_id or default_flavor_name should be provided for runtime container host provisioning."
  }
}
