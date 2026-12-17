mock_provider "openstack" {
  mock_resource "openstack_networking_network_v2" {
    defaults = {
      id = "net-11111111-1111-1111-1111-111111111111"
    }
  }
  mock_resource "openstack_networking_subnet_v2" {
    defaults = {
      id = "sub-22222222-2222-2222-2222-222222222222"
    }
  }
  mock_resource "openstack_networking_subnet_route_v2" {
    defaults = {
      id = "srt-22222222-2222-2222-2222-222222222222"
    }
  }
  mock_resource "openstack_networking_router_v2" {
    defaults = {
      id          = "rtr-33333333-3333-3333-3333-333333333333"
      enable_snat = true
    }
  }
  mock_resource "openstack_networking_router_interface_v2" {
    defaults = {
      id = "rif-44444444-4444-4444-4444-444444444444"
    }
  }
  mock_resource "openstack_networking_secgroup_v2" {
    defaults = {
      id = "sg-55555555-5555-5555-5555-555555555555"
    }
  }
  mock_resource "openstack_networking_port_v2" {
    defaults = {
      id            = "port-66666666-6666-6666-6666-666666666666"
      all_fixed_ips = ["10.10.1.10"]
      mac_address   = "fa:16:3e:00:00:01"
    }
  }
  mock_resource "openstack_compute_instance_v2" {
    defaults = {
      id           = "srv-77777777-7777-7777-7777-777777777777"
      access_ip_v4 = "10.10.1.10"
    }
  }
  mock_resource "openstack_networking_floatingip_v2" {
    defaults = {
      id      = "fip-88888888-8888-8888-8888-888888888888"
      address = "203.0.113.20"
    }
  }
  mock_resource "openstack_networking_floatingip_associate_v2" {
    defaults = {
      id = "fipa-99999999-9999-9999-9999-999999999999"
    }
  }
  mock_resource "openstack_networking_portforwarding_v2" {
    defaults = {
      id = "pf-aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa"
    }
  }
}

variables {
  resource_name_prefix  = "range-os-ent"
  range_instance_id     = "range-ent-001"
  region                = "RegionOne"
  zone_id               = "nova"
  external_network_id   = "ext-99999999-9999-9999-9999-999999999999"
  external_network_name = "public"
  entry_host_key        = "bastion"
  network_zones = [
    { key = "dmz", name = "DMZ", cidr = "10.10.1.0/24", enable_snat = true },
    { key = "internal", name = "Internal", cidr = "172.16.10.0/24", enable_snat = false },
  ]
  hosts = [
    {
      key              = "bastion"
      name             = "dmz-bastion"
      image_id         = "img-ubuntu-2404"
      flavor_name      = "m1.medium"
      zone_key         = "dmz"
      private_ip       = "10.10.1.10"
      boot_from_volume = false
    },
    {
      key              = "app"
      name             = "internal-app"
      image_id         = "img-ubuntu-2404"
      flavor_id        = "flv-4c8g"
      zone_key         = "internal"
      private_ip       = "172.16.10.20"
      boot_from_volume = true
      system_disk_size = 50
      data_disks       = [{ size = 20, volume_type = "ssd" }]
    },
  ]
  network_interfaces = [
    { key = "bastion-0", host_key = "bastion", device_index = 0, zone_key = "dmz", private_ip = "10.10.1.10", secondary_ips = ["10.10.1.11", "10.99.0.0/24"] },
    { key = "bastion-1", host_key = "bastion", device_index = 1, zone_key = "internal", private_ip = "172.16.10.10", secondary_ips = [] },
    { key = "app-0", host_key = "app", device_index = 0, zone_key = "internal", private_ip = "172.16.10.20", secondary_ips = [] },
  ]
  security_group_rules = [
    { key = "ssh", host_key = "bastion", device_index = 0, direction = "ingress", action = "ACCEPT", protocol = "TCP", port = "22", cidr_block = "0.0.0.0/0", description = "SSH" },
    { key = "web", host_key = "bastion", device_index = 0, direction = "ingress", action = "ACCEPT", protocol = "TCP", port = "8000-8080", cidr_block = "0.0.0.0/0", description = "Web range" },
    { key = "all-internal", host_key = "app", device_index = 0, direction = "ingress", action = "ACCEPT", protocol = "ALL", port = "-1", cidr_block = "172.16.10.0/24", description = "Internal" },
    { key = "drop-ignored", host_key = "app", device_index = 0, direction = "ingress", action = "DROP", protocol = "TCP", port = "23", cidr_block = "0.0.0.0/0", description = "Implicit deny in Neutron" },
  ]
  eips = [
    { key = "dnat-entry", name = "Shared DNAT EIP", mode = "dnat" },
  ]
  dnat_entries = [
    { key = "bastion-ssh", eip_key = "dnat-entry", host_key = "bastion", external_port = 2222, internal_port = 22, protocol = "TCP" },
    { key = "bastion-http", eip_key = "dnat-entry", host_key = "bastion", private_ip = "10.10.1.11", external_port = 8080, internal_port = 80, protocol = "TCP" },
  ]
  tags = {
    CloudAccountContextId = "ctx-os-01"
    CloudAccountUid       = "project-0001"
    PlatformCreateJobId   = "job-001"
  }
}

run "provisions_multi_zone_isolated_router_multi_nic_and_shared_dnat" {
  command = apply

  assert {
    condition     = length(openstack_networking_router_v2.external) == 1 && openstack_networking_router_v2.external[0].enable_snat != false && length(openstack_networking_router_v2.internal) == 1 && length(openstack_networking_router_interface_v2.external_zones) == 1 && length(openstack_networking_router_interface_v2.internal_zones) == 1
    error_message = "SNAT-enabled zones must attach to external router (without explicit enable_snat=false) and non-SNAT zones must attach to isolated internal router."
  }

  assert {
    condition     = length(openstack_networking_port_v2.nics["bastion-0"].fixed_ip) == 2 && length(openstack_networking_port_v2.nics["bastion-0"].allowed_address_pairs) == 1
    error_message = "Single-IP secondary_ips must be bound as Neutron fixed_ip blocks while CIDR entries stay in allowed_address_pairs."
  }

  assert {
    condition     = length(openstack_networking_secgroup_v2.nics) == 3 && length(openstack_networking_port_v2.nics) == 3 && length(openstack_compute_instance_v2.hosts["bastion"].network) == 2
    error_message = "Multi-NIC bastion must receive two ordered ports and dedicated per-NIC security groups."
  }

  assert {
    condition     = length(openstack_compute_instance_v2.hosts["app"].block_device) == 2 && openstack_compute_instance_v2.hosts["app"].block_device[0].destination_type == "volume" && openstack_compute_instance_v2.hosts["app"].block_device[0].uuid == "img-ubuntu-2404" && openstack_compute_instance_v2.hosts["app"].block_device[1].volume_size == 20 && openstack_compute_instance_v2.hosts["bastion"].image_id == "img-ubuntu-2404"
    error_message = "App host must use Cinder boot volume + extra data disk while bastion uses ephemeral root."
  }

  assert {
    condition     = length(openstack_networking_portforwarding_v2.dnat) == 2 && openstack_networking_portforwarding_v2.dnat["bastion-http"].internal_ip_address == "10.10.1.11" && length(openstack_networking_floatingip_associate_v2.direct) == 0 && length(output.hosts["bastion"].dnat_endpoints) == 2 && output.public_entry.public_ip == "203.0.113.20"
    error_message = "Multiple DNAT rules (including secondary fixed_ip target) must share one unassociated Floating IP and export structured dnat_endpoints."
  }
}

run "handles_empty_or_null_protocol_and_suppresses_default_egress_on_drop_only_egress" {
  command = plan
  variables {
    security_group_rules = [
      { key = "empty-proto", host_key = "bastion", device_index = 0, direction = "ingress", action = "ACCEPT", protocol = "", port = "", cidr_block = "10.0.0.0/8" },
      { key = "null-proto", host_key = "bastion", device_index = 0, direction = "ingress", action = "ACCEPT", protocol = null, port = "", cidr_block = "172.16.0.0/12" },
      { key = "drop-egress-app", host_key = "app", device_index = 0, direction = "egress", action = "DROP", protocol = "ALL", port = "", cidr_block = "0.0.0.0/0" },
    ]
  }

  assert {
    condition     = length(openstack_networking_secgroup_rule_v2.nics) == 2 && !contains(keys(openstack_networking_secgroup_rule_v2.default_egress), "app-0") && contains(keys(openstack_networking_secgroup_rule_v2.default_egress), "bastion-0")
    error_message = "Empty/null protocol must plan without coalesce errors, and DROP-only egress on app-0 must suppress default 0.0.0.0/0 allow-all egress."
  }
}

run "sets_no_gateway_and_host_routes_for_non_snat_none_mode" {
  command = plan
  variables {
    non_snat_zone_mode = "none"
    network_zones = [
      { key = "dmz", name = "DMZ", cidr = "10.10.1.0/24", enable_snat = true },
      {
        key         = "internal"
        name        = "Internal"
        cidr        = "172.16.10.0/24"
        enable_snat = false
        host_routes = [{ destination_cidr = "10.10.1.0/24", next_hop = "172.16.10.10" }]
      },
    ]
  }

  assert {
    condition     = openstack_networking_subnet_v2.zones["internal"].no_gateway == true && openstack_networking_subnet_v2.zones["dmz"].no_gateway == false && length(openstack_networking_router_v2.internal) == 0 && length(openstack_networking_subnet_route_v2.zone_routes) == 1
    error_message = "non_snat_zone_mode = 'none' must set no_gateway = true on non-SNAT subnets, skip internal router, and materialize host_routes."
  }
}

run "supports_direct_floating_ip_binding" {
  command = plan
  variables {
    eips = [
      { key = "bastion-fip", name = "Bastion Direct FIP", mode = "direct", bind_host_key = "bastion", bind_device_index = 0 },
    ]
    dnat_entries = []
  }

  assert {
    condition     = length(openstack_networking_floatingip_associate_v2.direct) == 1 && length(openstack_networking_portforwarding_v2.dnat) == 0
    error_message = "Direct Floating IP mode must create a port association without port-forwarding rules."
  }
}

run "supports_pure_private_topology_without_external_network" {
  command = plan
  variables {
    external_network_id   = ""
    external_network_name = ""
    network_zones = [
      { key = "isolated", name = "Isolated", cidr = "172.20.1.0/24", enable_snat = false },
    ]
    hosts = [
      { key = "node", name = "isolated-node", image_id = "img-ubuntu-2404", flavor_name = "m1.small", zone_key = "isolated", private_ip = "172.20.1.10" },
    ]
    network_interfaces   = []
    security_group_rules = []
    eips                 = []
    dnat_entries         = []
    entry_host_key       = "node"
  }

  assert {
    condition     = length(openstack_networking_router_v2.external) == 0 && length(openstack_networking_router_v2.internal) == 1 && length(openstack_networking_port_v2.nics) == 1 && output.public_entry.public_ip == null
    error_message = "Pure-private topology must synthesize primary NIC, create only internal router, and omit external resources."
  }
}

run "supports_shared_router_mode_for_non_snat_zones" {
  command = plan
  variables {
    non_snat_zone_mode = "shared_router"
  }

  assert {
    condition     = length(openstack_networking_router_v2.external) == 1 && length(openstack_networking_router_v2.internal) == 0 && length(openstack_networking_router_interface_v2.shared_non_snat_zones) == 1
    error_message = "shared_router mode must attach non-SNAT zones to the external router without creating an internal router."
  }
}

run "blocks_floating_ip_used_for_both_direct_and_dnat" {
  command = plan
  variables {
    eips = [
      { key = "conflict-eip", mode = "direct", bind_host_key = "bastion", bind_device_index = 0 },
    ]
    dnat_entries = [
      { key = "conflict-dnat", eip_key = "conflict-eip", host_key = "bastion", external_port = 2222, internal_port = 22, protocol = "TCP" },
    ]
  }
  expect_failures = [
    openstack_networking_floatingip_associate_v2.direct,
    openstack_networking_portforwarding_v2.dnat,
  ]
}

run "blocks_unowned_dnat_private_ip" {
  command = plan
  variables {
    dnat_entries = [
      { key = "bad-ip", eip_key = "dnat-entry", host_key = "bastion", private_ip = "10.10.1.99", external_port = 2222, internal_port = 22, protocol = "TCP" },
    ]
  }
  expect_failures = [openstack_networking_portforwarding_v2.dnat]
}

run "blocks_public_dnat_targeting_isolated_non_snat_zone" {
  command = plan
  variables {
    dnat_entries = [
      { key = "isolated-dnat", eip_key = "dnat-entry", host_key = "app", external_port = 8080, internal_port = 80, protocol = "TCP" },
    ]
  }
  expect_failures = [openstack_networking_portforwarding_v2.dnat]
}

run "rejects_all_protocol_with_port_range" {
  command = plan
  variables {
    security_group_rules = [
      { key = "bad-all-port", host_key = "bastion", device_index = 0, direction = "ingress", action = "ACCEPT", protocol = "ALL", port = "80", cidr_block = "0.0.0.0/0" },
    ]
  }
  expect_failures = [var.security_group_rules]
}

run "rejects_inverted_or_out_of_range_ports" {
  command = plan
  variables {
    security_group_rules = [
      { key = "bad-range", host_key = "bastion", device_index = 0, direction = "ingress", action = "ACCEPT", protocol = "TCP", port = "8080-8000", cidr_block = "0.0.0.0/0" },
    ]
  }
  expect_failures = [var.security_group_rules]
}

run "rejects_duplicate_host_device_index" {
  command = plan
  variables {
    network_interfaces = [
      { key = "bastion-a", host_key = "bastion", device_index = 0, zone_key = "dmz", private_ip = "10.10.1.10" },
      { key = "bastion-b", host_key = "bastion", device_index = 0, zone_key = "internal", private_ip = "172.16.10.10" },
    ]
  }
  expect_failures = [var.network_interfaces]
}

run "rejects_duplicate_dnat_external_tuple" {
  command = plan
  variables {
    dnat_entries = [
      { key = "dup-1", eip_key = "dnat-entry", host_key = "bastion", external_port = 8080, internal_port = 80, protocol = "TCP" },
      { key = "dup-2", eip_key = "dnat-entry", host_key = "bastion", external_port = 8080, internal_port = 8081, protocol = "tcp" },
    ]
  }
  expect_failures = [var.dnat_entries]
}

run "supports_reserved_ports_and_host_allowed_address_pairs_for_container_ipvlan" {
  command = apply
  variables {
    network_interfaces = [
      { key = "bastion-0", host_key = "bastion", device_index = 0, zone_key = "dmz", private_ip = "10.10.1.10", secondary_ips = ["10.10.1.11", "10.99.0.0/24"], allowed_address_pairs = ["10.10.1.101", "10.10.1.102"] },
      { key = "bastion-1", host_key = "bastion", device_index = 1, zone_key = "internal", private_ip = "172.16.10.10", secondary_ips = [], allowed_address_pairs = ["172.16.10.101"] },
      { key = "app-0", host_key = "app", device_index = 0, zone_key = "internal", private_ip = "172.16.10.20", secondary_ips = [] },
    ]
    reserved_ports = [
      { key = "ctr-web-1", zone_key = "dmz", ip_address = "10.10.1.101", description = "Docker ipvlan web-1" },
      { key = "ctr-web-2", zone_key = "dmz", ip_address = "10.10.1.102", description = "Docker ipvlan web-2" },
      { key = "ctr-db-1", zone_key = "internal", ip_address = "172.16.10.101", description = "Docker ipvlan db-1" },
    ]
  }

  assert {
    condition     = length(openstack_networking_port_v2.reserved) == 3 && !openstack_networking_port_v2.reserved["ctr-web-1"].admin_state_up && openstack_networking_port_v2.reserved["ctr-web-1"].no_security_groups && length(output.reserved_port_ids) == 3 && length(output.resource_summary.reserved_port_ids) == 3
    error_message = "reserved_ports must create unbound admin_state_up=false IPAM ports and export reserved_port_ids."
  }

  assert {
    condition     = length(openstack_networking_port_v2.nics["bastion-0"].fixed_ip) == 2 && length(openstack_networking_port_v2.nics["bastion-0"].allowed_address_pairs) == 3 && length(openstack_networking_port_v2.nics["bastion-1"].fixed_ip) == 1 && length(openstack_networking_port_v2.nics["bastion-1"].allowed_address_pairs) == 1
    error_message = "Single-IP allowed_address_pairs for container ipvlan must populate Neutron allowed_address_pairs without disturbing fixed_ip or existing secondary_ips."
  }
}

run "rejects_duplicate_reserved_port_ip_in_same_zone" {
  command = plan
  variables {
    reserved_ports = [
      { key = "ctr-1", zone_key = "dmz", ip_address = "10.10.1.101" },
      { key = "ctr-2", zone_key = "dmz", ip_address = "10.10.1.101" },
    ]
  }
  expect_failures = [var.reserved_ports]
}

run "supports_l2_port_security_disabled_and_0_0_0_0_allowed_address_pairs_and_neutron_tag_degradation" {
  command = apply
  variables {
    enable_neutron_tags = false
    network_interfaces = [
      { key = "bastion-0", host_key = "bastion", device_index = 0, zone_key = "dmz", private_ip = "10.10.1.10", secondary_ips = [], allowed_address_pairs = ["0.0.0.0/0"], port_security_enabled = true },
      { key = "bastion-1", host_key = "bastion", device_index = 1, zone_key = "internal", private_ip = "172.16.10.10", secondary_ips = [], allowed_address_pairs = ["0.0.0.0/0"], port_security_enabled = false },
      { key = "app-0", host_key = "app", device_index = 0, zone_key = "internal", private_ip = "172.16.10.20", secondary_ips = [] },
    ]
    dnat_entries = [
      { key = "bastion-ssh", eip_key = "dnat-entry", host_key = "bastion", external_port = 2222, internal_port = 22, protocol = "TCP" },
    ]
  }

  assert {
    condition     = openstack_networking_port_v2.nics["bastion-1"].port_security_enabled == false && openstack_networking_port_v2.nics["bastion-1"].no_security_groups == true && length(openstack_networking_port_v2.nics["bastion-1"].allowed_address_pairs) == 0 && !contains(keys(openstack_networking_secgroup_v2.nics), "bastion-1")
    error_message = "port_security_enabled=false NIC must set no_security_groups=true, omit SG creation, and clear allowed_address_pairs."
  }

  assert {
    condition     = openstack_networking_port_v2.nics["bastion-0"].no_security_groups != true && length(openstack_networking_port_v2.nics["bastion-0"].allowed_address_pairs) == 1 && contains(keys(openstack_networking_secgroup_v2.nics), "bastion-0")
    error_message = "Default port_security_enabled=true NIC must attach its SG, avoid no_security_groups=true, and allow 0.0.0.0/0 allowed_address_pairs."
  }

  assert {
    condition     = openstack_networking_network_v2.zones["dmz"].tags == null && strcontains(openstack_networking_network_v2.zones["dmz"].description, "RangeInstanceId=range-ent-001")
    error_message = "enable_neutron_tags=false must omit Neutron tags and retain RangeInstanceId in description."
  }

  assert {
    condition     = length([for p in output.hosts["bastion"].nic_ports : p if p.nic_key == "bastion-1" && p.port_security_enabled == false && p.security_group_id == null && length(p.allowed_address_pairs) == 0]) == 1
    error_message = "hosts output must report port_security_enabled=false, null security_group_id, and empty allowed_address_pairs for L2 NICs."
  }
}

run "rejects_remote_group_nic_key_referencing_port_security_disabled_nic" {
  command = plan
  variables {
    network_interfaces = [
      { key = "bastion-0", host_key = "bastion", device_index = 0, zone_key = "dmz", private_ip = "10.10.1.10" },
      { key = "bastion-1", host_key = "bastion", device_index = 1, zone_key = "internal", private_ip = "172.16.10.10", port_security_enabled = false },
      { key = "app-0", host_key = "app", device_index = 0, zone_key = "internal", private_ip = "172.16.10.20" },
    ]
    security_group_rules = [
      { key = "bad-remote-sg", host_key = "app", device_index = 0, direction = "ingress", action = "ACCEPT", protocol = "TCP", port = "80", remote_group_nic_key = "bastion-1" },
    ]
    dnat_entries = []
  }
  expect_failures = [openstack_networking_secgroup_rule_v2.nics]
}

run "provisions_container_host_ports_no_fixed_ip_and_reserved_port_fip_and_dnat" {
  command = apply
  variables {
    reserved_ports = [
      { key = "ctr-web-1", zone_key = "dmz", ip_address = "10.10.1.101", description = "Container web-1 IPAM reservation" },
      { key = "ctr-api-1", zone_key = "dmz", ip_address = "10.10.1.102", description = "Container api-1 IPAM reservation" },
    ]
    container_host_ports = [
      {
        key                   = "dmz-chp"
        zone_key              = "dmz"
        allowed_address_pairs = ["10.10.1.101", "10.10.1.102"]
        security_group_rules = [
          { key = "http-in", direction = "ingress", protocol = "tcp", port_range_min = 80, port_range_max = 80, cidr_block = "0.0.0.0/0" },
          { key = "api-in", direction = "ingress", protocol = "tcp", port_range_min = 8080, port_range_max = 8080, cidr_block = "0.0.0.0/0" },
        ]
      },
    ]
    eips = [
      { key = "ctr-direct-fip", name = "Container Direct FIP", mode = "direct", bind_reserved_port_key = "ctr-web-1" },
      { key = "ctr-dnat-fip", name = "Container Shared DNAT FIP", mode = "dnat" },
    ]
    dnat_entries = [
      { key = "ctr-api-dnat", eip_key = "ctr-dnat-fip", reserved_port_key = "ctr-api-1", external_port = 18080, internal_port = 8080, protocol = "tcp" },
    ]
  }

  assert {
    condition     = length(openstack_networking_port_v2.container_host_ports) == 1 && openstack_networking_port_v2.container_host_ports["dmz-chp"].no_fixed_ip == true && length(openstack_networking_port_v2.container_host_ports["dmz-chp"].allowed_address_pairs) == 2 && length(output.container_host_port_ids) == 1 && output.container_host_ports["dmz-chp"].no_fixed_ip == true && length(output.resource_summary.container_host_port_ids) == 1
    error_message = "container_host_ports must create no_fixed_ip=true range-state ports with allowed_address_pairs and union security groups, and export container_host_port_ids/container_host_ports."
  }

  assert {
    condition     = length(openstack_networking_floatingip_associate_v2.direct) == 1 && openstack_networking_floatingip_associate_v2.direct["ctr-direct-fip"].fixed_ip == "10.10.1.101" && length(openstack_networking_portforwarding_v2.dnat) == 1 && openstack_networking_portforwarding_v2.dnat["ctr-api-dnat"].internal_ip_address == "10.10.1.102" && length(output.container_dnat_endpoints) == 1 && output.container_dnat_endpoints[0].reserved_port_key == "ctr-api-1" && contains(openstack_networking_port_v2.reserved["ctr-web-1"].tags, "PlatformResourceType=container_reserved_port") && contains(openstack_networking_port_v2.container_host_ports["dmz-chp"].tags, "PlatformResourceType=container_hotplug_port") && contains(openstack_networking_port_v2.container_host_ports["dmz-chp"].tags, "ContainerPortRole=hotplug")
    error_message = "Direct Floating IP and DNAT port-forwarding must bind cleanly to container reserved_ports, export container_dnat_endpoints, and align Neutron tags with patrol/reclaimer."
  }
}

run "provisions_multi_host_same_subnet_disjoint_allowed_address_pairs" {
  command = apply
  variables {
    reserved_ports = [
      { key = "ctr-dmz-a", zone_key = "dmz", ip_address = "10.10.1.111", description = "Container on host-1 in dmz" },
      { key = "ctr-dmz-b", zone_key = "dmz", ip_address = "10.10.1.112", description = "Container on host-2 in dmz" },
    ]
    container_host_ports = [
      {
        key                   = "host-1:dmz"
        host_slot_key         = "host-1"
        zone_key              = "dmz"
        allowed_address_pairs = ["10.10.1.111"]
      },
      {
        key                   = "host-2:dmz"
        host_slot_key         = "host-2"
        zone_key              = "dmz"
        allowed_address_pairs = ["10.10.1.112"]
      },
    ]
  }

  assert {
    condition = (
      length(openstack_networking_port_v2.container_host_ports) == 2 &&
      openstack_networking_port_v2.container_host_ports["host-1:dmz"].no_fixed_ip == true &&
      openstack_networking_port_v2.container_host_ports["host-2:dmz"].no_fixed_ip == true &&
      contains(openstack_networking_port_v2.container_host_ports["host-1:dmz"].tags, "ContainerHostSlot=host-1") &&
      contains(openstack_networking_port_v2.container_host_ports["host-2:dmz"].tags, "ContainerHostSlot=host-2") &&
      output.container_host_ports["host-1:dmz"].allowed_address_pairs == ["10.10.1.111"] &&
      output.container_host_ports["host-2:dmz"].allowed_address_pairs == ["10.10.1.112"]
    )
    error_message = "Multi-host same-subnet split must provision independent no_fixed_ip=true ports per host slot with disjoint allowed_address_pairs and ContainerHostSlot tags."
  }
}
