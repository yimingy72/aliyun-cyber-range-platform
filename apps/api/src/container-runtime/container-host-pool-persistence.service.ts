import { Injectable, Logger, Optional } from '@nestjs/common';
import { Prisma } from '@aliyun-cyber-range/database/generated/client';

import type { OpenStackContainerCleanupHook } from '../admin/resource-alert-reclaimer';
import { createOpenStackClient } from '../admin/openstack-account-client';
import { PlatformPortMappingService } from '../admin/platform-port-mapping.service';
import {
  getCurrentCloudWorkspaceScope,
  runInSystemCloudWorkspaceScope,
} from '../auth/cloud-workspace-scope';
import { PrismaService } from '../database/prisma.service';
import { ContainerHostPoolService } from './container-host-pool.service';
import type {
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

@Injectable()
export class ContainerHostPoolPersistenceService implements OpenStackContainerCleanupHook {
  private readonly logger = new Logger(ContainerHostPoolPersistenceService.name);

  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly poolService?: ContainerHostPoolService,
    @Optional() private readonly portMappings?: PlatformPortMappingService,
  ) {
    if (this.poolService && typeof this.poolService.setHostLifecycleObserver === 'function') {
      this.poolService.setHostLifecycleObserver({
        onHostProvisioning: async (host, cloudWorkspaceId) => {
          const wsId = this.resolveObserverWorkspaceId(cloudWorkspaceId);
          if (!wsId) return;
          await this.runInScopedPersistence(wsId, () =>
            this.upsertHostNode(wsId, host, {
              stateOverride: 'provisioning',
              roleOverride: host.role ?? host.state,
            }),
          );
        },
        onHostReady: async (host, cloudWorkspaceId) => {
          const wsId = this.resolveObserverWorkspaceId(cloudWorkspaceId);
          if (!wsId) return;
          await this.runInScopedPersistence(wsId, () =>
            this.upsertHostNode(wsId, host, {
              stateOverride: 'ready',
              roleOverride: host.role ?? host.state,
            }),
          );
        },
        onHostProvisionFailed: async (host, info, cloudWorkspaceId) => {
          const wsId = this.resolveObserverWorkspaceId(cloudWorkspaceId);
          if (!wsId) return;
          await this.runInScopedPersistence(wsId, async () => {
            if (info.cleanedUp) {
              await this.markHostDestroyed(wsId, host.hostKey);
            } else {
              await this.upsertHostNode(
                wsId,
                { ...host, healthy: false },
                { stateOverride: 'failed', roleOverride: host.role ?? host.state },
              );
            }
          });
        },
        onHostUpdated: async (host, cloudWorkspaceId) => {
          const wsId = this.resolveObserverWorkspaceId(cloudWorkspaceId);
          if (!wsId) return;
          await this.runInScopedPersistence(wsId, () =>
            this.upsertHostNode(wsId, host, {
              stateOverride: host.state === 'destroyed' ? 'destroyed' : 'ready',
              roleOverride: host.role ?? host.state,
            }),
          );
        },
        onHostDestroyed: async (hostKey, cloudWorkspaceId) => {
          const wsId = this.resolveObserverWorkspaceId(cloudWorkspaceId);
          if (!wsId) return;
          await this.runInScopedPersistence(wsId, () => this.markHostDestroyed(wsId, hostKey));
        },
      });
    }
  }

  private resolveObserverWorkspaceId(explicitWorkspaceId?: string): string | null {
    if (explicitWorkspaceId?.trim()) return explicitWorkspaceId.trim();
    const scope = getCurrentCloudWorkspaceScope();
    if (scope && !('system' in scope) && scope.cloudWorkspaceId) {
      return scope.cloudWorkspaceId;
    }
    return null;
  }

  private async runInScopedPersistence<T>(cloudWorkspaceId: string, fn: () => Promise<T>): Promise<T> {
    const scope = getCurrentCloudWorkspaceScope();
    if (scope && ('system' in scope || scope.cloudWorkspaceId === cloudWorkspaceId)) {
      return fn();
    }
    return runInSystemCloudWorkspaceScope(fn);
  }

  async upsertHostNode(
    cloudWorkspaceId: string,
    host: ContainerHostRecord,
    options?: { stateOverride?: string; roleOverride?: string },
  ): Promise<PersistedContainerHostNode> {
    const attachedPortIds = Object.values(host.attachedZonePorts ?? {}).map((z) => z.portId);
    const allocatedPortsJson = {
      proxyPorts: host.allocatedProxyPorts ?? {},
      tcpForwardPorts: host.allocatedTcpForwardPorts ?? {},
      activeSingleContainerIds: host.activeSingleContainerIds ?? [],
      ...(host.registryPullHost ? { registryPullHost: host.registryPullHost } : {}),
      ...(host.registryProject ? { registryProject: host.registryProject } : {}),
    } as Prisma.InputJsonValue;
    const resolvedRole = options?.roleOverride ?? host.role ?? host.state;
    const resolvedState = options?.stateOverride ?? host.state;

    const row = await this.prisma.containerHostPoolNode.upsert({
      where: {
        cloudWorkspaceId_hostKey: {
          cloudWorkspaceId,
          hostKey: host.hostKey,
        },
      },
      create: {
        cloudWorkspaceId,
        hostKey: host.hostKey,
        poolId: host.poolId,
        novaServerId: host.instanceId,
        managementPortId: host.managementPortId || null,
        managementIp: host.managementIp,
        managementFloatingIp: host.managementFloatingIp ?? null,
        dockerEndpoint: host.dockerEndpoint,
        availabilityZone: host.availabilityZone,
        role: resolvedRole,
        usernsRemapEnabled: host.usernsRemapEnabled,
        state: resolvedState,
        attachedPortIds,
        attachedZonesJson: (host.attachedZonePorts ?? {}) as unknown as Prisma.InputJsonValue,
        allocatedPortsJson,
        leasedRangeInstanceId: host.leasedRangeInstanceId ?? null,
        leasedSingleInstanceId: host.leasedSingleInstanceId ?? null,
        healthy: host.healthy,
        lastHeartbeatAt: new Date(),
        lastUsedAt: new Date(host.lastUsedAt || Date.now()),
      },
      update: {
        poolId: host.poolId,
        novaServerId: host.instanceId,
        managementPortId: host.managementPortId || null,
        managementIp: host.managementIp,
        managementFloatingIp: host.managementFloatingIp ?? null,
        dockerEndpoint: host.dockerEndpoint,
        availabilityZone: host.availabilityZone,
        role: resolvedRole,
        usernsRemapEnabled: host.usernsRemapEnabled,
        state: resolvedState,
        attachedPortIds,
        attachedZonesJson: (host.attachedZonePorts ?? {}) as unknown as Prisma.InputJsonValue,
        allocatedPortsJson,
        leasedRangeInstanceId: host.leasedRangeInstanceId ?? null,
        leasedSingleInstanceId: host.leasedSingleInstanceId ?? null,
        healthy: host.healthy,
        lastHeartbeatAt: new Date(),
        lastUsedAt: new Date(host.lastUsedAt || Date.now()),
      },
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

  async listHostNodes(
    cloudWorkspaceId: string,
    poolId?: string,
  ): Promise<PersistedContainerHostNode[]> {
    const rows = await this.prisma.containerHostPoolNode.findMany({
      where: {
        cloudWorkspaceId,
        ...(poolId ? { poolId } : {}),
        state: { not: 'destroyed' },
      },
      orderBy: [{ createdAt: 'asc' }],
    });
    return rows as PersistedContainerHostNode[];
  }

  private mapPersistedStateToPoolState(
    persistedState: string,
    persistedRole: string,
  ): ContainerHostRecord['state'] {
    if (persistedState === 'ready') {
      if (
        persistedRole === 'shared_single' ||
        persistedRole === 'leased_range' ||
        persistedRole === 'leased_dedicated_single' ||
        persistedRole === 'warm' ||
        persistedRole === 'draining'
      ) {
        return persistedRole;
      }
      if (persistedRole === 'dedicated') {
        return 'leased_dedicated_single';
      }
      return 'warm';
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
    const allocated = (row.allocatedPortsJson && typeof row.allocatedPortsJson === 'object'
      ? (row.allocatedPortsJson as Record<string, unknown>)
      : {}) as {
      proxyPorts?: Record<string, number>;
      tcpForwardPorts?: Record<string, number>;
      activeSingleContainerIds?: string[];
      registryPullHost?: string;
      registryProject?: string;
    };
    this.poolService.registerHost({
      hostKey: row.hostKey,
      instanceId: row.novaServerId,
      poolId: row.poolId,
      ...(row.cloudWorkspaceId ? { cloudWorkspaceId: row.cloudWorkspaceId } : {}),
      ...(typeof allocated.registryPullHost === 'string' && allocated.registryPullHost.trim()
        ? { registryPullHost: allocated.registryPullHost.trim() }
        : {}),
      ...(typeof allocated.registryProject === 'string' && allocated.registryProject.trim()
        ? { registryProject: allocated.registryProject.trim() }
        : {}),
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
      attachedZonePorts: (row.attachedZonesJson && typeof row.attachedZonesJson === 'object' && !Array.isArray(row.attachedZonesJson)
        ? (row.attachedZonesJson as unknown as ContainerHostRecord['attachedZonePorts'])
        : {}),
      createdAt: row.createdAt.toISOString(),
      lastUsedAt: row.lastUsedAt.toISOString(),
      healthy: row.healthy,
    });
    return true;
  }

  async hydrateWorkspaceHostsIntoPool(cloudWorkspaceId: string, poolId?: string): Promise<number> {
    if (!this.poolService || typeof this.prisma.containerHostPoolNode?.findMany !== 'function') return 0;
    const rows = await this.prisma.containerHostPoolNode.findMany({
      where: {
        cloudWorkspaceId,
        ...(poolId ? { poolId } : {}),
        state: { not: 'destroyed' },
      },
      orderBy: [{ createdAt: 'asc' }],
    });
    let hydrated = 0;
    for (const row of rows) {
      // Always reserve hostKey sequence for non-destroyed rows (including failed/provisioning) so restarts never overwrite uncleaned novaServerId rows.
      if (typeof this.poolService.reserveHostKey === 'function') {
        this.poolService.reserveHostKey(row.hostKey, cloudWorkspaceId);
      }
      if (row.state === 'provisioning' || row.state === 'failed' || !row.healthy || !row.dockerEndpoint) {
        continue;
      }
      if (this.hydratePersistedRowIntoPool(row)) {
        hydrated += 1;
      }
    }
    return hydrated;
  }

  async hydrateHostIntoPool(hostKey: string, cloudWorkspaceId?: string): Promise<boolean> {
    if (!this.poolService) return false;
    const wsId = cloudWorkspaceId?.trim() || undefined;
    if (this.poolService.getHost(hostKey, wsId)) return true;
    const row = await this.prisma.containerHostPoolNode.findFirst({
      where: {
        hostKey,
        ...(wsId ? { cloudWorkspaceId: wsId } : {}),
        state: { not: 'destroyed' },
      },
      orderBy: { updatedAt: 'desc' },
    });
    if (!row) return false;
    return this.hydratePersistedRowIntoPool(row);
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
      where: {
        cloudWorkspaceId: input.cloudWorkspaceId,
        hostKey: input.hostKey,
      },
      select: { id: true },
    });

    const billingStartAt = input.billingStartAt ?? new Date();
    const initialHistory = Array.isArray(input.deploymentDetails.stateHistory)
      ? input.deploymentDetails.stateHistory
      : [{ state: 'running', at: billingStartAt.toISOString() }];
    const enrichedDetails: Record<string, unknown> = {
      ...input.deploymentDetails,
      stateHistory: initialHistory,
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
      instanceId: row.instanceId,
      ownerUserId: row.ownerUserId,
      hostKey: row.hostKey,
      leaseKind: row.leaseKind,
      deploymentDetails: enrichedDetails,
      billingStartAt: row.billingStartAt,
      billingEndAt: null,
      status: 'active',
    });

    return {
      ...row,
      deploymentDetails: (row.deploymentDetails as Record<string, unknown>) ?? {},
      externalAccess: (row.externalAccess as Record<string, unknown>) ?? {},
    };
  }

  async updateLeaseStatus(
    cloudWorkspaceId: string,
    instanceId: string,
    status: 'creating' | 'active' | 'stopped' | 'releasing' | 'released' | 'failed',
    extra?: { deploymentDetails?: Record<string, unknown>; releasedAt?: Date; billingEndAt?: Date },
  ): Promise<void> {
    const now = extra?.releasedAt ?? extra?.billingEndAt ?? new Date();
    const existing = await this.findActiveLeaseByInstanceId(cloudWorkspaceId, instanceId);
    const mergedDetails: Record<string, unknown> = {
      ...(existing?.deploymentDetails ?? {}),
      ...(extra?.deploymentDetails ?? {}),
    };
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
      const last = priorHistory[priorHistory.length - 1];
      if (!last || last.state !== nextState) {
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
      where: {
        cloudWorkspaceId,
        instanceId,
        status: { not: 'released' },
      },
      data: {
        status,
        deploymentDetails: mergedDetails as Prisma.InputJsonValue,
        ...(extra?.releasedAt ? { releasedAt: extra.releasedAt } : {}),
        ...(effectiveBillingEndAt ? { billingEndAt: effectiveBillingEndAt } : {}),
      },
    });

    if (status === 'released' || status === 'failed') {
      if (existing?.id) {
        await this.portMappings
          ?.releaseMappingsForResource(cloudWorkspaceId, 'single_container', existing.id)
          .catch(() => undefined);
      }
      await this.portMappings
        ?.releaseMappingsForResource(cloudWorkspaceId, 'single_container', instanceId)
        .catch(() => undefined);
    }

    if (existing && !neverStarted && status !== 'creating' && status !== 'failed') {
      await this.syncContainerBillingLedger(cloudWorkspaceId, {
        instanceId: existing.instanceId,
        ownerUserId: existing.ownerUserId,
        hostKey: existing.hostKey,
        leaseKind: existing.leaseKind,
        deploymentDetails: mergedDetails,
        billingStartAt: existing.billingStartAt,
        billingEndAt: effectiveBillingEndAt ?? (status === 'released' ? now : existing.billingEndAt),
        status,
      });
    }
  }

  private async syncContainerBillingLedger(
    cloudWorkspaceId: string,
    lease: {
      instanceId: string;
      ownerUserId: string | null;
      hostKey: string;
      leaseKind: string;
      deploymentDetails: Record<string, unknown>;
      billingStartAt: Date;
      billingEndAt: Date | null;
      status: string;
    },
  ): Promise<void> {
    if (typeof this.prisma.billingLedgerResource?.findFirst !== 'function') return;
    try {
      const workspace =
        typeof this.prisma.cloudWorkspace?.findUnique === 'function'
          ? await this.prisma.cloudWorkspace.findUnique({
              where: { id: cloudWorkspaceId },
              select: { accountUid: true, activeCloudAccountContextId: true },
            })
          : null;
      const cloudAccountUid = workspace?.accountUid ?? null;
      const ledgerResourceId = `container:${lease.instanceId}`;
      const tagsSnapshot = {
        PlatformResourceType: 'container_instance',
        ContainerHostKey: lease.hostKey,
        ContainerLeaseKind: lease.leaseKind,
        ContainerCpuLimit: lease.deploymentDetails.cpuLimit ?? 1,
        ContainerMemoryGb:
          typeof lease.deploymentDetails.memoryLimitMb === 'number'
            ? Number((lease.deploymentDetails.memoryLimitMb / 1024).toFixed(4))
            : 0.5,
        ContainerStateHistory: lease.deploymentDetails.stateHistory ?? [],
        ContainerStatus: lease.status,
      } as Prisma.InputJsonValue;

      const existing = await this.prisma.billingLedgerResource.findFirst({
        where: {
          cloudWorkspaceId,
          cloudProvider: 'openstack',
          cloudResourceType: 'container_instance',
          cloudResourceId: ledgerResourceId,
        },
        select: { id: true },
      });

      if (existing) {
        await this.prisma.billingLedgerResource.update({
          where: { id: existing.id },
          data: {
            ...(lease.billingEndAt ? { releasedAt: lease.billingEndAt } : {}),
            tagsSnapshot,
          },
        });
      } else if (cloudAccountUid) {
        await this.prisma.billingLedgerResource.create({
          data: {
            cloudWorkspaceId,
            cloudProvider: 'openstack',
            cloudAccountUid,
            regionId: 'RegionOne',
            cloudResourceId: ledgerResourceId,
            cloudResourceType: 'container_instance',
            billingScope: lease.ownerUserId ? 'user' : 'platform',
            ownerUserId: lease.ownerUserId,
            billingStartAt: lease.billingStartAt,
            releasedAt: lease.billingEndAt,
            tagsSnapshot,
          },
        });
      }
    } catch {
      // Best-effort ledger sync; BillingSyncService also aggregates leases directly.
    }
  }

  async findActiveLeaseByInstanceIdAnyWorkspace(
    instanceId: string,
  ): Promise<PersistedContainerHostLease | null> {
    const row = await this.prisma.containerHostLease.findFirst({
      where: {
        instanceId,
        status: { not: 'released' },
      },
      orderBy: { createdAt: 'desc' },
    });
    if (!row) return null;
    return {
      ...row,
      deploymentDetails: (row.deploymentDetails as Record<string, unknown>) ?? {},
      externalAccess: (row.externalAccess as Record<string, unknown>) ?? {},
    };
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
    if (!row) return null;
    return {
      ...row,
      deploymentDetails: (row.deploymentDetails as Record<string, unknown>) ?? {},
      externalAccess: (row.externalAccess as Record<string, unknown>) ?? {},
    };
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
    const ownerIds = [...new Set(rows.map((row) => row.ownerUserId?.trim()).filter((id): id is string => Boolean(id)))];
    const usernames = new Map<string, string>();
    if (ownerIds.length > 0 && typeof this.prisma.platformUser?.findMany === 'function') {
      const users = await runInSystemCloudWorkspaceScope(() =>
        this.prisma.platformUser.findMany({
          where: {
            id: { in: ownerIds },
            OR: [{ cloudWorkspaceId }, { isPlatformManager: true, cloudWorkspaceId: null }],
          },
          select: { id: true, username: true },
        }),
      );
      for (const user of users) {
        if (user?.id && typeof user.username === 'string' && user.username.trim()) {
          usernames.set(user.id, user.username.trim());
        }
      }
    }
    return rows.map((row) => {
      const details = (row.deploymentDetails as Record<string, unknown>) ?? {};
      const resolvedUsername =
        (row.ownerUserId ? usernames.get(row.ownerUserId) : undefined) ||
        (typeof details.ownerUsername === 'string' && details.ownerUsername.trim() && details.ownerUsername.trim() !== '未记录'
          ? details.ownerUsername.trim()
          : undefined) ||
        '未记录';
      const rawStorageQuota = details.storageQuotaGb ?? details.diskQuotaGb;
      const parsedStorageQuota =
        typeof rawStorageQuota === 'number' && Number.isFinite(rawStorageQuota) && rawStorageQuota > 0
          ? rawStorageQuota
          : typeof rawStorageQuota === 'string' && Number.isFinite(Number(rawStorageQuota)) && Number(rawStorageQuota) > 0
            ? Number(rawStorageQuota)
            : 10;
      return {
        ...row,
        ownerUsername: resolvedUsername,
        storageQuotaGb: parsedStorageQuota,
        deploymentDetails: details,
        externalAccess: (row.externalAccess as Record<string, unknown>) ?? {},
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
      ...row,
      ownerUsername: input.ownerUsername?.trim() || '未记录',
      storageQuotaGb: input.storageQuotaGb,
      deploymentDetails,
      externalAccess: (row.externalAccess as Record<string, unknown>) ?? {},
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
      where: {
        cloudWorkspaceId: input.cloudWorkspaceId,
        hostKey: input.container.hostKey,
      },
      select: { id: true },
    });
    const now = new Date();
    const storageQuotaGb = input.container.spec.storageQuotaGb ?? input.container.spec.diskQuotaGb ?? 10;
    const leaseKind =
      input.container.deploymentMode === 'single_dedicated_fallback'
        ? 'single_dedicated_fallback'
        : 'single_isolated';
    const deploymentDetails: Record<string, unknown> = {
      containerId: input.container.containerId,
      displayName: input.container.spec.name,
      containerName: input.container.containerName,
      nodeKey: input.container.nodeKey,
      zoneKey: input.container.zoneKey,
      dockerNetworkName: input.container.dockerNetworkName,
      dockerNetworkId: input.container.dockerNetworkId,
      image: input.container.spec.image,
      cpuLimit: input.container.spec.cpuLimit ?? 1,
      memoryLimitMb: input.container.spec.memoryLimitMb ?? 512,
      storageQuotaGb,
      ...(input.ownerUsername ? { ownerUsername: input.ownerUsername } : {}),
      allocatedProxyPort: input.container.allocatedProxyPort ?? null,
      allocatedTcpForwardPort: input.container.allocatedTcpForwardPort ?? null,
      status: input.container.status,
      stateHistory: [{ state: 'running', at: now.toISOString() }],
    };

    // P1-3: Conditionally transition creating -> active FIRST before upserting host state or billing,
    // so a lease cancelled/destroyed mid-launch never resurrects a destroyed dedicated host as ready.
    const result = await this.prisma.containerHostLease.updateMany({
      where: {
        id: input.leaseId,
        cloudWorkspaceId: input.cloudWorkspaceId,
        status: 'creating',
      },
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
      const latestHost =
        this.poolService?.getHost?.(input.container.hostKey, input.cloudWorkspaceId) ?? input.host;
      if (latestHost && latestHost.state !== 'destroyed') {
        await this.upsertHostNode(input.cloudWorkspaceId, latestHost, {
          stateOverride: 'ready',
          roleOverride: latestHost.role ?? latestHost.state,
        });
      }
      await this.syncContainerBillingLedger(input.cloudWorkspaceId, {
        instanceId: input.container.instanceId,
        ownerUserId: input.container.ownerId ?? null,
        hostKey: input.container.hostKey,
        leaseKind,
        deploymentDetails,
        billingStartAt: now,
        billingEndAt: null,
        status: 'active',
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
    const mergedDetails: Record<string, unknown> = {
      ...(existing?.deploymentDetails ?? {}),
      status: 'failed',
      errorMessage: input.errorMessage,
      lastError: input.lastError ?? input.errorMessage,
      failedAt: now.toISOString(),
    };
    await this.prisma.containerHostLease.updateMany({
      where: {
        id: input.leaseId,
        cloudWorkspaceId: input.cloudWorkspaceId,
        status: { not: 'released' },
      },
      data: {
        status: 'failed',
        billingEndAt: now,
        deploymentDetails: mergedDetails as Prisma.InputJsonValue,
      },
    });
    await this.portMappings
      ?.releaseMappingsForResource(input.cloudWorkspaceId, 'single_container', input.leaseId)
      .catch(() => undefined);
  }

  async recordSingleDeployment(
    cloudWorkspaceId: string,
    host: ContainerHostRecord | undefined,
    container: ManagedContainerDeployment,
    externalAccess: PlannedSingleContainerExternalAccess,
  ): Promise<PersistedContainerHostLease> {
    if (host) {
      await this.upsertHostNode(cloudWorkspaceId, host, {
        stateOverride: 'ready',
        roleOverride: host.role ?? host.state,
      });
    }
    const storageQuotaGb = container.spec.storageQuotaGb ?? container.spec.diskQuotaGb ?? 10;
    return this.recordLease({
      cloudWorkspaceId,
      hostKey: container.hostKey,
      leaseKind:
        container.deploymentMode === 'single_dedicated_fallback'
          ? 'single_dedicated_fallback'
          : 'single_isolated',
      instanceId: container.instanceId,
      ownerUserId: container.ownerId,
      deploymentDetails: {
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
        allocatedProxyPort: container.allocatedProxyPort ?? null,
        allocatedTcpForwardPort: container.allocatedTcpForwardPort ?? null,
        status: container.status,
      },
      externalAccess,
    });
  }

  /**
   * Implements OPENSTACK_CONTAINER_CLEANUP_HOOK for ResourceAlertReclaimer (Step 0 cleanup).
   * Releases containers & hotplug NICs before Neutron/OpenTofu range ports are deleted.
   */
  async cleanupRangeContainers(input: {
    rangeInstanceId: string;
    cloudWorkspaceId: string;
    account: Parameters<typeof createOpenStackClient>[0];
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
        await this.poolService.destroyRangeContainers(input.rangeInstanceId);
        releasedViaPool.released = true;
      } catch (error) {
        releasedViaPool.error = error instanceof Error ? error.message : String(error);
        this.logger.warn(
          `ContainerHostPoolService.destroyRangeContainers(${input.rangeInstanceId}) returned warning: ${releasedViaPool.error}`,
        );
      }
    }

    // Best-effort detach any remaining hotplug Neutron ports from container host VMs via Nova API.
    const hotplugDetachedPortIds: string[] = [];
    const hotplugPorts = input.resources.filter(
      (res) => res.type === 'eni' && res.containerPortKind === 'hotplug' && res.attachedInstanceId,
    );
    if (hotplugPorts.length > 0 && input.account.provider === 'openstack') {
      const client = createOpenStackClient(input.account);
      for (const port of hotplugPorts) {
        await client
          .detachServerInterface(port.attachedInstanceId!, port.id, {
            ignoreNotFound: true,
            regionId: input.account.defaultRegion,
          })
          .catch(() => undefined);
        hotplugDetachedPortIds.push(port.id);
      }
    }

    const now = new Date();
    await this.updateLeaseStatus(input.cloudWorkspaceId, input.rangeInstanceId, 'released', {
      releasedAt: now,
      billingEndAt: now,
    });
    await this.portMappings
      ?.releaseAllMappingsForResourceId(input.cloudWorkspaceId, input.rangeInstanceId)
      .catch(() => undefined);
    await this.prisma.containerHostPoolNode.updateMany({
      where: {
        cloudWorkspaceId: input.cloudWorkspaceId,
        leasedRangeInstanceId: input.rangeInstanceId,
      },
      data: {
        leasedRangeInstanceId: null,
        state: 'warm',
        role: 'warm',
        attachedPortIds: [],
      },
    });

    return {
      rangeInstanceId: input.rangeInstanceId,
      releasedViaPool,
      hotplugDetachedPortIds,
    };
  }
}
