output "members" {
  description = "Structured per-member OpenStack instance, port, IP, and Floating IP outputs keyed by member key."
  value = {
    for key, instance in openstack_compute_instance_v2.members : key => {
      instance_id         = instance.id
      port_id             = openstack_networking_port_v2.members[key].id
      private_ip          = try(openstack_networking_port_v2.members[key].all_fixed_ips[0], "") != "" ? openstack_networking_port_v2.members[key].all_fixed_ips[0] : (trimspace(var.members[key].fixed_ip) != "" ? trimspace(var.members[key].fixed_ip) : instance.access_ip_v4)
      public_ip           = try(openstack_networking_floatingip_v2.members[key].address, "")
      floating_ip_id      = try(openstack_networking_floatingip_v2.members[key].id, null)
      floating_ip_address = try(openstack_networking_floatingip_v2.members[key].address, null)
      availability_zone   = instance.availability_zone
      flavor_id           = instance.flavor_id
      flavor_name         = instance.flavor_name
      boot_from_volume    = var.members[key].boot_from_volume
      status              = try(instance.power_state, "") != "" ? instance.power_state : "active"
      owner_user_id       = var.members[key].owner_user_id
      creation_intent_id  = var.members[key].creation_intent_id != "" ? var.members[key].creation_intent_id : lookup(var.members[key].tags, "CreationIntentId", "")
    }
  }
  depends_on = [openstack_networking_floatingip_associate_v2.members]
}

output "resource_inventory" {
  description = "Complete batch-owned and referenced network resource inventory."
  value = {
    cloud_provider              = "openstack"
    cloud_account_uid           = var.cloud_account_uid
    region                      = var.region
    batch_id                    = var.batch_id
    host_ids                    = [for instance in values(openstack_compute_instance_v2.members) : instance.id]
    port_ids                    = [for port in values(openstack_networking_port_v2.members) : port.id]
    floating_ip_ids             = [for fip in values(openstack_networking_floatingip_v2.members) : fip.id]
    floating_ip_association_ids = [for assoc in values(openstack_networking_floatingip_associate_v2.members) : assoc.id]
    # Shared network IDs are references owned by openstack-single-instance-network, not by this batch workspace.
    referenced_network = {
      network_id            = var.network_id
      vpc_id                = var.network_id
      subnet_ids            = distinct(compact(concat([trimspace(var.subnet_id)], [for member in values(var.members) : trimspace(member.subnet_id)])))
      security_group_id     = var.security_group_id
      security_group_ids    = local.default_security_group_ids
      external_network_name = var.external_network_name
      external_network_id   = var.external_network_id
    }
    owned_network = {
      network_ids        = []
      vpc_ids            = []
      subnet_ids         = []
      router_ids         = []
      security_group_ids = []
      port_ids           = [for port in values(openstack_networking_port_v2.members) : port.id]
      floating_ip_ids    = [for fip in values(openstack_networking_floatingip_v2.members) : fip.id]
      eip_ids            = [for fip in values(openstack_networking_floatingip_v2.members) : fip.id]
      nat_gateway_ids    = []
    }
  }
}
