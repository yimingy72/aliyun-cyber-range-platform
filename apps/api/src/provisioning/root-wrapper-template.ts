import {
  normalizeOpenStackAuthUrl,
  type OpenStackEndpointOverrideKey,
  type OpenStackEndpointOverrides,
} from '../admin/openstack-types';

const OPENSTACK_PROVIDER_OVERRIDE_KEYS: ReadonlyArray<{ configKey: OpenStackEndpointOverrideKey; hclKey: string }> = [
  { configKey: 'identity', hclKey: 'identity' },
  { configKey: 'compute', hclKey: 'compute' },
  { configKey: 'network', hclKey: 'network' },
  { configKey: 'image', hclKey: 'image' },
  { configKey: 'volumev3', hclKey: 'volumev3' },
  { configKey: 'objectStore', hclKey: 'object-store' },
];

export type HclVarSpec = [name: string, type: string, defaultHcl?: string, sensitive?: boolean];

function escapeHclString(value: string): string {
  return JSON.stringify(value).replace(/\$\{/g, '$${').replace(/%\{/g, '%%{');
}

export function renderOpenStackProviderBlock(endpointOverrides?: OpenStackEndpointOverrides): string {
  if (!endpointOverrides) return 'provider "openstack" {}';
  const entries: Array<[string, string]> = [];
  for (const { configKey, hclKey } of OPENSTACK_PROVIDER_OVERRIDE_KEYS) {
    const raw = endpointOverrides[configKey];
    if (raw === undefined || raw === null) continue;
    if (typeof raw !== 'string') throw new Error(`OpenStack endpointOverrides.${configKey} must be a URL string`);
    const trimmed = raw.trim();
    if (trimmed) entries.push([hclKey, normalizeOpenStackAuthUrl(trimmed)]);
  }
  if (!entries.length) return 'provider "openstack" {}';
  return [
    'provider "openstack" {',
    '  endpoint_overrides = {',
    ...entries.map(([key, url]) => `    ${escapeHclString(key)} = ${escapeHclString(url)}`),
    '  }',
    '}',
  ].join('\n');
}

export function renderHclModuleMain(
  providerBlock: string,
  moduleName: string,
  sourceExpr: string,
  varNames: readonly string[],
  overrides: Record<string, string> = {},
): string {
  return [
    providerBlock,
    '',
    `module "${moduleName}" {`,
    `  source = ${sourceExpr}`,
    '',
    ...varNames.map((name) => `  ${name} = ${overrides[name] ?? `var.${name}`}`),
    '}',
    '',
  ].join('\n');
}

export function renderHclVariables(vars: readonly HclVarSpec[]): string {
  return (
    vars
      .map(([name, type, defaultHcl, sensitive]) => {
        const lines = [`variable "${name}" {`, `  type = ${type}`];
        if (sensitive) lines.push('  sensitive = true');
        if (defaultHcl !== undefined) lines.push(`  default = ${defaultHcl}`);
        lines.push('}');
        return lines.join('\n');
      })
      .join('\n\n') + '\n'
  );
}

export function renderHclModuleOutputs(moduleName: string, names: readonly string[]): string {
  return names.map((name) => `output "${name}" {\n  value = module.${moduleName}.${name}\n}`).join('\n\n') + '\n';
}

export function renderHclVersions(provider: 'openstack' | 'alicloud'): string {
  const [req, name, source, version] =
    provider === 'openstack'
      ? ['>= 1.13.1', 'openstack', 'terraform-provider-openstack/openstack', '~> 3.0']
      : ['>= 1.8.0', 'alicloud', 'aliyun/alicloud', '= 1.282.0-range.1'];
  return `terraform {\n  required_version = "${req}"\n\n  required_providers {\n    ${name} = {\n      source  = "${source}"\n      version = "${version}"\n    }\n  }\n}\n`;
}

const OPENSTACK_RANGE_VARS: readonly HclVarSpec[] = [
  ['resource_name_prefix', 'string'],
  ['range_instance_id', 'string'],
  ['region', 'string'],
  ['zone_id', 'string', '""'],
  ['external_network_id', 'string', '""'],
  ['external_network_name', 'string', '""'],
  ['default_dns_nameservers', 'list(string)', '["223.5.5.5", "114.114.114.114"]'],
  ['non_snat_zone_mode', 'string', '"isolated_router"'],
  ['default_egress_allow_all', 'bool', 'true'],
  ['default_key_pair', 'string', '""'],
  ['default_config_drive', 'bool', 'false'],
  ['enable_neutron_tags', 'bool', 'true'],
  ['entry_host_key', 'string', '""'],
  ['network_zones', `list(object({
    key = string, name = string, cidr = string
    enable_snat = optional(bool), dns_nameservers = optional(list(string)), no_gateway = optional(bool)
    host_routes = optional(list(object({ destination_cidr = string, next_hop = string })), [])
  }))`],
  ['hosts', `list(object({
    key = string, name = string, host_name = optional(string, ""), image_id = string
    flavor_id = optional(string, ""), flavor_name = optional(string, ""), instance_type = optional(string, "")
    availability_zone = optional(string, ""), zone_key = string, private_ip = optional(string, "")
    boot_from_volume = optional(bool, false), system_disk_size = optional(number, 40), volume_type = optional(string, "")
    data_disks = optional(list(object({ size = number, volume_type = optional(string, ""), delete_on_termination = optional(bool, true) })), [])
    key_pair = optional(string, ""), config_drive = optional(bool), user_data = optional(string, "")
    creation_intent_id = optional(string, ""), metadata = optional(map(string), {})
  }))`],
  ['host_user_data', 'map(string)', '{}', true],
  ['network_interfaces', `list(object({
    key = string, host_key = string, device_index = number, zone_key = string
    private_ip = optional(string, ""), secondary_ips = optional(list(string), [])
    allowed_address_pairs = optional(list(string), []), port_security_enabled = optional(bool, true), description = optional(string, "")
  }))`, '[]'],
  ['reserved_ports', 'list(object({ key = string, zone_key = string, ip_address = string, name = optional(string, ""), description = optional(string, "") }))', '[]'],
  ['container_host_ports', `list(object({
    key = string, host_slot_key = optional(string, ""), zone_key = string
    name = optional(string, ""), description = optional(string, ""), allowed_address_pairs = list(string)
    security_group_rules = optional(list(object({
      key = string, direction = string, protocol = optional(string, "all")
      port_range_min = optional(number), port_range_max = optional(number)
      cidr_block = optional(string, "0.0.0.0/0"), description = optional(string, "")
    })), [])
  }))`, '[]'],
  ['security_group_rules', `list(object({
    key = string, host_key = string, device_index = optional(number), nic_key = optional(string, "")
    direction = string, action = optional(string, "ACCEPT"), protocol = optional(string, "all"), port = optional(string, "")
    port_range_min = optional(number), port_range_max = optional(number)
    cidr_block = optional(string, "0.0.0.0/0"), remote_group_nic_key = optional(string, "")
    priority = optional(number, 100), description = optional(string, "")
  }))`, '[]'],
  ['snat_entries', 'list(object({ key = string, zone_key = string, eip_key = optional(string, "") }))', '[]'],
  ['eips', `list(object({
    key = string, name = optional(string, ""), mode = optional(string, ""), bind_host_key = optional(string, "")
    bind_device_index = optional(number, 0), bind_nic_key = optional(string, "")
    bind_reserved_port_key = optional(string, ""), creation_intent_id = optional(string, "")
  }))`, '[]'],
  ['dnat_entries', `list(object({
    key = string, eip_key = string, host_key = optional(string, ""), nic_key = optional(string, "")
    reserved_port_key = optional(string, ""), device_index = optional(number), private_ip = optional(string)
    external_port = number, internal_port = number, protocol = string, description = optional(string, "")
  }))`, '[]'],
  ['tags', 'map(string)', '{}'],
];

const OPENSTACK_RANGE_OUTPUTS = [
  'vpc_id', 'network_ids', 'subnet_ids', 'router_id', 'external_router_id', 'internal_router_id',
  'security_group_ids', 'port_ids', 'reserved_port_ids', 'container_host_port_ids', 'container_host_ports',
  'container_dnat_endpoints', 'host_ids', 'floating_ip_ids', 'dnat_entry_ids', 'hosts', 'public_entry', 'resource_summary',
] as const;

const ALICLOUD_RANGE_MAIN_VARS = [
  'resource_name_prefix', 'zone_id', 'vpc_cidr', 'secondary_vpc_cidrs', 'entry_host_key', 'network_zones',
  'hosts', 'host_network_interfaces', 'nat_gateways', 'eips', 'security_group_rules', 'acls', 'snat_entries',
  'dnat_entries', 'bootstrap_scripts', 'runtime_selections', 'dmz_cidr', 'office_cidr', 'server_cidr',
  'dmz_private_ip', 'office_private_ip', 'server_private_ip', 'instance_type', 'image_id', 'host_passwords',
  'instance_password', 'allowed_ingress_cidr', 'system_disk_category', 'system_disk_size', 'tags',
] as const;

const ALICLOUD_RANGE_VARS: readonly HclVarSpec[] = [
  ['zone_id', 'string'],
  ['resource_name_prefix', 'string'],
  ['vpc_cidr', 'string'],
  ['secondary_vpc_cidrs', 'list(string)', '[]'],
  ['dmz_cidr', 'string'],
  ['office_cidr', 'string'],
  ['server_cidr', 'string'],
  ['dmz_private_ip', 'string'],
  ['office_private_ip', 'string'],
  ['server_private_ip', 'string'],
  ['instance_type', 'string'],
  ['image_id', 'string'],
  ['instance_password', 'string', undefined, true],
  ['host_passwords', 'map(string)', '{}', true],
  ['allowed_ingress_cidr', 'string', '"0.0.0.0/0"'],
  ['internet_max_bandwidth_out', 'number', '0'],
  ['system_disk_category', 'string', '"cloud_essd"'],
  ['system_disk_size', 'number', '40'],
  ['tags', 'map(string)', '{}'],
  ['entry_host_key', 'string', '""'],
  ['network_zones', 'list(object({ key = string, name = string, cidr = string, purpose = string, is_public_entry = bool }))', '[]'],
  ['host_network_interfaces', `list(object({
    host_key = string
    interfaces = list(object({
      nic_id = optional(string), device_index = number, zone_key = string, private_ip = string
      secondary_private_ips = optional(list(string), []), description = optional(string)
    }))
  }))`, '[]'],
  ['nat_gateways', 'list(object({ key = string, name = string, zone_key = string, snat_enabled = bool }))', '[]'],
  ['eips', 'list(object({ key = string, name = string, bind_target_type = string, bind_target_key = string, bandwidth_mbps = number }))', '[]'],
  ['security_group_rules', `list(object({
    key = string, name = string, target_host_key = string, target_device_index = optional(number)
    direction = string, policy = string, protocol = string, port_range = string, source_cidr = string, priority = number
  }))`, '[]'],
  ['acls', `list(object({
    key = string, name = string, zone_key = string, direction = string, policy = string
    protocol = string, port_range = string, source_cidr = string, priority = number
  }))`, '[]'],
  ['snat_entries', 'list(object({ key = string, name = string, nat_gateway_key = string, source_zone_key = string, eip_key = string }))', '[]'],
  ['dnat_entries', `list(object({
    key = string, name = string, nat_gateway_key = string, eip_key = string, backend_host_key = string
    backend_private_ip = optional(string), external_port = number, internal_port = number, protocol = string
  }))`, '[]'],
  ['bootstrap_scripts', 'list(object({ key = string, name = string, type = string, content = string, target_host_keys = list(string) }))', '[]'],
];

const ALICLOUD_RANGE_EXPLICIT_VARS_HCL = `variable "hosts" {
  type = list(object({
    key               = string
    name              = string
    host_name         = optional(string)
    zone_key          = string
    private_ip        = string
    role              = string
    expose_public     = bool
    instance_type     = optional(string)
    image_id          = optional(string)
    system_disk_size  = optional(number)
    auto_release_time = optional(string)
  }))
  default = []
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
  default = {
    image_policies         = {}
    instance_type_policies = {}
  }
}
`;

export function buildOpenStackRootWrapperFiles(
  moduleSource: string,
  options?: { endpointOverrides?: OpenStackEndpointOverrides },
) {
  return {
    'main.tf': renderHclModuleMain(
      renderOpenStackProviderBlock(options?.endpointOverrides),
      'range',
      JSON.stringify(moduleSource),
      OPENSTACK_RANGE_VARS.map(([name]) => name),
    ),
    'variables.tf': renderHclVariables(OPENSTACK_RANGE_VARS),
    'outputs.tf': renderHclModuleOutputs('range', OPENSTACK_RANGE_OUTPUTS),
    'versions.tf': renderHclVersions('openstack'),
  };
}

export function buildRootWrapperFiles(
  moduleSource: string,
  provider: 'alibaba_cloud' | 'tencent_cloud' | 'openstack' = 'alibaba_cloud',
  options?: { endpointOverrides?: OpenStackEndpointOverrides },
) {
  if (provider === 'openstack') return buildOpenStackRootWrapperFiles(moduleSource, options);
  return {
    'main.tf': renderHclModuleMain(
      'provider "alicloud" {}',
      'range',
      `"${moduleSource}"`,
      ALICLOUD_RANGE_MAIN_VARS,
      { instance_password: 'lookup(var.host_passwords, var.entry_host_key, var.instance_password)' },
    ),
    'variables.tf': `${renderHclVariables(ALICLOUD_RANGE_VARS)}\n${ALICLOUD_RANGE_EXPLICIT_VARS_HCL}`,
    'outputs.tf': renderHclModuleOutputs('range', ['public_entry', 'resource_summary']),
    'versions.tf': renderHclVersions('alicloud'),
  };
}
