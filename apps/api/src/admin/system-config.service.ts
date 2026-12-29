import { BadRequestException, ForbiddenException, Injectable } from '@nestjs/common';
import { getCurrentCloudWorkspaceScope, runInCloudWorkspace, runInSystemCloudWorkspaceScope, type CloudWorkspaceProvider } from '../auth/cloud-workspace-scope';
import { PrismaService } from '../database/prisma.service';
import { AliyunPaginationTokenError, readAliyunCapacity, readAllAliyunInstanceTypes } from '../provisioning/aliyun-capacity-read';
import { resolvePreferredInstanceTypes } from '../provisioning/instance-type-catalog';
import { CloudAccountContextsService } from './cloud-account-contexts.service';
import { OpenStackClient, OpenStackRequestError } from './openstack-client';
import type { OpenStackProviderConfig } from './openstack-types';

export type SystemCloudConfig = {
  provider: 'alibaba_cloud';
  defaultRegion: string;
  defaultZoneId: string;
  accessKeyId: string;
  accessKeySecret: string;
  imageImportBucket: string;
};
export type SystemCloudAccountContext = Omit<SystemCloudConfig, 'provider'> & {
  provider: CloudWorkspaceProvider;
  cloudAccountContextId?: string | null;
  accountUid: string | null;
  accountUidResolved: boolean;
  providerConfig?: OpenStackProviderConfig | null;
};
export type InstanceTypeAvailabilityMatch = {
  instanceTypeId: string;
  cpu: number;
  memoryGiB: number;
  family: string;
  generation: string;
  architecture: string;
};
export type InstanceTypeAvailabilitySnapshot = {
  cpu: number;
  memory: number;
  regionId: string;
  zoneId: string;
  exactAvailable: boolean;
  matches: InstanceTypeAvailabilityMatch[];
  warning: string | null;
};

export const MASKED_SYSTEM_CLOUD_SECRET = '********';
const SYSTEM_CLOUD_CONFIG_ROW_ID = 'default';
const ALICLOUD_PAGE_SIZE = 100;
const DEFAULT_SYSTEM_DISK_CATEGORY = 'cloud_essd';

type MaybeArray<T> = T | T[];
type AliyunSupportedResource = {
  Status?: string;
  Value?: string;
};
type AliyunAvailableResource = {
  Type?: string;
  SupportedResources?: { SupportedResource?: MaybeArray<AliyunSupportedResource> };
};
type AliyunDescribeAvailableResourceResponse = {
  AvailableZones?: {
    AvailableZone?: MaybeArray<{
      AvailableResources?: { AvailableResource?: MaybeArray<AliyunAvailableResource> };
    }>;
  };
};

const normalizeValue = (value: string | null | undefined) => value?.trim() ?? '';
const normalizeArray = <T>(value: MaybeArray<T> | null | undefined): T[] => (!value ? [] : Array.isArray(value) ? value : [value]);
const toNumber = (value: number | string | undefined) => {
  const n = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : 0;
  return Number.isFinite(n) ? n : 0;
};

export function maskSystemCloudConfig(snapshot: SystemCloudConfig): SystemCloudConfig {
  return {
    ...snapshot,
    accessKeyId: snapshot.accessKeyId ? MASKED_SYSTEM_CLOUD_SECRET : '',
    accessKeySecret: snapshot.accessKeySecret ? MASKED_SYSTEM_CLOUD_SECRET : '',
  };
}

@Injectable()
export class SystemConfigService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly cloudAccountContextsService: CloudAccountContextsService,
  ) {}

  private async resolveActiveContextSnapshot() {
    const activeContext = await this.prisma.cloudAccountContext.findFirst({ where: { isActive: true, status: 'ready' }, orderBy: { updatedAt: 'desc' } });
    if (!activeContext) return null;
    const accessKeySecret = typeof activeContext.accessKeySecret === 'string' && activeContext.accessKeySecret.startsWith('cloud-credential:v1:')
      ? (await this.cloudAccountContextsService.getCredentials(activeContext.id)).accessKeySecret
      : activeContext.accessKeySecret;
    const snapshot = this.toSnapshot({
      provider: activeContext.provider, defaultRegion: activeContext.regionId, defaultZoneId: activeContext.zoneId,
      accessKeyId: activeContext.accessKeyId, accessKeySecret, imageImportBucket: activeContext.imageImportBucket,
    });
    return { activeContext, snapshot };
  }

  async getSnapshot(): Promise<SystemCloudConfig> {
    const selected = await this.readSelectedContext();
    if (selected) {
      if (selected.provider !== 'alibaba_cloud') throw new BadRequestException('该云厂商的资源执行尚未开放。');
      return { ...selected, provider: 'alibaba_cloud' };
    }
    const active = await this.resolveActiveContextSnapshot();
    if (active) {
      this.syncProcessEnv(active.snapshot);
      return active.snapshot;
    }

    const existing = await this.prisma.systemCloudConfig.findUnique({ where: { id: SYSTEM_CLOUD_CONFIG_ROW_ID } });
    if (existing) {
      const snapshot = this.toSnapshot(existing);
      this.syncProcessEnv(snapshot);
      return snapshot;
    }

    const snapshot = this.readEnvSnapshot();
    const persisted = {
      provider: snapshot.provider,
      defaultRegion: snapshot.defaultRegion,
      defaultZoneId: snapshot.defaultZoneId,
      accessKeyId: snapshot.accessKeyId,
      accessKeySecret: snapshot.accessKeySecret,
    };
    await this.prisma.systemCloudConfig.upsert({ where: { id: SYSTEM_CLOUD_CONFIG_ROW_ID }, update: persisted, create: { id: SYSTEM_CLOUD_CONFIG_ROW_ID, ...persisted } });
    this.syncProcessEnv(snapshot);
    return snapshot;
  }

  async updateSnapshot(payload: Partial<Omit<SystemCloudConfig, 'provider'>> & { provider?: SystemCloudAccountContext['provider'] }): Promise<SystemCloudConfig> {
    if (payload.provider !== undefined && payload.provider !== 'alibaba_cloud') {
      throw new BadRequestException('当前版本仅支持阿里云全局配置；腾讯云账号请通过独立云账号入口保存，暂不能启用为全局账号。');
    }
    const scope = getCurrentCloudWorkspaceScope();
    if (scope && !('system' in scope)) {
      if (!scope.isPlatformManager) throw new ForbiddenException('仅管理员可更新云账号配置。');
      const current = await this.getAccountContext();
      const next = {
        provider: 'alibaba_cloud' as const,
        regionId: payload.defaultRegion !== undefined ? normalizeValue(payload.defaultRegion) : current.defaultRegion,
        zoneId: payload.defaultZoneId !== undefined ? normalizeValue(payload.defaultZoneId) : current.defaultZoneId,
        accessKeyId: payload.accessKeyId !== undefined ? normalizeValue(payload.accessKeyId) : current.accessKeyId,
        accessKeySecret: this.resolveSecretValue(payload.accessKeySecret, current.accessKeySecret),
        imageImportBucket: payload.imageImportBucket !== undefined ? normalizeValue(payload.imageImportBucket) : current.imageImportBucket,
        cloudWorkspaceId: scope.cloudWorkspaceId,
      };
      const saved = await this.cloudAccountContextsService.saveAccountBinding(
        !next.zoneId && !payload.defaultRegion && !payload.defaultZoneId ? { ...next, regionId: undefined, zoneId: undefined } : next,
      );
      return {
        provider: 'alibaba_cloud', defaultRegion: saved.regionId, defaultZoneId: saved.zoneId,
        accessKeyId: next.accessKeyId, accessKeySecret: next.accessKeySecret, imageImportBucket: saved.imageImportBucket,
      };
    }

    const current = await this.getSnapshot();
    const snapshot: SystemCloudConfig = {
      provider: 'alibaba_cloud',
      defaultRegion: payload.defaultRegion !== undefined ? normalizeValue(payload.defaultRegion) : current.defaultRegion,
      defaultZoneId: payload.defaultZoneId !== undefined ? normalizeValue(payload.defaultZoneId) : current.defaultZoneId,
      accessKeyId: payload.accessKeyId !== undefined ? normalizeValue(payload.accessKeyId) : current.accessKeyId,
      accessKeySecret: this.resolveSecretValue(payload.accessKeySecret, current.accessKeySecret),
      imageImportBucket: payload.imageImportBucket !== undefined ? normalizeValue(payload.imageImportBucket) : current.imageImportBucket,
    };
    const context = await this.cloudAccountContextsService.saveFromCloudConfig(snapshot);
    const nextSnapshot = { ...snapshot, imageImportBucket: context.imageImportBucket ?? snapshot.imageImportBucket };
    this.syncProcessEnv(nextSnapshot);
    return nextSnapshot;
  }

  async getAccountContext(): Promise<SystemCloudAccountContext & { provider: 'alibaba_cloud' }> {
    const selected = await this.readSelectedContext();
    if (selected) {
      if (selected.provider !== 'alibaba_cloud') throw new BadRequestException('该云厂商的资源执行尚未开放。');
      return { ...selected, provider: 'alibaba_cloud' };
    }
    const active = await this.resolveActiveContextSnapshot();
    if (active) {
      return { ...active.snapshot, cloudAccountContextId: active.activeContext.id, accountUid: active.activeContext.accountUid, accountUidResolved: true };
    }
    return { ...(await this.getSnapshot()), cloudAccountContextId: null, accountUid: null, accountUidResolved: false };
  }

  async getInstanceTypeAvailability(input: { cpu: number; memory: number; platformImageAssetId?: string }): Promise<InstanceTypeAvailabilitySnapshot> {
    let accountContext = await this.getSelectedAccountContext();
    if (input.platformImageAssetId) {
      const scope = getCurrentCloudWorkspaceScope();
      const image = await this.prisma.platformImageAsset.findFirst({
        where: {
          id: input.platformImageAssetId, enabled: true, provider: accountContext.provider, accountUid: accountContext.accountUid,
          OR: [{ visibility: 'platform' }, ...(scope && !('system' in scope) && scope.actorUserId ? [{ ownerUserId: scope.actorUserId }] : [])],
        },
        select: { regionId: true },
      });
      if (!image) throw new BadRequestException('所选镜像不可用。');
      accountContext = await this.getExecutionAccountContext({ regionId: image.regionId });
    }
    return this.getInstanceTypeAvailabilityInContext(input, accountContext);
  }

  async getInstanceTypeAvailabilityInContext(input: { cpu: number; memory: number }, accountContext: SystemCloudAccountContext): Promise<InstanceTypeAvailabilitySnapshot> {
    if (accountContext.provider === 'openstack') return this.getOpenStackInstanceTypeAvailability(input, accountContext);
    const base = { cpu: input.cpu, memory: input.memory, regionId: accountContext.defaultRegion, zoneId: accountContext.defaultZoneId };
    const supported = new Set(resolvePreferredInstanceTypes(input.cpu, input.memory));
    if (!supported.size) return { ...base, exactAvailable: false, matches: [], warning: `平台单实例执行器不支持 ${input.cpu}C${input.memory}G 规格。` };

    const [availableResult, instanceTypesResult] = await Promise.allSettled([
      this.describeAvailableInstanceTypeIds(accountContext),
      this.describeInstanceTypes(accountContext),
    ]);
    if (availableResult.status === 'rejected') throw availableResult.reason;
    const availableIds = new Set(availableResult.value);
    if (!availableIds.size) return { ...base, exactAvailable: false, matches: [], warning: `当前默认可用区 ${accountContext.defaultZoneId} 没有可售的 X86 按量付费实例规格。` };
    if (instanceTypesResult.status === 'rejected') throw instanceTypesResult.reason;

    const matches = instanceTypesResult.value.filter(
      (item) => availableIds.has(item.instanceTypeId) && item.architecture.toUpperCase().includes('X86') &&
        supported.has(item.instanceTypeId) && item.cpu === input.cpu && item.memoryGiB === input.memory,
    );
    return {
      ...base, exactAvailable: matches.length > 0, matches,
      warning: matches.length > 0 ? null : `当前默认可用区 ${accountContext.defaultZoneId} 没有可供单实例执行器使用的 ${input.cpu}C${input.memory}G X86 按量付费实例规格。`,
    };
  }

  async getAccountContextById(id: string): Promise<SystemCloudAccountContext> {
    const c = await this.cloudAccountContextsService.getCredentials(id, { requireReady: true });
    return {
      provider: c.provider, cloudAccountContextId: c.id, accountUid: c.accountUid, accountUidResolved: true,
      defaultRegion: c.regionId, defaultZoneId: c.zoneId, accessKeyId: c.accessKeyId, accessKeySecret: c.accessKeySecret,
      imageImportBucket: c.imageImportBucket, ...(c.providerConfig ? { providerConfig: c.providerConfig } : {}),
    };
  }

  async getSelectedAccountContext(): Promise<SystemCloudAccountContext> {
    return (await this.readSelectedContext()) ?? this.getAccountContext();
  }

  async getExecutionAccountContext(options: { cloudAccountContextId?: string | null; regionId?: string } = {}): Promise<SystemCloudAccountContext> {
    const scope = getCurrentCloudWorkspaceScope();
    if (scope && !('system' in scope) && scope.isReadOnly) throw new BadRequestException('历史待核验空间不能执行云资源操作。');
    const hasFrozenContext = Object.hasOwn(options, 'cloudAccountContextId');
    if (hasFrozenContext && (typeof options.cloudAccountContextId !== 'string' || !options.cloudAccountContextId.trim() || options.cloudAccountContextId.length > 192)) {
      throw new BadRequestException('执行任务缺少有效的冻结账号配置。');
    }
    let context = hasFrozenContext
      ? await this.getAccountContextById(options.cloudAccountContextId!.trim())
      : await this.getSelectedAccountContext();
    if (!hasFrozenContext && options.regionId && context.cloudAccountContextId && (context.defaultRegion !== options.regionId || !context.defaultZoneId)) {
      const id = await this.cloudAccountContextsService.regionalContextId(context.cloudAccountContextId, options.regionId);
      context = await this.getAccountContextById(id);
    }
    if (options.regionId && context.defaultRegion !== options.regionId) throw new BadRequestException('部署区域与镜像来源不一致。');
    if (
      !context.cloudAccountContextId ||
      !context.accountUidResolved ||
      !context.accountUid ||
      !context.defaultRegion ||
      !context.defaultZoneId ||
      !context.accessKeyId ||
      !context.accessKeySecret
    ) {
      throw new BadRequestException('云资源执行缺少已验证且冻结的云账号配置。');
    }
    if (scope && !('system' in scope) && (context.provider !== scope.provider || context.accountUid !== scope.accountUid)) {
      throw new BadRequestException('执行账号与原云厂商工作空间不一致。');
    }
    return { ...context };
  }

  async prepareImageRegion(context: SystemCloudAccountContext, regionId: string) {
    if (context.cloudAccountContextId && (regionId !== context.defaultRegion || !context.defaultZoneId)) {
      await this.cloudAccountContextsService.regionalContextId(context.cloudAccountContextId, regionId, false);
    }
  }

  async getDisplaySnapshot() {
    const s = await this.getSelectedAccountContext();
    return {
      provider: s.provider, defaultRegion: s.defaultRegion, defaultZoneId: s.defaultZoneId,
      accessKeyId: s.accessKeyId ? MASKED_SYSTEM_CLOUD_SECRET : '',
      accessKeySecret: s.accessKeySecret ? MASKED_SYSTEM_CLOUD_SECRET : '',
      imageImportBucket: s.imageImportBucket,
    };
  }

  async runInWorkspace<T>(id: string | null | undefined, work: () => Promise<T>): Promise<T> {
    if (!id) {
      if (process.env.NODE_ENV === 'test') return work();
      throw new BadRequestException('后台任务缺少冻结的云账号工作空间。');
    }
    const space = await runInSystemCloudWorkspaceScope(() => this.prisma.cloudWorkspace.findUnique({ where: { id } }));
    if (!space || space.archivedAt || !space.accountUid || space.isReadOnly) {
      throw new BadRequestException('后台任务的云账号工作空间未核验或绑定已删除，已保留原任务与资源记录。');
    }
    return runInCloudWorkspace(
      {
        cloudWorkspaceId: space.id,
        provider: space.provider,
        accountUid: space.accountUid,
        isReadOnly: space.isReadOnly,
        actorUserId: 'system:worker',
      },
      work,
    );
  }

  async listExecutionCloudWorkspaces() {
    return runInSystemCloudWorkspaceScope(() => this.prisma.cloudWorkspace.findMany({
      where: { archivedAt: null, isReadOnly: false, provider: { in: ['alibaba_cloud', 'openstack'] }, accountUid: { not: null }, activeCloudAccountContextId: { not: null } },
      select: { id: true, provider: true, accountUid: true, isReadOnly: true }, orderBy: { id: 'asc' },
    }));
  }

  async getBillingReconciliationMode() {
    const scope = getCurrentCloudWorkspaceScope();
    if (!scope || 'system' in scope) return 'legacy' as const;
    return (await this.prisma.cloudWorkspace.findUnique({ where: { id: scope.cloudWorkspaceId } }))?.billingReconciliationMode ?? 'legacy';
  }

  async listWorkspaceAccountContextIds() {
    const scope = getCurrentCloudWorkspaceScope();
    if (!scope || 'system' in scope || !scope.accountUid) throw new BadRequestException('资源核对缺少云账号工作空间。');
    return (await this.prisma.cloudAccountContext.findMany({
      where: { cloudWorkspaceId: scope.cloudWorkspaceId, provider: scope.provider, accountUid: scope.accountUid, status: 'ready' },
      select: { id: true }, orderBy: { id: 'asc' },
    })).map((c) => c.id);
  }

  async runInAccountContext<T>(id: string, work: () => Promise<T>): Promise<T> {
    const scope = getCurrentCloudWorkspaceScope();
    if (!scope || 'system' in scope || scope.isReadOnly) throw new BadRequestException('资源核对缺少已验证云账号工作空间。');
    await this.getAccountContextById(id);
    return runInCloudWorkspace({ ...scope, cloudAccountContextId: id }, work);
  }

  private async readSelectedContext(): Promise<SystemCloudAccountContext | null> {
    const scope = getCurrentCloudWorkspaceScope();
    if (!scope || 'system' in scope) return null;
    const space = await this.prisma.cloudWorkspace.findUnique({ where: { id: scope.cloudWorkspaceId } });
    if (!space || space.archivedAt || space.provider !== scope.provider || space.accountUid !== scope.accountUid) {
      throw new BadRequestException('当前云账号工作空间已变化，请重新选择。');
    }
    const selectedContextId = scope.cloudAccountContextId ?? space.activeCloudAccountContextId;
    if (!selectedContextId) {
      if (space.isReadOnly && !space.accountUid) {
        return {
          provider: space.provider,
          cloudAccountContextId: null,
          accountUid: null,
          accountUidResolved: false,
          defaultRegion: '',
          defaultZoneId: '',
          accessKeyId: '',
          accessKeySecret: '',
          imageImportBucket: '',
        };
      }
      throw new BadRequestException('当前工作空间未绑定可用的云账号配置。');
    }
    const context = await this.getAccountContextById(selectedContextId);
    if (context.provider !== space.provider || context.accountUid !== space.accountUid) throw new BadRequestException('云账号配置与当前数据空间不匹配。');
    return context;
  }

  private resolveSecretValue(nextValue: string | null | undefined, currentValue: string) {
    const normalized = normalizeValue(nextValue);
    return !normalized || normalized === MASKED_SYSTEM_CLOUD_SECRET ? currentValue : normalized;
  }

  private readEnvSnapshot(): SystemCloudConfig {
    return {
      provider: 'alibaba_cloud', defaultRegion: normalizeValue(process.env.ALICLOUD_REGION),
      defaultZoneId: normalizeValue(process.env.ALICLOUD_ZONE_ID), accessKeyId: normalizeValue(process.env.ALICLOUD_ACCESS_KEY),
      accessKeySecret: normalizeValue(process.env.ALICLOUD_SECRET_KEY), imageImportBucket: '',
    };
  }

  private toSnapshot(config: {
    provider: string;
    defaultRegion: string;
    defaultZoneId: string;
    accessKeyId: string;
    accessKeySecret: string;
    imageImportBucket?: string;
  }): SystemCloudConfig {
    if (config.provider !== 'alibaba_cloud') throw new BadRequestException('当前版本尚未开放腾讯云全局活跃配置，请保留阿里云全局账号并通过独立入口验证腾讯云。');
    return {
      provider: 'alibaba_cloud', defaultRegion: normalizeValue(config.defaultRegion), defaultZoneId: normalizeValue(config.defaultZoneId),
      accessKeyId: normalizeValue(config.accessKeyId), accessKeySecret: normalizeValue(config.accessKeySecret), imageImportBucket: normalizeValue(config.imageImportBucket),
    };
  }

  private syncProcessEnv(snapshot: SystemCloudConfig) {
    process.env.ALICLOUD_REGION = snapshot.defaultRegion;
    process.env.ALICLOUD_ZONE_ID = snapshot.defaultZoneId;
    process.env.ALICLOUD_ACCESS_KEY = snapshot.accessKeyId;
    process.env.ALICLOUD_SECRET_KEY = snapshot.accessKeySecret;
  }

  private async getOpenStackInstanceTypeAvailability(input: { cpu: number; memory: number }, context: SystemCloudAccountContext): Promise<InstanceTypeAvailabilitySnapshot> {
    if (!Number.isSafeInteger(input.cpu) || input.cpu <= 0 || !Number.isSafeInteger(input.memory) || input.memory <= 0) {
      throw new BadRequestException('cpu 和 memory 必须是大于 0 的整数');
    }
    if (!context.providerConfig) throw new BadRequestException('OpenStack 账号缺少端点配置，无法查询 Nova Flavor。');
    const client = new OpenStackClient({ ...context.providerConfig, accessKeyId: context.accessKeyId, accessKeySecret: context.accessKeySecret, regionId: context.defaultRegion });
    let flavors;
    try { flavors = await client.listFlavors(context.defaultRegion); }
    catch (error) {
      if (error instanceof OpenStackRequestError) throw new BadRequestException(`OpenStack Flavor 查询失败（${error.code}）。`);
      throw error;
    }
    const matches: InstanceTypeAvailabilityMatch[] = flavors
      .filter((f) => !f.disabled && f.vcpus === input.cpu && f.ram === input.memory * 1024)
      .map((f) => ({ instanceTypeId: f.name || f.id, cpu: f.vcpus, memoryGiB: input.memory, family: 'openstack', generation: '', architecture: 'X86_64' }));
    return {
      cpu: input.cpu, memory: input.memory, regionId: context.defaultRegion, zoneId: context.defaultZoneId,
      exactAvailable: matches.length > 0, matches,
      warning: matches.length > 0 ? null : `当前 OpenStack 区域 ${context.defaultRegion} 未找到精确匹配 ${input.cpu}C${input.memory}G 的可用 Flavor。`,
    };
  }

  private async describeAvailableInstanceTypeIds(accountContext: SystemCloudAccountContext): Promise<string[]> {
    const payload = await readAliyunCapacity<AliyunDescribeAvailableResourceResponse>({
      accessKeyId: accountContext.accessKeyId, accessKeySecret: accountContext.accessKeySecret,
      regionId: accountContext.defaultRegion, action: 'DescribeAvailableResource',
      parameters: {
        ZoneId: accountContext.defaultZoneId, DestinationResource: 'InstanceType', ResourceType: 'instance',
        InstanceChargeType: 'PostPaid', IoOptimized: 'optimized', NetworkCategory: 'vpc',
        SystemDiskCategory: process.env.OPENTOFU_SYSTEM_DISK_CATEGORY || DEFAULT_SYSTEM_DISK_CATEGORY,
      },
    });
    return [...new Set(
      normalizeArray(payload.AvailableZones?.AvailableZone).flatMap((zone) =>
        normalizeArray(zone.AvailableResources?.AvailableResource)
          .filter((r) => r.Type === 'InstanceType')
          .flatMap((r) => normalizeArray(r.SupportedResources?.SupportedResource))
          .filter((r) => r.Status === 'Available' && typeof r.Value === 'string')
          .map((r) => r.Value!.trim())
          .filter(Boolean),
      ),
    )];
  }

  private async describeInstanceTypes(accountContext: SystemCloudAccountContext): Promise<InstanceTypeAvailabilityMatch[]> {
    try {
      const items = await readAllAliyunInstanceTypes({
        accessKeyId: accountContext.accessKeyId, accessKeySecret: accountContext.accessKeySecret,
        regionId: accountContext.defaultRegion, pageSize: ALICLOUD_PAGE_SIZE,
      });
      return items.flatMap((item) => {
        const instanceTypeId = normalizeValue(item.InstanceTypeId);
        const cpu = toNumber(item.CpuCoreCount);
        const memoryGiB = toNumber(item.MemorySize);
        return instanceTypeId && cpu && memoryGiB
          ? [
              {
                instanceTypeId,
                cpu,
                memoryGiB,
                family: normalizeValue(item.InstanceTypeFamily),
                generation: typeof item.Generation === 'string' ? item.Generation.trim() : String(item.Generation ?? ''),
                architecture: normalizeValue(item.CpuArchitecture).toUpperCase(),
              },
            ]
          : [];
      });
    } catch (error) {
      if (error instanceof AliyunPaginationTokenError) throw new BadRequestException('阿里云实例规格目录分页异常，无法确认可用规格。');
      throw error;
    }
  }
}
