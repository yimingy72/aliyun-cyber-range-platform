'use client';

import './topology-workbench.css';
import { AdminNotice, type AdminNoticeTone } from '../shared/admin-notice';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import dynamic from 'next/dynamic';
import { AdminRouteLink, useAdminRouter } from '../shared/admin-route-link';
import { ReadAdminRouteQuery, useAdminPageIsVisible, type AdminRouteQuery } from '../admin-page-cache';
import { AdminRoutePlaceholder } from '../shared/content-activity';
import { useUnsavedChanges } from '../use-unsaved-changes';
import { WorkbenchResourceContext, workbenchReturnHref } from '../shared/workbench-resource-context';
import {
  nextAvailableGraphId,
  defaultSwitchCidr as readDefaultSwitchCidr,
  type TemplateAuthoringMetadata,
  validateAliyunEcsPassword,
} from '@aliyun-cyber-range/scenario-runtime';

import { normalizeTopologyNodeIcon, readTopologyRegions, topologyRegionFields, type TopologyRegion } from '@aliyun-cyber-range/scenario-runtime';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';

import {
  AdminApiError,
  createRangeTemplate,
  fetchOpenStackContainerImages,
  fetchOpenStackFlavors,
  fetchRangeTemplateById,
  fetchInstanceTypeAvailability,
  fetchPlatformImages,
  shareRangeTemplate,
  validateAndSaveRangeTemplate,
} from '../../../lib/admin-api';
import { useAdminScreenCache } from '../../../lib/admin-screen-cache';
import { readAdminSession } from '../../../lib/admin-auth-storage';
import { instanceTypeLookupError, tencentImageError, verifiedTencentInstanceTypes } from '@/lib/cloud-execution-policy';
import { readCloudWorkspaceSelection, workspaceStorageKey } from '../../../lib/cloud-workspace-selection';
import { useCloudWorkspace } from '../cloud-workspace-provider';
import type {
  InstanceTypeAvailabilitySnapshot,
  OpenStackContainerImage,
  OpenStackDiscoveryPayload,
  PlatformImageAsset,
  RangeTemplate,
} from '../../../lib/admin-types';
import { resolvePreferredInstanceTypes } from '../../../lib/instance-type-catalog';
import {
  findDuplicateDnatExternalPorts,
  isTemplateNodeKind as isPhaseOneNodeKindTypeGuard,
} from '../../../lib/scenario-graph';
import { nextAvailableSwitchCidr, normalizeManualEdgePair, reconcileHostNicConnections, validateManualEdge } from '../../../lib/scenario-graph-linking';
import { hostDnsErrors, readHostDns } from '../../../lib/host-dns';
import type {
  ContainerTemplateNode,
  EcsTemplateNode,
  ScenarioGraphDraft,
  ScenarioGraphEdge,
  SwitchTemplateNode,
  TemplateNode,
  TemplateNodeImageStrategy,
} from '../../../lib/scenario-graph';
import { buildTemplateImageOsHints, buildTopologyDraftPayload } from '../../../lib/topology-draft-payload';
import { useAdminSession } from '../use-admin-session';
import { canUseRangePermission } from '@/lib/admin-modules';
import { readTopologyViewport, writeTopologyViewport } from './topology-flow-adapter';
import {
  createTopologyHistory,
  pushTopologySnapshot,
  readTopologyGraphSignature,
  redoTopology,
  undoTopology,
  type TopologyHistory,
} from './topology-flow-history';
import { layoutTopology, type TopologyLayoutSize } from './topology-flow-layout';
import { NodePropertyTrigger, useNodePropertyPanel } from './topology-property-panel-shell';
import { clearTopologyObjects, hasSameTopologySelection } from './topology-flow-types';
import type {
  TopologySelection,
  TopologySnapshot,
  TopologyViewport,
} from './topology-flow-types';

type TemplateEditorScreenProps = {
  templateId?: string;
  apiBaseUrl?: string;
  template?: RangeTemplate;
};

type DraftTopologyGraph = ScenarioGraphDraft & { viewport?: TopologyViewport };
export type TemplateEdge = ScenarioGraphEdge;
type TemplateEditorEcsNode = EcsTemplateNode & { platformImageAssetId?: string };
const SCENARIO_GRAPH_SCHEMA_VERSION = '2.0.0';
const TOPOLOGY_CACHE_PREFIX = 'template-editor:topology-cache';
const NEW_TEMPLATE_SESSION_KEY = 'template-editor:new-template';
const TEMPLATE_MODULE_PATH = 'infra/opentofu/modules/alicloud-enterprise-range';

type TopologyCachePayload = {
  topologyGraph: DraftTopologyGraph;
  persistedGraphSignature: string;
};

type NewTemplateSession = {
  draftId?: unknown;
  name?: unknown;
  description?: unknown;
};

type NewTemplateDraft = RangeTemplate & {
  draftId: string;
};


function TemplatePropertyPanelPlaceholder() {
  return (
    <aside className="template-editor-panel template-property-panel">
      <div className="admin-section-header template-property-panel-header">
        <h2>属性面板</h2>
      </div>

      <div className="template-property-shell">
        <div className="template-property-placeholder">
          <strong>选择节点后配置</strong>
        </div>
      </div>
    </aside>
  );
}

const TemplatePropertyPanel = dynamic(
  () => import('./template-property-panel').then(({ TemplatePropertyPanel: Component }) => Component),
  {
    ssr: false,
    loading: TemplatePropertyPanelPlaceholder,
  },
);

function TopologyFlowCanvasPlaceholder() {
  return (
    <div className="topology-canvas-shell flex min-h-[24rem] items-center justify-center">
      <AdminRoutePlaceholder label="正在加载拓扑画布" />
    </div>
  );
}

const TopologyFlowCanvas = dynamic(
  () => import('./topology-flow-canvas').then(({ TopologyFlowCanvas: Component }) => Component),
  {
    ssr: false,
    loading: TopologyFlowCanvasPlaceholder,
  },
);

function applyEconomyInstanceType(
  node: Pick<EcsTemplateNode, 'cpu' | 'memory' | 'instanceType' | 'instanceTypeStrategy'>,
  options?: { preserveExisting?: boolean; provider?: 'alibaba_cloud' | 'tencent_cloud' | 'openstack' },
): Pick<EcsTemplateNode, 'instanceType' | 'instanceTypeStrategy'> {
  if (options?.provider && options.provider !== 'alibaba_cloud') {
    const configured = readConfiguredInstanceType(node.instanceTypeStrategy.instanceType) ?? readConfiguredInstanceType(node.instanceType);
    return options.preserveExisting && configured && !configured.startsWith('ecs.')
      ? { instanceType: configured, instanceTypeStrategy: { mode: 'fixed', instanceType: configured } }
      : { instanceType: undefined, instanceTypeStrategy: { mode: 'auto', preferredInstanceTypes: [] } };
  }
  const preferredInstanceTypes = resolvePreferredInstanceTypes(node.cpu, node.memory);
  const instanceType = preferredInstanceTypes[0];
  const configuredInstanceType =
    readConfiguredInstanceType(node.instanceTypeStrategy.instanceType) ?? readConfiguredInstanceType(node.instanceType);

  if (!instanceType) {
    if (options?.preserveExisting && configuredInstanceType) {
      return {
        instanceType: configuredInstanceType,
        instanceTypeStrategy: {
          mode: 'fixed',
          instanceType: configuredInstanceType,
        },
      };
    }

    return {
      instanceType: undefined,
      instanceTypeStrategy: {
        mode: 'auto',
        preferredInstanceTypes: [],
      },
    };
  }

  if (
    options?.preserveExisting &&
    node.instanceTypeStrategy.mode === 'fixed' &&
    configuredInstanceType
  ) {
    return {
      instanceType: configuredInstanceType,
      instanceTypeStrategy: {
        mode: 'fixed',
        instanceType: configuredInstanceType,
      },
    };
  }

  return {
    instanceType,
    instanceTypeStrategy: {
      mode: 'prefer-list',
      preferredInstanceTypes: [...preferredInstanceTypes],
    },
  };
}

function readConfiguredInstanceType(value: unknown) {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

function readTopologyCacheKey(template: RangeTemplate | null | undefined, fallbackTemplateId?: string) {
  const draftId =
    template?.id === 'new' && typeof (template as Partial<NewTemplateDraft>).draftId === 'string'
      ? (template as NewTemplateDraft).draftId
      : null;
  const resolvedTemplateId = draftId
    ? `new:${draftId}`
    : template?.id ?? fallbackTemplateId ?? null;
  const revision = template?.revision ?? null;

  if (!resolvedTemplateId || revision === null) {
    return null;
  }

  return workspaceStorageKey(`${TOPOLOGY_CACHE_PREFIX}:${resolvedTemplateId}:${revision}`);
}

function readTopologyGraphFromCache(
  cacheKey: string | null,
  currentPersistedGraphSignature: string,
): DraftTopologyGraph | null {
  if (!cacheKey || typeof window === 'undefined' || typeof window.localStorage?.getItem !== 'function') {
    return null;
  }

  try {
    const rawValue = window.localStorage.getItem(cacheKey);

    if (!rawValue) {
      return null;
    }

    const parsedValue = JSON.parse(rawValue) as
      | TopologyCachePayload
      | Partial<DraftTopologyGraph>
      | null;

    if (!parsedValue || typeof parsedValue !== 'object') {
      return null;
    }

    if ('topologyGraph' in parsedValue) {
      const topologyGraph =
        parsedValue.topologyGraph && typeof parsedValue.topologyGraph === 'object'
          ? (parsedValue.topologyGraph as Partial<DraftTopologyGraph>)
          : null;

      if (
        !topologyGraph ||
        !Array.isArray(topologyGraph.nodes) ||
        !Array.isArray(topologyGraph.edges) ||
        parsedValue.persistedGraphSignature !== currentPersistedGraphSignature
      ) {
        window.localStorage.removeItem(cacheKey);
        return null;
      }

      return {
        schemaVersion:
          typeof topologyGraph.schemaVersion === 'string'
            ? topologyGraph.schemaVersion
            : SCENARIO_GRAPH_SCHEMA_VERSION,
        nodes: topologyGraph.nodes as DraftTopologyGraph['nodes'],
        edges: topologyGraph.edges as DraftTopologyGraph['edges'],
        ...topologyRegionFields(topologyGraph.regions),
        ...(readTopologyViewport(topologyGraph.viewport)
          ? { viewport: readTopologyViewport(topologyGraph.viewport)! }
          : {}),
      };
    }

    // ponytail: invalidate legacy cache payloads after the cache format upgrade so stale local graphs
    // cannot override newer server-side template changes.
    window.localStorage.removeItem(cacheKey);
    return null;
  } catch {
    return null;
  }
}

function writeTopologyGraphToCache(
  cacheKey: string | null,
  topologyGraph: DraftTopologyGraph,
  persistedGraphSignature: string,
) {
  if (!cacheKey || typeof window === 'undefined' || typeof window.localStorage?.setItem !== 'function') {
    return;
  }

  window.localStorage.setItem(
    cacheKey,
    JSON.stringify({
      topologyGraph,
      persistedGraphSignature,
    } satisfies TopologyCachePayload),
  );
}

function removeTopologyGraphCache(cacheKey: string | null) {
  if (!cacheKey || typeof window === 'undefined' || typeof window.localStorage?.removeItem !== 'function') {
    return;
  }

  window.localStorage.removeItem(cacheKey);
}

function readTemplateTopologyGraph(template: RangeTemplate | null) {
  const topologyGraph = template?.topologyGraph;
  return topologyGraph && typeof topologyGraph === 'object' ? topologyGraph : null;
}

function readPersistedTopologyGraphSignature(template: RangeTemplate | null) {
  const topologyGraph = readTemplateTopologyGraph(template);

  // Keep the cache identity compatible with drafts written by earlier editors.
  return JSON.stringify({
    nodes: topologyGraph && Array.isArray((topologyGraph as { nodes?: unknown }).nodes)
      ? readNodesFromRawTopologyGraph(topologyGraph)
      : [],
    edges: topologyGraph && Array.isArray((topologyGraph as { edges?: unknown }).edges)
      ? readEdgesFromRawTopologyGraph(topologyGraph)
      : [],
    ...topologyRegionFields(topologyGraph?.regions),
  });
}

function readResolvedTopologyGraph(template: RangeTemplate | null, fallbackTemplateId?: string) {
  const persistedTopologyGraph = readTemplateTopologyGraph(template);
  const currentPersistedGraphSignature = readPersistedTopologyGraphSignature(template);

  if (template?.canManage === false) return persistedTopologyGraph;

  return (
    readTopologyGraphFromCache(readTopologyCacheKey(template, fallbackTemplateId), currentPersistedGraphSignature) ??
    persistedTopologyGraph
  );
}

function readGraphSignature(nodes: TemplateNode[], edges: TemplateEdge[], regions?: unknown) {
  return readTopologyGraphSignature(nodes, edges, regions);
}

function readNodesFromRawTopologyGraph(topologyGraph: Record<string, unknown>) {
  const rawNodes = (topologyGraph as { nodes?: unknown }).nodes;
  return Array.isArray(rawNodes) ? (rawNodes as TemplateNode[]) : [];
}

function readEdgesFromRawTopologyGraph(topologyGraph: Record<string, unknown>) {
  const rawEdges = (topologyGraph as { edges?: unknown }).edges;
  return Array.isArray(rawEdges) ? (rawEdges as TemplateEdge[]) : [];
}

function readViewportFromTemplate(template: RangeTemplate | null, fallbackTemplateId?: string) {
  const topologyGraph = readResolvedTopologyGraph(template, fallbackTemplateId);

  return topologyGraph && typeof topologyGraph === 'object'
    ? readTopologyViewport((topologyGraph as { viewport?: unknown }).viewport)
    : null;
}

function parseIpv4ToNumber(value: string) {
  const octets = value.split('.').map((item) => Number(item));

  if (octets.length !== 4 || octets.some((item) => !Number.isInteger(item) || item < 0 || item > 255)) {
    return null;
  }

  return (((octets[0]! << 24) >>> 0) + ((octets[1]! << 16) >>> 0) + ((octets[2]! << 8) >>> 0) + (octets[3] ?? 0)) >>> 0;
}

function isIpv4InCidr(ip: string, cidr: string) {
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

function isCompleteIpv4(value: string) {
  return parseIpv4ToNumber(value) !== null;
}

function readStoredPosition(
  value: unknown,
  fallbackPosition: { x: number; y: number },
) {
  if (!value || typeof value !== 'object') {
    return fallbackPosition;
  }

  const candidate = value as { x?: unknown; y?: unknown };

  return {
    x: typeof candidate.x === 'number' ? candidate.x : fallbackPosition.x,
    y: typeof candidate.y === 'number' ? candidate.y : fallbackPosition.y,
  };
}

function readDefaultNodeLabel(kind: TemplateNode['kind'], ordinal: number) {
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

function createNodePosition(kind: TemplateNode['kind'], ordinal: number) {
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

function createDefaultEcsNode(
  id: string,
  label: string,
  zoneKey: string,
  privateIp: string,
  exposePublic: boolean,
  ordinal: number,
  provider: 'alibaba_cloud' | 'tencent_cloud' | 'openstack' = 'alibaba_cloud',
): EcsTemplateNode {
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
    ...applyEconomyInstanceType({
      cpu: 2,
      memory: 2,
      instanceTypeStrategy: {
        mode: 'auto',
        preferredInstanceTypes: [],
      },
    }, { provider }),
  };
}

function createDefaultSwitchNode(id: string, label: string, zoneKey: string, cidr: string, ordinal: number): SwitchTemplateNode {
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

function normalizeImageStrategy(
  value: unknown,
  fallbackImageId: string,
): TemplateNodeImageStrategy {
  if (value && typeof value === 'object' && 'mode' in value) {
    const candidate = value as Record<string, unknown>;

    if (
      candidate.mode === 'fixed' ||
      candidate.mode === 'auto' ||
      candidate.mode === 'prefer-list'
    ) {
      return {
        mode: candidate.mode,
        ...(typeof candidate.imageId === 'string' ? { imageId: candidate.imageId } : {}),
        ...(Array.isArray(candidate.preferredImageIds)
          ? { preferredImageIds: candidate.preferredImageIds.filter((item): item is string => typeof item === 'string') }
          : {}),
      };
    }
  }

  return {
    mode: 'fixed',
    imageId: fallbackImageId,
  };
}

function normalizeInstanceTypeStrategy(
  value: unknown,
  cpu?: number,
  memory?: number,
  persistedInstanceType?: unknown,
  provider: 'alibaba_cloud' | 'tencent_cloud' | 'openstack' = 'alibaba_cloud',
): Pick<EcsTemplateNode, 'instanceType' | 'instanceTypeStrategy'> {
  const normalizedPersistedInstanceType = readConfiguredInstanceType(persistedInstanceType);
  const isNonAlibaba = provider !== 'alibaba_cloud';

  if (value && typeof value === 'object' && 'mode' in value) {
    const candidate = value as Record<string, unknown>;

    if (
      candidate.mode === 'fixed' ||
      candidate.mode === 'auto' ||
      candidate.mode === 'prefer-family' ||
      candidate.mode === 'prefer-list'
    ) {
      const strategyInstanceType = readConfiguredInstanceType(candidate.instanceType);
      const preferredInstanceTypes = Array.isArray(candidate.preferredInstanceTypes)
        ? candidate.preferredInstanceTypes.filter(
            (item): item is string => typeof item === 'string' && item.trim().length > 0,
          )
        : [];

      if (candidate.mode === 'fixed') {
        const fixedInstanceType = strategyInstanceType ?? normalizedPersistedInstanceType;

        if (fixedInstanceType && (!isNonAlibaba || !fixedInstanceType.startsWith('ecs.'))) {
          return {
            instanceType: fixedInstanceType,
            instanceTypeStrategy: {
              mode: 'fixed',
              instanceType: fixedInstanceType,
            },
          };
        }
      }

      if (!isNonAlibaba && candidate.mode === 'prefer-list' && preferredInstanceTypes.length > 0) {
        return {
          ...(strategyInstanceType || normalizedPersistedInstanceType
            ? { instanceType: strategyInstanceType ?? normalizedPersistedInstanceType }
            : {}),
          instanceTypeStrategy: {
            mode: 'prefer-list',
            preferredInstanceTypes,
          },
        };
      }

      if (!isNonAlibaba && candidate.mode === 'prefer-family') {
        return {
          ...(strategyInstanceType ? { instanceType: strategyInstanceType } : {}),
          instanceTypeStrategy: {
            mode: 'prefer-family',
            ...(strategyInstanceType ? { instanceType: strategyInstanceType } : {}),
          },
        };
      }
    }
  }

  if (normalizedPersistedInstanceType && (!isNonAlibaba || !normalizedPersistedInstanceType.startsWith('ecs.'))) {
    return {
      instanceType: normalizedPersistedInstanceType,
      instanceTypeStrategy: {
        mode: 'fixed',
        instanceType: normalizedPersistedInstanceType,
      },
    };
  }

  if (isNonAlibaba) {
    return {
      instanceType: undefined,
      instanceTypeStrategy: {
        mode: 'auto',
        preferredInstanceTypes: [],
      },
    };
  }

  const preferredInstanceTypes = resolvePreferredInstanceTypes(cpu, memory);

  if (preferredInstanceTypes.length > 0) {
    return {
      instanceType: preferredInstanceTypes[0],
      instanceTypeStrategy: {
        mode: 'prefer-list',
        preferredInstanceTypes: [...preferredInstanceTypes],
      },
    };
  }

  return {
    instanceType: undefined,
    instanceTypeStrategy: {
      mode: 'auto',
      preferredInstanceTypes: [],
    },
  };
}

function filterPhaseOneNodes(nodes: TemplateNode[]): TemplateNode[] {
  return nodes.filter((node) => isPhaseOneNodeKindTypeGuard(node.kind));
}

function syncHostNicsWithLinkedSwitch(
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

function cleanupNodeReferencesAfterDeletion(nodes: TemplateNode[], deletedNode: TemplateNode) {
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

function cleanupEdgeReferencesAfterDeletion(
  nodes: TemplateNode[],
  deletedEdge: TemplateEdge,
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

function readPublishErrorMessage(error: unknown) {
  if (error instanceof AdminApiError) {
    const details = error.details;

    if (details && typeof details === 'object' && 'message' in details) {
      const message = (details as { message?: unknown }).message;

      if (Array.isArray(message) && message.every((item) => typeof item === 'string')) {
        return `编排发布失败：${message.join('；')}`;
      }

      if (typeof message === 'string' && message.trim().length > 0) {
        return `编排发布失败：${message}`;
      }
    }

    if (error.message.trim().length > 0) {
      return `编排发布失败：${error.message}`;
    }
  }

  if (error instanceof Error && error.message.trim().length > 0) {
    return `编排发布失败：${error.message}`;
  }

  return '编排发布失败，请检查拓扑与编译结果';
}

function buildScenarioTemplateMetadata(template: RangeTemplate, provider: 'alibaba_cloud' | 'tencent_cloud' | 'openstack'): TemplateAuthoringMetadata {
  const effectiveProvider = template.cloudProvider ?? template.scenarioTemplateSpec?.metadata.cloudProvider ?? provider;
  const existingPrimaryVpcCidr =
    (typeof template.topologySpec?.vpcCidr === 'string' && template.topologySpec.vpcCidr.trim())
    || (typeof template.scenarioTemplateSpec?.topology?.vpcCidr === 'string' && template.scenarioTemplateSpec.topology.vpcCidr.trim())
    || undefined;
  const existingSecondaryVpcCidrs = Array.isArray(template.scenarioTemplateSpec?.topology?.secondaryVpcCidrs)
    ? template.scenarioTemplateSpec.topology.secondaryVpcCidrs.filter(
        (cidr): cidr is string => typeof cidr === 'string' && cidr.trim().length > 0,
      )
    : undefined;
  return {
    name: template.name ?? template.slug,
    slug: template.slug,
    version: 'v1',
    cloudProvider: effectiveProvider,
    iacType: template.iacType ?? 'opentofu',
    modulePathOrRef: effectiveProvider === 'tencent_cloud'
      ? 'infra/opentofu/modules/tencentcloud-enterprise-range'
      : effectiveProvider === 'openstack'
        ? 'infra/opentofu/modules/openstack-enterprise-range'
        : TEMPLATE_MODULE_PATH,
    ...(existingPrimaryVpcCidr ? { primaryVpcCidr: existingPrimaryVpcCidr } : {}),
    ...(existingSecondaryVpcCidrs && existingSecondaryVpcCidrs.length > 0 ? { secondaryVpcCidrs: existingSecondaryVpcCidrs } : {}),
  };
}

function templateProvider(template: RangeTemplate | null | undefined, provider?: 'alibaba_cloud' | 'tencent_cloud' | 'openstack'): 'alibaba_cloud' | 'tencent_cloud' | 'openstack' {
  return template?.cloudProvider ?? template?.scenarioTemplateSpec?.metadata.cloudProvider ?? provider ?? 'alibaba_cloud';
}

function createNewTemplateDraftId() {
  if (typeof window !== 'undefined' && typeof window.crypto?.randomUUID === 'function') {
    return window.crypto.randomUUID();
  }

  return `draft-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function readNewTemplateSession(): NewTemplateDraft {
  let seed: NewTemplateSession = {};

  if (typeof window !== 'undefined') {
    try {
      seed = JSON.parse(window.sessionStorage.getItem(workspaceStorageKey(NEW_TEMPLATE_SESSION_KEY)) ?? '{}') as typeof seed;
    } catch {
      seed = {};
    }
  }

  const draftId =
    typeof seed.draftId === 'string' && seed.draftId.trim().length > 0
      ? seed.draftId
      : createNewTemplateDraftId();

  if (typeof window !== 'undefined' && seed.draftId !== draftId) {
    window.sessionStorage.setItem(
      workspaceStorageKey(NEW_TEMPLATE_SESSION_KEY),
      JSON.stringify({ ...seed, draftId }),
    );
  }

  return {
    draftId,
    id: 'new',
    name: typeof seed.name === 'string' && seed.name.trim() ? seed.name.trim() : '未命名拓扑',
    description: typeof seed.description === 'string' ? seed.description.trim() : '',
    slug: 'new-template',
    visibility: 'private',
    status: 'private',
    revision: 0,
    topologyGraph: {
      schemaVersion: SCENARIO_GRAPH_SCHEMA_VERSION,
      nodes: [],
      edges: [],
    },
  };
}

function readInitialTemplate(
  providedTemplate: RangeTemplate | undefined,
  templateId: string | undefined,
) {
  if (providedTemplate) {
    return providedTemplate;
  }

  return templateId === 'new' ? readNewTemplateSession() : null;
}

function readPersistTopologyErrorMessage(error: unknown) {
  if (error instanceof AdminApiError) {
    const details = error.details;

    if (details && typeof details === 'object' && 'message' in details) {
      const message = (details as { message?: unknown }).message;

      if (Array.isArray(message) && message.every((item) => typeof item === 'string')) {
        return `拓扑保存失败：${message.join('；')}`;
      }

      if (typeof message === 'string' && message.trim().length > 0) {
        return `拓扑保存失败：${message}`;
      }
    }

    if (error.message.trim().length > 0) {
      return `拓扑保存失败：${error.message}`;
    }
  }

  if (error instanceof Error && error.message.trim().length > 0) {
    return error.message.startsWith('拓扑检测未通过')
      ? error.message
      : `拓扑保存失败：${error.message}`;
  }

  return '拓扑保存失败，请稍后重试';
}

function readNodeWindowsImageHint(node: EcsTemplateNode, platformImageAssets: PlatformImageAsset[]) {
  const asset = platformImageAssets.find((candidate) => candidate.id === node.platformImageAssetId);

  if (asset) {
    // The asset is known: its metadata owns the decision, even when OS fields are empty.
    return `${asset.osType ?? ''} ${asset.platform ?? ''}`.trim().toLowerCase().includes('windows');
  }

  return [node.imageName, node.imageId, node.image]
    .some((value) => typeof value === 'string' && value.toLowerCase().includes('windows'));
}

function readInvalidCustomPasswordMessage(nodes: TemplateNode[], platformImageAssets: PlatformImageAsset[]) {
  for (const node of nodes) {
    if (node.kind !== 'ecs' || typeof node.customPassword !== 'string' || node.customPassword.length === 0) {
      continue;
    }

    const validationResult = validateAliyunEcsPassword(node.customPassword, {
      windows: readNodeWindowsImageHint(node, platformImageAssets),
    });

    if (!validationResult.valid && validationResult.message) {
      return `${node.label} 自定义密码不合法：${validationResult.message}`;
    }
  }

  return null;
}

function readNodesFromTemplate(
  template: RangeTemplate | null,
  fallbackTemplateId?: string,
  fallbackProvider?: 'alibaba_cloud' | 'tencent_cloud' | 'openstack',
): TemplateNode[] {
  return readNodesFromTopologyGraph(readResolvedTopologyGraph(template, fallbackTemplateId), template, fallbackProvider);
}

function readNodesFromTopologyGraph(
  topologyGraph: Record<string, unknown> | null,
  template: RangeTemplate | null,
  fallbackProvider?: 'alibaba_cloud' | 'tencent_cloud' | 'openstack',
): TemplateNode[] {
  const rawNodes = topologyGraph && typeof topologyGraph === 'object' ? (topologyGraph as { nodes?: unknown }).nodes : [];

  if (!Array.isArray(rawNodes)) {
    return [];
  }

  const kindCounts: Record<TemplateNode['kind'], number> = {
    router: 0,
    switch: 0,
    ecs: 0,
    container: 0,
  };
  let hostSlotCount = 0;

  const parsedNodes = rawNodes
    .map<TemplateNode | null>((node, index) => {
      if (!node || typeof node !== 'object') {
        return null;
      }

      const candidate = node as Partial<TemplateNode> & { id?: unknown; kind?: unknown; label?: unknown };
      const candidateRecord = node as Record<string, unknown>;
      const kind =
        typeof candidate.kind === 'undefined'
          ? 'ecs'
          : isPhaseOneNodeKindTypeGuard(candidate.kind)
            ? candidate.kind
            : null;

      if (!kind) {
        return null;
      }

      kindCounts[kind] += 1;
      const kindOrdinal = kindCounts[kind];
      const icon = normalizeTopologyNodeIcon(candidateRecord.icon);

      if (kind === 'switch') {
        const defaultNode = createDefaultSwitchNode(
          typeof candidate.id === 'string' ? candidate.id : `node-${index + 1}`,
          typeof candidate.label === 'string' ? candidate.label : readDefaultNodeLabel('switch', kindOrdinal),
          typeof candidateRecord.zoneKey === 'string' ? candidateRecord.zoneKey : `zone-${kindOrdinal}`,
          typeof candidateRecord.cidr === 'string' ? candidateRecord.cidr : readDefaultSwitchCidr(kindOrdinal),
          kindOrdinal,
        );

        return {
          ...defaultNode,
          ...(icon ? { icon } : {}),
          position: readStoredPosition(
            candidateRecord.position,
            defaultNode.position ?? createNodePosition('switch', kindOrdinal),
          ),
          purpose: typeof candidateRecord.purpose === 'string' ? candidateRecord.purpose : 'business-zone',
          description: typeof candidateRecord.description === 'string' ? candidateRecord.description : '',
          aclRules: Array.isArray(candidateRecord.aclRules) ? candidateRecord.aclRules as SwitchTemplateNode['aclRules'] : [],
          nat:
            candidateRecord.nat && typeof candidateRecord.nat === 'object'
              ? {
                  snatEnabled:
                    typeof (candidateRecord.nat as Record<string, unknown>).snatEnabled === 'boolean'
                      ? ((candidateRecord.nat as Record<string, unknown>).snatEnabled as boolean)
                      : false,
                  dnatMappings: Array.isArray((candidateRecord.nat as Record<string, unknown>).dnatMappings)
                    ? ((candidateRecord.nat as Record<string, unknown>).dnatMappings as NonNullable<SwitchTemplateNode['nat']>['dnatMappings'])
                    : [],
                }
              : {
                  snatEnabled: typeof candidateRecord.snatEnabled === 'boolean' ? candidateRecord.snatEnabled : false,
                  dnatMappings: [],
                },
        } satisfies TemplateNode;
      }

      if (kind === 'router') {
        return {
          id: typeof candidate.id === 'string' ? candidate.id : `node-${index + 1}`,
          kind: 'router',
          label: typeof candidate.label === 'string' ? candidate.label : readDefaultNodeLabel('router', kindOrdinal),
          position:
            candidateRecord.position && typeof candidateRecord.position === 'object'
              ? candidateRecord.position as { x: number; y: number }
              : { x: 120, y: 220 },
          ...(icon ? { icon } : {}),
          description: typeof candidateRecord.description === 'string' ? candidateRecord.description : '',
          routeRole: typeof candidateRecord.routeRole === 'string' ? candidateRecord.routeRole : 'egress',
          egressType: typeof candidateRecord.egressType === 'string' ? candidateRecord.egressType : 'internet',
          bindEip: typeof candidateRecord.bindEip === 'boolean' ? candidateRecord.bindEip : false,
        } satisfies TemplateNode;
      }

      if (kind === 'container') {
        hostSlotCount += 1;
        const diskQuota =
          typeof candidateRecord.diskQuotaGb === 'number'
            ? candidateRecord.diskQuotaGb
            : typeof candidateRecord.storageQuotaGb === 'number'
              ? candidateRecord.storageQuotaGb
              : 10;
        const fixedIp =
          typeof candidateRecord.fixedIp === 'string'
            ? candidateRecord.fixedIp
            : typeof candidateRecord.privateIp === 'string'
              ? candidateRecord.privateIp
              : '';
        return {
          id: typeof candidate.id === 'string' ? candidate.id : `ctr-${kindOrdinal}`,
          kind: 'container',
          label: typeof candidate.label === 'string' ? candidate.label : readDefaultNodeLabel('container', kindOrdinal),
          position: readStoredPosition(candidateRecord.position, createNodePosition('container', hostSlotCount)),
          ...(icon ? { icon } : {}),
          image: typeof candidateRecord.image === 'string' ? candidateRecord.image : '',
          zoneKey: typeof candidateRecord.zoneKey === 'string' ? candidateRecord.zoneKey : 'core',
          switchId: typeof candidateRecord.switchId === 'string' ? candidateRecord.switchId : undefined,
          fixedIp,
          ports: Array.isArray(candidateRecord.ports) ? (candidateRecord.ports as ContainerTemplateNode['ports']) : [{ containerPort: 80, protocol: 'tcp' }],
          env: candidateRecord.env && typeof candidateRecord.env === 'object' && !Array.isArray(candidateRecord.env) ? (candidateRecord.env as Record<string, string>) : {},
          cpuLimit: typeof candidateRecord.cpuLimit === 'number' ? candidateRecord.cpuLimit : 1,
          memoryLimitMb: typeof candidateRecord.memoryLimitMb === 'number' ? candidateRecord.memoryLimitMb : 512,
          diskQuotaGb: diskQuota,
          privileged: Boolean(candidateRecord.privileged),
          capabilitiesAdd: Array.isArray(candidateRecord.capabilitiesAdd) ? (candidateRecord.capabilitiesAdd as string[]) : [],
          ...(Array.isArray(candidateRecord.command) ? { command: candidateRecord.command as string[] } : {}),
          ...(Array.isArray(candidateRecord.entrypoint) ? { entrypoint: candidateRecord.entrypoint as string[] } : {}),
          ...(Array.isArray(candidateRecord.securityGroupRules)
            ? { securityGroupRules: candidateRecord.securityGroupRules as ContainerTemplateNode['securityGroupRules'] }
            : {}),
          publicAccess:
            candidateRecord.publicAccess && typeof candidateRecord.publicAccess === 'object'
              ? (candidateRecord.publicAccess as ContainerTemplateNode['publicAccess'])
              : { mode: 'none' },
          description: typeof candidateRecord.description === 'string' ? candidateRecord.description : '',
        } satisfies TemplateNode;
      }

      hostSlotCount += 1;
      const resolvedProvider =
        template?.cloudProvider ?? template?.scenarioTemplateSpec?.metadata.cloudProvider ?? fallbackProvider ?? 'alibaba_cloud';
      const defaultNode = createDefaultEcsNode(
        typeof candidate.id === 'string' ? candidate.id : `node-${index + 1}`,
        typeof candidate.label === 'string' ? candidate.label : readDefaultNodeLabel('ecs', kindOrdinal),
        typeof candidateRecord.zoneKey === 'string' ? candidateRecord.zoneKey : 'core',
        typeof candidateRecord.privateIp === 'string' ? candidateRecord.privateIp : '',
        typeof candidateRecord.exposePublic === 'boolean' ? candidateRecord.exposePublic : false,
        kindOrdinal,
        resolvedProvider,
      );

      return {
        ...defaultNode,
        ...(icon ? { icon } : {}),
        position: readStoredPosition(
          candidateRecord.position,
          createNodePosition('ecs', hostSlotCount),
        ),
        instanceName:
          typeof candidateRecord.instanceName === 'string'
            ? candidateRecord.instanceName
            : readDefaultNodeLabel('ecs', kindOrdinal),
        hostName: typeof candidateRecord.hostName === 'string' ? candidateRecord.hostName : `ecs-${kindOrdinal}`,
        role: typeof candidateRecord.role === 'string' ? candidateRecord.role : 'ecs',
        customPassword: typeof candidateRecord.customPassword === 'string' ? candidateRecord.customPassword : '',
        image: typeof candidateRecord.image === 'string' ? candidateRecord.image : '',
        platformImageAssetId:
          typeof candidateRecord.platformImageAssetId === 'string' ? candidateRecord.platformImageAssetId : undefined,
        imageName: typeof candidateRecord.imageName === 'string' ? candidateRecord.imageName : (typeof candidateRecord.image === 'string' ? candidateRecord.image : ''),
        imageId: typeof candidateRecord.imageId === 'string' ? candidateRecord.imageId : (typeof candidateRecord.image === 'string' ? candidateRecord.image : ''),
        cpu: typeof candidateRecord.cpu === 'number' ? candidateRecord.cpu : 1,
        memory: typeof candidateRecord.memory === 'number' ? candidateRecord.memory : 2,
        description: typeof candidateRecord.description === 'string' ? candidateRecord.description : '',
        bootPriority: typeof candidateRecord.bootPriority === 'number' ? candidateRecord.bootPriority : 1,
        bootWaitSeconds: typeof candidateRecord.bootWaitSeconds === 'number' ? candidateRecord.bootWaitSeconds : 0,
        dnatMappings: Array.isArray(candidateRecord.dnatMappings) ? candidateRecord.dnatMappings : [],
        networkInterfaces: Array.isArray(candidateRecord.networkInterfaces)
          ? candidateRecord.networkInterfaces
          : [
              {
                zoneKey: typeof candidateRecord.zoneKey === 'string' ? candidateRecord.zoneKey : 'core',
                privateIp: typeof candidateRecord.privateIp === 'string' ? candidateRecord.privateIp : '',
              },
            ],
        portGroups: Array.isArray(candidateRecord.portGroups) ? candidateRecord.portGroups : [],
        nics: Array.isArray(candidateRecord.nics)
          ? candidateRecord.nics as EcsTemplateNode['nics']
          : [
              {
                id: `${typeof candidate.id === 'string' ? candidate.id : `node-${index + 1}`}-nic-1`,
                switchId:
                  typeof candidateRecord.switchId === 'string'
                    ? candidateRecord.switchId
                    : '',
                privateIp:
                  typeof candidateRecord.privateIp === 'string' ? candidateRecord.privateIp : '',
                secondaryIps: [],
                securityGroupRules: [],
              },
            ],
        initScript: typeof candidateRecord.initScript === 'string' ? candidateRecord.initScript : '',
        dns: readHostDns(candidateRecord.dns),
        imageStrategy: normalizeImageStrategy(
          candidateRecord.imageStrategy,
          typeof candidateRecord.image === 'string'
            ? candidateRecord.image
            : '',
        ),
        ...normalizeInstanceTypeStrategy(
          candidateRecord.instanceTypeStrategy,
          typeof candidateRecord.cpu === 'number' ? candidateRecord.cpu : 1,
          typeof candidateRecord.memory === 'number' ? candidateRecord.memory : 2,
          candidateRecord.instanceType,
          resolvedProvider,
        ),
      } satisfies TemplateEditorEcsNode;
    })
    .filter((node): node is TemplateNode => node !== null);

  return filterPhaseOneNodes(parsedNodes);
}

function readEdgesFromTemplate(template: RangeTemplate | null, fallbackTemplateId?: string): TemplateEdge[] {
  return readEdgesFromTopologyGraph(readResolvedTopologyGraph(template, fallbackTemplateId));
}

function readEdgesFromTopologyGraph(topologyGraph: Record<string, unknown> | null): TemplateEdge[] {
  const rawEdges = topologyGraph && typeof topologyGraph === 'object' ? (topologyGraph as { edges?: unknown }).edges : [];

  if (!Array.isArray(rawEdges)) {
    return [];
  }

  return rawEdges
    .map((edge, index) => {
      if (!edge || typeof edge !== 'object') {
        return null;
      }

      const candidate = edge as Record<string, unknown>;

      if (typeof candidate.fromNodeId !== 'string' || typeof candidate.toNodeId !== 'string') {
        return null;
      }

      return {
        id: typeof candidate.id === 'string' ? candidate.id : `edge-${index + 1}`,
        fromNodeId: candidate.fromNodeId,
        toNodeId: candidate.toNodeId,
        relationType: 'manual' as const,
        ...(typeof candidate.label === 'string' ? { label: candidate.label } : {}),
      } satisfies TemplateEdge;
    })
    .filter((edge): edge is TemplateEdge => edge !== null);
}

export function TemplateEditorScreen(props: TemplateEditorScreenProps) {
  const session = useAdminSession();
  const workspace = useCloudWorkspace()?.workspace;
  const scope = JSON.stringify([props.templateId, workspace?.id, session.profile?.id, session.profile?.role, session.profile?.cloudWorkspaceId, session.profile?.isPlatformManager, workspace?.isReadOnly, session.profile?.rbacMode, session.profile?.modules, session.profile?.permissionGrants]);
  const canWrite = canUseRangePermission(session.profile, 'range.template.write', { workspaceId: workspace?.id ?? session.profile?.cloudWorkspaceId });
  const template = !canWrite && props.template ? { ...props.template, canManage: false } : props.template;
  return <ReadAdminRouteQuery>{query => <TemplateEditorScreenContent {...props} template={template} key={scope} query={query} />}</ReadAdminRouteQuery>;
}

function TemplateEditorScreenContent({
  templateId,
  apiBaseUrl = 'http://localhost:3001',
  template: providedTemplate,
  query,
}: TemplateEditorScreenProps & { query: AdminRouteQuery }) {
  const session = useAdminSession();
  const workspace = useCloudWorkspace()?.workspace;
  const router = useAdminRouter();
  const isPageVisible = useAdminPageIsVisible();
  const returnTo = workbenchReturnHref(query.get('returnTo'));
  const rawListReturn = query.get('listReturnTo');
  const listReturnTo = rawListReturn?.startsWith('/admin/scenarios?') ? rawListReturn : returnTo ?? '/admin/scenarios';
  const permissionContext = { workspaceId: workspace?.id ?? session.profile?.cloudWorkspaceId };
  const canWrite = canUseRangePermission(session.profile, 'range.template.write', permissionContext);
  const canPublish = canUseRangePermission(session.profile, 'range.template.publish', permissionContext);
  const canReadImages = canUseRangePermission(session.profile, 'range.image.read', permissionContext);
  const canReadMineImages = canUseRangePermission(session.profile, 'range.image.private.read', permissionContext);
  const screenCache = useAdminScreenCache();
  const [template, setTemplate] = useState<RangeTemplate | null>(() =>
    readInitialTemplate(providedTemplate, templateId),
  );
  const canEdit = canWrite && canReadImages && (!workspace || (!workspace.isReadOnly && workspace.capabilities.provisioning)) &&
    (templateId === 'new' || (template?.canManage ?? Boolean(session.profile?.id && template?.ownerUserId === session.profile.id)));
  const [nodes, setNodes] = useState<TemplateNode[]>(() =>
    readNodesFromTemplate(readInitialTemplate(providedTemplate, templateId), templateId, workspace?.provider),
  );
  const [edges, setEdges] = useState<TemplateEdge[]>(() =>
    readEdgesFromTemplate(readInitialTemplate(providedTemplate, templateId), templateId),
  );
  const [regions, setRegions] = useState(() => readTopologyRegions(readResolvedTopologyGraph(readInitialTemplate(providedTemplate, templateId), templateId)?.regions));
  const [viewport, setViewport] = useState<TopologyViewport | null>(() =>
    readViewportFromTemplate(readInitialTemplate(providedTemplate, templateId), templateId),
  );
  const [selection, setSelection] = useState<TopologySelection>({ nodeIds: [], edgeIds: [] });
  const panel = useNodePropertyPanel();
  const [feedback, setFeedback] = useState<{ message: string; tone: AdminNoticeTone } | null>(null);
  function setStatusMessage(message: string, tone: AdminNoticeTone = 'info') {
    setFeedback(message ? { message, tone } : null);
  }
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const storedSession = readAdminSession();
  const requestScope = JSON.stringify([apiBaseUrl, session.profile?.id, session.profile?.role, storedSession?.sessionGeneration, workspace?.id, templateId]);
  const requestContextRef = useRef({ scope: requestScope });
  if (requestContextRef.current.scope !== requestScope) requestContextRef.current = { scope: requestScope };
  const mountedRef = useRef(true);
  useEffect(() => { mountedRef.current = true; return () => { mountedRef.current = false; }; }, []);
  useEffect(() => { setIsSubmitting(false); }, [requestScope]);

  function captureRequestGuard() {
    const context = requestContextRef.current;
    return () => {
      if (!mountedRef.current || requestContextRef.current !== context) return false;
      if (workspace?.id && readCloudWorkspaceSelection(session.profile?.id) !== workspace.id) return false;
      const currentSession = readAdminSession();
      return !storedSession || (currentSession?.profile.id === storedSession.profile.id && currentSession.profile.role === storedSession.profile.role &&
        currentSession?.sessionGeneration === storedSession.sessionGeneration);
    };
  }
  const [platformImageAssets, setPlatformImageAssets] = useState<PlatformImageAsset[]>([]);
  const [openStackFlavors, setOpenStackFlavors] = useState<OpenStackDiscoveryPayload['flavors']>([]);
  const [openStackContainerImages, setOpenStackContainerImages] = useState<OpenStackContainerImage[]>([]);
  const [instanceTypeAvailability, setInstanceTypeAvailability] = useState<InstanceTypeAvailabilitySnapshot | null>(
    null,
  );
  const activeCloudContextId = workspace?.activeCloudAccountContextId ?? workspace?.contexts?.[0]?.id ?? null;
  const activeCloudContextRegion = workspace?.contexts?.find(item => item.id === activeCloudContextId)?.regionId;
  useEffect(() => {
    if (!session.token || workspace?.provider !== 'openstack') return;
    let live = true;
    if (activeCloudContextId) {
      void fetchOpenStackFlavors(apiBaseUrl, session.token, activeCloudContextId, activeCloudContextRegion)
        .then(items => { if (live) setOpenStackFlavors(items); })
        .catch(() => undefined);
    }
    void fetchOpenStackContainerImages(apiBaseUrl, session.token)
      .then(res => { if (live) setOpenStackContainerImages(res.items ?? []); })
      .catch(() => undefined);
    return () => { live = false; };
  }, [apiBaseUrl, session.token, workspace?.provider, activeCloudContextId, activeCloudContextRegion]);
  const topologyCacheKey = useMemo(() => readTopologyCacheKey(template, templateId), [template, templateId]);
  const graphSignature = useMemo(() => readGraphSignature(nodes, edges, regions), [edges, nodes, regions]);
  const savedGraphSignature = useMemo(() => {
    // Compare editor shapes, without treating a restored local draft as saved.
    const savedGraph = readTemplateTopologyGraph(template);
    return readGraphSignature(readNodesFromTopologyGraph(savedGraph, template, workspace?.provider), readEdgesFromTopologyGraph(savedGraph), savedGraph?.regions);
  }, [template, workspace?.provider]);
  const discardingRef = useRef(false);
  useEffect(() => {
    if (isPageVisible) discardingRef.current = false;
  }, [isPageVisible]);
  const leave = useUnsavedChanges({
    when: () => Boolean(isPageVisible && session.token && canEdit && graphSignature !== savedGraphSignature),
    onClose: () => router.push(listReturnTo),
    onDiscard: () => {
      discardingRef.current = true;
      removeTopologyGraphCache(topologyCacheKey);
      if (template) {
        applyTemplateState(template, { ignoreCache: true });
      }
    },
    pending: isSubmitting,
  });
  const lastPersistedGraphRef = useRef('');

  if (!lastPersistedGraphRef.current) {
    lastPersistedGraphRef.current = readPersistedTopologyGraphSignature(template);
  }
  const instanceTypeAvailabilityRequestRef = useRef(0);
  const historyRef = useRef<TopologyHistory | null>(null);

  if (!historyRef.current) {
    historyRef.current = createTopologyHistory({ nodes, edges, viewport, ...topologyRegionFields(regions) });
  }

  const [history, setHistoryState] = useState<TopologyHistory>(historyRef.current);

  function currentProvider() { return templateProvider(template ?? providedTemplate, workspace?.provider); }

  function applyTemplateState(nextTemplate: RangeTemplate | null, options?: { ignoreCache?: boolean }) {
    if (!canWrite && nextTemplate) nextTemplate = { ...nextTemplate, canManage: false };
    const resolvedGraph = options?.ignoreCache
      ? readTemplateTopologyGraph(nextTemplate)
      : readResolvedTopologyGraph(nextTemplate, templateId);
    const nextNodes = readNodesFromTopologyGraph(resolvedGraph, nextTemplate, workspace?.provider);
    const nextEdges = readEdgesFromTopologyGraph(resolvedGraph);
    const nextViewport = resolvedGraph && typeof resolvedGraph === 'object'
      ? readTopologyViewport((resolvedGraph as { viewport?: unknown }).viewport)
      : null;
    const nextRegions = readTopologyRegions(resolvedGraph?.regions);
    setTemplate(nextTemplate);
    setNodes(nextNodes);
    setEdges(nextEdges);
    setRegions(nextRegions);
    setViewport(nextViewport);
    setSelection({ nodeIds: [], edgeIds: [] });
    setFeedback(null);
    panel.setOpen(false);
    lastPersistedGraphRef.current = readPersistedTopologyGraphSignature(nextTemplate);
    historyRef.current = createTopologyHistory({
      nodes: nextNodes,
      edges: nextEdges,
      viewport: nextViewport,
      ...topologyRegionFields(nextRegions),
    });
    setHistoryState(historyRef.current);
  }

  function buildDraftUpdatePayload(
    currentNodes: TemplateNode[],
    currentEdges: TemplateEdge[],
    currentViewport: TopologyViewport | null,
  ) {
    return {
      topologyGraph: writeTopologyViewport({
        schemaVersion: SCENARIO_GRAPH_SCHEMA_VERSION,
        nodes: currentNodes,
        edges: currentEdges,
        ...topologyRegionFields(regions),
      } satisfies ScenarioGraphDraft, currentViewport) satisfies DraftTopologyGraph,
    };
  }

  function normalizeNodesForValidatedPayload(currentNodes: TemplateNode[]) {
    const switchById = new Map(
      currentNodes
        .filter((node): node is SwitchTemplateNode => node.kind === 'switch')
        .map((node) => [node.id, node]),
    );

    const provider = currentProvider();
    return currentNodes.map((node) =>
      node.kind === 'ecs'
        ? {
            ...node,
            ...(node.nics?.[0]?.switchId && switchById.has(node.nics[0].switchId)
              ? { zoneKey: switchById.get(node.nics[0].switchId)!.zoneKey }
              : {}),
            ...(provider === 'tencent_cloud'
              ? {}
              : applyEconomyInstanceType(node, { preserveExisting: true, provider })),
          }
        : node,
    );
  }

  function buildValidatedDraftPayload(
    currentTemplate: RangeTemplate,
    currentNodes: TemplateNode[],
    currentEdges: TemplateEdge[],
    currentViewport: TopologyViewport | null,
  ) {
    const normalizedNodes = normalizeNodesForValidatedPayload(currentNodes);
    const graphPayload = buildDraftUpdatePayload(normalizedNodes, currentEdges, currentViewport);
    const topologyGraph = graphPayload.topologyGraph;
    const switchNodes = normalizedNodes.filter((node): node is SwitchTemplateNode => node.kind === 'switch');
    const hostNodes = normalizedNodes.filter((node): node is EcsTemplateNode => node.kind === 'ecs');
    const containerNodes = normalizedNodes.filter((node): node is ContainerTemplateNode => node.kind === 'container');
    const switchById = new Map(switchNodes.map((node) => [node.id, node]));
    const nicIpUsage = new Map<string, string>();
    const validationErrors: string[] = [];

    function registerNicIpUsage(
      linkedSwitch: SwitchTemplateNode | null,
      ipValue: string,
      usageLabel: string,
    ) {
      const normalizedIp = ipValue.trim();

      if (!linkedSwitch || !normalizedIp || !isCompleteIpv4(normalizedIp)) {
        return;
      }

      const usageKey = `${linkedSwitch.id}:${normalizedIp}`;
      const existingUsage = nicIpUsage.get(usageKey);

      if (existingUsage) {
        validationErrors.push(
          `${linkedSwitch.label} 中存在重复 IP：${normalizedIp}（${existingUsage}、${usageLabel}）`,
        );
        return;
      }

      nicIpUsage.set(usageKey, usageLabel);
    }

    if (switchNodes.length === 0) {
      validationErrors.push('至少需要一个交换机');
    }

    if (currentProvider() === 'openstack') {
      if (hostNodes.length === 0 && containerNodes.length === 0) {
        validationErrors.push('至少需要一个主机或容器节点');
      }
    } else if (hostNodes.length === 0) {
      validationErrors.push('至少需要一个 ECS 主机');
    }

    for (const containerNode of containerNodes) {
      if (!containerNode.image?.trim()) {
        validationErrors.push(`${containerNode.label} 请填写或选择容器镜像`);
      }
      const linkedSwitch = containerNode.switchId ? switchById.get(containerNode.switchId) ?? null : null;
      if (!containerNode.switchId) {
        validationErrors.push(`${containerNode.label} 未绑定所属子网 / 交换机`);
      } else if (!linkedSwitch) {
        validationErrors.push(`${containerNode.label} 绑定了不存在的交换机`);
      }
      const fixedIp = containerNode.fixedIp?.trim() ?? '';
      if (!fixedIp) {
        validationErrors.push(`${containerNode.label} 未填写固定私网 IP`);
      } else if (linkedSwitch && !isIpv4InCidr(fixedIp, linkedSwitch.cidr)) {
        validationErrors.push(`${containerNode.label} 固定私网 IP 不在 ${linkedSwitch.cidr} 网段内`);
      }
      registerNicIpUsage(linkedSwitch, fixedIp, `${containerNode.label} 固定私网 IP`);
    }

    for (const hostNode of hostNodes) {
      hostDnsErrors(hostNode).forEach((error) => validationErrors.push(`${hostNode.label}：${error}`));
      const imageOs = platformImageAssets.find((asset) => asset.id === hostNode.platformImageAssetId)?.osType?.toLowerCase();
      if (hostNode.dns && imageOs && imageOs !== 'windows') validationErrors.push(`${hostNode.label} 自定义 DNS 需要 Windows 镜像`);
      if (typeof hostNode.customPassword === 'string' && hostNode.customPassword.length > 0) {
        const passwordValidationResult = validateAliyunEcsPassword(hostNode.customPassword, {
          windows: readNodeWindowsImageHint(hostNode, platformImageAssets),
        });

        if (!passwordValidationResult.valid && passwordValidationResult.message) {
          validationErrors.push(`${hostNode.label} 自定义密码不合法：${passwordValidationResult.message}`);
        }
      }

      if (!hostNode.platformImageAssetId?.trim() || !hostNode.imageId?.trim()) {
        validationErrors.push(`${hostNode.label} 请选择镜像`);
      }

      const nics = hostNode.nics ?? [];

      if (nics.length === 0) {
        validationErrors.push(`${hostNode.label} 缺少网卡配置`);
        continue;
      }

      nics.forEach((nic, index) => {
        const nicIndex = `网卡 ${index + 1}`;
        const linkedSwitch = nic.switchId ? switchById.get(nic.switchId) ?? null : null;

        if (!nic.switchId) {
          validationErrors.push(`${hostNode.label} 的${nicIndex}未绑定交换机`);
        } else if (!linkedSwitch) {
          validationErrors.push(`${hostNode.label} 的${nicIndex}绑定了不存在的交换机`);
        }

        if (!nic.privateIp.trim()) {
          validationErrors.push(`${hostNode.label} 的${nicIndex}未填写私网 IP`);
        } else if (linkedSwitch && !isIpv4InCidr(nic.privateIp, linkedSwitch.cidr)) {
          validationErrors.push(`${hostNode.label} 的${nicIndex}私网 IP 不在 ${linkedSwitch.cidr} 网段内`);
        }

        registerNicIpUsage(linkedSwitch, nic.privateIp, `${hostNode.label} 的${nicIndex}私网 IP`);

        nic.secondaryIps.forEach((secondaryIp, secondaryIndex) => {
          const secondaryLabel = `${hostNode.label} 的${nicIndex}辅助 IP ${secondaryIndex + 1}`;

          if (linkedSwitch && secondaryIp.trim() && !isIpv4InCidr(secondaryIp, linkedSwitch.cidr)) {
            validationErrors.push(`${secondaryLabel} 不在 ${linkedSwitch.cidr} 网段内`);
          }

          registerNicIpUsage(linkedSwitch, secondaryIp, secondaryLabel);
        });
      });
    }

    findDuplicateDnatExternalPorts(normalizedNodes).forEach((conflict) => {
      validationErrors.push(
        `DNAT 公网端口 ${conflict.externalPort} 重复（${conflict.usages
          .map((usage) => `${usage.switchLabel} 的 DNAT 规则 ${usage.mappingIndex + 1}`)
          .join('、')}）`,
      );
    });

    for (const switchNode of switchNodes) {
      for (const mapping of switchNode.nat?.dnatMappings ?? []) {
        const targetHost = hostNodes.find((hostNode) => hostNode.id === mapping.targetHostId);
        const targetContainer = containerNodes.find((containerNode) => containerNode.id === mapping.targetHostId);
        const isOpenStack = currentProvider() === 'openstack';
        if (!targetHost && !targetContainer) {
          validationErrors.push(isOpenStack ? `DNAT 目标节点不存在：${mapping.targetHostId}` : `DNAT 目标 ECS 不存在：${mapping.targetHostId}`);
        } else if (targetHost && !(targetHost.nics ?? []).some((nic) => nic.switchId === switchNode.id)) {
          validationErrors.push(isOpenStack ? `DNAT 目标主机未连接到交换机：${mapping.key}` : `DNAT 目标 ECS 未连接到交换机：${mapping.key}`);
        } else if (targetContainer && targetContainer.switchId !== switchNode.id) {
          validationErrors.push(`DNAT 目标容器未连接到交换机：${mapping.key}`);
        }
      }
    }

    if (validationErrors.length > 0) {
      throw new Error(`拓扑检测未通过：${validationErrors.join('；')}`);
    }

    return buildTopologyDraftPayload({
      graph: topologyGraph,
      metadata: buildScenarioTemplateMetadata(currentTemplate, currentProvider()),
      viewport: currentViewport,
      imageOsHints: buildTemplateImageOsHints(platformImageAssets),
    });
  }

  useEffect(() => {
    if (providedTemplate) {
      applyTemplateState(providedTemplate);
    }
  }, [providedTemplate, templateId]);

  useEffect(() => {
    if (providedTemplate || !templateId || templateId === 'new' || !session.isReady || !session.token) {
      return;
    }

    let isActive = true;
    applyTemplateState(null);
    setLoadError(null);

    const token = session.token;
    queueMicrotask(async () => {
      if (!isActive) return;
      try {
        const nextTemplate = await fetchRangeTemplateById(apiBaseUrl, token, templateId);
        if (isActive) applyTemplateState(nextTemplate);
      } catch (error) {
        if (!isActive) return;
        if (error instanceof AdminApiError && error.status === 401) {
          session.logout();
          return;
        }

        applyTemplateState(null);
        setLoadError(error instanceof Error ? error.message : '编排模板加载失败');
      }
    });

    return () => {
      isActive = false;
    };
  }, [apiBaseUrl, providedTemplate, session.isReady, session.token, templateId, loadAttempt]);

  useEffect(() => {
    setPlatformImageAssets([]);
    if (!session.isReady || !session.token || !canReadImages) return;
    let isActive = true;
    const token = session.token;
    queueMicrotask(async () => {
      if (!isActive) return;
      try {
        const { items } = await fetchPlatformImages(apiBaseUrl, token, canReadMineImages ? 'selectable' : 'platform');
        if (!isActive) return;
        setPlatformImageAssets(items.filter(item => item.enabled));
      } catch (error) {
        if (!isActive) return;
        if (error instanceof AdminApiError && error.status === 401) {
          session.logout();
          return;
        }

        setStatusMessage(error instanceof Error ? error.message : '平台镜像加载失败', 'error');
      }
    });

    return () => {
      isActive = false;
    };
  }, [apiBaseUrl, session.isReady, session.token, workspace?.id, canReadImages, canReadMineImages]);

  const selectedNode = useMemo(
    () =>
      !selection.regionKey && selection.nodeIds.length === 1 && selection.edgeIds.length === 0
        ? nodes.find((node) => node.id === selection.nodeIds[0]) ?? null
        : null,
    [nodes, selection],
  );
  const selectedEcsNode = useMemo(
    () => (selectedNode?.kind === 'ecs' ? selectedNode : null),
    [selectedNode],
  );
  useEffect(() => {
    if (!canEdit || !selectedEcsNode) {
      setInstanceTypeAvailability(null);
      return;
    }

    if (!session.isReady || !session.token) {
      return;
    }

    const cpu = Number(selectedEcsNode.cpu ?? 0);
    const memory = Number(selectedEcsNode.memory ?? 0);

    if (!Number.isInteger(cpu) || cpu <= 0 || !Number.isInteger(memory) || memory <= 0) {
      setInstanceTypeAvailability(null);
      return;
    }

    let isActive = true;
    const requestId = instanceTypeAvailabilityRequestRef.current + 1;
    instanceTypeAvailabilityRequestRef.current = requestId;

    fetchInstanceTypeAvailability(apiBaseUrl, session.token, cpu, memory, selectedEcsNode.platformImageAssetId)
      .then((payload) => {
        if (!isActive || requestId !== instanceTypeAvailabilityRequestRef.current) {
          return;
        }

        setInstanceTypeAvailability(
          currentProvider() === 'alibaba_cloud' && resolvePreferredInstanceTypes(cpu, memory).length === 0
            ? { ...payload, warning: '创建编排时将按原始 CPU、内存和网卡数量精确匹配可售机型。' }
            : payload,
        );
      })
      .catch((error) => {
        if (!isActive || requestId !== instanceTypeAvailabilityRequestRef.current) {
          return;
        }

        if (error instanceof AdminApiError && error.status === 401) {
          session.logout();
          return;
        }

        setInstanceTypeAvailability({
          cpu,
          memory,
          regionId: '',
          zoneId: '',
          exactAvailable: false,
          matches: [],
          warning: instanceTypeLookupError(error),
        });
      });

    return () => {
      isActive = false;
    };
  }, [apiBaseUrl, selectedEcsNode, session.isReady, session.token, workspace?.id, canEdit]);

  useEffect(() => {
    if (!canEdit || !topologyCacheKey || !template || discardingRef.current) {
      return;
    }

    writeTopologyGraphToCache(
      topologyCacheKey,
      writeTopologyViewport({
        schemaVersion: SCENARIO_GRAPH_SCHEMA_VERSION,
        nodes,
        edges,
        ...topologyRegionFields(regions),
      } satisfies ScenarioGraphDraft, viewport),
      lastPersistedGraphRef.current,
    );
  }, [canEdit, edges, nodes, regions, template, topologyCacheKey, viewport]);
  const linkedSwitchIdsByHostId = useMemo(() => {
    const nodeById = new Map(nodes.map((node) => [node.id, node]));
    const nextMap: Record<string, string[]> = {};

    for (const edge of edges) {
      const sourceNode = nodeById.get(edge.fromNodeId);
      const targetNode = nodeById.get(edge.toNodeId);

      if (sourceNode?.kind !== 'switch' || targetNode?.kind !== 'ecs') {
        continue;
      }

      nextMap[targetNode.id] = [...(nextMap[targetNode.id] ?? []), sourceNode.id];
    }

    return nextMap;
  }, [edges, nodes]);

  function commitSnapshot(next: TopologySnapshot, message: string) {
    const nextHistory = pushTopologySnapshot(historyRef.current!, next);
    if (nextHistory === historyRef.current) return;
    historyRef.current = nextHistory;
    setHistoryState(nextHistory);
    setNodes(nextHistory.present.nodes);
    setEdges(nextHistory.present.edges);
    setRegions(nextHistory.present.regions ?? []);
    setViewport(nextHistory.present.viewport);
    setStatusMessage(message);
  }

  function handleRegionsChange(nextRegions: TopologyRegion[]) {
    if (!canEdit || isSubmitting) return;
    commitSnapshot({ nodes, edges, viewport, regions: readTopologyRegions(nextRegions) }, '已更新画布区域。');
  }

  function restoreHistory(nextHistory: TopologyHistory, message: string) {
    if (nextHistory === historyRef.current) {
      return;
    }

    historyRef.current = nextHistory;
    setHistoryState(nextHistory);
    setNodes(nextHistory.present.nodes);
    setEdges(nextHistory.present.edges);
    setRegions(nextHistory.present.regions ?? []);
    setViewport(nextHistory.present.viewport);
    setSelection(clearTopologyObjects);
    panel.setOpen(false);
    setStatusMessage(message);
  }

  function handleSelectionChange(nextSelection: TopologySelection) {
    const nodeIds = [...new Set(nextSelection.nodeIds.filter((nodeId) => nodes.some((node) => node.id === nodeId)))];
    const edgeIds = [...new Set(nextSelection.edgeIds.filter((edgeId) => edges.some((edge) => edge.id === edgeId)))];
    const nextSelectionState = nextSelection.regionKey ? clearTopologyObjects(nextSelection) : { nodeIds, edgeIds };
    const selectionChanged = !hasSameTopologySelection(selection, nextSelectionState);
    const isSingleNodeSelection = !nextSelection.regionKey && nodeIds.length === 1 && edgeIds.length === 0;

    setSelection((current) => {
      return hasSameTopologySelection(current, nextSelectionState) ? current : nextSelectionState;
    });

    if (isSingleNodeSelection && selectionChanged) {
      panel.openOnSelection();
    }

    if (nodeIds.length === 0 && edgeIds.length > 0) {
      setStatusMessage('已选择连线，可执行删除。');
    }
  }

  function handleFlowNodeActivate(nodeId: string) {
    if (!nodes.some((node) => node.id === nodeId)) {
      return;
    }

    const nextSelection = { nodeIds: [nodeId], edgeIds: [] };
    setSelection((current) => (
      hasSameTopologySelection(current, nextSelection) ? current : nextSelection
    ));
    panel.openOnSelection();
  }

  function handleAddNode(kind: string, position?: { x: number; y: number }) {
    if (!canEdit || isSubmitting || (kind !== 'router' && kind !== 'switch' && kind !== 'ecs' && kind !== 'container')) {
      return;
    }

    const nextNodeId = nextAvailableGraphId(kind, nodes.map((node) => node.id));
    let kindCount = nodes.filter((node) => node.kind === kind).length + 1;
    while (kind !== 'router' && nodes.some((node) => node.kind === kind && node.label === readDefaultNodeLabel(kind, kindCount))) kindCount += 1;
    const switches = nodes.filter((node): node is SwitchTemplateNode => node.kind === 'switch');
    let switchCidr = '';
    if (kind === 'switch') {
      try {
        switchCidr = nextAvailableSwitchCidr(nodes);
      } catch (error) {
        setStatusMessage(error instanceof Error ? error.message : '没有可用的交换机网段', 'error');
        return;
      }
    }

    if (kind === 'router' && nodes.some((node) => node.kind === 'router')) {
      setStatusMessage('当前拓扑只允许一个 Router。', 'warning');
      return;
    }

    const nextNode: TemplateNode =
      kind === 'switch'
        ? createDefaultSwitchNode(
            nextNodeId,
            readDefaultNodeLabel('switch', kindCount),
            nextAvailableGraphId('zone', switches.map((node) => node.zoneKey)),
            switchCidr,
            kindCount,
          )
        : kind === 'router'
          ? {
              id: nextNodeId,
              kind: 'router',
              label: readDefaultNodeLabel('router', kindCount),
              position: createNodePosition('router', kindCount),
              description: '',
              routeRole: 'egress',
              egressType: 'internet',
              bindEip: false,
            }
          : kind === 'container'
            ? {
                id: nextNodeId,
                kind: 'container',
                label: readDefaultNodeLabel('container', kindCount),
                position: createNodePosition('container', nodes.filter((node) => node.kind === 'ecs' || node.kind === 'container').length + 1),
                image: openStackContainerImages[0]?.imageReference ?? '',
                zoneKey: switches[0]?.zoneKey ?? 'core',
                switchId: switches[0]?.id,
                fixedIp: '',
                ports: [{ containerPort: 80, protocol: 'tcp' }],
                env: {},
                cpuLimit: 1,
                memoryLimitMb: 512,
                diskQuotaGb: 10,
                privileged: false,
                capabilitiesAdd: [],
                publicAccess: { mode: 'none' },
                description: '',
              }
            : {
                ...createDefaultEcsNode(
                  nextNodeId,
                  readDefaultNodeLabel('ecs', kindCount),
                  'core',
                  '',
                  false,
                  kindCount,
                  currentProvider(),
                ),
                position: createNodePosition('ecs', nodes.filter((node) => node.kind === 'ecs' || node.kind === 'container').length + 1),
              };
    const nextPosition =
      position && Number.isFinite(position.x) && Number.isFinite(position.y)
        ? position
        : nextNode.position;
    const positionedNode = nextPosition ? { ...nextNode, position: nextPosition } : nextNode;
    const initialSwitch =
      positionedNode.kind === 'container' && positionedNode.switchId
        ? switches.find((sw) => sw.id === positionedNode.switchId)
        : undefined;
    const nextEdges: TemplateEdge[] = initialSwitch
      ? [
          ...edges,
          {
            id: `edge-${initialSwitch.id}-${positionedNode.id}`,
            fromNodeId: initialSwitch.id,
            toNodeId: positionedNode.id,
            relationType: 'manual',
            label: `${initialSwitch.label} -> ${positionedNode.label}`,
          },
        ]
      : edges;

    commitSnapshot(
      { nodes: [...nodes, positionedNode], edges: nextEdges, viewport },
      `已添加${positionedNode.label}，可继续补充属性和关系。`,
    );
    setSelection({ nodeIds: [positionedNode.id], edgeIds: [] });
    panel.openOnSelection();
  }

  function handleUpdateNode(nodeId: string, nextNode: TemplateNode) {
    if (!canEdit || isSubmitting) {
      return;
    }

    const nextNodes = nodes.map((node) => {
      if (node.id !== nodeId) {
        return node;
      }

      if (node.kind !== 'ecs' || nextNode.kind !== 'ecs') {
        return nextNode;
      }

      const primaryPrivateIp = nextNode.nics?.[0]?.privateIp?.trim() || nextNode.privateIp.trim();
      const primarySwitch = nodes.find((candidate) => candidate.id === nextNode.nics?.[0]?.switchId && candidate.kind === 'switch');
      const explicitFixedInstanceType =
        nextNode.instanceTypeStrategy?.mode === 'fixed' &&
        Boolean(nextNode.instanceType?.trim()) &&
        nextNode.instanceType !== node.instanceType;
      return {
        ...nextNode,
        zoneKey: primarySwitch?.kind === 'switch' ? primarySwitch.zoneKey : nextNode.zoneKey,
        privateIp: primaryPrivateIp,
        ...applyEconomyInstanceType(nextNode, {
          preserveExisting: explicitFixedInstanceType || (node.cpu === nextNode.cpu && node.memory === nextNode.memory),
          provider: currentProvider(),
        }),
      };
    });

    const next = reconcileHostNicConnections(nodes, nextNodes, edges, nodeId);
    commitSnapshot({ ...next, viewport }, '已更新节点属性。');
  }

  function handleFlowConnect(connection: { source: string; target: string }) {
    if (!canEdit || isSubmitting) {
      return;
    }

    const sourceNode = nodes.find((node) => node.id === connection.source) ?? null;
    const targetNode = nodes.find((node) => node.id === connection.target) ?? null;

    if (!sourceNode || !targetNode) {
      setStatusMessage('连线节点不存在，请重新选择。', 'warning');
      return;
    }

    const normalizedPair = normalizeManualEdgePair(sourceNode, targetNode);
    const canonicalSourceNode = normalizedPair?.fromNode ?? sourceNode;
    const canonicalTargetNode = normalizedPair?.toNode ?? targetNode;
    const existingEdge = edges.find(
      (edge) => edge.fromNodeId === canonicalSourceNode.id && edge.toNodeId === canonicalTargetNode.id,
    );

    if (existingEdge) {
      setStatusMessage(`已存在 ${sourceNode.label} -> ${targetNode.label} 的连线。`);
      return;
    }

    const validation = validateManualEdge({ sourceNode, targetNode, edges });

    if (!validation.ok) {
      setStatusMessage(validation.reason, 'warning');
      return;
    }

    const nextEdge: TemplateEdge = {
      id: `edge-${canonicalSourceNode.id}-${canonicalTargetNode.id}`,
      fromNodeId: canonicalSourceNode.id,
      toNodeId: canonicalTargetNode.id,
      relationType: 'manual',
      label: `${canonicalSourceNode.label} -> ${canonicalTargetNode.label}`,
    };
    const nextNodes =
      canonicalSourceNode.kind === 'switch' && canonicalTargetNode.kind === 'ecs'
        ? nodes.map((node) =>
            node.id === canonicalTargetNode.id && node.kind === 'ecs'
              ? syncHostNicsWithLinkedSwitch(node, canonicalSourceNode)
              : node,
          )
        : canonicalSourceNode.kind === 'switch' && canonicalTargetNode.kind === 'container'
          ? nodes.map((node) =>
              node.id === canonicalTargetNode.id && node.kind === 'container'
                ? { ...node, switchId: canonicalSourceNode.id, zoneKey: canonicalSourceNode.zoneKey }
                : node,
            )
          : nodes;

    commitSnapshot(
      { nodes: nextNodes, edges: [...edges, nextEdge], viewport },
      `已创建连线：${canonicalSourceNode.label} -> ${canonicalTargetNode.label}`,
    );
    setSelection({ nodeIds: [canonicalTargetNode.id], edgeIds: [] });
    panel.openOnSelection();
  }

  function handleDeleteSelection() {
    if (!canEdit || isSubmitting) {
      return;
    }

    const selectedNodeIds = new Set(selection.nodeIds);
    const selectedEdgeIds = new Set(selection.edgeIds);
    const deletedNodes = nodes.filter((node) => selectedNodeIds.has(node.id));
    const deletedEdges = edges.filter(
      (edge) =>
        selectedEdgeIds.has(edge.id)
        || selectedNodeIds.has(edge.fromNodeId)
        || selectedNodeIds.has(edge.toNodeId),
    );

    if (deletedNodes.length === 0 && deletedEdges.length === 0) {
      setStatusMessage('请先选择一个节点或连线，再执行删除。', 'warning');
      return;
    }

    let nextNodes = nodes.filter((node) => !selectedNodeIds.has(node.id));

    for (const deletedNode of deletedNodes) {
      nextNodes = cleanupNodeReferencesAfterDeletion(nextNodes, deletedNode);
    }

    for (const deletedEdge of deletedEdges) {
      nextNodes = cleanupEdgeReferencesAfterDeletion(nextNodes, deletedEdge);
    }

    const nextEdges = edges.filter((edge) => !deletedEdges.includes(edge));
    const message =
      deletedNodes.length === 1 && selection.edgeIds.length === 0
        ? `已删除节点：${deletedNodes[0]!.label}`
        : deletedNodes.length === 0 && deletedEdges.length === 1
          ? '已删除连线'
          : `已删除 ${deletedNodes.length} 个节点和 ${deletedEdges.length} 条连线`;

    commitSnapshot({ nodes: nextNodes, edges: nextEdges, viewport }, message);
    setSelection({ nodeIds: [], edgeIds: [] });
    panel.setOpen(false);
  }

  function handlePositionsCommit(positions: Array<{ id: string; position: { x: number; y: number } }>, nextRegions?: TopologyRegion[]) {
    if (!canEdit || isSubmitting) {
      return;
    }

    const positionsById = new Map(
      positions
        .filter(({ position }) => Number.isFinite(position.x) && Number.isFinite(position.y))
        .map(({ id, position }) => [id, position]),
    );
    const nextNodes = nodes.map((node) => {
      const position = positionsById.get(node.id);
      return position && (node.position?.x !== position.x || node.position?.y !== position.y)
        ? { ...node, position }
        : node;
    });
    if (nextNodes.every((node, index) => node === nodes[index]) && !nextRegions) return;

    commitSnapshot({ nodes: nextNodes, edges, viewport, ...(nextRegions ? { regions: nextRegions } : {}) }, '已移动选中节点。');
  }

  function handleViewportCommit(nextViewport: TopologyViewport) {
    const validatedViewport = readTopologyViewport(nextViewport);

    if (!validatedViewport) {
      return;
    }

    const currentHistory = historyRef.current!;
    historyRef.current = {
      ...currentHistory,
      present: {
        ...currentHistory.present,
        viewport: validatedViewport,
      },
    };
    setViewport(validatedViewport);
  }

  function handleLayoutAll(canvas?: TopologyLayoutSize) {
    if (!canEdit || isSubmitting || nodes.length === 0) {
      return;
    }

    try {
      commitSnapshot({ nodes: layoutTopology(nodes, edges, canvas), edges, viewport }, '');
    } catch {
      setStatusMessage('自动布局失败，请保留当前节点位置。', 'error');
    }
  }

  function handleUndo() {
    if (!canEdit || isSubmitting) return;
    restoreHistory(undoTopology(historyRef.current!), '已撤销上一步拓扑操作。');
  }

  function handleRedo() {
    if (!canEdit || isSubmitting) return;
    restoreHistory(redoTopology(historyRef.current!), '已重做上一步拓扑操作。');
  }

  async function handleDetectTopology() {
    if (!canEdit || !template || !session.token || isSubmitting) {
      return;
    }

    const invalidCustomPasswordMessage = readInvalidCustomPasswordMessage(nodes, platformImageAssets);

    if (invalidCustomPasswordMessage) {
      setStatusMessage(invalidCustomPasswordMessage, 'error');
      return;
    }

    let payload: ReturnType<typeof buildValidatedDraftPayload>;
    const isCurrentRequest = captureRequestGuard();
    const newTemplateSessionKey = workspaceStorageKey(NEW_TEMPLATE_SESSION_KEY);
    setIsSubmitting(true);
    try {
      let first: { region: string; label: string } | undefined;
      const imageById = new Map(platformImageAssets.map(asset => [asset.id, asset]));
      for (const node of nodes) {
        if (node.kind !== 'ecs' || !node.platformImageAssetId) continue;
        const region = imageById.get(node.platformImageAssetId)?.regionId;
        if (!region) continue;
        if (first && first.region !== region) throw new Error(`${first.label} 的镜像位于 ${first.region}，${node.label} 的镜像位于 ${region}。请为同一编排选择同一区域的镜像。`);
        first ??= { region, label: node.label };
      }
      let validatedNodes = nodes;
      if (currentProvider() === 'tencent_cloud') {
        validatedNodes = await Promise.all(nodes.map(async node => {
          if (node.kind !== 'ecs') return node;
          const image = node.platformImageAssetId ? imageById.get(node.platformImageAssetId) : undefined;
          if (!image || image.imageId !== node.imageId) throw new Error(`${node.label} 请选择当前账号的可用镜像。`);
          const imageError = tencentImageError(image);
          if (imageError) throw new Error(`${node.label} ${imageError}`);
          const cpu = Number(node.cpu);
          const memory = Number(node.memory);
          if (!Number.isInteger(cpu) || cpu <= 0 || !Number.isInteger(memory) || memory <= 0) throw new Error(`${node.label} 请填写有效的 CPU 和内存规格。`);
          const snapshot = await fetchInstanceTypeAvailability(apiBaseUrl, session.token!, cpu, memory, node.platformImageAssetId);
          const instanceTypes = verifiedTencentInstanceTypes(snapshot, cpu, memory);
          return { ...node, instanceType: instanceTypes[0], instanceTypeStrategy: { mode: 'prefer-list' as const, preferredInstanceTypes: instanceTypes } };
        }));
      }
      if (!isCurrentRequest()) return;
      payload = buildValidatedDraftPayload(template, validatedNodes, edges, viewport);
    } catch (error) {
      if (!isCurrentRequest()) return;
      setStatusMessage(readPersistTopologyErrorMessage(error), 'error');
      setIsSubmitting(false);
      return;
    }

    setIsSubmitting(true);

    try {
      const previousCacheKey = topologyCacheKey;
      const nextTemplate =
        template.id === 'new'
          ? await createRangeTemplate(apiBaseUrl, session.token, {
              name: template.name?.trim() || '未命名拓扑',
              description: template.description?.trim() || undefined,
              ...payload,
            })
          : await validateAndSaveRangeTemplate(apiBaseUrl, session.token, template.id, {
              ...payload,
              expectedRevision: template.revision,
            });
      if (!isCurrentRequest()) return;
      const nextCacheKey = readTopologyCacheKey(nextTemplate, nextTemplate.id);

      if (previousCacheKey && previousCacheKey !== nextCacheKey) {
        removeTopologyGraphCache(previousCacheKey);
      }

      if (template.id === 'new' && typeof window !== 'undefined') {
        window.sessionStorage.removeItem(newTemplateSessionKey);
      }

      applyTemplateState(nextTemplate);
      screenCache?.invalidate(apiBaseUrl, session.token, 'templates:');
      setStatusMessage('拓扑检测通过，已保存', 'success');

      if (template.id === 'new') {
        router.replace(`/admin/scenarios/${nextTemplate.id}`);
      }
    } catch (error) {
      if (!isCurrentRequest()) return;
      setStatusMessage(readPersistTopologyErrorMessage(error), 'error');
    } finally {
      if (isCurrentRequest()) setIsSubmitting(false);
    }
  }

  async function handlePublishTemplate() {
    if (!canPublish || !canEdit || !template || !session.token || isSubmitting) {
      return;
    }

    const invalidCustomPasswordMessage = readInvalidCustomPasswordMessage(nodes, platformImageAssets);

    if (invalidCustomPasswordMessage) {
      setStatusMessage(invalidCustomPasswordMessage, 'error');
      return;
    }

    if (template.id === 'new' || graphSignature !== savedGraphSignature) {
      setStatusMessage('请先点击“检测与保存”，再发布到平台。', 'warning');
      return;
    }

    if (template.status === 'published') {
      setStatusMessage('当前拓扑已发布到平台。');
      return;
    }

    const isCurrentRequest = captureRequestGuard();
    setIsSubmitting(true);

    try {
      const previousCacheKey = topologyCacheKey;
      const nextTemplate = await shareRangeTemplate(apiBaseUrl, session.token, template.id, {
        expectedRevision: template.revision,
      });
      if (!isCurrentRequest()) return;
      const nextCacheKey = readTopologyCacheKey(nextTemplate, nextTemplate.id);

      if (previousCacheKey && previousCacheKey !== nextCacheKey) {
        removeTopologyGraphCache(previousCacheKey);
      }

      applyTemplateState(nextTemplate);
      screenCache?.invalidate(apiBaseUrl, session.token, 'templates:');
      setStatusMessage('拓扑已发布到平台。', 'success');
    } catch (error) {
      if (!isCurrentRequest()) return;
      setStatusMessage(readPublishErrorMessage(error), 'error');
    } finally {
      if (isCurrentRequest()) setIsSubmitting(false);
    }
  }

  if (!isPageVisible) return null;

  if (!template && session.isReady && !session.token) {
    return (
      <section className="admin-panel admin-login-panel">
        <h2>请先登录管理员后台</h2>
        <p className="admin-empty">当前没有有效会话，无法打开编排中心页。</p>
        <AdminRouteLink href="/admin/login">返回登录页</AdminRouteLink>
      </section>
    );
  }

  if (!template) {
    if (loadError) {
      return (
        <section className="admin-panel">
          {returnTo ? <WorkbenchResourceContext onReturn={leave.close} /> : null}
          <AdminNotice tone="error" className="mb-3">编排模板加载失败：{loadError}</AdminNotice>
          <Button type="button" onClick={() => setLoadAttempt((attempt) => attempt + 1)}>重试加载</Button>
          <AdminRouteLink href={listReturnTo}>返回编排中心</AdminRouteLink>
        </section>
      );
    }
    return <>{returnTo && <WorkbenchResourceContext onReturn={leave.close} />}<AdminRoutePlaceholder label="正在读取编排模板" /></>;
  }

  return (
    <section className="template-editor-screen">
      <header data-slot="admin-page-header">
        <div className="template-editor-toolbar-copy admin-page-header-copy">
          <div className="template-editor-toolbar-identity">
            <h1 title={template.name ?? template.slug}>{template.name ?? template.slug}</h1>
            <Badge className="template-editor-toolbar-status" variant={template.status === 'published' ? 'default' : 'outline'}>
              {template.status === 'published' ? '已发布' : '私有'}
            </Badge>
            {!canEdit && <Badge variant="outline">只读</Badge>}
            {feedback ? (
              <AdminNotice className="template-editor-feedback" tone={feedback.tone} role="status" title={feedback.message}>
                {feedback.message}
              </AdminNotice>
            ) : null}
          </div>
        </div>
        <div className="template-editor-toolbar-actions" data-slot="admin-page-header-actions">
          {rawListReturn || !returnTo ? <Button size="sm" variant="outline" onClick={leave.close}>返回编排中心</Button> : <WorkbenchResourceContext onReturn={leave.close} />}
          {canEdit ? <>
          <Button
            className="border border-destructive/40 bg-card hover:bg-destructive/10 hover:text-destructive"
            disabled={!canEdit || (selection.nodeIds.length === 0 && selection.edgeIds.length === 0) || isSubmitting}
            onClick={handleDeleteSelection}
            size="sm"
            type="button"
            variant="destructive"
          >
            删除选中
          </Button>
          <Button
            disabled={!canEdit || isSubmitting}
            onClick={() => void handleDetectTopology()}
            size="sm"
            type="button"
            variant="outline"
          >
            检测与保存
          </Button>
          <Button
            disabled={!canPublish || !canEdit || isSubmitting}
            onClick={() => void handlePublishTemplate()}
            size="sm"
            type="button"
          >
            发布到平台
          </Button>
          </> : null}
        </div>
      </header>

      {leave.confirmation}
      <div className="template-editor-grid">
        <TopologyFlowCanvas
          mode={canEdit ? 'edit' : 'readonly'}
          editingDisabled={isSubmitting}
          showContainer={currentProvider() === 'openstack'}
          canUndo={history.past.length > 0}
          canRedo={history.future.length > 0}
          nodes={nodes}
          edges={edges}
          regions={regions}
          onRegionsChange={handleRegionsChange}
          viewport={viewport}
          onAddNode={handleAddNode}
          onConnect={handleFlowConnect}
          onDeleteSelection={handleDeleteSelection}
          onLayoutAll={handleLayoutAll}
          onNodeActivate={handleFlowNodeActivate}
          onPositionsCommit={handlePositionsCommit}
          onRedo={handleRedo}
          onSelectionChange={handleSelectionChange}
          onUndo={handleUndo}
          onViewportCommit={handleViewportCommit}
          selection={selection}
        />
        {selectedNode && panel.mobile && !panel.open && <NodePropertyTrigger label={selectedNode.label} onOpen={() => panel.setOpen(true)} />}
        {selectedNode && panel.open ? (
          <TemplatePropertyPanel
            readOnly={!canEdit || isSubmitting}
            selectedNode={selectedNode}
            allNodes={nodes}
            platformImageAssets={platformImageAssets}
            instanceTypeAvailability={selectedEcsNode ? instanceTypeAvailability : null}
            linkedSwitchIdsByHostId={linkedSwitchIdsByHostId}
            cloudProvider={currentProvider()}
            openStackFlavors={openStackFlavors}
            openStackContainerImages={openStackContainerImages}
            onUpdateNode={handleUpdateNode}
            onClose={() => panel.setOpen(false)}
          />
        ) : null}
      </div>
    </section>
  );
}
