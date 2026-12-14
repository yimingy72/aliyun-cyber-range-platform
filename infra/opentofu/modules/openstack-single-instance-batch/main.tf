locals {
  default_security_group_ids = distinct(compact(concat(
    [trimspace(var.security_group_id)],
    [for sg in var.security_group_ids : trimspace(sg)],
  )))

  public_members = {
    for key, member in var.members : key => member
    if member.allocate_public_ip
  }

  need_external_network_lookup = (
    length(local.public_members) > 0 &&
    trimspace(var.external_network_name) == "" &&
    trimspace(var.external_network_id) != ""
  )

  resolved_floating_ip_pool = trimspace(var.external_network_name) != "" ? trimspace(var.external_network_name) : (
    local.need_external_network_lookup ? (
      try(data.openstack_networking_network_v2.external[0].name, null) != null ? trimspace(data.openstack_networking_network_v2.external[0].name) : ""
    ) : ""
  )

  member_metadata = {
    for key, member in var.members : key => merge(
      member.tags,
      member.metadata,
      {
        PlatformManaged       = "true"
        CreatedBy             = "cyber-range-platform"
        CloudProvider         = "openstack"
        CloudAccountUid       = var.cloud_account_uid
        CloudAccountContextId = var.cloud_account_context_id
        RangeInstanceId       = key
        MemberKey             = key
        BatchId               = var.batch_id
        SingleInstanceBatchId = var.batch_id
        OwnerUserId           = member.owner_user_id
        PlatformUserId        = member.owner_user_id == "platform" ? "" : (member.platform_user_id != "" ? member.platform_user_id : member.owner_user_id)
        PlatformScope         = member.platform_scope
        PlatformResourceType  = "ecs"
        CreationIntentId      = member.creation_intent_id != "" ? member.creation_intent_id : lookup(member.tags, "CreationIntentId", "")
      },
    )
  }

  member_neutron_tags = {
    for key, meta in local.member_metadata : key => toset([
      for k, v in meta :
      substr(replace("${k}=${v}", ",", "_"), 0, 60)
      if trimspace(v) != "" && contains([
        "CreatedBy",
        "CloudProvider",
        "RangeInstanceId",
        "BatchId",
        "MemberKey",
        "OwnerUserId",
        "PlatformScope",
      ], k)
    ])
  }
}

data "openstack_networking_network_v2" "external" {
  count      = local.need_external_network_lookup ? 1 : 0
  network_id = var.external_network_id
}

resource "openstack_networking_port_v2" "members" {
  for_each = var.members

  name               = "${each.value.instance_name}-port"
  description        = "Single-instance member port (RangeInstanceId=${each.key}, BatchId=${var.batch_id})"
  network_id         = var.network_id
  admin_state_up     = true
  security_group_ids = toset(length(each.value.security_group_ids) > 0 ? each.value.security_group_ids : local.default_security_group_ids)
  tags               = var.enable_neutron_tags ? setunion(local.member_neutron_tags[each.key], toset(["PlatformResourceType=port"])) : null

  dynamic "fixed_ip" {
    for_each = ((trimspace(each.value.subnet_id) != "" ? trimspace(each.value.subnet_id) : trimspace(var.subnet_id)) != "" || trimspace(each.value.fixed_ip) != "") ? [1] : []
    content {
      subnet_id  = trimspace(each.value.subnet_id) != "" ? trimspace(each.value.subnet_id) : (trimspace(var.subnet_id) != "" ? trimspace(var.subnet_id) : null)
      ip_address = trimspace(each.value.fixed_ip) != "" ? trimspace(each.value.fixed_ip) : null
    }
  }

  lifecycle {
    precondition {
      condition     = length(each.value.security_group_ids) > 0 || length(local.default_security_group_ids) > 0
      error_message = "At least one Neutron security group ID must be bound at batch or member level."
    }
    precondition {
      condition     = (trimspace(each.value.subnet_id) != "" ? trimspace(each.value.subnet_id) : trimspace(var.subnet_id)) != ""
      error_message = "Every member requires a bound subnet_id at batch or member level."
    }
  }
}

resource "openstack_compute_instance_v2" "members" {
  for_each = var.members

  name              = each.value.instance_name
  image_id          = each.value.boot_from_volume ? null : each.value.image_id
  flavor_id         = trimspace(each.value.flavor_id) != "" ? trimspace(each.value.flavor_id) : null
  flavor_name       = trimspace(each.value.flavor_id) == "" && trimspace(each.value.flavor_name) != "" ? trimspace(each.value.flavor_name) : null
  availability_zone = trimspace(each.value.availability_zone) != "" ? trimspace(each.value.availability_zone) : (trimspace(var.zone_id) != "" ? trimspace(var.zone_id) : null)
  key_pair          = trimspace(each.value.key_pair) != "" ? trimspace(each.value.key_pair) : (trimspace(var.default_key_pair) != "" ? trimspace(var.default_key_pair) : null)
  config_drive      = each.value.config_drive != null ? each.value.config_drive : var.default_config_drive
  user_data         = lookup(var.member_user_data, each.key, "") != "" ? lookup(var.member_user_data, each.key, "") : (each.value.user_data != "" ? each.value.user_data : null)
  metadata          = { for k, v in local.member_metadata[each.key] : k => v if trimspace(v) != "" }

  dynamic "block_device" {
    for_each = each.value.boot_from_volume ? [1] : []
    content {
      uuid                  = each.value.image_id
      source_type           = "image"
      destination_type      = "volume"
      volume_size           = each.value.system_disk_size
      volume_type           = trimspace(each.value.volume_type) != "" ? trimspace(each.value.volume_type) : null
      boot_index            = 0
      delete_on_termination = true
    }
  }

  network {
    port           = openstack_networking_port_v2.members[each.key].id
    access_network = true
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

resource "openstack_networking_floatingip_v2" "members" {
  for_each = local.public_members

  pool        = local.resolved_floating_ip_pool
  description = "Single-instance Floating IP (RangeInstanceId=${each.key}, BatchId=${var.batch_id})"
  tags        = var.enable_neutron_tags ? setunion(local.member_neutron_tags[each.key], toset(["PlatformResourceType=floating-ip"])) : null

  lifecycle {
    precondition {
      condition     = length(trimspace(local.resolved_floating_ip_pool)) > 0
      error_message = "external_network_name (or external_network_id) is required when any member sets allocate_public_ip = true."
    }
  }
}

resource "openstack_networking_floatingip_associate_v2" "members" {
  for_each = local.public_members

  floating_ip = openstack_networking_floatingip_v2.members[each.key].address
  # Member-scoped reference via compute instance's bound port ensures per-member DAG ordering
  # without a collection-level depends_on that would pull sibling members into a targeted destroy.
  port_id  = openstack_compute_instance_v2.members[each.key].network[0].port
  fixed_ip = trimspace(each.value.fixed_ip) != "" ? trimspace(each.value.fixed_ip) : null
}
