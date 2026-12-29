import { Injectable, Logger, OnApplicationBootstrap, Optional } from '@nestjs/common';
import { Prisma } from '@aliyun-cyber-range/database/generated/client';

import type { OpenStackContainerCleanupHook } from '../admin/resource-alert-reclaimer';
import { createOpenStackClient } from '../admin/openstack-account-client';
import { resolveContainerLeaseQuota } from '../admin/openstack-billing-estimator';
import { PlatformPortMappingService } from '../admin/platform-port-mapping.service';
import { getCurrentCloudWorkspaceScope, runInSystemCloudWorkspaceScope } from '../auth/cloud-workspace-scope';
import { PrismaService } from '../database/prisma.service';
import { ContainerHostPoolService } from './container-host-pool.service';
import type {
  AttachedZoneHostInterface,
  ContainerHostRecord,
  ManagedContainerDeployment,
  PlannedSingleContainerExternalAccess,
} from './container-runtime.types';

export type PersistedContainerHostNode = {
  id: string;
  cloudWorkspaceId: string;
  hostKey: string;
  poolId: string;
  novaServerId: string;
  managementPortId: string | null;
  managementIp: string;
  managementFloatingIp: string | null;
  dockerEndpoint: string | null;
  availabilityZone: string | null;
  role: string;
  usernsRemapEnabled: boolean;
  state: string;
  attachedPortIds: string[];
  leasedRangeInstanceId: string | null;
  leasedSingleInstanceId: string | null;
  healthy: boolean;
  lastHeartbeatAt: Date | null;
  lastUsedAt: Date;
  createdAt: Date;
  updatedAt: Date;
};

export type PersistedContainerHostLease = {
  id: string;
  cloudWorkspaceId: string;
  hostPoolNodeId: string | null;
  hostKey: string;
  leaseKind: string;
  instanceId: string;
  ownerUserId: string | null;
  ownerUsername?: string;
  storageQuotaGb?: number;
  deploymentDetails: Record<string, unknown>;
  reservedPortIds: string[];
  externalAccess: Record<string, unknown>;
  billingStartAt: Date;
  billingEndAt: Date | null;
  status: string;
  releasedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
};

const asObj = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};

const readNonEmpty = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');

const singleLeaseKind = (mode: ManagedContainerDeployment['deploymentMode']): 'single_isolated' | 'single_dedicated_fallback' =>
  mode === 'single_dedicated_fallback' ? 'single_dedicated_fallback' : 'single_isolated';

function normalizeLeaseRow<T extends { deploymentDetails: unknown; externalAccess: unknown }>(row: T) {
  return { ...row, deploymentDetails: asObj(row.deploymentDetails), externalAccess: asObj(row.externalAccess) };
}

function buildSingleDeploymentDetails(
  container: ManagedContainerDeployment,
  ownerUsername?: string,
  stateHistory?: Array<{ state: string; at: string }>,
): Record<string, unknown> {
  const storageQuotaGb = container.spec.storageQuotaGb ?? container.spec.diskQuotaGb ?? 10;
  return {
    containerId: container.containerId,
    displayName: container.spec.name,
    containerName: container.containerName,
    nodeKey: container.nodeKey,
    zoneKey: container.zoneKey,
    dockerNetworkName: container.dockerNetworkName,
    dockerNetworkId: container.dockerNetworkId,
    image: container.spec.image,
    cpuLimit: container.spec.cpuLimit ?? 1,
    memoryLimitMb: container.spec.memoryLimitMb ?? 512,
    storageQuotaGb,
    ...(ownerUsername ? { ownerUsername } : {}),
    allocatedProxyPort: container.allocatedProxyPort ?? null,
    allocatedTcpForwardPort: container.allocatedTcpForwardPort ?? null,
    status: container.status,
    ...(stateHistory ? { stateHistory } : {}),
  };
}

@Injectable()
export class ContainerHostPoolPersistenceService implements OpenStackContainerCleanupHook, OnApplicationBootstrap {
  private readonly logger = new Logger(ContainerHostPoolPersistenceService.name);

  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly poolService?: ContainerHostPoolService,
    @Optional() private readonly portMappings?: PlatformPortMappingService,
  ) {
    if (this.poolService && typeof this.poolService.setHostLifecycleObserver === 'function') {
      this.poolService.setHostLifecycleObserver({
        onHostProvisioning: (host, wsId) =>
          this.withObserverScope(wsId, (id) =>
            this.upsertHostNode(id, host, { stateOverride: 'provisioning', roleOverride: host.role ?? host.state }),
          ),
        onHostReady: (host, wsId) =>
          this.withObserverScope(wsId, (id) =>
            this.upsertHostNode(id, host, { stateOverride: 'ready', roleOverride: host.role ?? host.state }),
          ),
        onHostProvisionFailed: (host, info, wsId) =>
          this.withObserverScope(wsId, async (id) => {
            if (info.cleanedUp) await this.markHostDestroyed(id, host.hostKey);
            else await this.upsertHostNode(id, { ...host, healthy: false }, { stateOverride: 'failed', roleOverride: host.role ?? host.state });
          }),
        onHostUpdated: (host, wsId) =>
          this.withObserverScope(wsId, (id) =>
            this.upsertHostNode(id, host, {
              stateOverride: host.state === 'destroyed' ? 'destroyed' : 'ready',
              roleOverride: host.role ?? host.state,
            }),
          ),
        onHostDestroyed: (hostKey, wsId) => this.withObserverScope(wsId, (id) => this.markHostDestroyed(id, hostKey)),
      });
    }
  }

  onApplicationBootstrap(): void {
    if (process.env.NODE_ENV === 'test' || !this.poolService || typeof this.prisma?.containerHostPoolNode?.findMany !== 'function') {
      return;
    }
    void runInSystemCloudWorkspaceScope(async () => {
      const hostRows = await this.prisma.containerHostPoolNode.findMany({
        where: { state: { not: 'destroyed' } },
        orderBy: [{ createdAt: 'asc' }],
      });
      this.hydrateHostRows(hostRows);
      await this.hydrateActiveLeasesIntoPool();
    }).catch((err) => {
      this.logger.warn(`Startup container host/lease hydration skipped: ${err instanceof Error ? err.message : String(err)}`);
    });
  }

  private async withObserverScope(explicitWorkspaceId: string | undefined, fn: (wsId: string) => Promise<unknown>): Promise<void> {
    const scope = getCurrentCloudWorkspaceScope();
    const wsId =
      explicitWorkspaceId?.trim() || (scope && !('system' in scope) && scope.cloudWorkspaceId ? scope.cloudWorkspaceId : null);
    if (!wsId) return;
    if (scope && ('system' in scope || scope.cloudWorkspaceId === wsId)) {
      await fn(wsId);
      return;
    }
    await runInSystemCloudWorkspaceScope(() => fn(wsId));
  }

  async upsertHostNode(
    cloudWorkspaceId: string,
    host: ContainerHostRecord,
    options?: { stateOverride?: string; roleOverride?: string },
  ): Promise<PersistedContainerHostNode> {
    const sharedFields = {
      poolId: host.poolId,
      novaServerId: host.instanceId,
      managementPortId: host.managementPortId || null,
      managementIp: host.managementIp,
      managementFloatingIp: host.managementFloatingIp ?? null,
      dockerEndpoint: host.dockerEndpoint,
      availabilityZone: host.availabilityZone,
      role: options?.roleOverride ?? host.role ?? host.state,
      usernsRemapEnabled: host.usernsRemapEnabled,
      state: options?.stateOverride ?? host.state,
      attachedPortIds: Object.values(host.attachedZonePorts ?? {}).map((z) => z.portId),
      attachedZonesJson: (host.attachedZonePorts ?? {}) as unknown as Prisma.InputJsonValue,
      allocatedPortsJson: {
        proxyPorts: host.allocatedProxyPorts ?? {},
        tcpForwardPorts: host.allocatedTcpForwardPorts ?? {},
        activeSingleContainerIds: host.activeSingleContainerIds ?? [],
        ...(host.registryPullHost ? { registryPullHost: host.registryPullHost } : {}),
        ...(host.registryProject ? { registryProject: host.registryProject } : {}),
      } as Prisma.InputJsonValue,
      leasedRangeInstanceId: host.leasedRangeInstanceId ?? null,
      leasedSingleInstanceId: host.leasedSingleInstanceId ?? null,
      healthy: host.healthy,
      lastHeartbeatAt: new Date(),
      lastUsedAt: new Date(host.lastUsedAt || Date.now()),
    };

    const row = await this.prisma.containerHostPoolNode.upsert({
      where: { cloudWorkspaceId_hostKey: { cloudWorkspaceId, hostKey: host.hostKey } },
      create: { cloudWorkspaceId, hostKey: host.hostKey, ...sharedFields },
      update: sharedFields,
    });
    return row as PersistedContainerHostNode;
  }

  async markHostDestroyed(cloudWorkspaceId: string, hostKey: string): Promise<void> {
    await this.prisma.containerHostPoolNode.updateMany({
      where: { cloudWorkspaceId, hostKey },
      data: {
        state: 'destroyed',
        healthy: false,
        attachedPortIds: [],
        leasedRangeInstanceId: null,
        leasedSingleInstanceId: null,
      },
    });
  }

  async listHostNodes(cloudWorkspaceId: string, poolId?: string): Promise<PersistedContainerHostNode[]> {
    const rows = await this.prisma.containerHostPoolNode.findMany({
      where: { cloudWorkspaceId, ...(poolId ? { poolId } : {}), state: { not: 'destroyed' } },
      orderBy: [{ createdAt: 'asc' }],
    });
    return rows as PersistedContainerHostNode[];
  }

  private mapPersistedStateToPoolState(persistedState: string, persistedRole: string): ContainerHostRecord['state'] {
    if (persistedState === 'ready') {
      if (['shared_single', 'leased_range', 'leased_dedicated_single', 'warm', 'draining'].includes(persistedRole)) {
        return persistedRole as ContainerHostRecord['state'];
      }
      return persistedRole === 'dedicated' ? 'leased_dedicated_single' : 'warm';
    }
    return (persistedState as ContainerHostRecord['state']) || 'warm';
  }

  private hydratePersistedRowIntoPool(row: {
    cloudWorkspaceId?: string | null;
    hostKey: string;
    novaServerId: string;
    poolId: string;
    managementPortId: string | null;
    managementIp: string;
    managementFloatingIp: string | null;
    dockerEndpoint: string | null;
    availabilityZone: string | null;
    role: string;
    state: string;
    usernsRemapEnabled: boolean;
    leasedRangeInstanceId: string | null;
    leasedSingleInstanceId: string | null;
    allocatedPortsJson?: unknown;
    attachedZonesJson?: unknown;
    createdAt: Date;
    lastUsedAt: Date;
    healthy: boolean;
  }): boolean {
    if (!this.poolService || !row.dockerEndpoint) return false;
    const rowWorkspaceId = row.cloudWorkspaceId?.trim() || undefined;
    if (this.poolService.getHost(row.hostKey, rowWorkspaceId)) return true;

    const allocated = asObj(row.allocatedPortsJson) as {
      proxyPorts?: Record<string, number>;
      tcpForwardPorts?: Record<string, number>;
      activeSingleContainerIds?: string[];
      registryPullHost?: string;
      registryProject?: string;
    };
    const registryPullHost = readNonEmpty(allocated.registryPullHost);
    const registryProject = readNonEmpty(allocated.registryProject);

    this.poolService.registerHost({
      hostKey: row.hostKey,
      instanceId: row.novaServerId,
      poolId: row.poolId,
      ...(row.cloudWorkspaceId ? { cloudWorkspaceId: row.cloudWorkspaceId } : {}),
      ...(registryPullHost ? { registryPullHost } : {}),
      ...(registryProject ? { registryProject } : {}),
      managementPortId: row.managementPortId ?? '',
      managementIp: row.managementIp,
      managementFloatingIp: row.managementFloatingIp ?? null,
      dockerEndpoint: row.dockerEndpoint,
      availabilityZone: row.availabilityZone ?? 'nova',
      role: row.role,
      state: this.mapPersistedStateToPoolState(row.state, row.role),
      usernsRemapEnabled: row.usernsRemapEnabled,
      leasedRangeInstanceId: row.leasedRangeInstanceId ?? null,
      leasedSingleInstanceId: row.leasedSingleInstanceId ?? null,
      activeSingleContainerIds: Array.isArray(allocated.activeSingleContainerIds) ? allocated.activeSingleContainerIds : [],
      allocatedProxyPorts: allocated.proxyPorts ?? {},
      allocatedTcpForwardPorts: allocated.tcpForwardPorts ?? {},
      attachedZonePorts: asObj(row.attachedZonesJson) as unknown as ContainerHostRecord['attachedZonePorts'],
      createdAt: row.createdAt.toISOString(),
      lastUsedAt: row.lastUsedAt.toISOString(),
      healthy: row.healthy,
    });
    return true;
  }

  private hydrateHostRows(
    rows: Array<Parameters<ContainerHostPoolPersistenceService['hydratePersistedRowIntoPool']>[0]>,
    fallbackWorkspaceId?: string,
  ): number {
    let hydrated = 0;
    for (const row of rows) {
      // Always reserve hostKey sequence for non-destroyed rows (including failed/provisioning) so restarts never collide.
      this.poolService?.reserveHostKey?.(row.hostKey, fallbackWorkspaceId ?? row.cloudWorkspaceId ?? undefined);
      if (row.state === 'provisioning' || row.state === 'failed' || !row.healthy || !row.dockerEndpoint) continue;
      if (this.hydratePersistedRowIntoPool(row)) hydrated += 1;
    }
    return hydrated;
  }

  async hydrateWorkspaceHostsIntoPool(cloudWorkspaceId: string, poolId?: string): Promise<number> {
    if (!this.poolService || typeof this.prisma.containerHostPoolNode?.findMany !== 'function') return 0;
    const rows = await this.prisma.containerHostPoolNode.findMany({
      where: { cloudWorkspaceId, ...(poolId ? { poolId } : {}), state: { not: 'destroyed' } },
      orderBy: [{ createdAt: 'asc' }],
    });
    const hydrated = this.hydrateHostRows(rows, cloudWorkspaceId);
    await this.hydrateActiveLeasesIntoPool(cloudWorkspaceId).catch(() => 0);
    return hydrated;
  }

  private buildDeploymentFromLeaseRow(lease: {
    instanceId: string;
    ownerUserId: string | null;
    hostKey: string;
    leaseKind: string;
    status: string;
    deploymentDetails: Record<string, unknown>;
    externalAccess?: Record<string, unknown>;
  }): ManagedContainerDeployment | null {
    const details = lease.deploymentDetails ?? {};
    const containerId = readNonEmpty(details.containerId);
    if (!containerId) return null;
    const nodeKey = readNonEmpty(details.nodeKey) || 'main';
    const zoneKey = readNonEmpty(details.zoneKey) || 'single';
    const image = readNonEmpty(details.image);
    const displayName = readNonEmpty(details.displayName) || nodeKey;
    const containerName = readNonEmpty(details.containerName) || `cr-${lease.instanceId}-${nodeKey}`;
    const dockerNetworkName = readNonEmpty(details.dockerNetworkName) || `cr-net-${lease.instanceId}`;
    const dockerNetworkId = readNonEmpty(details.dockerNetworkId) || dockerNetworkName;
    const ext = asObj(lease.externalAccess);
    const extContainerPort = typeof ext.containerPort === 'number' ? ext.containerPort : undefined;
    const extProtocol = ext.protocol === 'udp' ? ('udp' as const) : ('tcp' as const);
    const extMode = ext.mode;

    return {
      deploymentMode:
        lease.leaseKind === 'single_dedicated_fallback'
          ? 'single_dedicated_fallback'
          : lease.leaseKind === 'range_hybrid'
            ? 'range_hybrid'
            : 'single_isolated',
      instanceId: lease.instanceId,
      ownerId: lease.ownerUserId ?? 'platform',
      hostKey: lease.hostKey,
      nodeKey,
      zoneKey,
      containerId,
      containerName,
      dockerNetworkName,
      dockerNetworkId,
      ...(readNonEmpty(details.fixedIp) ? { fixedIp: readNonEmpty(details.fixedIp) } : {}),
      ...(typeof details.allocatedProxyPort === 'number' ? { allocatedProxyPort: details.allocatedProxyPort } : {}),
      ...(typeof details.allocatedTcpForwardPort === 'number' ? { allocatedTcpForwardPort: details.allocatedTcpForwardPort } : {}),
      spec: {
        nodeKey,
        name: displayName,
        image,
        zoneKey,
        fixedIp: typeof details.fixedIp === 'string' ? details.fixedIp : '',
        subnetCidr: typeof details.subnetCidr === 'string' ? details.subnetCidr : '172.30.0.0/24',
        ...(typeof details.cpuLimit === 'number' ? { cpuLimit: details.cpuLimit } : {}),
        ...(typeof details.memoryLimitMb === 'number' ? { memoryLimitMb: details.memoryLimitMb } : {}),
        ...(typeof details.storageQuotaGb === 'number' ? { storageQuotaGb: details.storageQuotaGb } : {}),
        ...(extContainerPort
          ? {
              ports: [{ containerPort: extContainerPort, protocol: extProtocol }],
              publicAccess: {
                mode: extMode === 'http_proxy' || extMode === 'tcp_port_forward' ? extMode : 'none',
                containerPort: extContainerPort,
                protocol: extProtocol,
              },
            }
          : {}),
      },
      status: lease.status === 'stopped' ? 'stopped' : 'running',
    };
  }

  private async hydrateLeaseRecordIntoPool(lease: {
    cloudWorkspaceId: string;
    hostKey: string;
    leaseKind: string;
    instanceId: string;
    ownerUserId: string | null;
    status: string;
    deploymentDetails: Record<string, unknown>;
    externalAccess: Record<string, unknown>;
  }): Promise<boolean> {
    if (!this.poolService || !lease.hostKey || lease.hostKey === 'pending') return false;
    if (!(await this.hydrateHostIntoPool(lease.hostKey, lease.cloudWorkspaceId))) return false;

    if (lease.leaseKind === 'range_hybrid') {
      if (typeof this.poolService.hydrateRangeLease !== 'function') return false;
      const details = lease.deploymentDetails ?? {};
      const host = this.poolService.getHost(lease.hostKey, lease.cloudWorkspaceId);
      const deployments: ManagedContainerDeployment[] = [];
      for (const item of Array.isArray(details.deployments) ? (details.deployments as Array<Record<string, unknown>>) : []) {
        const dep = this.buildDeploymentFromLeaseRow({
          instanceId: lease.instanceId,
          ownerUserId: lease.ownerUserId,
          hostKey: readNonEmpty(item.hostKey) || lease.hostKey,
          leaseKind: 'range_hybrid',
          status: typeof item.status === 'string' ? item.status : lease.status,
          deploymentDetails: item,
        });
        if (dep) deployments.push(dep);
      }

      const hostAttachedByZone = host?.attachedZonePorts ?? {};
      const attachedZones: AttachedZoneHostInterface[] = [];
      const seenPortIds = new Set<string>();
      for (const z of Array.isArray(details.attachedZones) ? (details.attachedZones as Array<Record<string, unknown>>) : []) {
        const zoneKey = typeof z.zoneKey === 'string' ? z.zoneKey : '';
        const portId = typeof z.portId === 'string' ? z.portId : '';
        if (!portId || seenPortIds.has(portId)) continue;
        seenPortIds.add(portId);
        attachedZones.push(
          (zoneKey ? hostAttachedByZone[zoneKey] : undefined) ?? {
            zoneKey: zoneKey || 'default',
            networkId: typeof z.networkId === 'string' ? z.networkId : '',
            subnetId: typeof z.subnetId === 'string' ? z.subnetId : '',
            portId,
            macAddress: typeof z.macAddress === 'string' ? z.macAddress : '',
            noFixedIp: true,
            portOwner: 'opentofu_range_state',
            linuxInterfaceName: typeof z.linuxInterfaceName === 'string' ? z.linuxInterfaceName : '',
            allowedAddressPairs: [],
            reservedContainerPortIds: [],
            dockerNetworkName: typeof z.dockerNetworkName === 'string' ? z.dockerNetworkName : '',
            ...(typeof z.dockerNetworkId === 'string' ? { dockerNetworkId: z.dockerNetworkId } : {}),
          },
        );
      }
      for (const fromHost of Object.values(hostAttachedByZone)) {
        if (fromHost?.portId && !seenPortIds.has(fromHost.portId)) {
          seenPortIds.add(fromHost.portId);
          attachedZones.push(fromHost);
        }
      }
      this.poolService.hydrateRangeLease({
        rangeInstanceId: lease.instanceId,
        cloudWorkspaceId: lease.cloudWorkspaceId,
        hostKey: lease.hostKey,
        attachedZones,
        deployments,
      });
      return true;
    }

    if (typeof this.poolService.hydrateSingleDeployment !== 'function') return false;
    const deployment = this.buildDeploymentFromLeaseRow(lease);
    if (!deployment) return false;
    this.poolService.hydrateSingleDeployment(deployment, lease.cloudWorkspaceId);
    return true;
  }

  async hydrateActiveLeasesIntoPool(cloudWorkspaceId?: string): Promise<number> {
    if (!this.poolService || typeof this.prisma.containerHostLease?.findMany !== 'function') return 0;
    const rows = await this.prisma.containerHostLease.findMany({
      where: { ...(cloudWorkspaceId ? { cloudWorkspaceId } : {}), status: { in: ['active', 'stopped'] } },
      orderBy: [{ createdAt: 'asc' }],
    });
    let hydrated = 0;
    for (const row of rows) {
      if (await this.hydrateLeaseRecordIntoPool(normalizeLeaseRow(row))) hydrated += 1;
    }
    return hydrated;
  }

  async hydrateLeaseIntoPool(cloudWorkspaceId: string, instanceId: string): Promise<boolean> {
    if (!this.poolService) return false;
    let rows: Array<Parameters<typeof normalizeLeaseRow>[0] & {
      cloudWorkspaceId: string;
      hostKey: string;
      leaseKind: string;
      instanceId: string;
      ownerUserId: string | null;
      status: string;
    }> = [];
    const where = { cloudWorkspaceId, instanceId, status: { in: ['active', 'stopped'] } };
    if (typeof this.prisma.containerHostLease?.findMany === 'function') {
      rows = await this.prisma.containerHostLease.findMany({ where, orderBy: [{ createdAt: 'asc' }] });
    } else if (typeof this.prisma.containerHostLease?.findFirst === 'function') {
      const one = await this.prisma.containerHostLease.findFirst({ where, orderBy: { createdAt: 'desc' } });
      if (one) rows = [one];
    }
    let hydratedAny = false;
    for (const row of rows) {
      if (await this.hydrateLeaseRecordIntoPool(normalizeLeaseRow(row))) hydratedAny = true;
    }
    return hydratedAny;
  }

  async hydrateHostIntoPool(hostKey: string, cloudWorkspaceId?: string): Promise<boolean> {
    if (!this.poolService) return false;
    const wsId = cloudWorkspaceId?.trim() || undefined;
    if (this.poolService.getHost(hostKey, wsId)) return true;
    const row = await this.prisma.containerHostPoolNode.findFirst({
      where: { hostKey, ...(wsId ? { cloudWorkspaceId: wsId } : {}), state: { not: 'destroyed' } },
      orderBy: { updatedAt: 'desc' },
    });
    return row ? this.hydratePersistedRowIntoPool(row) : false;
  }

  async recordLease(input: {
    cloudWorkspaceId: string;
    hostKey: string;
    leaseKind: 'single_isolated' | 'single_dedicated_fallback' | 'range_hybrid';
    instanceId: string;
    ownerUserId?: string | null;
    deploymentDetails: Record<string, unknown>;
    reservedPortIds?: string[];
    externalAccess?: PlannedSingleContainerExternalAccess | Record<string, unknown>;
    billingStartAt?: Date;
  }): Promise<PersistedContainerHostLease> {
    const hostNode = await this.prisma.containerHostPoolNode.findFirst({
      where: { cloudWorkspaceId: input.cloudWorkspaceId, hostKey: input.hostKey },
      select: { id: true },
    });
    const billingStartAt = input.billingStartAt ?? new Date();
    const enrichedDetails: Record<string, unknown> = {
      ...input.deploymentDetails,
      stateHistory: Array.isArray(input.deploymentDetails.stateHistory)
        ? input.deploymentDetails.stateHistory
        : [{ state: 'running', at: billingStartAt.toISOString() }],
    };

    const row = await this.prisma.containerHostLease.create({
      data: {
        cloudWorkspaceId: input.cloudWorkspaceId,
        hostPoolNodeId: hostNode?.id ?? null,
        hostKey: input.hostKey,
        leaseKind: input.leaseKind,
        instanceId: input.instanceId,
        ownerUserId: input.ownerUserId ?? null,
        deploymentDetails: enrichedDetails as Prisma.InputJsonValue,
        reservedPortIds: input.reservedPortIds ?? [],
        externalAccess: (input.externalAccess ?? {}) as Prisma.InputJsonValue,
        billingStartAt,
        status: 'active',
      },
    });

    await this.syncContainerBillingLedger(input.cloudWorkspaceId, {
      leaseId: row.id,
      instanceId: row.instanceId,
      ownerUserId: row.ownerUserId,
      hostKey: row.hostKey,
      leaseKind: row.leaseKind,
      deploymentDetails: enrichedDetails,
      billingStartAt: row.billingStartAt,
      billingEndAt: null,
      status: 'active',
      isNewLease: true,
    });
    return normalizeLeaseRow(row);
  }

  async updateLeaseStatus(
    cloudWorkspaceId: string,
    instanceId: string,
    status: 'creating' | 'active' | 'stopped' | 'releasing' | 'released' | 'failed',
    extra?: { deploymentDetails?: Record<string, unknown>; releasedAt?: Date; billingEndAt?: Date },
  ): Promise<void> {
    const now = extra?.releasedAt ?? extra?.billingEndAt ?? new Date();
    let matchingLeases: PersistedContainerHostLease[] = [];
    if (typeof this.prisma.containerHostLease?.findMany === 'function') {
      const rows = await this.prisma.containerHostLease.findMany({
        where: { cloudWorkspaceId, instanceId, status: { not: 'released' } },
        orderBy: { createdAt: 'desc' },
      });
      matchingLeases = rows.map(normalizeLeaseRow);
    } else {
      const single = await this.findActiveLeaseByInstanceId(cloudWorkspaceId, instanceId);
      if (single) matchingLeases = [single];
    }

    const existing = matchingLeases[0] ?? null;
    const mergedDetails: Record<string, unknown> = { ...(existing?.deploymentDetails ?? {}), ...(extra?.deploymentDetails ?? {}) };
    const priorHistory = Array.isArray(mergedDetails.stateHistory)
      ? [...(mergedDetails.stateHistory as Array<{ state: string; at: string }>)]
      : [];
    const neverStarted =
      Boolean(existing) &&
      (existing!.hostKey === 'pending' ||
        mergedDetails.neverStarted === true ||
        ((existing!.status === 'creating' || existing!.status === 'failed') && priorHistory.length === 0));

    if (status === 'active' || status === 'stopped') {
      const nextState = status === 'stopped' ? 'stopped' : 'running';
      if (priorHistory[priorHistory.length - 1]?.state !== nextState) {
        priorHistory.push({ state: nextState, at: now.toISOString() });
      }
      mergedDetails.stateHistory = priorHistory;
    }

    let effectiveBillingEndAt = extra?.billingEndAt;
    if (status === 'released' && neverStarted && existing) {
      mergedDetails.neverStarted = true;
      effectiveBillingEndAt = existing.billingStartAt;
    }

    await this.prisma.containerHostLease.updateMany({
      where: { cloudWorkspaceId, instanceId, status: { not: 'released' } },
      data: {
        status,
        deploymentDetails: mergedDetails as Prisma.InputJsonValue,
        ...(extra?.releasedAt ? { releasedAt: extra.releasedAt } : {}),
        ...(effectiveBillingEndAt ? { billingEndAt: effectiveBillingEndAt } : {}),
      },
    });

    if (status === 'released' || status === 'failed') {
      if (existing?.id) {
        await this.portMappings?.releaseMappingsForResource(cloudWorkspaceId, 'single_container', existing.id).catch(() => undefined);
      }
      await this.portMappings?.releaseMappingsForResource(cloudWorkspaceId, 'single_container', instanceId).catch(() => undefined);
    }

    if (matchingLeases.length > 0 && !neverStarted && status !== 'creating' && status !== 'failed') {
      for (const leaseRow of matchingLeases) {
        await this.syncContainerBillingLedger(cloudWorkspaceId, {
          leaseId: leaseRow.id,
          instanceId: leaseRow.instanceId,
          ownerUserId: leaseRow.ownerUserId,
          hostKey: leaseRow.hostKey,
          leaseKind: leaseRow.leaseKind,
          deploymentDetails: {
            ...leaseRow.deploymentDetails,
            ...(extra?.deploymentDetails ?? {}),
            stateHistory: mergedDetails.stateHistory ?? leaseRow.deploymentDetails.stateHistory ?? [],
          },
          billingStartAt: leaseRow.billingStartAt,
          billingEndAt: effectiveBillingEndAt ?? (status === 'released' ? now : leaseRow.billingEndAt),
          status,
        });
      }
    }
  }

  private async resolveBillingRegionId(
    cloudWorkspaceId: string,
    rangeInstance: { singleInstanceConfig: unknown; resourceSummary: unknown } | null,
    workspace: { activeCloudAccountContextId: string | null } | null,
  ): Promise<string> {
    const fromInstance =
      readNonEmpty(asObj(rangeInstance?.singleInstanceConfig).regionId) ||
      readNonEmpty(asObj(asObj(rangeInstance?.resourceSummary).executionContext).regionId);
    if (fromInstance) return fromInstance;
    if (workspace?.activeCloudAccountContextId && typeof this.prisma.cloudAccountContext?.findUnique === 'function') {
      const active = await this.prisma.cloudAccountContext
        .findUnique({ where: { id: workspace.activeCloudAccountContextId }, select: { regionId: true } })
        .catch(() => null);
      if (readNonEmpty(active?.regionId)) return readNonEmpty(active?.regionId);
    }
    if (typeof this.prisma.cloudAccountContext?.findFirst === 'function') {
      const fallback = await this.prisma.cloudAccountContext
        .findFirst({
          where: { cloudWorkspaceId, provider: 'openstack', status: 'ready' },
          orderBy: [{ isActive: 'desc' }, { updatedAt: 'desc' }],
          select: { regionId: true },
        })
        .catch(() => null);
      if (readNonEmpty(fallback?.regionId)) return readNonEmpty(fallback?.regionId);
    }
    return 'RegionOne';
  }

  private async syncContainerBillingLedger(
    cloudWorkspaceId: string,
    lease: {
      leaseId: string; instanceId: string; ownerUserId: string | null; hostKey: string; leaseKind: string;
      deploymentDetails: Record<string, unknown>; billingStartAt: Date; billingEndAt: Date | null; status: string; isNewLease?: boolean;
    },
  ): Promise<void> {
    if (typeof this.prisma.billingLedgerResource?.findFirst !== 'function') return;
    try {
      const [workspace, rangeInstance] = await Promise.all([
        typeof this.prisma.cloudWorkspace?.findUnique === 'function'
          ? this.prisma.cloudWorkspace.findUnique({ where: { id: cloudWorkspaceId }, select: { accountUid: true, activeCloudAccountContextId: true } })
          : null,
        typeof this.prisma.rangeInstance?.findUnique === 'function'
          ? this.prisma.rangeInstance.findUnique({ where: { id: lease.instanceId }, select: { id: true, singleInstanceBatchId: true, singleInstanceConfig: true, resourceSummary: true } }).catch(() => null)
          : null,
      ]);
      const createJob =
        rangeInstance && typeof this.prisma.provisionJob?.findFirst === 'function'
          ? await this.prisma.provisionJob.findFirst({ where: { rangeInstanceId: rangeInstance.id, jobType: { in: ['create', 'retry'] } }, orderBy: { createdAt: 'desc' }, select: { id: true } }).catch(() => null)
          : null;

      const regionId = await this.resolveBillingRegionId(cloudWorkspaceId, rangeInstance, workspace);
      const resolvedRangeInstanceId = rangeInstance?.id ?? (lease.leaseKind === 'range_hybrid' ? lease.instanceId : null);
      const resolvedSingleInstanceBatchId = rangeInstance?.singleInstanceBatchId ?? null;
      const resolvedSourceProvisionJobId = createJob?.id ?? null;
      const ledgerResourceId = `container:${lease.leaseId}`;
      const quota = resolveContainerLeaseQuota(lease.deploymentDetails);
      const tagsSnapshot = {
        PlatformResourceType: 'container_instance',
        ContainerLeaseId: lease.leaseId,
        ContainerHostKey: lease.hostKey,
        ContainerLeaseKind: lease.leaseKind,
        ContainerCpuLimit: quota.cpuLimit,
        ContainerMemoryGb: Number((quota.memoryLimitMb / 1024).toFixed(4)),
        ContainerStateHistory: lease.deploymentDetails.stateHistory ?? [],
        ContainerStatus: lease.status,
      } as Prisma.InputJsonValue;

      const findLedger = (cloudResourceId: string) =>
        this.prisma.billingLedgerResource.findFirst({
          where: { cloudWorkspaceId, cloudProvider: 'openstack', cloudResourceType: 'container_instance', cloudResourceId },
          select: { id: true },
        });
      const existing =
        (await findLedger(ledgerResourceId)) ??
        (!lease.isNewLease && lease.leaseKind !== 'range_hybrid' ? await findLedger(`container:${lease.instanceId}`) : null);

      if (existing) {
        await this.prisma.billingLedgerResource.update({
          where: { id: existing.id },
          data: {
            regionId, tagsSnapshot,
            ...(resolvedRangeInstanceId ? { rangeInstanceId: resolvedRangeInstanceId } : {}),
            ...(resolvedSingleInstanceBatchId ? { singleInstanceBatchId: resolvedSingleInstanceBatchId } : {}),
            ...(resolvedSourceProvisionJobId ? { sourceProvisionJobId: resolvedSourceProvisionJobId } : {}),
            ...(lease.isNewLease ? { billingStartAt: lease.billingStartAt, releasedAt: null } : lease.billingEndAt ? { releasedAt: lease.billingEndAt } : {}),
          },
        });
      } else if (workspace?.accountUid) {
        await this.prisma.billingLedgerResource.create({
          data: {
            cloudWorkspaceId, cloudProvider: 'openstack', cloudAccountUid: workspace.accountUid, regionId,
            cloudResourceId: ledgerResourceId, cloudResourceType: 'container_instance',
            billingScope: lease.ownerUserId ? 'user' : 'platform', ownerUserId: lease.ownerUserId,
            rangeInstanceId: resolvedRangeInstanceId, singleInstanceBatchId: resolvedSingleInstanceBatchId,
            sourceProvisionJobId: resolvedSourceProvisionJobId, billingStartAt: lease.billingStartAt,
            releasedAt: lease.billingEndAt, tagsSnapshot,
          },
        });
      }
    } catch {
      // Best-effort ledger sync; BillingSyncService also aggregates leases directly.
    }
  }

  async findActiveLeaseByInstanceIdAnyWorkspace(instanceId: string): Promise<PersistedContainerHostLease | null> {
    const row = await this.prisma.containerHostLease.findFirst({
      where: { instanceId, status: { not: 'released' } },
      orderBy: { createdAt: 'desc' },
    });
    return row ? normalizeLeaseRow(row) : null;
  }

  async listLeasesForBilling(cloudWorkspaceId: string): Promise<PersistedContainerHostLease[]> {
    const all = await this.listLeases(cloudWorkspaceId, { includeReleased: true });
    return all.filter(
      (lease) =>
        lease.status !== 'creating' &&
        lease.status !== 'failed' &&
        lease.hostKey !== 'pending' &&
        lease.deploymentDetails?.neverStarted !== true,
    );
  }

  async findActiveLeaseByInstanceId(
    cloudWorkspaceId: string,
    instanceId: string,
    hostKey?: string,
  ): Promise<PersistedContainerHostLease | null> {
    const row = await this.prisma.containerHostLease.findFirst({
      where: {
        cloudWorkspaceId,
        instanceId,
        ...(hostKey?.trim() ? { hostKey: hostKey.trim() } : {}),
        status: { not: 'released' },
      },
      orderBy: { createdAt: 'desc' },
    });
    return row ? normalizeLeaseRow(row) : null;
  }

  async listLeases(
    cloudWorkspaceId: string,
    filter: { ownerUserId?: string; includeReleased?: boolean } = {},
  ): Promise<PersistedContainerHostLease[]> {
    const rows = await this.prisma.containerHostLease.findMany({
      where: {
        cloudWorkspaceId,
        ...(filter.ownerUserId ? { ownerUserId: filter.ownerUserId } : {}),
        ...(filter.includeReleased ? {} : { status: { not: 'released' } }),
      },
      orderBy: { createdAt: 'desc' },
    });
    const ownerIds = [...new Set(rows.map((r) => r.ownerUserId?.trim()).filter((id): id is string => Boolean(id)))];
    const usernames = new Map<string, string>();
    if (ownerIds.length > 0 && typeof this.prisma.platformUser?.findMany === 'function') {
      const users = await runInSystemCloudWorkspaceScope(() =>
        this.prisma.platformUser.findMany({
          where: { id: { in: ownerIds }, OR: [{ cloudWorkspaceId }, { isPlatformManager: true, cloudWorkspaceId: null }] },
          select: { id: true, username: true },
        }),
      );
      for (const u of users) {
        if (u?.id && readNonEmpty(u.username)) usernames.set(u.id, u.username.trim());
      }
    }
    return rows.map((row) => {
      const normalized = normalizeLeaseRow(row);
      const details = normalized.deploymentDetails;
      const fallbackUser = readNonEmpty(details.ownerUsername);
      const rawQuota = details.storageQuotaGb ?? details.diskQuotaGb;
      const numericQuota = typeof rawQuota === 'number' ? rawQuota : typeof rawQuota === 'string' ? Number(rawQuota) : Number.NaN;
      return {
        ...normalized,
        ownerUsername: (row.ownerUserId ? usernames.get(row.ownerUserId) : undefined) || (fallbackUser && fallbackUser !== '未记录' ? fallbackUser : '未记录'),
        storageQuotaGb: Number.isFinite(numericQuota) && numericQuota > 0 ? numericQuota : 10,
      };
    });
  }

  async createPendingSingleLease(input: {
    cloudWorkspaceId: string;
    instanceId: string;
    leaseKind: 'single_isolated' | 'single_dedicated_fallback';
    ownerUserId?: string | null;
    ownerUsername?: string;
    displayName: string;
    image: string;
    nodeKey: string;
    zoneKey: string;
    cpuLimit: number;
    memoryLimitMb: number;
    storageQuotaGb: number;
    externalAccess?: Record<string, unknown>;
  }): Promise<PersistedContainerHostLease> {
    const now = new Date();
    const deploymentDetails: Record<string, unknown> = {
      displayName: input.displayName,
      image: input.image,
      nodeKey: input.nodeKey,
      zoneKey: input.zoneKey,
      cpuLimit: input.cpuLimit,
      memoryLimitMb: input.memoryLimitMb,
      storageQuotaGb: input.storageQuotaGb,
      ...(input.ownerUsername ? { ownerUsername: input.ownerUsername } : {}),
      status: 'creating',
    };
    const row = await this.prisma.containerHostLease.create({
      data: {
        cloudWorkspaceId: input.cloudWorkspaceId,
        hostPoolNodeId: null,
        hostKey: 'pending',
        leaseKind: input.leaseKind,
        instanceId: input.instanceId,
        ownerUserId: input.ownerUserId ?? null,
        deploymentDetails: deploymentDetails as Prisma.InputJsonValue,
        reservedPortIds: [],
        externalAccess: (input.externalAccess ?? { mode: 'none' }) as Prisma.InputJsonValue,
        billingStartAt: now,
        status: 'creating',
      },
    });
    return {
      ...normalizeLeaseRow(row),
      ownerUsername: input.ownerUsername?.trim() || '未记录',
      storageQuotaGb: input.storageQuotaGb,
      deploymentDetails,
    };
  }

  async completePendingSingleLease(input: {
    cloudWorkspaceId: string;
    leaseId: string;
    host: ContainerHostRecord | undefined;
    container: ManagedContainerDeployment;
    externalAccess: PlannedSingleContainerExternalAccess;
    ownerUsername?: string;
  }): Promise<{ updated: boolean }> {
    const hostNode = await this.prisma.containerHostPoolNode.findFirst({
      where: { cloudWorkspaceId: input.cloudWorkspaceId, hostKey: input.container.hostKey },
      select: { id: true },
    });
    const now = new Date();
    const leaseKind = singleLeaseKind(input.container.deploymentMode);
    const deploymentDetails = buildSingleDeploymentDetails(input.container, input.ownerUsername, [{ state: 'running', at: now.toISOString() }]);

    // P1-3: Transition creating -> active FIRST before upserting host state or billing.
    const result = await this.prisma.containerHostLease.updateMany({
      where: { id: input.leaseId, cloudWorkspaceId: input.cloudWorkspaceId, status: 'creating' },
      data: {
        hostPoolNodeId: hostNode?.id ?? null,
        hostKey: input.container.hostKey,
        leaseKind,
        deploymentDetails: deploymentDetails as Prisma.InputJsonValue,
        externalAccess: (input.externalAccess ?? {}) as Prisma.InputJsonValue,
        billingStartAt: now,
        status: 'active',
      },
    });
    if (result.count > 0) {
      const latestHost = this.poolService?.getHost?.(input.container.hostKey, input.cloudWorkspaceId) ?? input.host;
      if (latestHost && latestHost.state !== 'destroyed') {
        await this.upsertHostNode(input.cloudWorkspaceId, latestHost, { stateOverride: 'ready', roleOverride: latestHost.role ?? latestHost.state });
      }
      await this.syncContainerBillingLedger(input.cloudWorkspaceId, {
        leaseId: input.leaseId,
        instanceId: input.container.instanceId,
        ownerUserId: input.container.ownerId ?? null,
        hostKey: input.container.hostKey,
        leaseKind,
        deploymentDetails,
        billingStartAt: now,
        billingEndAt: null,
        status: 'active',
        isNewLease: true,
      });
    }
    return { updated: result.count > 0 };
  }

  async failPendingSingleLease(input: {
    cloudWorkspaceId: string;
    leaseId: string;
    instanceId: string;
    errorMessage: string;
    lastError?: string;
  }): Promise<void> {
    const now = new Date();
    const existing = await this.findActiveLeaseByInstanceId(input.cloudWorkspaceId, input.instanceId);
    await this.prisma.containerHostLease.updateMany({
      where: { id: input.leaseId, cloudWorkspaceId: input.cloudWorkspaceId, status: { not: 'released' } },
      data: {
        status: 'failed',
        billingEndAt: now,
        deploymentDetails: {
          ...(existing?.deploymentDetails ?? {}),
          status: 'failed',
          errorMessage: input.errorMessage,
          lastError: input.lastError ?? input.errorMessage,
          failedAt: now.toISOString(),
        } as Prisma.InputJsonValue,
      },
    });
    await this.portMappings?.releaseMappingsForResource(input.cloudWorkspaceId, 'single_container', input.leaseId).catch(() => undefined);
  }

  async recordSingleDeployment(
    cloudWorkspaceId: string,
    host: ContainerHostRecord | undefined,
    container: ManagedContainerDeployment,
    externalAccess: PlannedSingleContainerExternalAccess,
  ): Promise<PersistedContainerHostLease> {
    if (host) {
      await this.upsertHostNode(cloudWorkspaceId, host, { stateOverride: 'ready', roleOverride: host.role ?? host.state });
    }
    return this.recordLease({
      cloudWorkspaceId,
      hostKey: container.hostKey,
      leaseKind: singleLeaseKind(container.deploymentMode),
      instanceId: container.instanceId,
      ownerUserId: container.ownerId,
      deploymentDetails: buildSingleDeploymentDetails(container),
      externalAccess,
    });
  }

  /** Step 0 cleanup hook for ResourceAlertReclaimer: releases containers & hotplug NICs before Neutron/OpenTofu destroy. */
  async cleanupRangeContainers(input: {
    rangeInstanceId: string;
    cloudWorkspaceId: string;
    account: Parameters<typeof createOpenStackClient>[0];
    preserveVmPortMappings?: boolean;
    resources: Array<{
      type: string;
      id: string;
      containerPortKind: string | null;
      containerHostPoolId: string | null;
      attachedInstanceId: string | null;
    }>;
  }): Promise<Record<string, unknown>> {
    const releasedViaPool = { attempted: false, released: false, error: null as string | null };
    if (this.poolService) {
      releasedViaPool.attempted = true;
      try {
        const hasInMemory = (this.poolService.listRangeDeployments?.(input.rangeInstanceId)?.length ?? 0) > 0;
        if (!hasInMemory) await this.hydrateLeaseIntoPool(input.cloudWorkspaceId, input.rangeInstanceId).catch(() => false);
        await this.poolService.destroyRangeContainers(input.rangeInstanceId);
        releasedViaPool.released = true;
      } catch (error) {
        releasedViaPool.error = error instanceof Error ? error.message : String(error);
        this.logger.warn(`ContainerHostPoolService.destroyRangeContainers(${input.rangeInstanceId}) returned warning: ${releasedViaPool.error}`);
      }
    }

    const persistedLeasedNodes =
      typeof this.prisma.containerHostPoolNode?.findMany === 'function'
        ? await this.prisma.containerHostPoolNode
            .findMany({ where: { cloudWorkspaceId: input.cloudWorkspaceId, leasedRangeInstanceId: input.rangeInstanceId, state: { not: 'destroyed' } } })
            .catch(() => [])
        : [];

    const detachTargets = new Map<string, { serverId: string; portId: string }>();
    const addDetach = (serverId: string, portId: string) => {
      if (serverId && portId) detachTargets.set(`${serverId}:${portId}`, { serverId, portId });
    };
    for (const res of input.resources) {
      const isRangePort =
        (res.type === 'eni' && res.containerPortKind === 'hotplug') ||
        (res.type === 'openstack_port' && res.containerPortKind === 'container_host_port');
      if (isRangePort && res.attachedInstanceId) addDetach(res.attachedInstanceId, res.id);
    }
    if (!releasedViaPool.released) {
      for (const node of persistedLeasedNodes) {
        for (const portId of node.attachedPortIds ?? []) addDetach(node.novaServerId, portId);
        for (const zone of Object.values(asObj(node.attachedZonesJson))) {
          const portId = readNonEmpty(asObj(zone).portId);
          if (portId) addDetach(node.novaServerId, portId);
        }
      }
    }

    const hotplugDetachedPortIds: string[] = [];
    const hostDestroyErrors: Array<{ hostKey: string; error: string }> = [];
    const destroyedHostKeys: string[] = [];
    const openStackClient = input.account.provider === 'openstack' ? createOpenStackClient(input.account) : null;

    if (detachTargets.size > 0 && openStackClient) {
      for (const target of detachTargets.values()) {
        await openStackClient
          .detachServerInterface(target.serverId, target.portId, { ignoreNotFound: true, regionId: input.account.defaultRegion })
          .catch(() => undefined);
        hotplugDetachedPortIds.push(target.portId);
      }
    }

    // Post-restart fallback: destroy any persisted leased host VMs when poolService could not destroy them.
    if (!releasedViaPool.released && persistedLeasedNodes.length > 0) {
      for (const node of persistedLeasedNodes) {
        try {
          let destroyedViaPool = false;
          if (this.poolService && typeof this.poolService.destroyHostByKey === 'function') {
            await this.hydrateHostIntoPool(node.hostKey, input.cloudWorkspaceId).catch(() => false);
            if (this.poolService.getHost?.(node.hostKey, input.cloudWorkspaceId)) {
              await this.poolService.destroyHostByKey(node.hostKey, input.cloudWorkspaceId);
              destroyedViaPool = true;
            }
          }
          if (!destroyedViaPool) {
            if (!openStackClient) {
              throw new Error(`Unable to destroy leased container host "${node.hostKey}": pool host missing and no OpenStack client.`);
            }
            await openStackClient.deleteServer(node.novaServerId, { ignoreNotFound: true, regionId: input.account.defaultRegion });
            if (node.managementPortId) {
              await openStackClient
                .deletePort(node.managementPortId, { ignoreNotFound: true, regionId: input.account.defaultRegion })
                .catch(() => undefined);
            }
          }
          destroyedHostKeys.push(node.hostKey);
          await this.markHostDestroyed(input.cloudWorkspaceId, node.hostKey);
        } catch (err) {
          hostDestroyErrors.push({ hostKey: node.hostKey, error: err instanceof Error ? err.message : String(err) });
          // NEVER return a tainted leased host back to the warm pool on destroy failure!
          await this.prisma.containerHostPoolNode.updateMany({
            where: { cloudWorkspaceId: input.cloudWorkspaceId, hostKey: node.hostKey },
            data: { state: 'draining', healthy: false },
          });
        }
      }
    }

    if (hostDestroyErrors.length > 0) {
      throw new Error(
        `Failed to destroy leased range container host(s) for ${input.rangeInstanceId}; marked draining and kept out of warm pool: ${hostDestroyErrors
          .map((e) => `${e.hostKey} (${e.error})`)
          .join(', ')}`,
      );
    }

    const now = new Date();
    await this.updateLeaseStatus(input.cloudWorkspaceId, input.rangeInstanceId, 'released', { releasedAt: now, billingEndAt: now });
    if (input.preserveVmPortMappings === true) {
      await this.portMappings?.releaseMappingsForResource(input.cloudWorkspaceId, 'single_container', input.rangeInstanceId).catch(() => undefined);
    } else {
      await this.portMappings?.releaseAllMappingsForResourceId(input.cloudWorkspaceId, input.rangeInstanceId).catch(() => undefined);
    }
    if (releasedViaPool.released || persistedLeasedNodes.length === 0) {
      await this.prisma.containerHostPoolNode.updateMany({
        where: { cloudWorkspaceId: input.cloudWorkspaceId, leasedRangeInstanceId: input.rangeInstanceId },
        data: { leasedRangeInstanceId: null, state: 'destroyed', healthy: false, attachedPortIds: [] },
      });
    }

    return { rangeInstanceId: input.rangeInstanceId, releasedViaPool, hotplugDetachedPortIds, destroyedHostKeys };
  }
}
