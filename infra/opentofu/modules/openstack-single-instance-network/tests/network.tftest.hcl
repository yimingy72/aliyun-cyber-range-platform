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
}

variables {
  network_profile_id    = "network-fixture"
  creation_intent_id    = "intent-fixture"
  cloud_account_uid     = "project-0001"
  region                = "RegionOne"
  resource_name_prefix  = "range-os-net"
  external_network_id   = "ext-99999999-9999-9999-9999-999999999999"
  external_network_name = "public"
}

run "creates_closed_shared_network_with_router_and_snat" {
  command = apply

  assert {
    condition     = openstack_networking_subnet_v2.shared.cidr == "10.0.1.0/24" && openstack_networking_router_v2.shared.external_network_id == "ext-99999999-9999-9999-9999-999999999999"
    error_message = "Shared network must create subnet and external router."
  }

  assert {
    condition     = length(openstack_networking_secgroup_rule_v2.ingress) == 0 && length(openstack_networking_secgroup_rule_v2.egress_all) == 1 && openstack_networking_secgroup_v2.shared.delete_default_rules
    error_message = "Default security group must close ingress and allow IPv4 egress."
  }

  assert {
    condition     = output.vpc_id == output.network_id && output.vswitch_id == output.subnet_id && output.network_profile.router_id == output.router_id && length(output.resource_inventory.floating_ip_ids) == 0
    error_message = "Compatibility aliases and inventory must align with created Neutron IDs."
  }
}

run "omits_enable_snat_for_non_admin_default_and_decouples_nova_zone_from_neutron_hints" {
  command = plan
  variables {
    zone_id = "nova"
  }

  assert {
    condition     = openstack_networking_router_v2.shared.enable_snat == true
    error_message = "When enable_snat = true, router must omit explicit enable_snat so Neutron defaults to enable_snat_by_default = true without requiring admin privileges."
  }

  assert {
    condition     = try(length(openstack_networking_network_v2.shared.availability_zone_hints), 0) == 0 && try(length(openstack_networking_router_v2.shared.availability_zone_hints), 0) == 0
    error_message = "Nova zone_id must NOT be forwarded into Neutron availability_zone_hints."
  }
}

mock_provider "openstack" {
  alias = "explicit_snat"
  mock_resource "openstack_networking_network_v2" {
    defaults = { id = "net-11111111-1111-1111-1111-111111111111" }
  }
  mock_resource "openstack_networking_subnet_v2" {
    defaults = { id = "sub-22222222-2222-2222-2222-222222222222" }
  }
  mock_resource "openstack_networking_router_v2" {
    defaults = { id = "rtr-33333333-3333-3333-3333-333333333333" }
  }
  mock_resource "openstack_networking_router_interface_v2" {
    defaults = { id = "rif-44444444-4444-4444-4444-444444444444" }
  }
  mock_resource "openstack_networking_secgroup_v2" {
    defaults = { id = "sg-55555555-5555-5555-5555-555555555555" }
  }
}

run "forwards_explicit_neutron_az_hints_and_allows_explicit_snat_disable" {
  command = plan
  providers = {
    openstack = openstack.explicit_snat
  }
  variables {
    enable_snat                     = false
    network_availability_zone_hints = ["neutron-az1"]
  }

  assert {
    condition     = openstack_networking_router_v2.shared.enable_snat == false && contains(openstack_networking_network_v2.shared.availability_zone_hints, "neutron-az1") && contains(openstack_networking_router_v2.shared.availability_zone_hints, "neutron-az1")
    error_message = "Explicit enable_snat = false and network_availability_zone_hints must be forwarded to Neutron."
  }
}

run "creates_explicit_ingress_rules_with_port_ranges" {
  command = plan
  variables {
    ingress_rules = [
      { cidr_block = "192.0.2.0/24", protocol = "TCP", port = "22", description = "SSH" },
      { cidr_block = "0.0.0.0/0", protocol = "TCP", port = "8000-8080", description = "Web range" },
      { cidr_block = "0.0.0.0/0", protocol = "ICMP", port = "all", description = "Ping" },
    ]
  }

  assert {
    condition     = length(openstack_networking_secgroup_rule_v2.ingress) == 3
    error_message = "All three explicit ingress rules must be planned."
  }
}

run "supports_open_ingress_toggle" {
  command = plan
  variables {
    allow_all_ingress = true
  }

  assert {
    condition     = length(openstack_networking_secgroup_rule_v2.ingress) == 1 && openstack_networking_secgroup_rule_v2.ingress["ingress-default-allow-all"].remote_ip_prefix == "0.0.0.0/0" && openstack_networking_secgroup_rule_v2.ingress["ingress-default-allow-all"].protocol == null
    error_message = "allow_all_ingress must create an IPv4 allow-all ingress rule."
  }
}

run "rejects_subnet_outside_vpc_cidr" {
  command = plan
  variables {
    subnet_cidr = "172.16.1.0/24"
  }
  expect_failures = [openstack_networking_subnet_v2.shared]
}
