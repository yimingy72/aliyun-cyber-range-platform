locals {
  base_metadata = merge(
    {
      PlatformManaged = "true"
      CreatedBy       = "cyber-range-platform"
      CloudProvider   = "openstack"
      RangeInstanceId = var.range_instance_id
    },
    var.tags,
  )

  # Compact Neutron tag set (Neutron tag limit: 60 chars, no commas).
  base_neutron_tags = toset([
    for k, v in local.base_metadata :
    substr(replace("${k}=${v}", ",", "_"), 0, 60)
    if trimspace(v) != "" && contains([
      "CreatedBy",
      "CloudProvider",
      "RangeInstanceId",
      "CloudAccountUid",
      "PlatformScope",
      "PlatformUserId",
    ], k)
  ])

  zones = { for z in var.network_zones : z.key => z }
  hosts = { for h in var.hosts : h.key => h }

  snat_entry_zone_keys = toset([for entry in var.snat_entries : entry.zone_key])

  zone_snat_enabled = {
    for zkey, zone in local.zones : zkey => (
      zone.enable_snat != null ? zone.enable_snat : (
        length(var.snat_entries) > 0 ? contains(local.snat_entry_zone_keys, zkey) : true
      )
    )
  }

  # In non_snat_zone_mode = "none", non-SNAT subnets default to no_gateway = true to prevent multi-NIC dual-gateway conflicts.
  zone_no_gateway = {
    for zkey, zone in local.zones : zkey => (
      zone.no_gateway != null ? zone.no_gateway : (
        var.non_snat_zone_mode == "none" && !local.zone_snat_enabled[zkey]
      )
    )
  }

  zone_host_routes_map = {
    for route in flatten([
      for zkey, zone in local.zones : [
        for idx, r in zone.host_routes : {
          route_key        = format("%s:%03d", zkey, idx)
          zone_key         = zkey
          destination_cidr = r.destination_cidr
          next_hop         = r.next_hop
        }
      ]
    ]) : route.route_key => route
  }

  snat_zones = {
    for zkey, zone in local.zones : zkey => zone
    if local.zone_snat_enabled[zkey]
  }

  non_snat_zones = {
    for zkey, zone in local.zones : zkey => zone
    if !local.zone_snat_enabled[zkey]
  }

  # Subnets with no_gateway = true cannot be attached to a Neutron router.
  routable_non_snat_zones = {
    for zkey, zone in local.non_snat_zones : zkey => zone
    if !local.zone_no_gateway[zkey]
  }

  need_external_router = (
    length(local.snat_zones) > 0 ||
    length(var.eips) > 0 ||
    length(var.dnat_entries) > 0
  )

  need_internal_router = (
    length(local.routable_non_snat_zones) > 0 &&
    (
      var.non_snat_zone_mode == "isolated_router" ||
      (var.non_snat_zone_mode == "shared_router" && !local.need_external_router)
    )
  )

  shared_router_non_snat_zones = (
    var.non_snat_zone_mode == "shared_router" && local.need_external_router
    ? local.routable_non_snat_zones
    : {}
  )

  internal_router_zones = (
    local.need_internal_router ? local.routable_non_snat_zones : {}
  )

  # Synthesize a primary NIC (<host_key>-0) for any host not explicitly declared in var.network_interfaces.
  explicit_nic_host_keys = toset([for nic in var.network_interfaces : nic.host_key])

  synthesized_primary_nics = [
    for h in var.hosts : {
      key                   = "${h.key}-0"
      host_key              = h.key
      device_index          = 0
      zone_key              = h.zone_key
      private_ip            = h.private_ip
      secondary_ips         = []
      allowed_address_pairs = []
      port_security_enabled = true
      description           = "Auto-generated primary NIC for ${h.key}"
    }
    if !contains(local.explicit_nic_host_keys, h.key)
  ]

  all_nics_list = concat(var.network_interfaces, local.synthesized_primary_nics)
  nics          = { for nic in local.all_nics_list : nic.key => nic }

  nics_with_port_security = {
    for nkey, nic in local.nics : nkey => nic
    if nic.port_security_enabled != false
  }

  reserved_ports       = { for p in var.reserved_ports : p.key => p }
  container_host_ports = { for p in var.container_host_ports : p.key => p }

  container_host_sg_rules = {
    for item in flatten([
      for pkey, port in local.container_host_ports : [
        for ridx, rule in port.security_group_rules : {
          rule_id          = "${pkey}:${format("%03d", ridx)}:${rule.key}"
          port_key         = pkey
          direction        = contains(["ingress", "inbound"], lower(rule.direction)) ? "ingress" : "egress"
          protocol         = contains(["all", "any", ""], rule.protocol != null ? lower(trimspace(rule.protocol)) : "") ? null : lower(trimspace(rule.protocol))
          port_range_min   = rule.port_range_min
          port_range_max   = rule.port_range_max
          remote_ip_prefix = rule.cidr_block
          description      = rule.description != "" ? rule.description : "Container host port union rule ${rule.key}"
        }
      ]
    ]) : item.rule_id => item
  }

  container_host_ports_with_egress = toset([
    for _, rule in local.container_host_sg_rules : rule.port_key
    if rule.direction == "egress"
  ])

  container_host_ports_needing_default_egress = var.default_egress_allow_all ? {
    for pkey, port in local.container_host_ports : pkey => port
    if !contains(local.container_host_ports_with_egress, pkey)
  } : {}

  # Split secondary_ips into single IPv4 addresses (Neutron fixed_ip) vs CIDR prefixes (allowed_address_pairs),
  # and union explicit allowed_address_pairs (single IP or CIDR, e.g. container ipvlan L2 workloads).
  nic_secondary_fixed_ips = {
    for nkey, nic in local.nics : nkey => [
      for ip in nic.secondary_ips : trimspace(ip)
      if !strcontains(trimspace(ip), "/")
    ]
  }

  nic_allowed_address_pairs = {
    for nkey, nic in local.nics : nkey => distinct(concat(
      [
        for ip in nic.secondary_ips : trimspace(ip)
        if strcontains(trimspace(ip), "/")
      ],
      [
        for ip in nic.allowed_address_pairs : trimspace(ip)
        if trimspace(ip) != ""
      ],
    ))
  }

  # Deterministically order NICs per host by device_index ascending so Nova network blocks stay stable.
  ordered_host_nics = {
    for hkey, _ in local.hosts : hkey => [
      for sort_key in sort([
        for nic in local.all_nics_list :
        format("%04d:%s", nic.device_index, nic.key)
        if nic.host_key == hkey
      ]) :
      local.nics[join(":", slice(split(":", sort_key), 1, length(split(":", sort_key))))]
    ]
  }

  primary_nic_key_by_host = {
    for hkey, nic_list in local.ordered_host_nics :
    hkey => length(nic_list) > 0 ? nic_list[0].key : null
  }

  # All IPAM-backed fixed IPv4 addresses owned by each host (valid targets for Neutron port forwarding).
  host_fixed_ips = {
    for hkey, nic_list in local.ordered_host_nics : hkey => flatten([
      for nic in nic_list :
      compact(concat([trimspace(nic.private_ip)], local.nic_secondary_fixed_ips[nic.key]))
    ])
  }

  # Expand security group rules to concrete NIC security groups.
  # Track ALL matching egress rules (including DROP/DENY) before filtering to Neutron allow-only rules.
  matched_sg_rules_all = flatten([
    for nkey, nic in local.nics_with_port_security : [
      for ridx, rule in var.security_group_rules : {
        rule_id    = "${nkey}:${format("%03d", ridx)}:${rule.key}"
        nic_key    = nkey
        direction  = contains(["ingress", "inbound"], lower(rule.direction)) ? "ingress" : "egress"
        action     = lower(rule.action)
        norm_proto = rule.protocol != null ? lower(trimspace(rule.protocol)) : ""
        norm_port  = lower(trimspace(rule.port))
        rule       = rule
      }
      if rule.host_key == nic.host_key &&
      (rule.nic_key != "" ? rule.nic_key == nkey : (rule.device_index == null || rule.device_index == nic.device_index))
    ]
  ])

  materialized_sg_rules = [
    for m in local.matched_sg_rules_all : {
      rule_id   = m.rule_id
      nic_key   = m.nic_key
      direction = m.direction
      protocol  = contains(["all", "any", ""], m.norm_proto) ? null : m.norm_proto
      port_range_min = (
        m.rule.port_range_min != null ? m.rule.port_range_min : (
          contains(["tcp", "udp"], m.norm_proto) && !contains(["all", "-1", "-1/-1", ""], m.norm_port)
          ? tonumber(regex("^([0-9]+)", trimspace(m.rule.port))[0])
          : null
        )
      )
      port_range_max = (
        m.rule.port_range_max != null ? m.rule.port_range_max : (
          contains(["tcp", "udp"], m.norm_proto) && !contains(["all", "-1", "-1/-1", ""], m.norm_port)
          ? tonumber(try(regex("^[0-9]+[-/]([0-9]+)$", trimspace(m.rule.port))[0], regex("^([0-9]+)$", trimspace(m.rule.port))[0]))
          : null
        )
      )
      remote_ip_prefix     = m.rule.remote_group_nic_key == "" ? m.rule.cidr_block : null
      remote_group_nic_key = m.rule.remote_group_nic_key
      description          = m.rule.description != "" ? m.rule.description : "Range rule ${m.rule.key}"
    }
    if contains(["accept", "allow"], m.action)
  ]

  sg_rules_map = { for r in local.materialized_sg_rules : r.rule_id => r }

  # Include DROP/DENY egress rules so explicitly egress-isolated NICs never get a fallback 0.0.0.0/0 allow-all rule.
  nics_with_explicit_egress = toset([
    for m in local.matched_sg_rules_all : m.nic_key
    if m.direction == "egress"
  ])

  nics_needing_default_egress = var.default_egress_allow_all ? {
    for nkey, nic in local.nics_with_port_security : nkey => nic
    if !contains(local.nics_with_explicit_egress, nkey)
  } : {}

  # Floating IP pool resolution (null-safe; avoids coalesce() empty-string crash).
  eips = { for e in var.eips : e.key => e }

  need_external_network_lookup = (
    length(local.eips) > 0 &&
    trimspace(var.external_network_name) == "" &&
    trimspace(var.external_network_id) != ""
  )

  resolved_floating_ip_pool = trimspace(var.external_network_name) != "" ? trimspace(var.external_network_name) : (
    local.need_external_network_lookup ? (
      try(data.openstack_networking_network_v2.external[0].name, null) != null ? trimspace(data.openstack_networking_network_v2.external[0].name) : ""
    ) : ""
  )

  # Direct 1:1 Floating IP associations (VM NIC or container reserved port).
  direct_eips = {
    for ekey, eip in local.eips : ekey => merge(eip, {
      target_reserved_port_key = trimspace(eip.bind_reserved_port_key)
      target_nic_key = (
        trimspace(eip.bind_reserved_port_key) != "" ? "" : (
          eip.bind_nic_key != "" ? eip.bind_nic_key : (
            eip.bind_host_key != "" ? (
              try(one([for nic in local.ordered_host_nics[eip.bind_host_key] : nic.key if nic.device_index == eip.bind_device_index]), null) != null
              ? one([for nic in local.ordered_host_nics[eip.bind_host_key] : nic.key if nic.device_index == eip.bind_device_index])
              : try(local.primary_nic_key_by_host[eip.bind_host_key], "")
            ) : ""
          )
        )
      )
    })
    if lower(eip.mode) == "direct" || (lower(eip.mode) == "" && (eip.bind_host_key != "" || eip.bind_nic_key != "" || trimspace(eip.bind_reserved_port_key) != ""))
  }

  direct_eip_by_host = {
    for hkey, _ in local.hosts : hkey => try(
      one([
        for ekey, deip in local.direct_eips : ekey
        if contains(keys(local.nics), deip.target_nic_key) && local.nics[deip.target_nic_key].host_key == hkey
      ]),
      try(
        [
          for ekey, deip in local.direct_eips : ekey
          if contains(keys(local.nics), deip.target_nic_key) && local.nics[deip.target_nic_key].host_key == hkey
        ][0],
        null,
      ),
    )
  }

  # DNAT port forwarding resolution (supports both VM NICs and container reserved_ports).
  resolved_dnat_entries = {
    for entry in var.dnat_entries : entry.key => merge(entry, {
      resolved_reserved_port_key = trimspace(entry.reserved_port_key)
      resolved_nic_key = (
        trimspace(entry.reserved_port_key) != "" ? "" : (
          entry.nic_key != "" ? entry.nic_key : (
            entry.private_ip != null && trimspace(entry.private_ip) != "" ? (
              try(one([
                for nic in local.ordered_host_nics[entry.host_key] : nic.key
                if trimspace(nic.private_ip) == trimspace(entry.private_ip) || contains(local.nic_secondary_fixed_ips[nic.key], trimspace(entry.private_ip))
                ]), null) != null ? one([
                for nic in local.ordered_host_nics[entry.host_key] : nic.key
                if trimspace(nic.private_ip) == trimspace(entry.private_ip) || contains(local.nic_secondary_fixed_ips[nic.key], trimspace(entry.private_ip))
              ]) : try(local.primary_nic_key_by_host[entry.host_key], "")
              ) : (
              entry.device_index != null ? (
                try(one([for nic in local.ordered_host_nics[entry.host_key] : nic.key if nic.device_index == entry.device_index]), null) != null
                ? one([for nic in local.ordered_host_nics[entry.host_key] : nic.key if nic.device_index == entry.device_index])
                : try(local.primary_nic_key_by_host[entry.host_key], "")
              ) : try(local.primary_nic_key_by_host[entry.host_key], "")
            )
          )
        )
      )
    })
  }

  dnat_eip_keys = toset([for entry in var.dnat_entries : entry.eip_key])

  external_attached_zone_keys = setunion(
    toset([for zkey, _ in local.snat_zones : zkey if !local.zone_no_gateway[zkey]]),
    toset(keys(local.shared_router_non_snat_zones)),
  )

  # Entry host resolution for output.public_entry.
  resolved_entry_host_key = (
    var.entry_host_key != "" && contains(keys(local.hosts), var.entry_host_key)
    ? var.entry_host_key
    : (length(var.hosts) > 0 ? var.hosts[0].key : "")
  )

  entry_dnat_eip_keys = distinct([
    for entry in var.dnat_entries : entry.eip_key
    if entry.host_key == local.resolved_entry_host_key
  ])

  entry_eip_key = (
    local.resolved_entry_host_key == "" ? null : (
      try(local.direct_eip_by_host[local.resolved_entry_host_key], null) != null
      ? local.direct_eip_by_host[local.resolved_entry_host_key]
      : (length(local.entry_dnat_eip_keys) > 0 ? local.entry_dnat_eip_keys[0] : null)
    )
  )

  primary_zone_key = (
    local.resolved_entry_host_key != ""
    ? local.hosts[local.resolved_entry_host_key].zone_key
    : var.network_zones[0].key
  )
}

data "openstack_networking_network_v2" "external" {
  count      = local.need_external_network_lookup ? 1 : 0
  network_id = var.external_network_id
}

# -----------------------------------------------------------------------------
# Multi-segment Neutron Networks, Subnets, Host Routes, and Routers
# -----------------------------------------------------------------------------

resource "openstack_networking_network_v2" "zones" {
  for_each = local.zones

  name           = substr("${var.resource_name_prefix}-${each.key}-net", 0, 64)
  description    = "Range network zone ${each.value.name} (RangeInstanceId=${var.range_instance_id})"
  admin_state_up = true
  tags           = var.enable_neutron_tags ? setunion(local.base_neutron_tags, toset(["ZoneKey=${each.key}", "PlatformResourceType=network"])) : null
}

resource "openstack_networking_subnet_v2" "zones" {
  for_each = local.zones

  name            = substr("${var.resource_name_prefix}-${each.key}-sub", 0, 64)
  description     = "Range subnet ${each.value.name} (RangeInstanceId=${var.range_instance_id})"
  network_id      = openstack_networking_network_v2.zones[each.key].id
  cidr            = each.value.cidr
  ip_version      = 4
  enable_dhcp     = true
  no_gateway      = local.zone_no_gateway[each.key]
  dns_nameservers = each.value.dns_nameservers != null ? each.value.dns_nameservers : var.default_dns_nameservers
  tags            = var.enable_neutron_tags ? setunion(local.base_neutron_tags, toset(["ZoneKey=${each.key}", "PlatformResourceType=subnet"])) : null
}

resource "openstack_networking_subnet_route_v2" "zone_routes" {
  for_each = local.zone_host_routes_map

  subnet_id        = openstack_networking_subnet_v2.zones[each.value.zone_key].id
  destination_cidr = each.value.destination_cidr
  next_hop         = each.value.next_hop
}

resource "openstack_networking_router_v2" "external" {
  count = local.need_external_router ? 1 : 0

  name                = substr("${var.resource_name_prefix}-ext-router", 0, 64)
  description         = "Range external SNAT/FIP router (RangeInstanceId=${var.range_instance_id})"
  admin_state_up      = true
  external_network_id = var.external_network_id
  # Omit enable_snat so non-admin tenants use Neutron's default enable_snat_by_default = True without triggering 403 Forbidden.
  enable_snat = null
  tags        = var.enable_neutron_tags ? setunion(local.base_neutron_tags, toset(["RouterRole=external", "PlatformResourceType=router"])) : null

  lifecycle {
    precondition {
      condition     = length(trimspace(var.external_network_id)) > 0
      error_message = "external_network_id is required when any zone enables SNAT or Floating IPs/DNAT entries are declared."
    }
  }
}

resource "openstack_networking_router_interface_v2" "external_zones" {
  for_each = local.snat_zones

  router_id = openstack_networking_router_v2.external[0].id
  subnet_id = openstack_networking_subnet_v2.zones[each.key].id

  lifecycle {
    precondition {
      condition     = !local.zone_no_gateway[each.key]
      error_message = "SNAT-enabled zone '${each.key}' cannot set no_gateway = true because Neutron requires a gateway IP to attach a router interface."
    }
  }
}

resource "openstack_networking_router_interface_v2" "shared_non_snat_zones" {
  for_each = local.shared_router_non_snat_zones

  router_id = openstack_networking_router_v2.external[0].id
  subnet_id = openstack_networking_subnet_v2.zones[each.key].id
}

resource "openstack_networking_router_v2" "internal" {
  count = local.need_internal_router ? 1 : 0

  name           = substr("${var.resource_name_prefix}-int-router", 0, 64)
  description    = "Range isolated internal router without external gateway (RangeInstanceId=${var.range_instance_id})"
  admin_state_up = true
  tags           = var.enable_neutron_tags ? setunion(local.base_neutron_tags, toset(["RouterRole=internal", "PlatformResourceType=router"])) : null
}

resource "openstack_networking_router_interface_v2" "internal_zones" {
  for_each = local.internal_router_zones

  router_id = openstack_networking_router_v2.internal[0].id
  subnet_id = openstack_networking_subnet_v2.zones[each.key].id
}

# -----------------------------------------------------------------------------
# Per-Host, Per-NIC Security Groups & Rules
# -----------------------------------------------------------------------------

resource "openstack_networking_secgroup_v2" "nics" {
  for_each = local.nics_with_port_security

  name                 = substr("${var.resource_name_prefix}-${each.key}-sg", 0, 64)
  description          = "Range NIC security group ${each.key} (RangeInstanceId=${var.range_instance_id})"
  delete_default_rules = true
  tags                 = var.enable_neutron_tags ? setunion(local.base_neutron_tags, toset(["HostKey=${each.value.host_key}", "NicKey=${each.key}", "PlatformResourceType=security-group"])) : null
}

resource "openstack_networking_secgroup_rule_v2" "nics" {
  for_each = local.sg_rules_map

  direction         = each.value.direction
  ethertype         = "IPv4"
  protocol          = each.value.protocol
  port_range_min    = each.value.port_range_min
  port_range_max    = each.value.port_range_max
  remote_ip_prefix  = each.value.remote_ip_prefix
  remote_group_id   = each.value.remote_group_nic_key != "" ? try(openstack_networking_secgroup_v2.nics[each.value.remote_group_nic_key].id, null) : null
  description       = each.value.description
  security_group_id = openstack_networking_secgroup_v2.nics[each.value.nic_key].id

  lifecycle {
    precondition {
      condition     = each.value.remote_group_nic_key == "" || contains(keys(local.nics_with_port_security), each.value.remote_group_nic_key)
      error_message = "Security group rule '${each.key}' references remote_group_nic_key '${each.value.remote_group_nic_key}', which does not have an active security group (missing NIC or port_security_enabled = false)."
    }
  }
}

resource "openstack_networking_secgroup_rule_v2" "default_egress" {
  for_each = local.nics_needing_default_egress

  direction         = "egress"
  ethertype         = "IPv4"
  remote_ip_prefix  = "0.0.0.0/0"
  description       = "Default IPv4 egress for NIC ${each.key}"
  security_group_id = openstack_networking_secgroup_v2.nics[each.key].id
}

# -----------------------------------------------------------------------------
# Neutron Ports (Primary, Multi-NIC, Secondary Fixed IPs & Allowed Address Pairs)
# -----------------------------------------------------------------------------

resource "openstack_networking_port_v2" "nics" {
  for_each = local.nics

  name           = substr("${var.resource_name_prefix}-${each.key}-port", 0, 64)
  description    = each.value.description != "" ? "${each.value.description} (RangeInstanceId=${var.range_instance_id})" : "Range NIC ${each.key} (RangeInstanceId=${var.range_instance_id})"
  network_id     = openstack_networking_network_v2.zones[each.value.zone_key].id
  admin_state_up = true
  # Omit port_security_enabled when true/default so clusters without the Neutron port-security extension do not return 400.
  port_security_enabled = each.value.port_security_enabled == false ? false : null
  no_security_groups    = each.value.port_security_enabled == false ? true : null
  security_group_ids    = each.value.port_security_enabled == false ? null : toset([openstack_networking_secgroup_v2.nics[each.key].id])
  tags                  = var.enable_neutron_tags ? setunion(local.base_neutron_tags, toset(["HostKey=${each.value.host_key}", "NicKey=${each.key}", "PlatformResourceType=port"])) : null

  fixed_ip {
    subnet_id  = openstack_networking_subnet_v2.zones[each.value.zone_key].id
    ip_address = trimspace(each.value.private_ip) != "" ? trimspace(each.value.private_ip) : null
  }

  # Single-host secondary IPv4 addresses are bound as Neutron fixed_ip blocks so IPAM reserves them and DNAT can target them.
  dynamic "fixed_ip" {
    for_each = local.nic_secondary_fixed_ips[each.key]
    content {
      subnet_id  = openstack_networking_subnet_v2.zones[each.value.zone_key].id
      ip_address = fixed_ip.value
    }
  }

  # CIDR secondary_ips and explicit allowed_address_pairs (single IP, CIDR, or 0.0.0.0/0 for router/firewall/L2 lab VMs).
  # Neutron rejects allowed_address_pairs when port_security_enabled = false.
  dynamic "allowed_address_pairs" {
    for_each = each.value.port_security_enabled == false ? toset([]) : toset(local.nic_allowed_address_pairs[each.key])
    content {
      ip_address = allowed_address_pairs.value
    }
  }

  depends_on = [
    openstack_networking_secgroup_rule_v2.nics,
    openstack_networking_secgroup_rule_v2.default_egress,
  ]
}

# Unbound Neutron IPAM reservation ports (e.g. container fixed IPs on ipvlan L2) to prevent DHCP/VM IP collisions.
resource "openstack_networking_port_v2" "reserved" {
  for_each = local.reserved_ports

  name               = trimspace(each.value.name) != "" ? trimspace(each.value.name) : substr("${var.resource_name_prefix}-rsv-${each.key}", 0, 64)
  description        = trimspace(each.value.description) != "" ? "${trimspace(each.value.description)} (RangeInstanceId=${var.range_instance_id})" : "Reserved IPAM port ${each.key} (RangeInstanceId=${var.range_instance_id})"
  network_id         = openstack_networking_network_v2.zones[each.value.zone_key].id
  admin_state_up     = false
  no_security_groups = true
  tags               = var.enable_neutron_tags ? setunion(local.base_neutron_tags, toset([substr("ReservedPortKey=${each.key}", 0, 60), substr("ZoneKey=${each.value.zone_key}", 0, 60), "PlatformResourceType=container_reserved_port", "ContainerPortRole=reserved"])) : null

  fixed_ip {
    subnet_id  = openstack_networking_subnet_v2.zones[each.value.zone_key].id
    ip_address = trimspace(each.value.ip_address)
  }

  lifecycle {
    precondition {
      condition     = contains(keys(local.zones), each.value.zone_key)
      error_message = "Reserved port '${each.key}' references undeclared zone_key '${each.value.zone_key}'."
    }
  }
}

# Union security groups and no-fixed-IP hotplug ports for dedicated container host VMs (range-owned single-owner state).
resource "openstack_networking_secgroup_v2" "container_host_ports" {
  for_each = local.container_host_ports

  name                 = substr("${var.resource_name_prefix}-chp-${each.key}-sg", 0, 64)
  description          = "Range container host port union security group ${each.key} (RangeInstanceId=${var.range_instance_id})"
  delete_default_rules = true
  tags                 = var.enable_neutron_tags ? setunion(local.base_neutron_tags, toset([substr("ContainerHostPortKey=${each.key}", 0, 60), substr("ZoneKey=${each.value.zone_key}", 0, 60), "PlatformResourceType=security-group"])) : null
}

resource "openstack_networking_secgroup_rule_v2" "container_host_ports" {
  for_each = local.container_host_sg_rules

  direction         = each.value.direction
  ethertype         = "IPv4"
  protocol          = each.value.protocol
  port_range_min    = each.value.port_range_min
  port_range_max    = each.value.port_range_max
  remote_ip_prefix  = each.value.remote_ip_prefix
  description       = each.value.description
  security_group_id = openstack_networking_secgroup_v2.container_host_ports[each.value.port_key].id
}

resource "openstack_networking_secgroup_rule_v2" "container_host_default_egress" {
  for_each = local.container_host_ports_needing_default_egress

  direction         = "egress"
  ethertype         = "IPv4"
  remote_ip_prefix  = "0.0.0.0/0"
  description       = "Default IPv4 egress for container host port ${each.key}"
  security_group_id = openstack_networking_secgroup_v2.container_host_ports[each.key].id
}

resource "openstack_networking_port_v2" "container_host_ports" {
  for_each = local.container_host_ports

  name               = trimspace(each.value.name) != "" ? trimspace(each.value.name) : substr("${var.resource_name_prefix}-chp-${each.key}", 0, 64)
  description        = trimspace(each.value.description) != "" ? "${trimspace(each.value.description)} (RangeInstanceId=${var.range_instance_id})" : "Container host hotplug port ${each.key} (RangeInstanceId=${var.range_instance_id})"
  network_id         = openstack_networking_network_v2.zones[each.value.zone_key].id
  admin_state_up     = true
  no_fixed_ip        = true
  security_group_ids = toset([openstack_networking_secgroup_v2.container_host_ports[each.key].id])
  tags               = var.enable_neutron_tags ? setunion(local.base_neutron_tags, toset(compact([substr("ContainerHostPortKey=${each.key}", 0, 60), substr("ZoneKey=${each.value.zone_key}", 0, 60), trimspace(each.value.host_slot_key) != "" ? substr("ContainerHostSlot=${trimspace(each.value.host_slot_key)}", 0, 60) : "", "ContainerPortRole=hotplug", "PlatformResourceType=container_hotplug_port"]))) : null

  dynamic "allowed_address_pairs" {
    for_each = toset([for ip in each.value.allowed_address_pairs : trimspace(ip)])
    content {
      ip_address = allowed_address_pairs.value
    }
  }

  depends_on = [
    openstack_networking_subnet_v2.zones,
    openstack_networking_secgroup_rule_v2.container_host_ports,
    openstack_networking_secgroup_rule_v2.container_host_default_egress,
  ]

  lifecycle {
    precondition {
      condition     = contains(keys(local.zones), each.value.zone_key)
      error_message = "Container host port '${each.key}' references undeclared zone_key '${each.value.zone_key}'."
    }
  }
}

# -----------------------------------------------------------------------------
# Nova Compute Instances
# -----------------------------------------------------------------------------

resource "openstack_compute_instance_v2" "hosts" {
  for_each = local.hosts

  name = each.value.name
  # Omit top-level image_id whenever block_device list is used (Cinder boot or extra data disks).
  image_id = (each.value.boot_from_volume || length(each.value.data_disks) > 0) ? null : each.value.image_id

  flavor_id = trimspace(each.value.flavor_id) != "" ? trimspace(each.value.flavor_id) : null
  flavor_name = trimspace(each.value.flavor_id) == "" ? (
    trimspace(each.value.flavor_name) != "" ? trimspace(each.value.flavor_name) : (
      trimspace(each.value.instance_type) != "" ? trimspace(each.value.instance_type) : null
    )
  ) : null

  availability_zone = trimspace(each.value.availability_zone) != "" ? trimspace(each.value.availability_zone) : (trimspace(var.zone_id) != "" ? trimspace(var.zone_id) : null)
  key_pair          = trimspace(each.value.key_pair) != "" ? trimspace(each.value.key_pair) : (trimspace(var.default_key_pair) != "" ? trimspace(var.default_key_pair) : null)
  config_drive      = each.value.config_drive != null ? each.value.config_drive : var.default_config_drive
  user_data         = lookup(var.host_user_data, each.key, "") != "" ? lookup(var.host_user_data, each.key, "") : (each.value.user_data != "" ? each.value.user_data : null)

  metadata = {
    for k, v in merge(
      local.base_metadata,
      each.value.metadata,
      {
        PlatformHostKey      = each.key
        PlatformResourceType = "ecs"
        CreationIntentId     = each.value.creation_intent_id
      },
    ) : k => v
    if trimspace(v) != ""
  }

  # Root block device: created when boot_from_volume = true (Cinder) OR when data_disks are attached to an ephemeral root.
  dynamic "block_device" {
    for_each = (each.value.boot_from_volume || length(each.value.data_disks) > 0) ? [1] : []
    content {
      uuid                  = each.value.image_id
      source_type           = "image"
      destination_type      = each.value.boot_from_volume ? "volume" : "local"
      volume_size           = each.value.boot_from_volume ? each.value.system_disk_size : null
      volume_type           = each.value.boot_from_volume && trimspace(each.value.volume_type) != "" ? trimspace(each.value.volume_type) : null
      boot_index            = 0
      delete_on_termination = true
    }
  }

  # Optional additional Cinder data volumes attached at boot.
  dynamic "block_device" {
    for_each = each.value.data_disks
    content {
      source_type           = "blank"
      destination_type      = "volume"
      volume_size           = block_device.value.size
      volume_type           = trimspace(block_device.value.volume_type) != "" ? trimspace(block_device.value.volume_type) : null
      boot_index            = -1
      delete_on_termination = block_device.value.delete_on_termination
    }
  }

  # Attach all declared NICs in deterministic device_index order.
  dynamic "network" {
    for_each = local.ordered_host_nics[each.key]
    content {
      port           = openstack_networking_port_v2.nics[network.value.key].id
      access_network = network.value.device_index == 0
    }
  }

  vendor_options {
    detach_ports_before_destroy = true
  }

  lifecycle {
    ignore_changes = [
      metadata["PlatformCreateJobId"],
      metadata["BillingStartAt"],
    ]
  }
}

# -----------------------------------------------------------------------------
# Public Entrypoints: Floating IPs (Direct 1:1 Association & DNAT Port Forwarding)
# -----------------------------------------------------------------------------

resource "openstack_networking_floatingip_v2" "eips" {
  for_each = local.eips

  pool        = local.resolved_floating_ip_pool
  description = each.value.name != "" ? "${each.value.name} (RangeInstanceId=${var.range_instance_id})" : "Range Floating IP ${each.key} (RangeInstanceId=${var.range_instance_id})"
  tags        = var.enable_neutron_tags ? setunion(local.base_neutron_tags, toset(["EipKey=${each.key}", "PlatformResourceType=floating-ip"])) : null

  lifecycle {
    precondition {
      condition     = length(trimspace(local.resolved_floating_ip_pool)) > 0
      error_message = "external_network_name (or external_network_id) is required to allocate Floating IPs."
    }
  }
}

resource "openstack_networking_floatingip_associate_v2" "direct" {
  for_each = local.direct_eips

  floating_ip = openstack_networking_floatingip_v2.eips[each.key].address
  port_id = (
    each.value.target_reserved_port_key != ""
    ? openstack_networking_port_v2.reserved[each.value.target_reserved_port_key].id
    : openstack_networking_port_v2.nics[each.value.target_nic_key].id
  )
  fixed_ip = (
    each.value.target_reserved_port_key != ""
    ? trimspace(local.reserved_ports[each.value.target_reserved_port_key].ip_address)
    : (trimspace(local.nics[each.value.target_nic_key].private_ip) != "" ? trimspace(local.nics[each.value.target_nic_key].private_ip) : null)
  )

  depends_on = [
    openstack_networking_router_interface_v2.external_zones,
    openstack_networking_router_interface_v2.shared_non_snat_zones,
    openstack_compute_instance_v2.hosts,
    openstack_networking_port_v2.reserved,
  ]

  lifecycle {
    precondition {
      condition     = !contains(local.dnat_eip_keys, each.key)
      error_message = "Floating IP '${each.key}' cannot be directly associated with a port and simultaneously used for Neutron port forwarding (DNAT)."
    }
    precondition {
      condition = (
        each.value.target_reserved_port_key != ""
        ? contains(keys(local.reserved_ports), each.value.target_reserved_port_key)
        : contains(keys(local.nics), each.value.target_nic_key)
      )
      error_message = "Direct Floating IP '${each.key}' must target a declared NIC or reserved_port."
    }
    precondition {
      condition = contains(
        local.external_attached_zone_keys,
        each.value.target_reserved_port_key != ""
        ? try(local.reserved_ports[each.value.target_reserved_port_key].zone_key, "")
        : try(local.nics[each.value.target_nic_key].zone_key, ""),
      )
      error_message = "Direct Floating IP '${each.key}' target port must reside in a subnet attached to the external router (enable_snat = true or non_snat_zone_mode = 'shared_router')."
    }
  }
}

resource "openstack_networking_portforwarding_v2" "dnat" {
  for_each = local.resolved_dnat_entries

  floatingip_id = openstack_networking_floatingip_v2.eips[each.value.eip_key].id
  internal_port_id = (
    each.value.resolved_reserved_port_key != ""
    ? openstack_networking_port_v2.reserved[each.value.resolved_reserved_port_key].id
    : openstack_networking_port_v2.nics[each.value.resolved_nic_key].id
  )
  internal_ip_address = (
    each.value.resolved_reserved_port_key != ""
    ? trimspace(local.reserved_ports[each.value.resolved_reserved_port_key].ip_address)
    : (
      each.value.private_ip != null && trimspace(each.value.private_ip) != ""
      ? trimspace(each.value.private_ip)
      : (trimspace(local.nics[each.value.resolved_nic_key].private_ip) != "" ? trimspace(local.nics[each.value.resolved_nic_key].private_ip) : openstack_networking_port_v2.nics[each.value.resolved_nic_key].all_fixed_ips[0])
    )
  )
  internal_port = each.value.internal_port
  external_port = each.value.external_port
  protocol      = lower(each.value.protocol)
  description   = each.value.description != "" ? each.value.description : "Range DNAT ${each.key}"

  depends_on = [
    openstack_networking_router_interface_v2.external_zones,
    openstack_networking_router_interface_v2.shared_non_snat_zones,
    openstack_compute_instance_v2.hosts,
    openstack_networking_port_v2.reserved,
  ]

  lifecycle {
    precondition {
      condition     = contains(keys(local.eips), each.value.eip_key)
      error_message = "DNAT entry '${each.key}' references undeclared eip_key '${each.value.eip_key}'."
    }
    precondition {
      condition     = !contains(keys(local.direct_eips), each.value.eip_key)
      error_message = "Floating IP '${each.value.eip_key}' cannot be directly associated with a port and simultaneously used for Neutron port forwarding (DNAT)."
    }
    precondition {
      condition = (
        each.value.resolved_reserved_port_key != ""
        ? contains(keys(local.reserved_ports), each.value.resolved_reserved_port_key)
        : (each.value.private_ip == null || trimspace(each.value.private_ip) == "" || contains(local.host_fixed_ips[each.value.host_key], trimspace(each.value.private_ip)))
      )
      error_message = "DNAT entry '${each.key}' must target a declared reserved_port or an IPAM fixed_ip owned by host '${each.value.host_key}'."
    }
    precondition {
      condition = contains(
        local.external_attached_zone_keys,
        each.value.resolved_reserved_port_key != ""
        ? try(local.reserved_ports[each.value.resolved_reserved_port_key].zone_key, "")
        : try(local.nics[each.value.resolved_nic_key].zone_key, ""),
      )
      error_message = "DNAT entry '${each.key}' target port must reside in a subnet attached to the external router (enable_snat = true or non_snat_zone_mode = 'shared_router')."
    }
  }
}
