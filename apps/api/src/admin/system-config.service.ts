import { BadRequestException, ForbiddenException, Injectable } from '@nestjs/common';
import { getCurrentCloudWorkspaceScope, runInCloudWorkspace, runInSystemCloudWorkspaceScope, type CloudWorkspaceProvider } from '../auth/cloud-workspace-scope';

import { CloudAccountContextsService } from './cloud-account-contexts.service';
import { OpenStackClient, OpenStackRequestError } from './openstack-client';
import type { OpenStackProviderConfig } from './openstack-types';
import { resolvePreferredInstanceTypes } from '../provisioning/instance-type-catalog';
import { PrismaService } from '../database/prisma.service';
import {
  AliyunPaginationTokenError,
  readAliyunCapacity,
  readAllAliyunInstanceTypes,
} from '../provisioning/aliyun-capacity-read';
import { requestTencentCloud, TencentCloudRequestError } from './tencent-cloud-client';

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

type AliyunDescribeAvailableResourceResponse = {
  AvailableZones?: {
    AvailableZone?: AliyunAvailableZone[] | AliyunAvailableZone;
  };
};

type AliyunAvailableZone = {
  AvailableResources?: {
    AvailableResource?: AliyunAvailableResource[] | AliyunAvailableResource;
  };
};

type AliyunAvailableResource = {
  Type?: string;
  SupportedResources?: {
    SupportedResource?: AliyunSupportedResource[] | AliyunSupportedResource;
  };
};

type AliyunSupportedResource = {
  Status?: string;
  Value?: string;
};

function normalizeValue(value: string | null | undefined) {
  return value?.trim() ?? '';
}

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

  async getSnapshot(): Promise<SystemCloudConfig> {
    const selected = await this.readSelectedContext();
    if (selected) {
      if (selected.provider !== 'alibaba_cloud') throw new BadRequestException('该云厂商的资源执行尚未开放。');
      return { ...selected, provider: 'alibaba_cloud' };
    }
    const activeContext = await this.prisma.cloudAccountContext.findFirst({
      where: { isActive: true, status: 'ready' },
      orderBy: { updatedAt: 'desc' },
    });

    if (activeContext) {
      const snapshot = this.toSnapshot({
        provider: activeContext.provider,
        defaultRegion: activeContext.regionId,
        defaultZoneId: activeContext.zoneId,
        accessKeyId: activeContext.accessKeyId,
        accessKeySecret: typeof activeContext.accessKeySecret === 'string' && activeContext.accessKeySecret.startsWith('cloud-credential:v1:')
          ? (await this.cloudAccountContextsService.getCredentials(activeContext.id)).accessKeySecret : activeContext.accessKeySecret,
        imageImportBucket: activeContext.imageImportBucket,
      });
      this.syncProcessEnv(snapshot);
      return snapshot;
    }

    const existing = await this.prisma.systemCloudConfig.findUnique({
      where: { id: SYSTEM_CLOUD_CONFIG_ROW_ID },
    });

    if (existing) {
      const snapshot = this.toSnapshot(existing);
      this.syncProcessEnv(snapshot);
      return snapshot;
    }

    const snapshot = this.readEnvSnapshot();
    await this.prisma.systemCloudConfig.upsert({
      where: { id: SYSTEM_CLOUD_CONFIG_ROW_ID },
      update: {
        ...this.toPersistedSnapshot(snapshot),
      },
      create: {
        id: SYSTEM_CLOUD_CONFIG_ROW_ID,
        ...this.toPersistedSnapshot(snapshot),
      },
    });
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
      const next = { provider: 'alibaba_cloud' as const,
        regionId: payload.defaultRegion !== undefined ? normalizeValue(payload.defaultRegion) : current.defaultRegion,
        zoneId: payload.defaultZoneId !== undefined ? normalizeValue(payload.defaultZoneId) : current.defaultZoneId,
        accessKeyId: payload.accessKeyId !== undefined ? normalizeValue(payload.accessKeyId) : current.accessKeyId,
        accessKeySecret: this.resolveSecretValue(payload.accessKeySecret, current.accessKeySecret),
        imageImportBucket: payload.imageImportBucket !== undefined ? normalizeValue(payload.imageImportBucket) : current.imageImportBucket,
        cloudWorkspaceId: scope.cloudWorkspaceId };
      const saved = await this.cloudAccountContextsService.saveAccountBinding(!next.zoneId && !payload.defaultRegion && !payload.defaultZoneId
        ? { ...next, regionId: undefined, zoneId: undefined } : next);
      return { provider: 'alibaba_cloud', defaultRegion: saved.regionId, defaultZoneId: saved.zoneId,
        accessKeyId: next.accessKeyId, accessKeySecret: next.accessKeySecret, imageImportBucket: saved.imageImportBucket };
    }
    const current = await this.getSnapshot();
    const snapshot: SystemCloudConfig = {
      provider: 'alibaba_cloud',
      defaultRegion:
        payload.defaultRegion !== undefined ? normalizeValue(payload.defaultRegion) : current.defaultRegion,
      defaultZoneId:
        payload.defaultZoneId !== undefined ? normalizeValue(payload.defaultZoneId) : current.defaultZoneId,
      accessKeyId: payload.accessKeyId !== undefined ? normalizeValue(payload.accessKeyId) : current.accessKeyId,
      accessKeySecret: this.resolveSecretValue(payload.accessKeySecret, current.accessKeySecret),
      imageImportBucket:
        payload.imageImportBucket !== undefined ? normalizeValue(payload.imageImportBucket) : current.imageImportBucket,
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
    const activeContext = await this.prisma.cloudAccountContext.findFirst({
      where: { isActive: true, status: 'ready' },
      orderBy: { updatedAt: 'desc' },
    });

    if (activeContext) {
      const snapshot = this.toSnapshot({
        provider: activeContext.provider,
        defaultRegion: activeContext.regionId,
        defaultZoneId: activeContext.zoneId,
        accessKeyId: activeContext.accessKeyId,
        accessKeySecret: typeof activeContext.accessKeySecret === 'string' && activeContext.accessKeySecret.startsWith('cloud-credential:v1:')
          ? (await this.cloudAccountContextsService.getCredentials(activeContext.id)).accessKeySecret : activeContext.accessKeySecret,
        imageImportBucket: activeContext.imageImportBucket,
      });
      return {
        ...snapshot,
        cloudAccountContextId: activeContext.id,
        accountUid: activeContext.accountUid,
        accountUidResolved: true,
      };
    }

    const snapshot = await this.getSnapshot();

    return {
      ...snapshot,
      cloudAccountContextId: null,
      accountUid: null,
      accountUidResolved: false,
    };
  }

  async getInstanceTypeAvailability(input: {
    cpu: number;
    memory: number;
    platformImageAssetId?: string;
  }): Promise<InstanceTypeAvailabilitySnapshot> {
    let accountContext = await this.getSelectedAccountContext();
    if (input.platformImageAssetId) {
      const scope = getCurrentCloudWorkspaceScope();
      const image = await this.prisma.platformImageAsset.findFirst({ where: { id: input.platformImageAssetId, enabled: true,
        provider: accountContext.provider, accountUid: accountContext.accountUid,
        OR: [{ visibility: 'platform' }, ...(scope && !('system' in scope) && scope.actorUserId ? [{ ownerUserId: scope.actorUserId }] : [])] },
        select: { regionId: true } });
      if (!image) throw new BadRequestException('所选镜像不可用。');
      accountContext = await this.getExecutionAccountContext({ regionId: image.regionId });
    }
    return this.getInstanceTypeAvailabilityInContext(input, accountContext);
  }

  async getInstanceTypeAvailabilityInContext(input: { cpu: number; memory: number }, accountContext: SystemCloudAccountContext): Promise<InstanceTypeAvailabilitySnapshot> {
    if (accountContext.provider === 'tencent_cloud') {
      return this.getTencentInstanceTypeAvailability(input, accountContext);
    }
    if (accountContext.provider === 'openstack') {
      return this.getOpenStackInstanceTypeAvailability(input, accountContext);
    }
    const supportedInstanceTypeIds = new Set(resolvePreferredInstanceTypes(input.cpu, input.memory));

    if (supportedInstanceTypeIds.size === 0) {
      return {
        cpu: input.cpu,
        memory: input.memory,
        regionId: accountContext.defaultRegion,
        zoneId: accountContext.defaultZoneId,
        exactAvailable: false,
        matches: [],
        warning: `平台单实例执行器不支持 ${input.cpu}C${input.memory}G 规格。`,
      };
    }

    const [availableResult, instanceTypesResult] = await Promise.allSettled([
      this.describeAvailableInstanceTypeIds(accountContext),
      this.describeInstanceTypes(accountContext),
    ]);
    if (availableResult.status === 'rejected') {
      throw availableResult.reason;
    }
    const availableInstanceTypeIds = new Set(availableResult.value);

    if (availableInstanceTypeIds.size === 0) {
      return {
        cpu: input.cpu,
        memory: input.memory,
        regionId: accountContext.defaultRegion,
        zoneId: accountContext.defaultZoneId,
        exactAvailable: false,
        matches: [],
        warning: `当前默认可用区 ${accountContext.defaultZoneId} 没有可售的 X86 按量付费实例规格。`,
      };
    }

    if (instanceTypesResult.status === 'rejected') {
      throw instanceTypesResult.reason;
    }
    const instanceTypes = instanceTypesResult.value;

    const matches = instanceTypes.filter((item) => {
      if (!availableInstanceTypeIds.has(item.instanceTypeId)) {
        return false;
      }

      if (!isX86Architecture(item.architecture)) {
        return false;
      }

      return (
        supportedInstanceTypeIds.has(item.instanceTypeId) &&
        item.cpu === input.cpu &&
        item.memoryGiB === input.memory
      );
    });

    return {
      cpu: input.cpu,
      memory: input.memory,
      regionId: accountContext.defaultRegion,
      zoneId: accountContext.defaultZoneId,
      exactAvailable: matches.length > 0,
      matches,
      warning:
        matches.length > 0
          ? null
          : `当前默认可用区 ${accountContext.defaultZoneId} 没有可供单实例执行器使用的 ${input.cpu}C${input.memory}G X86 按量付费实例规格。`,
    };
  }

  async getAccountContextById(id: string): Promise<SystemCloudAccountContext> {
    const context = await this.cloudAccountContextsService.getCredentials(id, { requireReady: true });
    return { provider: context.provider, cloudAccountContextId: context.id,
      accountUid: context.accountUid, accountUidResolved: true,
      defaultRegion: context.regionId, defaultZoneId: context.zoneId,
      accessKeyId: context.accessKeyId, accessKeySecret: context.accessKeySecret,
      imageImportBucket: context.imageImportBucket,
      ...(context.providerConfig ? { providerConfig: context.providerConfig } : {}) };
  }

  async getSelectedAccountContext(): Promise<SystemCloudAccountContext> {
    return await this.readSelectedContext() ?? this.getAccountContext();
  }

  async getExecutionAccountContext(options: { cloudAccountContextId?: string | null; regionId?: string } = {}): Promise<SystemCloudAccountContext> {
    const scope = getCurrentCloudWorkspaceScope();
    if (scope && !('system' in scope) && scope.isReadOnly) {
      throw new BadRequestException('历史待核验空间不能执行云资源操作。');
    }
    const hasFrozenContext = Object.hasOwn(options, 'cloudAccountContextId');
    if (hasFrozenContext && (typeof options.cloudAccountContextId !== 'string'
      || !options.cloudAccountContextId.trim() || options.cloudAccountContextId.length > 192)) {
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
    if (!context.cloudAccountContextId || !context.accountUidResolved || !context.accountUid
      || !context.defaultRegion || !context.defaultZoneId
      || !context.accessKeyId || !context.accessKeySecret) {
      throw new BadRequestException('云资源执行缺少已验证且冻结的云账号配置。');
    }
    if (scope && !('system' in scope)
      && (context.provider !== scope.provider || context.accountUid !== scope.accountUid)) {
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
    const snapshot = await this.getSelectedAccountContext();
    return { provider: snapshot.provider, defaultRegion: snapshot.defaultRegion, defaultZoneId: snapshot.defaultZoneId,
      accessKeyId: snapshot.accessKeyId ? '********' : '', accessKeySecret: snapshot.accessKeySecret ? '********' : '',
      imageImportBucket: snapshot.imageImportBucket };
  }

  async runInWorkspace<T>(id: string | null | undefined, work: () => Promise<T>): Promise<T> {
    if (!id) {
      if (process.env.NODE_ENV === 'test') return work();
      throw new BadRequestException('后台任务缺少冻结的云账号工作空间。');
    }
    const space = await runInSystemCloudWorkspaceScope(() => this.prisma.cloudWorkspace.findUnique({ where: { id } }));
    if (!space || space.archivedAt || !space.accountUid || space.isReadOnly) throw new BadRequestException('后台任务的云账号工作空间未核验或绑定已删除，已保留原任务与资源记录。');
    return runInCloudWorkspace({ cloudWorkspaceId: space.id, provider: space.provider, accountUid: space.accountUid,
      isReadOnly: space.isReadOnly, actorUserId: 'system:worker' }, work);
  }

  async listExecutionCloudWorkspaces() {
    return runInSystemCloudWorkspaceScope(() => this.prisma.cloudWorkspace.findMany({
      where: { archivedAt: null, isReadOnly: false, provider: { in: ['alibaba_cloud', 'tencent_cloud', 'openstack'] }, accountUid: { not: null }, activeCloudAccountContextId: { not: null } },
      select: { id: true, provider: true, accountUid: true, isReadOnly: true }, orderBy: { id: 'asc' },
    }));
  }

  async getBillingReconciliationMode() {
    const scope = getCurrentCloudWorkspaceScope();
    if (!scope || 'system' in scope) return 'legacy' as const;
    const row = await this.prisma.cloudWorkspace.findUnique({ where: { id: scope.cloudWorkspaceId } });
    return row?.billingReconciliationMode ?? 'legacy';
  }

  async listWorkspaceAccountContextIds() {
    const scope = getCurrentCloudWorkspaceScope();
    if (!scope || 'system' in scope || !scope.accountUid) throw new BadRequestException('资源核对缺少云账号工作空间。');
    return (await this.prisma.cloudAccountContext.findMany({
      where: { cloudWorkspaceId: scope.cloudWorkspaceId, provider: scope.provider, accountUid: scope.accountUid, status: 'ready' },
      select: { id: true }, orderBy: { id: 'asc' },
    })).map(context => context.id);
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
      if (space.isReadOnly && !space.accountUid) return { provider: space.provider, cloudAccountContextId: null,
        accountUid: null, accountUidResolved: false, defaultRegion: '', defaultZoneId: '', accessKeyId: '', accessKeySecret: '', imageImportBucket: '' };
      throw new BadRequestException('当前工作空间未绑定可用的云账号配置。');
    }
    const context = await this.getAccountContextById(selectedContextId);
    if (context.provider !== space.provider || context.accountUid !== space.accountUid) throw new BadRequestException('云账号配置与当前数据空间不匹配。');
    return context;
  }

  private resolveSecretValue(nextValue: string | null | undefined, currentValue: string) {
    const normalized = normalizeValue(nextValue);

    if (!normalized || normalized === MASKED_SYSTEM_CLOUD_SECRET) {
      return currentValue;
    }

    return normalized;
  }

  private readEnvSnapshot(): SystemCloudConfig {
    return {
      provider: 'alibaba_cloud',
      defaultRegion: normalizeValue(process.env.ALICLOUD_REGION),
      defaultZoneId: normalizeValue(process.env.ALICLOUD_ZONE_ID),
      accessKeyId: normalizeValue(process.env.ALICLOUD_ACCESS_KEY),
      accessKeySecret: normalizeValue(process.env.ALICLOUD_SECRET_KEY),
      imageImportBucket: '',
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
    if (config.provider !== 'alibaba_cloud') {
      throw new BadRequestException('当前版本尚未开放腾讯云全局活跃配置，请保留阿里云全局账号并通过独立入口验证腾讯云。');
    }
    return {
      provider: 'alibaba_cloud',
      defaultRegion: normalizeValue(config.defaultRegion),
      defaultZoneId: normalizeValue(config.defaultZoneId),
      accessKeyId: normalizeValue(config.accessKeyId),
      accessKeySecret: normalizeValue(config.accessKeySecret),
      imageImportBucket: normalizeValue(config.imageImportBucket),
    };
  }

  private toPersistedSnapshot(snapshot: SystemCloudConfig) {
    return {
      provider: snapshot.provider,
      defaultRegion: snapshot.defaultRegion,
      defaultZoneId: snapshot.defaultZoneId,
      accessKeyId: snapshot.accessKeyId,
      accessKeySecret: snapshot.accessKeySecret,
    };
  }

  private syncProcessEnv(snapshot: SystemCloudConfig) {
    process.env.ALICLOUD_REGION = snapshot.defaultRegion;
    process.env.ALICLOUD_ZONE_ID = snapshot.defaultZoneId;
    process.env.ALICLOUD_ACCESS_KEY = snapshot.accessKeyId;
    process.env.ALICLOUD_SECRET_KEY = snapshot.accessKeySecret;
  }

  private async getOpenStackInstanceTypeAvailability(
    input: { cpu: number; memory: number },
    context: SystemCloudAccountContext,
  ): Promise<InstanceTypeAvailabilitySnapshot> {
    if (!Number.isSafeInteger(input.cpu) || input.cpu <= 0 || !Number.isSafeInteger(input.memory) || input.memory <= 0) {
      throw new BadRequestException('cpu 和 memory 必须是大于 0 的整数');
    }
    if (!context.providerConfig) {
      throw new BadRequestException('OpenStack 账号缺少端点配置，无法查询 Nova Flavor。');
    }
    const client = new OpenStackClient({
      ...context.providerConfig,
      accessKeyId: context.accessKeyId,
      accessKeySecret: context.accessKeySecret,
      regionId: context.defaultRegion,
    });
    let flavors;
    try {
      flavors = await client.listFlavors(context.defaultRegion);
    } catch (error) {
      if (error instanceof OpenStackRequestError) {
        throw new BadRequestException(`OpenStack Flavor 查询失败（${error.code}）。`);
      }
      throw error;
    }
    const targetRamMiB = input.memory * 1024;
    const matches: InstanceTypeAvailabilityMatch[] = flavors
      .filter((flavor) => !flavor.disabled && flavor.vcpus === input.cpu && flavor.ram === targetRamMiB)
      .map((flavor) => ({
        instanceTypeId: flavor.name || flavor.id,
        cpu: flavor.vcpus,
        memoryGiB: input.memory,
        family: 'openstack',
        generation: '',
        architecture: 'X86_64',
      }));
    return {
      cpu: input.cpu,
      memory: input.memory,
      regionId: context.defaultRegion,
      zoneId: context.defaultZoneId,
      exactAvailable: matches.length > 0,
      matches,
      warning: matches.length > 0
        ? null
        : `当前 OpenStack 区域 ${context.defaultRegion} 未找到精确匹配 ${input.cpu}C${input.memory}G 的可用 Flavor。`,
    };
  }

  private async getTencentInstanceTypeAvailability(input: { cpu: number; memory: number }, context: SystemCloudAccountContext): Promise<InstanceTypeAvailabilitySnapshot> {
    if (!Number.isSafeInteger(input.cpu) || input.cpu <= 0 || !Number.isSafeInteger(input.memory) || input.memory <= 0) {
      throw new BadRequestException('cpu 和 memory 必须是大于 0 的整数');
    }
    let payload: { InstanceTypeQuotaSet?: unknown };
    try {
      payload = await requestTencentCloud({
        service: 'cvm', version: '2017-03-12', action: 'DescribeZoneInstanceConfigInfos',
        regionId: context.defaultRegion, accessKeyId: context.accessKeyId, accessKeySecret: context.accessKeySecret,
        parameters: { Filters: [
          { Name: 'zone', Values: [context.defaultZoneId] },
          { Name: 'instance-charge-type', Values: ['POSTPAID_BY_HOUR'] },
        ] },
      });
    } catch (error) {
      if (error instanceof TencentCloudRequestError) throw new BadRequestException(`腾讯云可售机型查询失败（${error.code}）。`);
      throw error;
    }
    if (!Array.isArray(payload.InstanceTypeQuotaSet)) {
      throw new BadRequestException('腾讯云可售机型响应无效，无法确认库存。');
    }
    const matches: InstanceTypeAvailabilityMatch[] = [];
    const seen = new Set<string>();
    for (const raw of payload.InstanceTypeQuotaSet) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new BadRequestException('腾讯云可售机型响应无效，无法确认库存。');
      const item = raw as { Zone?: unknown; InstanceType?: unknown; InstanceChargeType?: unknown; Status?: unknown; Cpu?: unknown; Memory?: unknown; InstanceFamily?: unknown; CpuType?: unknown };
      if (item.Zone !== context.defaultZoneId || item.InstanceChargeType !== 'POSTPAID_BY_HOUR'
        || item.Status !== 'SELL' || item.Cpu !== input.cpu || item.Memory !== input.memory) continue;
      if (typeof item.InstanceType !== 'string' || !/^[A-Za-z0-9]+\.[A-Za-z0-9]+$/.test(item.InstanceType)) {
        throw new BadRequestException('腾讯云可售机型响应缺少准确的实例规格。');
      }
      if (seen.has(item.InstanceType)) continue;
      seen.add(item.InstanceType);
      const processor = typeof item.CpuType === 'string' ? item.CpuType : '';
      matches.push({
        instanceTypeId: item.InstanceType, cpu: input.cpu, memoryGiB: input.memory,
        family: typeof item.InstanceFamily === 'string' ? item.InstanceFamily : '', generation: '',
        architecture: /\b(?:intel|amd|hygon)\b/i.test(processor) ? 'X86_64' : /\b(?:arm|ampere)\b/i.test(processor) ? 'ARM64' : 'UNKNOWN',
      });
    }
    return {
      cpu: input.cpu, memory: input.memory, regionId: context.defaultRegion, zoneId: context.defaultZoneId,
      exactAvailable: matches.length > 0, matches,
      warning: matches.length ? '腾讯云机型库存已核验；创建前会再次校验所选账号、镜像与规格。' : `当前腾讯云可用区 ${context.defaultZoneId} 没有可售的 ${input.cpu}C${input.memory}G 按量付费实例规格。`,
    };
  }

  private async describeAvailableInstanceTypeIds(
    accountContext: SystemCloudAccountContext,
  ): Promise<string[]> {
    const payload = await readAliyunCapacity<AliyunDescribeAvailableResourceResponse>({
      accessKeyId: accountContext.accessKeyId,
      accessKeySecret: accountContext.accessKeySecret,
      regionId: accountContext.defaultRegion,
      action: 'DescribeAvailableResource',
      parameters: {
        ZoneId: accountContext.defaultZoneId,
        DestinationResource: 'InstanceType',
        ResourceType: 'instance',
        InstanceChargeType: 'PostPaid',
        IoOptimized: 'optimized',
        NetworkCategory: 'vpc',
        SystemDiskCategory: process.env.OPENTOFU_SYSTEM_DISK_CATEGORY || DEFAULT_SYSTEM_DISK_CATEGORY,
      },
    });

    const availableZones = normalizeArray(payload.AvailableZones?.AvailableZone);

    return [
      ...new Set(
        availableZones.flatMap((zone) =>
          normalizeArray(zone.AvailableResources?.AvailableResource)
            .filter((resource) => resource.Type === 'InstanceType')
            .flatMap((resource) => normalizeArray(resource.SupportedResources?.SupportedResource))
            .filter((resource) => resource.Status === 'Available' && typeof resource.Value === 'string')
            .map((resource) => resource.Value!.trim())
            .filter(Boolean),
        ),
      ),
    ];
  }

  private async describeInstanceTypes(
    accountContext: SystemCloudAccountContext,
  ): Promise<InstanceTypeAvailabilityMatch[]> {
    try {
      const instanceTypes = await readAllAliyunInstanceTypes({
        accessKeyId: accountContext.accessKeyId,
        accessKeySecret: accountContext.accessKeySecret,
        regionId: accountContext.defaultRegion,
        pageSize: ALICLOUD_PAGE_SIZE,
      });

      return instanceTypes
        .map((item) => {
          const instanceTypeId = normalizeValue(item.InstanceTypeId);
          const cpu = toNumber(item.CpuCoreCount);
          const memoryGiB = toNumber(item.MemorySize);

          if (!instanceTypeId || !cpu || !memoryGiB) {
            return null;
          }

          return {
            instanceTypeId,
            cpu,
            memoryGiB,
            family: normalizeValue(item.InstanceTypeFamily),
            generation: typeof item.Generation === 'string' ? item.Generation.trim() : String(item.Generation ?? ''),
            architecture: normalizeValue(item.CpuArchitecture).toUpperCase(),
          } satisfies InstanceTypeAvailabilityMatch;
        })
        .filter((item): item is InstanceTypeAvailabilityMatch => item !== null);
    } catch (error) {
      if (error instanceof AliyunPaginationTokenError) {
        throw new BadRequestException('阿里云实例规格目录分页异常，无法确认可用规格。');
      }
      throw error;
    }
  }


}

function normalizeArray<T>(value: T | T[] | null | undefined) {
  if (!value) {
    return [] as T[];
  }

  return Array.isArray(value) ? value : [value];
}

function toNumber(value: number | string | undefined) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }

  if (typeof value === 'string') {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : 0;
  }

  return 0;
}


function isX86Architecture(value: string) {
  return value.toUpperCase().includes('X86');
}
