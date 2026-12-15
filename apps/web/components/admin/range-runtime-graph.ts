import { normalizeTopologyNodeIcon, topologyRegionFields } from '@aliyun-cyber-range/scenario-runtime';
import { readHostDns } from '@/lib/host-dns';
import { isTemplateNodeKind, type ContainerTemplateNode, type EcsTemplateNode, type ScenarioGraphDraft, type TemplateNode } from '@/lib/scenario-graph';
import { readTopologyViewport, writeTopologyViewport } from './template-editor/topology-flow-adapter';
import type { TopologyViewport } from './template-editor/topology-flow-types';

type DraftTopologyGraph = ScenarioGraphDraft & { viewport?: TopologyViewport };
export const INSTANCE_TOPOLOGY_SCHEMA_VERSION = '2.0.0';

export function readNodeLabel(node: Record<string, unknown>) {
  if (typeof node.label === 'string' && node.label.trim()) {
    return node.label.trim();
  }

  const data = node.data;

  if (data && typeof data === 'object') {
    const label = (data as Record<string, unknown>).label;
    if (typeof label === 'string' && label.trim()) {
      return label.trim();
    }
  }

  return typeof node.id === 'string' ? node.id : 'unknown-node';
}

function normalizeTopologyNode(value: Record<string, unknown>): TemplateNode | null {
  if (typeof value.id !== 'string' || !isTemplateNodeKind(value.kind)) {
    return null;
  }

  const position =
    value.position && typeof value.position === 'object'
      ? {
          x: typeof (value.position as Record<string, unknown>).x === 'number' ? ((value.position as Record<string, unknown>).x as number) : 0,
          y: typeof (value.position as Record<string, unknown>).y === 'number' ? ((value.position as Record<string, unknown>).y as number) : 0,
        }
      : undefined;

  const icon = normalizeTopologyNodeIcon(value.icon);

  if (value.kind === 'router') {
    return {
      id: value.id,
      kind: 'router',
      label: readNodeLabel(value),
      position,
      ...(icon ? { icon } : {}),
      description: typeof value.description === 'string' ? value.description : '',
      routeRole: typeof value.routeRole === 'string' ? value.routeRole : 'root',
      egressType: typeof value.egressType === 'string' ? value.egressType : 'internet',
      bindEip: typeof value.bindEip === 'boolean' ? value.bindEip : false,
    };
  }

  if (value.kind === 'switch') {
    return {
      id: value.id,
      kind: 'switch',
      label: readNodeLabel(value),
      position,
      ...(icon ? { icon } : {}),
      zoneKey: typeof value.zoneKey === 'string' ? value.zoneKey : value.id,
      cidr: typeof value.cidr === 'string' ? value.cidr : '10.0.0.0/24',
      purpose: typeof value.purpose === 'string' ? value.purpose : 'business-zone',
      description: typeof value.description === 'string' ? value.description : '',
      aclRules: Array.isArray(value.aclRules) ? (value.aclRules as any[]) : [],
      nat:
        value.nat && typeof value.nat === 'object'
          ? {
              snatEnabled: typeof (value.nat as Record<string, unknown>).snatEnabled === 'boolean'
                ? ((value.nat as Record<string, unknown>).snatEnabled as boolean)
                : false,
              dnatMappings: Array.isArray((value.nat as Record<string, unknown>).dnatMappings)
                ? (((value.nat as Record<string, unknown>).dnatMappings as unknown[]) as any[])
                : [],
            }
          : {
              snatEnabled: false,
              dnatMappings: [],
            },
    };
  }

  if (value.kind === 'container') {
    const diskQuota =
      typeof value.diskQuotaGb === 'number'
        ? value.diskQuotaGb
        : typeof value.storageQuotaGb === 'number'
          ? value.storageQuotaGb
          : undefined;
    return {
      id: value.id,
      kind: 'container',
      label: readNodeLabel(value),
      position,
      ...(icon ? { icon } : {}),
      image:
        typeof value.image === 'string'
          ? value.image
          : typeof value.imageRef === 'string'
            ? value.imageRef
            : '',
      ports: Array.isArray(value.ports) ? (value.ports as ContainerTemplateNode['ports']) : [],
      env:
        value.env && typeof value.env === 'object' && !Array.isArray(value.env)
          ? (value.env as Record<string, string>)
          : undefined,
      cpuLimit: typeof value.cpuLimit === 'number' ? value.cpuLimit : undefined,
      memoryLimitMb: typeof value.memoryLimitMb === 'number' ? value.memoryLimitMb : undefined,
      diskQuotaGb: diskQuota,
      switchId: typeof value.switchId === 'string' ? value.switchId : undefined,
      zoneKey: typeof value.zoneKey === 'string' ? value.zoneKey : 'core',
      fixedIp:
        typeof value.fixedIp === 'string'
          ? value.fixedIp
          : typeof value.privateIp === 'string'
            ? value.privateIp
            : '',
      privileged: typeof value.privileged === 'boolean' ? value.privileged : undefined,
      command: Array.isArray(value.command) ? (value.command as string[]) : undefined,
      entrypoint: Array.isArray(value.entrypoint) ? (value.entrypoint as string[]) : undefined,
      securityGroupRules: Array.isArray(value.securityGroupRules)
        ? (value.securityGroupRules as ContainerTemplateNode['securityGroupRules'])
        : undefined,
      publicAccess:
        value.publicAccess && typeof value.publicAccess === 'object'
          ? (value.publicAccess as ContainerTemplateNode['publicAccess'])
          : undefined,
      description: typeof value.description === 'string' ? value.description : undefined,
    } as ContainerTemplateNode;
  }

  const imageName =
    typeof value.imageName === 'string'
      ? value.imageName
      : typeof value.image === 'string'
        ? value.image
        : typeof value.imageId === 'string'
          ? value.imageId
          : '';
  const imageId = typeof value.imageId === 'string' ? value.imageId : imageName;
  const defaultPrivateIp = typeof value.privateIp === 'string' ? value.privateIp : '';
  const normalizedNics = Array.isArray(value.nics)
    ? ((value.nics as unknown[]) as any[])
    : defaultPrivateIp
      ? [
          {
            id: `${value.id}-nic-1`,
            switchId: '',
            privateIp: defaultPrivateIp,
            secondaryIps: [],
            securityGroupRules: [],
          },
        ]
      : [];

  return {
    id: value.id,
    kind: 'ecs',
    label: readNodeLabel(value),
    position,
    ...(icon ? { icon } : {}),
    zoneKey: typeof value.zoneKey === 'string' ? value.zoneKey : '',
    role: typeof value.role === 'string' ? value.role : 'host',
    privateIp: defaultPrivateIp,
    customPassword: typeof value.customPassword === 'string' ? value.customPassword : undefined,
    exposePublic: typeof value.exposePublic === 'boolean' ? value.exposePublic : false,
    image: imageName,
    platformImageAssetId: typeof value.platformImageAssetId === 'string' ? value.platformImageAssetId : undefined,
    instanceName: typeof value.instanceName === 'string' ? value.instanceName : readNodeLabel(value),
    hostName: typeof value.hostName === 'string' ? value.hostName : '',
    imageName,
    imageId,
    cpu: typeof value.cpu === 'number' ? value.cpu : 1,
    memory: typeof value.memory === 'number' ? value.memory : 2,
    instanceType: typeof value.instanceType === 'string' ? value.instanceType : undefined,
    description: typeof value.description === 'string' ? value.description : '',
    bootPriority: typeof value.bootPriority === 'number' ? value.bootPriority : 1,
    bootWaitSeconds: typeof value.bootWaitSeconds === 'number' ? value.bootWaitSeconds : 0,
    dnatMappings: Array.isArray(value.dnatMappings) ? ((value.dnatMappings as unknown[]) as any[]) : [],
    networkInterfaces: Array.isArray(value.networkInterfaces) ? ((value.networkInterfaces as unknown[]) as any[]) : [],
    portGroups: Array.isArray(value.portGroups) ? ((value.portGroups as unknown[]) as any[]) : [],
    nics: normalizedNics,
    initScript: typeof value.initScript === 'string' ? value.initScript : '',
    dns: readHostDns(value.dns),
    imageStrategy:
      value.imageStrategy && typeof value.imageStrategy === 'object'
        ? ((value.imageStrategy as Record<string, unknown>) as any)
        : {
            mode: 'fixed',
            imageId,
          },
    instanceTypeStrategy:
      value.instanceTypeStrategy && typeof value.instanceTypeStrategy === 'object'
        ? ((value.instanceTypeStrategy as Record<string, unknown>) as any)
        : {
            mode: 'auto',
            preferredInstanceTypes: [],
          },
    ...(typeof value.account === 'string' ? { account: value.account } : {}),
    ...(typeof value.password === 'string' ? { password: value.password } : {}),
  } as EcsTemplateNode;
}

export function readTopologyGraphDraft(graph: Record<string, unknown> | null | undefined): DraftTopologyGraph | null {
  if (!graph || typeof graph !== 'object') {
    return null;
  }

  const nodes = Array.isArray(graph.nodes)
    ? (graph.nodes as Array<Record<string, unknown>>).flatMap((node) => {
        if (!node || typeof node !== 'object') {
          return [];
        }

        const normalized = normalizeTopologyNode(node);
        return normalized ? [normalized] : [];
      })
    : [];

  const edges = Array.isArray(graph.edges)
    ? (graph.edges as Array<Record<string, unknown>>).flatMap((edge) => {
        if (
          typeof edge.id === 'string' &&
          typeof edge.fromNodeId === 'string' &&
          typeof edge.toNodeId === 'string'
        ) {
          return [
            {
              id: edge.id,
              fromNodeId: edge.fromNodeId,
              toNodeId: edge.toNodeId,
              relationType: 'manual' as const,
              label: typeof edge.label === 'string' ? edge.label : undefined,
            },
          ];
        }

        return [];
      })
    : [];

  return writeTopologyViewport({
    schemaVersion: typeof graph.schemaVersion === 'string' ? graph.schemaVersion : INSTANCE_TOPOLOGY_SCHEMA_VERSION,
    nodes,
    edges,
    ...topologyRegionFields(graph.regions),
  }, readTopologyViewport(graph.viewport));
}
