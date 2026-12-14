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

  snat_zones = {
    for zkey, zone in local.zones : zkey => zone
    if local.zone_snat_enabled[zkey]
  }

  non_snat_zones = {
    for zkey, zone in local.zones : zkey => zone
    if !local.zone_snat_enabled[zkey]
  }

  need_external_router = (
    length(local.snat_zones) > 0 ||
    length(var.eips) > 0 ||
    length(var.dnat_entries) > 0
  )

  need_internal_router = (
    length(local.non_snat_zones) > 0 &&
    (
      var.non_snat_zone_mode == "isolated_router" ||
      (var.non_snat_zone_mode == "shared_router" && !local.need_external_router)
    )
  )

  shared_router_non_snat_zones = (
    var.non_snat_zone_mode == "shared_router" && local.need_external_router
    ? local.non_snat_zones
    : {}
  )

  internal_router_zones = (
    local.need_internal_router ? local.non_snat_zones : {}
  )

  # Synthesize a primary NIC (<host_key>-0) for any host not explicitly declared in var.network_interfaces.
  explicit_nic_host_keys = toset([for nic in var.network_interfaces : nic.host_key])

  synthesized_primary_nics = [
    for h in var.hosts : {
      key           = "${h.key}-0"
      host_key      = h.key
      device_index  = 0
      zone_key      = h.zone_key
      private_ip    = h.private_ip
      secondary_ips = []
      description   = "Auto-generated primary NIC for ${h.key}"
    }
    if !contains(local.explicit_nic_host_keys, h.key)
  ]

  all_nics_list = concat(var.network_interfaces, local.synthesized_primary_nics)
  nics          = { for nic in local.all_nics_list : nic.key => nic }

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

  # Expand security group rules to concrete NIC security groups.
  materialized_sg_rules = flatten([
    for nkey, nic in local.nics : [
      for ridx, rule in var.security_group_rules : {
        rule_id   = "${nkey}:${format("%03d", ridx)}:${rule.key}"
        nic_key   = nkey
        direction = contains(["ingress", "inbound"], lower(rule.direction)) ? "ingress" : "egress"
        protocol  = contains(["all", "any", ""], lower(coalesce(rule.protocol, ""))) ? null : lower(rule.protocol)
        port_range_min = (
          rule.port_range_min != null ? rule.port_range_min : (
            contains(["tcp", "udp"], lower(coalesce(rule.protocol, ""))) && !contains(["all", "-1", "-1/-1", ""], lower(rule.port))
            ? tonumber(regex("^([0-9]+)", rule.port)[0])
            : null
          )
        )
        port_range_max = (
          rule.port_range_max != null ? rule.port_range_max : (
            contains(["tcp", "udp"], lower(coalesce(rule.protocol, ""))) && !contains(["all", "-1", "-1/-1", ""], lower(rule.port))
            ? tonumber(try(regex("^[0-9]+[-/]([0-9]+)$", rule.port)[0], regex("^([0-9]+)$", rule.port)[0]))
            : null
          )
        )
        remote_ip_prefix     = rule.remote_group_nic_key == "" ? rule.cidr_block : null
        remote_group_nic_key = rule.remote_group_nic_key
        description          = rule.description != "" ? rule.description : "Range rule ${rule.key}"
      }
      if contains(["accept", "allow"], lower(rule.action)) &&
      rule.host_key == nic.host_key &&
      (rule.nic_key != "" ? rule.nic_key == nkey : (rule.device_index == null || rule.device_index == nic.device_index))
    ]
  ])

  sg_rules_map = { for r in local.materialized_sg_rules : r.rule_id => r }

  nics_with_explicit_egress = toset([
    for r in local.materialized_sg_rules : r.nic_key
    if r.direction == "egress"
  ])

  nics_needing_default_egress = var.default_egress_allow_all ? {
    for nkey, nic in local.nics : nkey => nic
    if !contains(local.nics_with_explicit_egress, nkey)
  } : {}

  # Floating IP pool resolution.
  eips = { for e in var.eips : e.key => e }

  need_external_network_lookup = (
    length(local.eips) > 0 &&
    trimspace(var.external_network_name) == "" &&
    trimspace(var.external_network_id) != ""
  )

  resolved_floating_ip_pool = trimspace(var.external_network_name) != "" ? trimspace(var.external_network_name) : (
    local.need_external_network_lookup ? coalesce(try(data.openstack_networking_network_v2.external[0].name, ""), "") : ""
  )

  # Direct 1:1 Floating IP associations.
  direct_eips = {
    for ekey, eip in local.eips : ekey => merge(eip, {
      target_nic_key = (
        eip.bind_nic_key != "" ? eip.bind_nic_key : (
          eip.bind_host_key != "" ? coalesce(
            try(one([for nic in local.ordered_host_nics[eip.bind_host_key] : nic.key if nic.device_index == eip.bind_device_index]), null),
            local.primary_nic_key_by_host[eip.bind_host_key],
          ) : ""
        )
      )
    })
    if lower(eip.mode) == "direct" || (lower(eip.mode) == "" && (eip.bind_host_key != "" || eip.bind_nic_key != ""))
  }

  direct_eip_by_host = {
    for hkey, _ in local.hosts : hkey => try(
      one([
        for ekey, deip in local.direct_eips : ekey
        if local.nics[deip.target_nic_key].host_key == hkey
      ]),
      try(
        [
          for ekey, deip in local.direct_eips : ekey
          if local.nics[deip.target_nic_key].host_key == hkey
        ][0],
        null,
      ),
    )
  }

  # DNAT port forwarding resolution.
  resolved_dnat_entries = {
    for entry in var.dnat_entries : entry.key => merge(entry, {
      resolved_nic_key = (
        entry.nic_key != "" ? entry.nic_key : (
          entry.private_ip != null && entry.private_ip != "" ? coalesce(
            try(one([
              for nic in local.ordered_host_nics[entry.host_key] : nic.key
              if nic.private_ip == entry.private_ip || contains(nic.secondary_ips, entry.private_ip)
            ]), null),
            local.primary_nic_key_by_host[entry.host_key],
            ) : (
            entry.device_index != null ? coalesce(
              try(one([for nic in local.ordered_host_nics[entry.host_key] : nic.key if nic.device_index == entry.device_index]), null),
              local.primary_nic_key_by_host[entry.host_key],
            ) : local.primary_nic_key_by_host[entry.host_key]
          )
        )
      )
    })
  }

  dnat_eip_keys = toset([for entry in var.dnat_entries : entry.eip_key])

  external_attached_zone_keys = setunion(
    toset(keys(local.snat_zones)),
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
# Multi-segment Neutron Networks, Subnets, and Routers
# -----------------------------------------------------------------------------

resource "openstack_networking_network_v2" "zones" {
  for_each = local.zones

  name           = substr("${var.resource_name_prefix}-${each.key}-net", 0, 64)
  description    = "Range network zone ${each.value.name} (${var.range_instance_id})"
  admin_state_up = true
  tags           = setunion(local.base_neutron_tags, toset(["ZoneKey=${each.key}", "PlatformResourceType=network"]))
}

resource "openstack_networking_subnet_v2" "zones" {
  for_each = local.zones

  name            = substr("${var.resource_name_prefix}-${each.key}-sub", 0, 64)
  description     = "Range subnet ${each.value.name} (${var.range_instance_id})"
  network_id      = openstack_networking_network_v2.zones[each.key].id
  cidr            = each.value.cidr
  ip_version      = 4
  enable_dhcp     = true
  dns_nameservers = coalesce(each.value.dns_nameservers, var.default_dns_nameservers)
  tags            = setunion(local.base_neutron_tags, toset(["ZoneKey=${each.key}", "PlatformResourceType=subnet"]))
}

resource "openstack_networking_router_v2" "external" {
  count = local.need_external_router ? 1 : 0

  name                = substr("${var.resource_name_prefix}-ext-router", 0, 64)
  description         = "Range external SNAT/FIP router (${var.range_instance_id})"
  admin_state_up      = true
  external_network_id = var.external_network_id
  enable_snat         = true
  tags                = setunion(local.base_neutron_tags, toset(["RouterRole=external", "PlatformResourceType=router"]))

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
}

resource "openstack_networking_router_interface_v2" "shared_non_snat_zones" {
  for_each = local.shared_router_non_snat_zones

  router_id = openstack_networking_router_v2.external[0].id
  subnet_id = openstack_networking_subnet_v2.zones[each.key].id
}

resource "openstack_networking_router_v2" "internal" {
  count = local.need_internal_router ? 1 : 0

  name           = substr("${var.resource_name_prefix}-int-router", 0, 64)
  description    = "Range isolated internal router without external gateway (${var.range_instance_id})"
  admin_state_up = true
  tags           = setunion(local.base_neutron_tags, toset(["RouterRole=internal", "PlatformResourceType=router"]))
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
  for_each = local.nics

  name                 = substr("${var.resource_name_prefix}-${each.key}-sg", 0, 64)
  description          = "Range NIC security group ${each.key} (${var.range_instance_id})"
  delete_default_rules = true
  tags                 = setunion(local.base_neutron_tags, toset(["HostKey=${each.value.host_key}", "NicKey=${each.key}", "PlatformResourceType=security-group"]))
}

resource "openstack_networking_secgroup_rule_v2" "nics" {
  for_each = local.sg_rules_map

  direction         = each.value.direction
  ethertype         = "IPv4"
  protocol          = each.value.protocol
  port_range_min    = each.value.port_range_min
  port_range_max    = each.value.port_range_max
  remote_ip_prefix  = each.value.remote_ip_prefix
  remote_group_id   = each.value.remote_group_nic_key != "" ? openstack_networking_secgroup_v2.nics[each.value.remote_group_nic_key].id : null
  description       = each.value.description
  security_group_id = openstack_networking_secgroup_v2.nics[each.value.nic_key].id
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
# Neutron Ports (Primary, Multi-NIC & Secondary Private IPs)
# -----------------------------------------------------------------------------

resource "openstack_networking_port_v2" "nics" {
  for_each = local.nics

  name               = substr("${var.resource_name_prefix}-${each.key}-port", 0, 64)
  description        = each.value.description != "" ? each.value.description : "Range NIC ${each.key} (${var.range_instance_id})"
  network_id         = openstack_networking_network_v2.zones[each.value.zone_key].id
  admin_state_up     = true
  security_group_ids = toset([openstack_networking_secgroup_v2.nics[each.key].id])
  tags               = setunion(local.base_neutron_tags, toset(["HostKey=${each.value.host_key}", "NicKey=${each.key}", "PlatformResourceType=port"]))

  fixed_ip {
    subnet_id  = openstack_networking_subnet_v2.zones[each.value.zone_key].id
    ip_address = trimspace(each.value.private_ip) != "" ? trimspace(each.value.private_ip) : null
  }

  dynamic "allowed_address_pairs" {
    for_each = toset(each.value.secondary_ips)
    content {
      ip_address = allowed_address_pairs.value
    }
  }

  depends_on = [
    openstack_networking_secgroup_rule_v2.nics,
    openstack_networking_secgroup_rule_v2.default_egress,
  ]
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
  config_drive      = coalesce(each.value.config_drive, var.default_config_drive)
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
  description = each.value.name != "" ? each.value.name : "Range Floating IP ${each.key} (${var.range_instance_id})"
  tags        = setunion(local.base_neutron_tags, toset(["EipKey=${each.key}", "PlatformResourceType=floating-ip"]))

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
  port_id     = openstack_networking_port_v2.nics[each.value.target_nic_key].id
  fixed_ip    = trimspace(local.nics[each.value.target_nic_key].private_ip) != "" ? trimspace(local.nics[each.value.target_nic_key].private_ip) : null

  depends_on = [
    openstack_networking_router_interface_v2.external_zones,
    openstack_networking_router_interface_v2.shared_non_snat_zones,
    openstack_compute_instance_v2.hosts,
  ]
}

resource "openstack_networking_portforwarding_v2" "dnat" {
  for_each = local.resolved_dnat_entries

  floatingip_id       = openstack_networking_floatingip_v2.eips[each.value.eip_key].id
  internal_port_id    = openstack_networking_port_v2.nics[each.value.resolved_nic_key].id
  internal_ip_address = each.value.private_ip != null && each.value.private_ip != "" ? each.value.private_ip : (trimspace(local.nics[each.value.resolved_nic_key].private_ip) != "" ? trimspace(local.nics[each.value.resolved_nic_key].private_ip) : openstack_networking_port_v2.nics[each.value.resolved_nic_key].all_fixed_ips[0])
  internal_port       = each.value.internal_port
  external_port       = each.value.external_port
  protocol            = lower(each.value.protocol)
  description         = each.value.description != "" ? each.value.description : "Range DNAT ${each.key}"

  depends_on = [
    openstack_networking_router_interface_v2.external_zones,
    openstack_networking_router_interface_v2.shared_non_snat_zones,
    openstack_compute_instance_v2.hosts,
  ]
}

# -----------------------------------------------------------------------------
# Topology Consistency Checks
# -----------------------------------------------------------------------------

check "floating_ip_mode_exclusivity" {
  assert {
    condition     = length(setintersection(toset(keys(local.direct_eips)), local.dnat_eip_keys)) == 0
    error_message = "A Floating IP cannot be directly associated with a port and simultaneously used for Neutron port forwarding (DNAT)."
  }
}

check "dnat_owned_nic_targets" {
  assert {
    condition = alltrue([
      for entry in var.dnat_entries :
      entry.private_ip == null || entry.private_ip == "" || contains(
        flatten([
          for nic in local.ordered_host_nics[entry.host_key] :
          compact(concat([nic.private_ip], nic.secondary_ips))
        ]),
        entry.private_ip,
      )
    ])
    error_message = "DNAT private_ip must belong to a declared NIC (primary or secondary IP) of the referenced host."
  }
}

check "public_targets_attached_to_external_router" {
  assert {
    condition = alltrue([
      for _, deip in local.direct_eips :
      contains(local.external_attached_zone_keys, local.nics[deip.target_nic_key].zone_key)
      ]) && alltrue([
      for _, entry in local.resolved_dnat_entries :
      contains(local.external_attached_zone_keys, local.nics[entry.resolved_nic_key].zone_key)
    ])
    error_message = "Every direct Floating IP or DNAT target NIC must reside in a subnet attached to the external router (enable_snat = true or non_snat_zone_mode = 'shared_router')."
  }
}
