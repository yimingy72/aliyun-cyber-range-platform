variable "network_profile_id" {
  type        = string
  description = "Stable platform single-instance network profile ID."
  validation {
    condition     = can(regex("^[A-Za-z0-9][A-Za-z0-9_.:-]{0,126}$", var.network_profile_id))
    error_message = "A stable platform network profile ID is required."
  }
}

variable "creation_intent_id" {
  type        = string
  description = "Persisted creation intent ID for idempotent lifecycle and cleanup auditing."
  validation {
    condition     = can(regex("^[A-Za-z0-9][A-Za-z0-9_.:-]{0,126}$", var.creation_intent_id))
    error_message = "Persist the network creation intent before rendering the workspace."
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
  description = "Platform cloud account context ID associated with this network."
}

variable "region" {
  type        = string
  description = "OpenStack region name (e.g. RegionOne)."
  validation {
    condition     = length(trimspace(var.region)) > 0
    error_message = "Region must be non-empty."
  }
}

variable "zone_id" {
  type        = string
  default     = ""
  description = "Optional Nova compute availability zone metadata recorded in network_profile (NOT forwarded to Neutron availability_zone_hints)."
}

variable "network_availability_zone_hints" {
  type        = list(string)
  default     = []
  description = "Optional Neutron availability zone hints for network/router scheduling. Leave empty on ML2/OVN or single-AZ Neutron deployments."
  validation {
    condition     = alltrue([for az in var.network_availability_zone_hints : length(trimspace(az)) > 0])
    error_message = "network_availability_zone_hints entries must be non-empty strings."
  }
}

variable "resource_name_prefix" {
  type        = string
  description = "Short prefix used across created Neutron resources (1 to 40 characters)."
  validation {
    condition     = length(var.resource_name_prefix) > 0 && length(var.resource_name_prefix) <= 40
    error_message = "Resource name prefix must contain 1 to 40 characters."
  }
}

variable "external_network_id" {
  type        = string
  description = "OpenStack Neutron external network UUID attached to the router gateway for SNAT and Floating IP routing."
  validation {
    condition     = length(trimspace(var.external_network_id)) > 0
    error_message = "An explicit external_network_id is required for router gateway attachment."
  }
}

variable "external_network_name" {
  type        = string
  default     = ""
  description = "Optional OpenStack external network name forwarded in outputs for Floating IP pool consumers."
}

variable "enable_snat" {
  type        = bool
  default     = true
  description = "Enable SNAT on the router external gateway."
}

variable "vpc_cidr" {
  type        = string
  default     = "10.0.0.0/16"
  description = "Logical IPv4 CIDR envelope used to validate subnet_cidr containment and preserve multi-cloud parity."
  validation {
    condition     = can(cidrnetmask(var.vpc_cidr)) && try(cidrsubnet(var.vpc_cidr, 0, 0) == var.vpc_cidr, false)
    error_message = "Use a canonical IPv4 VPC CIDR."
  }
}

variable "subnet_cidr" {
  type        = string
  default     = "10.0.1.0/24"
  description = "Canonical IPv4 CIDR assigned to the shared Neutron subnet."
  validation {
    condition     = can(cidrnetmask(var.subnet_cidr)) && try(cidrsubnet(var.subnet_cidr, 0, 0) == var.subnet_cidr, false)
    error_message = "Use a canonical IPv4 subnet CIDR."
  }
}

variable "dns_nameservers" {
  type        = list(string)
  default     = ["223.5.5.5", "114.114.114.114"]
  description = "IPv4 DNS nameservers injected into the shared Neutron subnet via DHCP."
  validation {
    condition     = alltrue([for ip in var.dns_nameservers : can(cidrnetmask("${ip}/32"))])
    error_message = "All dns_nameservers entries must be valid IPv4 addresses."
  }
}

variable "ingress_rules" {
  type = list(object({
    cidr_block  = string
    protocol    = string
    port        = string
    description = optional(string, "")
  }))
  default     = []
  description = "Explicit allowed IPv4 ingress rules. Empty means closed unless allow_all_ingress = true."
  validation {
    condition = alltrue([
      for rule in var.ingress_rules : can(cidrnetmask(rule.cidr_block)) &&
      contains(["TCP", "UDP", "ICMP", "ALL"], upper(rule.protocol)) &&
      (
        (contains(["ICMP", "ALL"], upper(rule.protocol)) && contains(["all", "-1", "-1/-1", ""], lower(rule.port))) ||
        (contains(["TCP", "UDP"], upper(rule.protocol)) && (
          contains(["all", "-1", "-1/-1"], lower(rule.port)) ||
          can(regex("^[0-9]+([-/][0-9]+)?$", rule.port))
        ))
      )
    ])
    error_message = "Ingress rules must use valid IPv4 CIDRs, supported protocols (TCP/UDP/ICMP/ALL), and valid port or port-range expressions."
  }
}

variable "allow_all_ingress" {
  type        = bool
  default     = false
  description = "When true and ingress_rules is empty, creates a single IPv4 allow-all ingress rule (0.0.0.0/0) for open single-instance access."
}

variable "allow_all_egress" {
  type        = bool
  default     = true
  description = "When true, creates a default IPv4 allow-all egress rule (0.0.0.0/0)."
}

variable "extra_tags" {
  type        = map(string)
  default     = {}
  description = "Optional extra key/value tags serialized as Neutron key=value tags."
}

variable "enable_neutron_tags" {
  type        = bool
  default     = true
  description = "When false (Neutron without 'tag' extension), omit Neutron tags and rely on resource descriptions."
}
