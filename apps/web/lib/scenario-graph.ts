import type {
  EcsTemplateNode as RuntimeEcsTemplateNode,
  ScenarioGraphNic as RuntimeScenarioGraphNic,
  ScenarioGraphSecurityGroupRule,
  SecurityGroupRulesMode,
  TemplateNode as RuntimeTemplateNode,
} from '@aliyun-cyber-range/scenario-runtime';
import { getPlatformDefaultSecurityGroupRules } from '@aliyun-cyber-range/scenario-runtime';

export {
  PHASE_ONE_NODE_KINDS,
  TEMPLATE_NODE_KINDS,
  getPlatformDefaultSecurityGroupRules,
  isPhaseOneNodeKind,
  isTemplateNodeKind,
  type ContainerTemplateNode,
  type ContainerTemplatePort,
  type ContainerTemplatePublicAccess,
  type RouterTemplateNode,
  type ScenarioGraphAclRule,
  type ScenarioGraphDraft,
  type ScenarioGraphEdge,
  type ScenarioGraphPosition,
  type ScenarioGraphSecurityGroupRule,
  type ScenarioGraphSwitchDnatMapping,
  type ScenarioGraphSwitchNat,
  type SecurityGroupRulesMode,
  type SwitchTemplateNode,
  type TemplateNodeDnatMapping,
  type TemplateNodeImageStrategy,
  type TemplateNodeInstanceTypeStrategy,
  type TemplateNodeKind,
  type TemplateNodeNetworkInterface,
  type TemplateNodePortGroup,
} from '@aliyun-cyber-range/scenario-runtime';

export type ScenarioGraphNic = RuntimeScenarioGraphNic & {
  portSecurityEnabled?: boolean;
  allowedAddressPairs?: string[];
};

export type EcsTemplateNode = Omit<RuntimeEcsTemplateNode, 'nics'> & {
  nics?: ScenarioGraphNic[];
};

export type TemplateNode = Exclude<RuntimeTemplateNode, RuntimeEcsTemplateNode> | EcsTemplateNode;

export function resolveSecurityGroupRulesMode(nic: ScenarioGraphNic): SecurityGroupRulesMode {
  return nic.securityGroupRulesMode ?? (nic.securityGroupRules.length > 0 ? 'custom' : 'default');
}

export function getEffectiveSecurityGroupRules(nic: ScenarioGraphNic): ScenarioGraphSecurityGroupRule[] {
  return resolveSecurityGroupRulesMode(nic) === 'default'
    ? getPlatformDefaultSecurityGroupRules(nic.id)
    : nic.securityGroupRules;
}

export type DnatExternalPortUsage = {
  switchId: string;
  switchLabel: string;
  mappingKey: string;
  mappingIndex: number;
  externalPort: number;
};

export type DnatExternalPortConflict = {
  externalPort: number;
  usages: DnatExternalPortUsage[];
};

export function findDuplicateDnatExternalPorts(nodes: readonly TemplateNode[]): DnatExternalPortConflict[] {
  const usagesByPort = new Map<number, DnatExternalPortUsage[]>();
  for (const node of nodes) {
    if (node.kind !== 'switch') continue;
    (node.nat?.dnatMappings ?? []).forEach((mapping, index) => {
      if (!Number.isInteger(mapping.externalPort) || mapping.externalPort < 1 || mapping.externalPort > 65535) return;
      const usages = usagesByPort.get(mapping.externalPort) ?? [];
      usages.push({
        switchId: node.id,
        switchLabel: node.label,
        mappingKey: mapping.key,
        mappingIndex: index,
        externalPort: mapping.externalPort,
      });
      usagesByPort.set(mapping.externalPort, usages);
    });
  }
  return [...usagesByPort.entries()]
    .filter(([, usages]) => usages.length > 1)
    .map(([externalPort, usages]) => ({ externalPort, usages }));
}
