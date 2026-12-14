output "vpc_id" {
  description = "Compatibility alias mapped to the primary/entry zone Neutron network ID."
  value       = openstack_networking_network_v2.zones[local.primary_zone_key].id
}

output "network_ids" {
  description = "Created Neutron network IDs keyed by zone_key."
  value       = { for key, net in openstack_networking_network_v2.zones : key => net.id }
}

output "subnet_ids" {
  description = "Created Neutron subnet IDs keyed by zone_key."
  value       = { for key, sub in openstack_networking_subnet_v2.zones : key => sub.id }
}

output "router_id" {
  description = "Primary Neutron router ID (external router if created, otherwise internal router)."
  value       = local.need_external_router ? openstack_networking_router_v2.external[0].id : (local.need_internal_router ? openstack_networking_router_v2.internal[0].id : null)
}

output "external_router_id" {
  description = "External SNAT/Floating-IP Neutron router ID, or null for pure-private topologies."
  value       = local.need_external_router ? openstack_networking_router_v2.external[0].id : null
}

output "internal_router_id" {
  description = "Isolated internal Neutron router ID for non-SNAT zones, or null when not created."
  value       = local.need_internal_router ? openstack_networking_router_v2.internal[0].id : null
}

output "security_group_ids" {
  description = "Created per-NIC Neutron security group IDs keyed by nic_key."
  value       = { for key, sg in openstack_networking_secgroup_v2.nics : key => sg.id }
}

output "port_ids" {
  description = "Created Neutron port IDs keyed by nic_key."
  value       = { for key, port in openstack_networking_port_v2.nics : key => port.id }
}

output "reserved_port_ids" {
  description = "Created unbound Neutron IPAM reservation port IDs keyed by reserved_port key."
  value       = { for key, port in openstack_networking_port_v2.reserved : key => port.id }
}

output "container_host_port_ids" {
  description = "Created no-fixed-IP container host hotplug Neutron port IDs keyed by container_host_port key."
  value       = { for key, port in openstack_networking_port_v2.container_host_ports : key => port.id }
}

output "container_host_ports" {
  description = "Structured metadata for range-owned no-fixed-IP container host hotplug ports."
  value = {
    for pkey, port in openstack_networking_port_v2.container_host_ports : pkey => {
      key                   = pkey
      host_slot_key         = trimspace(local.container_host_ports[pkey].host_slot_key)
      zone_key              = local.container_host_ports[pkey].zone_key
      network_id            = openstack_networking_network_v2.zones[local.container_host_ports[pkey].zone_key].id
      subnet_id             = openstack_networking_subnet_v2.zones[local.container_host_ports[pkey].zone_key].id
      port_id               = port.id
      mac_address           = port.mac_address
      no_fixed_ip           = true
      security_group_id     = openstack_networking_secgroup_v2.container_host_ports[pkey].id
      allowed_address_pairs = [for ip in local.container_host_ports[pkey].allowed_address_pairs : trimspace(ip)]
    }
  }
}

output "host_ids" {
  description = "Created Nova instance IDs keyed by host_key."
  value       = { for key, host in openstack_compute_instance_v2.hosts : key => host.id }
}

output "floating_ip_ids" {
  description = "Created Neutron Floating IP IDs keyed by eip_key."
  value       = { for key, fip in openstack_networking_floatingip_v2.eips : key => fip.id }
}

output "dnat_entry_ids" {
  description = "Created Neutron port-forwarding IDs keyed by dnat_key."
  value       = { for key, pf in openstack_networking_portforwarding_v2.dnat : key => pf.id }
}

output "hosts" {
  description = "Structured per-host inventory including Nova ID, ordered NIC ports, private/secondary IPs, direct Floating IP, and DNAT endpoints."
  value = {
    for hkey, host in openstack_compute_instance_v2.hosts : hkey => {
      instance_id       = host.id
      name              = host.name
      availability_zone = host.availability_zone
      flavor_id         = host.flavor_id
      flavor_name       = host.flavor_name
      boot_from_volume  = local.hosts[hkey].boot_from_volume
      status            = try(host.power_state, "") != "" ? host.power_state : "active"
      primary_private_ip = try(
        openstack_networking_port_v2.nics[local.primary_nic_key_by_host[hkey]].all_fixed_ips[0],
        trimspace(local.nics[local.primary_nic_key_by_host[hkey]].private_ip) != "" ? trimspace(local.nics[local.primary_nic_key_by_host[hkey]].private_ip) : host.access_ip_v4,
      )
      private_ips = compact([
        for nic in local.ordered_host_nics[hkey] :
        try(openstack_networking_port_v2.nics[nic.key].all_fixed_ips[0], nic.private_ip)
      ])
      secondary_private_ips = flatten([
        for nic in local.ordered_host_nics[hkey] : nic.secondary_ips
      ])
      public_ip           = local.direct_eip_by_host[hkey] != null ? openstack_networking_floatingip_v2.eips[local.direct_eip_by_host[hkey]].address : null
      floating_ip_id      = local.direct_eip_by_host[hkey] != null ? openstack_networking_floatingip_v2.eips[local.direct_eip_by_host[hkey]].id : null
      floating_ip_address = local.direct_eip_by_host[hkey] != null ? openstack_networking_floatingip_v2.eips[local.direct_eip_by_host[hkey]].address : null
      nic_ports = [
        for nic in local.ordered_host_nics[hkey] : {
          nic_key               = nic.key
          device_index          = nic.device_index
          zone_key              = nic.zone_key
          network_id            = openstack_networking_network_v2.zones[nic.zone_key].id
          subnet_id             = openstack_networking_subnet_v2.zones[nic.zone_key].id
          port_id               = openstack_networking_port_v2.nics[nic.key].id
          port_security_enabled = nic.port_security_enabled != false
          security_group_id     = try(openstack_networking_secgroup_v2.nics[nic.key].id, null)
          private_ip            = try(openstack_networking_port_v2.nics[nic.key].all_fixed_ips[0], nic.private_ip)
          secondary_ips         = nic.secondary_ips
          allowed_address_pairs = nic.port_security_enabled == false ? [] : local.nic_allowed_address_pairs[nic.key]
          mac_address           = openstack_networking_port_v2.nics[nic.key].mac_address
        }
      ]
      dnat_endpoints = [
        for dkey, entry in local.resolved_dnat_entries : {
          key                 = dkey
          port_forwarding_id  = openstack_networking_portforwarding_v2.dnat[dkey].id
          eip_key             = entry.eip_key
          floating_ip_id      = openstack_networking_floatingip_v2.eips[entry.eip_key].id
          external_ip         = openstack_networking_floatingip_v2.eips[entry.eip_key].address
          external_port       = entry.external_port
          internal_port_id    = openstack_networking_port_v2.nics[entry.resolved_nic_key].id
          internal_ip_address = openstack_networking_portforwarding_v2.dnat[dkey].internal_ip_address
          internal_port       = entry.internal_port
          protocol            = lower(entry.protocol)
        }
        if entry.host_key == hkey && entry.resolved_reserved_port_key == ""
      ]
    }
  }
  depends_on = [
    openstack_networking_floatingip_associate_v2.direct,
    openstack_networking_portforwarding_v2.dnat,
  ]
}

output "container_dnat_endpoints" {
  description = "DNAT port-forwarding endpoints bound to container reserved_ports."
  value = [
    for dkey, entry in local.resolved_dnat_entries : {
      key                 = dkey
      reserved_port_key   = entry.resolved_reserved_port_key
      port_forwarding_id  = openstack_networking_portforwarding_v2.dnat[dkey].id
      eip_key             = entry.eip_key
      floating_ip_id      = openstack_networking_floatingip_v2.eips[entry.eip_key].id
      external_ip         = openstack_networking_floatingip_v2.eips[entry.eip_key].address
      external_port       = entry.external_port
      internal_port_id    = openstack_networking_port_v2.reserved[entry.resolved_reserved_port_key].id
      internal_ip_address = openstack_networking_portforwarding_v2.dnat[dkey].internal_ip_address
      internal_port       = entry.internal_port
      protocol            = lower(entry.protocol)
    }
    if entry.resolved_reserved_port_key != ""
  ]
  depends_on = [
    openstack_networking_floatingip_associate_v2.direct,
    openstack_networking_portforwarding_v2.dnat,
  ]
}

output "public_entry" {
  description = "Primary range entrypoint aligned with multi-cloud enterprise-range contract."
  value = {
    host_role  = local.resolved_entry_host_key != "" ? local.resolved_entry_host_key : null
    public_ip  = local.entry_eip_key != null ? openstack_networking_floatingip_v2.eips[local.entry_eip_key].address : null
    private_ip = local.resolved_entry_host_key != "" ? try(openstack_networking_port_v2.nics[local.primary_nic_key_by_host[local.resolved_entry_host_key]].all_fixed_ips[0], local.hosts[local.resolved_entry_host_key].private_ip) : null
    ssh        = local.entry_eip_key != null ? "ssh root@${openstack_networking_floatingip_v2.eips[local.entry_eip_key].address}" : null
    dnat_endpoints = [
      for dkey, entry in local.resolved_dnat_entries : {
        key           = dkey
        external_ip   = openstack_networking_floatingip_v2.eips[entry.eip_key].address
        external_port = entry.external_port
        internal_port = entry.internal_port
        protocol      = lower(entry.protocol)
      }
      if entry.host_key == local.resolved_entry_host_key && entry.resolved_reserved_port_key == ""
    ]
  }
  depends_on = [
    openstack_networking_floatingip_associate_v2.direct,
    openstack_networking_portforwarding_v2.dnat,
  ]
}

output "resource_summary" {
  description = "Complete enterprise-range resource inventory aligned with multi-cloud renderers."
  value = {
    cloud_provider     = "openstack"
    vpc_id             = openstack_networking_network_v2.zones[local.primary_zone_key].id
    network_ids        = { for key, net in openstack_networking_network_v2.zones : key => net.id }
    subnet_ids         = { for key, sub in openstack_networking_subnet_v2.zones : key => sub.id }
    subnet_route_ids   = { for key, route in openstack_networking_subnet_route_v2.zone_routes : key => route.id }
    router_id          = local.need_external_router ? openstack_networking_router_v2.external[0].id : (local.need_internal_router ? openstack_networking_router_v2.internal[0].id : null)
    external_router_id = local.need_external_router ? openstack_networking_router_v2.external[0].id : null
    internal_router_id = local.need_internal_router ? openstack_networking_router_v2.internal[0].id : null
    router_interface_ids = merge(
      { for key, rif in openstack_networking_router_interface_v2.external_zones : key => rif.id },
      { for key, rif in openstack_networking_router_interface_v2.shared_non_snat_zones : key => rif.id },
      { for key, rif in openstack_networking_router_interface_v2.internal_zones : key => rif.id },
    )
    security_group_ids              = { for key, sg in openstack_networking_secgroup_v2.nics : key => sg.id }
    port_ids                        = { for key, port in openstack_networking_port_v2.nics : key => port.id }
    reserved_port_ids               = { for key, port in openstack_networking_port_v2.reserved : key => port.id }
    container_host_port_ids         = { for key, port in openstack_networking_port_v2.container_host_ports : key => port.id }
    secondary_network_interface_ids = { for key, nic in local.nics : key => openstack_networking_port_v2.nics[key].id if nic.device_index > 0 }
    host_ids                        = { for key, host in openstack_compute_instance_v2.hosts : key => host.id }
    floating_ip_ids                 = { for key, fip in openstack_networking_floatingip_v2.eips : key => fip.id }
    eip_allocation_ids              = { for key, fip in openstack_networking_floatingip_v2.eips : key => fip.id }
    dnat_entry_ids                  = { for key, pf in openstack_networking_portforwarding_v2.dnat : key => pf.id }
    selected_zone_id                = var.zone_id
    resolved_image_ids              = { for key, host in local.hosts : key => host.image_id }
  }
  depends_on = [
    openstack_networking_subnet_route_v2.zone_routes,
    openstack_networking_port_v2.reserved,
    openstack_networking_port_v2.container_host_ports,
    openstack_networking_router_interface_v2.external_zones,
    openstack_networking_router_interface_v2.shared_non_snat_zones,
    openstack_networking_router_interface_v2.internal_zones,
    openstack_networking_floatingip_associate_v2.direct,
    openstack_networking_portforwarding_v2.dnat,
  ]
}
