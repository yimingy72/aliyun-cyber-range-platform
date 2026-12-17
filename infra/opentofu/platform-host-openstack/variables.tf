variable "openstack_cloud" {
  type        = string
  default     = ""
  description = "Optional named cloud entry from clouds.yaml; leave empty to authenticate via OS_* environment variables."
}

variable "openstack_insecure" {
  type        = bool
  default     = false
  description = "Skip TLS certificate verification when talking to a private OpenStack endpoint with self-signed certificates."
}

variable "region" {
  type        = string
  default     = ""
  description = "Optional OpenStack region name (defaults to OS_REGION_NAME or clouds.yaml setting)."
}

variable "availability_zone" {
  type        = string
  default     = ""
  description = "Optional availability zone for the platform VM and Cinder data volume (empty lets OpenStack schedule)."
}

variable "resource_name_prefix" {
  type        = string
  default     = "cyber-range-platform"
  description = "Prefix applied to all Neutron, Nova, and Cinder resources created for the platform host."
  validation {
    condition     = length(var.resource_name_prefix) > 0 && length(var.resource_name_prefix) <= 40
    error_message = "resource_name_prefix must contain 1 to 40 characters."
  }
}

# -----------------------------------------------------------------------------
# Network Configuration (Create New or Reuse Existing)
# -----------------------------------------------------------------------------

variable "create_network" {
  type        = bool
  default     = true
  description = "When true, creates a dedicated Neutron network, subnet, and SNAT router; when false, reuses existing_network_id and existing_subnet_id."
}

variable "existing_network_id" {
  type        = string
  default     = ""
  description = "Existing Neutron network UUID to reuse when create_network = false."
}

variable "existing_subnet_id" {
  type        = string
  default     = ""
  description = "Existing Neutron subnet UUID to reuse when create_network = false."
}

variable "subnet_cidr" {
  type        = string
  default     = "10.200.0.0/24"
  description = "IPv4 CIDR block used when create_network = true."
  validation {
    condition     = can(cidrnetmask(var.subnet_cidr)) && try(cidrsubnet(var.subnet_cidr, 0, 0) == var.subnet_cidr, false)
    error_message = "subnet_cidr must be a canonical IPv4 CIDR."
  }
}

variable "dns_nameservers" {
  type        = list(string)
  default     = ["223.5.5.5", "114.114.114.114"]
  description = "IPv4 DNS nameservers assigned to the platform subnet when create_network = true."
  validation {
    condition     = alltrue([for ip in var.dns_nameservers : can(cidrnetmask("${ip}/32"))])
    error_message = "All dns_nameservers entries must be valid IPv4 addresses."
  }
}

variable "external_network_id" {
  type        = string
  default     = ""
  description = "External Neutron network UUID used for the router gateway (when create_network = true) and optional Floating IP pool lookup."
}

variable "external_network_name" {
  type        = string
  default     = ""
  description = "External Neutron network name used as the Floating IP pool when allocate_floating_ip = true."
}

variable "fixed_ip" {
  type        = string
  default     = ""
  description = "Optional fixed private IPv4 address for the platform host port."
  validation {
    condition     = var.fixed_ip == "" || can(cidrnetmask("${var.fixed_ip}/32"))
    error_message = "fixed_ip must be empty or a valid IPv4 address."
  }
}

# -----------------------------------------------------------------------------
# Security Group Rules
# -----------------------------------------------------------------------------

variable "ssh_allowed_cidrs" {
  type        = list(string)
  default     = ["0.0.0.0/0"]
  description = "IPv4 CIDRs permitted to connect to TCP port 22 (SSH). Restrict to bastion/office CIDRs in production."
  validation {
    condition     = alltrue([for cidr in var.ssh_allowed_cidrs : can(cidrnetmask(cidr))])
    error_message = "All ssh_allowed_cidrs entries must be valid IPv4 CIDRs."
  }
}

variable "http_allowed_cidrs" {
  type        = list(string)
  default     = ["0.0.0.0/0"]
  description = "IPv4 CIDRs permitted to connect to TCP port 80 (HTTP / ACME redirect)."
  validation {
    condition     = alltrue([for cidr in var.http_allowed_cidrs : can(cidrnetmask(cidr))])
    error_message = "All http_allowed_cidrs entries must be valid IPv4 CIDRs."
  }
}

variable "https_allowed_cidrs" {
  type        = list(string)
  default     = ["0.0.0.0/0"]
  description = "IPv4 CIDRs permitted to connect to TCP port 443 (HTTPS)."
  validation {
    condition     = alltrue([for cidr in var.https_allowed_cidrs : can(cidrnetmask(cidr))])
    error_message = "All https_allowed_cidrs entries must be valid IPv4 CIDRs."
  }
}

variable "allow_icmp" {
  type        = bool
  default     = true
  description = "Allow IPv4 ICMP ingress (ping / path MTU discovery) to the platform host."
}

variable "extra_ingress_rules" {
  type = list(object({
    key         = string
    protocol    = string
    port_min    = optional(number)
    port_max    = optional(number)
    cidr        = string
    description = optional(string, "")
  }))
  default     = []
  description = "Optional extra IPv4 ingress security group rules (e.g. custom admin or console ports)."
  validation {
    condition = length(distinct([for r in var.extra_ingress_rules : r.key])) == length(var.extra_ingress_rules) && alltrue([
      for r in var.extra_ingress_rules :
      contains(["tcp", "udp", "icmp"], lower(r.protocol)) &&
      can(cidrnetmask(r.cidr)) &&
      (r.port_min == null || (r.port_min >= 1 && r.port_min <= 65535)) &&
      (r.port_max == null || (r.port_max >= 1 && r.port_max <= 65535)) &&
      (r.port_min == null || r.port_max == null || r.port_min <= r.port_max)
    ])
    error_message = "Every extra_ingress_rules entry requires a unique key, tcp/udp/icmp protocol, valid IPv4 CIDR, and valid port range."
  }
}

# -----------------------------------------------------------------------------
# Compute & Persistent Cinder Data Volume
# -----------------------------------------------------------------------------

variable "instance_name" {
  type        = string
  default     = "cyber-range-platform-host"
  description = "Nova instance display name for the platform host."
}

variable "image_id" {
  type        = string
  description = "Glance image UUID for the platform host (recommended: Ubuntu 24.04 LTS cloud image)."
  validation {
    condition     = length(trimspace(var.image_id)) > 0
    error_message = "image_id must be non-empty."
  }
}

variable "flavor_id" {
  type        = string
  default     = ""
  description = "Nova flavor UUID (takes precedence over flavor_name when set)."
}

variable "flavor_name" {
  type        = string
  default     = "8c16g"
  description = "Nova flavor name (recommended 8 vCPU / 16 GiB RAM, e.g. '8c16g' or your cloud's equivalent)."
}

variable "boot_from_volume" {
  type        = bool
  default     = false
  description = "Boot the platform host root disk from a Cinder volume instead of an ephemeral flavor disk."
}

variable "root_volume_size_gb" {
  type        = number
  default     = 60
  description = "Root Cinder volume size in GiB when boot_from_volume = true."
  validation {
    condition     = var.root_volume_size_gb >= 30 && var.root_volume_size_gb <= 1024 && floor(var.root_volume_size_gb) == var.root_volume_size_gb
    error_message = "root_volume_size_gb must be an integer between 30 and 1024 GiB."
  }
}

variable "root_volume_type" {
  type        = string
  default     = ""
  description = "Optional Cinder volume_type for the root volume when boot_from_volume = true."
}

variable "existing_data_volume_id" {
  type        = string
  default     = ""
  description = "Optional existing Cinder data volume UUID to re-attach (preserves existing data; skips creating a new data volume)."
}

variable "data_volume_size_gb" {
  type        = number
  default     = 150
  description = "Persistent Cinder data volume size in GiB (recommended 100-200 GiB for Postgres, Keycloak, OpenTofu workspaces, attachments, and provider mirror)."
  validation {
    condition     = var.data_volume_size_gb >= 50 && var.data_volume_size_gb <= 4096 && floor(var.data_volume_size_gb) == var.data_volume_size_gb
    error_message = "data_volume_size_gb must be an integer between 50 and 4096 GiB."
  }
}

variable "data_volume_type" {
  type        = string
  default     = ""
  description = "Optional Cinder volume_type for the persistent data volume."
}

variable "data_volume_device" {
  type        = string
  default     = "/dev/vdb"
  description = "Target block device path for attaching the Cinder data volume."
  validation {
    condition     = can(regex("^/dev/[a-z]+[a-z0-9]*$", var.data_volume_device))
    error_message = "data_volume_device must be a valid Linux device path such as /dev/vdb."
  }
}

variable "data_mount_path" {
  type        = string
  default     = "/data/cyber-range"
  description = "Filesystem mount path for the persistent Cinder data volume."
  validation {
    condition     = can(regex("^/[A-Za-z0-9._/-]+$", var.data_mount_path)) && var.data_mount_path != "/"
    error_message = "data_mount_path must be a non-root absolute path."
  }
}

# -----------------------------------------------------------------------------
# Floating IP & Access
# -----------------------------------------------------------------------------

variable "allocate_floating_ip" {
  type        = bool
  default     = true
  description = "Allocate and associate a new Floating IP from external_network_name."
}

variable "existing_floating_ip" {
  type        = string
  default     = ""
  description = "Optional existing Floating IP address to associate instead of allocating a new one (requires allocate_floating_ip = false)."
  validation {
    condition     = var.existing_floating_ip == "" || can(cidrnetmask("${var.existing_floating_ip}/32"))
    error_message = "existing_floating_ip must be empty or a valid IPv4 address."
  }
}

variable "key_pair" {
  type        = string
  default     = ""
  description = "Optional Nova SSH key pair name."
}

variable "ssh_user" {
  type        = string
  default     = "ubuntu"
  description = "SSH username rendered in output.ssh_command and used for data directory ownership."
}

variable "admin_ssh_public_keys" {
  type        = list(string)
  default     = []
  description = "Optional SSH public keys injected via cloud-init into ssh_user's authorized_keys."
}

variable "public_hostname" {
  type        = string
  default     = ""
  description = "Optional public DNS hostname used to construct output.public_url (falls back to Floating IP or private IP)."
}

variable "public_scheme" {
  type        = string
  default     = "https"
  description = "URL scheme used in output.public_url (http or https)."
  validation {
    condition     = contains(["http", "https"], var.public_scheme)
    error_message = "public_scheme must be 'http' or 'https'."
  }
}

# -----------------------------------------------------------------------------
# Cloud-init & Docker Bootstrap Options
# -----------------------------------------------------------------------------

variable "config_drive" {
  type        = bool
  default     = false
  description = "Enable Nova config_drive for cloud-init user_data delivery (set true if Neutron metadata service is disabled)."
}

variable "install_docker" {
  type        = bool
  default     = true
  description = "Install Docker Engine and Docker Compose v2 plugin via cloud-init. Set false for air-gapped/offline golden images with Docker pre-installed."
}

variable "docker_apt_repo_url" {
  type        = string
  default     = "https://download.docker.com/linux/ubuntu"
  description = "Docker APT repository base URL (can be pointed to a domestic mirror such as https://mirrors.aliyun.com/docker-ce/linux/ubuntu)."
}

variable "docker_registry_mirrors" {
  type        = list(string)
  default     = []
  description = "Optional Docker daemon registry-mirrors list written to /etc/docker/daemon.json."
}

variable "docker_data_root_on_data_volume" {
  type        = bool
  default     = false
  description = "When true, configures Docker daemon data-root under <data_mount_path>/docker so images/containers live on the persistent Cinder volume."
}

variable "timezone" {
  type        = string
  default     = "Asia/Shanghai"
  description = "System timezone configured by cloud-init."
}

variable "tags" {
  type        = map(string)
  default     = {}
  description = "Extra tracking metadata stamped on Nova, Cinder, and Neutron resources."
}
