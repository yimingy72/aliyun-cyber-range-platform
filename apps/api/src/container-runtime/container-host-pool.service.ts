import { Inject, Injectable, Optional } from '@nestjs/common';

import {
  planRangeContainerIpvlan,
  planSingleContainerIsolation,
} from './container-ipvlan-planner';
import type {
  AttachedZoneHostInterface,
  ContainerHostPlacement,
  ContainerHostPoolConfig,
  ContainerHostRecord,
  ContainerSnapshotResult,
  DockerRegistryAuth,
  ManagedContainerDeployment,
  OpenStackContainerNetworkZoneSpec,
  OpenStackContainerNodeSpec,
  OpenStackContainerPortExposure,
  PlannedContainerNftablesPolicy,
  PlannedParentNetdevGuard,
  PlannedSingleContainerExternalAccess,
  PoolInfrastructureContract,
  PrecreatedOpenTofuHostZonePort,
  RangeContainersDeploymentResult,
  SingleContainerDeploymentResult,
} from './container-runtime.types';
import {
  DEFAULT_DOCKER_MTU,
  evaluateSharedHostCompatibility,
  type DockerMtlsClientLike,
} from './docker-mtls-client';
import {
  extractImageRegistryHost,
  extractRegistryHostPort,
  normalizeRegistryHostForMatch,
  rewritePrivateRegistryImageRef,
} from './registry-endpoint';

export const CONTAINER_HOST_POOL_CONFIG = Symbol('CONTAINER_HOST_POOL_CONFIG');
export const OPENSTACK_CONTAINER_HOST_DRIVER = Symbol('OPENSTACK_CONTAINER_HOST_DRIVER');
export const DOCKER_MTLS_CLIENT_FACTORY = Symbol('DOCKER_MTLS_CLIENT_FACTORY');

const DEFAULT_PROXY_PORT_MIN = 30000;
const DEFAULT_PROXY_PORT_MAX = 44999;
const DEFAULT_TCP_FORWARD_PORT_MIN = 45000;
const DEFAULT_TCP_FORWARD_PORT_MAX = 59999;
const DEFAULT_WORKSPACE_PARTITION = '__default__';

function hostStorageKey(hostKey: string, cloudWorkspaceId?: string): string {
  const ws = cloudWorkspaceId?.trim() || DEFAULT_WORKSPACE_PARTITION;
  return `${ws}::${hostKey.trim()}`;
}

export interface ProvisionWarmHostRequest {
  poolId: string;
  cloudWorkspaceId?: string;
  hostKey: string;
  role: 'warm' | 'shared_single' | 'dedicated';
  usernsRemapRequired: boolean;
  dockerMtu: number;
  flavorTierKey?: string;
  flavorId?: string;
  flavorName?: string;
  bootstrapServerCertPem?: string;
  bootstrapServerKeyPem?: string;
  userData?: string;
  infrastructure?: PoolInfrastructureContract;
  metadata: Record<string, string>;
  onServerCreated?: (host: ContainerHostRecord) => Promise<void> | void;
  onProvisionFailed?: (
    host: ContainerHostRecord,
    info: { cleanedUp: boolean; error: unknown },
  ) => Promise<void> | void;
}

export interface ContainerHostLifecycleObserver {
  onHostProvisioning?(host: ContainerHostRecord, cloudWorkspaceId?: string): Promise<void>;
  onHostReady?(host: ContainerHostRecord, cloudWorkspaceId?: string): Promise<void>;
  onHostProvisionFailed?(
    host: ContainerHostRecord,
    info: { cleanedUp: boolean; error: unknown },
    cloudWorkspaceId?: string,
  ): Promise<void>;
  onHostUpdated?(host: ContainerHostRecord, cloudWorkspaceId?: string): Promise<void>;
  onHostDestroyed?(hostKey: string, cloudWorkspaceId?: string): Promise<void>;
}

export interface AttachedInterfaceResult {
  portId: string;
  macAddress: string;
  linuxInterfaceName?: string;
}

/**
 * Redlines #6 & #7 + P0-2 OpenStack driver contract:
 * - Pool VMs are created/destroyed/reconciled dynamically via Nova API (never in OpenTofu pool state).
 * - Range Neutron zone ports & reserved container IP ports are owned EXCLUSIVELY by OpenTofu range state;
 *   runtime NEVER creates or deletes range Neutron ports — it only hot-attaches and detaches them via Nova.
 * - Container-level nftables rules are injected into the container's own netns via `nsenter --net=/proc/<pid>/ns/net`.
 */
export interface OpenStackContainerHostDriver {
  provisionWarmHost(request: ProvisionWarmHostRequest): Promise<ContainerHostRecord>;
  destroyHost(host: ContainerHostRecord): Promise<void>;
  attachPortToHost(instanceId: string, portId: string, cloudWorkspaceId?: string): Promise<AttachedInterfaceResult>;
  detachPortFromHost(instanceId: string, portId: string, cloudWorkspaceId?: string): Promise<void>;
  /**
   * Resolves per-workspace container host pool infrastructure & Registry pull host/auth overrides
   * (merging `accountContext.providerConfig.containerRegistry` + `containerHostPool` on top of env fallback).
   */
  resolveWorkspaceRuntimeConfig?(
    cloudWorkspaceId?: string,
    baseInfrastructure?: PoolInfrastructureContract,
  ): Promise<
    | {
        infrastructure?: PoolInfrastructureContract;
        privateRegistryPullHost?: string;
        registryProject?: string;
        registryAuth?: DockerRegistryAuth;
      }
    | undefined
  >;
  /**
   * Redline #9 & #12: Match hot-attached NIC strictly by MAC address (refusing MGMT_MAC),
   * flush accidental IP/routes, align MTU <= parent MTU, and execute `ip link set <dev> up`.
   */
  prepareIpvlanParentByMac?(host: ContainerHostRecord, macAddress: string, mtu?: number): Promise<string>;
  /**
   * P0-2: Defense-in-depth host `netdev` ingress/egress fallback guard on the range ipvlan parent interface.
   */
  applyParentNetdevGuard?(
    host: ContainerHostRecord,
    linuxInterfaceName: string,
    guard: PlannedParentNetdevGuard,
  ): Promise<void>;
  removeParentNetdevGuard?(
    host: ContainerHostRecord,
    linuxInterfaceName: string,
    guard: PlannedParentNetdevGuard,
  ): Promise<void>;
  /**
   * P0-2 & Redline #8: Apply/remove container-netns nftables rules via `nsenter --net=/proc/<pid>/ns/net`.
   */
  applyContainerNetnsNftables?(
    host: ContainerHostRecord,
    containerPid: number,
    policy: PlannedContainerNftablesPolicy,
  ): Promise<void>;
  removeContainerNetnsNftables?(
    host: ContainerHostRecord,
    containerPid: number,
    policy: PlannedContainerNftablesPolicy,
  ): Promise<void>;
}

export type DockerMtlsClientFactory = (host: ContainerHostRecord) => DockerMtlsClientLike;

export interface LeaseHostForRangeRequest {
  rangeInstanceId: string;
  cloudWorkspaceId?: string;
  ownerId?: string;
  networkZones: OpenStackContainerNetworkZoneSpec[];
  containerNodes: OpenStackContainerNodeSpec[];
  precreatedHostZonePorts: Record<string, PrecreatedOpenTofuHostZonePort>;
  flavorTier?: { tierKey: string; flavorId?: string; flavorName?: string };
  pullImages?: boolean;
  registryAuth?: DockerRegistryAuth;
}

export interface LeaseMultiHostRangeRequest {
  rangeInstanceId: string;
  cloudWorkspaceId?: string;
  ownerId?: string;
  networkZones: OpenStackContainerNetworkZoneSpec[];
  slots: Array<{
    hostSlotKey: string;
    flavorTier: { tierKey: string; flavorId?: string; flavorName?: string };
    containerNodes: OpenStackContainerNodeSpec[];
    /** Keyed by zoneKey OR `<hostSlotKey>:<zoneKey>` from OpenTofu `container_host_ports`. */
    precreatedHostZonePorts: Record<string, PrecreatedOpenTofuHostZonePort>;
  }>;
  pullImages?: boolean;
  registryAuth?: DockerRegistryAuth;
}

export interface MultiHostRangeContainersDeploymentResult {
  rangeInstanceId: string;
  hostDeployments: RangeContainersDeploymentResult[];
}

export interface ScheduleSingleContainerRequest {
  singleInstanceId: string;
  cloudWorkspaceId?: string;
  ownerId: string;
  node: OpenStackContainerNodeSpec;
  internalOnly?: boolean;
  subnetCidr?: string;
  pullImage?: boolean;
  registryAuth?: DockerRegistryAuth;
}

export interface ContainerNodeReference {
  instanceId: string;
  nodeKey?: string;
}

export interface SnapshotContainerOptions {
  targetRepo: string;
  targetTag: string;
  comment?: string;
  author?: string;
  push?: boolean;
  registryAuth?: DockerRegistryAuth;
}

export interface SharedHostImageGcEntry {
  hostKey: string;
  diskUsagePercent: number | null;
  imagesDeleted: number;
  spaceReclaimedBytes: number;
}

export interface PoolReconcileSummary {
  reclaimedHostKeys: string[];
  provisionedHostKeys: string[];
  prunedImages?: SharedHostImageGcEntry[];
  warmHostCount: number;
  sharedSingleHostCount: number;
  leasedRangeHostCount: number;
  leasedDedicatedSingleHostCount: number;
  totalActiveHosts: number;
}

export interface ContainerHostPoolStats {
  poolId: string;
  warm: number;
  leasedRange: number;
  leasedDedicatedSingle: number;
  sharedSingle: number;
  draining: number;
  totalActive: number;
  activeSingleContainers: number;
  activeRangeDeployments: number;
}

interface RangeLeaseState {
  rangeInstanceId: string;
  cloudWorkspaceId?: string;
  hostKey: string;
  attachedZones: AttachedZoneHostInterface[];
  parentNetdevGuards: Array<{ linuxInterfaceName: string; guard: PlannedParentNetdevGuard }>;
  policiesByNodeKey: Map<string, PlannedContainerNftablesPolicy>;
  deployments: Map<string, ManagedContainerDeployment>;
}

function isNotFoundError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const record = error as { statusCode?: unknown; status?: unknown; code?: unknown; message?: unknown };
  if (record.statusCode === 404 || record.status === 404) return true;
  if (record.code === 'NOT_FOUND' || record.code === 'ENOENT') return true;
  if (typeof record.message === 'string' && /\b404\b|not\s+found|no\s+such\s+(container|network|interface|port)/i.test(record.message)) {
    return true;
  }
  return false;
}

@Injectable()
export class ContainerHostPoolService {
  private readonly hosts = new Map<string, ContainerHostRecord>();
  private readonly rangeLeases = new Map<string, RangeLeaseState>();
  private readonly multiHostRangeLeases = new Map<string, RangeLeaseState[]>();
  private readonly singleDeployments = new Map<string, ManagedContainerDeployment>();
  private readonly singleDeploymentWorkspaces = new Map<string, string | undefined>();
  private readonly clientCache = new Map<string, DockerMtlsClientLike>();
  private readonly inFlightPullCountByHost = new Map<string, number>();
  private readonly pendingSingleContainerCountByHost = new Map<string, number>();
  private readonly activeExternalTcpForwards = new Set<string>();
  private readonly reservedHostKeys = new Set<string>();
  private hostSequence = 0;
  private hostLifecycleObserver: ContainerHostLifecycleObserver | null = null;
  private readonly pendingSharedSingleProvisionByWorkspace = new Map<string, Promise<ContainerHostRecord>>();

  constructor(
    @Inject(CONTAINER_HOST_POOL_CONFIG)
    private readonly config: ContainerHostPoolConfig,
    @Inject(OPENSTACK_CONTAINER_HOST_DRIVER)
    private readonly driver: OpenStackContainerHostDriver,
    @Inject(DOCKER_MTLS_CLIENT_FACTORY)
    private readonly dockerClientFactory: DockerMtlsClientFactory,
    @Optional()
    private readonly clock: () => Date = () => new Date(),
  ) {
    this.validateConfig(config);
  }

  private validateConfig(config: ContainerHostPoolConfig): void {
    if (!config.poolId?.trim()) {
      throw new Error('ContainerHostPoolConfig.poolId is required.');
    }
    if (!Number.isInteger(config.minWarmHosts) || config.minWarmHosts < 0) {
      throw new Error('ContainerHostPoolConfig.minWarmHosts must be a non-negative integer.');
    }
    if (!Number.isInteger(config.maxPoolHosts) || config.maxPoolHosts < 1 || config.maxPoolHosts < config.minWarmHosts) {
      throw new Error('ContainerHostPoolConfig.maxPoolHosts must be >= 1 and >= minWarmHosts.');
    }
    if (!Number.isInteger(config.idleTtlMs) || config.idleTtlMs < 1_000) {
      throw new Error('ContainerHostPoolConfig.idleTtlMs must be an integer >= 1000.');
    }
    if (!Number.isInteger(config.maxSingleContainersPerHost) || config.maxSingleContainersPerHost < 1) {
      throw new Error('ContainerHostPoolConfig.maxSingleContainersPerHost must be an integer >= 1.');
    }
    const proxyMin = config.singleContainerProxyPortMin ?? config.infrastructure?.singleContainerProxyPortMin ?? DEFAULT_PROXY_PORT_MIN;
    const proxyMax = config.singleContainerProxyPortMax ?? config.infrastructure?.singleContainerProxyPortMax ?? DEFAULT_PROXY_PORT_MAX;
    const tcpMin = config.singleContainerTcpForwardPortMin ?? config.infrastructure?.singleContainerTcpForwardPortMin ?? DEFAULT_TCP_FORWARD_PORT_MIN;
    const tcpMax = config.singleContainerTcpForwardPortMax ?? config.infrastructure?.singleContainerTcpForwardPortMax ?? DEFAULT_TCP_FORWARD_PORT_MAX;
    if (proxyMin >= proxyMax || tcpMin >= tcpMax || tcpMin <= proxyMax) {
      throw new Error(
        `Single-container HTTP proxy port range (${proxyMin}-${proxyMax}) and TCP forward range (${tcpMin}-${tcpMax}) must be valid and disjoint.`,
      );
    }
  }

  close(): void {
    for (const client of this.clientCache.values()) {
      try {
        client.close();
      } catch {
        // Best-effort cleanup of HTTP agents on shutdown.
      }
    }
    this.clientCache.clear();
  }

  setHostLifecycleObserver(observer: ContainerHostLifecycleObserver | null): void {
    this.hostLifecycleObserver = observer;
  }

  reserveHostKey(hostKey: string, cloudWorkspaceId?: string): void {
    const trimmed = hostKey?.trim();
    if (!trimmed) return;
    this.reservedHostKeys.add(hostStorageKey(trimmed, cloudWorkspaceId));
    const suffixMatch = /-(\d+)$/.exec(trimmed);
    if (suffixMatch) {
      const parsedSeq = Number.parseInt(suffixMatch[1]!, 10);
      if (Number.isInteger(parsedSeq) && parsedSeq > this.hostSequence) {
        this.hostSequence = parsedSeq;
      }
    }
  }

  hydrateSingleDeployment(deployment: ManagedContainerDeployment, cloudWorkspaceId?: string): void {
    if (!deployment.instanceId?.trim() || !deployment.hostKey?.trim() || !deployment.containerId?.trim()) {
      return;
    }
    if (!this.singleDeployments.has(deployment.instanceId)) {
      this.singleDeployments.set(deployment.instanceId, deployment);
      this.singleDeploymentWorkspaces.set(deployment.instanceId, cloudWorkspaceId);
    }
    const host = this.getHost(deployment.hostKey, cloudWorkspaceId);
    if (host && !host.activeSingleContainerIds.includes(deployment.containerId)) {
      host.activeSingleContainerIds.push(deployment.containerId);
    }
  }

  hydrateRangeLease(input: {
    rangeInstanceId: string;
    cloudWorkspaceId?: string;
    hostKey: string;
    attachedZones: AttachedZoneHostInterface[];
    deployments: ManagedContainerDeployment[];
  }): void {
    if (!input.rangeInstanceId?.trim() || !input.hostKey?.trim()) {
      return;
    }
    const deploymentsMap = new Map<string, ManagedContainerDeployment>();
    for (const dep of input.deployments) {
      deploymentsMap.set(dep.nodeKey, dep);
    }
    const leaseState: RangeLeaseState = {
      rangeInstanceId: input.rangeInstanceId,
      cloudWorkspaceId: input.cloudWorkspaceId,
      hostKey: input.hostKey,
      attachedZones: input.attachedZones,
      parentNetdevGuards: [],
      policiesByNodeKey: new Map(),
      deployments: deploymentsMap,
    };
    const existingMulti = this.multiHostRangeLeases.get(input.rangeInstanceId);
    if (existingMulti) {
      if (!existingMulti.some((l) => l.hostKey === input.hostKey)) {
        existingMulti.push(leaseState);
      }
      return;
    }
    const existingSingle = this.rangeLeases.get(input.rangeInstanceId);
    if (existingSingle) {
      if (existingSingle.hostKey === input.hostKey) {
        return;
      }
      this.multiHostRangeLeases.set(input.rangeInstanceId, [existingSingle, leaseState]);
      return;
    }
    this.rangeLeases.set(input.rangeInstanceId, leaseState);
  }

  private getHostSingleContainerLoad(host: ContainerHostRecord): number {
    const key = hostStorageKey(host.hostKey, host.cloudWorkspaceId);
    return host.activeSingleContainerIds.length + (this.pendingSingleContainerCountByHost.get(key) ?? 0);
  }

  private reservePendingSingleContainerSlot(host: ContainerHostRecord): void {
    const key = hostStorageKey(host.hostKey, host.cloudWorkspaceId);
    this.pendingSingleContainerCountByHost.set(key, (this.pendingSingleContainerCountByHost.get(key) ?? 0) + 1);
  }

  private releasePendingSingleContainerSlot(host: ContainerHostRecord): void {
    const key = hostStorageKey(host.hostKey, host.cloudWorkspaceId);
    const next = (this.pendingSingleContainerCountByHost.get(key) ?? 0) - 1;
    if (next <= 0) {
      this.pendingSingleContainerCountByHost.delete(key);
    } else {
      this.pendingSingleContainerCountByHost.set(key, next);
    }
  }

  registerHost(host: ContainerHostRecord): void {
    const wsId = host.cloudWorkspaceId?.trim() || undefined;
    const storageKey = hostStorageKey(host.hostKey, wsId);
    const previous = this.hosts.get(storageKey);
    if (previous && previous.registryPullHost !== host.registryPullHost) {
      this.evictDockerClient(storageKey);
    }
    this.reserveHostKey(host.hostKey, wsId);
    this.hosts.set(storageKey, {
      ...host,
      ...(wsId ? { cloudWorkspaceId: wsId } : {}),
      role: host.role ?? host.state,
      usernsRemapEnabled: Boolean(host.usernsRemapEnabled),
      leasedSingleInstanceId: host.leasedSingleInstanceId ?? null,
      activeSingleContainerIds: [...host.activeSingleContainerIds],
      allocatedProxyPorts: { ...(host.allocatedProxyPorts ?? {}) },
      allocatedTcpForwardPorts: { ...(host.allocatedTcpForwardPorts ?? {}) },
      attachedZonePorts: { ...host.attachedZonePorts },
    });
  }

  getHost(hostKey: string, cloudWorkspaceId?: string): ContainerHostRecord | undefined {
    const host = this.findHostRecord(hostKey, cloudWorkspaceId);
    return host ? this.cloneHost(host) : undefined;
  }

  listHosts(cloudWorkspaceId?: string): ContainerHostRecord[] {
    const filterWs = cloudWorkspaceId?.trim();
    return [...this.hosts.values()]
      .filter((host) => (!filterWs ? true : this.matchesWorkspace(host, filterWs)))
      .map((host) => this.cloneHost(host));
  }

  getSingleDeployment(singleInstanceId: string): ManagedContainerDeployment | undefined {
    const deployment = this.singleDeployments.get(singleInstanceId);
    return deployment ? { ...deployment } : undefined;
  }

  listRangeDeployments(rangeInstanceId: string): ManagedContainerDeployment[] {
    const multi = this.multiHostRangeLeases.get(rangeInstanceId);
    if (multi && multi.length > 0) {
      return multi.flatMap((lease) => [...lease.deployments.values()].map((d) => ({ ...d })));
    }
    const lease = this.rangeLeases.get(rangeInstanceId);
    return lease ? [...lease.deployments.values()].map((d) => ({ ...d })) : [];
  }

  getDockerClientForHost(hostKey: string, cloudWorkspaceId?: string): DockerMtlsClientLike {
    return this.getDockerClient(this.requireHost(hostKey, cloudWorkspaceId));
  }

  getPoolStats(cloudWorkspaceId?: string): ContainerHostPoolStats {
    let warm = 0;
    let leasedRange = 0;
    let leasedDedicatedSingle = 0;
    let sharedSingle = 0;
    let draining = 0;
    let activeSingleContainers = 0;
    const filterWs = cloudWorkspaceId?.trim();

    for (const host of this.hosts.values()) {
      if (host.state === 'destroyed') continue;
      if (filterWs && !this.matchesWorkspace(host, filterWs)) continue;
      if (host.state === 'warm') warm += 1;
      else if (host.state === 'leased_range') leasedRange += 1;
      else if (host.state === 'leased_dedicated_single') leasedDedicatedSingle += 1;
      else if (host.state === 'shared_single') sharedSingle += 1;
      else if (host.state === 'draining') draining += 1;
      activeSingleContainers += host.activeSingleContainerIds.length;
    }

    const activeRangeDeployments = cloudWorkspaceId
      ? [...this.rangeLeases.values()].filter((lease) => lease.cloudWorkspaceId === cloudWorkspaceId).length +
        [...this.multiHostRangeLeases.values()].filter((leases) =>
          leases.some((lease) => lease.cloudWorkspaceId === cloudWorkspaceId),
        ).length
      : this.rangeLeases.size + this.multiHostRangeLeases.size;

    return {
      poolId: this.config.poolId,
      warm,
      leasedRange,
      leasedDedicatedSingle,
      sharedSingle,
      draining,
      totalActive: warm + leasedRange + leasedDedicatedSingle + sharedSingle + draining,
      activeSingleContainers,
      activeRangeDeployments,
    };
  }

  async leaseHostForRange(request: LeaseHostForRangeRequest): Promise<RangeContainersDeploymentResult> {
    if (this.rangeLeases.has(request.rangeInstanceId) || this.multiHostRangeLeases.has(request.rangeInstanceId)) {
      throw new Error(`Range instance "${request.rangeInstanceId}" already owns a leased container host.`);
    }

    const workspaceRuntime = await this.resolveWorkspaceRuntime(request.cloudWorkspaceId);
    const effectiveInfra = workspaceRuntime.infrastructure;
    const effectivePullHost = workspaceRuntime.privateRegistryPullHost;
    const dockerMtu = this.resolveDockerMtu(effectiveInfra);
    const normalizedNodes = request.containerNodes.map((node) => ({
      ...node,
      image: this.resolvePullImageRef(node.image, effectivePullHost),
    }));
    const plan = planRangeContainerIpvlan({
      rangeInstanceId: request.rangeInstanceId,
      ownerId: request.ownerId,
      networkZones: request.networkZones,
      containerNodes: normalizedNodes,
      dockerMtu,
      managementSubnetCidr:
        effectiveInfra?.managementSubnetCidr ?? this.config.managementSubnetCidr,
      controlPlaneCidrs:
        effectiveInfra?.controlPlaneCidrs?.length
          ? effectiveInfra.controlPlaneCidrs
          : this.config.controlPlaneCidrs,
    });

    for (const attachment of plan.zoneAttachments) {
      const precreated = request.precreatedHostZonePorts?.[attachment.zoneKey];
      if (!precreated || !precreated.portId?.trim()) {
        throw new Error(
          `Redline #6 violation: zone "${attachment.zoneKey}" is missing its OpenTofu-created precreatedHostZonePorts entry.`,
        );
      }
      if (precreated.noFixedIp !== true) {
        throw new Error(
          `Redline #6 violation: host zone port "${precreated.portId}" in zone "${attachment.zoneKey}" must set noFixedIp=true so it does not consume topology IPs.`,
        );
      }
    }

    const host = await this.acquireWarmHostForRange(
      request.rangeInstanceId,
      request.flavorTier,
      request.cloudWorkspaceId,
      effectiveInfra,
      effectivePullHost,
      workspaceRuntime.registryProject,
    );
    const client = this.getDockerClient(host);

    const attachedPortIds: string[] = [];
    const appliedParentGuards: Array<{ linuxInterfaceName: string; guard: PlannedParentNetdevGuard }> = [];
    const createdDockerNetworkIds: string[] = [];
    const createdContainers: Array<{ containerId: string; pid?: number; policy?: PlannedContainerNftablesPolicy }> = [];
    const attachedZones: AttachedZoneHostInterface[] = [];
    const deployments = new Map<string, ManagedContainerDeployment>();
    const policiesByNodeKey = new Map(plan.containerNftablesPolicies.map((p) => [p.nodeKey, p]));

    try {
      const networkIdByName = new Map<string, string>();

      for (const zoneAttachment of plan.zoneAttachments) {
        const precreated = request.precreatedHostZonePorts[zoneAttachment.zoneKey];
        const allowedIps = zoneAttachment.allowedAddressPairs.map((pair) => pair.cidr);

        // Redline #6: Hot-attach OpenTofu-owned Neutron port via Nova (never create Neutron ports here!).
        const attached = await this.driver.attachPortToHost(
          host.instanceId,
          precreated.portId,
          request.cloudWorkspaceId ?? host.cloudWorkspaceId,
        );
        attachedPortIds.push(precreated.portId);

        // Redline #9 & #12: Match hot-attached NIC strictly by MAC, align MTU, link UP only.
        const resolvedMac = attached.macAddress || precreated.macAddress;
        const linuxInterfaceName = await this.resolveParentInterfaceName(
          host,
          zoneAttachment.parentInterfaceHint,
          { ...attached, macAddress: resolvedMac },
          zoneAttachment.dockerIpvlanNetwork.mtu,
        );

        // P0-2: Apply host-side netdev ingress/egress fallback guard on range ipvlan parent NIC.
        if (this.driver.applyParentNetdevGuard) {
          await this.driver.applyParentNetdevGuard(host, linuxInterfaceName, zoneAttachment.parentNetdevGuard);
          appliedParentGuards.push({ linuxInterfaceName, guard: zoneAttachment.parentNetdevGuard });
        }

        const dockerNetwork = await client.createIpvlanNetwork({
          ...zoneAttachment.dockerIpvlanNetwork,
          parentInterface: linuxInterfaceName,
        });
        createdDockerNetworkIds.push(dockerNetwork.id);
        networkIdByName.set(zoneAttachment.dockerIpvlanNetwork.name, dockerNetwork.id);

        const attachedZone: AttachedZoneHostInterface = {
          zoneKey: zoneAttachment.zoneKey,
          networkId: precreated.networkId,
          subnetId: precreated.subnetId,
          portId: precreated.portId,
          macAddress: resolvedMac,
          noFixedIp: true,
          portOwner: 'opentofu_range_state',
          linuxInterfaceName,
          allowedAddressPairs: allowedIps,
          reservedContainerPortIds: precreated.reservedContainerPortIds ?? [],
          dockerNetworkName: zoneAttachment.dockerIpvlanNetwork.name,
          dockerNetworkId: dockerNetwork.id,
        };
        attachedZones.push(attachedZone);
        host.attachedZonePorts[zoneAttachment.zoneKey] = attachedZone;
      }

      const pulledImages = new Set<string>();
      const baseRegistryAuth = request.registryAuth ?? workspaceRuntime.registryAuth;
      const targetPullHost = effectivePullHost ?? host.registryPullHost;
      for (const binding of plan.containerBindings) {
        const endPull = this.beginHostPull(host);
        let created: { id: string; warnings: string[] };
        let allocatedProxyPort: number | undefined;
        let platformAllocatedPorts: OpenStackContainerPortExposure[] | undefined;
        if (binding.spec.publicAccess?.mode === 'http_proxy') {
          const targetPort =
            binding.spec.publicAccess.containerPort ?? binding.spec.ports?.[0]?.containerPort ?? 80;
          allocatedProxyPort = this.allocateProxyHighPort(host, `${request.rangeInstanceId}:${binding.nodeKey}`);
          platformAllocatedPorts = [
            {
              containerPort: targetPort,
              protocol: binding.spec.publicAccess.protocol ?? 'tcp',
              hostIp: host.managementIp,
              hostPort: allocatedProxyPort,
            },
          ];
        }
        try {
          if (request.pullImages !== false && !pulledImages.has(binding.spec.image)) {
            await client.pullImage(
              binding.spec.image,
              this.alignRegistryAuth(baseRegistryAuth, targetPullHost, binding.spec.image),
            );
            pulledImages.add(binding.spec.image);
          }

          created = await client.createContainer({
            name: binding.containerName,
            image: binding.spec.image,
            instanceId: request.rangeInstanceId,
            nodeKey: binding.nodeKey,
            ownerId: request.ownerId ?? 'platform',
            hostPlacement: 'dedicated_range',
            networkName: binding.dockerNetworkName,
            fixedIp: binding.fixedIp,
            ports: binding.spec.ports,
            ...(platformAllocatedPorts ? { platformAllocatedPorts } : {}),
            env: binding.spec.env,
            command: binding.spec.command,
            entrypoint: binding.spec.entrypoint,
            workingDir: binding.spec.workingDir,
            cpuLimit: binding.spec.cpuLimit,
            memoryLimitMb: binding.spec.memoryLimitMb,
            pidLimit: binding.spec.pidLimit,
            storageQuotaGb: binding.spec.storageQuotaGb,
            privileged: binding.spec.privileged,
            hostNetwork: binding.spec.hostNetwork,
            hostPid: binding.spec.hostPid,
            hostIpc: binding.spec.hostIpc,
            bindMounts: binding.spec.bindMounts,
            devices: binding.spec.devices,
            capabilitiesAdd: binding.spec.capabilitiesAdd,
            capabilitiesDrop: binding.spec.capabilitiesDrop,
            readonlyRootfs: binding.spec.readonlyRootfs,
            labels: binding.labels,
          });
        } finally {
          endPull();
        }
        const tracker: { containerId: string; pid?: number; policy?: PlannedContainerNftablesPolicy } = {
          containerId: created.id,
        };
        createdContainers.push(tracker);
        await client.startContainer(created.id);

        const deployment: ManagedContainerDeployment = {
          deploymentMode: 'range_hybrid',
          instanceId: request.rangeInstanceId,
          ownerId: request.ownerId ?? 'platform',
          hostKey: host.hostKey,
          nodeKey: binding.nodeKey,
          zoneKey: binding.zoneKey,
          containerId: created.id,
          containerName: binding.containerName,
          dockerNetworkName: binding.dockerNetworkName,
          dockerNetworkId: networkIdByName.get(binding.dockerNetworkName) ?? '',
          fixedIp: binding.fixedIp,
          ...(allocatedProxyPort !== undefined ? { allocatedProxyPort } : {}),
          spec: binding.spec,
          status: 'running',
        };

        // P0-2: Immediately resolve container PID and inject container-netns nftables rules (`hook input` + `hook output`).
        const policy = policiesByNodeKey.get(binding.nodeKey);
        if (policy) {
          await this.injectRangeContainerNetnsNftables(host, client, deployment, policy);
          tracker.pid = deployment.containerPid;
          tracker.policy = policy;
        }
        deployments.set(binding.nodeKey, deployment);
      }

      host.lastUsedAt = this.clock().toISOString();
      this.rangeLeases.set(request.rangeInstanceId, {
        rangeInstanceId: request.rangeInstanceId,
        cloudWorkspaceId: request.cloudWorkspaceId,
        hostKey: host.hostKey,
        attachedZones,
        parentNetdevGuards: appliedParentGuards,
        policiesByNodeKey,
        deployments,
      });

      return {
        rangeInstanceId: request.rangeInstanceId,
        hostKey: host.hostKey,
        hostInstanceId: host.instanceId,
        plan,
        attachedZones: [...attachedZones],
        containers: [...deployments.values()],
        appliedNftablesPolicies: [...plan.containerNftablesPolicies],
        floatingIpBindings: [...plan.floatingIpBindings],
      };
    } catch (error) {
      await this.rollbackRangeLease({
        host,
        client,
        createdContainers,
        appliedParentGuards,
        createdDockerNetworkIds,
        attachedPortIds,
        cloudWorkspaceId: request.cloudWorkspaceId,
        causeError: error,
      });
      throw error;
    }
  }

  /**
   * Elastic multi-host range leasing: allocates one strictly dedicated host per planned slot
   * (matching each slot's flavor tier from the tiered warm standby pool or provisioning on-demand),
   * hot-attaches ONLY that slot's subnet ports, deploys its containers, and rolls back all slots on failure.
   */
  async leaseHostsForRangePlan(
    request: LeaseMultiHostRangeRequest,
  ): Promise<MultiHostRangeContainersDeploymentResult> {
    const rangeInstanceId = request.rangeInstanceId.trim();
    if (!rangeInstanceId) {
      throw new Error('rangeInstanceId is required.');
    }
    if (this.rangeLeases.has(rangeInstanceId) || this.multiHostRangeLeases.has(rangeInstanceId)) {
      throw new Error(`Range instance "${rangeInstanceId}" already owns a leased container host.`);
    }
    if (!request.slots.length) {
      throw new Error('At least one host slot is required for multi-host range deployment.');
    }

    const acquiredLeases: RangeLeaseState[] = [];
    const hostDeployments: RangeContainersDeploymentResult[] = [];

    try {
      for (const slot of request.slots) {
        const slotZones = new Set(slot.containerNodes.map((n) => n.zoneKey));
        const filteredZones = request.networkZones.filter((z) => slotZones.has(z.zoneKey));
        const normalizedPorts: Record<string, PrecreatedOpenTofuHostZonePort> = {};
        for (const zKey of slotZones) {
          const port =
            slot.precreatedHostZonePorts[zKey] ??
            slot.precreatedHostZonePorts[`${slot.hostSlotKey}:${zKey}`];
          if (port) {
            normalizedPorts[zKey] = port;
          }
        }
        const subKey = `${rangeInstanceId}::${slot.hostSlotKey}`;
        const result = await this.leaseHostForRange({
          rangeInstanceId: subKey,
          cloudWorkspaceId: request.cloudWorkspaceId,
          ownerId: request.ownerId,
          networkZones: filteredZones,
          containerNodes: slot.containerNodes,
          precreatedHostZonePorts: normalizedPorts,
          flavorTier: slot.flavorTier,
          pullImages: request.pullImages,
          registryAuth: request.registryAuth,
        });
        const leaseState = this.rangeLeases.get(subKey)!;
        this.rangeLeases.delete(subKey);
        leaseState.rangeInstanceId = rangeInstanceId;
        for (const dep of leaseState.deployments.values()) {
          dep.instanceId = rangeInstanceId;
        }
        const host = this.findHostRecord(leaseState.hostKey, request.cloudWorkspaceId);
        if (host) {
          host.leasedRangeInstanceId = rangeInstanceId;
        }
        acquiredLeases.push(leaseState);
        hostDeployments.push({
          ...result,
          rangeInstanceId,
          containers: result.containers.map((c) => ({ ...c, instanceId: rangeInstanceId })),
        });
      }

      this.multiHostRangeLeases.set(rangeInstanceId, acquiredLeases);
      return { rangeInstanceId, hostDeployments };
    } catch (error) {
      // Roll back every previously leased slot host cleanly.
      this.multiHostRangeLeases.set(rangeInstanceId, acquiredLeases);
      if (acquiredLeases.length > 0) {
        await this.destroyRangeContainers(rangeInstanceId).catch(() => undefined);
      } else {
        this.multiHostRangeLeases.delete(rangeInstanceId);
      }
      throw error;
    }
  }

  /**
   * Redline #6 + P1-8 strict teardown sequence before `tofu destroy`:
   * 1. Remove container-netns nftables + stop & remove all containers (ignoring ONLY true 404s)
   * 2. Remove Docker ipvlan networks & parent netdev guards
   * 3. Detach ALL OpenTofu-owned Neutron zone ports via Nova — any non-404 detach failure throws
   *    and NEVER returns `readyForOpenTofuDestroy: true` or destroys the host with dangling ports!
   * 4. Destroy leased host VM and close cached Docker mTLS HTTP agent.
   */
  async destroyRangeContainers(rangeInstanceId: string): Promise<{
    destroyedHostKey: string;
    destroyedHostKeys?: string[];
    detachedPortIds: string[];
    readyForOpenTofuDestroy: true;
  }> {
    const multiLeases = this.multiHostRangeLeases.get(rangeInstanceId);
    const singleLease = this.rangeLeases.get(rangeInstanceId);
    const targetLeases = multiLeases && multiLeases.length > 0 ? multiLeases : singleLease ? [singleLease] : [];
    if (targetLeases.length === 0) {
      throw new Error(`No leased container host found for range instance "${rangeInstanceId}".`);
    }

    const destroyedHostKeys: string[] = [];
    const detachedPortIds: string[] = [];

    for (const lease of targetLeases) {
      const host = this.requireHost(lease.hostKey, lease.cloudWorkspaceId);
      const client = this.getDockerClient(host);

      for (const deployment of lease.deployments.values()) {
        const policy = lease.policiesByNodeKey.get(deployment.nodeKey);
        if (this.driver.removeContainerNetnsNftables && policy && deployment.containerPid) {
          await this.ignoreOnlyNotFound(() =>
            this.driver.removeContainerNetnsNftables!(host, deployment.containerPid!, policy),
          );
        }
        await this.ignoreOnlyNotFound(() => client.stopContainer(deployment.containerId, 5));
        await this.ignoreOnlyNotFound(() =>
          client.removeContainer(deployment.containerId, { force: true, removeVolumes: true }),
        );
        deployment.status = 'removed';
      }

      for (const zone of lease.attachedZones) {
        if (zone.dockerNetworkId) {
          await this.ignoreOnlyNotFound(() => client.removeNetwork(zone.dockerNetworkId!));
        }
      }

      for (const item of lease.parentNetdevGuards) {
        if (this.driver.removeParentNetdevGuard) {
          await this.ignoreOnlyNotFound(() =>
            this.driver.removeParentNetdevGuard!(host, item.linuxInterfaceName, item.guard),
          );
        }
      }

      // P1-8: Detach errors (non-404) MUST propagate — never claim readyForOpenTofuDestroy when ports remain attached!
      for (const zone of lease.attachedZones) {
        await this.ignoreOnlyNotFound(() =>
          this.driver.detachPortFromHost(host.instanceId, zone.portId, lease.cloudWorkspaceId ?? host.cloudWorkspaceId),
        );
        detachedPortIds.push(zone.portId);
      }

      await this.driver.destroyHost(host);
      this.releaseHostResources(host);
      await this.notifyHostDestroyed(host.hostKey, lease.cloudWorkspaceId);
      destroyedHostKeys.push(host.hostKey);
    }

    this.rangeLeases.delete(rangeInstanceId);
    this.multiHostRangeLeases.delete(rangeInstanceId);

    return {
      destroyedHostKey: destroyedHostKeys[0]!,
      ...(multiLeases && multiLeases.length > 0 ? { destroyedHostKeys } : {}),
      detachedPortIds,
      readyForOpenTofuDestroy: true,
    };
  }

  async scheduleSingleContainer(
    request: ScheduleSingleContainerRequest,
  ): Promise<SingleContainerDeploymentResult> {
    if (this.singleDeployments.has(request.singleInstanceId)) {
      throw new Error(`Single container instance "${request.singleInstanceId}" already exists.`);
    }

    if (request.node.publicAccess?.mode === 'reserved_port_floating_ip') {
      throw new Error(
        'publicAccess.mode="reserved_port_floating_ip" is for hybrid range containers; single containers must use "http_proxy", "tcp_port_forward", or "none".',
      );
    }

    const workspaceRuntime = await this.resolveWorkspaceRuntime(request.cloudWorkspaceId);
    const effectiveInfra = workspaceRuntime.infrastructure;
    const effectivePullHost = workspaceRuntime.privateRegistryPullHost;
    const dockerMtu = this.resolveDockerMtu(effectiveInfra);
    const normalizedNode: OpenStackContainerNodeSpec = {
      ...request.node,
      image: this.resolvePullImageRef(request.node.image, effectivePullHost),
    };
    const plan = planSingleContainerIsolation({
      singleInstanceId: request.singleInstanceId,
      ownerId: request.ownerId,
      node: normalizedNode,
      internalOnly: request.internalOnly,
      subnetCidr: request.subnetCidr,
      dockerMtu,
    });

    // Redline #5 & P0-4: High-risk specs auto-fallback to dedicated host; safe specs land ONLY on userns-remap shared_single hosts.
    const sharedCompatibility = evaluateSharedHostCompatibility(normalizedNode);
    const requiresDedicatedHost = !sharedCompatibility.allowed;
    const host = requiresDedicatedHost
      ? await this.acquireDedicatedHostForSingle(
          request.singleInstanceId,
          request.cloudWorkspaceId,
          effectiveInfra,
          effectivePullHost,
          workspaceRuntime.registryProject,
        )
      : await this.acquireSharedSingleHost(
          request.cloudWorkspaceId,
          effectiveInfra,
          effectivePullHost,
          workspaceRuntime.registryProject,
        );

    const hostPlacement: ContainerHostPlacement = requiresDedicatedHost ? 'dedicated_single' : 'shared_single';
    const client = this.getDockerClient(host);
    let createdNetworkId: string | undefined;
    let createdContainerId: string | undefined;
    let allocatedProxyPort: number | undefined;
    let allocatedTcpForwardPort: number | undefined;
    let externalTcpForwardKey: string | undefined;

    try {
      const accessPlan = this.planSingleContainerExternalAccess(
        host,
        request.singleInstanceId,
        request.ownerId,
        request.node,
      );
      allocatedProxyPort = accessPlan.allocatedProxyPort;
      allocatedTcpForwardPort = accessPlan.allocatedTcpForwardPort;
      externalTcpForwardKey = accessPlan.externalTcpForwardKey;

      const network = await client.createIsolatedBridgeNetwork(plan.network);
      createdNetworkId = network.id;

      const effectiveRegistryAuth = this.alignRegistryAuth(
        request.registryAuth ?? workspaceRuntime.registryAuth,
        effectivePullHost ?? host.registryPullHost,
        plan.spec.image,
      );
      const endPull = this.beginHostPull(host);
      let created: { id: string; warnings: string[] };
      try {
        if (request.pullImage !== false) {
          await client.pullImage(plan.spec.image, effectiveRegistryAuth);
        }

        // P1-2: Pass caller ports (stripped on shared_single) separately from scheduler-allocated platformAllocatedPorts.
        created = await client.createContainer({
          name: plan.containerName,
          image: plan.spec.image,
          instanceId: request.singleInstanceId,
          nodeKey: plan.spec.nodeKey,
          ownerId: request.ownerId,
          hostPlacement,
          networkName: plan.network.name,
          ports: plan.spec.ports,
          platformAllocatedPorts: accessPlan.platformAllocatedPorts,
          env: plan.spec.env,
          command: plan.spec.command,
          entrypoint: plan.spec.entrypoint,
          workingDir: plan.spec.workingDir,
          cpuLimit: plan.spec.cpuLimit,
          memoryLimitMb: plan.spec.memoryLimitMb,
          pidLimit: plan.spec.pidLimit,
          storageQuotaGb: plan.spec.storageQuotaGb,
          privileged: plan.spec.privileged,
          hostNetwork: plan.spec.hostNetwork,
          hostPid: plan.spec.hostPid,
          hostIpc: plan.spec.hostIpc,
          bindMounts: plan.spec.bindMounts,
          devices: plan.spec.devices,
          capabilitiesAdd: plan.spec.capabilitiesAdd,
          capabilitiesDrop: plan.spec.capabilitiesDrop,
          readonlyRootfs: plan.spec.readonlyRootfs,
          labels: {
            ...plan.labels,
            'cyber-range.single-placement': requiresDedicatedHost ? 'dedicated_fallback' : 'shared_single',
          },
        });
      } finally {
        endPull();
      }
      createdContainerId = created.id;
      await client.startContainer(created.id);

      const deployment: ManagedContainerDeployment = {
        deploymentMode: requiresDedicatedHost ? 'single_dedicated_fallback' : 'single_isolated',
        instanceId: request.singleInstanceId,
        ownerId: request.ownerId,
        hostKey: host.hostKey,
        nodeKey: plan.spec.nodeKey,
        zoneKey: plan.spec.zoneKey,
        containerId: created.id,
        containerName: plan.containerName,
        dockerNetworkName: plan.network.name,
        dockerNetworkId: network.id,
        allocatedProxyPort,
        allocatedTcpForwardPort,
        externalTcpForwardKey,
        spec: {
          ...plan.spec,
          ports: plan.spec.ports,
        },
        status: 'running',
      };

      host.activeSingleContainerIds.push(created.id);
      host.lastUsedAt = this.clock().toISOString();
      this.singleDeployments.set(request.singleInstanceId, deployment);
      this.singleDeploymentWorkspaces.set(request.singleInstanceId, request.cloudWorkspaceId ?? host.cloudWorkspaceId);
      await this.notifyHostUpdated(host, request.cloudWorkspaceId);

      return {
        singleInstanceId: request.singleInstanceId,
        ownerId: request.ownerId,
        hostKey: host.hostKey,
        hostInstanceId: host.instanceId,
        placement: requiresDedicatedHost ? 'dedicated_fallback' : 'shared_single',
        isolationFallbackReasons: sharedCompatibility.reasons,
        externalAccess: accessPlan.externalAccess,
        plan,
        container: deployment,
      };
    } catch (error) {
      if (createdContainerId) {
        await this.bestEffortCleanup(() =>
          client.removeContainer(createdContainerId!, { force: true, removeVolumes: true }),
        );
      }
      if (createdNetworkId) {
        await this.bestEffortCleanup(() => client.removeNetwork(createdNetworkId!));
      }
      if (allocatedProxyPort !== undefined && host.allocatedProxyPorts) {
        delete host.allocatedProxyPorts[request.singleInstanceId];
      }
      if (allocatedTcpForwardPort !== undefined && host.allocatedTcpForwardPorts) {
        delete host.allocatedTcpForwardPorts[request.singleInstanceId];
      }
      if (externalTcpForwardKey) {
        this.activeExternalTcpForwards.delete(externalTcpForwardKey);
      }
      if (requiresDedicatedHost) {
        let cleanedUp = true;
        try {
          await this.driver.destroyHost(host);
        } catch {
          cleanedUp = false;
        }
        this.releaseHostResources(host);
        if (cleanedUp) {
          await this.notifyHostDestroyed(host.hostKey, request.cloudWorkspaceId);
        } else {
          await this.notifyHostProvisionFailed(host, { cleanedUp: false, error }, request.cloudWorkspaceId);
        }
      } else {
        await this.notifyHostUpdated(host, request.cloudWorkspaceId);
      }
      throw error;
    } finally {
      if (!requiresDedicatedHost) {
        this.releasePendingSingleContainerSlot(host);
      }
    }
  }

  async destroySingleContainer(singleInstanceId: string): Promise<void> {
    const deployment = this.singleDeployments.get(singleInstanceId);
    if (!deployment) {
      throw new Error(`Single container instance "${singleInstanceId}" not found.`);
    }

    const deploymentWsId = this.singleDeploymentWorkspaces.get(singleInstanceId);
    const host = this.requireHost(deployment.hostKey, deploymentWsId);
    const client = this.getDockerClient(host);

    await this.ignoreOnlyNotFound(() => client.stopContainer(deployment.containerId, 5));
    await this.ignoreOnlyNotFound(() =>
      client.removeContainer(deployment.containerId, { force: true, removeVolumes: true }),
    );
    await this.ignoreOnlyNotFound(() => client.removeNetwork(deployment.dockerNetworkId));

    if (host.allocatedProxyPorts) {
      delete host.allocatedProxyPorts[singleInstanceId];
    }
    if (host.allocatedTcpForwardPorts) {
      delete host.allocatedTcpForwardPorts[singleInstanceId];
    }
    if (deployment.externalTcpForwardKey) {
      this.activeExternalTcpForwards.delete(deployment.externalTcpForwardKey);
    }

    host.activeSingleContainerIds = host.activeSingleContainerIds.filter((id) => id !== deployment.containerId);
    host.lastUsedAt = this.clock().toISOString();
    deployment.status = 'removed';
    this.singleDeployments.delete(singleInstanceId);
    this.singleDeploymentWorkspaces.delete(singleInstanceId);

    if (deployment.deploymentMode === 'single_dedicated_fallback' || host.state === 'leased_dedicated_single') {
      await this.driver.destroyHost(host);
      this.releaseHostResources(host);
      await this.notifyHostDestroyed(host.hostKey, host.cloudWorkspaceId);
    } else {
      await this.notifyHostUpdated(host, host.cloudWorkspaceId);
    }
  }

  async startContainerNode(ref: ContainerNodeReference): Promise<ManagedContainerDeployment> {
    const { deployment, host, client, lease } = this.resolveDeployment(ref);
    await client.startContainer(deployment.containerId);
    // P1-A + P1-R1: Docker stop -> start creates a fresh container netns and State.Pid; re-inject container-netns nftables across both single-host and multi-host range leases.
    if (deployment.deploymentMode === 'range_hybrid') {
      const policy = lease?.policiesByNodeKey.get(deployment.nodeKey);
      if (policy) {
        await this.injectRangeContainerNetnsNftables(host, client, deployment, policy);
      }
    }
    deployment.status = 'running';
    return { ...deployment };
  }

  async stopContainerNode(ref: ContainerNodeReference, timeoutSec = 10): Promise<ManagedContainerDeployment> {
    const { deployment, client } = this.resolveDeployment(ref);
    await client.stopContainer(deployment.containerId, timeoutSec);
    deployment.status = 'stopped';
    return { ...deployment };
  }

  async restartContainerNode(ref: ContainerNodeReference, timeoutSec = 10): Promise<ManagedContainerDeployment> {
    const { deployment, host, client, lease } = this.resolveDeployment(ref);
    await client.restartContainer(deployment.containerId, timeoutSec);
    // P1-A + P1-R1: Docker restart creates a fresh container netns and State.Pid; re-inject container-netns nftables across both single-host and multi-host range leases.
    if (deployment.deploymentMode === 'range_hybrid') {
      const policy = lease?.policiesByNodeKey.get(deployment.nodeKey);
      if (policy) {
        await this.injectRangeContainerNetnsNftables(host, client, deployment, policy);
      }
    }
    deployment.status = 'running';
    return { ...deployment };
  }

  async resetContainerNode(
    ref: ContainerNodeReference,
    options?: { pullImage?: boolean; registryAuth?: DockerRegistryAuth },
  ): Promise<ManagedContainerDeployment> {
    const { deployment, host, client, lease } = this.resolveDeployment(ref);
    const oldContainerId = deployment.containerId;
    const netnsPolicy = deployment.deploymentMode === 'range_hybrid' ? lease?.policiesByNodeKey.get(deployment.nodeKey) : undefined;

    if (this.driver.removeContainerNetnsNftables && netnsPolicy && deployment.containerPid) {
      await this.ignoreOnlyNotFound(() =>
        this.driver.removeContainerNetnsNftables!(host, deployment.containerPid!, netnsPolicy),
      );
    }
    await this.ignoreOnlyNotFound(() => client.stopContainer(oldContainerId, 5));
    await this.ignoreOnlyNotFound(() =>
      client.removeContainer(oldContainerId, { force: true, removeVolumes: true }),
    );
    if (deployment.containerName && deployment.containerName !== oldContainerId) {
      await this.ignoreOnlyNotFound(() =>
        client.removeContainer(deployment.containerName, { force: true, removeVolumes: true }),
      );
    }

    const resolvedImage = this.resolvePullImageRef(deployment.spec.image, host.registryPullHost);
    deployment.spec.image = resolvedImage;

    const hostPlacement: ContainerHostPlacement =
      deployment.deploymentMode === 'single_isolated'
        ? 'shared_single'
        : deployment.deploymentMode === 'single_dedicated_fallback'
          ? 'dedicated_single'
          : 'dedicated_range';

    const platformAllocatedPorts: OpenStackContainerPortExposure[] = [];
    const allocatedPort = deployment.allocatedProxyPort ?? deployment.allocatedTcpForwardPort;
    if (allocatedPort !== undefined) {
      const containerPort = deployment.spec.publicAccess?.containerPort ?? deployment.spec.ports?.[0]?.containerPort ?? 80;
      platformAllocatedPorts.push({
        containerPort,
        protocol: deployment.spec.publicAccess?.protocol ?? 'tcp',
        hostIp: host.managementIp,
        hostPort: allocatedPort,
      });
    }

    const endPull = this.beginHostPull(host);
    let recreated: { id: string; warnings: string[] };
    try {
      if (options?.pullImage) {
        await client.pullImage(
          resolvedImage,
          this.alignRegistryAuth(options.registryAuth, host.registryPullHost, resolvedImage),
        );
      }

      recreated = await client.createContainer({
        name: deployment.containerName,
        image: deployment.spec.image,
        instanceId: deployment.instanceId,
        nodeKey: deployment.nodeKey,
        ownerId: deployment.ownerId,
        hostPlacement,
        networkName: deployment.dockerNetworkName,
        fixedIp: deployment.fixedIp,
        ports: deployment.spec.ports,
        platformAllocatedPorts: platformAllocatedPorts.length > 0 ? platformAllocatedPorts : undefined,
        env: deployment.spec.env,
        command: deployment.spec.command,
        entrypoint: deployment.spec.entrypoint,
        workingDir: deployment.spec.workingDir,
        cpuLimit: deployment.spec.cpuLimit,
        memoryLimitMb: deployment.spec.memoryLimitMb,
        pidLimit: deployment.spec.pidLimit,
        storageQuotaGb: deployment.spec.storageQuotaGb,
        privileged: deployment.spec.privileged,
        hostNetwork: deployment.spec.hostNetwork,
        hostPid: deployment.spec.hostPid,
        hostIpc: deployment.spec.hostIpc,
        bindMounts: deployment.spec.bindMounts,
        devices: deployment.spec.devices,
        capabilitiesAdd: deployment.spec.capabilitiesAdd,
        capabilitiesDrop: deployment.spec.capabilitiesDrop,
        readonlyRootfs: deployment.spec.readonlyRootfs,
        labels: {
          ...(deployment.spec.labels ?? {}),
          'cyber-range.mode': deployment.deploymentMode,
          ...(deployment.fixedIp ? { 'cyber-range.fixed-ip': deployment.fixedIp } : {}),
        },
      });
    } finally {
      endPull();
    }
    try {
      await client.startContainer(recreated.id);
    } catch (err) {
      await this.bestEffortCleanup(() =>
        client.removeContainer(recreated.id, { force: true, removeVolumes: true }),
      );
      if (deployment.deploymentMode !== 'range_hybrid') {
        host.activeSingleContainerIds = host.activeSingleContainerIds.filter(
          (id) => id !== oldContainerId && id !== recreated.id,
        );
      }
      deployment.status = 'stopped';
      throw err;
    }

    deployment.containerId = recreated.id;
    deployment.status = 'running';

    // P0-2 / P1-A: Re-inject container-netns nftables on the recreated container's new PID!
    if (netnsPolicy) {
      try {
        await this.injectRangeContainerNetnsNftables(host, client, deployment, netnsPolicy);
      } catch (err) {
        await this.bestEffortCleanup(() =>
          client.removeContainer(recreated.id, { force: true, removeVolumes: true }),
        );
        deployment.status = 'stopped';
        throw err;
      }
    }

    if (deployment.deploymentMode !== 'range_hybrid') {
      const replaced = host.activeSingleContainerIds.includes(oldContainerId);
      host.activeSingleContainerIds = replaced
        ? host.activeSingleContainerIds.map((id) => (id === oldContainerId ? recreated.id : id))
        : [...host.activeSingleContainerIds.filter((id) => id !== recreated.id), recreated.id];
    }
    host.lastUsedAt = this.clock().toISOString();

    return { ...deployment };
  }

  async snapshotContainerNode(
    ref: ContainerNodeReference,
    options: SnapshotContainerOptions,
  ): Promise<ContainerSnapshotResult> {
    const { deployment, host, client } = this.resolveDeployment(ref);
    const rawTargetRepo = options.targetRepo?.trim() ?? '';
    const rawTargetTag = options.targetTag?.trim() ?? '';
    if (
      !rawTargetRepo ||
      rawTargetRepo.length > 255 ||
      rawTargetRepo.includes('..') ||
      /[\s@#?]/.test(rawTargetRepo)
    ) {
      throw new Error('Snapshot targetRepo is invalid.');
    }
    if (!/^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/.test(rawTargetTag)) {
      throw new Error('Snapshot targetTag must match OCI tag grammar.');
    }
    if (
      options.push === false &&
      (host.state === 'shared_single' || deployment.deploymentMode === 'single_isolated')
    ) {
      throw new Error('shared_single hosts forbid push=false local tag snapshots to prevent cross-tenant image poisoning.');
    }

    const workspaceRuntime =
      !options.registryAuth || !host.registryPullHost || !host.registryProject
        ? await this.resolveWorkspaceRuntime(host.cloudWorkspaceId)
        : undefined;
    const effectivePullHost = host.registryPullHost ?? workspaceRuntime?.privateRegistryPullHost;
    const effectiveProject = host.registryProject ?? workspaceRuntime?.registryProject;
    const qualifiedRepo = this.qualifyRegistryRepo(rawTargetRepo, effectivePullHost, effectiveProject);

    const helperImage = this.resolvePullImageRef(
      process.env.OPENSTACK_CONTAINER_HELPER_IMAGE?.trim() || 'alpine:3.20',
      effectivePullHost,
    ).toLowerCase();
    const candidateImageRef = `${qualifiedRepo}:${rawTargetTag}`.toLowerCase();
    if (candidateImageRef === helperImage || candidateImageRef === 'alpine:3.20') {
      throw new Error('Snapshot target cannot overwrite the host maintenance helper image.');
    }

    const commit = await client.commitContainer({
      containerId: deployment.containerId,
      repo: qualifiedRepo,
      tag: rawTargetTag,
      comment: options.comment ?? `Snapshot for ${deployment.instanceId}/${deployment.nodeKey}`,
      author: options.author ?? 'cyber-range-platform',
      pause: true,
    });

    let digest: string | undefined;
    if (options.push !== false) {
      const pushed = await client.pushImage({
        repo: qualifiedRepo,
        tag: rawTargetTag,
        registryAuth: this.alignRegistryAuth(
          options.registryAuth ?? workspaceRuntime?.registryAuth,
          effectivePullHost,
          qualifiedRepo,
        ),
      });
      digest = pushed.digest;
    }

    return {
      instanceId: deployment.instanceId,
      nodeKey: deployment.nodeKey,
      containerId: deployment.containerId,
      commitId: commit.id,
      imageRef: commit.imageRef,
      digest,
    };
  }

  async releaseDetachedSingleContainerFromHost(
    hostKey: string,
    singleInstanceId: string,
    options?: { containerId?: string; isDedicated?: boolean; cloudWorkspaceId?: string },
  ): Promise<void> {
    const host = this.findHostRecord(hostKey, options?.cloudWorkspaceId);
    if (!host) return;
    if (host.allocatedProxyPorts) {
      delete host.allocatedProxyPorts[singleInstanceId];
    }
    if (host.allocatedTcpForwardPorts) {
      delete host.allocatedTcpForwardPorts[singleInstanceId];
    }
    if (options?.containerId) {
      host.activeSingleContainerIds = host.activeSingleContainerIds.filter((id) => id !== options.containerId);
    }
    host.lastUsedAt = this.clock().toISOString();
    const resolvedWsId = options?.cloudWorkspaceId ?? host.cloudWorkspaceId;
    if (
      options?.isDedicated ||
      host.state === 'leased_dedicated_single' ||
      host.leasedSingleInstanceId === singleInstanceId
    ) {
      await this.driver.destroyHost(host);
      this.releaseHostResources(host);
      await this.notifyHostDestroyed(host.hostKey, resolvedWsId);
    } else {
      await this.notifyHostUpdated(host, resolvedWsId);
    }
  }

  async destroyHostByKey(hostKey: string, cloudWorkspaceId?: string): Promise<void> {
    const host = this.findHostRecord(hostKey, cloudWorkspaceId);
    if (!host) return;
    await this.driver.destroyHost(host);
    this.releaseHostResources(host);
    await this.notifyHostDestroyed(host.hostKey, cloudWorkspaceId ?? host.cloudWorkspaceId);
  }

  async pruneSharedHostUnusedImages(options?: {
    diskUsageThresholdPercent?: number;
    force?: boolean;
    cloudWorkspaceId?: string;
    helperImage?: string;
    minAge?: string;
  }): Promise<SharedHostImageGcEntry[]> {
    const envThreshold = Number.parseInt(
      process.env.OPENSTACK_CONTAINER_HOST_IMAGE_GC_THRESHOLD_PERCENT ?? '',
      10,
    );
    const rawThreshold =
      options?.diskUsageThresholdPercent ??
      (Number.isFinite(envThreshold) ? envThreshold : 80);
    const thresholdPercent = Math.min(98, Math.max(50, Math.trunc(rawThreshold)));
    const rawMinAge =
      options?.minAge?.trim() ||
      process.env.OPENSTACK_CONTAINER_HOST_IMAGE_GC_MIN_AGE?.trim() ||
      '1h';
    const minAge = /^\d+[smhd]$/.test(rawMinAge) ? rawMinAge : '1h';
    const rawHelperImage =
      options?.helperImage?.trim() ||
      process.env.OPENSTACK_CONTAINER_HELPER_IMAGE?.trim() ||
      'alpine:3.20';
    const results: SharedHostImageGcEntry[] = [];

    for (const host of [...this.hosts.values()]) {
      if (host.state !== 'shared_single' || !host.healthy) continue;
      if (options?.cloudWorkspaceId && !this.matchesWorkspace(host, options.cloudWorkspaceId)) continue;
      // Never prune a host that has an in-flight pullImage -> createContainer flow.
      if (this.hasInFlightPull(host)) continue;

      try {
        const workspaceRuntime = await this.resolveWorkspaceRuntime(host.cloudWorkspaceId).catch(() => ({
          infrastructure: this.config.infrastructure,
          privateRegistryPullHost: undefined,
          registryProject: undefined,
          registryAuth: undefined,
        }));
        const registryChanged = this.syncHostRegistryContext(
          host,
          workspaceRuntime.privateRegistryPullHost,
          workspaceRuntime.registryProject,
        );
        if (registryChanged) {
          await this.notifyHostUpdated(host, host.cloudWorkspaceId);
        }
        const client = this.getDockerClient(host);
        if (typeof client.pruneImages !== 'function') continue;

        const effectivePullHost = workspaceRuntime.privateRegistryPullHost ?? host.registryPullHost;
        const resolvedHelperImage = this.resolvePullImageRef(rawHelperImage, effectivePullHost);
        const effectiveRegistryAuth = this.alignRegistryAuth(
          workspaceRuntime.registryAuth,
          effectivePullHost,
        );

        let usagePercent: number | null = null;
        if (!options?.force) {
          if (typeof client.getHostDiskUsagePercent !== 'function') {
            continue;
          }
          usagePercent = await client.getHostDiskUsagePercent({
            helperImage: resolvedHelperImage,
            registryAuth: effectiveRegistryAuth,
          });
          if (usagePercent === null || usagePercent < thresholdPercent) {
            continue;
          }
        }
        // Re-check in-flight pulls after disk probe to eliminate pull-vs-prune race windows.
        if (this.hasInFlightPull(host)) continue;
        const pruned = await client.pruneImages({
          all: true,
          until: minAge,
          preserveImages: [resolvedHelperImage],
        });
        results.push({
          hostKey: host.hostKey,
          diskUsagePercent: usagePercent,
          imagesDeleted: pruned.imagesDeleted,
          spaceReclaimedBytes: pruned.spaceReclaimedBytes,
        });
      } catch {
        // Best-effort GC: a single unreachable host must never abort patrol.
      }
    }

    return results;
  }

  async reconcileIdlePool(now = this.clock()): Promise<PoolReconcileSummary> {
    const nowMs = now.getTime();
    const reclaimedHostKeys: string[] = [];
    const provisionedHostKeys: string[] = [];

    for (const host of [...this.hosts.values()]) {
      if (host.state !== 'shared_single') continue;
      if (host.activeSingleContainerIds.length > 0) continue;
      const idleMs = nowMs - new Date(host.lastUsedAt).getTime();
      if (idleMs >= this.config.idleTtlMs) {
        await this.driver.destroyHost(host);
        this.releaseHostResources(host);
        await this.notifyHostDestroyed(host.hostKey, host.cloudWorkspaceId);
        reclaimedHostKeys.push(host.hostKey);
      }
    }

    const warmTiers = this.config.warmTiers ?? [];
    if (warmTiers.length > 0) {
      for (const tier of warmTiers) {
        const tierWarmHosts = [...this.hosts.values()]
          .filter((h) => h.state === 'warm' && h.flavorTierKey === tier.tierKey)
          .sort((a, b) => new Date(a.lastUsedAt).getTime() - new Date(b.lastUsedAt).getTime());
        let remaining = tierWarmHosts.length;
        for (const host of tierWarmHosts) {
          if (remaining <= tier.minWarmCount) break;
          const idleMs = nowMs - new Date(host.lastUsedAt).getTime();
          if (idleMs >= this.config.idleTtlMs) {
            await this.driver.destroyHost(host);
            this.releaseHostResources(host);
            await this.notifyHostDestroyed(host.hostKey, host.cloudWorkspaceId);
            reclaimedHostKeys.push(host.hostKey);
            remaining -= 1;
          }
        }
        while (remaining < tier.minWarmCount && this.countActiveHosts() < this.config.maxPoolHosts) {
          const hostKey = this.nextHostKey(`warm-${tier.tierKey}`);
          const created = await this.driver.provisionWarmHost({
            poolId: this.config.poolId,
            hostKey,
            role: 'warm',
            usernsRemapRequired: false,
            dockerMtu: this.resolveDockerMtu(),
            flavorTierKey: tier.tierKey,
            flavorId: tier.flavorId,
            flavorName: tier.flavorName,
            infrastructure: this.config.infrastructure,
            metadata: {
              ...this.buildHostMetadata(hostKey, 'warm'),
              ContainerHostFlavorTier: tier.tierKey,
            },
            onServerCreated: (partialHost) => this.notifyHostProvisioning({ ...partialHost, role: 'warm' }),
            onProvisionFailed: (partialHost, info) => this.notifyHostProvisionFailed({ ...partialHost, role: 'warm' }, info),
          });
          const warmRecord: ContainerHostRecord = {
            ...created,
            flavorTierKey: tier.tierKey,
            role: 'warm',
            state: 'warm',
            leasedRangeInstanceId: null,
            leasedSingleInstanceId: null,
          };
          this.registerHost(warmRecord);
          await this.notifyHostReady(warmRecord);
          provisionedHostKeys.push(created.hostKey);
          remaining += 1;
        }
      }
    } else {
      const warmHosts = [...this.hosts.values()]
        .filter((h) => h.state === 'warm')
        .sort((a, b) => new Date(a.lastUsedAt).getTime() - new Date(b.lastUsedAt).getTime());

      let remainingWarm = warmHosts.length;
      for (const host of warmHosts) {
        if (remainingWarm <= this.config.minWarmHosts) break;
        const idleMs = nowMs - new Date(host.lastUsedAt).getTime();
        if (idleMs >= this.config.idleTtlMs) {
          await this.driver.destroyHost(host);
          this.releaseHostResources(host);
          await this.notifyHostDestroyed(host.hostKey, host.cloudWorkspaceId);
          reclaimedHostKeys.push(host.hostKey);
          remainingWarm -= 1;
        }
      }

      while (this.countByState('warm') < this.config.minWarmHosts && this.countActiveHosts() < this.config.maxPoolHosts) {
        const hostKey = this.nextHostKey('warm');
        const created = await this.driver.provisionWarmHost({
          poolId: this.config.poolId,
          hostKey,
          role: 'warm',
          usernsRemapRequired: false,
          dockerMtu: this.resolveDockerMtu(),
          infrastructure: this.config.infrastructure,
          metadata: this.buildHostMetadata(hostKey, 'warm'),
          onServerCreated: (partialHost) => this.notifyHostProvisioning({ ...partialHost, role: 'warm' }),
          onProvisionFailed: (partialHost, info) => this.notifyHostProvisionFailed({ ...partialHost, role: 'warm' }, info),
        });
        const warmRecord: ContainerHostRecord = {
          ...created,
          role: 'warm',
          state: 'warm',
          leasedRangeInstanceId: null,
          leasedSingleInstanceId: null,
        };
        this.registerHost(warmRecord);
        await this.notifyHostReady(warmRecord);
        provisionedHostKeys.push(created.hostKey);
      }
    }

    const prunedImages = await this.pruneSharedHostUnusedImages().catch(() => []);

    return {
      reclaimedHostKeys,
      provisionedHostKeys,
      ...(prunedImages.length > 0 ? { prunedImages } : {}),
      warmHostCount: this.countByState('warm'),
      sharedSingleHostCount: this.countByState('shared_single'),
      leasedRangeHostCount: this.countByState('leased_range'),
      leasedDedicatedSingleHostCount: this.countByState('leased_dedicated_single'),
      totalActiveHosts: this.countActiveHosts(),
    };
  }

  private findRangeLeases(rangeInstanceId: string): RangeLeaseState[] {
    const multi = this.multiHostRangeLeases.get(rangeInstanceId);
    if (multi && multi.length > 0) return multi;
    const single = this.rangeLeases.get(rangeInstanceId);
    return single ? [single] : [];
  }

  private findRangeNodeLease(
    rangeInstanceId: string,
    nodeKey?: string,
  ): { lease: RangeLeaseState; deployment: ManagedContainerDeployment } | null {
    const leases = this.findRangeLeases(rangeInstanceId);
    if (leases.length === 0) return null;
    if (nodeKey) {
      for (const lease of leases) {
        const deployment = lease.deployments.get(nodeKey);
        if (deployment) return { lease, deployment };
      }
      return null;
    }
    const all: Array<{ lease: RangeLeaseState; deployment: ManagedContainerDeployment }> = [];
    for (const lease of leases) {
      for (const deployment of lease.deployments.values()) {
        all.push({ lease, deployment });
      }
    }
    if (all.length === 1) return all[0]!;
    return null;
  }

  getDeployment(ref: ContainerNodeReference): ManagedContainerDeployment | undefined {
    const single = this.singleDeployments.get(ref.instanceId);
    if (single && (!ref.nodeKey || single.nodeKey === ref.nodeKey)) {
      return { ...single };
    }
    if (!ref.nodeKey) return undefined;
    const matched = this.findRangeNodeLease(ref.instanceId, ref.nodeKey);
    return matched ? { ...matched.deployment } : undefined;
  }

  private planSingleContainerExternalAccess(
    host: ContainerHostRecord,
    singleInstanceId: string,
    ownerId: string,
    node: OpenStackContainerNodeSpec,
  ): {
    externalAccess: PlannedSingleContainerExternalAccess;
    platformAllocatedPorts: OpenStackContainerPortExposure[];
    allocatedProxyPort?: number;
    allocatedTcpForwardPort?: number;
    externalTcpForwardKey?: string;
  } {
    const access = node.publicAccess;

    if (!access || access.mode === 'none') {
      return {
        externalAccess: { mode: 'none' },
        platformAllocatedPorts: [],
      };
    }

    const containerPort = access.containerPort ?? node.ports?.[0]?.containerPort ?? 80;
    const protocol = access.protocol ?? 'tcp';

    if (access.mode === 'http_proxy') {
      const hostPort = this.allocateProxyHighPort(host, singleInstanceId);
      const useFloatingIp =
        Boolean(host.managementFloatingIp?.trim()) &&
        (this.config.infrastructure?.externalPlatformMode === true ||
          host.dockerEndpoint.includes(host.managementFloatingIp!.trim()));
      const reachableHostIp = useFloatingIp ? host.managementFloatingIp!.trim() : host.managementIp;
      return {
        allocatedProxyPort: hostPort,
        platformAllocatedPorts: [
          {
            containerPort,
            protocol,
            hostIp: host.managementIp,
            hostPort,
          },
        ],
        externalAccess: {
          mode: 'http_proxy',
          singleInstanceId,
          ownerId,
          targetHostIp: reachableHostIp,
          hostPort,
          containerPort,
          upstreamUrl: `http://${reachableHostIp}:${hostPort}`,
          pathPrefix: access.pathPrefix ?? `/containers/${singleInstanceId}`,
          requirePlatformUserAuth: true,
        },
      };
    }

    // P1-3: Validate host.managementFloatingIp and check (FIP, protocol, externalPort) conflicts for TCP forwarding.
    const hostFloatingIp = host.managementFloatingIp?.trim();
    if (!hostFloatingIp) {
      throw new Error(
        `P1-3 violation: host "${host.hostKey}" has no managementFloatingIp configured for single-container TCP port forwarding.`,
      );
    }

    const internalPort = this.allocateTcpForwardHighPort(host, singleInstanceId);
    const externalPort = access.externalPort ?? internalPort;
    const forwardKey = `${hostFloatingIp}:${protocol}:${externalPort}`;
    if (this.activeExternalTcpForwards.has(forwardKey)) {
      if (host.allocatedTcpForwardPorts) {
        delete host.allocatedTcpForwardPorts[singleInstanceId];
      }
      throw new Error(
        `P1-3 port conflict: Floating IP ${hostFloatingIp} already has an active ${protocol.toUpperCase()} forwarding rule on external port ${externalPort}.`,
      );
    }
    this.activeExternalTcpForwards.add(forwardKey);

    return {
      allocatedTcpForwardPort: internalPort,
      externalTcpForwardKey: forwardKey,
      platformAllocatedPorts: [
        {
          containerPort,
          protocol,
          hostIp: host.managementIp,
          hostPort: internalPort,
        },
      ],
      externalAccess: {
        mode: 'tcp_port_forward',
        singleInstanceId,
        ownerId,
        hostManagementPortId: host.managementPortId,
        hostFloatingIp,
        internalIp: host.managementIp,
        internalPort,
        externalPort,
        containerPort,
        protocol,
      },
    };
  }

  private allocateProxyHighPort(host: ContainerHostRecord, singleInstanceId: string): number {
    const minPort =
      this.config.singleContainerProxyPortMin ??
      this.config.infrastructure?.singleContainerProxyPortMin ??
      DEFAULT_PROXY_PORT_MIN;
    const maxPort =
      this.config.singleContainerProxyPortMax ??
      this.config.infrastructure?.singleContainerProxyPortMax ??
      DEFAULT_PROXY_PORT_MAX;

    if (!host.allocatedProxyPorts) {
      host.allocatedProxyPorts = {};
    }
    const used = new Set(Object.values(host.allocatedProxyPorts));
    for (let port = minPort; port <= maxPort; port += 1) {
      if (!used.has(port)) {
        host.allocatedProxyPorts[singleInstanceId] = port;
        return port;
      }
    }
    throw new Error(`No free Caddy HTTP/WS proxy ports (${minPort}-${maxPort}) available on host "${host.hostKey}".`);
  }

  private allocateTcpForwardHighPort(host: ContainerHostRecord, singleInstanceId: string): number {
    const minPort =
      this.config.singleContainerTcpForwardPortMin ??
      this.config.infrastructure?.singleContainerTcpForwardPortMin ??
      DEFAULT_TCP_FORWARD_PORT_MIN;
    const maxPort =
      this.config.singleContainerTcpForwardPortMax ??
      this.config.infrastructure?.singleContainerTcpForwardPortMax ??
      DEFAULT_TCP_FORWARD_PORT_MAX;

    if (!host.allocatedTcpForwardPorts) {
      host.allocatedTcpForwardPorts = {};
    }
    const used = new Set(Object.values(host.allocatedTcpForwardPorts));
    for (let port = minPort; port <= maxPort; port += 1) {
      if (!used.has(port)) {
        host.allocatedTcpForwardPorts[singleInstanceId] = port;
        return port;
      }
    }
    throw new Error(`No free TCP forwarding high ports (${minPort}-${maxPort}) available on host "${host.hostKey}".`);
  }

  private async acquireWarmHostForRange(
    rangeInstanceId: string,
    preferredTier?: { tierKey: string; flavorId?: string; flavorName?: string },
    cloudWorkspaceId?: string,
    infrastructureOverride?: PoolInfrastructureContract,
    registryPullHost?: string,
    registryProject?: string,
  ): Promise<ContainerHostRecord> {
    const warmCandidates = [...this.hosts.values()]
      .filter((h) => {
        if (!this.matchesWorkspace(h, cloudWorkspaceId)) return false;
        if (h.state !== 'warm' || !h.healthy || h.activeSingleContainerIds.length > 0) return false;
        if (preferredTier?.tierKey) {
          return h.flavorTierKey === preferredTier.tierKey;
        }
        return true;
      })
      .sort((a, b) => new Date(a.lastUsedAt).getTime() - new Date(b.lastUsedAt).getTime());

    for (const candidate of warmCandidates) {
      this.syncHostRegistryContext(candidate, registryPullHost, registryProject);
      if (await this.checkHostHealth(candidate)) {
        candidate.state = 'leased_range';
        candidate.role = 'leased_range';
        candidate.leasedRangeInstanceId = rangeInstanceId;
        candidate.lastUsedAt = this.clock().toISOString();
        await this.notifyHostReady(candidate, cloudWorkspaceId);
        return candidate;
      }
      candidate.healthy = false;
    }

    if (this.countActiveHosts(cloudWorkspaceId) >= this.config.maxPoolHosts) {
      throw new Error(
        `Container host pool "${this.config.poolId}" exhausted (maxPoolHosts=${this.config.maxPoolHosts}); no warm host available for range "${rangeInstanceId}".`,
      );
    }

    const effectiveInfra = infrastructureOverride ?? this.config.infrastructure;
    const hostKey = this.nextHostKey(
      preferredTier?.tierKey ? `range-${preferredTier.tierKey}` : 'range',
      cloudWorkspaceId,
    );
    const created = await this.driver.provisionWarmHost({
      poolId: this.config.poolId,
      ...(cloudWorkspaceId ? { cloudWorkspaceId } : {}),
      hostKey,
      role: 'warm',
      usernsRemapRequired: false,
      dockerMtu: this.resolveDockerMtu(effectiveInfra),
      ...(preferredTier
        ? {
            flavorTierKey: preferredTier.tierKey,
            flavorId: preferredTier.flavorId,
            flavorName: preferredTier.flavorName,
          }
        : {}),
      infrastructure: effectiveInfra,
      metadata: {
        ...this.buildHostMetadata(hostKey, 'warm'),
        ...(cloudWorkspaceId ? { CloudWorkspaceId: cloudWorkspaceId } : {}),
        ...(preferredTier?.tierKey ? { ContainerHostFlavorTier: preferredTier.tierKey } : {}),
      },
      onServerCreated: (partialHost) =>
        this.notifyHostProvisioning(
          {
            ...partialHost,
            ...(cloudWorkspaceId ? { cloudWorkspaceId } : {}),
            role: 'leased_range',
            leasedRangeInstanceId: rangeInstanceId,
          },
          cloudWorkspaceId,
        ),
      onProvisionFailed: (partialHost, info) =>
        this.notifyHostProvisionFailed(
          { ...partialHost, ...(cloudWorkspaceId ? { cloudWorkspaceId } : {}), role: 'leased_range' },
          info,
          cloudWorkspaceId,
        ),
    });
    const hostRecord: ContainerHostRecord = {
      ...created,
      ...(cloudWorkspaceId ? { cloudWorkspaceId } : {}),
      ...(registryPullHost ? { registryPullHost } : {}),
      ...(registryProject ? { registryProject } : {}),
      ...(preferredTier?.tierKey ? { flavorTierKey: preferredTier.tierKey } : {}),
      role: 'leased_range',
      state: 'leased_range',
      leasedRangeInstanceId: rangeInstanceId,
      leasedSingleInstanceId: null,
      activeSingleContainerIds: [],
      allocatedProxyPorts: {},
      allocatedTcpForwardPorts: {},
      attachedZonePorts: {},
      lastUsedAt: this.clock().toISOString(),
    };
    this.hosts.set(hostStorageKey(hostRecord.hostKey, cloudWorkspaceId), hostRecord);
    await this.notifyHostReady(hostRecord, cloudWorkspaceId);
    return hostRecord;
  }

  private async acquireDedicatedHostForSingle(
    singleInstanceId: string,
    cloudWorkspaceId?: string,
    infrastructureOverride?: PoolInfrastructureContract,
    registryPullHost?: string,
    registryProject?: string,
  ): Promise<ContainerHostRecord> {
    const warmCandidates = [...this.hosts.values()]
      .filter(
        (h) =>
          this.matchesWorkspace(h, cloudWorkspaceId) &&
          h.state === 'warm' &&
          h.healthy &&
          h.activeSingleContainerIds.length === 0,
      )
      .sort((a, b) => new Date(a.lastUsedAt).getTime() - new Date(b.lastUsedAt).getTime());

    for (const candidate of warmCandidates) {
      this.syncHostRegistryContext(candidate, registryPullHost, registryProject);
      if (await this.checkHostHealth(candidate)) {
        candidate.state = 'leased_dedicated_single';
        candidate.role = 'leased_dedicated_single';
        candidate.leasedSingleInstanceId = singleInstanceId;
        candidate.lastUsedAt = this.clock().toISOString();
        await this.notifyHostReady(candidate, cloudWorkspaceId);
        return candidate;
      }
      candidate.healthy = false;
    }

    if (this.countActiveHosts(cloudWorkspaceId) >= this.config.maxPoolHosts) {
      throw new Error(
        `Container host pool "${this.config.poolId}" exhausted (maxPoolHosts=${this.config.maxPoolHosts}); cannot allocate dedicated host for privileged/high-risk single container "${singleInstanceId}".`,
      );
    }

    const effectiveInfra = infrastructureOverride ?? this.config.infrastructure;
    const hostKey = this.nextHostKey('dedicated', cloudWorkspaceId);
    const created = await this.driver.provisionWarmHost({
      poolId: this.config.poolId,
      ...(cloudWorkspaceId ? { cloudWorkspaceId } : {}),
      hostKey,
      role: 'dedicated',
      usernsRemapRequired: false,
      dockerMtu: this.resolveDockerMtu(effectiveInfra),
      infrastructure: effectiveInfra,
      metadata: {
        ...this.buildHostMetadata(hostKey, 'dedicated'),
        ...(cloudWorkspaceId ? { CloudWorkspaceId: cloudWorkspaceId } : {}),
      },
      onServerCreated: (partialHost) =>
        this.notifyHostProvisioning(
          {
            ...partialHost,
            ...(cloudWorkspaceId ? { cloudWorkspaceId } : {}),
            role: 'leased_dedicated_single',
            leasedSingleInstanceId: singleInstanceId,
          },
          cloudWorkspaceId,
        ),
      onProvisionFailed: (partialHost, info) =>
        this.notifyHostProvisionFailed(
          { ...partialHost, ...(cloudWorkspaceId ? { cloudWorkspaceId } : {}), role: 'leased_dedicated_single' },
          info,
          cloudWorkspaceId,
        ),
    });
    const hostRecord: ContainerHostRecord = {
      ...created,
      ...(cloudWorkspaceId ? { cloudWorkspaceId } : {}),
      ...(registryPullHost ? { registryPullHost } : {}),
      ...(registryProject ? { registryProject } : {}),
      role: 'leased_dedicated_single',
      state: 'leased_dedicated_single',
      leasedRangeInstanceId: null,
      leasedSingleInstanceId: singleInstanceId,
      activeSingleContainerIds: [],
      allocatedProxyPorts: {},
      allocatedTcpForwardPorts: {},
      attachedZonePorts: {},
      lastUsedAt: this.clock().toISOString(),
    };
    this.hosts.set(hostStorageKey(hostRecord.hostKey, cloudWorkspaceId), hostRecord);
    await this.notifyHostReady(hostRecord, cloudWorkspaceId);
    return hostRecord;
  }

  /**
   * P0-4: Hard-enforces `host.usernsRemapEnabled === true` for every `shared_single` host.
   * NEVER promotes a plain `warm` host with `usernsRemapEnabled === false` into `shared_single`.
   * Uses a per-workspace single-flight loop so concurrent cold boots never provision duplicate Nova VMs
   * and separate workspaces never share or cross-lease container hosts.
   */
  private async acquireSharedSingleHost(
    cloudWorkspaceId?: string,
    infrastructureOverride?: PoolInfrastructureContract,
    registryPullHost?: string,
    registryProject?: string,
  ): Promise<ContainerHostRecord> {
    const wsKey = cloudWorkspaceId?.trim() || '__default__';
    while (true) {
      const pending = this.pendingSharedSingleProvisionByWorkspace.get(wsKey);
      if (pending) {
        await pending.catch(() => undefined);
        continue;
      }

      const sharedCandidates = [...this.hosts.values()]
        .filter(
          (h) =>
            this.matchesWorkspace(h, cloudWorkspaceId) &&
            h.state === 'shared_single' &&
            h.usernsRemapEnabled === true &&
            h.healthy &&
            this.getHostSingleContainerLoad(h) < this.config.maxSingleContainersPerHost,
        )
        .sort((a, b) => this.getHostSingleContainerLoad(b) - this.getHostSingleContainerLoad(a));

      let didAwaitHealthCheck = false;
      for (const candidate of sharedCandidates) {
        didAwaitHealthCheck = true;
        const registryChanged = this.syncHostRegistryContext(candidate, registryPullHost, registryProject);
        if (await this.checkHostHealth(candidate)) {
          if (this.getHostSingleContainerLoad(candidate) >= this.config.maxSingleContainersPerHost) {
            continue;
          }
          this.reservePendingSingleContainerSlot(candidate);
          if (registryChanged) {
            await this.notifyHostUpdated(candidate, cloudWorkspaceId);
          }
          return candidate;
        }
        candidate.healthy = false;
        if (this.pendingSharedSingleProvisionByWorkspace.has(wsKey)) break;
      }
      if (didAwaitHealthCheck && this.pendingSharedSingleProvisionByWorkspace.has(wsKey)) {
        continue;
      }

      // Only pre-warmed hosts explicitly booted with userns-remap=true may be promoted to shared_single!
      const prewarmedUsernsCandidates = [...this.hosts.values()]
        .filter(
          (h) =>
            this.matchesWorkspace(h, cloudWorkspaceId) &&
            h.state === 'warm' &&
            h.usernsRemapEnabled === true &&
            h.healthy &&
            this.getHostSingleContainerLoad(h) === 0,
        )
        .sort((a, b) => new Date(a.lastUsedAt).getTime() - new Date(b.lastUsedAt).getTime());

      for (const candidate of prewarmedUsernsCandidates) {
        didAwaitHealthCheck = true;
        this.syncHostRegistryContext(candidate, registryPullHost, registryProject);
        if (await this.checkHostHealth(candidate)) {
          if (
            (candidate.state !== 'warm' && candidate.state !== 'shared_single') ||
            this.getHostSingleContainerLoad(candidate) >= this.config.maxSingleContainersPerHost
          ) {
            continue;
          }
          candidate.state = 'shared_single';
          candidate.role = 'shared_single';
          candidate.lastUsedAt = this.clock().toISOString();
          this.reservePendingSingleContainerSlot(candidate);
          await this.notifyHostReady(candidate, cloudWorkspaceId);
          return candidate;
        }
        candidate.healthy = false;
        if (this.pendingSharedSingleProvisionByWorkspace.has(wsKey)) break;
      }
      if (didAwaitHealthCheck) {
        if (this.pendingSharedSingleProvisionByWorkspace.has(wsKey)) {
          continue;
        }
        const hasFreshCandidate = [...this.hosts.values()].some(
          (h) =>
            this.matchesWorkspace(h, cloudWorkspaceId) &&
            h.state === 'shared_single' &&
            h.usernsRemapEnabled === true &&
            h.healthy &&
            this.getHostSingleContainerLoad(h) < this.config.maxSingleContainersPerHost,
        );
        if (hasFreshCandidate) {
          continue;
        }
      }

      if (this.countActiveHosts(cloudWorkspaceId) >= this.config.maxPoolHosts) {
        throw new Error(
          `Container host pool "${this.config.poolId}" has no userns-remap enabled shared_single capacity (maxPoolHosts=${this.config.maxPoolHosts}, maxSingleContainersPerHost=${this.config.maxSingleContainersPerHost}).`,
        );
      }

      if (this.pendingSharedSingleProvisionByWorkspace.has(wsKey)) {
        continue;
      }

      const effectiveInfra = infrastructureOverride ?? this.config.infrastructure;
      const provisionPromise = (async () => {
        const hostKey = this.nextHostKey('single', cloudWorkspaceId);
        const created = await this.driver.provisionWarmHost({
          poolId: this.config.poolId,
          ...(cloudWorkspaceId ? { cloudWorkspaceId } : {}),
          hostKey,
          role: 'shared_single',
          usernsRemapRequired: true,
          dockerMtu: this.resolveDockerMtu(effectiveInfra),
          infrastructure: effectiveInfra,
          metadata: {
            ...this.buildHostMetadata(hostKey, 'shared_single'),
            ...(cloudWorkspaceId ? { CloudWorkspaceId: cloudWorkspaceId } : {}),
          },
          onServerCreated: (partialHost) =>
            this.notifyHostProvisioning(
              { ...partialHost, ...(cloudWorkspaceId ? { cloudWorkspaceId } : {}), role: 'shared_single' },
              cloudWorkspaceId,
            ),
          onProvisionFailed: (partialHost, info) =>
            this.notifyHostProvisionFailed(
              { ...partialHost, ...(cloudWorkspaceId ? { cloudWorkspaceId } : {}), role: 'shared_single' },
              info,
              cloudWorkspaceId,
            ),
        });

        if (created.usernsRemapEnabled !== true) {
          let cleanedUp = true;
          try {
            await this.driver.destroyHost({
              ...created,
              ...(cloudWorkspaceId ? { cloudWorkspaceId } : {}),
            });
          } catch {
            cleanedUp = false;
          }
          const err = new Error(
            `P0-4 violation: newly provisioned shared_single host "${created.hostKey}" did not enable userns-remap.`,
          );
          await this.notifyHostProvisionFailed(
            { ...created, ...(cloudWorkspaceId ? { cloudWorkspaceId } : {}), role: 'shared_single' },
            { cleanedUp, error: err },
            cloudWorkspaceId,
          );
          throw err;
        }

        const hostRecord: ContainerHostRecord = {
          ...created,
          ...(cloudWorkspaceId ? { cloudWorkspaceId } : {}),
          ...(registryPullHost ? { registryPullHost } : {}),
          ...(registryProject ? { registryProject } : {}),
          role: 'shared_single',
          state: 'shared_single',
          usernsRemapEnabled: true,
          leasedRangeInstanceId: null,
          leasedSingleInstanceId: null,
          activeSingleContainerIds: [],
          allocatedProxyPorts: {},
          allocatedTcpForwardPorts: {},
          attachedZonePorts: {},
          lastUsedAt: this.clock().toISOString(),
        };
        this.hosts.set(hostStorageKey(hostRecord.hostKey, cloudWorkspaceId), hostRecord);
        await this.notifyHostReady(hostRecord, cloudWorkspaceId);
        return hostRecord;
      })();

      this.pendingSharedSingleProvisionByWorkspace.set(wsKey, provisionPromise);
      try {
        const provisionedHost = await provisionPromise;
        this.reservePendingSingleContainerSlot(provisionedHost);
        return provisionedHost;
      } finally {
        if (this.pendingSharedSingleProvisionByWorkspace.get(wsKey) === provisionPromise) {
          this.pendingSharedSingleProvisionByWorkspace.delete(wsKey);
        }
      }
    }
  }

  private async resolveParentInterfaceName(
    host: ContainerHostRecord,
    hint: string | undefined,
    attached: AttachedInterfaceResult,
    mtu?: number,
  ): Promise<string> {
    if (hint?.trim()) return hint.trim();
    if (this.driver.prepareIpvlanParentByMac && attached.macAddress) {
      const resolved = await this.driver.prepareIpvlanParentByMac(host, attached.macAddress, mtu);
      if (resolved?.trim()) return resolved.trim();
    }
    if (attached.linuxInterfaceName?.trim()) return attached.linuxInterfaceName.trim();
    throw new Error(
      `Unable to resolve Linux parent interface name by MAC for host "${host.hostKey}" port "${attached.portId}" (MAC ${attached.macAddress || 'unknown'}).`,
    );
  }

  private async rollbackRangeLease(context: {
    host: ContainerHostRecord;
    client: DockerMtlsClientLike;
    createdContainers: Array<{ containerId: string; pid?: number; policy?: PlannedContainerNftablesPolicy }>;
    appliedParentGuards: Array<{ linuxInterfaceName: string; guard: PlannedParentNetdevGuard }>;
    createdDockerNetworkIds: string[];
    attachedPortIds: string[];
    cloudWorkspaceId?: string;
    causeError?: unknown;
  }): Promise<void> {
    for (const item of [...context.createdContainers].reverse()) {
      if (this.driver.removeContainerNetnsNftables && item.policy && item.pid) {
        await this.bestEffortCleanup(() =>
          this.driver.removeContainerNetnsNftables!(context.host, item.pid!, item.policy!),
        );
      }
      await this.bestEffortCleanup(() =>
        context.client.removeContainer(item.containerId, { force: true, removeVolumes: true }),
      );
    }
    for (const networkId of [...context.createdDockerNetworkIds].reverse()) {
      await this.bestEffortCleanup(() => context.client.removeNetwork(networkId));
    }
    for (const item of [...context.appliedParentGuards].reverse()) {
      if (this.driver.removeParentNetdevGuard) {
        await this.bestEffortCleanup(() =>
          this.driver.removeParentNetdevGuard!(context.host, item.linuxInterfaceName, item.guard),
        );
      }
    }
    for (const portId of [...context.attachedPortIds].reverse()) {
      await this.bestEffortCleanup(() =>
        this.driver.detachPortFromHost(
          context.host.instanceId,
          portId,
          context.cloudWorkspaceId ?? context.host.cloudWorkspaceId,
        ),
      );
    }
    let cleanedUp = true;
    let destroyError: unknown;
    try {
      await this.driver.destroyHost(context.host);
    } catch (err) {
      cleanedUp = false;
      destroyError = err;
    }
    this.releaseHostResources(context.host);
    if (cleanedUp) {
      await this.notifyHostDestroyed(context.host.hostKey, context.cloudWorkspaceId);
    } else {
      await this.notifyHostProvisionFailed(
        context.host,
        { cleanedUp: false, error: destroyError ?? context.causeError },
        context.cloudWorkspaceId,
      );
    }
  }

  private async injectRangeContainerNetnsNftables(
    host: ContainerHostRecord,
    client: DockerMtlsClientLike,
    deployment: ManagedContainerDeployment,
    policy: PlannedContainerNftablesPolicy,
  ): Promise<void> {
    if (!this.driver.applyContainerNetnsNftables) {
      return;
    }
    const inspected = await client.inspectContainer(deployment.containerId);
    const pid = inspected.State?.Pid;
    if (!Number.isInteger(pid) || (pid ?? 0) <= 1) {
      throw new Error(
        `P0-2 violation: unable to resolve running container PID for "${deployment.nodeKey}" (${deployment.containerId}) to inject container-netns nftables rules.`,
      );
    }
    await this.driver.applyContainerNetnsNftables(host, pid!, policy);
    deployment.containerPid = pid;
  }

  private beginHostPull(host: ContainerHostRecord): () => void {
    const key = hostStorageKey(host.hostKey, host.cloudWorkspaceId);
    this.inFlightPullCountByHost.set(key, (this.inFlightPullCountByHost.get(key) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = (this.inFlightPullCountByHost.get(key) ?? 1) - 1;
      if (next <= 0) {
        this.inFlightPullCountByHost.delete(key);
      } else {
        this.inFlightPullCountByHost.set(key, next);
      }
    };
  }

  private hasInFlightPull(host: ContainerHostRecord): boolean {
    const key = hostStorageKey(host.hostKey, host.cloudWorkspaceId);
    return (this.inFlightPullCountByHost.get(key) ?? 0) > 0;
  }

  private evictDockerClient(storageKey: string): void {
    const cached = this.clientCache.get(storageKey);
    if (cached) {
      try {
        cached.close();
      } catch {
        // Ignore agent destroy errors.
      }
      this.clientCache.delete(storageKey);
    }
  }

  private syncHostRegistryContext(
    host: ContainerHostRecord,
    registryPullHost?: string,
    registryProject?: string,
  ): boolean {
    let changed = false;
    const normalizedPullHost = extractRegistryHostPort(registryPullHost) ?? undefined;
    if (normalizedPullHost && host.registryPullHost !== normalizedPullHost) {
      host.registryPullHost = normalizedPullHost;
      this.evictDockerClient(hostStorageKey(host.hostKey, host.cloudWorkspaceId));
      changed = true;
    }
    const normalizedProject = registryProject?.trim() || undefined;
    if (normalizedProject && host.registryProject !== normalizedProject) {
      host.registryProject = normalizedProject;
      changed = true;
    }
    return changed;
  }

  private getDockerClient(host: ContainerHostRecord): DockerMtlsClientLike {
    const cacheKey = hostStorageKey(host.hostKey, host.cloudWorkspaceId);
    let cached = this.clientCache.get(cacheKey);
    if (!cached) {
      cached = this.dockerClientFactory(host);
      this.clientCache.set(cacheKey, cached);
    }
    return cached;
  }

  private releaseHostResources(host: ContainerHostRecord): void {
    const storageKey = hostStorageKey(host.hostKey, host.cloudWorkspaceId);
    this.evictDockerClient(storageKey);
    this.inFlightPullCountByHost.delete(storageKey);
    host.state = 'destroyed';
    host.leasedRangeInstanceId = null;
    host.leasedSingleInstanceId = null;
    host.attachedZonePorts = {};
    this.hosts.delete(storageKey);
  }

  private resolveDockerMtu(infrastructureOverride?: PoolInfrastructureContract): number {
    return (
      infrastructureOverride?.dockerMtu ??
      this.config.dockerMtu ??
      this.config.infrastructure?.dockerMtu ??
      DEFAULT_DOCKER_MTU
    );
  }

  /**
   * Fail-closed workspace partitioning:
   * - When caller supplies `cloudWorkspaceId`, ONLY hosts explicitly owned by that workspace match.
   *   Unbound/global hosts (`cloudWorkspaceId` undefined) are NEVER leased across workspaces.
   * - When caller omits `cloudWorkspaceId` (legacy single-workspace callers/tests), only unbound hosts match.
   */
  private matchesWorkspace(host: ContainerHostRecord, cloudWorkspaceId?: string): boolean {
    const requested = cloudWorkspaceId?.trim();
    if (!requested) {
      return !host.cloudWorkspaceId?.trim();
    }
    return host.cloudWorkspaceId?.trim() === requested;
  }

  isExternalPlatformMode(): boolean {
    return this.config.infrastructure?.externalPlatformMode === true;
  }

  private alignRegistryAuth(
    auth: DockerRegistryAuth | undefined,
    pullHost: string | null | undefined,
    imageOrRepo?: string,
  ): DockerRegistryAuth | undefined {
    if (!auth) return undefined;
    const normalized = extractRegistryHostPort(pullHost)?.toLowerCase();
    if (imageOrRepo !== undefined) {
      const imageHost = normalizeRegistryHostForMatch(extractImageRegistryHost(imageOrRepo));
      const authHostRaw = normalized ?? extractRegistryHostPort(auth.serveraddress)?.toLowerCase() ?? null;
      const authHost = normalizeRegistryHostForMatch(authHostRaw);
      if (!imageHost || !authHost || imageHost !== authHost) {
        return undefined;
      }
      return { ...auth, serveraddress: authHostRaw ?? authHost };
    }
    if (!normalized) return auth;
    return { ...auth, serveraddress: normalized };
  }

  private async resolveWorkspaceRuntime(cloudWorkspaceId?: string): Promise<{
    infrastructure?: PoolInfrastructureContract;
    privateRegistryPullHost?: string;
    registryProject?: string;
    registryAuth?: DockerRegistryAuth;
  }> {
    if (typeof this.driver.resolveWorkspaceRuntimeConfig === 'function') {
      const resolved = await this.driver.resolveWorkspaceRuntimeConfig(
        cloudWorkspaceId,
        this.config.infrastructure,
      );
      if (resolved) {
        return {
          infrastructure: resolved.infrastructure ?? this.config.infrastructure,
          privateRegistryPullHost:
            resolved.privateRegistryPullHost ?? this.resolvePullHost(resolved.infrastructure) ?? undefined,
          ...(resolved.registryProject ? { registryProject: resolved.registryProject } : {}),
          ...(resolved.registryAuth ? { registryAuth: resolved.registryAuth } : {}),
        };
      }
    }
    const pullHost = this.resolvePullHost() ?? undefined;
    const envUser = process.env.OPENSTACK_REGISTRY_USERNAME?.trim();
    const envPass = process.env.OPENSTACK_REGISTRY_PASSWORD?.trim();
    return {
      infrastructure: this.config.infrastructure,
      privateRegistryPullHost: pullHost,
      ...(envUser && envPass && pullHost
        ? { registryAuth: { username: envUser, password: envPass, serveraddress: pullHost } }
        : {}),
    };
  }

  private buildHostMetadata(hostKey: string, role: 'warm' | 'shared_single' | 'dedicated'): Record<string, string> {
    return {
      CreatedBy: 'cyber-range-platform',
      ContainerHostPoolId: this.config.poolId,
      ContainerHostKey: hostKey,
      ContainerHostRole: role,
      PlatformResourceType: 'container-host',
    };
  }

  private resolveDeployment(ref: ContainerNodeReference): {
    deployment: ManagedContainerDeployment;
    host: ContainerHostRecord;
    client: DockerMtlsClientLike;
    lease?: RangeLeaseState;
  } {
    const single = this.singleDeployments.get(ref.instanceId);
    if (single && (!ref.nodeKey || single.nodeKey === ref.nodeKey)) {
      const host = this.requireHost(single.hostKey, this.singleDeploymentWorkspaces.get(ref.instanceId));
      return { deployment: single, host, client: this.getDockerClient(host) };
    }

    const leases = this.findRangeLeases(ref.instanceId);
    if (leases.length > 0) {
      const matched = this.findRangeNodeLease(ref.instanceId, ref.nodeKey);
      if (!matched) {
        if (!ref.nodeKey) {
          throw new Error(`nodeKey is required to address a container within range instance "${ref.instanceId}".`);
        }
        throw new Error(`Container node "${ref.nodeKey}" not found in range instance "${ref.instanceId}".`);
      }
      const host = this.requireHost(matched.lease.hostKey, matched.lease.cloudWorkspaceId);
      return {
        deployment: matched.deployment,
        host,
        client: this.getDockerClient(host),
        lease: matched.lease,
      };
    }

    throw new Error(`Container deployment not found for instance "${ref.instanceId}".`);
  }

  private resolvePullHost(
    infrastructureOverride?: PoolInfrastructureContract,
    explicitPullHost?: string,
  ): string | null {
    return (
      extractRegistryHostPort(explicitPullHost) ||
      extractRegistryHostPort(infrastructureOverride?.privateRegistryEndpoint) ||
      extractRegistryHostPort(this.config.privateRegistryPullHost) ||
      extractRegistryHostPort(this.config.infrastructure?.privateRegistryEndpoint) ||
      extractRegistryHostPort(this.config.privateRegistryUrl)
    );
  }

  private resolvePullImageRef(image: string, overridePullHost?: string): string {
    const pullHost = this.resolvePullHost(undefined, overridePullHost);
    return rewritePrivateRegistryImageRef(image, {
      pullHost,
      internalRegistryUrls: this.config.privateRegistryUrl ? [this.config.privateRegistryUrl] : undefined,
    });
  }

  private qualifyRegistryRepo(
    targetRepo: string,
    overridePullHost?: string,
    registryProject?: string,
  ): string {
    const trimmed = targetRepo.trim().replace(/^\/+|\/+$/g, '');
    if (!trimmed) {
      throw new Error('Snapshot targetRepo must not be empty.');
    }
    const firstSegment = trimmed.split('/')[0];
    const hasRegistryHost = firstSegment.includes('.') || firstSegment.includes(':') || firstSegment === 'localhost';
    const pullHost = this.resolvePullHost(undefined, overridePullHost);
    if (hasRegistryHost) {
      return rewritePrivateRegistryImageRef(trimmed, {
        pullHost,
        internalRegistryUrls: this.config.privateRegistryUrl ? [this.config.privateRegistryUrl] : undefined,
      });
    }
    const project = registryProject?.trim();
    const repoPath =
      project && trimmed !== project && !trimmed.startsWith(`${project}/`)
        ? `${project}/${trimmed}`
        : trimmed;
    if (!pullHost) {
      return repoPath;
    }
    return `${pullHost}/${repoPath}`;
  }

  private async notifyHostProvisioning(host: ContainerHostRecord, cloudWorkspaceId?: string): Promise<void> {
    if (!this.hostLifecycleObserver?.onHostProvisioning) return;
    await this.bestEffortCleanup(() =>
      this.hostLifecycleObserver!.onHostProvisioning!(this.cloneHost(host), cloudWorkspaceId),
    );
  }

  private async notifyHostReady(host: ContainerHostRecord, cloudWorkspaceId?: string): Promise<void> {
    if (!this.hostLifecycleObserver?.onHostReady) return;
    await this.bestEffortCleanup(() =>
      this.hostLifecycleObserver!.onHostReady!(this.cloneHost(host), cloudWorkspaceId),
    );
  }

  private async notifyHostProvisionFailed(
    host: ContainerHostRecord,
    info: { cleanedUp: boolean; error: unknown },
    cloudWorkspaceId?: string,
  ): Promise<void> {
    if (!this.hostLifecycleObserver?.onHostProvisionFailed) return;
    await this.bestEffortCleanup(() =>
      this.hostLifecycleObserver!.onHostProvisionFailed!(this.cloneHost(host), info, cloudWorkspaceId),
    );
  }

  private async notifyHostUpdated(host: ContainerHostRecord, cloudWorkspaceId?: string): Promise<void> {
    if (!this.hostLifecycleObserver?.onHostUpdated) return;
    await this.bestEffortCleanup(() =>
      this.hostLifecycleObserver!.onHostUpdated!(this.cloneHost(host), cloudWorkspaceId),
    );
  }

  private async notifyHostDestroyed(hostKey: string, cloudWorkspaceId?: string): Promise<void> {
    if (!this.hostLifecycleObserver?.onHostDestroyed) return;
    await this.bestEffortCleanup(() =>
      this.hostLifecycleObserver!.onHostDestroyed!(hostKey, cloudWorkspaceId),
    );
  }

  private async checkHostHealth(host: ContainerHostRecord): Promise<boolean> {
    try {
      const client = this.getDockerClient(host);
      return await client.ping();
    } catch {
      return false;
    }
  }

  private findHostRecord(hostKey: string, cloudWorkspaceId?: string): ContainerHostRecord | undefined {
    const trimmedKey = hostKey?.trim();
    if (!trimmedKey) return undefined;
    const requestedWs = cloudWorkspaceId?.trim();
    if (requestedWs) {
      return this.hosts.get(hostStorageKey(trimmedKey, requestedWs));
    }
    const defaultHost = this.hosts.get(hostStorageKey(trimmedKey, undefined));
    if (defaultHost) return defaultHost;
    // Fallback for legacy callers without cloudWorkspaceId ONLY when uniquely unambiguous
    const matches = [...this.hosts.values()].filter((h) => h.hostKey === trimmedKey);
    return matches.length === 1 ? matches[0] : undefined;
  }

  private requireHost(hostKey: string, cloudWorkspaceId?: string): ContainerHostRecord {
    const host = this.findHostRecord(hostKey, cloudWorkspaceId);
    if (!host) {
      throw new Error(`Container host "${hostKey}" not found in pool "${this.config.poolId}".`);
    }
    return host;
  }

  private countByState(state: ContainerHostRecord['state'], cloudWorkspaceId?: string): number {
    let count = 0;
    for (const host of this.hosts.values()) {
      if (host.state === state && this.matchesWorkspace(host, cloudWorkspaceId)) count += 1;
    }
    return count;
  }

  private countActiveHosts(cloudWorkspaceId?: string): number {
    let count = 0;
    for (const host of this.hosts.values()) {
      if (host.state !== 'destroyed' && this.matchesWorkspace(host, cloudWorkspaceId)) count += 1;
    }
    return count;
  }

  private nextHostKey(prefix: string, cloudWorkspaceId?: string): string {
    let candidate = '';
    do {
      this.hostSequence += 1;
      candidate = `${this.config.poolId}-${prefix}-${String(this.hostSequence).padStart(3, '0')}`;
    } while (
      this.hosts.has(hostStorageKey(candidate, cloudWorkspaceId)) ||
      this.reservedHostKeys.has(hostStorageKey(candidate, cloudWorkspaceId))
    );
    return candidate;
  }

  private cloneHost(host: ContainerHostRecord): ContainerHostRecord {
    return {
      ...host,
      activeSingleContainerIds: [...host.activeSingleContainerIds],
      allocatedProxyPorts: { ...(host.allocatedProxyPorts ?? {}) },
      allocatedTcpForwardPorts: { ...(host.allocatedTcpForwardPorts ?? {}) },
      attachedZonePorts: { ...host.attachedZonePorts },
    };
  }

  private async ignoreOnlyNotFound(fn: () => Promise<unknown>): Promise<void> {
    try {
      await fn();
    } catch (error) {
      if (!isNotFoundError(error)) {
        throw error;
      }
    }
  }

  private async bestEffortCleanup(fn: () => Promise<unknown>): Promise<void> {
    try {
      await fn();
    } catch {
      // Best-effort cleanup during failure rollback so original error is preserved.
    }
  }
}
