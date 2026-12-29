import { nextAvailableGraphId } from '@aliyun-cyber-range/scenario-runtime';
import type { CloudProvider } from '@/lib/admin-types';
import { resolvePreferredInstanceTypes } from '@/lib/instance-type-catalog';
import type {
  EcsTemplateNode,
  ScenarioGraphEdge,
  SwitchTemplateNode,
  TemplateNode,
} from '@/lib/scenario-graph';

export function parseIpv4ToNumber(value: string) {
  const octets = value.split('.').map((item) => Number(item));

  if (octets.length !== 4 || octets.some((item) => !Number.isInteger(item) || item < 0 || item > 255)) {
    return null;
  }

  return (((octets[0]! << 24) >>> 0) + ((octets[1]! << 16) >>> 0) + ((octets[2]! << 8) >>> 0) + (octets[3] ?? 0)) >>> 0;
}

export function isIpv4InCidr(ip: string, cidr: string) {
  const [networkIp = '', prefixText = ''] = cidr.split('/');
  const ipNumber = parseIpv4ToNumber(ip);
  const networkNumber = parseIpv4ToNumber(networkIp);
  const prefix = Number(prefixText);

  if (ipNumber === null || networkNumber === null || !Number.isInteger(prefix) || prefix < 0 || prefix > 32) {
    return false;
  }

  const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
  return (ipNumber & mask) === (networkNumber & mask);
}

export function isCompleteIpv4(value: string) {
  return parseIpv4ToNumber(value) !== null;
}

export function readDefaultNodeLabel(kind: TemplateNode['kind'], ordinal: number) {
  if (kind === 'router') {
    return 'Router';
  }

  if (kind === 'switch') {
    return `交换机 ${ordinal}`;
  }

  if (kind === 'container') {
    return `容器 ${ordinal}`;
  }

  return `ECS ${ordinal}`;
}

export function createNodePosition(kind: TemplateNode['kind'], ordinal: number) {
  const slot = Math.max(ordinal - 1, 0);
  if (kind === 'router') {
    return { x: 120, y: 180 + slot * 136 };
  }
  if (kind === 'switch') {
    return { x: 360, y: 156 + slot * 150 };
  }
  return {
    x: 620,
    y: 156 + slot * 136,
  };
}

export function createDefaultSwitchNode(
  id: string,
  label: string,
  zoneKey: string,
  cidr: string,
  ordinal: number,
): SwitchTemplateNode {
  return {
    id,
    kind: 'switch',
    label,
    position: createNodePosition('switch', ordinal),
    zoneKey,
    cidr,
    purpose: 'business-zone',
    description: '',
    aclRules: [],
    nat: {
      snatEnabled: false,
      dnatMappings: [],
    },
  };
}

export function createDefaultEcsNode(
  id: string,
  label: string,
  zoneKey: string,
  privateIp: string,
  exposePublic: boolean,
  ordinal: number,
  provider: CloudProvider = 'alibaba_cloud',
): EcsTemplateNode {
  const preferredInstanceTypes = provider === 'alibaba_cloud' ? resolvePreferredInstanceTypes(2, 2) : [];

  return {
    id,
    kind: 'ecs',
    label,
    position: createNodePosition('ecs', ordinal),
    instanceName: label,
    hostName: `ecs-${ordinal}`,
    zoneKey,
    role: 'host',
    privateIp,
    customPassword: '',
    exposePublic,
    image: '',
    imageName: '',
    imageId: '',
    cpu: 2,
    memory: 2,
    description: '',
    bootPriority: 1,
    bootWaitSeconds: 0,
    dnatMappings: [],
    networkInterfaces: [{ zoneKey, privateIp }],
    portGroups: [],
    nics: [
      {
        id: `${id}-nic-1`,
        switchId: '',
        privateIp,
        secondaryIps: [],
        securityGroupRules: [],
      },
    ],
    initScript: '',
    imageStrategy: {
      mode: 'fixed',
    },
    instanceType: preferredInstanceTypes[0],
    instanceTypeStrategy: preferredInstanceTypes.length > 0
      ? {
          mode: 'prefer-list',
          preferredInstanceTypes: [...preferredInstanceTypes],
        }
      : {
          mode: 'auto',
          preferredInstanceTypes: [],
        },
  };
}

export function syncHostNicsWithLinkedSwitch(
  hostNode: EcsTemplateNode,
  switchNode: SwitchTemplateNode,
): EcsTemplateNode {
  const existingNics = hostNode.nics && hostNode.nics.length > 0
    ? hostNode.nics
    : [
        {
          id: `${hostNode.id}-nic-1`,
          switchId: '',
          privateIp: '',
          secondaryIps: [],
          securityGroupRules: [],
        },
      ];

  if (existingNics.some((nic) => nic.switchId === switchNode.id)) {
    return existingNics[0]?.switchId === switchNode.id && hostNode.zoneKey !== switchNode.zoneKey
      ? {
          ...hostNode,
          zoneKey: switchNode.zoneKey,
        }
      : hostNode;
  }

  const emptyNicIndex = existingNics.findIndex((nic) => !nic.switchId);

  if (emptyNicIndex >= 0) {
    return {
      ...hostNode,
      ...(emptyNicIndex === 0 ? { zoneKey: switchNode.zoneKey } : {}),
      nics: existingNics.map((nic, index) =>
        index === emptyNicIndex
          ? {
              ...nic,
              switchId: switchNode.id,
            }
          : nic,
      ),
    };
  }

  return {
    ...hostNode,
    nics: [
      ...existingNics,
      {
        id: nextAvailableGraphId(`${hostNode.id}-nic`, existingNics.map((nic) => nic.id)),
        switchId: switchNode.id,
        privateIp: '',
        secondaryIps: [],
        securityGroupRules: [],
      },
    ],
  };
}

export function cleanupNodeReferencesAfterDeletion(nodes: TemplateNode[], deletedNode: TemplateNode) {
  return nodes.map((node) => {
    if (deletedNode.kind === 'switch' && node.kind === 'ecs') {
      return {
        ...node,
        nics: (node.nics ?? []).map((nic) =>
          nic.switchId === deletedNode.id
            ? {
                ...nic,
                switchId: '',
              }
            : nic,
        ),
      } satisfies TemplateNode;
    }

    if (deletedNode.kind === 'switch' && node.kind === 'container') {
      return node.switchId === deletedNode.id
        ? ({
            ...node,
            switchId: undefined,
          } satisfies TemplateNode)
        : node;
    }

    if ((deletedNode.kind === 'ecs' || deletedNode.kind === 'container') && node.kind === 'switch') {
      return {
        ...node,
        nat: {
          snatEnabled: node.nat?.snatEnabled ?? false,
          dnatMappings: (node.nat?.dnatMappings ?? []).filter((mapping) => mapping.targetHostId !== deletedNode.id),
        },
      } satisfies TemplateNode;
    }

    return node;
  });
}

export function cleanupEdgeReferencesAfterDeletion(
  nodes: TemplateNode[],
  deletedEdge: ScenarioGraphEdge,
) {
  const sourceNode = nodes.find((node) => node.id === deletedEdge.fromNodeId) ?? null;
  const targetNode = nodes.find((node) => node.id === deletedEdge.toNodeId) ?? null;

  const switchNode =
    sourceNode?.kind === 'switch'
      ? sourceNode
      : targetNode?.kind === 'switch'
        ? targetNode
        : null;
  const hostNode =
    sourceNode?.kind === 'ecs'
      ? sourceNode
      : targetNode?.kind === 'ecs'
        ? targetNode
        : null;
  const containerNode =
    sourceNode?.kind === 'container'
      ? sourceNode
      : targetNode?.kind === 'container'
        ? targetNode
        : null;

  if (!switchNode || (!hostNode && !containerNode)) {
    return nodes;
  }

  return nodes.map((node) => {
    if (hostNode && node.id === hostNode.id && node.kind === 'ecs') {
      return {
        ...node,
        nics: (node.nics ?? []).map((nic) =>
          nic.switchId === switchNode.id
            ? {
                ...nic,
                switchId: '',
              }
            : nic,
        ),
      };
    }
    if (containerNode && node.id === containerNode.id && node.kind === 'container' && node.switchId === switchNode.id) {
      return {
        ...node,
        switchId: undefined,
      };
    }
    return node;
  });
}
