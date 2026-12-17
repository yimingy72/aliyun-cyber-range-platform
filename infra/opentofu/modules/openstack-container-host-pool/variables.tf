variable "pool_id" {
  type        = string
  description = "Stable platform identifier for this OpenStack container host pool foundation."

  validation {
    condition     = can(regex("^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$", var.pool_id))
    error_message = "pool_id must be 3-63 lowercase alphanumeric characters or hyphens."
  }
}

variable "resource_name_prefix" {
  type        = string
  description = "Naming prefix applied to shared management network, security group, SSH keypair, and Nova server group."

  validation {
    condition     = can(regex("^[a-zA-Z0-9][a-zA-Z0-9_-]{1,47}$", var.resource_name_prefix))
    error_message = "resource_name_prefix must be 2-48 alphanumeric, underscore, or hyphen characters."
  }
}

variable "availability_zone" {
  type        = string
  default     = null
  description = "Default Nova availability zone advertised to the runtime host pool manager."
}

variable "neutron_tags" {
  type        = list(string)
  default     = []
  description = "Additional Neutron tags applied to managed network, subnet, and security group resources."
}

variable "create_management_network" {
  type        = bool
  default     = true
  description = "When true, create a dedicated protected management network and subnet; when false, reuse existing_management_network_id and existing_management_subnet_id."
}

variable "existing_management_network_id" {
  type        = string
  default     = null
  description = "Existing Neutron management network ID used when create_management_network is false."

  validation {
    condition     = var.create_management_network || (var.existing_management_network_id != null && trimspace(var.existing_management_network_id) != "")
    error_message = "existing_management_network_id is required when create_management_network is false."
  }
}

variable "existing_management_subnet_id" {
  type        = string
  default     = null
  description = "Existing Neutron management subnet ID used when create_management_network is false."

  validation {
    condition     = var.create_management_network || (var.existing_management_subnet_id != null && trimspace(var.existing_management_subnet_id) != "")
    error_message = "existing_management_subnet_id is required when create_management_network is false."
  }
}

variable "management_network_name" {
  type        = string
  default     = null
  description = "Optional explicit name for the created management Neutron network."
}

variable "management_subnet_cidr" {
  type        = string
  default     = "10.240.0.0/24"
  description = "IPv4 CIDR of the container host management subnet (used for subnet creation and host firewall isolation rules)."

  validation {
    condition     = can(cidrhost(var.management_subnet_cidr, 1))
    error_message = "management_subnet_cidr must be a valid IPv4 CIDR."
  }
}

variable "management_gateway_ip" {
  type        = string
  default     = null
  description = "Optional explicit gateway IP for the created management subnet."
}

variable "management_enable_dhcp" {
  type        = bool
  default     = true
  description = "Whether Neutron DHCP is enabled on the created management subnet."
}

variable "management_dns_nameservers" {
  type        = list(string)
  default     = []
  description = "Optional DNS nameservers configured on the created management subnet."
}

variable "management_allocation_pools" {
  type = list(object({
    start = string
    end   = string
  }))
  default     = []
  description = "Optional Neutron DHCP allocation pools for the created management subnet."
}

variable "management_router_id" {
  type        = string
  default     = null
  description = "Optional Neutron router ID to attach the created management subnet for control-plane routing."
}

variable "create_management_security_group" {
  type        = bool
  default     = true
  description = "When true, create a dedicated management security group restricting Docker mTLS, Caddy proxy ports, and SSH."
}

variable "existing_management_security_group_id" {
  type        = string
  default     = null
  description = "Existing Neutron security group ID used when create_management_security_group is false."

  validation {
    condition     = var.create_management_security_group || (var.existing_management_security_group_id != null && trimspace(var.existing_management_security_group_id) != "")
    error_message = "existing_management_security_group_id is required when create_management_security_group is false."
  }
}

variable "control_plane_cidrs" {
  type        = list(string)
  description = "Authorized platform control-plane IPv4 CIDRs permitted to reach Docker mTLS, Caddy HTTP proxy ports, and SSH on container hosts. Wildcard 0.0.0.0/0 is forbidden."

  validation {
    condition = length(var.control_plane_cidrs) > 0 && alltrue([
      for cidr in var.control_plane_cidrs :
      can(cidrnetmask(cidr)) && cidr != "0.0.0.0/0"
    ])
    error_message = "control_plane_cidrs must contain one or more valid non-wildcard IPv4 CIDRs (0.0.0.0/0 is forbidden)."
  }
}

variable "docker_tls_port" {
  type        = number
  default     = 2376
  description = "TCP port on the management interface where dockerd listens with mandatory mTLS. Plaintext port 2375 is forbidden."

  validation {
    condition     = floor(var.docker_tls_port) == var.docker_tls_port && var.docker_tls_port >= 1024 && var.docker_tls_port <= 65535 && var.docker_tls_port != 2375
    error_message = "docker_tls_port must be an integer between 1024 and 65535 and must never be plaintext port 2375."
  }
}

variable "docker_mtu" {
  type        = number
  default     = 1450
  description = "Docker daemon and container network MTU aligned to OpenStack VXLAN tenant MTU (default 1450 to avoid large packet drops)."

  validation {
    condition     = floor(var.docker_mtu) == var.docker_mtu && var.docker_mtu >= 1280 && var.docker_mtu <= 9000
    error_message = "docker_mtu must be an integer between 1280 and 9000."
  }
}

variable "allow_ssh" {
  type        = bool
  default     = true
  description = "Whether to allow emergency SSH from control_plane_cidrs in the managed security group."
}

variable "ssh_port" {
  type        = number
  default     = 22
  description = "SSH port allowed from control_plane_cidrs when allow_ssh is true."

  validation {
    condition     = floor(var.ssh_port) == var.ssh_port && var.ssh_port >= 1 && var.ssh_port <= 65535
    error_message = "ssh_port must be an integer between 1 and 65535."
  }
}

variable "allow_icmp_from_control_plane" {
  type        = bool
  default     = false
  description = "Whether to allow ICMP health probes from control_plane_cidrs."
}

variable "allow_single_container_proxy_ports" {
  type        = bool
  default     = true
  description = "Whether to allow control_plane_cidrs (platform Caddy reverse proxy) to reach HTTP/WS high ports published by single containers on the management IP."
}

variable "single_container_proxy_port_min" {
  type        = number
  default     = 30000
  description = "Start of high-port range reserved strictly for control-plane Caddy HTTP/WebSocket reverse proxy."

  validation {
    condition     = floor(var.single_container_proxy_port_min) == var.single_container_proxy_port_min && var.single_container_proxy_port_min >= 10000 && var.single_container_proxy_port_min <= 44000
    error_message = "single_container_proxy_port_min must be an integer between 10000 and 44000."
  }
}

variable "single_container_proxy_port_max" {
  type        = number
  default     = 44999
  description = "End of high-port range reserved strictly for control-plane Caddy HTTP/WebSocket reverse proxy (disjoint from TCP forward range)."

  validation {
    condition     = floor(var.single_container_proxy_port_max) == var.single_container_proxy_port_max && var.single_container_proxy_port_max > var.single_container_proxy_port_min && var.single_container_proxy_port_max <= 55000
    error_message = "single_container_proxy_port_max must be greater than single_container_proxy_port_min and <= 55000."
  }
}

variable "allow_single_container_tcp_forward_ports" {
  type        = bool
  default     = true
  description = "Whether to allow external TCP Floating IP port-forwarding ingress to the dedicated TCP port range."
}

variable "single_container_tcp_forward_port_min" {
  type        = number
  default     = 45000
  description = "Start of high-port range reserved strictly for Neutron Floating IP TCP port forwarding (must not overlap HTTP proxy range)."

  validation {
    condition     = floor(var.single_container_tcp_forward_port_min) == var.single_container_tcp_forward_port_min && var.single_container_tcp_forward_port_min > var.single_container_proxy_port_max && var.single_container_tcp_forward_port_min <= 64000
    error_message = "single_container_tcp_forward_port_min must be strictly greater than single_container_proxy_port_max (disjoint ranges)."
  }
}

variable "single_container_tcp_forward_port_max" {
  type        = number
  default     = 59999
  description = "End of high-port range reserved strictly for Neutron Floating IP TCP port forwarding."

  validation {
    condition     = floor(var.single_container_tcp_forward_port_max) == var.single_container_tcp_forward_port_max && var.single_container_tcp_forward_port_max > var.single_container_tcp_forward_port_min && var.single_container_tcp_forward_port_max <= 65535
    error_message = "single_container_tcp_forward_port_max must be greater than single_container_tcp_forward_port_min and <= 65535."
  }
}

variable "single_container_tcp_forward_source_cidrs" {
  type        = list(string)
  default     = ["0.0.0.0/0"]
  description = "Source IPv4 CIDRs allowed to reach single-container TCP port-forwarding high ports via Floating IP."

  validation {
    condition = !var.allow_single_container_tcp_forward_ports || (
      length(var.single_container_tcp_forward_source_cidrs) > 0 &&
      alltrue([for cidr in var.single_container_tcp_forward_source_cidrs : can(cidrnetmask(cidr))])
    )
    error_message = "single_container_tcp_forward_source_cidrs must contain valid IPv4 CIDRs when TCP forwarding is enabled."
  }
}

variable "create_keypair" {
  type        = bool
  default     = false
  description = "When true, create an openstack_compute_keypair_v2 from ssh_public_key; when false, reuse existing_keypair_name."
}

variable "existing_keypair_name" {
  type        = string
  default     = null
  description = "Existing Nova keypair name reused by runtime-created pool VMs when create_keypair is false."
}

variable "ssh_public_key" {
  type        = string
  default     = null
  description = "SSH public key material used when create_keypair is true."

  validation {
    condition     = !var.create_keypair || (var.ssh_public_key != null && trimspace(var.ssh_public_key) != "")
    error_message = "ssh_public_key is required when create_keypair is true."
  }
}

variable "create_server_group" {
  type        = bool
  default     = true
  description = "When true, create a Nova server group to spread dynamically created container host VMs across hypervisors."
}

variable "existing_server_group_id" {
  type        = string
  default     = null
  description = "Existing Nova server group ID used when create_server_group is false."

  validation {
    condition     = var.create_server_group || (var.existing_server_group_id != null && trimspace(var.existing_server_group_id) != "")
    error_message = "existing_server_group_id is required when create_server_group is false."
  }
}

variable "server_group_policy" {
  type        = string
  default     = "soft-anti-affinity"
  description = "Nova server group scheduling policy for container host fault isolation."

  validation {
    condition     = contains(["soft-anti-affinity", "anti-affinity"], var.server_group_policy)
    error_message = "server_group_policy must be either soft-anti-affinity or anti-affinity."
  }
}

variable "golden_image_id" {
  type        = string
  description = "Glance ID of the pre-baked Ubuntu + Docker/containerd + XFS pquota + ipvlan golden container host image (built by scripts/openstack/build-container-host-image.sh)."

  validation {
    condition     = trimspace(var.golden_image_id) != ""
    error_message = "golden_image_id must be non-empty."
  }
}

variable "default_flavor_id" {
  type        = string
  default     = null
  description = "Default Nova flavor ID passed to runtime host pool provisioning."
}

variable "default_flavor_name" {
  type        = string
  default     = null
  description = "Default Nova flavor name passed to runtime host pool provisioning when default_flavor_id is null."
}

variable "default_boot_from_volume" {
  type        = bool
  default     = true
  description = "Default boot mode for runtime-spawned container host VMs."
}

variable "default_volume_size_gb" {
  type        = number
  default     = 100
  description = "Default Cinder root volume size in GiB for runtime-spawned hosts."

  validation {
    condition     = floor(var.default_volume_size_gb) == var.default_volume_size_gb && var.default_volume_size_gb >= 40 && var.default_volume_size_gb <= 2048
    error_message = "default_volume_size_gb must be an integer between 40 and 2048."
  }
}

variable "docker_data_disk_device" {
  type        = string
  default     = "/dev/vdb"
  description = "Block device path of the dedicated local or Cinder XFS+pquota data volume mounted at /var/lib/docker (never Swift)."

  validation {
    condition     = can(regex("^/dev/[a-zA-Z0-9/_-]+$", var.docker_data_disk_device))
    error_message = "docker_data_disk_device must be a valid Linux block device path (e.g. /dev/vdb)."
  }
}

variable "docker_data_disk_size_gb" {
  type        = number
  default     = 100
  description = "Size in GiB of the dedicated XFS+pquota Docker data volume attached to each container host."

  validation {
    condition     = floor(var.docker_data_disk_size_gb) == var.docker_data_disk_size_gb && var.docker_data_disk_size_gb >= 40 && var.docker_data_disk_size_gb <= 4096
    error_message = "docker_data_disk_size_gb must be an integer between 40 and 4096."
  }
}

variable "default_volume_type" {
  type        = string
  default     = null
  description = "Optional default Cinder volume type."
}

variable "bootstrap_endpoint_url" {
  type        = string
  description = "HTTPS platform control-plane endpoint where newly booted container hosts exchange a single-use bootstrap token for their Docker mTLS server cert and key."

  validation {
    condition     = startswith(var.bootstrap_endpoint_url, "https://")
    error_message = "bootstrap_endpoint_url must use https://."
  }
}

variable "docker_tls_ca_cert_pem" {
  type        = string
  description = "Public PEM-encoded CA certificate (NEVER a private key) trusted by dockerd and used to verify the bootstrap endpoint and control-plane mTLS clients."

  validation {
    condition = (
      strcontains(var.docker_tls_ca_cert_pem, "BEGIN CERTIFICATE") &&
      strcontains(var.docker_tls_ca_cert_pem, "END CERTIFICATE") &&
      !strcontains(var.docker_tls_ca_cert_pem, "PRIVATE KEY")
    )
    error_message = "docker_tls_ca_cert_pem must be a public PEM X.509 certificate and must NEVER contain a private key."
  }
}

variable "private_registry_url" {
  type        = string
  default     = null
  description = "Optional local private container registry URL configured as a registry mirror."
}

variable "min_warm_hosts" {
  type        = number
  default     = 2
  description = "Target minimum warm host count enforced by ContainerHostPoolService via Nova API."

  validation {
    condition     = floor(var.min_warm_hosts) == var.min_warm_hosts && var.min_warm_hosts >= 0 && var.min_warm_hosts <= 32
    error_message = "min_warm_hosts must be an integer between 0 and 32."
  }
}

variable "max_pool_hosts" {
  type        = number
  default     = 16
  description = "Maximum total active pool hosts managed by ContainerHostPoolService via Nova API."

  validation {
    condition     = floor(var.max_pool_hosts) == var.max_pool_hosts && var.max_pool_hosts >= 1 && var.max_pool_hosts >= var.min_warm_hosts && var.max_pool_hosts <= 128
    error_message = "max_pool_hosts must be an integer between max(1, min_warm_hosts) and 128."
  }
}

variable "idle_ttl_seconds" {
  type        = number
  default     = 1800
  description = "Idle timeout in seconds after which surplus warm/empty hosts are reclaimed by ContainerHostPoolService."

  validation {
    condition     = floor(var.idle_ttl_seconds) == var.idle_ttl_seconds && var.idle_ttl_seconds >= 60 && var.idle_ttl_seconds <= 86400
    error_message = "idle_ttl_seconds must be an integer between 60 and 86400."
  }
}

variable "max_single_containers_per_host" {
  type        = number
  default     = 24
  description = "Maximum single-container density cap per shared_single host."

  validation {
    condition     = floor(var.max_single_containers_per_host) == var.max_single_containers_per_host && var.max_single_containers_per_host >= 1 && var.max_single_containers_per_host <= 200
    error_message = "max_single_containers_per_host must be an integer between 1 and 200."
  }
}
