output "network_id" {
  description = "Created Neutron network ID for the shared single-instance network."
  value       = openstack_networking_network_v2.shared.id
}

output "subnet_id" {
  description = "Created Neutron subnet ID for the shared single-instance network."
  value       = openstack_networking_subnet_v2.shared.id
}

output "router_id" {
  description = "Created Neutron router ID attached to the external network."
  value       = openstack_networking_router_v2.shared.id
}

output "router_interface_id" {
  description = "Created Neutron router interface ID connecting the shared subnet to the router."
  value       = openstack_networking_router_interface_v2.shared.id
}

output "security_group_id" {
  description = "Created Neutron security group ID shared by single-instance VMs."
  value       = openstack_networking_secgroup_v2.shared.id
  depends_on = [
    openstack_networking_secgroup_rule_v2.ingress,
    openstack_networking_secgroup_rule_v2.egress_all,
  ]
}

output "security_group_name" {
  description = "Created Neutron security group name."
  value       = openstack_networking_secgroup_v2.shared.name
}

output "vpc_id" {
  description = "Multi-cloud compatibility alias mapped to network_id."
  value       = openstack_networking_network_v2.shared.id
}

output "vpc_cidr" {
  description = "Logical IPv4 CIDR envelope configured for the shared single-instance network."
  value       = var.vpc_cidr
}

output "vswitch_id" {
  description = "Multi-cloud compatibility alias mapped to subnet_id."
  value       = openstack_networking_subnet_v2.shared.id
}

output "vswitch_ids" {
  description = "Multi-cloud compatibility list containing subnet_id."
  value       = [openstack_networking_subnet_v2.shared.id]
}

output "subnet_cidr" {
  description = "IPv4 CIDR block assigned to the shared Neutron subnet."
  value       = var.subnet_cidr
}

output "external_network_id" {
  description = "External Neutron network ID attached as the router gateway."
  value       = var.external_network_id
}

output "external_network_name" {
  description = "Optional external Neutron network name forwarded for Floating IP pool lookup."
  value       = var.external_network_name
}

output "network_profile" {
  description = "Structured network profile consumed by SingleInstanceNetworkService."
  value = {
    cloud_provider           = "openstack"
    cloud_account_uid        = var.cloud_account_uid
    cloud_account_context_id = var.cloud_account_context_id
    region                   = var.region
    zone_id                  = var.zone_id
    network_profile_id       = var.network_profile_id
    creation_intent_id       = var.creation_intent_id
    network_id               = openstack_networking_network_v2.shared.id
    subnet_id                = openstack_networking_subnet_v2.shared.id
    router_id                = openstack_networking_router_v2.shared.id
    router_interface_id      = openstack_networking_router_interface_v2.shared.id
    security_group_id        = openstack_networking_secgroup_v2.shared.id
    vpc_id                   = openstack_networking_network_v2.shared.id
    vswitch_id               = openstack_networking_subnet_v2.shared.id
    vpc_cidr                 = var.vpc_cidr
    subnet_cidr              = var.subnet_cidr
    dns_nameservers          = var.dns_nameservers
    external_network_id      = var.external_network_id
    external_network_name    = var.external_network_name
    enable_snat              = var.enable_snat
  }
  depends_on = [
    openstack_networking_router_interface_v2.shared,
    openstack_networking_secgroup_rule_v2.ingress,
    openstack_networking_secgroup_rule_v2.egress_all,
  ]
}

output "resource_inventory" {
  description = "Complete owned resource inventory for reconciliation and cleanup verification."
  value = {
    cloud_provider          = "openstack"
    cloud_account_uid       = var.cloud_account_uid
    region                  = var.region
    network_profile_id      = var.network_profile_id
    creation_intent_id      = var.creation_intent_id
    network_ids             = [openstack_networking_network_v2.shared.id]
    vpc_ids                 = [openstack_networking_network_v2.shared.id]
    subnet_ids              = [openstack_networking_subnet_v2.shared.id]
    router_ids              = [openstack_networking_router_v2.shared.id]
    router_interface_ids    = [openstack_networking_router_interface_v2.shared.id]
    security_group_ids      = [openstack_networking_secgroup_v2.shared.id]
    security_group_rule_ids = concat([for r in values(openstack_networking_secgroup_rule_v2.ingress) : r.id], openstack_networking_secgroup_rule_v2.egress_all[*].id)
    floating_ip_ids         = []
    eip_ids                 = []
    nat_gateway_ids         = []
  }
}
