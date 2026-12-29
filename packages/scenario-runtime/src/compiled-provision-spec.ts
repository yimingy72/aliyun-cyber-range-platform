import type { HostDnsConfig } from './host-dns';
import type {
  ScenarioTemplateAclRule,
  ScenarioTemplateBootstrapScript,
  ScenarioTemplateContainerPublicAccess,
  ScenarioTemplateEip,
  ScenarioTemplateHostNic,
  ScenarioTemplateImagePolicy,
  ScenarioTemplateInstanceTypePolicy,
  ScenarioTemplateMetadata,
  ScenarioTemplateNatGateway,
  ScenarioTemplateSecurityGroupRule,
} from './scenario-template-spec';

export type CompiledContainerPort = {
  containerPort: number;
  protocol: 'tcp' | 'udp';
  hostPort?: number;
};

export type CompiledContainerPublicAccess = ScenarioTemplateContainerPublicAccess;

export type CompiledContainerNode = {
  key: string;
  name: string;
  image: string;
  zoneKey: string;
  fixedIp: string;
  ports: CompiledContainerPort[];
  env: Record<string, string>;
  cpuLimit?: number;
  memoryLimitMb?: number;
  diskQuotaGb?: number;
  privileged: boolean;
  capabilitiesAdd: string[];
  publicAccess: CompiledContainerPublicAccess;
  command?: string[];
  entrypoint?: string[];
  securityGroupRules?: CompiledSecurityGroupRule[];
  tags?: string[];
};

export type CompiledProvisionSpec = {
  schemaVersion: '1.0.0';
  identity: {
    templateSlug: string;
    templateVersion: string;
    cloudProvider: ScenarioTemplateMetadata['cloudProvider'];
    iacType: ScenarioTemplateMetadata['iacType'];
  };
  topology: {
    vpcCidr: string;
    secondaryVpcCidrs?: string[];
    entryHostKey: string;
  };
  networkZones: CompiledNetworkZone[];
  hosts: CompiledHost[];
  containers?: CompiledContainerNode[];
  natGateways: CompiledNatGateway[];
  eips: CompiledEip[];
  snatEntries: CompiledSnatEntry[];
  dnatEntries: CompiledDnatEntry[];
  securityGroupRulesConfigured: true;
  securityGroupRules: CompiledSecurityGroupRule[];
  aclRules: CompiledAclRule[];
  bootstrapScripts: CompiledBootstrapScript[];
  runtimeSelections: {
    imagePolicies: Record<string, ScenarioTemplateImagePolicy>;
    instanceTypePolicies: Record<string, ScenarioTemplateInstanceTypePolicy>;
  };
};

export type CompiledNetworkZone = {
  key: string;
  name: string;
  cidr: string;
  purpose: string;
  isPublicEntry: boolean;
  routeRole: 'entry' | 'internal' | 'egress';
  natGatewayKey?: string;
};

export type CompiledHost = {
  key: string;
  name: string;
  hostName?: string;
  role: string;
  zoneKey: string;
  primaryPrivateIp: string;
  exposePublic: boolean;
  platformImageAssetId?: string;
  imageId?: string;
  accountPreset?: { username?: string; password?: string };
  dns?: HostDnsConfig;
  networkInterfaces: ScenarioTemplateHostNic[];
  bootstrapScriptKey?: string;
  imagePolicyKey?: string;
  instanceTypePolicyKey?: string;
  tags?: string[];
};

export type CompiledNatGateway = ScenarioTemplateNatGateway;
export type CompiledEip = ScenarioTemplateEip;
export type CompiledSnatEntry = { key: string; zoneKey: string; natGatewayKey: string; eipKey: string };

export type CompiledDnatEntry = {
  backendPrivateIp?: string;
  backendZoneKey?: string;
  key: string;
  hostKey: string;
  natGatewayKey: string;
  eipKey: string;
  protocol: 'tcp' | 'udp';
  externalPort: number;
  internalPort: number;
};

export type CompiledSecurityGroupRule = ScenarioTemplateSecurityGroupRule & {
  priority: number;
  derivedFromPortGroupKey?: string;
};

export type CompiledAclRule = ScenarioTemplateAclRule & { priority: number };
export type CompiledBootstrapScript = ScenarioTemplateBootstrapScript & { targetHostKeys: string[] };
