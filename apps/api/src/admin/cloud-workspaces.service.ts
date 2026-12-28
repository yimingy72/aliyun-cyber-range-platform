import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException, Optional } from '@nestjs/common';
import { Prisma, type CloudWorkspace } from '@aliyun-cyber-range/database/generated/client';

import { PrismaService } from '../database/prisma.service';
import { getCurrentCloudWorkspaceScope, runInSystemCloudWorkspaceScope, type CloudWorkspaceScope } from '../auth/cloud-workspace-scope';
import { platformRbacMode } from '../authorization/permission-catalog';
import { lockAuthorization } from '../authorization/authorization-invariants';
import { hasPermission, isPlatformAdmin, type AccessGrant } from '../authorization/platform-access';
import { PlatformAccessService } from '../authorization/platform-access.service';
import type { SessionUserProfile } from './admin-user-auth';
import { CloudAccountContextsService } from './cloud-account-contexts.service';
import { decryptCloudCredential } from './cloud-credential-encryption';
import { probeOpenStackObjectStorage } from './openstack-swift-client';
import {
  maskOpenStackProviderConfigForView,
  type OpenStackProviderConfig,
} from './openstack-types';

export const LEGACY_CLOUD_WORKSPACE_ID = 'legacy-unbound';

const contextMetadata = {
  select: {
    id: true, cloudWorkspaceId: true, provider: true, accountUid: true, displayName: true,
    regionId: true, zoneId: true, imageImportBucket: true, providerConfig: true, status: true, bucketStatus: true, lastVerifiedAt: true,
  },
  orderBy: [{ regionId: 'asc' }, { id: 'asc' }],
} satisfies Prisma.CloudAccountContextFindManyArgs;
type ContextMetadata = Prisma.CloudAccountContextGetPayload<{ select: typeof contextMetadata.select }>;

@Injectable()
export class CloudWorkspacesService {
  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly cloudAccountContexts?: CloudAccountContextsService,
    @Optional() private readonly access?: PlatformAccessService,
  ) {}

  async list(user: SessionUserProfile) {
    return runInSystemCloudWorkspaceScope(async () => {
      user = await this.principal(user);
      if (!user.isPlatformManager) throw new ForbiddenException('只有平台管理员可查看云空间列表。');
      const spaces = await this.prisma.cloudWorkspace.findMany({
        where: { archivedAt: null },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        include: { cloudAccountContextRows: contextMetadata },
      });
      return Promise.all(
        spaces.map(async ({ cloudAccountContextRows, ...space }) => {
          const openStackObjectStorage = await this.resolveOpenStackObjectStorage(space, cloudAccountContextRows);
          return this.view(space, cloudAccountContextRows, true, openStackObjectStorage);
        }),
      );
    });
  }

  async resolve(user: SessionUserProfile, requestedId?: string): Promise<CloudWorkspaceScope> {
    return runInSystemCloudWorkspaceScope(async () => {
      user = await this.principal(user);
      const space = await this.resolveSpace(user, requestedId);
      return { cloudWorkspaceId: space.id, provider: space.provider, accountUid: space.accountUid,
        isReadOnly: space.isReadOnly, actorUserId: user.id, isPlatformManager: user.isPlatformManager === true };
    });
  }

  async current(user: SessionUserProfile, requestedId?: string) {
    return runInSystemCloudWorkspaceScope(async () => {
      user = await this.principal(user);
      if (requestedId === undefined && platformRbacMode() === 'enforce' && !user.isPlatformManager) {
        if (!user.cloudWorkspaceId) return null;
        const space = await this.prisma.cloudWorkspace.findFirst({ where: { id: user.cloudWorkspaceId, archivedAt: null } });
        return space && this.currentView(user, space);
      }
      return this.currentView(user, await this.resolveSpace(user, requestedId));
    });
  }

  async switch(user: SessionUserProfile, id: string) {
    user = await runInSystemCloudWorkspaceScope(() => this.principal(user));
    if (!user.isPlatformManager) throw new ForbiddenException('只有平台管理员可以切换云空间。');
    const scope = await this.resolve(user, id);
    return runInSystemCloudWorkspaceScope(async () => {
      await this.prisma.platformUser.update({ where: { id: user.id }, data: { selectedCloudWorkspaceId: scope.cloudWorkspaceId } });
      // Selecting data never replaces credentials or changes a running job's frozen context.
      const space = await this.prisma.cloudWorkspace.findUniqueOrThrow({ where: { id: scope.cloudWorkspaceId } });
      return this.currentView(user, space);
    });
  }

  async selectedAccountContextId(): Promise<string | null> {
    const scope = getCurrentCloudWorkspaceScope();
    if (!scope || 'system' in scope) return null;
    const space = await runInSystemCloudWorkspaceScope(() => this.prisma.cloudWorkspace.findUnique({ where: { id: scope.cloudWorkspaceId } }));
    if (!space || space.archivedAt || space.provider !== scope.provider || space.accountUid !== scope.accountUid) throw new ForbiddenException('云账号工作空间已变化，请重新选择。');
    if (!space.activeCloudAccountContextId) return null;
    const context = await runInSystemCloudWorkspaceScope(() => this.prisma.cloudAccountContext.findUnique({ where: { id: space.activeCloudAccountContextId! } }));
    if (!context || context.cloudWorkspaceId !== space.id || context.provider !== space.provider || context.accountUid !== space.accountUid) {
      throw new ForbiddenException('云账号配置与当前工作空间不一致。');
    }
    return context.id;
  }

  async removalTarget(user: SessionUserProfile, id: string) {
    user = await runInSystemCloudWorkspaceScope(() => this.principal(user));
    if (!user.isPlatformManager) throw new ForbiddenException('仅管理员可删除云账号绑定。');
    if (!id.trim() || id.length > 192) throw new BadRequestException('云账号工作空间标识无效。');
    const scope = getCurrentCloudWorkspaceScope();
    if (scope && !('system' in scope) && scope.cloudWorkspaceId === id) throw new ConflictException('请先切换到其他账号或历史工作空间，再删除当前账号绑定。');
    return runInSystemCloudWorkspaceScope(async () => {
      const space = await this.prisma.cloudWorkspace.findUnique({ where: { id } });
      if (!space) throw new NotFoundException('云账号工作空间不存在。');
      if (space.isReadOnly || !space.accountUid || id === LEGACY_CLOUD_WORKSPACE_ID) throw new ConflictException('历史工作空间不能删除。');
      await this.assertNotSelected(this.prisma, user, id);
      return { id: space.id, displayName: space.displayName, provider: space.provider, accountUid: space.accountUid };
    });
  }

  async remove(user: SessionUserProfile, id: string) {
    await this.removalTarget(user, id);
    try {
      return await runInSystemCloudWorkspaceScope(() => this.prisma.$transaction(async tx => {
        await lockAuthorization(tx);
        user = await this.principal(user, tx);
        if (!user.isPlatformManager) throw new ForbiddenException('仅管理员可删除云账号绑定。');
        // Existing APIs/workers do not all share one admission service. Protect
        // their ordinary DML too, and fail quickly instead of waiting on jobs.
        await tx.$executeRaw`LOCK TABLE "CloudWorkspace", "CloudAccountContext", "SystemCloudConfig", "PlatformUser", "RangeInstance", "ProvisionJob", "BillingLedgerResource", "ImageImportJob", "PackedImageArtifact", "CloudImageImportBucket", "SingleInstanceNetworkProfile", "ContainerHostPoolNode", "ContainerHostLease", "PlatformPortMapping" IN SHARE ROW EXCLUSIVE MODE NOWAIT`;
        const space = await tx.cloudWorkspace.findUniqueOrThrow({ where: { id } });
        if (space.isReadOnly || !space.accountUid) throw new ConflictException('历史工作空间不能删除。');
        await this.assertNotSelected(tx, user, id);
        if (!space.archivedAt) await this.assertRemovalSafe(tx, id);
        const deletedAt = space.archivedAt ?? new Date();
        const contexts = await tx.cloudAccountContext.findMany({
          where: { cloudWorkspaceId: id },
          select: { id: true, accessKeyId: true, providerConfig: true },
        });
        const config = await tx.systemCloudConfig.findUnique({ where: { id: 'default' } });
        if (config?.accessKeyId && contexts.some(context => context.accessKeyId === config.accessKeyId)) {
          await tx.systemCloudConfig.update({ where: { id: 'default' }, data: { accessKeyId: '', accessKeySecret: '' } });
        }
        await tx.cloudAccountContext.updateMany({ where: { cloudWorkspaceId: id }, data: { accessKeyId: '', accessKeySecret: '', isActive: false,
          status: 'disabled', bucketStatus: 'unconfigured', lastError: null, lastVerifiedAt: null } });
        for (const ctx of contexts) {
          if (ctx.providerConfig && typeof ctx.providerConfig === 'object' && !Array.isArray(ctx.providerConfig)) {
            const cfg = { ...(ctx.providerConfig as Record<string, unknown>) };
            if (cfg.containerRegistry && typeof cfg.containerRegistry === 'object' && !Array.isArray(cfg.containerRegistry)) {
              const reg = { ...(cfg.containerRegistry as Record<string, unknown>) };
              if ('encryptedPassword' in reg || 'password' in reg) {
                delete reg.encryptedPassword;
                delete reg.password;
                cfg.containerRegistry = reg;
                await tx.cloudAccountContext.update({
                  where: { id: ctx.id },
                  data: { providerConfig: cfg as Prisma.InputJsonValue },
                });
              }
            }
          }
        }
        await tx.cloudWorkspace.update({ where: { id }, data: { archivedAt: deletedAt, activeCloudAccountContextId: null } });
        await tx.platformUser.updateMany({ where: { selectedCloudWorkspaceId: id }, data: { selectedCloudWorkspaceId: null } });
        return { id: space.id, displayName: space.displayName, provider: space.provider, accountUid: space.accountUid, deletedAt, retainedData: true as const };
      }, { timeout: 10_000 }));
    } catch (error) {
      const value = error as { code?: string; meta?: { code?: string } };
      if (['55P03', '40P01'].includes(value.meta?.code ?? '') || value.code === 'P2034') {
        throw new ConflictException('账号或资源任务正在变化，请等待任务结束后重新删除。');
      }
      throw error;
    }
  }

  private async resolveSpace(user: SessionUserProfile, requestedId?: string) {
    if (requestedId !== undefined && (!requestedId.trim() || requestedId.length > 192)) {
      throw new BadRequestException('云账号工作空间标识无效。');
    }
    let id = requestedId?.trim() || user.cloudWorkspaceId;
    if (!id && user.isPlatformManager) {
      id = platformRbacMode() === 'enforce' ? user.selectedCloudWorkspaceId
        : (await this.prisma.platformUser.findUnique({ where: { id: user.id }, select: { selectedCloudWorkspaceId: true } }))?.selectedCloudWorkspaceId;
      if (!id) {
        const active = await this.prisma.cloudAccountContext.findFirst({
          where: { isActive: true, status: 'ready' }, orderBy: { updatedAt: 'desc' }, select: { cloudWorkspaceId: true },
        });
        id = active?.cloudWorkspaceId ?? LEGACY_CLOUD_WORKSPACE_ID;
      }
    }
    if (!id || (!user.isPlatformManager && id !== user.cloudWorkspaceId)) {
      throw new ForbiddenException('当前登录用户无权访问该云账号工作空间。');
    }
    const space = await this.prisma.cloudWorkspace.findUnique({ where: { id } });
    if (!space) throw new NotFoundException('云账号工作空间不存在，请重新选择。');
    if (space.archivedAt) throw new ConflictException('该云账号绑定已删除，请重新绑定相同账号以恢复数据。');
    return space;
  }

  private async userGrants(userId: string, db: Prisma.TransactionClient = this.prisma): Promise<AccessGrant[]> {
    if (this.access) return this.access.grants(userId, db);
    const [assignments, overrides] = await Promise.all([
      db.userRoleAssignment.findMany({
        where: { userId },
        include: { role: { include: { permissions: true } }, user: { select: { status: true } } },
      }),
      db.userPermissionOverride?.findMany
        ? db.userPermissionOverride.findMany({
          where: { userId },
          include: { user: { select: { status: true } } },
        })
        : Promise.resolve([]),
    ]);
    return [
      ...assignments.map((row): AccessGrant => ({
        id: row.id, userId: row.userId, roleKey: row.role.key, scopeType: row.scopeType,
        scopeId: row.scopeId, status: row.status, userStatus: row.user.status,
        permissions: row.role.permissions.map(item => item.permission),
      })),
      ...overrides.map((row): AccessGrant => ({
        id: `override:${row.id}`, userId: row.userId,
        roleKey: row.effect === 'grant' ? '__user_override_grant__' : '__user_override_deny__',
        permissions: [row.permission], scopeType: row.scopeType, scopeId: row.scopeId,
        status: 'active', userStatus: row.user.status, overrideEffect: row.effect,
      })),
    ];
  }

  private async principal(user: SessionUserProfile, db: Prisma.TransactionClient = this.prisma): Promise<SessionUserProfile> {
    if (platformRbacMode() !== 'enforce') return user;
    const stored = await db.platformUser.findUnique({ where: { id: user.id },
      select: { status: true, cloudWorkspaceId: true, selectedCloudWorkspaceId: true } });
    if (!stored || stored.status !== 'active') throw new ForbiddenException('当前账号不可用。');
    const grants = await this.userGrants(user.id, db);
    const manager = isPlatformAdmin(grants, user.id, false, 'enforce');
    return { ...user, isPlatformManager: manager, cloudWorkspaceId: stored.cloudWorkspaceId, selectedCloudWorkspaceId: stored.selectedCloudWorkspaceId };
  }

  private async rangeMetadataAllowed(user: SessionUserProfile, workspaceId: string) {
    if (platformRbacMode() !== 'enforce') return true;
    const grants = await this.userGrants(user.id);
    return hasPermission(grants, user.id, 'module.range.access', { type: 'workspace', id: workspaceId });
  }

  private async assertNotSelected(db: Prisma.TransactionClient | PrismaService, user: SessionUserProfile, id: string) {
    const scope = getCurrentCloudWorkspaceScope();
    const actor = await db.platformUser.findUnique({ where: { id: user.id } });
    if (user.cloudWorkspaceId === id || actor?.selectedCloudWorkspaceId === id || scope && !('system' in scope) && scope.cloudWorkspaceId === id) {
      throw new ConflictException('请先切换到其他账号或历史工作空间，再删除当前账号绑定。');
    }
  }

  private async assertRemovalSafe(db: Prisma.TransactionClient, cloudWorkspaceId: string) {
    if (await db.teachingClass.count({ where: { cloudWorkspaceId } })) throw new ConflictException('云空间仍被教学班级引用，不能删除绑定。');
    const counts = await Promise.all([
      db.rangeInstance.count({ where: { cloudWorkspaceId, OR: [{ status: { not: 'destroyed' } }, { resourceSummary: { not: Prisma.AnyNull } }, { accessEntry: { not: Prisma.AnyNull } }] } }),
      db.provisionJob.count({ where: { cloudWorkspaceId, status: { in: ['pending', 'running'] } } }),
      db.billingLedgerResource.count({ where: { cloudWorkspaceId, releasedAt: null } }),
      db.imageImportJob.count({ where: { cloudWorkspaceId, OR: [{ status: { notIn: ['available', 'cancelled', 'failed'] } }, { temporaryObjectDeletedAt: null },
        { status: 'failed', imageId: null, submissionRejected: false }, { status: 'failed', imageId: { not: null }, snapshotCleanupCompletedAt: null },
        { imageId: { not: null }, cloudImageDeletedAt: null }, { snapshotCleanupCompletedAt: null, backingSnapshotIds: { isEmpty: false } }] } }),
      db.packedImageArtifact.count({ where: { cloudWorkspaceId, OR: [{ status: { not: 'deleted' } }, { imageId: { not: null }, cloudImageDeletedAt: null }] } }),
      db.cloudImageImportBucket.count({ where: { cloudWorkspaceId, OR: [{ status: { not: 'deleted' } }, { deletedAt: null }] } }),
      db.singleInstanceNetworkProfile.count({ where: { cloudWorkspaceId, managedByPlatform: true, status: { not: 'deleted' } } }),
    ]);
    const [activeHostCount, activeLeaseCount, activePortMappingCount] = await Promise.all([
      typeof db.containerHostPoolNode?.count === 'function'
        ? db.containerHostPoolNode.count({ where: { cloudWorkspaceId, state: { not: 'destroyed' } } })
        : 0,
      typeof db.containerHostLease?.count === 'function'
        ? db.containerHostLease.count({ where: { cloudWorkspaceId, status: { not: 'released' } } })
        : 0,
      typeof db.platformPortMapping?.count === 'function'
        ? db.platformPortMapping.count({ where: { cloudWorkspaceId, status: 'active' } })
        : 0,
    ]);
    if (activeHostCount > 0 || activeLeaseCount > 0 || activePortMappingCount > 0) {
      const details = [
        ...(activeHostCount > 0 ? [`${activeHostCount} 台活跃容器宿主机`] : []),
        ...(activeLeaseCount > 0 ? [`${activeLeaseCount} 条未释放容器租约`] : []),
        ...(activePortMappingCount > 0 ? [`${activePortMappingCount} 条活跃端口映射`] : []),
      ].join('、');
      throw new ConflictException(`账号仍有活跃 OpenStack 容器或入口资源（${details}）。请先销毁容器与宿主机并释放端口映射后再删除绑定。`);
    }
    if (counts.some(count => count > 0)) throw new ConflictException('账号仍有未回收资源、失败实例或待清理任务。请完成回收并关闭资源台账后再删除绑定。');
  }

  private async currentView(user: SessionUserProfile, space: CloudWorkspace) {
    const contexts = await this.rangeMetadataAllowed(user, space.id)
      ? await this.prisma.cloudAccountContext.findMany({ where: { cloudWorkspaceId: space.id }, ...contextMetadata }) : null;
    const openStackObjectStorage = contexts ? await this.resolveOpenStackObjectStorage(space, contexts) : false;
    return this.view(space, contexts, platformRbacMode() !== 'enforce' || user.isPlatformManager === true, openStackObjectStorage);
  }

  private async resolveOpenStackObjectStorage(space: CloudWorkspace, contexts: ContextMetadata[]): Promise<boolean> {
    if (space.isReadOnly || space.provider !== 'openstack') return false;
    const active = contexts.find(
      (context) =>
        context.id === space.activeCloudAccountContextId &&
        context.status === 'ready' &&
        context.provider === 'openstack' &&
        context.accountUid === space.accountUid,
    );
    if (!active) return false;
    try {
      if (this.cloudAccountContexts) {
        const creds = await this.cloudAccountContexts.getCredentials(active.id, { requireReady: true });
        if (!creds.providerConfig) return false;
        return await probeOpenStackObjectStorage(
          {
            ...creds.providerConfig,
            accessKeyId: creds.accessKeyId,
            accessKeySecret: creds.accessKeySecret,
            regionId: creds.regionId,
          },
          creds.regionId,
        );
      }
      const raw = await this.prisma.cloudAccountContext.findUnique({ where: { id: active.id } });
      const providerConfig =
        raw?.providerConfig && typeof raw.providerConfig === 'object' && !Array.isArray(raw.providerConfig)
          ? (raw.providerConfig as OpenStackProviderConfig)
          : null;
      if (!raw || !providerConfig || !raw.accessKeyId || !raw.accessKeySecret) return false;
      const secret = raw.accessKeySecret.startsWith('cloud-credential:v1:')
        ? decryptCloudCredential(raw.accessKeySecret, raw)
        : raw.accessKeySecret;
      return await probeOpenStackObjectStorage(
        {
          ...providerConfig,
          accessKeyId: raw.accessKeyId,
          accessKeySecret: secret,
          regionId: raw.regionId,
        },
        raw.regionId,
      );
    } catch {
      return false;
    }
  }

  private view(
    space: CloudWorkspace,
    contexts: ContextMetadata[] | null,
    discloseDetails: boolean,
    openStackObjectStorage = false,
  ) {
    if (!contexts) return { id: space.id, provider: space.provider, displayName: space.displayName, isReadOnly: space.isReadOnly,
      accountUid: null, activeCloudAccountContextId: null, contexts: [],
      capabilities: {
        provisioning: false, rangeProvisioning: false, imageImport: false, imageExport: false, objectStorage: false, billingSync: false,
        powerControl: false, nodeReset: false, expiryUpdate: false, guestDnsCommand: false, platformBackup: false,
        containerSingle: false, containerNetwork: false, containerMixedNetwork: false,
      } };
    const active = contexts.find(context => context.id === space.activeCloudAccountContextId && context.status === 'ready'
      && context.provider === space.provider && context.accountUid === space.accountUid);
    const activeReady = !space.isReadOnly && Boolean(active);
    const isAlibaba = space.provider === 'alibaba_cloud';
    const isTencent = space.provider === 'tencent_cloud';
    const isOpenStack = space.provider === 'openstack';
    return {
      ...(discloseDetails ? space : { id: space.id, provider: space.provider, displayName: space.displayName, isReadOnly: space.isReadOnly, accountUid: null, activeCloudAccountContextId: null }),
      contexts: discloseDetails ? contexts.map(context => {
        const maskedProviderConfig =
          context.providerConfig && typeof context.providerConfig === 'object' && !Array.isArray(context.providerConfig)
            ? maskOpenStackProviderConfigForView(context.providerConfig as OpenStackProviderConfig)
            : null;
        return {
          id: context.id, cloudWorkspaceId: context.cloudWorkspaceId, provider: context.provider,
          displayName: context.displayName, accountUid: context.accountUid, regionId: context.regionId, zoneId: context.zoneId,
          imageImportBucket: context.imageImportBucket,
          ...(maskedProviderConfig ? { providerConfig: maskedProviderConfig } : {}),
          isActive: context.id === space.activeCloudAccountContextId,
          status: context.status, bucketStatus: context.bucketStatus, lastVerifiedAt: context.lastVerifiedAt,
        };
      }) : [],
      capabilities: {
        provisioning: activeReady,
        rangeProvisioning: activeReady
          && (isAlibaba || isOpenStack || (isTencent && process.env.TENCENTCLOUD_RANGE_NAT_EXECUTION_ENABLED === '1')),
        imageImport: activeReady && (isTencent || isOpenStack
          || Boolean(active?.imageImportBucket && active.bucketStatus === 'ready')),
        imageExport: activeReady && isOpenStack,
        objectStorage: activeReady && (isOpenStack
          ? openStackObjectStorage
          : isTencent || Boolean(active?.imageImportBucket && active.bucketStatus === 'ready')),
        billingSync: activeReady,
        powerControl: activeReady,
        nodeReset: activeReady,
        expiryUpdate: activeReady,
        guestDnsCommand: activeReady && !isOpenStack,
        platformBackup: activeReady && (isAlibaba || isOpenStack),
        containerSingle: activeReady && isOpenStack,
        containerNetwork: activeReady && isOpenStack,
        containerMixedNetwork: activeReady && isOpenStack,
      },
    };
  }
}
