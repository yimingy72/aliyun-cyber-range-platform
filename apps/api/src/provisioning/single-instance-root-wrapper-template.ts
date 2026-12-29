import type { OpenStackEndpointOverrides } from '../admin/openstack-types';
import {
  renderHclModuleMain,
  renderHclModuleOutputs,
  renderHclVariables,
  renderHclVersions,
  renderOpenStackProviderBlock,
  type HclVarSpec,
} from './root-wrapper-template';

const OPENSTACK_SINGLE_NETWORK_VARS: readonly HclVarSpec[] = [
  ['network_profile_id', 'string'],
  ['creation_intent_id', 'string'],
  ['cloud_account_uid', 'string'],
  ['cloud_account_context_id', 'string', '""'],
  ['region', 'string'],
  ['zone_id', 'string', '""'],
  ['network_availability_zone_hints', 'list(string)', '[]'],
  ['resource_name_prefix', 'string'],
  ['external_network_id', 'string'],
  ['external_network_name', 'string', '""'],
  ['enable_snat', 'bool', 'true'],
  ['vpc_cidr', 'string', '"10.0.0.0/16"'],
  ['subnet_cidr', 'string', '"10.0.1.0/24"'],
  ['dns_nameservers', 'list(string)', '["223.5.5.5", "114.114.114.114"]'],
  ['ingress_rules', 'list(object({ cidr_block = string, protocol = string, port = string, description = optional(string, "") }))', '[]'],
  ['allow_all_ingress', 'bool', 'false'],
  ['allow_all_egress', 'bool', 'true'],
  ['extra_tags', 'map(string)', '{}'],
  ['enable_neutron_tags', 'bool', 'true'],
];

const OPENSTACK_SINGLE_NETWORK_OUTPUTS = [
  'network_id', 'subnet_id', 'router_id', 'router_interface_id', 'security_group_id', 'security_group_name',
  'vpc_id', 'vpc_cidr', 'vswitch_id', 'vswitch_ids', 'subnet_cidr', 'external_network_id',
  'external_network_name', 'network_profile', 'resource_inventory',
] as const;

const OPENSTACK_SINGLE_BATCH_VARS: readonly HclVarSpec[] = [
  ['batch_id', 'string'],
  ['cloud_account_uid', 'string'],
  ['cloud_account_context_id', 'string', '""'],
  ['region', 'string'],
  ['zone_id', 'string', '""'],
  ['network_id', 'string'],
  ['subnet_id', 'string', '""'],
  ['security_group_id', 'string', '""'],
  ['security_group_ids', 'list(string)', '[]'],
  ['external_network_name', 'string', '""'],
  ['external_network_id', 'string', '""'],
  ['default_key_pair', 'string', '""'],
  ['default_config_drive', 'bool', 'false'],
  ['enable_neutron_tags', 'bool', 'true'],
  ['members', `map(object({
    instance_name = string, host_name = optional(string, ""), image_id = string
    flavor_id = optional(string, ""), flavor_name = optional(string, ""), availability_zone = optional(string, "")
    subnet_id = optional(string, ""), fixed_ip = optional(string, ""), security_group_ids = optional(list(string), [])
    boot_from_volume = optional(bool, false), system_disk_size = optional(number, 40), volume_type = optional(string, "")
    allocate_public_ip = optional(bool, false), key_pair = optional(string, ""), config_drive = optional(bool)
    user_data = optional(string, ""), creation_intent_id = optional(string, ""), owner_user_id = optional(string, "platform")
    platform_user_id = optional(string, ""), platform_scope = optional(string, "user")
    metadata = optional(map(string), {}), tags = optional(map(string), {})
  }))`, '{}'],
  ['member_user_data', 'map(string)', '{}', true],
];

const ALICLOUD_SINGLE_VARS: readonly HclVarSpec[] = [
  ['resource_name_prefix', 'string'],
  ['instance_name', 'string', '""'],
  ['host_name', 'string', '""'],
  ['host_key', 'string'],
  ['zone_id', 'string'],
  ['vpc_cidr', 'string'],
  ['vswitch_cidr', 'string'],
  ['existing_vpc_id', 'string'],
  ['existing_vswitch_id', 'string'],
  ['existing_security_group_id', 'string'],
  ['allowed_ingress_cidr', 'string', '"0.0.0.0/0"'],
  ['instance_type', 'string'],
  ['image_id', 'string'],
  ['instance_password', 'string', undefined, true],
  ['internet_max_bandwidth_out', 'number', '10'],
  ['system_disk_category', 'string', '"cloud_essd"'],
  ['system_disk_size', 'number', '40'],
  ['tags', 'map(string)', '{}'],
];

const ALICLOUD_SINGLE_OUTPUTS = `output "public_entry" {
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
`;

export function buildOpenStackSingleInstanceNetworkRootWrapperFiles(
  moduleSource: string,
  options?: { endpointOverrides?: OpenStackEndpointOverrides },
) {
  return {
    'main.tf': renderHclModuleMain(
      renderOpenStackProviderBlock(options?.endpointOverrides),
      'network',
      JSON.stringify(moduleSource),
      OPENSTACK_SINGLE_NETWORK_VARS.map(([name]) => name),
    ),
    'variables.tf': renderHclVariables(OPENSTACK_SINGLE_NETWORK_VARS),
    'outputs.tf': renderHclModuleOutputs('network', OPENSTACK_SINGLE_NETWORK_OUTPUTS),
    'versions.tf': renderHclVersions('openstack'),
  };
}

export function buildOpenStackSingleInstanceBatchRootWrapperFiles(
  moduleSource: string,
  options?: { endpointOverrides?: OpenStackEndpointOverrides },
) {
  return {
    'main.tf': renderHclModuleMain(
      renderOpenStackProviderBlock(options?.endpointOverrides),
      'single_batch',
      JSON.stringify(moduleSource),
      OPENSTACK_SINGLE_BATCH_VARS.map(([name]) => name),
    ),
    'variables.tf': renderHclVariables(OPENSTACK_SINGLE_BATCH_VARS),
    'outputs.tf': renderHclModuleOutputs('single_batch', ['members', 'resource_inventory']),
    'versions.tf': renderHclVersions('openstack'),
  };
}

export function buildSingleInstanceRootWrapperFiles(
  moduleSource: string,
  provider: 'alibaba_cloud' | 'openstack' = 'alibaba_cloud',
  options?: { endpointOverrides?: OpenStackEndpointOverrides },
) {
  if (provider === 'openstack') return buildOpenStackSingleInstanceBatchRootWrapperFiles(moduleSource, options);
  return {
    'main.tf': renderHclModuleMain(
      'provider "alicloud" {}',
      'range',
      JSON.stringify(moduleSource),
      ALICLOUD_SINGLE_VARS.map(([name]) => name),
    ),
    'variables.tf': renderHclVariables(ALICLOUD_SINGLE_VARS),
    'outputs.tf': ALICLOUD_SINGLE_OUTPUTS,
    'versions.tf': renderHclVersions('alicloud'),
  };
}
