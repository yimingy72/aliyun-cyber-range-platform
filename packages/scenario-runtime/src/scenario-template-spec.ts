import type { HostDnsConfig } from './host-dns';

export type ScenarioTemplateMetadata = {
  name: string;
  slug: string;
  version: string;
  cloudProvider: 'alibaba_cloud' | 'tencent_cloud' | 'openstack';
  iacType: 'opentofu' | 'terraform';
  description?: string;
  tags?: string[];
};

export type ScenarioTemplateTopology = {
  vpcCidr: string;
  secondaryVpcCidrs?: string[];
  entryHostKey: string;
  defaultRegion?: string;
  defaultZoneId?: string;
};

export type ScenarioTemplateSnatConfig = {
  enabled: boolean;
  natGatewayKey?: string;
  eipKey?: string;
};

export type ScenarioTemplateNetworkZone = {
  key: string;
  name: string;
  cidr: string;
  purpose: string;
  isPublicEntry?: boolean;
  routeRole?: 'entry' | 'internal' | 'egress';
  natGatewayKey?: string;
  snat?: ScenarioTemplateSnatConfig;
  aclPolicyRefs?: string[];
};

export type ScenarioTemplateHostNic = {
  nicId?: string;
  deviceIndex: number;
  zoneKey: string;
  privateIp: string;
  secondaryIps?: string[];
  description?: string;
};

export type ScenarioTemplateDnatMapping = {
  backendPrivateIp?: string;
  backendZoneKey?: string;
  name: string;
  protocol: 'tcp' | 'udp';
  externalPort: number;
  internalPort: number;
};

export type ScenarioTemplateDnatConfig = {
  enabled: boolean;
  natGatewayKey?: string;
  eipKey?: string;
  mappings?: ScenarioTemplateDnatMapping[];
};

export type ScenarioTemplateAccountPreset = {
  username?: string;
  password?: string;
  passwordSecretRef?: string;
};

export type ScenarioTemplateHost = {
  key: string;
  name: string;
  hostName?: string;
  role: string;
  zoneKey: string;
  primaryPrivateIp: string;
  exposePublic?: boolean;
  image?: string;
  platformImageAssetId?: string;
  imageId?: string;
  dns?: HostDnsConfig;
  networkInterfaces?: ScenarioTemplateHostNic[];
  portGroupRefs?: string[];
  dnat?: ScenarioTemplateDnatConfig;
  bootstrapRef?: string;
  imagePolicyRef?: string;
  instanceTypePolicyRef?: string;
  accountPreset?: ScenarioTemplateAccountPreset;
  tags?: string[];
};

export type ScenarioTemplateNatGateway = {
  key: string;
  name: string;
  zoneKey: string;
};

export type ScenarioTemplateEip = {
  key: string;
  name: string;
  bindTargetType: 'host' | 'nat_gateway';
  bindTargetKey: string;
  bandwidthMbps: number;
};

export type ScenarioTemplateNatConfig = {
  natGateways: ScenarioTemplateNatGateway[];
  eips: ScenarioTemplateEip[];
};

export type ScenarioTemplatePortRule = {
  protocol: string;
  portRange: string;
  sourceCidr: string;
  description?: string;
};

export type ScenarioTemplatePortGroup = {
  key: string;
  name: string;
  rules: ScenarioTemplatePortRule[];
};

export type ScenarioTemplateSecurityGroupRule = {
  key: string;
  targetHostKey: string;
  targetDeviceIndex?: number;
  direction: 'ingress' | 'egress';
  protocol: string;
  portRange: string;
  sourceCidr: string;
  policy: 'accept' | 'drop';
  priority?: number;
};

export type ScenarioTemplateAclRule = {
  key: string;
  zoneKey: string;
  direction: 'inbound' | 'outbound';
  protocol: string;
  portRange: string;
  sourceCidr: string;
  policy: 'allow' | 'drop';
  priority?: number;
};

export type ScenarioTemplateAccessConfig = {
  portGroups: ScenarioTemplatePortGroup[];
  securityGroupRules?: ScenarioTemplateSecurityGroupRule[];
  aclRules?: ScenarioTemplateAclRule[];
};

export type ScenarioTemplateBootstrapScript = {
  key: string;
  name: string;
  type: 'cloud-init' | 'shell';
  content: string;
};

export type ScenarioTemplateBootstrapConfig = {
  scripts: ScenarioTemplateBootstrapScript[];
};

export type ScenarioTemplateImagePolicy = {
  key: string;
  mode: 'fixed' | 'auto' | 'prefer-list';
  platformImageAssetId?: string;
  imageId?: string;
  preferredImageIds?: string[];
};

export type ScenarioTemplateInstanceTypePolicy = {
  key: string;
  mode: 'fixed' | 'auto' | 'prefer-list';
  instanceType?: string;
  preferredInstanceTypes?: string[];
};

export type ScenarioTemplateRuntimePreferences = {
  imagePolicies: ScenarioTemplateImagePolicy[];
  instanceTypePolicies: ScenarioTemplateInstanceTypePolicy[];
};

export type ScenarioTemplateContainerPort = {
  containerPort: number;
  protocol?: 'tcp' | 'udp';
  hostPort?: number;
};

export type ScenarioTemplateContainerPublicAccess = {
  mode: 'none' | 'http_proxy' | 'tcp_port_forward' | 'reserved_port_floating_ip';
  containerPort?: number;
  protocol?: 'tcp' | 'udp';
  pathPrefix?: string;
  externalPort?: number;
};

export type ScenarioTemplateContainer = {
  key: string;
  name: string;
  image: string;
  ports?: ScenarioTemplateContainerPort[];
  env?: Record<string, string>;
  cpuLimit?: number;
  memoryLimitMb?: number;
  diskQuotaGb?: number;
  zoneKey: string;
  fixedIp: string;
  privileged?: boolean;
  capabilitiesAdd?: string[];
  publicAccess?: ScenarioTemplateContainerPublicAccess;
  dnat?: ScenarioTemplateDnatConfig;
  command?: string[];
  entrypoint?: string[];
  securityGroupRules?: ScenarioTemplateSecurityGroupRule[];
  tags?: string[];
};

export type ScenarioTemplateSpec = {
  schemaVersion: '1.0.0';
  metadata: ScenarioTemplateMetadata;
  topology: ScenarioTemplateTopology;
  networkZones: ScenarioTemplateNetworkZone[];
  hosts: ScenarioTemplateHost[];
  containers?: ScenarioTemplateContainer[];
  nat: ScenarioTemplateNatConfig;
  access: ScenarioTemplateAccessConfig;
  bootstrap: ScenarioTemplateBootstrapConfig;
  runtimePreferences: ScenarioTemplateRuntimePreferences;
  extensions?: Record<string, unknown>;
};
