variable "resource_name_prefix" {
  type        = string
  description = "Short prefix applied to all Neutron and Nova resources created for this enterprise range."
  validation {
    condition     = length(var.resource_name_prefix) > 0 && length(var.resource_name_prefix) <= 40
    error_message = "resource_name_prefix must contain 1 to 40 characters."
  }
}

variable "range_instance_id" {
  type        = string
  description = "Stable platform range instance ID stamped into tags and Nova metadata."
  validation {
    condition     = can(regex("^[A-Za-z0-9][A-Za-z0-9_.:-]{0,126}$", var.range_instance_id))
    error_message = "A valid range_instance_id is required."
  }
}

variable "region" {
  type        = string
  description = "Frozen OpenStack region name."
  validation {
    condition     = length(trimspace(var.region)) > 0
    error_message = "region must be non-empty."
  }
}

variable "zone_id" {
  type        = string
  default     = ""
  description = "Default OpenStack availability zone for compute instances (optional; empty lets Nova schedule)."
}

variable "external_network_id" {
  type        = string
  default     = ""
  description = "OpenStack Neutron external network UUID attached to the external router gateway when SNAT, direct Floating IPs, or DNAT entries are enabled."
}

variable "external_network_name" {
  type        = string
  default     = ""
  description = "OpenStack Neutron external network name used as the Floating IP pool (if omitted, resolved from external_network_id via data source)."
}

variable "default_dns_nameservers" {
  type        = list(string)
  default     = ["223.5.5.5", "114.114.114.114"]
  description = "Default IPv4 DNS nameservers injected into zone subnets unless overridden per zone."
  validation {
    condition     = alltrue([for ip in var.default_dns_nameservers : can(cidrnetmask("${ip}/32"))])
    error_message = "All default_dns_nameservers entries must be valid IPv4 addresses."
  }
}

variable "non_snat_zone_mode" {
  type        = string
  default     = "isolated_router"
  description = <<-EOT
    Routing strategy for zones where enable_snat = false:
    - "isolated_router" (default): attaches non-SNAT zones (unless no_gateway = true) to an independent internal-only Neutron router (no external_network_id) so L3 internet egress is impossible while internal zones still route east-west and multi-homed pivot hosts bridge DMZ <-> internal.
    - "shared_router": attaches non-SNAT zones (unless no_gateway = true) to the shared router so direct L3 east-west routing works across all subnets; internet egress must then be restricted via security_group_rules because Neutron does not support per-subnet SNAT disable on one router.
    - "none": leaves non-SNAT zones unattached to any router and automatically sets no_gateway = true on their subnets to avoid bogus default routes on multi-NIC hosts.
  EOT
  validation {
    condition     = contains(["isolated_router", "shared_router", "none"], var.non_snat_zone_mode)
    error_message = "non_snat_zone_mode must be one of: isolated_router, shared_router, none."
  }
}

variable "default_egress_allow_all" {
  type        = bool
  default     = true
  description = "When true, any NIC security group without any explicit egress rule (including DROP/DENY) receives a default IPv4 allow-all egress rule; NICs with explicit egress rules use only those rules."
}

variable "default_key_pair" {
  type        = string
  default     = ""
  description = "Optional default Nova key pair name applied to hosts unless overridden per host."
}

variable "default_config_drive" {
  type        = bool
  default     = false
  description = "Default Nova config_drive toggle for cloud-init / cloudbase-init user_data delivery."
}

variable "enable_neutron_tags" {
  type        = bool
  default     = true
  description = "When false (Neutron cluster without the 'tag' extension), omit Neutron tags and fall back to embedding RangeInstanceId in resource descriptions."
}

variable "entry_host_key" {
  type        = string
  default     = ""
  description = "Template host key exposed as the primary public entrypoint in output.public_entry."
}

variable "network_zones" {
  description = "Logical network zones; each zone creates a dedicated Neutron network, IPv4 subnet (with optional no_gateway), and optional DHCP host_routes."
  type = list(object({
    key             = string
    name            = string
    cidr            = string
    enable_snat     = optional(bool)
    dns_nameservers = optional(list(string))
    no_gateway      = optional(bool)
    host_routes = optional(list(object({
      destination_cidr = string
      next_hop         = string
    })), [])
  }))
  validation {
    condition = length(var.network_zones) > 0 && length(distinct([for z in var.network_zones : z.key])) == length(var.network_zones) && alltrue([
      for z in var.network_zones :
      can(regex("^[A-Za-z0-9][A-Za-z0-9_.:-]{0,62}$", z.key)) &&
      can(cidrnetmask(z.cidr)) &&
      try(cidrsubnet(z.cidr, 0, 0) == z.cidr, false) &&
      alltrue([for ip in(z.dns_nameservers != null ? z.dns_nameservers : []) : can(cidrnetmask("${ip}/32"))]) &&
      alltrue([
        for route in z.host_routes :
        can(cidrnetmask(route.destination_cidr)) &&
        try(cidrsubnet(route.destination_cidr, 0, 0) == route.destination_cidr, false) &&
        can(cidrnetmask("${route.next_hop}/32"))
      ])
    ])
    error_message = "Every network zone requires a unique valid key, canonical IPv4 CIDR, valid optional DNS nameservers, and valid canonical host_routes."
  }
}

variable "hosts" {
  description = "Target VM definitions keyed by stable host.key."
  type = list(object({
    key               = string
    name              = string
    host_name         = optional(string, "")
    image_id          = string
    flavor_id         = optional(string, "")
    flavor_name       = optional(string, "")
    instance_type     = optional(string, "")
    availability_zone = optional(string, "")
    zone_key          = string
    private_ip        = optional(string, "")
    boot_from_volume  = optional(bool, false)
    system_disk_size  = optional(number, 40)
    volume_type       = optional(string, "")
    data_disks = optional(list(object({
      size                  = number
      volume_type           = optional(string, "")
      delete_on_termination = optional(bool, true)
    })), [])
    key_pair           = optional(string, "")
    config_drive       = optional(bool)
    user_data          = optional(string, "")
    creation_intent_id = optional(string, "")
    metadata           = optional(map(string), {})
  }))
  validation {
    condition = length(distinct([for h in var.hosts : h.key])) == length(var.hosts) && alltrue([
      for h in var.hosts :
      can(regex("^[A-Za-z0-9][A-Za-z0-9_.:-]{0,62}$", h.key)) &&
      length(trimspace(h.name)) > 0 &&
      length(trimspace(h.image_id)) > 0 &&
      (length(trimspace(h.flavor_id)) > 0 || length(trimspace(h.flavor_name)) > 0 || length(trimspace(h.instance_type)) > 0) &&
      (h.private_ip == "" || can(cidrnetmask("${h.private_ip}/32"))) &&
      (!h.boot_from_volume || (h.system_disk_size >= 10 && h.system_disk_size <= 2048 && floor(h.system_disk_size) == h.system_disk_size)) &&
      alltrue([for d in h.data_disks : d.size >= 1 && d.size <= 4096 && floor(d.size) == d.size])
    ])
    error_message = "Every host requires a unique key, name, image_id, flavor (flavor_id/flavor_name/instance_type), valid optional private_ip, and bounded disk sizes."
  }
}

variable "host_user_data" {
  type        = map(string)
  sensitive   = true
  default     = {}
  description = "Optional sensitive per-host cloud-init / cloudbase-init user_data keyed by host key (takes precedence over host.user_data)."
  validation {
    condition     = alltrue([for k in keys(var.host_user_data) : contains([for h in var.hosts : h.key], k)])
    error_message = "Every key in host_user_data must match a declared host key."
  }
}

variable "network_interfaces" {
  description = "Per-host NIC definitions (ordered by device_index). Single-IP secondary_ips are bound as Neutron fixed_ip blocks (IPAM-reserved and DNAT-capable); CIDR secondary_ips and explicit allowed_address_pairs (single IP or CIDR, including 0.0.0.0/0 for router/firewall/L2 lab VMs) are written to Neutron allowed_address_pairs. Set port_security_enabled = false for router/firewall/MITM VMs (automatically clears security_group_ids and sets no_security_groups = true to prevent Neutron 400 Conflict). Hosts omitted here automatically receive '<host_key>-0'."
  type = list(object({
    key                   = string
    host_key              = string
    device_index          = number
    zone_key              = string
    private_ip            = optional(string, "")
    secondary_ips         = optional(list(string), [])
    allowed_address_pairs = optional(list(string), [])
    port_security_enabled = optional(bool, true)
    description           = optional(string, "")
  }))
  default = []
  validation {
    condition = (
      length(distinct([for nic in var.network_interfaces : nic.key])) == length(var.network_interfaces) &&
      length(distinct([for nic in var.network_interfaces : "${nic.host_key}:${nic.device_index}"])) == length(var.network_interfaces) &&
      alltrue([
        for nic in var.network_interfaces :
        can(regex("^[A-Za-z0-9][A-Za-z0-9_.:-]{0,62}$", nic.key)) &&
        nic.device_index >= 0 && floor(nic.device_index) == nic.device_index &&
        (nic.private_ip == "" || can(cidrnetmask("${nic.private_ip}/32"))) &&
        alltrue([for ip in nic.secondary_ips : can(cidrnetmask("${ip}/32")) || can(cidrnetmask(ip))]) &&
        alltrue([for ip in nic.allowed_address_pairs : can(cidrnetmask("${ip}/32")) || can(cidrnetmask(ip))])
      ])
    )
    error_message = "Every network interface requires a unique key, unique (host_key, device_index), non-negative integer device_index, and valid IPv4 primary, secondary, and allowed_address_pairs addresses."
  }
}

variable "reserved_ports" {
  description = "Optional unbound Neutron ports created solely to reserve fixed IPv4 addresses in Neutron IPAM (e.g. for Docker ipvlan L2 container workloads) so DHCP and VMs cannot claim them."
  type = list(object({
    key         = string
    zone_key    = string
    ip_address  = string
    name        = optional(string, "")
    description = optional(string, "")
  }))
  default = []
  validation {
    condition = (
      length(distinct([for p in var.reserved_ports : p.key])) == length(var.reserved_ports) &&
      length(distinct([for p in var.reserved_ports : "${p.zone_key}:${trimspace(p.ip_address)}"])) == length(var.reserved_ports) &&
      alltrue([
        for p in var.reserved_ports :
        can(regex("^[A-Za-z0-9][A-Za-z0-9_.:-]{0,62}$", p.key)) &&
        can(cidrnetmask("${trimspace(p.ip_address)}/32"))
      ])
    )
    error_message = "Every reserved_ports entry requires a unique key, unique (zone_key, ip_address), and valid IPv4 address."
  }
}

variable "container_host_ports" {
  description = "Optional no-fixed-IP Neutron ports created in range state for hotplug attachment onto dedicated container host VMs (carrying container allowed_address_pairs and union security group)."
  type = list(object({
    key                   = string
    host_slot_key         = optional(string, "")
    zone_key              = string
    name                  = optional(string, "")
    description           = optional(string, "")
    allowed_address_pairs = list(string)
    security_group_rules = optional(list(object({
      key            = string
      direction      = string
      protocol       = optional(string, "all")
      port_range_min = optional(number)
      port_range_max = optional(number)
      cidr_block     = optional(string, "0.0.0.0/0")
      description    = optional(string, "")
    })), [])
  }))
  default = []
  validation {
    condition = (
      length(distinct([for p in var.container_host_ports : p.key])) == length(var.container_host_ports) &&
      alltrue([
        for p in var.container_host_ports :
        can(regex("^[A-Za-z0-9][A-Za-z0-9_.:-]{0,62}$", p.key)) &&
        length(p.allowed_address_pairs) > 0 &&
        alltrue([for ip in p.allowed_address_pairs : can(cidrnetmask("${trimspace(ip)}/32")) || can(cidrnetmask(trimspace(ip)))]) &&
        alltrue([
          for r in p.security_group_rules :
          contains(["ingress", "egress", "inbound", "outbound"], lower(r.direction)) &&
          contains(["tcp", "udp", "icmp", "all", "any", ""], r.protocol != null ? lower(trimspace(r.protocol)) : "") &&
          can(cidrnetmask(r.cidr_block)) &&
          (r.port_range_min == null || (r.port_range_min >= 1 && r.port_range_min <= 65535 && floor(r.port_range_min) == r.port_range_min)) &&
          (r.port_range_max == null || (r.port_range_max >= 1 && r.port_range_max <= 65535 && floor(r.port_range_max) == r.port_range_max)) &&
          (r.port_range_min == null || r.port_range_max == null || r.port_range_min <= r.port_range_max) &&
          !(contains(["all", "any", ""], r.protocol != null ? lower(trimspace(r.protocol)) : "") && (r.port_range_min != null || r.port_range_max != null))
        ])
      ])
    )
    error_message = "Every container_host_ports entry requires a unique key, non-empty valid IPv4/CIDR allowed_address_pairs, and valid security_group_rules."
  }
}

variable "security_group_rules" {
  description = "Per-host / per-NIC security group rules. Neutron security groups are allow-only (delete_default_rules = true); rules with action ACCEPT/ALLOW are materialized and DROP/DENY rules suppress default allow-all egress without creating rules."
  type = list(object({
    key                  = string
    host_key             = string
    device_index         = optional(number)
    nic_key              = optional(string, "")
    direction            = string
    action               = optional(string, "ACCEPT")
    protocol             = optional(string, "all")
    port                 = optional(string, "")
    port_range_min       = optional(number)
    port_range_max       = optional(number)
    cidr_block           = optional(string, "0.0.0.0/0")
    remote_group_nic_key = optional(string, "")
    priority             = optional(number, 100)
    description          = optional(string, "")
  }))
  default = []
  validation {
    condition = alltrue([
      for r in var.security_group_rules :
      contains(["ingress", "egress", "inbound", "outbound"], lower(r.direction)) &&
      contains(["accept", "allow", "drop", "deny"], lower(r.action)) &&
      contains(["tcp", "udp", "icmp", "all", "any", ""], r.protocol != null ? lower(trimspace(r.protocol)) : "") &&
      (r.remote_group_nic_key != "" || can(cidrnetmask(r.cidr_block))) &&
      (r.port_range_min == null || (r.port_range_min >= 1 && r.port_range_min <= 65535 && floor(r.port_range_min) == r.port_range_min)) &&
      (r.port_range_max == null || (r.port_range_max >= 1 && r.port_range_max <= 65535 && floor(r.port_range_max) == r.port_range_max)) &&
      (r.port_range_min == null || r.port_range_max == null || r.port_range_min <= r.port_range_max) &&
      (
        # When protocol is all/any/empty/null, reject explicit port ranges.
        contains(["all", "any", ""], r.protocol != null ? lower(trimspace(r.protocol)) : "")
        ? (
          r.port_range_min == null &&
          r.port_range_max == null &&
          contains(["all", "-1", "-1/-1", ""], lower(trimspace(r.port)))
        )
        : (
          # ICMP or TCP/UDP: validate numeric port string if provided.
          contains(["all", "-1", "-1/-1", ""], lower(trimspace(r.port))) ||
          (
            contains(["tcp", "udp"], r.protocol != null ? lower(trimspace(r.protocol)) : "") &&
            can(regex("^[0-9]+([-/][0-9]+)?$", trimspace(r.port))) &&
            tonumber(regex("^([0-9]+)", trimspace(r.port))[0]) >= 1 &&
            tonumber(regex("^([0-9]+)", trimspace(r.port))[0]) <= 65535 &&
            tonumber(try(regex("^[0-9]+[-/]([0-9]+)$", trimspace(r.port))[0], regex("^([0-9]+)$", trimspace(r.port))[0])) >= 1 &&
            tonumber(try(regex("^[0-9]+[-/]([0-9]+)$", trimspace(r.port))[0], regex("^([0-9]+)$", trimspace(r.port))[0])) <= 65535 &&
            tonumber(regex("^([0-9]+)", trimspace(r.port))[0]) <= tonumber(try(regex("^[0-9]+[-/]([0-9]+)$", trimspace(r.port))[0], regex("^([0-9]+)$", trimspace(r.port))[0]))
          )
        )
      )
    ])
    error_message = "Security group rules require valid direction, action, protocol (tcp/udp/icmp/all), CIDR (or remote_group_nic_key), no ports when protocol is all/any/empty, and valid ascending 1..65535 port ranges."
  }
}

variable "snat_entries" {
  description = "Optional multi-cloud compatibility list specifying zones that require SNAT egress when zone.enable_snat is left unset."
  type = list(object({
    key      = string
    zone_key = string
    eip_key  = optional(string, "")
  }))
  default = []
}

variable "eips" {
  description = "Floating IP allocations. Set mode = 'direct' (or specify bind_host_key/bind_nic_key/bind_reserved_port_key) for 1:1 Floating IP association, or mode = 'dnat' for shared port-forwarding entrypoints."
  type = list(object({
    key                    = string
    name                   = optional(string, "")
    mode                   = optional(string, "")
    bind_host_key          = optional(string, "")
    bind_device_index      = optional(number, 0)
    bind_nic_key           = optional(string, "")
    bind_reserved_port_key = optional(string, "")
    creation_intent_id     = optional(string, "")
  }))
  default = []
  validation {
    condition = length(distinct([for e in var.eips : e.key])) == length(var.eips) && alltrue([
      for e in var.eips :
      can(regex("^[A-Za-z0-9][A-Za-z0-9_.:-]{0,62}$", e.key)) &&
      contains(["", "direct", "dnat"], lower(e.mode))
    ])
    error_message = "Every EIP entry requires a unique key and mode in '', 'direct', or 'dnat'."
  }
}

variable "dnat_entries" {
  description = "Neutron port-forwarding rules mapping (eip_key, external_port, protocol) to a target host NIC or container reserved port (internal_port_id, internal_ip_address, internal_port). Multiple rules may reuse one DNAT Floating IP on distinct (external_port, protocol) pairs."
  type = list(object({
    key               = string
    eip_key           = string
    host_key          = optional(string, "")
    nic_key           = optional(string, "")
    reserved_port_key = optional(string, "")
    device_index      = optional(number)
    private_ip        = optional(string)
    external_port     = number
    internal_port     = number
    protocol          = string
    description       = optional(string, "")
  }))
  default = []
  validation {
    condition = (
      length(distinct([for d in var.dnat_entries : d.key])) == length(var.dnat_entries) &&
      length(distinct([for d in var.dnat_entries : "${d.eip_key}:${d.external_port}:${lower(d.protocol)}"])) == length(var.dnat_entries) &&
      alltrue([
        for d in var.dnat_entries :
        can(regex("^[A-Za-z0-9][A-Za-z0-9_.:-]{0,62}$", d.key)) &&
        (trimspace(d.host_key) != "" || trimspace(d.reserved_port_key) != "") &&
        contains(["tcp", "udp"], lower(d.protocol)) &&
        d.external_port >= 1 && d.external_port <= 65535 && floor(d.external_port) == d.external_port &&
        d.internal_port >= 1 && d.internal_port <= 65535 && floor(d.internal_port) == d.internal_port &&
        (d.private_ip == null || d.private_ip == "" || can(cidrnetmask("${d.private_ip}/32")))
      ])
    )
    error_message = "Every DNAT entry requires a unique key, host_key or reserved_port_key, unique (eip_key, external_port, protocol), tcp/udp protocol, valid 1..65535 ports, and optional valid IPv4 private_ip."
  }
}

variable "tags" {
  type        = map(string)
  default     = {}
  description = "Platform ownership and tracking metadata stamped on Nova instances and Neutron resources."
}
