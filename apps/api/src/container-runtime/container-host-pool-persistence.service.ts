import { Injectable, Logger, Optional } from '@nestjs/common';
import { Prisma } from '@aliyun-cyber-range/database/generated/client';

import type { OpenStackContainerCleanupHook } from '../admin/resource-alert-reclaimer';
import { createOpenStackClient } from '../admin/openstack-account-client';
import { runInSystemCloudWorkspaceScope } from '../auth/cloud-workspace-scope';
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
  ) {}

  async upsertHostNode(
    cloudWorkspaceId: string,
    host: ContainerHostRecord,
  ): Promise<PersistedContainerHostNode> {
    const attachedPortIds = Object.values(host.attachedZonePorts ?? {}).map((z) => z.portId);
    const allocatedPortsJson = {
      proxyPorts: host.allocatedProxyPorts ?? {},
      tcpForwardPorts: host.allocatedTcpForwardPorts ?? {},
      activeSingleContainerIds: host.activeSingleContainerIds ?? [],
    } as Prisma.InputJsonValue;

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
        role: host.state,
        usernsRemapEnabled: host.usernsRemapEnabled,
        state: host.state,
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
        role: host.state,
        usernsRemapEnabled: host.usernsRemapEnabled,
        state: host.state,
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

  async hydrateHostIntoPool(hostKey: string, cloudWorkspaceId?: string): Promise<boolean> {
    if (!this.poolService) return false;
    if (this.poolService.getHost(hostKey)) return true;
    const row = await this.prisma.containerHostPoolNode.findFirst({
      where: {
        hostKey,
        ...(cloudWorkspaceId ? { cloudWorkspaceId } : {}),
        state: { not: 'destroyed' },
      },
      orderBy: { updatedAt: 'desc' },
    });
    if (!row || !row.dockerEndpoint) return false;
    const allocated = (row.allocatedPortsJson && typeof row.allocatedPortsJson === 'object'
      ? (row.allocatedPortsJson as Record<string, unknown>)
      : {}) as {
      proxyPorts?: Record<string, number>;
      tcpForwardPorts?: Record<string, number>;
      activeSingleContainerIds?: string[];
    };
    this.poolService.registerHost({
      hostKey: row.hostKey,
      instanceId: row.novaServerId,
      poolId: row.poolId,
      managementPortId: row.managementPortId ?? '',
      managementIp: row.managementIp,
      managementFloatingIp: row.managementFloatingIp ?? null,
      dockerEndpoint: row.dockerEndpoint,
      availabilityZone: row.availabilityZone ?? 'nova',
      state: (row.state as ContainerHostRecord['state']) || 'warm',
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
    status: 'active' | 'stopped' | 'releasing' | 'released' | 'failed',
    extra?: { deploymentDetails?: Record<string, unknown>; releasedAt?: Date; billingEndAt?: Date },
  ): Promise<void> {
    const now = extra?.releasedAt ?? extra?.billingEndAt ?? new Date();
    const existing = await this.findActiveLeaseByInstanceId(cloudWorkspaceId, instanceId);
    const mergedDetails: Record<string, unknown> = {
      ...(existing?.deploymentDetails ?? {}),
      ...(extra?.deploymentDetails ?? {}),
    };
    if (status === 'active' || status === 'stopped') {
      const priorHistory = Array.isArray(mergedDetails.stateHistory)
        ? [...(mergedDetails.stateHistory as Array<{ state: string; at: string }>)]
        : [];
      const nextState = status === 'stopped' ? 'stopped' : 'running';
      const last = priorHistory[priorHistory.length - 1];
      if (!last || last.state !== nextState) {
        priorHistory.push({ state: nextState, at: now.toISOString() });
      }
      mergedDetails.stateHistory = priorHistory;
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
        ...(extra?.billingEndAt ? { billingEndAt: extra.billingEndAt } : {}),
      },
    });

    if (existing) {
      await this.syncContainerBillingLedger(cloudWorkspaceId, {
        instanceId: existing.instanceId,
        ownerUserId: existing.ownerUserId,
        hostKey: existing.hostKey,
        leaseKind: existing.leaseKind,
        deploymentDetails: mergedDetails,
        billingStartAt: existing.billingStartAt,
        billingEndAt: extra?.billingEndAt ?? (status === 'released' ? now : existing.billingEndAt),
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
    return this.listLeases(cloudWorkspaceId, { includeReleased: true });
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

  async recordSingleDeployment(
    cloudWorkspaceId: string,
    host: ContainerHostRecord | undefined,
    container: ManagedContainerDeployment,
    externalAccess: PlannedSingleContainerExternalAccess,
  ): Promise<PersistedContainerHostLease> {
    if (host) {
      await this.upsertHostNode(cloudWorkspaceId, host);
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
