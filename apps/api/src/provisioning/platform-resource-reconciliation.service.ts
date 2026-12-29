import { createHash, randomUUID } from 'node:crypto';

import { Injectable, Logger, Optional } from '@nestjs/common';

import type { BillingLedgerResourceRecord, ProvisionJobRecord, RangeInstanceRecord } from '../admin/admin-record.types';
import { PrismaService } from '../database/prisma.service';
import { AdminTransactionsService } from '../database/admin-transactions.service';
import { findBillingLedgerResourceQuery, upsertCloudResourceDriftQuery } from '../database/admin-queries';
import { buildAliyunTagParameters } from '../admin/billing-tagging';
import { syncRangeInstanceBillingLedger } from '../admin/billing-ledger-sync';
import { buildAliyunArrayParameters, buildAliyunSignedRpcQuery } from '../admin/aliyun-rpc-client';
import {
  isProtectedOpenStackContainerHost,
  verifyOpenStackAccountIdentity,
} from '../admin/openstack-account-client';
import { OpenStackRequestError } from '../admin/openstack-client';
import type { OpenStackProviderConfig } from '../admin/openstack-types';
import { SystemConfigService, type SystemCloudAccountContext } from '../admin/system-config.service';
import { readRecordedDisks } from '../admin/instance-disk-inventory';

const ALICLOUD_ECS_API_VERSION = '2014-05-26';
const ALICLOUD_SIGNATURE_METHOD = 'HMAC-SHA1';
const ALICLOUD_SIGNATURE_VERSION = '1.0';
const ALICLOUD_PAGE_SIZE = 100;

const safeAliyunErrorCodes = new Set(['InvalidAccessKeyId.NotFound', 'InvalidAccessKeyId', 'InvalidAccessKeySecret',
  'SignatureDoesNotMatch', 'SignatureNonceUsed', 'SignatureExpired', 'Forbidden', 'Forbidden.RAM', 'Forbidden.SubUser',
  'Forbidden.RiskControl', 'Throttling', 'Throttling.User', 'Throttling.Api', 'InvalidRegionId', 'InvalidRegionId.NotFound',
  'InvalidAction.NotFound', 'InvalidVersion', 'MissingParameter', 'InvalidParameter', 'InternalError', 'ServiceUnavailable']);
export class AliyunResourceRequestError extends Error {
  readonly code: string;
  readonly action: string;
  readonly regionId: string | undefined;
  constructor(action: string, readonly httpStatus: number, regionId: string, body: unknown) {
    super(`Aliyun resource query failed with status ${httpStatus}`);
    this.name = 'AliyunResourceRequestError';
    this.action = ['DescribeInstances', 'DescribeDisks', 'TagResources'].includes(action) ? action : 'EcsRequest';
    this.regionId = /^(cn|ap|eu|us|me|na|sa)-[a-z0-9-]{1,48}$/.test(regionId) ? regionId : undefined;
    const code = body && typeof body === 'object' && !Array.isArray(body) ? (body as Record<string, unknown>).Code : null;
    this.code = typeof code === 'string' && safeAliyunErrorCodes.has(code) ? code : `ALIYUN_HTTP_${httpStatus}`;
  }
}

export type AliyunEcsCredentials = {
  provider?: 'alibaba_cloud' | 'tencent_cloud' | 'openstack';
  accessKeyId: string;
  accessKeySecret: string;
  regionId: string;
  accountUid?: string | null;
  cloudAccountContextId?: string | null;
  accountUidResolved?: boolean;
  providerConfig?: OpenStackProviderConfig | null;
};

export type AliyunEcsInstanceResource = {
  instanceId: string;
  diskIds: string[];
  tags: Record<string, string>;
};

type AliyunDescribeInstancesResponse = {
  TotalCount?: number | string;
  Instances?: {
    Instance?: AliyunInstance[] | AliyunInstance;
  };
};

type AliyunInstance = {
  InstanceId?: string;
  Tags?: {
    Tag?: Array<{ TagKey?: string; TagValue?: string }> | { TagKey?: string; TagValue?: string };
  };
};

@Injectable()
export class AliyunEcsResourceClient {
  constructor(private readonly systemConfigService: SystemConfigService) {}

  async getDefaultCredentials(): Promise<AliyunEcsCredentials | null> {
    const config = await this.systemConfigService.getExecutionAccountContext();
    const accessKeyId = config.accessKeyId.trim();
    const accessKeySecret = config.accessKeySecret.trim();

    if (!accessKeyId || !accessKeySecret) {
      return null;
    }

    return {
      provider: config.provider,
      accessKeyId,
      accessKeySecret,
      regionId: config.defaultRegion,
      accountUid: config.accountUid,
      cloudAccountContextId: config.cloudAccountContextId,
      accountUidResolved: config.accountUidResolved,
      providerConfig: config.providerConfig ?? null,
    };
  }

  async describeInstances(
    credentials: AliyunEcsCredentials,
    instanceIds: string[],
  ): Promise<AliyunEcsInstanceResource[]> {
    if (instanceIds.length === 0) {
      return [];
    }

    const response = await this.performRequest<AliyunDescribeInstancesResponse>({
      credentials,
      action: 'DescribeInstances',
      parameters: {
        InstanceIds: JSON.stringify(instanceIds),
      },
    });

    return normalizeInstances(response);
  }

  async listPlatformManagedInstances(credentials: AliyunEcsCredentials): Promise<AliyunEcsInstanceResource[]> {
    const [managed, legacy] = await Promise.all([
      this.listInstancesByTag(credentials, 'PlatformManaged', 'true'),
      this.listInstancesByTag(credentials, 'CreatedBy', 'cyber-range-platform'),
    ]);

    return [...new Map([...managed, ...legacy].map((instance) => [instance.instanceId, instance])).values()];
  }

  async verifyRecordedDisks(credentials: AliyunEcsCredentials, instance: RangeInstanceRecord, cloudInstanceId: string) {
    const ids = recordedHostDiskIds(instance, cloudInstanceId);
    if (!ids.length || !Object.values(instance.resourceSummary?.diskInventoryHostIds ?? {}).includes(cloudInstanceId)) return false;
    const expected = { CreatedBy:'cyber-range-platform',RangeInstanceId:instance.id,PlatformScope:instance.ownerUserId?'user':'platform',
      CloudAccountUid:credentials.accountUid,CloudAccountContextId:credentials.cloudAccountContextId,
      ...(instance.ownerUserId ? {PlatformUserId:instance.ownerUserId} : {}) };
    const disks = await readRecordedDisks((action, parameters) => this.performRequest({credentials,action,parameters}), ids);
    if (disks.length !== ids.length) return false;
    return disks.every(disk => {
      const rows = disk.Tags?.Tag ?? [];
      if (!Array.isArray(rows) || rows.some(tag => !tag || typeof tag.TagKey !== 'string' || typeof tag.TagValue !== 'string')
        || new Set(rows.map(tag=>tag.TagKey)).size !== rows.length) return false;
      const tags = Object.fromEntries(rows.map(tag=>[tag.TagKey,tag.TagValue]));
      return disk.InstanceId === cloudInstanceId && ['system','data'].includes(disk.Type)
        && !(instance.ownerUserId === null && tags.PlatformUserId)
        && Object.entries(expected).every(([key,value])=>tags[key] === undefined || tags[key] === value);
    });
  }

  async tagResources(input: {
    credentials: AliyunEcsCredentials;
    resourceType: 'disk' | 'image' | 'snapshot';
    resourceIds: string[];
    tags: Record<string, string>;
  }) {
    if (input.resourceIds.length === 0) {
      return;
    }

    await this.performRequest({
      credentials: input.credentials,
      action: 'TagResources',
      parameters: {
        ResourceType: input.resourceType,
        ...buildAliyunArrayParameters('ResourceId', input.resourceIds),
        ...buildAliyunTagParameters(input.tags),
      },
    });
  }

  private async listInstancesByTag(
    credentials: AliyunEcsCredentials,
    tagKey: string,
    tagValue: string,
  ): Promise<AliyunEcsInstanceResource[]> {
    const instances: AliyunEcsInstanceResource[] = [];
    let pageNumber = 1;
    let totalCount = 0;

    do {
      const response = await this.performRequest<AliyunDescribeInstancesResponse>({
        credentials,
        action: 'DescribeInstances',
        parameters: {
          'Tag.1.Key': tagKey,
          'Tag.1.Value': tagValue,
          PageNumber: String(pageNumber),
          PageSize: String(ALICLOUD_PAGE_SIZE),
        },
      });
      instances.push(...normalizeInstances(response));
      totalCount = normalizeNumber(response.TotalCount);
      pageNumber += 1;
    } while ((pageNumber - 1) * ALICLOUD_PAGE_SIZE < totalCount);

    return instances;
  }

  private async performRequest<ResponsePayload>(input: {
    credentials: AliyunEcsCredentials;
    action: string;
    parameters?: Record<string, string>;
  }): Promise<ResponsePayload> {
    if (input.credentials.provider && input.credentials.provider !== 'alibaba_cloud') {
      throw new Error(`${input.credentials.provider} credentials cannot be sent to the Aliyun resource API`);
    }
    const query = buildAliyunSignedRpcQuery({
      action: input.action,
      accessKeyId: input.credentials.accessKeyId,
      accessKeySecret: input.credentials.accessKeySecret,
      service: 'ecs',
      regionId: input.credentials.regionId,
      parameters: input.parameters,
    });
    const response = await fetch(`https://ecs.${input.credentials.regionId}.aliyuncs.com/?${query}`, {
      signal: AbortSignal.timeout(30_000),
    });

    if (!response.ok) {
      throw new AliyunResourceRequestError(input.action, response.status, input.credentials.regionId, await response.json().catch(() => null));
    }

    return (await response.json()) as ResponsePayload;
  }
}

@Injectable()
export class PlatformResourceReconciliationService {
  private readonly logger = new Logger(PlatformResourceReconciliationService.name);
  private readonly adminTx: AdminTransactionsService;

  constructor(
    private readonly prisma: PrismaService,
    private readonly aliyunEcsResourceClient: AliyunEcsResourceClient,
    @Optional() adminTx?: AdminTransactionsService,
  ) {
    this.adminTx = adminTx ?? new AdminTransactionsService(prisma);
  }

  async reconcile(now: Date = new Date()) {
    const credentials = await this.aliyunEcsResourceClient.getDefaultCredentials();

    if (!credentials) {
      return { recovered: 0, drifts: 0, skipped: true };
    }

    if (credentials.provider === 'openstack') return this.reconcileOpenStack(credentials, now);
    if (credentials.provider && credentials.provider !== 'alibaba_cloud') return { recovered: 0, drifts: 0, skipped: true };
    const cloudReadStartedAt = new Date();
    const [instances, cloudInstances] = await Promise.all([
      this.prisma.rangeInstance.findMany({ orderBy: { createdAt: 'desc' } }) as unknown as Promise<RangeInstanceRecord[]>,
      this.aliyunEcsResourceClient.listPlatformManagedInstances(credentials),
    ]);
    const platformInstancesById = new Map(instances.map((instance) => [instance.id, instance]));
    let recovered = 0;
    let drifts = 0;

    for (const cloudInstance of cloudInstances) {
      const rangeInstanceId = readTag(cloudInstance.tags, 'RangeInstanceId');

      if (!rangeInstanceId) {
        drifts += 1;
        await this.recordDrift({
          cloudInstance,
          reason: 'Platform-managed ECS has no RangeInstanceId tag and cannot be matched to a platform record.',
          regionId: credentials.regionId,
          observedAt: now,
        });
        continue;
      }

      const platformInstance = platformInstancesById.get(rangeInstanceId);

      if (!platformInstance) {
        drifts += 1;
        await this.recordDrift({
          cloudInstance,
          rangeInstanceId,
          reason: 'Platform-managed ECS references a RangeInstanceId that does not exist in the platform database.',
          regionId: credentials.regionId,
          observedAt: now,
        });
        continue;
      }

      if (platformInstance.instanceMode === 'single' && platformInstance.singleInstanceConfig?.executionBackend === 'opentofu') {
        const disksVerified = await this.verifySavedDisks(credentials, platformInstance, cloudInstance.instanceId);
        const result = await this.reconcileCompletedOpenTofuMember(credentials, platformInstance.id, cloudInstance, now, cloudReadStartedAt, disksVerified);
        recovered += result.recovered;
        drifts += result.drifts;
        continue;
      }

      // Legacy/range observations never rewrite lifecycle state or cloud tags outside a fenced provisioning job.
      const current = await this.prisma.rangeInstance.findUnique({ where: { id: platformInstance.id } }) as unknown as RangeInstanceRecord | null;
      if (!current || current.updatedAt > cloudReadStartedAt || !current.lastJobId) continue;
      const lastJob = await this.prisma.provisionJob.findUnique({ where: { id: current.lastJobId } }) as unknown as ProvisionJobRecord | null;
      if (!lastJob || !['succeeded','failed'].includes(lastJob.status)) continue;
      const source = current.instanceMode === 'range' ? current.resourceSummary?.executionContext : current.singleInstanceConfig;
      const boundContext = source?.cloudAccountContextId;
      const boundUid = source?.cloudAccountUid;
      const tags = cloudInstance.tags;
      const hostKey = readTag(tags, 'PlatformHostKey');
      const owned = credentials.accountUidResolved && credentials.accountUid && credentials.cloudAccountContextId
        && boundContext === credentials.cloudAccountContextId && boundUid === credentials.accountUid
        && source?.regionId === credentials.regionId && tags.CloudAccountContextId === boundContext && tags.CloudAccountUid === boundUid
        && tags.CreatedBy === 'cyber-range-platform' && tags.PlatformManaged === 'true'
        && tags.RangeInstanceId === current.id && (tags.PlatformUserId ?? null) === current.ownerUserId
        && tags.PlatformScope === (current.ownerUserId ? 'user' : 'platform') && tags.PlatformResourceType === 'ecs'
        && (current.instanceMode !== 'single' || tags.SingleInstanceBatchId === current.singleInstanceBatchId);
      const idsMatch = hostKey && current.resourceSummary?.hostIds?.[hostKey] === cloudInstance.instanceId
        && owned && await this.verifySavedDisks(credentials, current, cloudInstance.instanceId);
      const ledgers = owned && idsMatch
        ? (await this.prisma.billingLedgerResource.findMany({ where: { rangeInstanceId: current.id }, orderBy: { createdAt: 'desc' } }) as unknown as BillingLedgerResourceRecord[])
        : [];
      const tracked = [cloudInstance.instanceId, ...recordedHostDiskIds(current, cloudInstance.instanceId)].every(id => ledgers.some(ledger =>
        ledger.cloudResourceId === id && ledger.cloudAccountUid === boundUid && ledger.regionId === credentials.regionId
        && ledger.ownerUserId === current.ownerUserId && !ledger.releasedAt));
      if (!owned || !idsMatch || !tracked || current.status !== 'running' || lastJob.status !== 'succeeded') {
        drifts += 1;
        await this.recordDrift({ cloudInstance, rangeInstanceId: current.id, regionId: credentials.regionId, observedAt: now,
          reason: !owned ? 'Tagged ECS has no complete frozen account and owner proof; lifecycle and billing ownership were left unchanged.'
            : 'Owned ECS still exists but lifecycle, resource inventory or billing ledger needs recovery; no automatic state rewrite was performed.' });
      }

    }

    return { recovered, drifts, skipped: false };
  }

  private async reconcileOpenStack(credentials: AliyunEcsCredentials, now: Date) {
    if (!credentials.providerConfig || !credentials.accountUidResolved || !credentials.accountUid) {
      this.logger.warn(
        JSON.stringify({
          event: 'openstack_reconciliation_skipped',
          reason: 'missing_provider_config_or_unverified_account',
          regionId: credentials.regionId,
        }),
      );
      return { recovered: 0, drifts: 0, skipped: true };
    }

    const account: SystemCloudAccountContext = {
      provider: 'openstack',
      defaultRegion: credentials.regionId,
      defaultZoneId: '',
      imageImportBucket: '',
      accountUid: credentials.accountUid,
      cloudAccountContextId: credentials.cloudAccountContextId,
      accountUidResolved: true,
      accessKeyId: credentials.accessKeyId,
      accessKeySecret: credentials.accessKeySecret,
      providerConfig: credentials.providerConfig,
    };

    const readStartedAt = new Date();
    let servers;
    try {
      const { client } = await verifyOpenStackAccountIdentity(
        account,
        credentials.regionId,
        'OPENSTACK_ACCOUNT_IDENTITY_MISMATCH',
      );
      servers = await client.listServers({}, credentials.regionId);
    } catch (error) {
      const code =
        error instanceof OpenStackRequestError
          ? error.code
          : error instanceof Error
            ? error.message
            : 'OPENSTACK_RECONCILE_UNAVAILABLE';
      this.logger.warn(
        JSON.stringify({
          event: 'openstack_reconciliation_skipped',
          reason: code,
          regionId: credentials.regionId,
          accountUid: credentials.accountUid,
        }),
      );
      return { recovered: 0, drifts: 0, skipped: true };
    }

    const managedServers = servers.filter((server) => {
      const meta = server.metadata ?? {};
      return (
        meta.CreatedBy === 'cyber-range-platform' ||
        meta.PlatformManaged === 'true' ||
        Boolean(meta.RangeInstanceId?.trim())
      );
    });

    const instances = await this.prisma.rangeInstance.findMany({ orderBy: { createdAt: 'desc' } }) as unknown as RangeInstanceRecord[];
    const instancesById = new Map(instances.map((instance) => [instance.id, instance]));
    let drifts = 0;

    for (const server of managedServers) {
      const metadata = server.metadata ?? {};
      // Protected warm/idle container host pool VMs must never be marked as drift.
      if (isProtectedOpenStackContainerHost(metadata)) {
        continue;
      }

      const rangeInstanceId = readTag(metadata, 'RangeInstanceId');
      if (!rangeInstanceId) {
        drifts += 1;
        await upsertCloudResourceDriftQuery(this.prisma, {
          cloudProvider: 'openstack',
          regionId: credentials.regionId,
          cloudResourceType: 'ecs',
          cloudResourceId: server.id,
          rangeInstanceId: null,
          severity: 'critical',
          observedAt: now,
          reason: 'OpenStack Nova 平台受管主机缺少 RangeInstanceId 元数据标签，无法对齐平台实例记录。',
          tagsSnapshot: metadata,
        });
        continue;
      }

      const platformInstance = instancesById.get(rangeInstanceId);
      if (!platformInstance) {
        drifts += 1;
        await upsertCloudResourceDriftQuery(this.prisma, {
          cloudProvider: 'openstack',
          regionId: credentials.regionId,
          cloudResourceType: 'ecs',
          cloudResourceId: server.id,
          rangeInstanceId,
          severity: 'critical',
          observedAt: now,
          reason: 'OpenStack Nova 主机的 RangeInstanceId 在平台数据库中不存在，已记录为孤儿漂移。',
          tagsSnapshot: metadata,
        });
        continue;
      }

      const current = await this.prisma.rangeInstance.findUnique({ where: { id: platformInstance.id } }) as unknown as RangeInstanceRecord | null;
      if (!current || current.updatedAt > readStartedAt) continue;
      const lastJob = current.lastJobId ? await this.prisma.provisionJob.findUnique({ where: { id: current.lastJobId } }) as unknown as ProvisionJobRecord | null : null;
      if (lastJob && ['pending', 'running'].includes(lastJob.status)) continue;

      const source =
        current.instanceMode === 'single'
          ? current.singleInstanceConfig
          : current.resourceSummary?.executionContext;
      const hostIds = Object.values(current.resourceSummary?.hostIds ?? {});
      const owned =
        current.cloudProvider === 'openstack' &&
        source?.cloudAccountUid === credentials.accountUid &&
        (!credentials.cloudAccountContextId || source.cloudAccountContextId === credentials.cloudAccountContextId) &&
        source?.regionId === credentials.regionId &&
        metadata.RangeInstanceId === current.id &&
        (metadata.CreatedBy === undefined || metadata.CreatedBy === 'cyber-range-platform') &&
        (metadata.CloudAccountUid === undefined || metadata.CloudAccountUid === credentials.accountUid) &&
        (metadata.PlatformUserId === undefined || metadata.PlatformUserId === (current.ownerUserId ?? '')) &&
        hostIds.includes(server.id);

      const verified = owned && current.status === 'running' && (!lastJob || lastJob.status === 'succeeded');
      if (verified) {
        await this.prisma.cloudResourceDrift.updateMany({
          where: { cloudProvider: 'openstack', regionId: credentials.regionId, cloudResourceType: 'ecs', cloudResourceId: server.id, resolvedAt: null },
          data: { resolvedAt: now },
        });
      } else {
        drifts += 1;
        await upsertCloudResourceDriftQuery(this.prisma, {
          cloudProvider: 'openstack',
          regionId: credentials.regionId,
          cloudResourceType: 'ecs',
          cloudResourceId: server.id,
          rangeInstanceId: current.id,
          severity: 'critical',
          observedAt: now,
          reason: !owned
            ? 'OpenStack Nova 主机归属元数据或冻结账号上下文与平台记录不一致；未自动修改实例状态。'
            : `平台实例状态为 ${current.status}，但 OpenStack Nova 主机仍存在；已记录漂移待核验。`,
          tagsSnapshot: metadata,
        });
      }
    }

    return { recovered: 0, drifts, skipped: false };
  }

  private async reconcileCompletedOpenTofuMember(credentials: AliyunEcsCredentials, instanceId: string,
    cloudInstance: AliyunEcsInstanceResource, now: Date, cloudReadStartedAt: Date, disksVerified: boolean) {
    // Intake takes this same lock. Recheck after the cloud read so a newly queued destroy cannot be overwritten.
    return this.adminTx.withSingleInstanceControlLock(async () => {
      const instance = await this.prisma.rangeInstance.findUnique({ where: { id: instanceId } }) as unknown as RangeInstanceRecord | null;
      const config = instance?.singleInstanceConfig;
      const skipped = { recovered: 0, drifts: 0 };
      if (!instance || instance.instanceMode !== 'single' || config?.executionBackend !== 'opentofu'
        || !['running', 'create_failed', 'destroy_failed', 'destroyed'].includes(instance.status)
        || !instance.lastJobId || instance.updatedAt > cloudReadStartedAt) return skipped;
      const job = await this.prisma.provisionJob.findUnique({ where: { id: instance.lastJobId } }) as unknown as ProvisionJobRecord | null;
      if (!job || job.rangeInstanceId !== instance.id || !['succeeded', 'failed'].includes(job.status)) return skipped;
      const unverifiedOwnership = async (reason = 'Tagged ECS ownership does not match the frozen platform account, user, batch, host or creation job; no user bill was assigned.') => {
        await this.recordDrift({ cloudInstance, rangeInstanceId: instance.id, regionId: credentials.regionId, observedAt: now,
          reason });
        return { recovered: 0, drifts: 1 };
      };
      if (!credentials.accountUidResolved || !credentials.accountUid || !credentials.cloudAccountContextId
        || config.cloudAccountUid !== credentials.accountUid || config.cloudAccountContextId !== credentials.cloudAccountContextId
        || config.regionId !== credentials.regionId || !instance.singleInstanceBatchId) return unverifiedOwnership();
      const tags = cloudInstance.tags;
      if (tags.CreatedBy !== 'cyber-range-platform' || tags.PlatformManaged !== 'true' || tags.ExecutionBackend !== 'opentofu'
        || tags.CloudAccountUid !== config.cloudAccountUid || tags.CloudAccountContextId !== config.cloudAccountContextId
        || tags.RangeInstanceId !== instance.id || tags.SingleInstanceBatchId !== instance.singleInstanceBatchId
        || (tags.PlatformUserId ?? null) !== instance.ownerUserId || tags.PlatformScope !== (instance.ownerUserId ? 'user' : 'platform')
        || tags.PlatformResourceType !== 'ecs' || tags.PlatformHostKey !== config.hostKey || !tags.PlatformCreateJobId) return unverifiedOwnership();
      const sourceJob = await this.prisma.provisionJob.findUnique({ where: { id: tags.PlatformCreateJobId } }) as unknown as ProvisionJobRecord | null;
      if (!sourceJob || sourceJob.rangeInstanceId !== instance.id || !['create', 'retry'].includes(sourceJob.jobType)) return unverifiedOwnership();
      // Recovery inventory can contain several physical ECS; this observation proves only one host and its disks.
      const diskIds = new Set(disksVerified ? recordedHostDiskIds(instance, cloudInstance.instanceId) : []);
      const observedSummary = { mode: 'opentofu' as const, hostIds: { [config.hostKey]: cloudInstance.instanceId },
        systemDiskIds: Object.fromEntries(Object.entries(instance.resourceSummary?.systemDiskIds ?? {}).filter(([, id]) => diskIds.has(id))),
        dataDiskIds: Object.fromEntries(Object.entries(instance.resourceSummary?.dataDiskIds ?? {}).filter(([, id]) => diskIds.has(id))) };
      if (instance.status !== 'running' || job.status !== 'succeeded') {
        // Tags locate a candidate; only durable physical identity proves who created it.
        if (instance.resourceSummary?.hostIds?.[config.hostKey] !== cloudInstance.instanceId) {
          const ledger = await findBillingLedgerResourceQuery(this.prisma, { cloudProvider: 'alibaba_cloud',
            regionId: credentials.regionId, cloudResourceId: cloudInstance.instanceId, cloudResourceType: 'ecs' });
          if (!ledger || ledger.cloudAccountUid !== config.cloudAccountUid || ledger.ownerUserId !== instance.ownerUserId
            || ledger.rangeInstanceId !== instance.id || ledger.singleInstanceBatchId !== instance.singleInstanceBatchId
            || ledger.sourceProvisionJobId !== sourceJob.id) {
            return unverifiedOwnership('Tagged ECS has no matching persisted physical identity or original billing ledger; no resource was adopted.');
          }
        }
        // A failed job does not make a proven surviving cloud resource free. Do not revive its lifecycle.
        await syncRangeInstanceBillingLedger({ prisma: this.prisma, adminTx: this.adminTx, instance,
          regionId: credentials.regionId, cloudAccountUid: credentials.accountUid,
          resourceSummary: observedSummary, verifiedPresentAt: cloudReadStartedAt,
          billingStartAt: instance.createdAt, sourceProvisionJobId: sourceJob.id });
        await this.recordDrift({ cloudInstance, rangeInstanceId: instance.id, regionId: credentials.regionId, observedAt: now,
          reason: `Platform instance is ${instance.status} but its owned ECS still exists; billing remains open until cloud deletion is verified.` });
        return { recovered: 0, drifts: 1 };
      }
      if (instance.resourceSummary?.hostIds?.[config.hostKey] !== cloudInstance.instanceId || !disksVerified)
        return unverifiedOwnership('Persisted disk inventory is missing, incomplete or conflicts with cloud evidence; no unrecorded attached disk was adopted.');
      // OpenTofu owns volume_tags; this path performs no cloud mutations while holding the intake lock.
      await syncRangeInstanceBillingLedger({ prisma: this.prisma, adminTx: this.adminTx, instance,
        regionId: credentials.regionId, cloudAccountUid: credentials.accountUid,
        resourceSummary: observedSummary, billingStartAt: instance.createdAt, verifiedPresentAt: cloudReadStartedAt,
        sourceProvisionJobId: sourceJob.id });
      await this.prisma.cloudResourceDrift.updateMany({
        where: { cloudProvider: 'alibaba_cloud', regionId: credentials.regionId, cloudResourceType: 'ecs', cloudResourceId: cloudInstance.instanceId, resolvedAt: null },
        data: { resolvedAt: now },
      });
      return { recovered: 0, drifts: 0 };
    });
  }

  private async verifySavedDisks(credentials: AliyunEcsCredentials, instance: RangeInstanceRecord, cloudInstanceId: string) {
    const source = instance.instanceMode === 'single' ? instance.singleInstanceConfig : instance.resourceSummary?.executionContext;
    if (!credentials.accountUidResolved || !credentials.accountUid || !credentials.cloudAccountContextId
      || source?.cloudAccountUid !== credentials.accountUid || source?.cloudAccountContextId !== credentials.cloudAccountContextId
      || source.regionId !== credentials.regionId || !instance.lastJobId) return false;
    const job = await this.prisma.provisionJob.findUnique({ where: { id: instance.lastJobId } }) as unknown as ProvisionJobRecord | null;
    if (!job || !['succeeded','failed'].includes(job.status)) return false;
    try { return await this.aliyunEcsResourceClient.verifyRecordedDisks(credentials,instance,cloudInstanceId); }
    catch { return false; }
  }

  private async recordDrift(input: {
    cloudInstance: AliyunEcsInstanceResource;
    rangeInstanceId?: string | null;
    reason: string;
    regionId: string;
    observedAt: Date;
  }) {
    await upsertCloudResourceDriftQuery(this.prisma, {
      regionId: input.regionId,
      cloudResourceType: 'ecs',
      cloudResourceId: input.cloudInstance.instanceId,
      rangeInstanceId: input.rangeInstanceId ?? null,
      severity: 'critical',
      reason: input.reason,
      tagsSnapshot: input.cloudInstance.tags,
      observedAt: input.observedAt,
    });
  }
}

function normalizeInstances(response: AliyunDescribeInstancesResponse): AliyunEcsInstanceResource[] {
  const rawInstances = response.Instances?.Instance;
  const instances = Array.isArray(rawInstances) ? rawInstances : rawInstances ? [rawInstances] : [];

  return instances.flatMap((instance) => {
    const instanceId = instance.InstanceId?.trim();

    if (!instanceId) {
      return [];
    }

    return [
      {
        instanceId,
        diskIds: [],
        tags: normalizeTags(instance.Tags?.Tag),
      },
    ];
  });
}

function recordedHostDiskIds(instance: RangeInstanceRecord, cloudInstanceId: string) {
  const summary = instance.resourceSummary;
  const hosts = new Set(Object.entries(summary?.hostIds ?? {}).filter(([,id])=>id===cloudInstanceId).map(([key])=>key));
  return [...new Set([...Object.entries(summary?.systemDiskIds ?? {}).filter(([key])=>hosts.has(key)).map(([,id])=>id),
    ...Object.values(summary?.dataDiskIds ?? {}).filter(id=>summary?.diskOwnershipProofs?.[id]?.instanceId===cloudInstanceId)])];
}

function normalizeTags(
  value: Array<{ TagKey?: string; TagValue?: string }> | { TagKey?: string; TagValue?: string } | null | undefined,
) {
  const tags = Array.isArray(value) ? value : value ? [value] : [];

  return Object.fromEntries(
    tags.flatMap((tag) => {
      const key = tag.TagKey?.trim() ?? '';
      const value = tag.TagValue?.trim() ?? '';
      return key && value ? [[key, value]] : [];
    }),
  );
}

function normalizeNumber(value: number | string | undefined) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

function readTag(tags: Record<string, string>, key: string) {
  const value = tags[key]?.trim() ?? '';
  return value || null;
}
