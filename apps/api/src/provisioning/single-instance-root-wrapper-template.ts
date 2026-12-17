import type { OpenStackEndpointOverrides } from '../admin/openstack-types';
import { renderOpenStackProviderBlock } from './root-wrapper-template';

export function buildOpenStackSingleInstanceNetworkRootWrapperFiles(
  moduleSource: string,
  options?: { endpointOverrides?: OpenStackEndpointOverrides },
) {
  return {
    'main.tf': [
      renderOpenStackProviderBlock(options?.endpointOverrides),
      '',
      'module "network" {',
      `  source = ${JSON.stringify(moduleSource)}`,
      '',
      '  network_profile_id              = var.network_profile_id',
      '  creation_intent_id              = var.creation_intent_id',
      '  cloud_account_uid               = var.cloud_account_uid',
      '  cloud_account_context_id        = var.cloud_account_context_id',
      '  region                          = var.region',
      '  zone_id                         = var.zone_id',
      '  network_availability_zone_hints = var.network_availability_zone_hints',
      '  resource_name_prefix            = var.resource_name_prefix',
      '  external_network_id             = var.external_network_id',
      '  external_network_name           = var.external_network_name',
      '  enable_snat                     = var.enable_snat',
      '  vpc_cidr                        = var.vpc_cidr',
      '  subnet_cidr                     = var.subnet_cidr',
      '  dns_nameservers                 = var.dns_nameservers',
      '  ingress_rules                   = var.ingress_rules',
      '  allow_all_ingress               = var.allow_all_ingress',
      '  allow_all_egress                = var.allow_all_egress',
      '  extra_tags                      = var.extra_tags',
      '  enable_neutron_tags             = var.enable_neutron_tags',
      '}',
      '',
    ].join('\n'),
    'variables.tf': `variable "network_profile_id" {
  type = string
}

variable "creation_intent_id" {
  type = string
}

variable "cloud_account_uid" {
  type = string
}

variable "cloud_account_context_id" {
  type    = string
  default = ""
}

variable "region" {
  type = string
}

variable "zone_id" {
  type    = string
  default = ""
}

variable "network_availability_zone_hints" {
  type    = list(string)
  default = []
}

variable "resource_name_prefix" {
  type = string
}

variable "external_network_id" {
  type = string
}

variable "external_network_name" {
  type    = string
  default = ""
}

variable "enable_snat" {
  type    = bool
  default = true
}

variable "vpc_cidr" {
  type    = string
  default = "10.0.0.0/16"
}

variable "subnet_cidr" {
  type    = string
  default = "10.0.1.0/24"
}

variable "dns_nameservers" {
  type    = list(string)
  default = ["223.5.5.5", "114.114.114.114"]
}

variable "ingress_rules" {
  type = list(object({
    cidr_block  = string
    protocol    = string
    port        = string
    description = optional(string, "")
  }))
  default = []
}

variable "allow_all_ingress" {
  type    = bool
  default = false
}

variable "allow_all_egress" {
  type    = bool
  default = true
}

variable "extra_tags" {
  type    = map(string)
  default = {}
}

variable "enable_neutron_tags" {
  type    = bool
  default = true
}
`,
    'outputs.tf': `output "network_id" {
  value = module.network.network_id
}

output "subnet_id" {
  value = module.network.subnet_id
}

output "router_id" {
  value = module.network.router_id
}

output "router_interface_id" {
  value = module.network.router_interface_id
}

output "security_group_id" {
  value = module.network.security_group_id
}

output "security_group_name" {
  value = module.network.security_group_name
}

output "vpc_id" {
  value = module.network.vpc_id
}

output "vpc_cidr" {
  value = module.network.vpc_cidr
}

output "vswitch_id" {
  value = module.network.vswitch_id
}

output "vswitch_ids" {
  value = module.network.vswitch_ids
}

output "subnet_cidr" {
  value = module.network.subnet_cidr
}

output "external_network_id" {
  value = module.network.external_network_id
}

output "external_network_name" {
  value = module.network.external_network_name
}

output "network_profile" {
  value = module.network.network_profile
}

output "resource_inventory" {
  value = module.network.resource_inventory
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

export function buildOpenStackSingleInstanceBatchRootWrapperFiles(
  moduleSource: string,
  options?: { endpointOverrides?: OpenStackEndpointOverrides },
) {
  return {
    'main.tf': [
      renderOpenStackProviderBlock(options?.endpointOverrides),
      '',
      'module "single_batch" {',
      `  source = ${JSON.stringify(moduleSource)}`,
      '',
      '  batch_id                 = var.batch_id',
      '  cloud_account_uid        = var.cloud_account_uid',
      '  cloud_account_context_id = var.cloud_account_context_id',
      '  region                   = var.region',
      '  zone_id                  = var.zone_id',
      '  network_id               = var.network_id',
      '  subnet_id                = var.subnet_id',
      '  security_group_id        = var.security_group_id',
      '  security_group_ids       = var.security_group_ids',
      '  external_network_name    = var.external_network_name',
      '  external_network_id      = var.external_network_id',
      '  default_key_pair         = var.default_key_pair',
      '  default_config_drive     = var.default_config_drive',
      '  enable_neutron_tags      = var.enable_neutron_tags',
      '  members                  = var.members',
      '  member_user_data         = var.member_user_data',
      '}',
      '',
    ].join('\n'),
    'variables.tf': `variable "batch_id" {
  type = string
}

variable "cloud_account_uid" {
  type = string
}

variable "cloud_account_context_id" {
  type    = string
  default = ""
}

variable "region" {
  type = string
}

variable "zone_id" {
  type    = string
  default = ""
}

variable "network_id" {
  type = string
}

variable "subnet_id" {
  type    = string
  default = ""
}

variable "security_group_id" {
  type    = string
  default = ""
}

variable "security_group_ids" {
  type    = list(string)
  default = []
}

variable "external_network_name" {
  type    = string
  default = ""
}

variable "external_network_id" {
  type    = string
  default = ""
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

variable "members" {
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
}

variable "member_user_data" {
  type      = map(string)
  sensitive = true
  default   = {}
}
`,
    'outputs.tf': `output "members" {
  value = module.single_batch.members
}

output "resource_inventory" {
  value = module.single_batch.resource_inventory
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

export function buildSingleInstanceRootWrapperFiles(
  moduleSource: string,
  provider: 'alibaba_cloud' | 'openstack' = 'alibaba_cloud',
  options?: { endpointOverrides?: OpenStackEndpointOverrides },
) {
  if (provider === 'openstack') {
    return buildOpenStackSingleInstanceBatchRootWrapperFiles(moduleSource, options);
  }
  return {
    'main.tf': [
      'provider "alicloud" {}',
      '',
      'module "range" {',
      `  source = "${moduleSource}"`,
      '',
      '  resource_name_prefix      = var.resource_name_prefix',
      '  instance_name             = var.instance_name',
      '  host_name                 = var.host_name',
      '  host_key                  = var.host_key',
      '  zone_id                   = var.zone_id',
      '  vpc_cidr                  = var.vpc_cidr',
      '  vswitch_cidr              = var.vswitch_cidr',
      '  existing_vpc_id           = var.existing_vpc_id',
      '  existing_vswitch_id       = var.existing_vswitch_id',
      '  existing_security_group_id = var.existing_security_group_id',
      '  allowed_ingress_cidr      = var.allowed_ingress_cidr',
      '  instance_type             = var.instance_type',
      '  image_id                  = var.image_id',
      '  instance_password         = var.instance_password',
      '  internet_max_bandwidth_out = var.internet_max_bandwidth_out',
      '  system_disk_category      = var.system_disk_category',
      '  system_disk_size          = var.system_disk_size',
      '  tags                      = var.tags',
      '}',
      '',
    ].join('\n'),
    'variables.tf': `variable "resource_name_prefix" {
  type        = string
  description = "Prefix applied to the single-instance workspace resources."
}

variable "instance_name" {
  type        = string
  description = "Alibaba Cloud instance name for the single ECS host."
  default     = ""
}

variable "host_name" {
  type        = string
  description = "Alibaba Cloud host name for the single ECS host."
  default     = ""
}

variable "host_key" {
  type        = string
  description = "Logical host key recorded in resource summary outputs."
}

variable "zone_id" {
  type        = string
  description = "Alibaba Cloud zone used by the single ECS host."
}

variable "vpc_cidr" {
  type        = string
  description = "CIDR block recorded for the shared VPC."
}

variable "vswitch_cidr" {
  type        = string
  description = "CIDR block recorded for the selected shared vSwitch."
}

variable "existing_vpc_id" {
  type        = string
  description = "Existing VPC ID reused by the single ECS host."
}

variable "existing_vswitch_id" {
  type        = string
  description = "Existing vSwitch ID reused by the single ECS host."
}

variable "existing_security_group_id" {
  type        = string
  description = "Existing security group ID reused by the single ECS host."
}

variable "allowed_ingress_cidr" {
  type        = string
  description = "Ingress CIDR used when the module has to create its own security group."
  default     = "0.0.0.0/0"
}

variable "instance_type" {
  type        = string
  description = "Alibaba Cloud ECS instance type used by the single ECS host."
}

variable "image_id" {
  type        = string
  description = "Alibaba Cloud image ID used by the single ECS host."
}

variable "instance_password" {
  type        = string
  description = "Administrator password used by the single ECS host."
  sensitive   = true
}

variable "internet_max_bandwidth_out" {
  type        = number
  description = "Public egress bandwidth in Mbps assigned to the ECS instance."
  default     = 10
}

variable "system_disk_category" {
  type        = string
  description = "System disk category for the single ECS host."
  default     = "cloud_essd"
}

variable "system_disk_size" {
  type        = number
  description = "System disk size in GB for the single ECS host."
  default     = 40
}

variable "tags" {
  type        = map(string)
  description = "Optional tags applied to supported resources."
  default     = {}
}
`,
    'outputs.tf': `output "public_entry" {
  value = {
    host_role  = var.host_key
    public_ip  = module.range.public_ip
    private_ip = module.range.private_ip
    ssh        = module.range.public_ip != null && module.range.public_ip != "" ? "ssh root@\${module.range.public_ip}" : null
  }
}

output "resource_summary" {
  value = {
    vpc_id                 = module.range.vpc_id
    subnet_ids             = { (var.host_key) = module.range.vswitch_id }
    host_ids               = { (var.host_key) = module.range.instance_id }
    resolved_instance_type = var.instance_type
    resolved_image_id      = var.image_id
  }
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
