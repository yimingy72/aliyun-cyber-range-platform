import { Injectable, Logger, Optional } from '@nestjs/common';
import { Prisma } from '@aliyun-cyber-range/database/generated/client';

import type { OpenStackContainerCleanupHook } from '../admin/resource-alert-reclaimer';
import { createOpenStackClient } from '../admin/openstack-account-client';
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

    const row = await this.prisma.containerHostLease.create({
      data: {
        cloudWorkspaceId: input.cloudWorkspaceId,
        hostPoolNodeId: hostNode?.id ?? null,
        hostKey: input.hostKey,
        leaseKind: input.leaseKind,
        instanceId: input.instanceId,
        ownerUserId: input.ownerUserId ?? null,
        deploymentDetails: input.deploymentDetails as Prisma.InputJsonValue,
        reservedPortIds: input.reservedPortIds ?? [],
        externalAccess: (input.externalAccess ?? {}) as Prisma.InputJsonValue,
        billingStartAt: input.billingStartAt ?? new Date(),
        status: 'active',
      },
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
    await this.prisma.containerHostLease.updateMany({
      where: {
        cloudWorkspaceId,
        instanceId,
        status: { not: 'released' },
      },
      data: {
        status,
        ...(extra?.deploymentDetails ? { deploymentDetails: extra.deploymentDetails as Prisma.InputJsonValue } : {}),
        ...(extra?.releasedAt ? { releasedAt: extra.releasedAt } : {}),
        ...(extra?.billingEndAt ? { billingEndAt: extra.billingEndAt } : {}),
      },
    });
  }

  async findActiveLeaseByInstanceId(
    cloudWorkspaceId: string,
    instanceId: string,
  ): Promise<PersistedContainerHostLease | null> {
    const row = await this.prisma.containerHostLease.findFirst({
      where: {
        cloudWorkspaceId,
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
    return rows.map((row) => ({
      ...row,
      deploymentDetails: (row.deploymentDetails as Record<string, unknown>) ?? {},
      externalAccess: (row.externalAccess as Record<string, unknown>) ?? {},
    }));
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
        containerName: container.containerName,
        nodeKey: container.nodeKey,
        zoneKey: container.zoneKey,
        dockerNetworkName: container.dockerNetworkName,
        dockerNetworkId: container.dockerNetworkId,
        image: container.spec.image,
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
