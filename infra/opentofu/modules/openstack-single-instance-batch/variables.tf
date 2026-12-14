variable "batch_id" {
  type        = string
  description = "Frozen platform single-instance batch ID."
  validation {
    condition     = can(regex("^[A-Za-z0-9][A-Za-z0-9_.:-]{0,126}$", var.batch_id))
    error_message = "A valid batch_id is required."
  }
}

variable "cloud_account_uid" {
  type        = string
  description = "Verified OpenStack project (tenant) ID bound before resource creation."
  validation {
    condition     = can(regex("^[A-Za-z0-9][A-Za-z0-9_.:-]{0,126}$", var.cloud_account_uid))
    error_message = "A verified OpenStack project/account UID is required."
  }
}

variable "cloud_account_context_id" {
  type        = string
  default     = ""
  description = "Platform cloud account context ID associated with this batch."
}

variable "region" {
  type        = string
  description = "Frozen OpenStack region name."
  validation {
    condition     = length(trimspace(var.region)) > 0
    error_message = "Region must be non-empty."
  }
}

variable "zone_id" {
  type        = string
  default     = ""
  description = "Default Nova availability zone for batch members (optional; empty lets Nova choose)."
}

variable "network_id" {
  type        = string
  description = "Shared Neutron network ID owned by the single-instance network workspace."
  validation {
    condition     = length(trimspace(var.network_id)) > 0
    error_message = "An explicitly bound shared Neutron network_id is required."
  }
}

variable "subnet_id" {
  type        = string
  default     = ""
  description = "Default shared Neutron subnet ID for member ports (can be overridden per member)."
}

variable "security_group_id" {
  type        = string
  default     = ""
  description = "Default shared Neutron security group ID attached to member ports."
}

variable "security_group_ids" {
  type        = list(string)
  default     = []
  description = "Optional list of shared Neutron security group IDs attached to member ports (combined with security_group_id)."
}

variable "external_network_name" {
  type        = string
  default     = ""
  description = "External Neutron network name used as the Floating IP pool when any member sets allocate_public_ip = true."
}

variable "external_network_id" {
  type        = string
  default     = ""
  description = "Optional external Neutron network ID used to resolve external_network_name if external_network_name is omitted."
}

variable "default_key_pair" {
  type        = string
  default     = ""
  description = "Optional default Nova key pair name applied to members unless overridden."
}

variable "default_config_drive" {
  type        = bool
  default     = false
  description = "Default Nova config_drive setting for cloud-init / cloudbase-init user_data delivery."
}

variable "enable_neutron_tags" {
  type        = bool
  default     = true
  description = "When false (Neutron without 'tag' extension), omit Neutron tags and rely on resource descriptions."
}

variable "members" {
  description = "Frozen OpenStack VM definitions keyed by stable platform range-instance / member ID."
  type = map(object({
    instance_name      = string
    host_name          = optional(string, "")
    image_id           = string
    flavor_id          = optional(string, "")
    flavor_name        = optional(string, "")
    availability_zone  = optional(string, "")
    subnet_id          = optional(string, "")
    fixed_ip           = optional(string, "")
    security_group_ids = optional(list(string), [])
    boot_from_volume   = optional(bool, false)
    system_disk_size   = optional(number, 40)
    volume_type        = optional(string, "")
    allocate_public_ip = optional(bool, false)
    key_pair           = optional(string, "")
    config_drive       = optional(bool)
    user_data          = optional(string, "")
    creation_intent_id = optional(string, "")
    owner_user_id      = optional(string, "platform")
    platform_user_id   = optional(string, "")
    platform_scope     = optional(string, "user")
    metadata           = optional(map(string), {})
    tags               = optional(map(string), {})
  }))
  default = {}

  validation {
    condition = length(var.members) <= 99 && alltrue([
      for key, member in var.members :
      can(regex("^[A-Za-z0-9][A-Za-z0-9_.:-]{0,126}$", key)) &&
      length(trimspace(member.instance_name)) > 0 &&
      length(trimspace(member.image_id)) > 0 &&
      (length(trimspace(member.flavor_id)) > 0 || length(trimspace(member.flavor_name)) > 0) &&
      (!member.boot_from_volume || (member.system_disk_size >= 10 && member.system_disk_size <= 2048 && floor(member.system_disk_size) == member.system_disk_size)) &&
      (member.fixed_ip == "" || can(cidrnetmask("${member.fixed_ip}/32"))) &&
      contains(["user", "platform"], member.platform_scope)
    ])
    error_message = "Every member requires a valid key, instance_name, image_id, flavor_id or flavor_name, valid optional fixed_ip, valid platform_scope, and bounded system_disk_size when boot_from_volume = true."
  }
}

variable "member_user_data" {
  type        = map(string)
  sensitive   = true
  default     = {}
  description = "Optional sensitive per-member cloud-init / cloudbase-init user_data keyed by member key (takes precedence over member.user_data)."
  validation {
    condition     = alltrue([for key in keys(var.member_user_data) : contains(keys(var.members), key)])
    error_message = "Every key in member_user_data must correspond to a declared member key."
  }
}
