'use client';

import { useAdminRouter } from '@/components/admin/shared/admin-route-link';
import { AdminNotice } from './shared/admin-notice';
import React from 'react';
import { defaultSwitchCidr as readDefaultSwitchCidr, nextAvailableGraphId } from '@aliyun-cyber-range/scenario-runtime';
import dynamic from 'next/dynamic';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useUnsavedChanges } from './use-unsaved-changes';
import { WorkbenchResourceContext, workbenchReturnHref } from './shared/workbench-resource-context';

import { Button } from '@/components/ui/button';
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';

import {
  applyRangeInstanceDraft,
  fetchInstanceTypeAvailability,
  fetchPlatformImages,
  fetchProvisionJobDetail,
  fetchRangeInstanceDetail,
  issueOpenStackContainerProxySession,
  resolveSameOriginContainerProxyUrl,
  runRangeInstanceNodeAction,
  saveRangeInstanceDraft,
  previewRangeInstanceDraft,
  saveRangeInstanceAsTemplate,
  triggerRangeAction,
  fetchRangeRecoveryStatus,
  previewRangeInstanceNodeReset,
  resetRangeInstanceNode,
  AdminApiError,
  type RangeNodeResetOperation,
} from '../../lib/admin-api';
import { useAdminScreenCache } from '../../lib/admin-screen-cache';
import { startVisibilityPolling } from '@/lib/visibility-polling';
import { instanceTypeLookupError, tencentImageError, verifiedTencentInstanceTypes } from '@/lib/cloud-execution-policy';
import { readCloudWorkspaceSelection } from '@/lib/cloud-workspace-selection';
import { readAdminSession } from '@/lib/admin-auth-storage';
import { beginRangeRecoveryIntent, clearRangeRecoveryIntent, readRangeRecoveryIntent, type RangeRecoveryIntent } from '@/lib/range-recovery-intent';
import { useCloudWorkspace } from './cloud-workspace-provider';
import { formatAdminDateTime, isUnauthorizedAdminError } from '../../lib/admin-screen';
import type {
  InstanceTypeAvailabilitySnapshot,
  PlatformAccessEntry,
  PlatformImageAsset,
  RangeInstanceDetail,
  RangeInstanceChangePreview,
  RangeRecoverySummary,
  RangeNodeResetPreview,
} from '../../lib/admin-types';
import { resolvePreferredInstanceTypes } from '../../lib/instance-type-catalog';
import {
  findDuplicateDnatExternalPorts,
  type EcsTemplateNode,
  type SwitchTemplateNode,
  type TemplateNode,
} from '../../lib/scenario-graph';
import { nextAvailableSwitchCidr, reconcileHostNicConnections } from '../../lib/scenario-graph-linking';
import { INSTANCE_TOPOLOGY_SCHEMA_VERSION, readNodeLabel, readTopologyGraphDraft } from './range-runtime-graph';
import { readHostDns } from '../../lib/host-dns';
import { buildTemplateImageOsHints, buildTopologyDraftPayload } from '../../lib/topology-draft-payload';
import { RangeInstanceNodeDirectory, type RangeNodeDnsVerification } from './range-instance-node-directory';
import { PlatformMappedEntryCell, isPlatformPortMappingMode } from './shared/platform-port-mappings';
import { ContainerExecTerminalDialog } from './container-exec-terminal-dialog';
import { VmVncDialog } from './vm-vnc-dialog';
import { RangeInstanceDetailContentLoading, RangeInstanceTopologyLoading } from './range-instance-detail-loading';
import './template-editor/topology-workbench.css';
import { AsyncContentState } from './shared/async-content-state';
import { ReadAdminRouteQuery, useAdminRouteIsActive, type AdminRouteQuery } from './admin-page-cache';
import { AdminDialog } from './shared/admin-dialog';
import { AdminPageHeader } from './shared/admin-page-header';
import { rangeListReturnHref, teachingContextLabel } from '@/lib/instance-list-source';
import { AdminActionNotice } from './shared/admin-action-notice';
import { InstancePowerBadge, InstancePowerMenu } from './instance-power-menu';
import { packedImageTaskIdFromError, isPackedImageSubmissionUnconfirmed } from '../../lib/admin-api';
import { ConfirmActionDialog } from './shared/confirm-action-dialog';
import { Input } from '@/components/ui/input';
import { readTopologyRegions, topologyRegionFields, type TopologyRegion } from '@aliyun-cyber-range/scenario-runtime';
import type { TemplateEdge } from './template-editor/template-editor-screen';
import { readTopologyViewport, writeTopologyViewport } from './template-editor/topology-flow-adapter';
import {
  createTopologyHistory,
  pushTopologySnapshot,
  readTopologyGraphSignature,
  redoTopology,
  undoTopology,
  type TopologyHistory,
} from './template-editor/topology-flow-history';
import { layoutTopology, type TopologyLayoutSize } from './template-editor/topology-flow-layout';
import { clearTopologyObjects, hasSameTopologySelection } from './template-editor/topology-flow-types';
import type {
  TopologySelection,
  TopologySnapshot,
  TopologyViewport,
} from './template-editor/topology-flow-types';
import { useAdminSession } from './use-admin-session';
import { canUseRangePermission } from '@/lib/admin-modules';

type RangeInstanceDetailScreenProps = {
  rangeId: string;
  apiBaseUrl?: string;
};

type WorkbenchTab = 'directory' | 'topology';
type NodeActionName = 'start' | 'stop' | 'reboot' | 'open-vnc' | 'reset' | 'pack-image' | 'verify-dns';

const WorkspaceRangeNodesDialog = dynamic(() => import('./workspace-range-nodes-dialog').then(module => module.WorkspaceRangeNodesDialog));
const WorkspaceRangeReleaseDialog = dynamic(() => import('./workspace-range-release-dialog').then(module => module.WorkspaceRangeReleaseDialog));
const PackedImageTasksDialog = dynamic(() => import('./packed-image-tasks-dialog').then(module => module.PackedImageTasksDialog));
const RangeChangePreviewDialog = dynamic(() => import('./range-change-preview-dialog').then(module => module.RangeChangePreviewDialog));
const RangeNodeResetDialog = dynamic(() => import('./range-node-reset-dialog').then(module => module.RangeNodeResetDialog));

let topologyWorkspaceRequest: Promise<typeof import('./range-instance-topology-workspace')['RangeInstanceTopologyWorkspace']> | null = null;

export function preloadRangeInstanceTopologyWorkspace() {
  if (!topologyWorkspaceRequest) {
    topologyWorkspaceRequest = import('./range-instance-topology-workspace')
      .then(({ RangeInstanceTopologyWorkspace: Component }) => Component)
      .catch((error) => {
        topologyWorkspaceRequest = null;
        throw error;
      });
  }
  return topologyWorkspaceRequest;
}

const RangeInstanceTopologyWorkspace = dynamic(
  preloadRangeInstanceTopologyWorkspace,
  {
    ssr: false,
    loading: RangeInstanceTopologyLoading,
  },
);

type WorkbenchNode = {
  id: string;
  label: string;
  kind: string;
  statusLabel: string;
  cloudStatus?: string;
  dns?: EcsTemplateNode['dns'];
  dnsVerification?: RangeNodeDnsVerification;
  httpProxyEnabled?: boolean;
  ipAddresses?: string[];
  publicEntry?: { address: string; ports: string[] };
  mappedEntries?: PlatformAccessEntry[];
  hideRawPublicEntry?: boolean;
  subnetCidrs?: string[];
  specLabel?: string;
  typeLabel?: string;
  account?: string;
  password?: string;
  hostName?: string;
  imageName?: string;
  cpu?: number;
  memory?: number;
  subtitle?: string;
  cidr?: string;
  purpose?: string;
  routeRole?: string;
  egressType?: string;
  aclRuleCount?: number;
  dnatCount?: number;
  snatEnabled?: boolean;
  x?: number;
  y?: number;
};

type PackImageDialogDraft = {
  nodeId: string;
  displayName: string;
  defaultHostName: string;
  defaultPassword: string;
  description: string;
};

function readNodeKind(node: Record<string, unknown>) {
  return typeof node.kind === 'string' ? node.kind : 'unknown';
}

function readRecoveryCategoryLabel(category: RangeRecoverySummary['category']) {
  switch (category) {
    case 'capacity':
      return '云容量';
    case 'quota':
      return '云配额';
    case 'credentials':
      return '凭据/权限';
    case 'provider_setup':
      return '云账号配置';
    case 'template_blueprint':
      return '模板定义';
    default:
      return '未分类';
  }
}

function getStatusLabel(status: string) {
  if (status === 'running') {
    return '运行中';
  }

  if (status === 'pending_create' || status === 'creating') {
    return '创建中';
  }

  if (status === 'pending_destroy' || status === 'destroying') {
    return '销毁中';
  }

  if (status === 'destroyed') {
    return '已销毁';
  }

  if (status === 'create_failed') {
    return '创建失败';
  }

  if (status === 'destroy_failed') {
    return '销毁失败';
  }

  return status;
}

function getCloudStatusLabel(status?: string | null) {
  if (status === 'Running') {
    return '运行中';
  }

  if (status === 'Starting') {
    return '开机中';
  }

  if (status === 'Stopping') {
    return '关机中';
  }

  if (status === 'Stopped') {
    return '已关机';
  }

  if (status === 'Rebooting') {
    return '重启中';
  }

  return null;
}

function getTypeLabel(kind: string) {
  if (kind === 'ecs') {
    return '虚拟主机';
  }

  if (kind === 'container') {
    return '容器';
  }

  if (kind === 'switch') {
    return '交换机';
  }

  if (kind === 'router') {
    return '路由器';
  }

  return kind;
}

function formatNetworkRuleSummary(detail: RangeInstanceDetail | null) {
  if (detail?.resourceSummary?.mode !== 'opentofu') {
    return '暂无已下发网络规则';
  }

  const dnatCount = Object.keys(detail.resourceSummary.dnatEntryIds ?? {}).length;
  const snatCount = Object.keys(detail.resourceSummary.snatEntryIds ?? {}).length;

  return `DNAT 已下发 ${dnatCount} 条 / SNAT 已下发 ${snatCount} 条`;
}

function readScenarioTemplateSpec(detail: RangeInstanceDetail | null) {
  const candidate =
    (detail?.draftScenarioTemplateSpec as Record<string, unknown> | null) ??
    (detail?.runtimeScenarioTemplateSpec as Record<string, unknown> | null) ??
    null;

  return candidate && typeof candidate === 'object' ? candidate : null;
}

function readHostSpec(detail: RangeInstanceDetail | null, nodeId: string) {
  const spec = readScenarioTemplateSpec(detail);
  const hosts = Array.isArray(spec?.hosts) ? (spec?.hosts as Array<Record<string, unknown>>) : [];

  return hosts.find((host) => host.key === nodeId) ?? null;
}

function readPrivateIps(
  node: Record<string, unknown>,
  hostSpec: Record<string, unknown> | null,
): string[] {
  const privateIps: string[] = [];

  function addIp(value: unknown) {
    if (typeof value !== 'string') {
      return;
    }

    const ip = value.trim();

    if (ip && !ip.includes('/') && !privateIps.includes(ip)) {
      privateIps.push(ip);
    }
  }

  function addSecondaryNetworkInterfaces(value: unknown) {
    if (!Array.isArray(value)) {
      return;
    }

    value.forEach((networkInterface) => {
      if (!networkInterface || typeof networkInterface !== 'object') {
        return;
      }

      const nic = networkInterface as Record<string, unknown>;
      addIp(nic.privateIp);

      if (Array.isArray(nic.secondaryIps)) {
        nic.secondaryIps.forEach(addIp);
      }
    });
  }

  const primaryNic = Array.isArray(node.nics) ? node.nics[0] : null;
  addIp(primaryNic && typeof primaryNic === 'object' ? (primaryNic as Record<string, unknown>).privateIp : node.privateIp);
  addIp(node.privateIp);
  addSecondaryNetworkInterfaces(node.nics);
  addSecondaryNetworkInterfaces(node.networkInterfaces);
  addSecondaryNetworkInterfaces(hostSpec?.networkInterfaces);

  if (privateIps.length === 0) {
    addIp(hostSpec?.primaryPrivateIp);
  }

  return privateIps;
}

function readZoneSpec(detail: RangeInstanceDetail | null, zoneKey: string | undefined) {
  if (!zoneKey) {
    return null;
  }

  const spec = readScenarioTemplateSpec(detail);
  const zones = Array.isArray(spec?.networkZones) ? (spec?.networkZones as Array<Record<string, unknown>>) : [];

  return zones.find((zone) => zone.key === zoneKey) ?? null;
}

function readScenarioName(detail: RangeInstanceDetail | null) {
  const spec = readScenarioTemplateSpec(detail);
  const metadata = spec?.metadata;

  if (metadata && typeof metadata === 'object') {
    const name = (metadata as Record<string, unknown>).name;
    if (typeof name === 'string' && name.trim()) {
      return name.trim();
    }
  }

  return detail?.templateNameSnapshot?.trim() || '未知场景';
}

function detectDefaultAccount(node: Record<string, unknown>) {
  const imageName = String(node.imageName ?? node.imageId ?? node.image ?? '').toLowerCase();
  return imageName.includes('windows') ? 'Administrator' : 'root';
}

function readNodeAccount(node: Record<string, unknown>, detail: RangeInstanceDetail | null, nodeId: string) {
  if (typeof node.account === 'string' && node.account.trim()) {
    return node.account.trim();
  }

  if (nodeId) {
    const runtimeAccount = detail?.runtimeCredentials?.[nodeId]?.username;
    if (typeof runtimeAccount === 'string' && runtimeAccount.trim()) {
      return runtimeAccount.trim();
    }
  }

  return detectDefaultAccount(node);
}

function readNodeCredential(
  node: Record<string, unknown>,
  detail: RangeInstanceDetail | null,
  nodeId: string,
) {
  if (typeof node.password === 'string' && node.password.trim()) {
    return node.password.trim();
  }

  if (nodeId) {
    const runtimePassword = detail?.runtimeCredentials?.[nodeId]?.password;
    if (typeof runtimePassword === 'string' && runtimePassword.trim()) {
      return runtimePassword.trim();
    }
  }

  return '';
}

function readDefaultPackImageName(nodeLabel: string) {
  const suffix = new Date().toISOString().replace(/[-:TZ.]/g, '').slice(0, 12);
  return `${nodeLabel || 'ecs'}-snapshot-${suffix}`;
}


function readDefaultNodeLabel(kind: TemplateNode['kind'], ordinal: number) {
  if (kind === 'router') {
    return 'Router';
  }

  return kind === 'switch' ? `交换机 ${ordinal}` : `ECS ${ordinal}`;
}

function createNodePosition(kind: TemplateNode['kind'], ordinal: number) {
  const columnX = kind === 'router' ? 120 : kind === 'switch' ? 360 : 620;
  const rowOffset = Math.floor(Math.max(ordinal - 1, 0) / 3) * 150;
  const staggerOffset = ((Math.max(ordinal - 1, 0) % 3) - 1) * 24;

  return {
    x: columnX,
    y: 180 + rowOffset + staggerOffset,
  };
}

function createDefaultSwitchNode(id: string, label: string, ordinal: number): SwitchTemplateNode {
  return {
    id,
    kind: 'switch',
    label,
    position: createNodePosition('switch', ordinal),
    zoneKey: `zone-${ordinal}`,
    cidr: readDefaultSwitchCidr(ordinal),
    purpose: 'business-zone',
    description: '',
    aclRules: [],
    nat: {
      snatEnabled: false,
      dnatMappings: [],
    },
  };
}

function createDefaultEcsNode(id: string, label: string, ordinal: number, provider: 'alibaba_cloud' | 'tencent_cloud' | 'openstack' = 'alibaba_cloud'): EcsTemplateNode {
  const preferredInstanceTypes = provider === 'tencent_cloud' || provider === 'openstack' ? [] : resolvePreferredInstanceTypes(2, 2);

  return {
    id,
    kind: 'ecs',
    label,
    position: createNodePosition('ecs', ordinal),
    instanceName: label,
    hostName: `ecs-${ordinal}`,
    zoneKey: 'core',
    role: 'host',
    privateIp: '',
    customPassword: '',
    exposePublic: false,
    image: '',
    imageName: '',
    imageId: '',
    cpu: 2,
    memory: 2,
    description: '',
    bootPriority: 1,
    bootWaitSeconds: 0,
    dnatMappings: [],
    networkInterfaces: [{ zoneKey: 'core', privateIp: '' }],
    portGroups: [],
    nics: [{
      id: `${id}-nic-1`,
      switchId: '',
      privateIp: '',
      secondaryIps: [],
      securityGroupRules: [],
    }],
    initScript: '',
    imageStrategy: { mode: 'fixed' },
    instanceType: preferredInstanceTypes[0],
    instanceTypeStrategy: preferredInstanceTypes.length > 0
      ? { mode: 'prefer-list', preferredInstanceTypes: [...preferredInstanceTypes] }
      : { mode: 'auto', preferredInstanceTypes: [] },
  };
}

function syncHostNicsWithLinkedSwitch(hostNode: EcsTemplateNode, switchNode: SwitchTemplateNode): EcsTemplateNode {
  const nics = hostNode.nics && hostNode.nics.length > 0
    ? hostNode.nics
    : [{
        id: `${hostNode.id}-nic-1`,
        switchId: '',
        privateIp: '',
        secondaryIps: [],
        securityGroupRules: [],
      }];
  const linkedNicIndex = nics.findIndex((nic) => nic.switchId === switchNode.id);

  if (linkedNicIndex >= 0) {
    return linkedNicIndex === 0 && hostNode.zoneKey !== switchNode.zoneKey
      ? { ...hostNode, zoneKey: switchNode.zoneKey }
      : hostNode;
  }

  const emptyNicIndex = nics.findIndex((nic) => !nic.switchId);

  if (emptyNicIndex >= 0) {
    return {
      ...hostNode,
      ...(emptyNicIndex === 0 ? { zoneKey: switchNode.zoneKey } : {}),
      nics: nics.map((nic, index) => index === emptyNicIndex ? { ...nic, switchId: switchNode.id } : nic),
    };
  }

  return {
    ...hostNode,
    nics: [
      ...nics,
      {
        id: nextAvailableGraphId(`${hostNode.id}-nic`, nics.map((nic) => nic.id)),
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
        nics: (node.nics ?? []).map((nic) => nic.switchId === deletedNode.id ? { ...nic, switchId: '' } : nic),
      } satisfies TemplateNode;
    }

    if (deletedNode.kind === 'ecs' && node.kind === 'switch') {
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

function cleanupEdgeReferencesAfterDeletion(nodes: TemplateNode[], edge: TemplateEdge) {
  const sourceNode = nodes.find((node) => node.id === edge.fromNodeId) ?? null;
  const targetNode = nodes.find((node) => node.id === edge.toNodeId) ?? null;
  const switchNode = sourceNode?.kind === 'switch' ? sourceNode : targetNode?.kind === 'switch' ? targetNode : null;
  const hostNode = sourceNode?.kind === 'ecs' ? sourceNode : targetNode?.kind === 'ecs' ? targetNode : null;

  if (!switchNode || !hostNode) {
    return nodes;
  }

  return nodes.map((node) =>
    node.id === hostNode.id && node.kind === 'ecs'
      ? {
          ...node,
          nics: (node.nics ?? []).map((nic) => nic.switchId === switchNode.id ? { ...nic, switchId: '' } : nic),
        }
      : node,
  );
}

function restoreDeployedHostDefinitions(nodes: TemplateNode[], runtimeGraph: Record<string, unknown> | null | undefined): TemplateNode[] {
  const deployedNodes = (Array.isArray(runtimeGraph?.nodes) ? runtimeGraph.nodes : []) as TemplateNode[];
  const deployed = new Map(deployedNodes.filter((node) => node.kind === 'ecs').map((node) => [node.id, node]));
  return nodes.map((node) => {
    const original = deployed.get(node.id);
    if (node.kind !== 'ecs' || original?.kind !== 'ecs') return node;
    return { ...original, ...(node.position ? { position: node.position } : {}),
      ...(original.nics ? { nics: original.nics.map((nic) => {
        const edited = node.nics?.find((current) => current.id === nic.id);
        return { ...nic, ...(edited ? { securityGroupRules: edited.securityGroupRules,
          ...(edited.securityGroupRulesMode !== undefined ? { securityGroupRulesMode: edited.securityGroupRulesMode } : {}),
        } : {}) };
      }) } : {}),
    };
  });
}

function readDirectoryNetwork(nodeId: string, graph: Record<string, unknown>, detail: RangeInstanceDetail | null) {
  const nodes = Array.isArray(graph.nodes) ? graph.nodes as Array<Record<string, unknown>> : [];
  const node = nodes.find((item) => item.id === nodeId);
  const switches = nodes.filter((item) => item.kind === 'switch');
  const switchIds = new Set<string>();
  for (const nic of Array.isArray(node?.nics) ? node.nics : []) {
    if (typeof nic.switchId === 'string') switchIds.add(nic.switchId);
  }
  for (const edge of Array.isArray(graph.edges) ? graph.edges : []) {
    if (edge.toNodeId === nodeId && typeof edge.fromNodeId === 'string') switchIds.add(edge.fromNodeId);
    if (edge.fromNodeId === nodeId && typeof edge.toNodeId === 'string') switchIds.add(edge.toNodeId);
  }
  const host = readHostSpec(detail, nodeId);
  const zoneKeys = new Set([node?.zoneKey, host?.zoneKey]);
  const linkedSwitches = switches.filter((item) => switchIds.has(String(item.id)));
  const subnetCidrs = (linkedSwitches.length ? linkedSwitches : switches.filter((item) => item.zoneKey && zoneKeys.has(item.zoneKey)))
    .flatMap((item) => typeof item.cidr === 'string' ? [item.cidr] : []);
  if (subnetCidrs.length === 0) {
    for (const nic of Array.isArray(host?.networkInterfaces) ? host.networkInterfaces : []) {
      const zone = readZoneSpec(detail, nic.zoneKey);
      if (typeof zone?.cidr === 'string') subnetCidrs.push(zone.cidr);
    }
    for (const zoneKey of zoneKeys) {
      const zone = readZoneSpec(detail, typeof zoneKey === 'string' ? zoneKey : undefined);
      if (typeof zone?.cidr === 'string') subnetCidrs.push(zone.cidr);
    }
  }

  // Directory entry points reflect the deployed runtime, not an unapplied local draft.
  const compiled = detail?.runtimeCompiledProvisionSpec;
  const runtimeNodes = Array.isArray(detail?.runtimeTopologyGraph?.nodes)
    ? detail.runtimeTopologyGraph.nodes as Array<Record<string, unknown>> : [];
  const mappings = Array.isArray(compiled?.dnatEntries) ? (compiled.dnatEntries as Array<Record<string, unknown>>).filter((entry) => entry.hostKey === nodeId)
    : runtimeNodes.flatMap((item) => {
      const nat = item.nat && typeof item.nat === 'object' ? item.nat as Record<string, unknown> : null;
      return item.kind === 'switch' && Array.isArray(nat?.dnatMappings)
        ? (nat.dnatMappings as Array<Record<string, unknown>>).filter((mapping) => mapping.targetHostId === nodeId) : [];
    });
  const deployedIds = detail?.resourceSummary?.dnatEntryIds;
  const ports = mappings.filter((mapping) =>
    typeof mapping.externalPort === 'number' && Number.isInteger(mapping.externalPort) && mapping.externalPort > 0 && mapping.externalPort <= 65535 &&
    typeof mapping.internalPort === 'number' && Number.isInteger(mapping.internalPort) && mapping.internalPort > 0 && mapping.internalPort <= 65535 &&
    (mapping.protocol === 'tcp' || mapping.protocol === 'udp') &&
    (deployedIds == null || Boolean(deployedIds[`dnat-${nodeId}-${mapping.protocol}-${mapping.externalPort}`])),
  ).map((mapping) => `${String(mapping.protocol).toUpperCase()} ${mapping.externalPort} → ${mapping.internalPort}`);
  const usePlatformPortMapping = isPlatformPortMappingMode(detail);
  const address = detail?.accessEntry?.publicIp?.trim();
  return {
    subnetCidrs: [...new Set(subnetCidrs)],
    publicEntry: !usePlatformPortMapping && address && ports.length > 0 ? { address, ports: [...new Set(ports)] } : undefined,
  };
}

function matchRangeNodePortMappings(
  nodeId: string,
  detail: RangeInstanceDetail | null,
): PlatformAccessEntry[] {
  const entries = detail?.platformPortMappings ?? [];
  if (!entries.length) return [];
  const dnatPrefix = `dnat-${nodeId}-`;
  return entries.filter((entry) => {
    const key = entry.nodeKey?.trim() || '';
    if (!key) return false;
    return key === nodeId || key.startsWith(dnatPrefix) || key.endsWith(`-${nodeId}`);
  });
}

function readWorkbenchNodesFromGraph(
  graph: Record<string, unknown> | null | undefined,
  detail: RangeInstanceDetail | null,
): WorkbenchNode[] {
  if (!graph || typeof graph !== 'object') {
    return [];
  }

  const nodes = graph.nodes;

  if (!Array.isArray(nodes)) {
    return [];
  }

  return nodes.flatMap((value) => {
    if (!value || typeof value !== 'object') {
      return [];
    }

    const node = value as Record<string, unknown>;
    const id = typeof node.id === 'string' ? node.id : '';
    const kind = readNodeKind(node);
    const hostSpec = readHostSpec(detail, id);
    const zoneKey =
      (typeof node.zoneKey === 'string' ? node.zoneKey : undefined) ??
      (hostSpec && typeof hostSpec.zoneKey === 'string' ? hostSpec.zoneKey : undefined);
    const zoneSpec = readZoneSpec(detail, zoneKey);
    const ipAddresses =
      kind === 'ecs'
        ? readPrivateIps(node, hostSpec)
        : kind === 'container' && typeof node.fixedIp === 'string' && node.fixedIp.trim()
          ? [node.fixedIp.trim()]
          : kind === 'switch' && typeof node.cidr === 'string'
            ? [node.cidr]
            : [];
    const cloudStatus = detail?.powerControl?.hosts?.[id]?.status ?? detail?.nodeStatuses?.[id] ?? undefined;
    const deployedNodes = Array.isArray(detail?.runtimeTopologyGraph?.nodes) ? detail.runtimeTopologyGraph.nodes as Array<Record<string, unknown>> : [];
    const deployedNode = deployedNodes.find((item) => item.id === id);
    const statusLabel = kind === 'ecs' || kind === 'container' ? getCloudStatusLabel(cloudStatus) ?? getStatusLabel(detail?.status ?? 'unknown') : getStatusLabel(detail?.status ?? 'unknown');
    const publicAccess = node.publicAccess && typeof node.publicAccess === 'object' ? (node.publicAccess as { mode?: string }) : null;
    const httpProxyEnabled = kind === 'container' && publicAccess?.mode === 'http_proxy';
    const usePlatformPortMapping = isPlatformPortMappingMode(detail);
    const nodeMappedEntries = usePlatformPortMapping && (kind === 'ecs' || kind === 'container')
      ? matchRangeNodePortMappings(id, detail)
      : [];

    if (!id) {
      return [];
    }

    return [
      {
        id,
        label: readNodeLabel(node),
        kind,
        statusLabel,
        cloudStatus,
        ...(kind === 'ecs' ? { dns: readHostDns(deployedNode?.dns), dnsVerification: detail?.dnsVerification?.[id] } : {}),
        ipAddresses,
        ...(kind === 'ecs' ? readDirectoryNetwork(id, graph, detail) : {}),
        ...(usePlatformPortMapping ? { hideRawPublicEntry: true } : {}),
        ...(nodeMappedEntries.length > 0 ? { mappedEntries: nodeMappedEntries } : {}),
        ...(httpProxyEnabled ? { httpProxyEnabled: true } : {}),
        specLabel:
          kind === 'ecs'
            ? `${node.cpu ?? 0} 核 / ${node.memory ?? 0} G`
            : kind === 'container'
              ? `${node.cpuLimit ?? 1} 核 / ${node.memoryLimitMb ?? 512} MB`
              : kind === 'switch'
                ? (typeof node.cidr === 'string' ? node.cidr : '网络节点')
                : 'VPC 路由',
        typeLabel: getTypeLabel(kind),
        account: kind === 'ecs' ? readNodeAccount(node, detail, id) : '-',
        password: kind === 'ecs' ? readNodeCredential(node, detail, id) : '-',
        hostName: typeof node.hostName === 'string' ? node.hostName : undefined,
        imageName:
          kind === 'container'
            ? (typeof node.image === 'string' ? node.image : undefined)
            : (typeof node.imageName === 'string' ? node.imageName : typeof node.imageId === 'string' ? node.imageId : undefined),
        cpu: typeof node.cpu === 'number' ? node.cpu : undefined,
        memory: typeof node.memory === 'number' ? node.memory : undefined,
        subtitle:
          kind === 'ecs'
            ? ipAddresses.join(', ') || '未配置私网IP'
            : kind === 'switch'
              ? (typeof node.cidr === 'string' ? node.cidr : '交换机')
              : 'VPC 根节点',
        cidr: typeof node.cidr === 'string' ? node.cidr : undefined,
        purpose:
          typeof node.purpose === 'string'
            ? node.purpose
            : zoneSpec && typeof zoneSpec.purpose === 'string'
              ? zoneSpec.purpose
              : undefined,
        routeRole: typeof node.routeRole === 'string' ? node.routeRole : undefined,
        egressType: typeof node.egressType === 'string' ? node.egressType : undefined,
        aclRuleCount: Array.isArray(node.aclRules) ? node.aclRules.length : 0,
        dnatCount:
          node.nat && typeof node.nat === 'object' && Array.isArray((node.nat as Record<string, unknown>).dnatMappings)
            ? ((node.nat as Record<string, unknown>).dnatMappings as unknown[]).length
            : 0,
        snatEnabled:
          node.nat && typeof node.nat === 'object' && typeof (node.nat as Record<string, unknown>).snatEnabled === 'boolean'
            ? ((node.nat as Record<string, unknown>).snatEnabled as boolean)
            : undefined,
        x:
          node.position && typeof node.position === 'object' && typeof (node.position as Record<string, unknown>).x === 'number'
            ? ((node.position as Record<string, unknown>).x as number)
            : undefined,
        y:
          node.position && typeof node.position === 'object' && typeof (node.position as Record<string, unknown>).y === 'number'
            ? ((node.position as Record<string, unknown>).y as number)
            : undefined,
      },
    ];
  });
}

export function RangeInstanceDetailScreen(props: RangeInstanceDetailScreenProps) {
  return <ReadAdminRouteQuery>{query => <RangeInstanceDetailScreenRoute {...props} query={query} />}</ReadAdminRouteQuery>;
}

function RangeInstanceDetailScreenRoute({ rangeId, apiBaseUrl = 'http://localhost:3001', query }: RangeInstanceDetailScreenProps & { query: AdminRouteQuery }) {
  const router = useAdminRouter();
  const workbenchReturn = workbenchReturnHref(query.get('returnTo'));
  const listReturnParam = query.get('listReturnTo');
  const listReturn = listReturnParam === '/admin/ranges' || listReturnParam?.startsWith('/admin/ranges?')
    ? rangeListReturnHref(new URLSearchParams(listReturnParam.slice('/admin/ranges?'.length)), workbenchReturn)
    : null;
  const returnTo = listReturn ?? workbenchReturn;
  const session = useAdminSession();
  const workspace = useCloudWorkspace()?.workspace;
  const sharedScreenCache = useAdminScreenCache();
  // Enforced responses may contain credentials and stay within this mounted detail.
  const screenCache = session.profile?.rbacMode === 'enforce' ? null : sharedScreenCache;
  const permissionContext = { workspaceId: workspace?.id ?? session.profile?.cloudWorkspaceId };
  const permitted = (permission: string) => canUseRangePermission(session.profile, permission, permissionContext);
  const canReadDetail = permitted('range.orchestration.read');
  const accessKey = JSON.stringify([session.profile?.rbacMode, session.profile?.cloudWorkspaceId,
    session.profile?.isPlatformManager, session.profile?.modules, session.profile?.permissionGrants,
    workspace?.isReadOnly, workspace?.capabilities]);
  const isPageActive = useAdminRouteIsActive(`/admin/ranges/${encodeURIComponent(rangeId)}`);
  const resourceKey = `range-instance-detail:${rangeId}:${session.profile?.id ?? 'current-session'}:${session.profile?.role ?? ''}`;
  const identityKey = `${apiBaseUrl}\u0000${session.profile?.id ?? 'current-session'}\u0000${session.profile?.role ?? ''}\u0000${rangeId}\u0000${workspace?.id ?? readCloudWorkspaceSelection() ?? ''}\u0000${accessKey}`;
  const scopeSession = readAdminSession();
  const scopeKey = `${identityKey}\u0000${session.token}\u0000${scopeSession?.sessionGeneration ?? ''}`;
  const scopeRef = useRef(scopeKey);
  scopeRef.current = scopeKey;
  const packIdentityRef = useRef(identityKey);
  packIdentityRef.current = identityKey;
  const packPendingRef = useRef<string | null>(null);
  const recoveryScope = { apiBaseUrl, userId: session.profile?.id ?? '', workspaceId: workspace?.id ?? readCloudWorkspaceSelection() ?? '', rangeId };
  const recoveryContextRef = useRef({ scope: scopeKey });
  if (recoveryContextRef.current.scope !== scopeKey) recoveryContextRef.current = { scope: scopeKey };
  const previousIdentityRef = useRef(identityKey);
  const mountedRef = useRef(true);
  useEffect(() => { mountedRef.current = true; return () => { mountedRef.current = false; }; }, []);
  const isCurrentScope = () => {
    const currentSession = readAdminSession();
    const selected = readCloudWorkspaceSelection(recoveryScope.userId);
    return mountedRef.current && scopeRef.current === scopeKey && (!selected || selected === recoveryScope.workspaceId) &&
      (!scopeSession || currentSession?.profile.id === scopeSession.profile.id && currentSession.sessionGeneration === scopeSession.sessionGeneration);
  };
  const cachedDetail = screenCache?.read<RangeInstanceDetail>(apiBaseUrl, session.token, resourceKey);
  const [detailState, setDetailState] = useState(() => ({ scope: identityKey, data: cachedDetail?.data ?? null }));
  const detail = canReadDetail && session.isReady && session.token && detailState.scope === identityKey ? detailState.data : null;
  const allowedOwner = detail?.readOnly !== true && (session.profile?.rbacMode !== 'enforce' || session.profile.isPlatformManager === true
    || (detail?.ownerUserId ? detail.ownerUserId === session.profile.id : !permitted('range.orchestration.read_all')));
  const canReadJobs = allowedOwner && permitted('range.job.read');
  const canReadCredentials = allowedOwner && detail?.source !== 'class' && detail?.source !== 'unknown' && permitted('range.credentials.read');
  const canWriteOrchestration = allowedOwner && permitted('range.orchestration.write');
  const canControlOrchestration = allowedOwner && permitted('range.orchestration.control');
  const canControlDelegated = detail?.readOnly && !workspace?.isReadOnly && detail.status === 'running' && (detail.source === 'private' || detail.source === 'class')
    && permitted('range.orchestration.read_all') && permitted('range.orchestration.control')
    && permitted(detail.source === 'class' ? 'range.orchestration.class_node_power_all' : 'range.orchestration.private_node_power_all');
  const classHostRights = detail?.source === 'class' && detail.status === 'running' && !workspace?.isReadOnly && permitted('range.orchestration.read_all')
    ? { credentials: permitted('range.credentials.class_read_all'), vnc: permitted('range.credentials.class_vnc_all') } : undefined;
  const canManageNodes = Boolean(canControlDelegated || classHostRights?.credentials || classHostRights?.vnc);
  const canReleaseDelegated = detail?.readOnly && !workspace?.isReadOnly && ['running', 'destroy_failed'].includes(detail.status)
    && (detail.source === 'private' || detail.source === 'class') && permitted('range.orchestration.read_all') && permitted('range.orchestration.destroy')
    && permitted(detail.source === 'class' ? 'range.orchestration.class_destroy_all' : 'range.orchestration.private_destroy_all');
  const canDestroyOrchestration = allowedOwner && permitted('range.orchestration.destroy');
  const canWriteTemplate = allowedOwner && permitted('range.template.write');
  const canWriteImage = allowedOwner && permitted('range.image.write');
  const canReadImage = allowedOwner && permitted('range.image.read');
  const canReadPrivateImage = allowedOwner && permitted('range.image.private.read');
  const privateInstance = detail !== null && detail.source !== 'class' && detail.source !== 'unknown';
  function setDetail(next: React.SetStateAction<RangeInstanceDetail | null>) {
    if (scopeRef.current !== scopeKey) return;
    setDetailState((current) => ({ scope: identityKey, data: typeof next === 'function'
      ? next(current.scope === identityKey ? current.data : null) : next }));
  }
  const detailRequestRef = useRef(0);
  const [delegatedNodesOpen, setDelegatedNodesOpen] = useState(false);
  const [delegatedReleaseOpen, setDelegatedReleaseOpen] = useState(false);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [isRefreshingDetail, setIsRefreshingDetail] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [successMessage, setSuccessMessage] = useState<string | null>(null);
  const [activeTab, setActiveTab] = useState<WorkbenchTab>('directory');
  const [selection, setSelection] = useState<TopologySelection>({ nodeIds: [], edgeIds: [] });
  useEffect(() => { if (!isPageActive) setSuccessMessage(null); }, [isPageActive]);
  const [draftGraph, setDraftGraph] = useState<Record<string, unknown> | null>(() => cachedDetail?.data.draftTopologyGraph ?? cachedDetail?.data.runtimeTopologyGraph ?? null);
  const [isSavingDraft, setIsSavingDraft] = useState(false);
  const [isCopyingTemplate, setIsCopyingTemplate] = useState(false);
  const [isTemplateCopyDialogOpen, setIsTemplateCopyDialogOpen] = useState(false);
  const [templateCopyName, setTemplateCopyName] = useState('');
  const [templateCopyDescription, setTemplateCopyDescription] = useState('');
  const [changePreview, setChangePreview] = useState<RangeInstanceChangePreview | null>(null);
  const copyRequestRef = useRef<{ scope: string; graph: string; name: string; description: string; revision: number; key: string } | null>(null);
  const [platformImageAssets, setPlatformImageAssets] = useState<PlatformImageAsset[]>([]);
  const [instanceTypeAvailability, setInstanceTypeAvailability] = useState<InstanceTypeAvailabilitySnapshot | null>(null);
  const [pendingNodeAction, setPendingNodeAction] = useState<{
    nodeId: string;
    action: NodeActionName;
  } | null>(null);
  const [nodeStatusOverrides, setNodeStatusOverrides] = useState<Record<string, string>>({});
  const [packImageDialog, setPackImageDialog] = useState<PackImageDialogDraft | null>(null);
  const [packImageError, setPackImageError] = useState<string | null>(null);
  const [packTasksOpen, setPackTasksOpen] = useState(false);
  const [containerTerminalTarget, setContainerTerminalTarget] = useState<{ nodeKey: string; label: string } | null>(null);
  const [vncTarget, setVncTarget] = useState<{ nodeId: string; label: string } | null>(null);
  const [packTaskId, setPackTaskId] = useState<string | null>(null);
  const [packImageUnconfirmed, setPackImageUnconfirmed] = useState(false);
  const [resetDialog,setResetDialog]=useState<{nodeId:string;nodeName:string;preview:RangeNodeResetPreview|null;loading:boolean;error:string|null;uncertain:boolean}|null>(null);
  const resetOperationRef=useRef<RangeNodeResetOperation|null>(null);
  const resetPreviewRequestRef=useRef(0);
  const historyRef = useRef<TopologyHistory | null>(null);
  const persistedSnapshotRef = useRef('');
  const loadedRangeIdRef = useRef(rangeId);
  const [trackedUpdateJobId, setTrackedUpdateJobId] = useState<string | null>(null);
  const [isNodeResetBusy,setIsNodeResetBusy]=useState(false);
  const [pendingRecoveryTrigger, setPendingRecoveryTrigger] = useState<'retry' | 'destroy' | null>(null);
  const [isRecoverySubmitting, setIsRecoverySubmitting] = useState(false);
  const [recoveryLookupState, setRecoveryLookupState] = useState(() => ({ scope: identityKey, intent: readRangeRecoveryIntent(recoveryScope) }));
  const pendingRecoveryLookup = recoveryLookupState.scope === identityKey ? recoveryLookupState.intent : null;
  const setPendingRecoveryLookup = (intent: RangeRecoveryIntent | null) => setRecoveryLookupState({ scope: identityKey, intent });
  const recoverySubmittingRef = useRef<string | null>(null);
  const acceptedRecoveryRef = useRef<{ intent: RangeRecoveryIntent; jobId: string } | null>(null);
  const recoveryTriggeredJobsRef = useRef<Set<string>>(new Set());
  const [, setHistoryState] = useState<TopologyHistory | null>(null);
  const instanceTypeAvailabilityRequestRef = useRef(0);
  useEffect(() => {
    if (previousIdentityRef.current !== identityKey) {
      previousIdentityRef.current = identityKey;
      sharedScreenCache?.invalidate(apiBaseUrl, session.token, 'range-instance-detail:');
      replaceTopologyDraft(null); setDetail(null); setTrackedUpdateJobId(null);
      setSuccessMessage(null); setErrorMessage(null);
    }
    setChangePreview(null); setIsTemplateCopyDialogOpen(false); copyRequestRef.current = null;
    setResetDialog(null);resetOperationRef.current=null;resetPreviewRequestRef.current++;
    setIsNodeResetBusy(false);
    setPlatformImageAssets([]); setInstanceTypeAvailability(null);
    setPackImageDialog(null); setPackTasksOpen(false); setPackTaskId(null); setPackImageError(null);
    setPackImageUnconfirmed(false); setTemplateCopyName(''); setTemplateCopyDescription('');
    setPendingNodeAction(null); setNodeStatusOverrides({});
    setPendingRecoveryTrigger(null); setIsRecoverySubmitting(false);
    setPendingRecoveryLookup(readRangeRecoveryIntent(recoveryScope)); recoveryTriggeredJobsRef.current.clear();
    acceptedRecoveryRef.current = null; recoverySubmittingRef.current = null;
  }, [identityKey]);
  useEffect(() => {
    if (isPageActive && !acceptedRecoveryRef.current) setPendingRecoveryLookup(readRangeRecoveryIntent(recoveryScope));
  }, [isPageActive, identityKey]);
  useEffect(() => {
    recoverySubmittingRef.current = null; setIsRecoverySubmitting(false); setPendingRecoveryTrigger(null);
  }, [scopeKey]);

  function replaceTopologyDraft(nextGraph: Record<string, unknown> | null) {
    const parsed = readTopologyGraphDraft(nextGraph);

    if (!parsed) {
      historyRef.current = null;
      setHistoryState(null);
      setDraftGraph(nextGraph);
      setSelection({ nodeIds: [], edgeIds: [] });
      return;
    }

    const snapshot: TopologySnapshot = {
      nodes: parsed.nodes,
      edges: parsed.edges,
      viewport: readTopologyViewport(parsed.viewport),
      ...topologyRegionFields(parsed.regions),
    };
    historyRef.current = createTopologyHistory(snapshot);
    persistedSnapshotRef.current = readTopologyGraphSignature(snapshot.nodes, snapshot.edges, snapshot.regions);
    setHistoryState(historyRef.current);
    setChangePreview(null);
    setDraftGraph(writeTopologyViewport({
      schemaVersion: parsed.schemaVersion,
      nodes: snapshot.nodes,
      edges: snapshot.edges,
      ...topologyRegionFields(snapshot.regions),
    }, snapshot.viewport));
    setSelection({ nodeIds: [], edgeIds: [] });
  }

  function receiveDetailSnapshot(payload: RangeInstanceDetail) {
    if (scopeRef.current !== scopeKey || payload.id !== rangeId) return;
    const hasLocalChanges = loadedRangeIdRef.current === rangeId && historyRef.current !== null &&
      readTopologyGraphSignature(historyRef.current.present.nodes, historyRef.current.present.edges, historyRef.current.present.regions) !== persistedSnapshotRef.current;

    setDetail((current) => hasLocalChanges && current
      ? { ...payload, draftRevision: current.draftRevision }
      : payload);
    setNodeStatusOverrides({});
    if (!hasLocalChanges) {
      replaceTopologyDraft(payload.draftTopologyGraph ?? payload.runtimeTopologyGraph ?? null);
    }
    loadedRangeIdRef.current = rangeId;
  }

  async function reloadDetailSnapshot() {
    if (!canReadDetail || !session.token || scopeRef.current !== scopeKey) {
      return null;
    }

    const request = ++detailRequestRef.current;
    sharedScreenCache?.invalidate(apiBaseUrl, session.token, resourceKey);
    const payload = await (screenCache?.load(apiBaseUrl, session.token, resourceKey,
      () => fetchRangeInstanceDetail(apiBaseUrl, session.token!, rangeId)) ?? fetchRangeInstanceDetail(apiBaseUrl, session.token, rangeId));
    if (request !== detailRequestRef.current || scopeRef.current !== scopeKey) return null;
    receiveDetailSnapshot(payload);
    return payload;
  }

  useEffect(() => {
    if (!isPageActive || !canReadDetail || !session.token || (!detail?.powerControl?.phase &&
      (canReadJobs || !detail || !['pending_create', 'creating', 'pending_destroy', 'destroying'].includes(detail.status) && !trackedUpdateJobId))) return;
    return startVisibilityPolling({
      intervalMs: 5000,
      onPoll: async () => {
        try { await reloadDetailSnapshot(); } catch { /* Keep the last verified snapshot. */ }
      },
    });
  }, [isPageActive, scopeKey, session.token, detail?.powerControl?.phase, detail?.status, canReadDetail, canReadJobs, trackedUpdateJobId]);

  useEffect(() => {
    if (!canReadDetail) { setErrorMessage('当前没有读取该编排实例的权限。'); return; }
    if (!isPageActive || !session.isReady || !session.token) {
      return;
    }

    let isActive = true;
    const request = ++detailRequestRef.current;
    const cached = screenCache?.read<RangeInstanceDetail>(apiBaseUrl, session.token, resourceKey);
    setErrorMessage(null);
    if (detailState.scope !== identityKey) {
      replaceTopologyDraft(null);
      loadedRangeIdRef.current = '';
      setDetail(null);
      setTrackedUpdateJobId(null);
      setPendingRecoveryTrigger(null);
      setIsRecoverySubmitting(false);
      setPackImageDialog(null);
      setPackTaskId(null);
      setPackTasksOpen(false);
      setIsTemplateCopyDialogOpen(false);
      setPendingNodeAction(null);
      setSuccessMessage(null);
      setIsSavingDraft(false);
      setIsCopyingTemplate(false);
    }
    if (cached) {
      receiveDetailSnapshot(cached.data);
      setTrackedUpdateJobId(canReadJobs ? acceptedRecoveryRef.current?.jobId ?? cached.data.lastJobId ?? null : null);
    }
    setIsRefreshingDetail(Boolean(cached && !cached.isFresh));
    const token = session.token;
    queueMicrotask(async () => {
      if (!isActive) return;
      const load = () => fetchRangeInstanceDetail(apiBaseUrl, token, rangeId);
      try {
        const payload = await (screenCache?.load(apiBaseUrl, token, resourceKey, load, { force: loadAttempt > 0 }) ?? load());
        if (!isActive || request !== detailRequestRef.current || scopeRef.current !== scopeKey) {
          return;
        }

        receiveDetailSnapshot(payload);
        setTrackedUpdateJobId(canReadJobs ? acceptedRecoveryRef.current?.jobId ?? payload.lastJobId ?? null : null);
      } catch (error) {
        if (!isActive || request !== detailRequestRef.current || scopeRef.current !== scopeKey) {
          return;
        }

        if (isUnauthorizedAdminError(error)) {
          session.logout();
          router.replace('/admin/login');
          return;
        }

        setErrorMessage('实例详情加载失败，请稍后重试。');
      } finally {
        if (isActive && request === detailRequestRef.current) setIsRefreshingDetail(false);
      }
    });

    return () => {
      isActive = false;
    };
  }, [apiBaseUrl, isPageActive, loadAttempt, rangeId, router, screenCache, session.isReady, session.token, session.profile?.id, session.profile?.role, identityKey, canReadDetail, canReadJobs]);

  function acceptRecoveryIntent(intent: RangeRecoveryIntent, jobId: string, message = '原请求已受理，正在跟踪任务。') {
    acceptedRecoveryRef.current = { intent, jobId };
    recoveryTriggeredJobsRef.current.add(jobId);
    setTrackedUpdateJobId(canReadJobs ? jobId : null);
    if (!canReadJobs) {
      clearRangeRecoveryIntent(recoveryScope, intent.key);
      acceptedRecoveryRef.current = null;
      recoveryTriggeredJobsRef.current.delete(jobId);
      void reloadDetailSnapshot().catch(() => {
        if (isCurrentScope()) setErrorMessage('原请求已受理，实例状态刷新失败，请重新加载详情。');
      });
    }
    setPendingRecoveryLookup(null);
    recoverySubmittingRef.current = null;
    setIsRecoverySubmitting(false);
    setPendingRecoveryTrigger(null);
    setErrorMessage(null);
    setSuccessMessage(message);
    sharedScreenCache?.invalidate(apiBaseUrl, session.token, 'range-instances:');
    sharedScreenCache?.invalidate(apiBaseUrl, session.token, resourceKey);
  }

  useEffect(() => {
    if (!canReadDetail || !isPageActive || !session.token || !pendingRecoveryLookup) return;
    let isActive = true;
    let timer: number | undefined;
    const intent = pendingRecoveryLookup;
    const context = recoveryContextRef.current;
    const isCurrent = () => isActive && isCurrentScope() && recoveryContextRef.current === context && acceptedRecoveryRef.current?.intent.key !== intent.key &&
      readRangeRecoveryIntent(recoveryScope)?.key === intent.key;

    async function refreshRecoveryResult() {
      try {
        const receipt = await fetchRangeRecoveryStatus(apiBaseUrl, session.token!, rangeId, intent.trigger, intent.key);
        if (!isCurrent()) return;
        if (receipt.state === 'accepted' && receipt.jobId) {
          acceptRecoveryIntent(intent, receipt.jobId);
          return;
        }
        if (receipt.state === 'rejected') {
          clearRangeRecoveryIntent(recoveryScope, intent.key);
          setPendingRecoveryLookup(null);
          recoverySubmittingRef.current = null;
          setIsRecoverySubmitting(false);
          setPendingRecoveryTrigger(null);
          setTrackedUpdateJobId(null);
          setErrorMessage(`原请求已被服务端明确拒绝，请确认当前状态后再操作。${receipt.errorCode ? `（${receipt.errorCode}）` : ''}`);
          return;
        }
        setErrorMessage('原请求结果尚未确认，正在只读查询回执。');
      } catch (error) {
        if (!isCurrent()) return;
        if (isUnauthorizedAdminError(error)) { session.logout(); router.replace('/admin/login'); return; }
        setErrorMessage('原请求结果尚未确认，状态查询失败，正在重试查询。');
      }
      if (isCurrent()) timer = window.setTimeout(() => void refreshRecoveryResult(), 2000);
    }

    void refreshRecoveryResult();
    return () => { isActive = false; if (timer !== undefined) window.clearTimeout(timer); };
  }, [apiBaseUrl, isPageActive, rangeId, router, screenCache, session.token, pendingRecoveryLookup, scopeKey]);

  useEffect(() => {
    if (!canReadJobs || !isPageActive || !session.token || detailState.scope !== identityKey || !trackedUpdateJobId || pendingRecoveryLookup ||
      (readRangeRecoveryIntent(recoveryScope) && !acceptedRecoveryRef.current)) {
      return;
    }

    let isActive = true;
    let timer: number | undefined;
    const token = session.token;
    const jobId = trackedUpdateJobId;
    const detailStatus = detail?.status ?? '';

    async function refreshUpdateJob() {
      try {
        const { job } = await fetchProvisionJobDetail(apiBaseUrl, token, jobId);
        if (!isActive || !isCurrentScope()) return;
        // Restored lastJobId values that are neither updates nor in-flight lifecycle
        // jobs must not keep the tracker (or surface stale messages) alive.
        const inFlightLifecycle = ['pending_create', 'creating', 'pending_destroy', 'destroying'].includes(detailStatus);
        if (!['update','reset'].includes(job.jobType) && !inFlightLifecycle && !recoveryTriggeredJobsRef.current.has(jobId)) {
          setTrackedUpdateJobId(null);
          return;
        }

        if (job.status === 'succeeded' || job.status === 'failed' || job.status === 'cancelled') {
          sharedScreenCache?.invalidate(apiBaseUrl, token, 'range-instances:');
          // Sequence-guarded reload: an older detail response must never overwrite the
          // fresher terminal snapshot. Tracking only stops after the refresh resolves so
          // a failed refresh keeps polling and never swallows the terminal message.
          const payload = await reloadDetailSnapshot();
          if (!isActive || !isCurrentScope()) return;
          if (!payload) {
            timer = window.setTimeout(() => void refreshUpdateJob(), 2000);
            return;
          }
          setTrackedUpdateJobId(null);
          recoveryTriggeredJobsRef.current.delete(jobId);
          if(job.jobType==='reset')setIsNodeResetBusy(false);
          if (acceptedRecoveryRef.current?.jobId === jobId) {
            clearRangeRecoveryIntent(recoveryScope, acceptedRecoveryRef.current.intent.key);
            acceptedRecoveryRef.current = null;
          }
          if(job.jobType==='reset') {
            setSuccessMessage(job.status==='succeeded'?'节点系统盘重置完成，原主机、网络及电源状态已核验。':null);
            setErrorMessage(job.status==='succeeded'?null:job.errorSummary||'节点重置未完成；请查看原任务，不要重复提交。');
          } else if (job.jobType === 'update') {
            setSuccessMessage(job.status === 'succeeded' ? '实例配置变更已应用。' : null);
            setErrorMessage(job.status === 'succeeded' ? null : [job.errorSummary || '实例配置变更未完成，请检查任务。', payload.status === 'destroy_failed' ? '部分云变更可能已生效，资源尚未确认全部回收；请查看任务并执行回收。' : ''].filter(Boolean).join(' '));
          } else {
            setSuccessMessage(job.status === 'succeeded' ? '任务已完成，实例状态已更新。' : null);
            setErrorMessage(job.status === 'succeeded' ? null : [job.errorSummary || '任务未完成，请查看任务详情后重试。', payload.status === 'destroy_failed' ? '部分云变更可能已生效，资源尚未确认全部回收；请查看任务并执行回收。' : ''].filter(Boolean).join(' '));
          }
          return;
        }
        if (job.jobType === 'update') {
          setErrorMessage(null);
          setSuccessMessage('实例配置变更正在应用。');
        } else if(job.jobType==='reset') {
          setIsNodeResetBusy(true);
          setErrorMessage(null);setSuccessMessage('节点系统盘正在重置，请等待原任务完成。');
        }
      } catch (error) {
        if (!isActive || !isCurrentScope()) return;
        if (isUnauthorizedAdminError(error)) {
          session.logout();
          router.replace('/admin/login');
          return;
        }
        setErrorMessage('任务状态刷新失败，正在重试。');
      }
      if (isActive) timer = window.setTimeout(() => void refreshUpdateJob(), 2000);
    }

    void refreshUpdateJob();
    return () => {
      isActive = false;
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [apiBaseUrl, isPageActive, rangeId, router, screenCache, session.token, trackedUpdateJobId, pendingRecoveryLookup, scopeKey, canReadJobs]);

  const runtimeGraph = detail?.runtimeTopologyGraph;
  const deployedTopology = useMemo(() => readTopologyGraphDraft(runtimeGraph), [runtimeGraph]);
  const topologyDraft = useMemo(() => draftGraph && draftGraph !== runtimeGraph
    ? readTopologyGraphDraft(draftGraph) ?? deployedTopology : deployedTopology, [draftGraph, runtimeGraph, deployedTopology]);

  const directoryNodes = useMemo(() => readWorkbenchNodesFromGraph(detail?.runtimeTopologyGraph ?? null, detail)
    .map(node => canReadCredentials ? node : { ...node, password: undefined }), [detail, canReadCredentials]);
  const displayedDirectoryNodes = useMemo(
    () =>
      directoryNodes.map((node) => ({
        ...node,
        statusLabel: nodeStatusOverrides[node.id] ?? node.statusLabel,
      })),
    [directoryNodes, nodeStatusOverrides],
  );

  const topologyNodes = useMemo(() => (topologyDraft?.nodes ?? []).map(node =>
    !canReadCredentials && node.kind === 'ecs' ? { ...node, password: undefined } : node), [topologyDraft, canReadCredentials]);
  const deployedNodes = useMemo(() => deployedTopology?.nodes ?? [], [deployedTopology]);
  const deployedNodeIds = useMemo(() => deployedNodes.map(node => node.id), [deployedNodes]);
  const { pendingAddedHosts, pendingDeletedHosts } = useMemo(() => {
    const deployedIds = new Set(deployedNodeIds);
    const draftIds = new Set(topologyNodes.map(node => node.id));
    return {
      pendingAddedHosts: topologyNodes.filter(node => node.kind === 'ecs' && !deployedIds.has(node.id)),
      pendingDeletedHosts: deployedNodes.filter(node => node.kind === 'ecs' && !draftIds.has(node.id)),
    };
  }, [deployedNodeIds, deployedNodes, topologyNodes]);
  const topologyEdges = useMemo<TemplateEdge[]>(() => topologyDraft?.edges ?? [], [topologyDraft]);
  const topologyViewport = readTopologyViewport(topologyDraft?.viewport);
  const selectedTopologyNode = useMemo(
    () =>
      !selection.regionKey && selection.nodeIds.length === 1 && selection.edgeIds.length === 0
        ? topologyNodes.find((node) => node.id === selection.nodeIds[0]) ?? null
        : null,
    [selection, topologyNodes],
  );
  const recoveryInFlight = Boolean(trackedUpdateJobId && recoveryTriggeredJobsRef.current.has(trackedUpdateJobId));
  const canOperateInstance = !workspace?.isReadOnly && (!workspace || workspace.capabilities.provisioning) && detail?.status === 'running'
    && !detail.powerControl?.phase && (!detail.powerControl || detail.powerControl.state === 'running')
    && !isRecoverySubmitting && !pendingRecoveryLookup && !recoveryInFlight && !isNodeResetBusy && pendingNodeAction?.action!=='reset';
  const canApplyInstance = canOperateInstance && canWriteOrchestration && canControlOrchestration && workspace?.capabilities.rangeProvisioning !== false;
  const canEditTopology = canOperateInstance && canWriteOrchestration && !isSavingDraft && !isCopyingTemplate && !trackedUpdateJobId;
  const canCopyTemplate = canOperateInstance && canWriteTemplate && privateInstance;
  const hasSavedTemplateDraft = Boolean(detail?.draftRevision != null && detail.draftTopologyGraph && detail.draftTopologySpec &&
    detail.draftScenarioTemplateSpec && detail.draftCompiledProvisionSpec);
  const canPackImage = canOperateInstance && canControlOrchestration && canWriteImage && privateInstance;
  const canOperateNodes = canOperateInstance && canControlOrchestration;
  const canOpenVnc = canOperateInstance && canReadCredentials;
  const canReadImageExports = canReadPrivateImage && privateInstance;
  const canPerformRecovery = (trigger: 'retry' | 'destroy') => trigger === 'destroy' ? canDestroyOrchestration : canControlOrchestration;
  const leave = useUnsavedChanges({
    when: () => {
      const current = historyRef.current?.present;
      if (!returnTo || !isPageActive || !canEditTopology || !current || !persistedSnapshotRef.current) return false;
      return readTopologyGraphSignature(current.nodes, current.edges, current.regions) !== persistedSnapshotRef.current;
    },
    onClose: () => { if (returnTo) router.push(returnTo); },
    onDiscard: () => {
      replaceTopologyDraft(detail?.draftTopologyGraph ?? detail?.runtimeTopologyGraph ?? null);
      setSuccessMessage(null);
      setErrorMessage(null);
    },
    pending: isSavingDraft || isCopyingTemplate,
  });
  useEffect(() => { leave.cancel(); }, [identityKey]);
  const recoveryActionsDisabled = Boolean(workspace?.isReadOnly) || !session.profile?.id || isRecoverySubmitting || Boolean(pendingRecoveryLookup) || recoveryInFlight;
  const canRetryRecovery = detail?.recoverySummary?.canRetry !== false;
  useEffect(() => { if (!canApplyInstance) setChangePreview(null); }, [canApplyInstance]);
  const linkedSwitchIdsByHostId = useMemo(() => {
    const nodeById = new Map(topologyNodes.map((node) => [node.id, node]));
    const nextMap: Record<string, string[]> = {};

    for (const edge of topologyEdges) {
      const sourceNode = nodeById.get(edge.fromNodeId);
      const targetNode = nodeById.get(edge.toNodeId);

      if (sourceNode?.kind !== 'switch' || targetNode?.kind !== 'ecs') {
        continue;
      }

      nextMap[targetNode.id] = [...(nextMap[targetNode.id] ?? []), sourceNode.id];
    }

    return nextMap;
  }, [topologyEdges, topologyNodes]);
  useEffect(() => {
    if (
      !selection.regionKey &&
      selection.nodeIds.length === 0 &&
      selection.edgeIds.length === 0 &&
      topologyNodes.length > 0
    ) {
      setSelection({ nodeIds: [topologyNodes[0]!.id], edgeIds: [] });
    }
  }, [selection, topologyNodes]);

  useEffect(() => {
    if (!isPageActive || activeTab !== 'topology' || !session.isReady || !session.token || !canEditTopology || !canReadImage) {
      return;
    }

    let isActive = true;

    const token = session.token;
    const loadImages = (view: 'platform' | 'mine') => {
      const load = () => fetchPlatformImages(apiBaseUrl, token, view);
      return screenCache ? screenCache.load(apiBaseUrl, token, `platform-images:${view}`, load) : load();
    };
    Promise.all(canReadPrivateImage ? [loadImages('platform'), loadImages('mine')] : [loadImages('platform')])
      .then((payloads) => {
        if (!isActive) {
          return;
        }

        const byId = new Map<string, PlatformImageAsset>();
        for (const item of payloads.flatMap(payload => payload.items)) {
          if (item.enabled && !byId.has(item.id)) byId.set(item.id, item);
        }
        setPlatformImageAssets([...byId.values()]);
      })
      .catch((error: unknown) => {
        if (!isActive) {
          return;
        }

        if (isUnauthorizedAdminError(error)) {
          session.logout();
          router.replace('/admin/login');
          return;
        }

        setErrorMessage(error instanceof Error ? error.message : '平台镜像加载失败，请稍后重试。');
      });

    return () => {
      isActive = false;
    };
  }, [activeTab, apiBaseUrl, canEditTopology, canReadImage, canReadPrivateImage, identityKey, isPageActive, router, screenCache, session.isReady, session.token]);

  useEffect(() => {
    if (!canEditTopology || !isPageActive || !selectedTopologyNode || selectedTopologyNode.kind !== 'ecs') {
      setInstanceTypeAvailability(null);
      return;
    }

    if (!session.isReady || !session.token) {
      return;
    }

    const cpu = Number(selectedTopologyNode.cpu ?? 0);
    const memory = Number(selectedTopologyNode.memory ?? 0);

    if (!Number.isInteger(cpu) || cpu <= 0 || !Number.isInteger(memory) || memory <= 0) {
      setInstanceTypeAvailability(null);
      return;
    }

    let isActive = true;
    const requestId = instanceTypeAvailabilityRequestRef.current + 1;
    instanceTypeAvailabilityRequestRef.current = requestId;

    fetchInstanceTypeAvailability(apiBaseUrl, session.token, cpu, memory, selectedTopologyNode.platformImageAssetId)
      .then((payload) => {
        if (isActive && requestId === instanceTypeAvailabilityRequestRef.current) {
          setInstanceTypeAvailability(payload);
        }
      })
      .catch((error: unknown) => {
        if (!isActive || requestId !== instanceTypeAvailabilityRequestRef.current) {
          return;
        }

        if (isUnauthorizedAdminError(error)) {
          session.logout();
          router.replace('/admin/login');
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
  }, [apiBaseUrl, isPageActive, router, selectedTopologyNode, session.isReady, session.token, canEditTopology, identityKey]);

  async function persistDraftChanges() {
    if (!canWriteOrchestration || !canOperateInstance || !session.token || !detail || !topologyDraft) {
      return null;
    }

    setErrorMessage(null);

    const duplicateDnatPorts = findDuplicateDnatExternalPorts(topologyDraft.nodes);

    if (duplicateDnatPorts.length > 0) {
      const conflict = duplicateDnatPorts[0]!;
      setErrorMessage(
        `DNAT 公网端口 ${conflict.externalPort} 重复（${conflict.usages
          .map((usage) => `${usage.switchLabel} 的 DNAT 规则 ${usage.mappingIndex + 1}`)
          .join('、')}），请修改后再保存或应用。`,
      );
      return null;
    }

    try {
      const currentSpec = readScenarioTemplateSpec(detail);
      const metadata =
        currentSpec && typeof currentSpec.metadata === 'object'
          ? (currentSpec.metadata as {
              name?: string;
              slug?: string;
              version?: string;
              cloudProvider?: 'alibaba_cloud' | 'tencent_cloud' | 'openstack';
              iacType?: 'opentofu' | 'terraform';
              description?: string;
            })
          : {};
      const currentTopology = currentSpec?.topology && typeof currentSpec.topology === 'object'
        ? currentSpec.topology as Record<string, unknown> : {};
      const savedTopology = (detail.draftTopologySpec ?? detail.runtimeTopologySpec) as Record<string, unknown> | null;
      const publicEntry = savedTopology?.publicEntry as { protocols?: Array<{ protocol: string; port: number }> } | undefined;
      const primaryVpcCidr =
        currentSpec &&
        currentSpec.topology &&
        typeof currentSpec.topology === 'object' &&
        typeof (currentSpec.topology as Record<string, unknown>).vpcCidr === 'string'
          ? ((currentSpec.topology as Record<string, unknown>).vpcCidr as string)
          : detail.resourceSummary?.topologySpec?.vpcCidr ?? '10.0.0.0/16';
      let verifiedNodes = restoreDeployedHostDefinitions(topologyDraft.nodes, detail.runtimeTopologyGraph);
      if ((metadata.cloudProvider ?? detail.cloudProvider ?? workspace?.provider) === 'tencent_cloud') {
        verifiedNodes = await Promise.all(verifiedNodes.map(async node => {
          if (node.kind !== 'ecs' || deployedNodeIds.includes(node.id)) return node;
          const image = platformImageAssets.find(asset => asset.id === node.platformImageAssetId && asset.imageId === node.imageId);
          if (!image) throw new Error(`${node.label} 请选择当前账号的可用镜像。`);
          const imageError = tencentImageError(image);
          if (imageError) throw new Error(`${node.label} ${imageError}`);
          const cpu = Number(node.cpu); const memory = Number(node.memory);
          if (!Number.isInteger(cpu) || cpu <= 0 || !Number.isInteger(memory) || memory <= 0) throw new Error(`${node.label} 请填写有效的 CPU 和内存规格。`);
          const snapshot = await fetchInstanceTypeAvailability(apiBaseUrl, session.token!, cpu, memory, node.platformImageAssetId);
          const instanceTypes = verifiedTencentInstanceTypes(snapshot, cpu, memory);
          return { ...node, instanceType: instanceTypes[0], instanceTypeStrategy: { mode: 'prefer-list' as const, preferredInstanceTypes: instanceTypes } };
        }));
        if (scopeRef.current !== scopeKey || workspace?.id && readCloudWorkspaceSelection() !== workspace.id) throw new Error('账号配置已更新，请重新加载后保存。');
      }
      const payload = buildTopologyDraftPayload({
        graph: {
          schemaVersion: topologyDraft.schemaVersion,
          nodes: verifiedNodes,
          edges: topologyDraft.edges,
          ...topologyRegionFields(topologyDraft.regions),
        },
        metadata: {
          name: metadata.name ?? detail.name ?? 'instance-draft',
          slug: metadata.slug ?? detail.id,
          version: metadata.version ?? 'v1',
          cloudProvider: metadata.cloudProvider ?? detail.cloudProvider ?? workspace?.provider ?? 'alibaba_cloud',
          iacType: metadata.iacType ?? 'opentofu',
          ...(metadata.description ? { description: metadata.description } : {}),
          ...(typeof currentTopology.defaultRegion === 'string' ? { defaultRegion: currentTopology.defaultRegion } : {}),
          ...(typeof currentTopology.defaultZoneId === 'string' ? { defaultZoneId: currentTopology.defaultZoneId } : {}),
          modulePathOrRef: detail.templateModulePathSnapshot ?? 'runtime/range-instance',
          primaryVpcCidr,
          ...(publicEntry?.protocols ? { publicEntryProtocols: publicEntry.protocols } : {}),
        },
        viewport: topologyViewport,
        imageOsHints: buildTemplateImageOsHints(platformImageAssets),
      });

      const updated = await saveRangeInstanceDraft(apiBaseUrl, session.token, detail.id, {
        draftTopologyGraph: payload.topologyGraph,
        draftTopologySpec: payload.topologySpec,
        draftScenarioTemplateSpec: payload.scenarioTemplateSpec,
        draftCompiledProvisionSpec: payload.compiledProvisionSpec,
        expectedDraftRevision: detail.draftRevision ?? 0,
      });
      if (scopeRef.current !== scopeKey) return null;

      const nextDetail = {
        ...detail,
        ...updated,
        draftTopologyGraph: updated.draftTopologyGraph ?? payload.topologyGraph,
        sourceTemplateRevision: updated.sourceTemplateRevision ?? detail.sourceTemplateRevision ?? null,
      };
      sharedScreenCache?.invalidate(apiBaseUrl, session.token, 'range-instances:');
      sharedScreenCache?.invalidate(apiBaseUrl, session.token, resourceKey);

      setDetail(nextDetail);
      replaceTopologyDraft(
        (nextDetail.draftTopologyGraph as Record<string, unknown> | null) ??
          payload.topologyGraph,
      );
      return nextDetail;
    } catch (error: unknown) {
      if (scopeRef.current !== scopeKey) return null;
      if (isUnauthorizedAdminError(error)) {
        session.logout();
        router.replace('/admin/login');
        return null;
      }

      setErrorMessage(error instanceof Error ? error.message : '保存变更草稿失败，请稍后重试。');
      return null;
    }
  }

  async function handleApplyDraft() {
    if (!session.token || !detail || isSavingDraft || isCopyingTemplate || trackedUpdateJobId || !canApplyInstance) return;
    setIsSavingDraft(true); setErrorMessage(null); setSuccessMessage(null);
    try {
      const saved = await persistDraftChanges();
      if (!saved || !saved.draftRevision) return;
      const preview = await previewRangeInstanceDraft(apiBaseUrl, session.token, detail.id, saved.draftRevision);
      if (scopeRef.current !== scopeKey) return;
      if (preview.rangeInstanceId !== detail.id || preview.expectedDraftRevision !== saved.draftRevision || !preview.previewToken || preview.kind !== 'expected-topology-diff') throw new Error('变更预览返回不一致，请重新预览。');
      setChangePreview(preview);
    } catch (error) {
      if (scopeRef.current !== scopeKey) return;
      if (isUnauthorizedAdminError(error)) { session.logout(); router.replace('/admin/login'); }
      else setErrorMessage(error instanceof Error ? error.message : '变更预览失败，请重试。');
    } finally { if (scopeRef.current === scopeKey) setIsSavingDraft(false); }
  }

  async function handleConfirmApply() {
    const preview = changePreview;
    if (!session.token || !detail || !preview || !canApplyInstance || isSavingDraft || isCopyingTemplate || trackedUpdateJobId) return;
    if (!Number.isFinite(Date.parse(preview.expiresAt)) || Date.parse(preview.expiresAt) <= Date.now()) { setChangePreview(null); setErrorMessage('变更预览已过期，请重新预览。'); return; }
    setIsSavingDraft(true); setErrorMessage(null);
    try {
      const job = await applyRangeInstanceDraft(apiBaseUrl, session.token, detail.id, preview.expectedDraftRevision, preview.previewToken);
      if (scopeRef.current !== scopeKey) return;
      if (!job.id) throw new Error('应用结果不完整，请刷新查看任务状态。');
      setTrackedUpdateJobId(canReadJobs ? job.id : null); setChangePreview(null);
      sharedScreenCache?.invalidate(apiBaseUrl, session.token, 'range-instances:');
      sharedScreenCache?.invalidate(apiBaseUrl, session.token, resourceKey);
      setSuccessMessage('实例配置变更已提交，任务完成后更新运行拓扑。');
    } catch (error) {
      if (scopeRef.current !== scopeKey) return;
      if (isUnauthorizedAdminError(error)) { session.logout(); router.replace('/admin/login'); }
      else { setChangePreview(null); setErrorMessage(error instanceof Error ? error.message : '提交结果未确认，请刷新查看任务状态后再操作。'); void reloadDetailSnapshot().then(payload => {
        if (scopeRef.current === scopeKey && payload?.lastJobId && payload.lastJobId !== detail.lastJobId) setTrackedUpdateJobId(canReadJobs ? payload.lastJobId : null);
      }).catch(() => undefined); }
    } finally { if (scopeRef.current === scopeKey) setIsSavingDraft(false); }
  }

  async function performRecoveryAction(trigger: 'retry' | 'destroy', replayOriginal = false) {
    if (!canPerformRecovery(trigger) || !session.token || !detail || workspace?.isReadOnly || recoverySubmittingRef.current ||
      (!replayOriginal && recoveryActionsDisabled)) return;
    let intent: RangeRecoveryIntent;
    try {
      const existing = readRangeRecoveryIntent(recoveryScope);
      if (existing && !replayOriginal) { setPendingRecoveryLookup(existing); return; }
      if (replayOriginal && !existing) return;
      if (existing && !canPerformRecovery(existing.trigger)) return;
      intent = existing ?? beginRangeRecoveryIntent(recoveryScope, trigger);
    } catch {
      setErrorMessage('无法保存原请求标识，请检查浏览器存储后重试。');
      return;
    }
    const context = recoveryContextRef.current;
    const isCurrent = () => isCurrentScope() && recoveryContextRef.current === context &&
      readRangeRecoveryIntent(recoveryScope)?.key === intent.key;
    recoverySubmittingRef.current = intent.key;
    setIsRecoverySubmitting(true);
    setPendingRecoveryLookup(intent);
    setErrorMessage(null);
    setSuccessMessage(null);
    let receivedJob = false;
    try {
      const job = await triggerRangeAction(apiBaseUrl, session.token, detail.id, intent.trigger, intent.key);
      if (!isCurrent()) return;
      if (job?.id) {
        receivedJob = true;
        acceptRecoveryIntent(intent, job.id, intent.trigger === 'destroy' ? '回收任务已提交，正在回收剩余云资源。' : detail.status === 'destroy_failed' ? '重试回收任务已提交。' : '重试创建任务已提交，实例将重新开通。');
        await reloadDetailSnapshot();
      } else {
        setErrorMessage('原请求结果尚未确认，正在只读查询回执。');
      }
    } catch (error) {
      if (!isCurrent()) return;
      if (!acceptedRecoveryRef.current) {
        // HTTP errors (including 4xx) cannot replace the durable rejection receipt.
        setPendingRecoveryLookup(intent);
        setErrorMessage('原请求结果尚未确认，正在只读查询回执。');
      } else if (receivedJob) {
        setErrorMessage('任务状态刷新失败，正在重试。');
      }
    } finally {
      if (isCurrentScope() && recoveryContextRef.current === context && recoverySubmittingRef.current === intent.key) {
        recoverySubmittingRef.current = null;
        setIsRecoverySubmitting(false);
        setPendingRecoveryTrigger(null);
      }
    }
  }

  async function handleSaveDraft() {
    if (!canEditTopology || !session.token || !detail) {
      return;
    }

    setIsSavingDraft(true);
    setErrorMessage(null);
    setSuccessMessage(null);

    try {
      const saved = await persistDraftChanges();

      if (!saved) {
        return;
      }

      setSuccessMessage('实例草稿已保存。');
    } finally {
      if (scopeRef.current === scopeKey) setIsSavingDraft(false);
    }
  }

  async function handleConfirmCopyTemplate() {
    if (!canCopyTemplate || !session.token || !detail || isCopyingTemplate || !templateCopyName.trim()) return;
    if (!canWriteOrchestration && !hasSavedTemplateDraft) { setErrorMessage('实例尚无已保存草稿，需要先保存草稿后再另存。'); return; }
    setIsCopyingTemplate(true); setErrorMessage(null); setSuccessMessage(null);
    const name = templateCopyName.trim(), description = templateCopyDescription.trim();
    try {
      const graph = JSON.stringify(topologyDraft);
      let request = copyRequestRef.current;
      if (!request || request.scope !== identityKey || request.graph !== graph || request.name !== name || request.description !== description) {
        const saved = canWriteOrchestration ? await persistDraftChanges() : detail;
        if (!saved || saved.draftRevision == null) return;
        request = { scope: identityKey, graph: JSON.stringify(readTopologyGraphDraft(saved.draftTopologyGraph ?? saved.runtimeTopologyGraph)), name, description, revision: saved.draftRevision, key: crypto.randomUUID() };
        copyRequestRef.current = request;
      }
      const result = await saveRangeInstanceAsTemplate(apiBaseUrl, session.token, detail.id, { name, description, expectedDraftRevision: request.revision }, request.key);
      if (scopeRef.current !== scopeKey) return;
      if (!result.templateId || result.rangeInstanceId !== detail.id || result.sourceDraftRevision !== request.revision || result.visibility !== 'private') throw new Error('另存返回不一致，请使用原请求重试。');
      sharedScreenCache?.invalidate(apiBaseUrl, session.token, 'templates:');
      setSuccessMessage(`已另存为私有拓扑“${result.name}”，原拓扑保持不变。`);
      copyRequestRef.current = null; setIsTemplateCopyDialogOpen(false);
    } catch (error) {
      if (scopeRef.current !== scopeKey) return;
      if (isUnauthorizedAdminError(error)) { session.logout(); router.replace('/admin/login'); }
      else setErrorMessage(error instanceof Error ? error.message : '另存结果未确认，请保持名称和配置不变后重试。');
    } finally { if (scopeRef.current === scopeKey) setIsCopyingTemplate(false); }
  }

  function openPackImageDialog(nodeId: string) {
    if (!canPackImage) return;
    const node =
      displayedDirectoryNodes.find((item) => item.id === nodeId) ??
      topologyNodes.find((item) => item.id === nodeId) ??
      null;

    if (!node) {
      return;
    }

    setPackImageError(null);
    setPackImageUnconfirmed(false);
    setPackTaskId(null);
    setPackImageDialog({
      nodeId,
      displayName: readDefaultPackImageName(node.label),
      defaultHostName: node.kind === 'ecs' ? (node.hostName ?? '') : '',
      defaultPassword: '',
      description: '',
    });
  }

  async function handleConfirmPackImage() {
    if (!canPackImage || !session.token || !detail || !packImageDialog || packImageUnconfirmed) {
      return;
    }

    const packScope = JSON.stringify([identityKey, scopeSession?.sessionGeneration]);
    if (packPendingRef.current === packScope) return;
    packPendingRef.current = packScope;
    const isCurrentPack = () => mountedRef.current && packIdentityRef.current === identityKey
      && (!scopeSession || readAdminSession()?.sessionGeneration === scopeSession.sessionGeneration);
    setPackImageError(null);
    setPendingNodeAction({
      nodeId: packImageDialog.nodeId,
      action: 'pack-image',
    });
    setErrorMessage(null);
    setSuccessMessage(null);

    try {
      const result = await runRangeInstanceNodeAction(apiBaseUrl, session.token, detail.id, packImageDialog.nodeId, 'pack-image', {
        displayName: packImageDialog.displayName,
        defaultHostName: packImageDialog.defaultHostName,
        defaultPassword: packImageDialog.defaultPassword,
        description: packImageDialog.description,
      });
      if (!isCurrentPack()) return;

      const responseToken = readAdminSession()?.token ?? session.token;
      sharedScreenCache?.invalidate(apiBaseUrl, responseToken, 'range-instances:');
      sharedScreenCache?.invalidate(apiBaseUrl, responseToken, resourceKey);
      sharedScreenCache?.invalidate(apiBaseUrl, responseToken, 'image-center:');
      sharedScreenCache?.invalidate(apiBaseUrl, responseToken, 'platform-images:');
      setPackImageDialog(null);
      setPackTaskId(result.packedImageArtifactId ?? null);
      setPackTasksOpen(true);
      setSuccessMessage(
        result.imageReady
          ? `镜像打包完成，已保存到我的镜像：${result.platformImageAsset?.displayName ?? packImageDialog.displayName}`
          : `镜像打包任务已提交，镜像可用后会出现在我的镜像：${packImageDialog.displayName}`,
      );
    } catch (error: unknown) {
      if (!isCurrentPack()) return;
      if (isUnauthorizedAdminError(error)) {
        if (readAdminSession()?.token && readAdminSession()?.token !== session.token) {
          setPackImageUnconfirmed(true);
          setPackImageError('登录已续期，原打包结果尚未确认；请先核对我的镜像，不要重复提交。');
          return;
        }
        session.logout();
        router.replace('/admin/login');
        return;
      }

      const message = error instanceof Error ? error.message : '打包结果尚未确认，请先检查我的镜像，不要重复提交。';
      setPackImageError(message);
      setErrorMessage(message);
      setPackTaskId(packedImageTaskIdFromError(error));
      setPackImageUnconfirmed(isPackedImageSubmissionUnconfirmed(error));
    } finally {
      if (packPendingRef.current === packScope) packPendingRef.current = null;
      if (isCurrentPack()) setPendingNodeAction(null);
    }
  }

  async function openResetDialog(nodeId:string) {
    const canResetNode = detail?.cloudProvider !== 'tencent_cloud' && workspace?.capabilities?.nodeReset !== false && (detail?.cloudProvider === 'alibaba_cloud' || detail?.cloudProvider === 'openstack');
    if(!session.token||!detail||!canOperateNodes||trackedUpdateJobId||!canResetNode)return;
    const node=directoryNodes.find(node=>node.id===nodeId),request=++resetPreviewRequestRef.current;
    resetOperationRef.current={idempotencyKey:`node-reset:${crypto.randomUUID()}`};
    setResetDialog({nodeId,nodeName:node?.label??nodeId,preview:null,loading:true,error:null,uncertain:false});
    try {
      const preview=await previewRangeInstanceNodeReset(apiBaseUrl,session.token,detail.id,nodeId,recoveryScope.workspaceId);
      if(!isCurrentScope()||request!==resetPreviewRequestRef.current)return;
      setResetDialog({nodeId,nodeName:preview.nodeName,preview,loading:false,error:null,uncertain:false});
    } catch(error) {
      if(isCurrentScope()&&request===resetPreviewRequestRef.current)
        setResetDialog(current=>current?{...current,loading:false,error:error instanceof Error?error.message:'重置前核验失败，未执行恢复。'}:null);
    }
  }

  async function confirmNodeReset(name:string) {
    if(!session.token||!resetDialog?.preview||!resetOperationRef.current||pendingNodeAction||!canOperateNodes)return;
    const preview=resetDialog.preview;
    setPendingNodeAction({nodeId:preview.nodeId,action:'reset'});
    setResetDialog(current=>current?{...current,error:null}:null);
    try {
      const result=await resetRangeInstanceNode(apiBaseUrl,session.token,preview,name,recoveryScope.workspaceId,resetOperationRef.current);
      if(!isCurrentScope())return;
      if(!result.jobId)throw new Error('未取得原重置任务 ID，请核对原提交，不要新建请求。');
      setTrackedUpdateJobId(canReadJobs ? result.jobId : null);setIsNodeResetBusy(canReadJobs);setResetDialog(null);resetOperationRef.current=null;
      setErrorMessage(null);setSuccessMessage('节点重置任务已受理，尚未完成。');
      await reloadDetailSnapshot();
    } catch(error) {
      if(!isCurrentScope())return;
      const uncertain=!(error instanceof AdminApiError)||error.status>=500;
      setResetDialog(current=>current?{...current,error:error instanceof Error?error.message:'提交结果尚未确认，请核对原任务。',uncertain}:null);
    } finally {if(isCurrentScope())setPendingNodeAction(null);}
  }

  async function handleNodeAction(nodeId: string, action: NodeActionName) {
    const allowed = action === 'open-vnc' ? canOpenVnc : action === 'pack-image' ? canPackImage : canOperateNodes;
    const node = directoryNodes.find(node => node.id === nodeId && node.kind === 'ecs');
    if (!allowed || !node || !session.token || !detail) {
      return;
    }

    const allowDnsVerify = workspace?.capabilities?.guestDnsCommand ?? (detail.cloudProvider !== 'openstack');
    if (action === 'verify-dns' && (!allowDnsVerify || !node.dns || node.cloudStatus !== 'Running')) return;
    if (['open-vnc', 'stop', 'reboot'].includes(action) && node.cloudStatus === 'Stopped') return;

    if (action === 'open-vnc') {
      setErrorMessage(null);
      setSuccessMessage(null);
      setVncTarget({ nodeId, label: node.label || nodeId });
      return;
    }

    if (action === 'pack-image') {
      openPackImageDialog(nodeId);
      return;
    }

    if (action === 'reset') {
      await openResetDialog(nodeId);
      return;
    }

    setPendingNodeAction({ nodeId, action });
    setErrorMessage(null);
    setSuccessMessage(null);

    try {
      const result = await runRangeInstanceNodeAction(apiBaseUrl, session.token, detail.id, nodeId, action, {});
      if (scopeRef.current !== scopeKey) { return; }
      sharedScreenCache?.invalidate(apiBaseUrl, session.token, 'range-instances:');
      sharedScreenCache?.invalidate(apiBaseUrl, session.token, resourceKey);

      if (action === 'verify-dns') {
        if (result.dnsVerification) {
          setDetail((current) => current ? { ...current, dnsVerification: { ...current.dnsVerification, [nodeId]: result.dnsVerification! } } : current);
        }
        if (result.dnsVerification?.status === 'verified') {
          setSuccessMessage('DNS 核验通过，主机内的 DNS 配置已生效。');
        } else if (result.dnsVerification?.status === 'pending' || result.dnsVerification?.status === 'checking') {
          setSuccessMessage('DNS 核验已提交，请查看节点的独立验证状态。');
        } else {
          setErrorMessage('DNS 核验未通过，请检查网卡、DNS 服务与初始化状态。实例不会自动重建。');
        }
        await reloadDetailSnapshot();
      }

      if (action === 'start') {
        setNodeStatusOverrides((current) => ({
          ...current,
          [nodeId]: 'Starting',
        }));
        setSuccessMessage('开机指令已提交。');
      }

      if (action === 'stop') {
        setNodeStatusOverrides((current) => ({
          ...current,
          [nodeId]: 'Stopping',
        }));
        setSuccessMessage('关机指令已提交。');
      }

      if (action === 'reboot') {
        setNodeStatusOverrides((current) => ({
          ...current,
          [nodeId]: 'Rebooting',
        }));
        setSuccessMessage('重启指令已提交。');
      }

      if (action === 'start' || action === 'stop' || action === 'reboot') {
        window.setTimeout(() => {
          void reloadDetailSnapshot().then((payload) => {
            if (!payload?.nodeStatuses?.[nodeId]) {
              return;
            }

            setNodeStatusOverrides((current) => ({
              ...current,
              [nodeId]: payload.nodeStatuses?.[nodeId] ?? current[nodeId],
            }));
          }).catch(() => undefined);
        }, 2500);
      }
    } catch (error: unknown) {
      if (scopeRef.current !== scopeKey) { return; }
      if (isUnauthorizedAdminError(error)) {
        session.logout();
        router.replace('/admin/login');
        return;
      }

      const message = error instanceof Error ? error.message : '节点操作失败，请稍后重试。';
      setErrorMessage(action === 'verify-dns' ? `${message} 实例不会自动重建。` : message);
    } finally {
      if (scopeRef.current === scopeKey) setPendingNodeAction(null);
    }
  }

  function commitTopologySnapshot(snapshot: TopologySnapshot, message: string) {
    if (!canEditTopology) {
      return;
    }

    const baseHistory = historyRef.current ?? createTopologyHistory({
      nodes: topologyNodes,
      edges: topologyEdges,
      viewport: topologyViewport,
      ...topologyRegionFields(topologyDraft?.regions),
    });
    const nextHistory = pushTopologySnapshot(baseHistory, snapshot);
    if (nextHistory === baseHistory) return;
    historyRef.current = nextHistory;
    setHistoryState(nextHistory);
    setChangePreview(null);
    setDraftGraph(writeTopologyViewport({
      schemaVersion: INSTANCE_TOPOLOGY_SCHEMA_VERSION,
      nodes: nextHistory.present.nodes,
      edges: nextHistory.present.edges,
      ...topologyRegionFields(nextHistory.present.regions),
    }, nextHistory.present.viewport));
    setSuccessMessage(null);
    setErrorMessage(null);
  }

  function handleRegionsChange(regions: TopologyRegion[]) {
    commitTopologySnapshot({ nodes: topologyNodes, edges: topologyEdges, viewport: topologyViewport, regions: readTopologyRegions(regions) }, '已更新画布区域。');
  }

  function restoreTopologyHistory(nextHistory: TopologyHistory, message: string) {
    if (!canEditTopology || nextHistory === historyRef.current) {
      return;
    }

    historyRef.current = nextHistory;
    setHistoryState(nextHistory);
    setChangePreview(null);
    setDraftGraph(writeTopologyViewport({
      schemaVersion: INSTANCE_TOPOLOGY_SCHEMA_VERSION,
      nodes: nextHistory.present.nodes,
      edges: nextHistory.present.edges,
      ...topologyRegionFields(nextHistory.present.regions),
    }, nextHistory.present.viewport));
    setSelection(clearTopologyObjects);
    setChangePreview(null);
    setSuccessMessage(message);
    setErrorMessage(null);
  }

  function handleSelectionChange(nextSelection: TopologySelection) {
    const validSelection: TopologySelection = nextSelection.regionKey ? clearTopologyObjects(nextSelection) : {
      nodeIds: [...new Set(nextSelection.nodeIds.filter((nodeId) => topologyNodes.some((node) => node.id === nodeId)))],
      edgeIds: [...new Set(nextSelection.edgeIds.filter((edgeId) => topologyEdges.some((edge) => edge.id === edgeId)))],
    };

    setSelection((current) => hasSameTopologySelection(current, validSelection) ? current : validSelection);
  }

  function handleFlowNodeActivate(nodeId: string) {
    if (!topologyNodes.some((node) => node.id === nodeId)) {
      return;
    }

    setSelection({ nodeIds: [nodeId], edgeIds: [] });
  }

  function handleAddTopologyNode(kind: 'router' | 'switch' | 'ecs' | 'container', position?: { x: number; y: number }) {
    if (!canEditTopology || kind === 'container') {
      return;
    }

    if (kind === 'router' && topologyNodes.some((node) => node.kind === 'router')) {
      setErrorMessage('当前拓扑只允许一个 Router。');
      return;
    }

    let kindOrdinal = topologyNodes.filter((node) => node.kind === kind).length + 1;
    while (topologyNodes.some((node) => node.kind === kind && node.label === readDefaultNodeLabel(kind, kindOrdinal))) kindOrdinal += 1;
    const nextNodeId = nextAvailableGraphId(kind, [...new Set([
      ...[...topologyNodes, ...deployedNodes].map(node => node.id),
      ...Object.keys(detail?.resourceSummary?.cloudReleaseDeadlines ?? {}),
    ])]);
    let switchCidr = '';
    if (kind === 'switch') {
      try {
        switchCidr = nextAvailableSwitchCidr(topologyNodes);
      } catch (error) {
        setErrorMessage(error instanceof Error ? error.message : '没有可用的交换机网段');
        return;
      }
    }
    const nextNode: TemplateNode =
      kind === 'router'
        ? {
            id: nextNodeId,
            kind: 'router',
            label: readDefaultNodeLabel('router', kindOrdinal),
            position: createNodePosition('router', kindOrdinal),
            description: '',
            routeRole: 'egress',
            egressType: 'internet',
            bindEip: false,
          }
        : kind === 'switch'
          ? { ...createDefaultSwitchNode(
              nextNodeId,
              readDefaultNodeLabel('switch', kindOrdinal),
              kindOrdinal,
            ), cidr: switchCidr, zoneKey: nextAvailableGraphId('zone', topologyNodes.filter((node): node is SwitchTemplateNode => node.kind === 'switch').map((node) => node.zoneKey)) }
          : createDefaultEcsNode(nextNodeId, readDefaultNodeLabel('ecs', kindOrdinal), kindOrdinal, detail?.cloudProvider ?? workspace?.provider);
    const positionedNode =
      position && Number.isFinite(position.x) && Number.isFinite(position.y)
        ? { ...nextNode, position }
        : nextNode;

    commitTopologySnapshot(
      { nodes: [...topologyNodes, positionedNode], edges: topologyEdges, viewport: topologyViewport },
      `已添加 ${positionedNode.label}，请补充属性和连接关系。`,
    );
    setSelection({ nodeIds: [positionedNode.id], edgeIds: [] });
  }

  function handleConnectTopologyNodes(connection: { source: string; target: string }) {
    if (!canEditTopology) {
      return;
    }

    const sourceNode = topologyNodes.find((node) => node.id === connection.source) ?? null;
    const targetNode = topologyNodes.find((node) => node.id === connection.target) ?? null;

    if (!sourceNode || !targetNode) {
      setErrorMessage('连线节点不存在，请重新选择。');
      return;
    }

    const isRouterSwitchPair =
      (sourceNode.kind === 'router' && targetNode.kind === 'switch')
      || (sourceNode.kind === 'switch' && targetNode.kind === 'router');
    const isSwitchEcsPair =
      (sourceNode.kind === 'switch' && targetNode.kind === 'ecs')
      || (sourceNode.kind === 'ecs' && targetNode.kind === 'switch');

    if (!isRouterSwitchPair && !isSwitchEcsPair) {
      setErrorMessage('第一阶段仅允许 Router -> Switch 或 Switch -> ECS 连线。');
      return;
    }

    const canonicalSource = sourceNode.kind === 'router' || sourceNode.kind === 'switch' && targetNode.kind === 'ecs'
      ? sourceNode
      : targetNode;
    const canonicalTarget = canonicalSource === sourceNode ? targetNode : sourceNode;
    const alreadyLinked = topologyEdges.some(
      (edge) => edge.fromNodeId === canonicalSource.id && edge.toNodeId === canonicalTarget.id,
    );

    if (alreadyLinked) {
      setErrorMessage('已存在相同连线。');
      return;
    }

    if (canonicalTarget.kind === 'ecs' && deployedNodeIds.includes(canonicalTarget.id)) { setErrorMessage('已有主机的网卡与交换机关联不可迁移，请只为新主机建立连接。'); return; }
    const nextNodes =
      canonicalSource.kind === 'switch' && canonicalTarget.kind === 'ecs'
        ? topologyNodes.map((node) =>
            node.id === canonicalTarget.id && node.kind === 'ecs'
              ? syncHostNicsWithLinkedSwitch(node, canonicalSource)
              : node,
          )
        : topologyNodes;
    const nextEdge: TemplateEdge = {
      id: `edge-${canonicalSource.id}-${canonicalTarget.id}`,
      fromNodeId: canonicalSource.id,
      toNodeId: canonicalTarget.id,
      relationType: 'manual',
      label: `${canonicalSource.label} -> ${canonicalTarget.label}`,
    };

    commitTopologySnapshot(
      { nodes: nextNodes, edges: [...topologyEdges, nextEdge], viewport: topologyViewport },
      `已创建连线：${canonicalSource.label} -> ${canonicalTarget.label}`,
    );
    setSelection({ nodeIds: [canonicalTarget.id], edgeIds: [] });
  }

  function handleDeleteTopologySelection() {
    if (!canEditTopology) {
      return;
    }

    const nodeIds = new Set(selection.nodeIds);
    const edgeIds = new Set(selection.edgeIds);
    const deletedNodes = topologyNodes.filter((node) => nodeIds.has(node.id));
    const deletedEdges = topologyEdges.filter(
      (edge) => edgeIds.has(edge.id) || nodeIds.has(edge.fromNodeId) || nodeIds.has(edge.toNodeId),
    );

    if (deletedNodes.some(node => node.kind === 'ecs') && !topologyNodes.some(node => node.kind === 'ecs' && !nodeIds.has(node.id))) {
      setErrorMessage('编排至少需要保留一台主机；回收全部资源请使用编排实例列表的销毁操作。');
      return;
    }

    if (deletedNodes.length === 0 && deletedEdges.length === 0) {
      setErrorMessage('请先选择节点或连线，再执行删除。');
      return;
    }

    if (deletedNodes.some(node => node.kind !== 'ecs' && deployedNodeIds.includes(node.id)) || deletedEdges.some(edge => deployedNodeIds.includes(edge.toNodeId) && !nodeIds.has(edge.toNodeId))) { setErrorMessage('已部署网络及已有主机的网卡连接不可删除；可删除主机或尚未部署的节点。'); return; }
    let nextNodes = topologyNodes.filter((node) => !nodeIds.has(node.id));
    deletedNodes.forEach((node) => {
      nextNodes = cleanupNodeReferencesAfterDeletion(nextNodes, node);
    });
    deletedEdges.forEach((edge) => {
      nextNodes = cleanupEdgeReferencesAfterDeletion(nextNodes, edge);
    });
    const nextEdges = topologyEdges.filter((edge) => !deletedEdges.includes(edge));

    commitTopologySnapshot(
      { nodes: nextNodes, edges: nextEdges, viewport: topologyViewport },
      deletedNodes.length > 0 ? `已删除 ${deletedNodes.length} 个节点。` : '已删除连线。',
    );
    setSelection({ nodeIds: [], edgeIds: [] });
  }

  function handleUpdateTopologyNode(nodeId: string, nextNode: TemplateNode) {
    if (!canEditTopology) {
      return;
    }

    const nextNodes = topologyNodes.map((node) => {
      if (node.id !== nodeId) {
        return node;
      }

      if (node.kind !== 'ecs' || nextNode.kind !== 'ecs' || deployedNodeIds.includes(node.id)) {
        return nextNode;
      }

      const privateIp = nextNode.nics?.[0]?.privateIp.trim() || nextNode.privateIp.trim();
      const preferredInstanceTypes = (detail?.cloudProvider ?? workspace?.provider) === 'tencent_cloud' || (detail?.cloudProvider ?? workspace?.provider) === 'openstack' ? [] : resolvePreferredInstanceTypes(nextNode.cpu, nextNode.memory);
      return {
        ...nextNode,
        privateIp,
        instanceType: preferredInstanceTypes[0],
        instanceTypeStrategy: preferredInstanceTypes.length > 0
          ? { mode: 'prefer-list' as const, preferredInstanceTypes: [...preferredInstanceTypes] }
          : { mode: 'auto' as const, preferredInstanceTypes: [] },
      };
    });

    const next = reconcileHostNicConnections(topologyNodes, nextNodes, topologyEdges, nodeId);
    commitTopologySnapshot({ ...next, viewport: topologyViewport }, '已更新节点属性。');
  }

  function handlePositionsCommit(positions: Array<{ id: string; position: { x: number; y: number } }>, regions?: TopologyRegion[]) {
    if (!canEditTopology) {
      return;
    }

    const positionsById = new Map(
      positions
        .filter(({ position }) => Number.isFinite(position.x) && Number.isFinite(position.y))
        .map(({ id, position }) => [id, position]),
    );
    const nextNodes = topologyNodes.map((node) =>
      positionsById.has(node.id) ? { ...node, position: positionsById.get(node.id)! } : node,
    );

    commitTopologySnapshot({ nodes: nextNodes, edges: topologyEdges, viewport: topologyViewport, ...(regions ? { regions } : {}) }, '已更新节点位置。');
  }

  function handleViewportCommit(viewport: TopologyViewport) {
    if (!canEditTopology || !readTopologyViewport(viewport)) {
      return;
    }

    const currentHistory = historyRef.current ?? createTopologyHistory({
      nodes: topologyNodes,
      edges: topologyEdges,
      viewport: topologyViewport,
      ...topologyRegionFields(topologyDraft?.regions),
    });
    historyRef.current = {
      ...currentHistory,
      present: {
        ...currentHistory.present,
        viewport,
      },
    };
    setHistoryState(historyRef.current);
    setChangePreview(null);
    setDraftGraph(writeTopologyViewport({
      schemaVersion: INSTANCE_TOPOLOGY_SCHEMA_VERSION,
      nodes: topologyNodes,
      edges: topologyEdges,
      ...topologyRegionFields(topologyDraft?.regions),
    }, viewport));
  }

  function handleLayoutAll(canvas?: TopologyLayoutSize) {
    if (!canEditTopology || topologyNodes.length === 0) {
      return;
    }

    try {
      commitTopologySnapshot(
        { nodes: layoutTopology(topologyNodes, topologyEdges, canvas), edges: topologyEdges, viewport: topologyViewport },
        '',
      );
    } catch {
      setErrorMessage('自动布局失败，请保留当前节点位置。');
    }
  }

  function handleUndo() {
    if (canEditTopology && historyRef.current) {
      restoreTopologyHistory(undoTopology(historyRef.current), '已撤销上一步拓扑操作。');
    }
  }

  function handleRedo() {
    if (canEditTopology && historyRef.current) {
      restoreTopologyHistory(redoTopology(historyRef.current), '已重做上一步拓扑操作。');
    }
  }

  if (!isPageActive) return null;

  return (
    <main className="admin-screen range-instance-detail-screen min-w-0">
      <section className="admin-workbench-surface range-instance-detail-workbench">
        <AdminPageHeader
          title="实例详情"
          action={<div className="flex flex-wrap gap-2">{listReturn ? <Button size="sm" variant="outline" onClick={leave.close}>返回编排实例</Button> : workbenchReturn ? <WorkbenchResourceContext onReturn={leave.close} /> : null}{detail?.status === 'running' && canControlOrchestration && privateInstance ? <InstancePowerMenu apiBaseUrl={apiBaseUrl} token={session.token} scopeKey={identityKey} target={{ kind: 'range', id: rangeId }} name={detail.name || rangeId} label="实例操作" sources={[detail]} disabled={workspace?.isReadOnly || detail.cloudProvider === 'tencent_cloud' || workspace?.capabilities?.powerControl === false} onChanged={() => { void reloadDetailSnapshot(); }} /> : null}{canReadImageExports ? <Button type="button" variant="outline" onClick={() => { setPackTaskId(null); setPackTasksOpen(true); }}>镜像导出</Button> : null}</div>}
        />
        {leave.confirmation}
        {isPageActive && canReadImageExports && packTasksOpen ? <PackedImageTasksDialog key={identityKey} apiBaseUrl={apiBaseUrl} token={session.token ?? ''} open onOpenChange={setPackTasksOpen} sourceRangeInstanceId={rangeId} initialTaskId={packTaskId} canVerifyImages={canWriteImage} /> : null}

        {detail && errorMessage ? <AdminNotice tone="error" className="mt-4">{errorMessage}</AdminNotice> : null}
        {isPageActive ? <AdminActionNotice message={successMessage} onDismiss={() => setSuccessMessage(null)} /> : null}

        {detail ? (
          <>
            <section className="range-instance-overview-grid" data-read-only={detail.readOnly || undefined}>
                <div className="range-instance-overview-item">
                  <span>实例名</span>
                  <strong>{detail.name?.trim() || detail.id}</strong>
                </div>
                {detail.source === 'class' && <div className="range-instance-overview-item" style={detail.readOnly ? { gridColumn: '1 / -1' } : undefined}>
                  <span>教学归属</span>
                  <strong>{teachingContextLabel(detail)}</strong>
                </div>}
                <div className="range-instance-overview-item">
                  <span>场景名称</span>
                  <strong title={readScenarioName(detail)}>{readScenarioName(detail)}</strong>
                </div>
                <div className="range-instance-overview-item">
                  <span>当前状态</span>
                  <strong data-status={detail.powerControl ? undefined : detail.status}>{detail.powerControl ? <InstancePowerBadge instance={detail} /> : getStatusLabel(detail.status)}</strong>
                </div>
                <div className="range-instance-overview-item">
                  <span>创建人</span>
                  <strong>{detail.createdBy?.trim() || '未记录'}</strong>
                </div>
                <div className="range-instance-overview-item">
                  <span>创建时间</span>
                  <strong>{formatAdminDateTime(detail.createdAt)}</strong>
                </div>
                <div className="range-instance-overview-item">
                  <span>平台到期</span>
                  <strong>{formatAdminDateTime(detail.expiresAt)}</strong>
                </div>
                {!detail.readOnly && <><div className="range-instance-overview-item">
                  <span>{isPlatformPortMappingMode(detail) ? '平台映射入口' : '公网IP（DNAT IP）'}</span>
                  {isPlatformPortMappingMode(detail) ? (
                    <div className="min-w-0">
                      <PlatformMappedEntryCell entries={detail.platformPortMappings} showAll emptyText="暂无" />
                    </div>
                  ) : (
                    <strong>{detail.accessEntry?.publicIp ?? '暂无'}</strong>
                  )}
                </div>
                <div className="range-instance-overview-item">
                  <span>网络规则</span>
                  <strong className="break-keep">{formatNetworkRuleSummary(detail)}</strong>
                </div></>}
            </section>

            {detail.readOnly ? <>
              {canManageNodes && <Button id="workspace-range-nodes" variant="outline" size="sm" className="mr-2" onClick={() => setDelegatedNodesOpen(true)}>节点管理</Button>}
              {canManageNodes && delegatedNodesOpen && session.token && workspace?.id && <WorkspaceRangeNodesDialog key={`${workspace.id}:${rangeId}`}
                apiBaseUrl={apiBaseUrl} token={session.token} workspaceId={workspace.id} actorId={session.profile?.id ?? ''} rangeId={rangeId} canControl={Boolean(canControlDelegated)} hostRights={classHostRights} deadline={detail.expiresAt}
                targetAccessMode={detail.targetAccessMode ?? detail.accessMode} platformPortMappings={detail.platformPortMappings}
                name={detail.name ?? rangeId} classInstance={detail.source === 'class'} onClose={() => setDelegatedNodesOpen(false)} />}
              {canReleaseDelegated ? <Button id="workspace-range-release" variant="outline" size="sm" onClick={() => setDelegatedReleaseOpen(true)}>回收整套编排</Button>
                : !canManageNodes && <p className="mt-3 text-sm text-muted-foreground">当前权限可查看实例基本信息。</p>}
              {canReleaseDelegated && delegatedReleaseOpen && session.token && workspace?.id && <WorkspaceRangeReleaseDialog key={`${workspace.id}:${rangeId}`}
                apiBaseUrl={apiBaseUrl} token={session.token} workspaceId={workspace.id} rangeId={rangeId} onClose={() => setDelegatedReleaseOpen(false)}
                onAccepted={() => { setDelegatedReleaseOpen(false); setSuccessMessage('整套回收已受理，可在原编排中核对作业。'); setLoadAttempt(value => value + 1); }} />}
            </> : <>
            {pendingRecoveryLookup ? (
              <section aria-label="原请求状态确认" className="mt-4 rounded-md border border-border px-4 py-3">
                <p className="text-sm">原{pendingRecoveryLookup.trigger === 'destroy' ? '回收' : '重试'}请求结果尚未确认，正在只读查询。请确认原请求结果后再发起其他操作。</p>
                <div className="mt-2 flex flex-wrap gap-2">
                  <Button onClick={() => setPendingRecoveryLookup({ ...pendingRecoveryLookup })} size="sm" type="button" variant="outline">查询请求状态</Button>
                  {canPerformRecovery(pendingRecoveryLookup.trigger) ? <Button disabled={Boolean(workspace?.isReadOnly) || isRecoverySubmitting} onClick={() => void performRecoveryAction(pendingRecoveryLookup.trigger, true)} size="sm" type="button" variant="outline">安全重试原请求</Button> : null}
                </div>
              </section>
            ) : null}
            {detail.status === 'create_failed' || detail.status === 'destroy_failed' ? (
              <section aria-label="失败恢复" className="mt-4 rounded-md border border-destructive/40 bg-destructive/5 px-4 py-3">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="min-w-0">
                    <p className="text-sm font-semibold">
                      实例恢复{detail.recoverySummary ? ` · ${readRecoveryCategoryLabel(detail.recoverySummary.category)}` : ''}
                    </p>
                    <p className="mt-1 text-sm text-muted-foreground">
                      {detail.recoverySummary?.summary ?? detail.errorSummary?.trim() ?? '实例当前处于失败状态，请查看任务详情确认原因。'}
                    </p>
                    {detail.recoverySummary?.suggestions.length ? (
                      <ul className="mt-1 list-disc pl-5 text-xs text-muted-foreground">
                        {detail.recoverySummary.suggestions.map((suggestion) => (
                          <li key={suggestion}>{suggestion}</li>
                        ))}
                      </ul>
                    ) : null}
                    {detail.status === 'create_failed' && !canRetryRecovery ? (
                      <p className="mt-1 text-xs text-destructive">该失败通常需要先按上述建议处理根因；确认已处理后可直接重试创建。</p>
                    ) : null}
                  </div>
                  <div className="flex shrink-0 flex-wrap gap-2">
                    {detail.status === 'create_failed' && canControlOrchestration ? (
                      <Button
                        disabled={recoveryActionsDisabled}
                        onClick={() => void performRecoveryAction('retry')}
                        size="sm"
                        type="button"
                        variant="outline"
                      >
                        {isRecoverySubmitting && pendingRecoveryTrigger === null ? '处理中...' : '重试创建'}
                      </Button>
                    ) : null}
                    {detail.status === 'destroy_failed' && canControlOrchestration ? (
                      <Button disabled={recoveryActionsDisabled} onClick={() => setPendingRecoveryTrigger('retry')} size="sm" type="button" variant="outline">
                        重试回收
                      </Button>
                    ) : null}
                    {detail.status === 'create_failed' && canDestroyOrchestration ? (
                      <Button disabled={recoveryActionsDisabled} onClick={() => setPendingRecoveryTrigger('destroy')} size="sm" type="button" variant="destructive">
                        回收资源
                      </Button>
                    ) : null}
                  </div>
                </div>
              </section>
            ) : null}

            {!canReadJobs && detail.lastJobId ? <p className="mt-3 text-xs text-muted-foreground">当前权限可查看实例资料，作业进度需要作业读取权限。</p> : null}
            <div className="range-instance-detail-toolbar">
              <Tabs onValueChange={(value) => setActiveTab(value as WorkbenchTab)} value={activeTab}>
                <TabsList aria-label="实例详情视图切换" variant="line">
                  <TabsTrigger value="directory">
                    节点目录
                  </TabsTrigger>
                  <TabsTrigger value="topology"
                    onMouseEnter={() => void preloadRangeInstanceTopologyWorkspace().catch(() => undefined)}
                    onFocus={() => void preloadRangeInstanceTopologyWorkspace().catch(() => undefined)}>
                    拓扑结构
                  </TabsTrigger>
                </TabsList>
              </Tabs>

              {activeTab === 'topology' && canOperateInstance && (canWriteOrchestration || canCopyTemplate) ? (
                <div className="range-instance-workbench-actions">
                  {canWriteOrchestration ? <><Button disabled={!canEditTopology} onClick={() => handleAddTopologyNode('ecs')} size="sm" type="button" variant="outline">添加主机</Button>
                  <Button
                    disabled={isSavingDraft || isCopyingTemplate}
                    onClick={() => void handleSaveDraft()}
                    size="sm"
                    type="button"
                    variant="outline"
                  >
                      {isSavingDraft ? '处理中...' : '保存草稿'}
                  </Button></> : null}
                  {canWriteOrchestration && canControlOrchestration ? <Button
                    disabled={!canApplyInstance || isSavingDraft || isCopyingTemplate || Boolean(trackedUpdateJobId)}
                    title={!canApplyInstance ? '当前尚未开放编排资源变更。' : undefined}
                    onClick={() => void handleApplyDraft()}
                    size="sm"
                    type="button"
                    variant="outline"
                  >
                      {isSavingDraft ? '处理中...' : '预览变更'}
                  </Button> : null}
                  {canCopyTemplate ? <Button
                    disabled={isSavingDraft || isCopyingTemplate || !canWriteOrchestration && !hasSavedTemplateDraft}
                    title={!canWriteOrchestration && !hasSavedTemplateDraft ? '实例尚无已保存草稿，需要先保存草稿后再另存。' : undefined}
                    onClick={() => { setTemplateCopyName(templateCopyName || `${detail.name ?? '编排'}-副本`); setIsTemplateCopyDialogOpen(true); }}
                    size="sm"
                    type="button"
                  >
                      {isCopyingTemplate ? '处理中...' : '另存为新拓扑'}
                  </Button> : null}
                </div>
              ) : null}
            </div>

            {activeTab === 'topology' && (pendingAddedHosts.length > 0 || pendingDeletedHosts.length > 0) ? <AdminNotice tone={pendingDeletedHosts.length ? 'warning' : 'info'} className="mb-3"><div className="flex flex-wrap gap-x-3 gap-y-1"><span>待创建主机 {pendingAddedHosts.length}</span><span>待回收主机 {pendingDeletedHosts.length}</span><span>草稿尚未应用</span></div></AdminNotice> : null}
            <div
              className={
                activeTab === 'directory'
                  ? 'range-instance-detail-content is-directory'
                  : 'range-instance-detail-content is-topology'
              }
            >
              {activeTab === 'directory' ? (
                <div className="range-instance-detail-main">
                  <RangeInstanceNodeDirectory
                    nodes={displayedDirectoryNodes}
                    onNodeAction={handleNodeAction}
                    onOpenContainerTerminal={(nodeId, label) => setContainerTerminalTarget({ nodeKey: nodeId, label })}
                    onOpenContainerProxy={async () => {
                      if (!session.token || !detail) return;
                      try {
                        const proxySession = await issueOpenStackContainerProxySession(apiBaseUrl, session.token, detail.id);
                        const targetUrl = resolveSameOriginContainerProxyUrl(proxySession.proxyPath);
                        if (!targetUrl) {
                          setErrorMessage('返回的容器访问路径无效，请刷新页面后重试。');
                          return;
                        }
                        window.open(targetUrl, '_blank', 'noopener,noreferrer');
                      } catch (error) {
                        setErrorMessage(error instanceof Error ? error.message : '建立容器访问会话失败。');
                      }
                    }}
                    allowActions={canOperateNodes || canOpenVnc || canPackImage}
                    allowControl={canOperateNodes}
                    allowDnsVerify={workspace?.capabilities?.guestDnsCommand ?? detail.cloudProvider !== 'openstack'}
                    allowVnc={canOpenVnc}
                    allowPackImage={canPackImage}
                    allowCredentials={canReadCredentials}
                    allowReset={detail.cloudProvider !== 'tencent_cloud' && workspace?.capabilities?.nodeReset !== false && (detail.cloudProvider === 'alibaba_cloud' || detail.cloudProvider === 'openstack')}
                    pendingAction={pendingNodeAction}
                    isRefreshing={isRefreshingDetail}
                  />
                </div>
              ) : (
                <RangeInstanceTopologyWorkspace
                  editable={canEditTopology}
                  deployedNodeIds={deployedNodeIds}
                  nodes={topologyNodes}
                  edges={topologyEdges}
                  regions={topologyDraft?.regions}
                  onRegionsChange={canEditTopology ? handleRegionsChange : undefined}
                  linkedSwitchIdsByHostId={linkedSwitchIdsByHostId}
                  instanceTypeAvailability={instanceTypeAvailability}
                  platformImageAssets={platformImageAssets}
                  runtimeNodeStatus={selectedTopologyNode ? detail?.powerControl?.hosts?.[selectedTopologyNode.id]?.status ?? detail?.nodeStatuses?.[selectedTopologyNode.id] ?? null : null}
                  selection={selection}
                  viewport={topologyViewport}
                  onAddNode={canEditTopology ? handleAddTopologyNode : undefined}
                  onConnect={canEditTopology ? handleConnectTopologyNodes : undefined}
                  onDeleteSelection={canEditTopology ? handleDeleteTopologySelection : undefined}
                  onLayoutAll={canEditTopology ? handleLayoutAll : undefined}
                  onNodeActivate={handleFlowNodeActivate}
                  onPositionsCommit={canEditTopology ? handlePositionsCommit : undefined}
                  onRedo={canEditTopology ? handleRedo : undefined}
                  onSelectionChange={handleSelectionChange}
                  onUndo={canEditTopology ? handleUndo : undefined}
                  onUpdateNode={canEditTopology ? handleUpdateTopologyNode : undefined}
                  onViewportCommit={canEditTopology ? handleViewportCommit : undefined}
                />
              )}
            </div></>}
          </>
        ) : errorMessage ? <AsyncContentState title="实例详情加载失败" description={errorMessage} variant="error" onRetry={canReadDetail ? () => setLoadAttempt((attempt) => attempt + 1) : undefined} />
          : <RangeInstanceDetailContentLoading />}
      </section>

      {canApplyInstance && changePreview ? (
        <RangeChangePreviewDialog preview={changePreview} pending={isSavingDraft} onClose={() => setChangePreview(null)} onConfirm={() => void handleConfirmApply()} />
      ) : null}
      {containerTerminalTarget && detail && session.token ? (
        <ContainerExecTerminalDialog
          apiBaseUrl={apiBaseUrl}
          token={session.token}
          instanceId={detail.id}
          nodeKey={containerTerminalTarget.nodeKey}
          containerLabel={containerTerminalTarget.label}
          open
          onOpenChange={open => { if (!open) setContainerTerminalTarget(null); }}
        />
      ) : null}
      {vncTarget && detail && session.token ? (
        <VmVncDialog
          key={`${scopeKey}:${vncTarget.nodeId}`}
          open
          title={vncTarget.label}
          apiBaseUrl={apiBaseUrl}
          loadUrl={async () => {
            const token = readAdminSession()?.token ?? session.token;
            if (!token) throw new Error('会话已失效，请重新登录。');
            try {
              const result = await runRangeInstanceNodeAction(apiBaseUrl, token, detail.id, vncTarget.nodeId, 'open-vnc', {});
              return result.webTerminalUrl ?? result.vncUrl ?? null;
            } catch (error: unknown) {
              if (isUnauthorizedAdminError(error)) {
                session.logout();
                router.replace('/admin/login');
              }
              throw error;
            }
          }}
          onOpenChange={open => { if (!open) setVncTarget(null); }}
        />
      ) : null}
      {canOperateNodes && resetDialog?<RangeNodeResetDialog key={resetDialog.nodeId} {...resetDialog} pending={pendingNodeAction?.action==='reset'}
        onClose={()=>{setResetDialog(null);resetOperationRef.current=null;resetPreviewRequestRef.current++;}}
        onRetryPreview={()=>void openResetDialog(resetDialog.nodeId)} onConfirm={name=>void confirmNodeReset(name)} />:null}
      <ConfirmActionDialog
        confirmLabel={pendingRecoveryTrigger === 'retry' ? '确认重试' : '确认回收'}
        description={pendingRecoveryTrigger === 'retry'
          ? `将重试回收“${detail?.name?.trim() || rangeId}”的剩余资源，不可恢复。`
          : `将回收“${detail?.name?.trim() || rangeId}”已创建资源，不可恢复。`}
        open={pendingRecoveryTrigger !== null && canPerformRecovery(pendingRecoveryTrigger)}
        pending={isRecoverySubmitting}
        title={pendingRecoveryTrigger === 'retry' ? '重试回收实例资源' : '回收失败实例资源'}
        onConfirm={() => {
          if (pendingRecoveryTrigger) {
            void performRecoveryAction(pendingRecoveryTrigger);
          }
        }}
        onOpenChange={(open) => {
          if (!open && !isRecoverySubmitting) {
            setPendingRecoveryTrigger(null);
          }
        }}
      />
      <AdminDialog open={canCopyTemplate && isTemplateCopyDialogOpen} title="另存为新拓扑" description="保存为新的私有编排拓扑。" pending={isCopyingTemplate}
        onOpenChange={setIsTemplateCopyDialogOpen} footer={<><Button disabled={isCopyingTemplate} variant="outline" onClick={() => setIsTemplateCopyDialogOpen(false)}>取消</Button><Button disabled={isCopyingTemplate || !templateCopyName.trim()} onClick={() => void handleConfirmCopyTemplate()}>{isCopyingTemplate ? '正在保存…' : '保存新拓扑'}</Button></>}>
        <div className="grid gap-3"><label className="grid gap-2 text-sm"><span>新拓扑名称</span><Input autoFocus maxLength={80} aria-label="新拓扑名称" value={templateCopyName} disabled={isCopyingTemplate} onChange={event => setTemplateCopyName(event.target.value)} /></label><label className="grid gap-2 text-sm"><span>描述</span><Input aria-label="新拓扑描述" value={templateCopyDescription} disabled={isCopyingTemplate} onChange={event => setTemplateCopyDescription(event.target.value)} /></label></div>
      </AdminDialog>

      {isPageActive && canPackImage && packImageDialog && detail ? (
        <AdminDialog
          footer={
            <>
              <Button disabled={pendingNodeAction?.action === 'pack-image'} type="button" variant="outline" onClick={() => setPackImageDialog(null)}>
                取消
              </Button>
              <Button
                disabled={pendingNodeAction?.action === 'pack-image' || packImageUnconfirmed || packImageDialog.displayName.trim().length === 0}
                type="button"
                onClick={() => void handleConfirmPackImage()}
              >
                {pendingNodeAction?.action === 'pack-image' ? '处理中...' : '确认打包'}
              </Button>
            </>
          }
          open
          pending={pendingNodeAction?.action === 'pack-image'}
          size="wide"
          title="二次打包镜像"
          onOpenChange={(open) => !open && setPackImageDialog(null)}
        >
            {packImageError ? <AdminNotice tone="error" className="mb-3">{packImageError}</AdminNotice> : null}
            {packImageError ? <Button type="button" variant="outline" disabled={pendingNodeAction?.action === 'pack-image'} onClick={() => { setPackImageDialog(null); setPackTasksOpen(true); }}>查看导出记录</Button> : null}
            <div className="template-workbench-dialog-grid">
              <label>
                <span>镜像名</span>
                <Input
                  autoFocus
                  aria-label="镜像名"
                  value={packImageDialog.displayName}
                  onChange={(event) =>
                    setPackImageDialog((current) =>
                      current
                        ? {
                            ...current,
                            displayName: event.target.value,
                          }
                        : current,
                    )
                  }
                />
              </label>
              <label>
                <span>默认主机名</span>
                <Input
                  aria-label="默认主机名"
                  placeholder="留空则使用当前主机名"
                  value={packImageDialog.defaultHostName}
                  onChange={(event) =>
                    setPackImageDialog((current) =>
                      current
                        ? {
                            ...current,
                            defaultHostName: event.target.value,
                          }
                        : current,
                    )
                  }
                />
              </label>
              <label>
                <span>默认密码</span>
                <Input
                  aria-label="默认密码"
                  placeholder="留空则沿用原实例密码"
                  value={packImageDialog.defaultPassword}
                  onChange={(event) =>
                    setPackImageDialog((current) =>
                      current
                        ? {
                            ...current,
                            defaultPassword: event.target.value,
                          }
                        : current,
                    )
                  }
                />
              </label>
              <label>
                <span>镜像备注</span>
                <Input
                  aria-label="镜像备注"
                  placeholder="选填"
                  value={packImageDialog.description}
                  onChange={(event) =>
                    setPackImageDialog((current) =>
                      current
                        ? {
                            ...current,
                            description: event.target.value,
                          }
                        : current,
                    )
                  }
                />
              </label>
            </div>
        </AdminDialog>
      ) : null}
    </main>
  );
}
