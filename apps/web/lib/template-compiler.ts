import { resolveUniqueDnatEntryHost } from '../../../packages/scenario-runtime/src/scenario-graph';

import type { RangeTemplateCompiledSpec, RangeTemplateTopologySpec } from './admin-types';
import type { ContainerTemplateNode, EcsTemplateNode, SwitchTemplateNode, TemplateNode } from './scenario-graph';

type CompileTopologyGraphInput = {
  topologySpec?: RangeTemplateTopologySpec | null;
  nodes: TemplateNode[];
  cloudProvider?: 'alibaba_cloud' | 'tencent_cloud' | 'openstack';
};

type GraphNode = Extract<TemplateNode, { kind: 'router' | 'switch' | 'ecs' | 'container' }>;

function assertNever(value: never, message: string): never {
  throw new Error(message);
}

export function compileTopologyGraph(input: CompileTopologyGraphInput): RangeTemplateCompiledSpec {
  const graphNodes: GraphNode[] = input.nodes.map((node) => {
    const kind = (node as { kind?: unknown }).kind;

    if (kind !== 'router' && kind !== 'switch' && kind !== 'ecs' && kind !== 'container') {
      throw new Error(`Unsupported template node kind: ${String(kind)}`);
    }

    return node as GraphNode;
  });
  const entryResolution = resolveUniqueDnatEntryHost(graphNodes);
  const publicEntryHostId =
    entryResolution.kind === 'single'
      ? entryResolution.targetHostId
      : entryResolution.kind === 'multiple'
        ? entryResolution.targetHostIds[0]!
        : graphNodes.find((node) => node.kind === 'ecs' || node.kind === 'container')?.id ?? '';

  return {
    schemaVersion: '1.0.0',
    resources: [
      ...graphNodes.map((node) => ({
        id: node.id,
        type: node.kind === 'ecs' ? 'host' : node.kind,
        provider: input.cloudProvider ?? 'alibaba_cloud',
        config: compileNodeConfig(node, graphNodes),
      })),
      ...buildDerivedNatResources(graphNodes, input.cloudProvider ?? 'alibaba_cloud'),
    ],
    ...(input.topologySpec
      ? {
          topology: {
            vpcCidr: input.topologySpec.vpcCidr,
            publicEntryHostKey: publicEntryHostId,
            networkZoneKeys: input.topologySpec.networkZones.map((zone) => zone.key),
            hostKeys: input.topologySpec.hosts.map((host) => host.key),
          },
        }
      : {}),
  };
}

function resolveHostPlacement(node: EcsTemplateNode, graphNodes: GraphNode[]) {
  const switchById = new Map(
    graphNodes
      .filter((graphNode): graphNode is SwitchTemplateNode => graphNode.kind === 'switch')
      .map((switchNode) => [switchNode.id, switchNode]),
  );
  const primaryNic = node.nics?.[0];
  const resolvedSwitch = primaryNic?.switchId ? switchById.get(primaryNic.switchId) ?? null : null;

  return {
    zoneKey: resolvedSwitch?.zoneKey ?? primaryNic?.zoneKey ?? node.zoneKey,
    privateIp: primaryNic?.privateIp?.trim() ? primaryNic.privateIp : node.privateIp,
  };
}

function compileNodeConfig(
  node: GraphNode,
  graphNodes: GraphNode[],
): Record<string, unknown> {
  switch (node.kind) {
    case 'ecs': {
      const placement = resolveHostPlacement(node, graphNodes);

      return {
        label: node.label,
        zoneKey: placement.zoneKey,
        role: node.role,
        privateIp: placement.privateIp,
        exposePublic: graphNodes.some((candidate) => candidate.kind === 'switch' && candidate.nat?.dnatMappings?.some((mapping) => mapping.targetHostId === node.id)),
        image: node.image,
        platformImageAssetId: node.platformImageAssetId,
        instanceName: node.instanceName,
        hostName: node.hostName,
        imageName: node.imageName,
        imageId: node.imageId,
        cpu: node.cpu,
        memory: node.memory,
        instanceType: node.instanceType,
        description: node.description,
        bootPriority: node.bootPriority,
        bootWaitSeconds: node.bootWaitSeconds,
        dnatMappings: node.dnatMappings,
        networkInterfaces: node.networkInterfaces,
        portGroups: node.portGroups,
        nics: node.nics,
        initScript: node.initScript,
        ...(node.dns ? { dns: node.dns } : {}),
        imageStrategy: node.imageStrategy,
        instanceTypeStrategy: node.instanceTypeStrategy,
      };
    }
    case 'switch':
      return {
        label: node.label,
        zoneKey: node.zoneKey,
        cidr: node.cidr,
        purpose: node.purpose,
        description: node.description,
        aclRules: node.aclRules,
        nat: node.nat,
      };
    case 'router':
      return {
        label: node.label,
        description: node.description,
      };
    case 'container': {
      const switchById = new Map(
        graphNodes
          .filter((graphNode): graphNode is SwitchTemplateNode => graphNode.kind === 'switch')
          .map((switchNode) => [switchNode.id, switchNode]),
      );
      const resolvedSwitch = node.switchId ? switchById.get(node.switchId) ?? null : null;
      return {
        label: node.label,
        image: node.image,
        zoneKey: resolvedSwitch?.zoneKey ?? node.zoneKey,
        switchId: node.switchId,
        fixedIp: node.fixedIp,
        ports: node.ports ?? [],
        env: node.env ?? {},
        cpuLimit: node.cpuLimit,
        memoryLimitMb: node.memoryLimitMb,
        storageQuotaGb: node.diskQuotaGb,
        diskQuotaGb: node.diskQuotaGb,
        privileged: Boolean(node.privileged),
        capabilitiesAdd: node.capabilitiesAdd ?? [],
        ...(node.command?.length ? { command: node.command } : {}),
        ...(node.entrypoint?.length ? { entrypoint: node.entrypoint } : {}),
        ...(node.securityGroupRules?.length ? { securityGroupRules: node.securityGroupRules } : {}),
        publicAccess: node.publicAccess ?? { mode: 'none' },
        description: node.description,
      };
    }
    default:
      return assertNever(node, `Unsupported template node kind: ${String((node as { kind?: unknown }).kind)}`);
  }
}

function buildDerivedNatResources(nodes: GraphNode[], provider: 'alibaba_cloud' | 'tencent_cloud' | 'openstack') {
  const natEnabledSwitches = nodes.filter((node): node is SwitchTemplateNode => {
    if (node.kind !== 'switch') {
      return false;
    }

    return Boolean(node.nat?.snatEnabled) || (node.nat?.dnatMappings?.length ?? 0) > 0;
  });

  const snatEnabled = natEnabledSwitches.some((node) => Boolean(node.nat?.snatEnabled));
  const dnatEnabled = natEnabledSwitches.some((node) => (node.nat?.dnatMappings?.length ?? 0) > 0);
  const sharedNatSwitch = natEnabledSwitches[0];
  const sharedNatGatewayKey = 'nat-shared';
  const sharedSnatEipKey = 'eip-snat-shared';
  const sharedDnatEipKey = 'eip-dnat-shared';

  const natInfrastructureResources = sharedNatSwitch
    ? [
        {
      id: sharedNatGatewayKey,
      type: 'nat_gateway' as const,
      provider,
      config: {
        label: '共享 NAT',
        zoneKey: sharedNatSwitch.zoneKey,
        snatEnabled,
      },
        },
        ...(snatEnabled
          ? [
              {
                id: sharedSnatEipKey,
                type: 'eip' as const,
                provider,
                config: {
                  label: '共享 SNAT EIP',
                  bindTargetType: 'nat_gateway' as const,
                  bindTargetKey: sharedNatGatewayKey,
                  bandwidthMbps: 30,
                },
              },
            ]
          : []),
        ...(dnatEnabled
          ? [
              {
                id: sharedDnatEipKey,
                type: 'eip' as const,
                provider,
                config: {
                  label: '共享 DNAT EIP',
                  bindTargetType: 'nat_gateway' as const,
                  bindTargetKey: sharedNatGatewayKey,
                  bandwidthMbps: 30,
                },
              },
            ]
          : []),
      ]
    : [];

  const snatResources = nodes.flatMap((node) => {
    if (node.kind !== 'switch' || !node.nat?.snatEnabled) {
      return [];
    }

    return [
      {
        id: `${node.id}-snat-1`,
        type: 'snat_entry' as const,
        provider,
        config: {
          label: `${node.label} SNAT`,
          natGatewayKey: sharedNatGatewayKey,
          sourceZoneKey: node.zoneKey,
          eipKey: sharedSnatEipKey,
        },
      },
    ];
  });

  const dnatResources = nodes.flatMap((node) => {
    if (node.kind !== 'switch') {
      return [];
    }

    return (node.nat?.dnatMappings ?? []).map((mapping, index) => ({
      id: `${mapping.targetHostId}-dnat-${index + 1}`,
      type: 'dnat_entry' as const,
      provider,
      config: {
        label: mapping.key,
        natGatewayKey: sharedNatGatewayKey,
        eipKey: sharedDnatEipKey,
        backendHostKey: mapping.targetHostId,
        backendPrivateIp:
          nodes.find((host): host is EcsTemplateNode => host.id === mapping.targetHostId && host.kind === 'ecs')?.nics?.find((nic) => nic.switchId === node.id)?.privateIp
          ?? nodes.find((ctr): ctr is ContainerTemplateNode => ctr.id === mapping.targetHostId && ctr.kind === 'container')?.fixedIp,
        backendZoneKey: node.zoneKey,
        externalPort: mapping.externalPort,
        internalPort: mapping.internalPort,
        protocol: mapping.protocol,
      },
    }));
  });

  return [...natInfrastructureResources, ...snatResources, ...dnatResources];
}
