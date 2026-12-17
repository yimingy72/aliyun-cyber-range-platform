import {
  normalizeOpenStackAuthUrl,
  type OpenStackEndpointOverrideKey,
  type OpenStackEndpointOverrides,
} from '../admin/openstack-types';

const OPENSTACK_PROVIDER_OVERRIDE_KEYS: ReadonlyArray<{
  configKey: OpenStackEndpointOverrideKey;
  hclKey: string;
}> = [
  { configKey: 'identity', hclKey: 'identity' },
  { configKey: 'compute', hclKey: 'compute' },
  { configKey: 'network', hclKey: 'network' },
  { configKey: 'image', hclKey: 'image' },
  { configKey: 'volumev3', hclKey: 'volumev3' },
  { configKey: 'objectStore', hclKey: 'object-store' },
];

function escapeHclString(value: string): string {
  return JSON.stringify(value).replace(/\$\{/g, '$${').replace(/%\{/g, '%%{');
}

export function renderOpenStackProviderBlock(
  endpointOverrides?: OpenStackEndpointOverrides,
): string {
  if (!endpointOverrides) {
    return 'provider "openstack" {}';
  }
  const entries: Array<[string, string]> = [];
  for (const { configKey, hclKey } of OPENSTACK_PROVIDER_OVERRIDE_KEYS) {
    const raw = endpointOverrides[configKey];
    if (raw === undefined || raw === null) continue;
    if (typeof raw !== 'string') {
      throw new Error(`OpenStack endpointOverrides.${configKey} must be a URL string`);
    }
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const normalized = normalizeOpenStackAuthUrl(trimmed);
    entries.push([hclKey, normalized]);
  }
  if (entries.length === 0) {
    return 'provider "openstack" {}';
  }
  return [
    'provider "openstack" {',
    '  endpoint_overrides = {',
    ...entries.map(([key, url]) => `    ${escapeHclString(key)} = ${escapeHclString(url)}`),
    '  }',
    '}',
  ].join('\n');
}

export function buildOpenStackRootWrapperFiles(
  moduleSource: string,
  options?: { endpointOverrides?: OpenStackEndpointOverrides },
) {
  return {
    'main.tf': [
      renderOpenStackProviderBlock(options?.endpointOverrides),
      '',
      'module "range" {',
      `  source = ${JSON.stringify(moduleSource)}`,
      '',
      '  resource_name_prefix     = var.resource_name_prefix',
      '  range_instance_id        = var.range_instance_id',
      '  region                   = var.region',
      '  zone_id                  = var.zone_id',
      '  external_network_id      = var.external_network_id',
      '  external_network_name    = var.external_network_name',
      '  default_dns_nameservers  = var.default_dns_nameservers',
      '  non_snat_zone_mode       = var.non_snat_zone_mode',
      '  default_egress_allow_all = var.default_egress_allow_all',
      '  default_key_pair         = var.default_key_pair',
      '  default_config_drive     = var.default_config_drive',
      '  enable_neutron_tags      = var.enable_neutron_tags',
      '  entry_host_key           = var.entry_host_key',
      '  network_zones            = var.network_zones',
      '  hosts                    = var.hosts',
      '  host_user_data           = var.host_user_data',
      '  network_interfaces       = var.network_interfaces',
      '  reserved_ports           = var.reserved_ports',
      '  container_host_ports     = var.container_host_ports',
      '  security_group_rules     = var.security_group_rules',
      '  snat_entries             = var.snat_entries',
      '  eips                     = var.eips',
      '  dnat_entries             = var.dnat_entries',
      '  tags                     = var.tags',
      '}',
      '',
    ].join('\n'),
    'variables.tf': `variable "resource_name_prefix" {
  type = string
}

variable "range_instance_id" {
  type = string
}

variable "region" {
  type = string
}

variable "zone_id" {
  type    = string
  default = ""
}

variable "external_network_id" {
  type    = string
  default = ""
}

variable "external_network_name" {
  type    = string
  default = ""
}

variable "default_dns_nameservers" {
  type    = list(string)
  default = ["223.5.5.5", "114.114.114.114"]
}

variable "non_snat_zone_mode" {
  type    = string
  default = "isolated_router"
}

variable "default_egress_allow_all" {
  type    = bool
  default = true
}

variable "default_key_pair" {
  type    = string
  default = ""
}

variable "default_config_drive" {
  type    = bool
  default = false
}

variable "enable_neutron_tags" {
  type    = bool
  default = true
}

variable "entry_host_key" {
  type    = string
  default = ""
}

variable "network_zones" {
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
}

variable "hosts" {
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
}

variable "host_user_data" {
  type      = map(string)
  sensitive = true
  default   = {}
}

variable "network_interfaces" {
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
}

variable "reserved_ports" {
  type = list(object({
    key         = string
    zone_key    = string
    ip_address  = string
    name        = optional(string, "")
    description = optional(string, "")
  }))
  default = []
}

variable "container_host_ports" {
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
}

variable "security_group_rules" {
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
}

variable "snat_entries" {
  type = list(object({
    key      = string
    zone_key = string
    eip_key  = optional(string, "")
  }))
  default = []
}

variable "eips" {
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
}

variable "dnat_entries" {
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
}

variable "tags" {
  type    = map(string)
  default = {}
}
`,
    'outputs.tf': `output "vpc_id" {
  value = module.range.vpc_id
}

output "network_ids" {
  value = module.range.network_ids
}

output "subnet_ids" {
  value = module.range.subnet_ids
}

output "router_id" {
  value = module.range.router_id
}

output "external_router_id" {
  value = module.range.external_router_id
}

output "internal_router_id" {
  value = module.range.internal_router_id
}

output "security_group_ids" {
  value = module.range.security_group_ids
}

output "port_ids" {
  value = module.range.port_ids
}

output "reserved_port_ids" {
  value = module.range.reserved_port_ids
}

output "container_host_port_ids" {
  value = module.range.container_host_port_ids
}

output "container_host_ports" {
  value = module.range.container_host_ports
}

output "container_dnat_endpoints" {
  value = module.range.container_dnat_endpoints
}

output "host_ids" {
  value = module.range.host_ids
}

output "floating_ip_ids" {
  value = module.range.floating_ip_ids
}

output "dnat_entry_ids" {
  value = module.range.dnat_entry_ids
}

output "hosts" {
  value = module.range.hosts
}

output "public_entry" {
  value = module.range.public_entry
}

output "resource_summary" {
  value = module.range.resource_summary
}
`,
    'versions.tf': `terraform {
  required_version = ">= 1.13.1"

  required_providers {
    openstack = {
      source  = "terraform-provider-openstack/openstack"
      version = "~> 3.0"
    }
  }
}
`,
  };
}

export function buildRootWrapperFiles(
  moduleSource: string,
  provider: 'alibaba_cloud' | 'tencent_cloud' | 'openstack' = 'alibaba_cloud',
  options?: { endpointOverrides?: OpenStackEndpointOverrides },
) {
  if (provider === 'openstack') {
    return buildOpenStackRootWrapperFiles(moduleSource, options);
  }
  return {
    'main.tf': [
      'provider "alicloud" {}',
      '',
      'module "range" {',
      `  source = "${moduleSource}"`,
      '',
      '  resource_name_prefix    = var.resource_name_prefix',
      '  zone_id                 = var.zone_id',
      '  vpc_cidr                = var.vpc_cidr',
      '  secondary_vpc_cidrs     = var.secondary_vpc_cidrs',
      '  entry_host_key          = var.entry_host_key',
      '  network_zones           = var.network_zones',
      '  hosts                   = var.hosts',
      '  host_network_interfaces = var.host_network_interfaces',
      '  nat_gateways            = var.nat_gateways',
      '  eips                    = var.eips',
      '  security_group_rules    = var.security_group_rules',
      '  acls                    = var.acls',
      '  snat_entries            = var.snat_entries',
      '  dnat_entries            = var.dnat_entries',
      '  bootstrap_scripts       = var.bootstrap_scripts',
      '  runtime_selections      = var.runtime_selections',
      '  dmz_cidr                = var.dmz_cidr',
      '  office_cidr             = var.office_cidr',
      '  server_cidr             = var.server_cidr',
      '  dmz_private_ip          = var.dmz_private_ip',
      '  office_private_ip       = var.office_private_ip',
      '  server_private_ip       = var.server_private_ip',
      '  instance_type           = var.instance_type',
      '  image_id                = var.image_id',
      '  host_passwords          = var.host_passwords',
      '  instance_password       = lookup(var.host_passwords, var.entry_host_key, var.instance_password)',
      '  allowed_ingress_cidr    = var.allowed_ingress_cidr',
      '  system_disk_category    = var.system_disk_category',
      '  system_disk_size        = var.system_disk_size',
      '  tags                    = var.tags',
      '}',
      '',
    ].join('\n'),
    'variables.tf': `variable "zone_id" {
  type        = string
  description = "Alibaba Cloud zone used by the example root module."
}

variable "resource_name_prefix" {
  type        = string
  description = "Prefix applied to resources created through the example root module."
}

variable "vpc_cidr" {
  type        = string
  description = "CIDR block assigned to the example VPC."
}

variable "secondary_vpc_cidrs" {
  type        = list(string)
  description = "Additional IPv4 CIDR blocks attached to the example VPC."
  default     = []
}

variable "dmz_cidr" {
  type        = string
  description = "CIDR block assigned to the example DMZ subnet."
}

variable "office_cidr" {
  type        = string
  description = "CIDR block assigned to the example office subnet."
}

variable "server_cidr" {
  type        = string
  description = "CIDR block assigned to the example server subnet."
}

variable "dmz_private_ip" {
  type        = string
  description = "Fixed private IP for the example DMZ ECS instance."
}

variable "office_private_ip" {
  type        = string
  description = "Fixed private IP for the example office ECS instance."
}

variable "server_private_ip" {
  type        = string
  description = "Fixed private IP for the example server ECS instance."
}

variable "instance_type" {
  type        = string
  description = "Alibaba Cloud ECS instance type used by the example root module."
}

variable "image_id" {
  type        = string
  description = "Alibaba Cloud image ID used by the example root module."
}

variable "instance_password" {
  type        = string
  description = "Administrator password used by the example root module."
  sensitive   = true
}

variable "host_passwords" {
  type        = map(string)
  description = "Per-host administrator passwords rendered by the API for compatibility shims and future module inputs."
  sensitive   = true
  default     = {}
}

variable "allowed_ingress_cidr" {
  type        = string
  description = "Ingress CIDR allowed to reach the DMZ entry host."
  default     = "0.0.0.0/0"
}

variable "internet_max_bandwidth_out" {
  type        = number
  description = "Reserved root-wrapper compatibility field for renderer output."
  default     = 0
}

variable "system_disk_category" {
  type        = string
  description = "System disk category for all stage-one hosts."
  default     = "cloud_essd"
}

variable "system_disk_size" {
  type        = number
  description = "System disk size in GB for all stage-one hosts."
  default     = 40
}

variable "tags" {
  type        = map(string)
  description = "Optional tags applied to supported resources."
  default     = {}
}

variable "entry_host_key" {
  type        = string
  description = "Template host key used as the public entrypoint in the example root module."
  default     = ""
}

variable "network_zones" {
  type = list(object({
    key             = string
    name            = string
    cidr            = string
    purpose         = string
    is_public_entry = bool
  }))
  description = "Structured network zones forwarded to the enterprise range module."
  default     = []
}

variable "hosts" {
  type = list(object({
    key           = string
    name          = string
    host_name     = optional(string)
    zone_key      = string
    private_ip    = string
    role          = string
    expose_public = bool
    instance_type = optional(string)
    image_id      = optional(string)
    system_disk_size = optional(number)
    auto_release_time = optional(string)
  }))
  description = "Structured host definitions forwarded to the enterprise range module."
  default     = []
}

variable "host_network_interfaces" {
  type = list(object({
    host_key = string
    interfaces = list(object({
      nic_id       = optional(string)
      device_index = number
      zone_key     = string
      private_ip   = string
      secondary_private_ips = optional(list(string), [])
      description  = optional(string)
    }))
  }))
  description = "Structured secondary host network interfaces forwarded to the enterprise range module."
  default     = []
}

variable "nat_gateways" {
  type = list(object({
    key          = string
    name         = string
    zone_key     = string
    snat_enabled = bool
  }))
  description = "Structured NAT gateway definitions forwarded to the enterprise range module."
  default     = []
}

variable "eips" {
  type = list(object({
    key              = string
    name             = string
    bind_target_type = string
    bind_target_key  = string
    bandwidth_mbps   = number
  }))
  description = "Structured EIP definitions forwarded to the enterprise range module."
  default     = []
}

variable "security_group_rules" {
  type = list(object({
    key             = string
    name            = string
    target_host_key = string
    target_device_index = optional(number)
    direction       = string
    policy          = string
    protocol        = string
    port_range      = string
    source_cidr     = string
    priority        = number
  }))
  description = "Structured security group rules forwarded to the enterprise range module."
  default     = []
}

variable "acls" {
  type = list(object({
    key         = string
    name        = string
    zone_key    = string
    direction   = string
    policy      = string
    protocol    = string
    port_range  = string
    source_cidr = string
    priority    = number
  }))
  description = "Structured ACL definitions forwarded to the enterprise range module."
  default     = []
}

variable "snat_entries" {
  type = list(object({
    key             = string
    name            = string
    nat_gateway_key = string
    source_zone_key = string
    eip_key         = string
  }))
  description = "Structured SNAT entry definitions forwarded to the enterprise range module."
  default     = []
}

variable "dnat_entries" {
  type = list(object({
    key              = string
    name             = string
    nat_gateway_key  = string
    eip_key          = string
    backend_host_key = string
    backend_private_ip = optional(string)
    external_port    = number
    internal_port    = number
    protocol         = string
  }))
  description = "Structured DNAT entry definitions forwarded to the enterprise range module."
  default     = []
}

variable "bootstrap_scripts" {
  type = list(object({
    key              = string
    name             = string
    type             = string
    content          = string
    target_host_keys = list(string)
  }))
  description = "Structured bootstrap scripts forwarded to the enterprise range module."
  default     = []
}

variable "runtime_selections" {
  type = object({
    image_policies         = any
    instance_type_policies = any
    attempted_zones = optional(list(object({
      zone_id               = string
      can_create_all_hosts  = bool
      estimated_total_price = number
      reason                = optional(string)
    })))
  })
  description = "Resolved runtime policy metadata forwarded to the enterprise range module for diagnostics."
  default = {
    image_policies         = {}
    instance_type_policies = {}
  }
}
`,
    'outputs.tf': `output "public_entry" {
  value = module.range.public_entry
}

output "resource_summary" {
  value = module.range.resource_summary
}
`,
    'versions.tf': `terraform {
  required_version = ">= 1.8.0"

  required_providers {
    alicloud = {
      source  = "aliyun/alicloud"
      version = "= 1.282.0-range.1"
    }
  }
}
`,
  };
}
