locals {
  tag_map = merge(
    {
      PlatformManaged                = "true"
      CloudProvider                  = "openstack"
      CloudAccountContextId          = var.cloud_account_context_id
      CloudAccountUid                = var.cloud_account_uid
      SingleInstanceNetworkProfileId = var.network_profile_id
      CreationIntentId               = var.creation_intent_id
      CreatedBy                      = "cyber-range-platform"
      PlatformScope                  = "platform"
      OwnerUserId                    = "platform"
    },
    var.extra_tags,
  )

  # Neutron tags are set(string) with a 60-character limit and cannot contain commas.
  base_neutron_tags = toset([
    for k, v in local.tag_map :
    substr(replace("${k}=${v}", ",", "_"), 0, 60)
    if trimspace(v) != ""
  ])

  effective_ingress_rules = length(var.ingress_rules) > 0 ? [
    for idx, rule in var.ingress_rules : {
      key            = format("ingress-%03d-%s-%s-%s", idx, lower(rule.protocol), replace(rule.port, "/", "-"), replace(rule.cidr_block, "/", "_"))
      cidr_block     = rule.cidr_block
      protocol       = upper(rule.protocol) == "ALL" ? null : lower(rule.protocol)
      port_range_min = contains(["TCP", "UDP"], upper(rule.protocol)) && !contains(["all", "-1", "-1/-1", ""], lower(rule.port)) ? tonumber(regex("^([0-9]+)", rule.port)[0]) : null
      port_range_max = contains(["TCP", "UDP"], upper(rule.protocol)) && !contains(["all", "-1", "-1/-1", ""], lower(rule.port)) ? tonumber(try(regex("^[0-9]+[-/]([0-9]+)$", rule.port)[0], regex("^([0-9]+)$", rule.port)[0])) : null
      description    = rule.description != "" ? rule.description : "Platform single-instance ingress"
    }
    ] : (
    var.allow_all_ingress ? [
      {
        key            = "ingress-default-allow-all"
        cidr_block     = "0.0.0.0/0"
        protocol       = null
        port_range_min = null
        port_range_max = null
        description    = "Platform single-instance open ingress"
      }
    ] : []
  )

  ingress_rule_map = { for rule in local.effective_ingress_rules : rule.key => rule }

  availability_zone_hints = [for az in var.network_availability_zone_hints : trimspace(az)]
}

resource "openstack_networking_network_v2" "shared" {
  name                    = "${var.resource_name_prefix}-net"
  description             = "Platform-managed single-instance network (${var.network_profile_id})"
  admin_state_up          = true
  availability_zone_hints = length(local.availability_zone_hints) > 0 ? toset(local.availability_zone_hints) : null
  tags                    = var.enable_neutron_tags ? setunion(local.base_neutron_tags, toset(["PlatformResourceType=network"])) : null
}

resource "openstack_networking_subnet_v2" "shared" {
  name            = "${var.resource_name_prefix}-subnet"
  description     = "Platform-managed single-instance subnet (${var.network_profile_id})"
  network_id      = openstack_networking_network_v2.shared.id
  cidr            = var.subnet_cidr
  ip_version      = 4
  enable_dhcp     = true
  dns_nameservers = var.dns_nameservers
  tags            = var.enable_neutron_tags ? setunion(local.base_neutron_tags, toset(["PlatformResourceType=subnet"])) : null

  lifecycle {
    precondition {
      condition = (
        tonumber(split("/", var.subnet_cidr)[1]) >= tonumber(split("/", var.vpc_cidr)[1]) &&
        cidrhost("${cidrhost(var.subnet_cidr, 0)}/${split("/", var.vpc_cidr)[1]}", 0) == cidrhost(var.vpc_cidr, 0)
      )
      error_message = "The subnet_cidr must be completely contained within vpc_cidr."
    }
  }
}

resource "openstack_networking_router_v2" "shared" {
  name                = "${var.resource_name_prefix}-router"
  description         = "Platform-managed single-instance router (${var.network_profile_id})"
  admin_state_up      = true
  external_network_id = var.external_network_id
  # Omit enable_snat when true so non-admin tenants rely on Neutron's default enable_snat_by_default = True without hitting 403 Forbidden.
  enable_snat             = var.enable_snat ? null : false
  availability_zone_hints = length(local.availability_zone_hints) > 0 ? local.availability_zone_hints : null
  tags                    = var.enable_neutron_tags ? setunion(local.base_neutron_tags, toset(["PlatformResourceType=router"])) : null
}

resource "openstack_networking_router_interface_v2" "shared" {
  router_id = openstack_networking_router_v2.shared.id
  subnet_id = openstack_networking_subnet_v2.shared.id
}

resource "openstack_networking_secgroup_v2" "shared" {
  name                 = "${var.resource_name_prefix}-sg"
  description          = "Platform-managed single-instance security group (${var.network_profile_id})"
  delete_default_rules = true
  tags                 = var.enable_neutron_tags ? setunion(local.base_neutron_tags, toset(["PlatformResourceType=security-group"])) : null
}

resource "openstack_networking_secgroup_rule_v2" "ingress" {
  for_each = local.ingress_rule_map

  direction         = "ingress"
  ethertype         = "IPv4"
  protocol          = each.value.protocol
  port_range_min    = each.value.port_range_min
  port_range_max    = each.value.port_range_max
  remote_ip_prefix  = each.value.cidr_block
  description       = each.value.description
  security_group_id = openstack_networking_secgroup_v2.shared.id
}

resource "openstack_networking_secgroup_rule_v2" "egress_all" {
  count = var.allow_all_egress ? 1 : 0

  direction         = "egress"
  ethertype         = "IPv4"
  remote_ip_prefix  = "0.0.0.0/0"
  description       = "Allow all IPv4 egress"
  security_group_id = openstack_networking_secgroup_v2.shared.id
}
