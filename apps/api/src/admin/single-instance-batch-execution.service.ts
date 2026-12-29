import { createHash } from 'node:crypto';
import { ConflictException, Injectable, Optional } from '@nestjs/common';
import { sleep } from '../common/value-parsers';
import { getSingleInstanceNetworkProfileQuery } from '../database/admin-queries';
import { AdminTransactionsService } from '../database/admin-transactions.service';
import { PrismaService } from '../database/prisma.service';
import { assertCloudReleaseDeadlineCanCreate, createHostCloudReleaseDeadline } from '../provisioning/cloud-release-deadlines';
import { createOpenStackClientForProvisioning } from '../provisioning/openstack-flavor-scheduler';
import { adaptivePollDelayMs, runWithBoundedConcurrency } from '../provisioning/provision-perf.utils';
import { readOpenStackAttachedDiskInventory } from '../provisioning/provisioning-worker-verification';
import type { ProvisionJobRecord, RangeInstanceRecord, RangeResourceSummary, SingleInstanceNetworkProfileRecord } from './admin-record.types';
import { buildAliyunArrayParameters, performAliyunRpcRequest as executeAliyunRpcRequest } from './aliyun-rpc-client';
import { releaseRangeInstanceBillingLedger, syncRangeInstanceBillingLedger } from './billing-ledger-sync';
import { buildAliyunTagParameters, buildBillingTags } from './billing-tagging';
import { assertDiskInventorySafe, findExistingInventoryDiskIds, inventoryDiskIds, mergeDiskInventory, readAttachedDiskInventory, type AttachedDiskInventory } from './instance-disk-inventory';
import type { OpenStackServer } from './openstack-types';
import { PlatformPortMappingService } from './platform-port-mapping.service';
import {
  ensureOpenStackSingleVmPortMappings,
  normalizeInstanceDetails,
  normalizeOpenStackServerDetail,
  normalizeStringArray,
  patchRuntimeCompiledProvisionSpec,
  patchRuntimeScenarioTemplate,
  patchRuntimeTopologyGraph,
  releaseOpenStackSingleVmPortMappings,
  resolveAliyunInstanceName,
  type AliyunDescribeInstancesResponse,
  type NormalizedInstanceDetail,
} from './single-instance-execution-helpers';
import { readProvenSingleInstanceIds } from './single-instance-resource-origin';
import { SystemConfigService, type SystemCloudAccountContext } from './system-config.service';

export {
  patchRuntimeCompiledProvisionSpec,
  patchRuntimeScenarioTemplate,
  patchRuntimeTopologyGraph,
  type NormalizedInstanceDetail,
};

const DEFAULT_SYSTEM_DISK_CATEGORY = 'cloud_essd';
const DEFAULT_INTERNET_MAX_BANDWIDTH_OUT = 10;
const DESCRIBE_INSTANCE_ATTEMPTS = 33;
const DESCRIBE_INSTANCE_POLL_SCHEDULE_MS = [300, 500, 800, 1_200, 1_600, 2_000] as const;
const DISK_INVENTORY_CONCURRENCY = 4;
const CREATE_ITEM_CONCURRENCY = 10;
const DESCRIBE_BATCH_WINDOW_MS = 5;
const DESCRIBE_BATCH_MAX_IDS = 100;
const DESTROY_RETRYABLE_ERROR_CODE = 'IncorrectInstanceStatus.Initializing';
const DESTROY_ALREADY_GONE_ERROR_CODES = ['InvalidInstanceId.NotFound', 'InvalidInstanceIds.NotFound'];
const DEFAULT_DESTROY_RETRY_INTERVAL_MS = 5000;
const DESTROY_RETRY_ATTEMPTS = 12;

export type SingleInstanceExecutionItem = {
  instance: RangeInstanceRecord;
  job: ProvisionJobRecord;
};
class UnverifiedSingleInstanceAccountError extends ConflictException {}
class LostSingleInstanceClaimError extends Error {}
type AliyunRunInstancesResponse = { InstanceIdSets?: { InstanceIdSet?: string[] | string } };
type InstanceDescribeInput = {
  accountContext: SystemCloudAccountContext;
  instanceIds: string[];
};
type PendingInstanceDescribe = {
  input: InstanceDescribeInput;
  resolve: (details: NormalizedInstanceDetail[]) => void;
  reject: (error: unknown) => void;
};

@Injectable()
export class SingleInstanceBatchExecutionService {
  // One shared slot pool for create/destroy/refresh; split pools only if ECS throttling shows up.
  private readonly maxConcurrency = 3;
  private inFlight = 0;
  private queue: Array<() => void> = [];
  private readonly pendingInstanceDescribes = new Map<string, PendingInstanceDescribe[]>();
  private readonly adminTx: AdminTransactionsService;

  constructor(
    private readonly prisma: PrismaService,
    private readonly systemConfigService: SystemConfigService,
    @Optional() private readonly portMappings?: PlatformPortMappingService,
    @Optional() adminTx?: AdminTransactionsService,
  ) {
    this.adminTx = adminTx ?? new AdminTransactionsService(prisma);
  }

  async runWithSlot<T>(work: () => Promise<T>): Promise<T> {
    if (this.inFlight >= this.maxConcurrency) {
      await new Promise<void>((resolve) => { this.queue.push(resolve); });
    } else {
      this.inFlight += 1;
    }
    try { return await work(); }
    finally {
      const next = this.queue.shift();
      if (next) next();
      else this.inFlight -= 1;
    }
  }

  async findCloudInstanceIdsByRangeInstanceId(rangeInstanceId: string, instance?: RangeInstanceRecord) {
    return this.runWithSlot(async () => {
      const scopedInstance = instance ?? ((await this.prisma.rangeInstance.findUnique({ where: { id: rangeInstanceId } })) as unknown as RangeInstanceRecord | null);
      if (!scopedInstance || scopedInstance.id !== rangeInstanceId) {
        throw new UnverifiedSingleInstanceAccountError('缺少原云账号绑定，需核验实例来源后才能继续。');
      }
      const accountContext = await this.resolveInstanceAccount(scopedInstance);
      const details = accountContext.provider === 'openstack'
        ? await this.describeOpenStackInstancesByRangeTag(accountContext, rangeInstanceId)
        : await this.findSingleInstanceDetailsByRangeInstanceTag(
            { accessKeyId: accountContext.accessKeyId, accessKeySecret: accountContext.accessKeySecret, regionId: accountContext.defaultRegion, rangeInstanceId },
            true,
          );
      return {
        regionId: accountContext.defaultRegion,
        instanceIds: details.map((d) => d.instanceId),
        matchedInstances: details.map((d) => ({ instanceId: d.instanceId, ownerUserId: d.tags.PlatformUserId ?? null, tags: d.tags })),
      };
    });
  }

  async executeCreateBatch(items: SingleInstanceExecutionItem[]) {
    return this.runWithSlot(async () => {
      const groups = new Map<string, SingleInstanceExecutionItem[]>();
      for (const item of items) {
        const key = singleExecutionGroupKey(item.instance);
        groups.set(key, [...(groups.get(key) ?? []), item]);
      }
      for (const group of groups.values()) {
        try {
          const first = group[0].instance;
          const config = first.singleInstanceConfig;
          if (!config) throw new Error('Single instance config missing');
          const accountContext = await this.resolveInstanceAccount(first);
          if (accountContext.provider !== 'alibaba_cloud') throw new Error('Only Alibaba Cloud supports legacy native single-instance creation');
          const profile = config.networkProfileId
            ? ((await this.prisma.singleInstanceNetworkProfile.findUnique({ where: { id: config.networkProfileId } })) as unknown as SingleInstanceNetworkProfileRecord | null)
            : await getSingleInstanceNetworkProfileQuery(this.prisma, {
                provider: first.cloudProvider, cloudAccountUid: config.cloudAccountUid ?? undefined,
                regionId: accountContext.defaultRegion, zoneId: accountContext.defaultZoneId,
              });
          if (!profile || profile.regionId !== accountContext.defaultRegion || (config.cloudAccountUid && profile.cloudAccountUid !== config.cloudAccountUid)) {
            throw new Error('Single instance network profile does not match its launch identity');
          }
          const availability = group.some((item) => !item.instance.singleInstanceConfig?.nativeCreateJobId)
            ? await this.systemConfigService.getInstanceTypeAvailabilityInContext({ cpu: config.cpu, memory: config.memory }, accountContext)
            : { exactAvailable: true, matches: [], warning: null };
          const type = availability.matches.find((m) => m.instanceTypeId === config.resolvedInstanceType)?.instanceTypeId ?? availability.matches[0]?.instanceTypeId;

          await runWithBoundedConcurrency(group.sort(compareByQuantityIndex), CREATE_ITEM_CONCURRENCY, async (item) => {
            const previousRequest = Boolean(item.instance.singleInstanceConfig?.nativeCreateJobId);
            const memberType = previousRequest ? item.instance.singleInstanceConfig?.resolvedInstanceType : type;
            if (!memberType || (!previousRequest && !availability.exactAvailable)) {
              await this.markCreateFailure([item], availability.warning ?? 'Requested instance type is not available', false, previousRequest);
              return;
            }
            let createRequestStarted = previousRequest;
            let knownIds = Object.values(item.instance.resourceSummary?.hostIds ?? {});
            try {
              await this.assertCurrent(item);
              if (item.instance.expiresAt && item.instance.expiresAt <= new Date()) throw new Error('Single instance has already expired');
              const expectedHostName = item.instance.singleInstanceConfig?.hostName?.trim();
              if (!previousRequest) {
                // Freeze the durable cloud-side fallback and request marker in ONE claim.
                const frozenConfig = item.instance.singleInstanceConfig!;
                const frozenExpiry = item.instance.expiresAt;
                const maySubmit = !knownIds.length;
                let deadline = frozenConfig.cloudReleaseDeadline ?? null;
                if (!deadline && maySubmit && frozenExpiry && frozenExpiry.getTime() - Date.now() >= 30 * 60_000 + 15_000) {
                  deadline = createHostCloudReleaseDeadline({
                    provider: 'alibaba_cloud', platformExpiresAt: frozenExpiry.toISOString(),
                    creationPhaseStartedAt: new Date().toISOString(), sourceProvisionJobId: item.job.id,
                  });
                }
                if (deadline && maySubmit) assertCloudReleaseDeadlineCanCreate(deadline);
                const claimedConfig = {
                  ...frozenConfig, resolvedInstanceType: memberType, nativeCreateJobId: item.job.id,
                  ...(deadline ? { autoReleaseTime: deadline.cloudReleaseAt, cloudReleaseDeadline: structuredClone(deadline) } : {}),
                };
                if (!(await this.adminTx.commitSingleInstanceClaim(item.job, { singleInstanceConfig: claimedConfig }))) throw new LostSingleInstanceClaimError();
                item.instance.singleInstanceConfig = claimedConfig;
              }
              if (previousRequest && !knownIds.length) {
                throw new Error('Previous ECS creation outcome has no durable physical identity; tags cannot authorize adoption or replay');
              }
              if (!knownIds.length) {
                createRequestStarted = true;
                const runResponse = await this.performAliyunRpcRequest<AliyunRunInstancesResponse>({
                  accessKeyId: accountContext.accessKeyId, accessKeySecret: accountContext.accessKeySecret,
                  regionId: accountContext.defaultRegion, action: 'RunInstances', method: 'POST',
                  parameters: {
                    ImageId: item.instance.singleInstanceConfig!.imageId, InstanceType: memberType,
                    SecurityGroupId: profile.securityGroupId, VSwitchId: item.instance.singleInstanceConfig!.assignedVswitchId ?? profile.vswitchIds[0],
                    Amount: '1', ClientToken: item.job.id, Password: readRuntimePassword(item.instance),
                    InstanceChargeType: 'PostPaid', InternetMaxBandwidthOut: String(readInternetMaxBandwidthOut()),
                    'SystemDisk.Category': readSystemDiskCategory(), 'SystemDisk.Size': String(item.instance.singleInstanceConfig!.systemDiskSize),
                    InstanceName: resolveAliyunInstanceName(item.instance.name), ...(expectedHostName ? { HostName: expectedHostName } : {}),
                    ...(item.instance.singleInstanceConfig?.autoReleaseTime ? { AutoReleaseTime: item.instance.singleInstanceConfig.autoReleaseTime } : {}),
                    ...buildAliyunTagParameters(buildBillingTags({
                      billingScope: item.instance.ownerUserId ? 'user' : 'platform', ownerUserId: item.instance.ownerUserId,
                      rangeInstanceId: item.instance.id, singleInstanceBatchId: item.instance.singleInstanceBatchId,
                      platformResourceType: 'ecs', platformHostKey: item.instance.singleInstanceConfig!.hostKey, billingStartAt: item.instance.createdAt,
                    })),
                  },
                });
                knownIds = normalizeStringArray(runResponse.InstanceIdSets?.InstanceIdSet);
                if (knownIds.length !== 1) throw new Error(`RunInstances returned ${knownIds.length} instance ids`);
                await this.assertCurrent(item);
                const saved = await this.adminTx.commitSingleInstanceClaim(item.job, {
                  resourceSummary: { mode: 'ecs-native', vpcId: profile.vpcId, hostIds: { [item.instance.singleInstanceConfig!.hostKey]: knownIds[0] }, resolvedInstanceType: memberType },
                });
                if (!saved) throw new LostSingleInstanceClaimError();
              }
              createRequestStarted = true;
              await this.waitForInstancesVisible({ accountContext, instanceIds: knownIds });
              const diskIds = await this.waitForSystemDisks(accountContext, knownIds[0]);
              await this.assertCurrent(item);
              await this.tagAliyunResources({
                accountContext, resourceType: 'disk', resourceIds: diskIds,
                tags: buildBillingTags({
                  billingScope: item.instance.ownerUserId ? 'user' : 'platform', ownerUserId: item.instance.ownerUserId,
                  rangeInstanceId: item.instance.id, singleInstanceBatchId: item.instance.singleInstanceBatchId,
                  platformResourceType: 'disk', platformHostKey: item.instance.singleInstanceConfig!.hostKey, billingStartAt: item.instance.createdAt,
                }),
              });
              await this.assertCurrent(item);
              await this.markCreateSubmitted({ item, instanceId: knownIds[0], systemDiskIds: diskIds, profile, resolvedInstanceType: memberType, accountContext });
            } catch (error) {
              if (error instanceof LostSingleInstanceClaimError || !(await this.isCurrent(item))) return;
              const message = error instanceof Error ? error.message : 'Unknown single-instance create error';
              const cleanupFailure = createRequestStarted ? await this.cleanupFailedSingleInstanceCreate(item, accountContext, knownIds) : null;
              await this.markCreateFailure([item], appendCleanupFailureMessage(message, cleanupFailure), createRequestStarted && !cleanupFailure, Boolean(cleanupFailure));
            }
          });
        } catch (error) {
          for (const item of group) {
            const current = (await this.prisma.rangeInstance.findUnique({ where: { id: item.instance.id } })) as unknown as RangeInstanceRecord | null;
            const sourceUnverified = error instanceof UnverifiedSingleInstanceAccountError;
            await this.markCreateFailure(
              [item],
              sourceUnverified ? error.message : current?.errorSummary ?? (error instanceof Error ? error.message : 'Native batch preparation failed'),
              false,
              sourceUnverified ||
                Boolean(current?.singleInstanceConfig?.nativeCreateJobId) ||
                current?.status === 'destroy_failed' ||
                Object.values(current?.resourceSummary?.hostIds ?? {}).length > 0,
            );
          }
        }
      }
    });
  }

  async executeDestroyBatch(items: SingleInstanceExecutionItem[]) {
    return this.runWithSlot(async () => {
      // A failure for one owner/member must never complete or release another member's resources.
      await runWithBoundedConcurrency(items, CREATE_ITEM_CONCURRENCY, async (item) => {
        try {
          await this.assertCurrent(item);
          const accountContext = await this.resolveInstanceAccount(item.instance);
          if (accountContext.provider !== 'alibaba_cloud') throw new Error('Non-Alibaba instances require their OpenTofu workspace for destruction');
          const taggedIds = await this.findSingleInstanceIdsByRangeInstanceTag({
            accessKeyId: accountContext.accessKeyId, accessKeySecret: accountContext.accessKeySecret,
            regionId: accountContext.defaultRegion, rangeInstanceId: item.instance.id,
          });
          const instanceIds = [...new Set([...Object.values(item.instance.resourceSummary?.hostIds ?? {}), ...taggedIds])];
          await this.assertCurrent(item);
          if (instanceIds.length) {
            const current = ((await this.prisma.rangeInstance.findUnique({ where: { id: item.instance.id } })) as unknown as RangeInstanceRecord | null) ?? item.instance;
            const proven = await readProvenSingleInstanceIds(this.prisma, current);
            if (instanceIds.some((id) => !proven.has(id))) throw new Error('Tagged native ECS candidate has no independent persisted physical creation identity');
            await this.rememberCleanupResources(item, accountContext, instanceIds);
            await this.deleteInstancesWithRetry({
              accessKeyId: accountContext.accessKeyId, accessKeySecret: accountContext.accessKeySecret,
              regionId: accountContext.defaultRegion, instanceIds,
              requireDeleteAcceptance: !taggedIds.length && (await this.hasUnresolvedNativeCreate(item)),
              assertCurrent: () => this.assertCurrent(item),
            });
          }
          await this.verifyAbsent(item, accountContext, instanceIds);
          await this.assertCurrent(item);
          await this.markDestroySucceeded([item]);
        } catch (error) {
          if (error instanceof LostSingleInstanceClaimError || !(await this.isCurrent(item))) return;
          await this.markDestroyFailure([item], error instanceof Error ? error.message : 'Unknown native destroy error');
        }
      });
    });
  }

  async refreshSingleInstanceAccessEntry(item: SingleInstanceExecutionItem) {
    return this.runWithSlot(async () => {
      try {
        await this.assertCurrent(item);
        const accountContext = await this.resolveInstanceAccount(item.instance);
        const instanceId = resolveHostInstanceId(item.instance);
        if (!instanceId) throw new Error('Single-instance ECS instance id is missing');
        const [detail] = await this.describeInstances({ accountContext, instanceIds: [instanceId] });
        if (!detail) {
          await this.assertCurrent(item);
          await this.adminTx.commitSingleInstanceClaim(item.job, {}, { status: 'succeeded', finishedAt: new Date(), errorSummary: null });
          return;
        }
        await this.assertCurrent(item);
        const hostKey = item.instance.singleInstanceConfig?.hostKey ?? 'single-ecs';
        const username = item.instance.runtimeCredentials?.[hostKey]?.username ?? 'root';
        await this.adminTx.commitSingleInstanceClaim(
          item.job,
          {
            status: detail.status === 'Running' && detail.publicIp ? 'running' : 'creating',
            accessEntry: {
              hostRole: hostKey,
              publicIp: detail.publicIp,
              privateIp: detail.privateIp,
              ssh: detail.publicIp && username !== 'Administrator' ? `ssh ${username}@${detail.publicIp}` : null,
            },
            runtimeTopologyGraph: patchRuntimeTopologyGraph(item.instance.runtimeTopologyGraph, hostKey, detail),
            runtimeScenarioTemplateSpec: patchRuntimeScenarioTemplate(item.instance.runtimeScenarioTemplateSpec, hostKey, detail),
            runtimeCompiledProvisionSpec: patchRuntimeCompiledProvisionSpec(item.instance.runtimeCompiledProvisionSpec, hostKey, detail),
            errorSummary: null,
          },
          { status: 'succeeded', finishedAt: new Date(), errorSummary: null },
        );
        await ensureOpenStackSingleVmPortMappings({
          portMappings: this.portMappings, account: accountContext, instance: item.instance, hostKey, targetIp: detail.publicIp, username,
        });
      } catch (error) {
        if (error instanceof LostSingleInstanceClaimError) return;
        await this.adminTx.commitSingleInstanceClaim(item.job, {}, { status: 'failed', finishedAt: new Date(), errorSummary: error instanceof Error ? error.message : 'Refresh failed' });
      }
    });
  }

  async resolveInstanceAccount(instance: RangeInstanceRecord) {
    if (!['alibaba_cloud', 'openstack'].includes(instance.cloudProvider)) {
      throw new UnverifiedSingleInstanceAccountError('该云厂商的单实例执行与回收尚未开放；已保留资源材料。');
    }
    const config = instance.singleInstanceConfig;
    if (instance.cloudProvider === 'openstack' && (config?.executionBackend !== 'opentofu' || !config.regionId?.trim())) {
      throw new UnverifiedSingleInstanceAccountError('OpenStack 实例需要完整冻结的 OpenTofu 来源与区域；已保留资源材料。');
    }
    if (!config?.cloudAccountContextId?.trim() || !config.cloudAccountUid?.trim()) {
      throw new UnverifiedSingleInstanceAccountError('缺少原云账号绑定，需核验实例来源后才能继续；已保留实例记录和资源材料。');
    }
    const account = await this.systemConfigService.getAccountContextById(config.cloudAccountContextId).catch(() => {
      throw new UnverifiedSingleInstanceAccountError('原云账号绑定不可用，需核验实例来源后才能继续；已保留实例记录和资源材料。');
    });
    if (account.provider !== instance.cloudProvider) {
      throw new UnverifiedSingleInstanceAccountError('原云账号厂商与单实例执行器不符；未调用云端接口。');
    }
    if (!account.accountUidResolved || account.cloudAccountContextId !== config.cloudAccountContextId || account.accountUid !== config.cloudAccountUid) {
      throw new UnverifiedSingleInstanceAccountError('原云账号身份未核验或与实例绑定不符，需核验实例来源后才能继续；已保留实例记录和资源材料。');
    }
    const topology = instance.runtimeScenarioTemplateSpec?.topology as { defaultRegion?: string } | undefined;
    const region = config?.regionId ?? topology?.defaultRegion;
    if ((region && region !== account.defaultRegion) || (config?.cloudAccountUid && config.cloudAccountUid !== account.accountUid)) {
      throw new Error('Single instance cloud context differs from its immutable launch identity');
    }
    return { ...account, defaultZoneId: config?.zoneId ?? account.defaultZoneId };
  }

  async captureInstanceDisks(
    item: SingleInstanceExecutionItem,
    account: SystemCloudAccountContext,
    summary: RangeResourceSummary,
    destroying = false,
    assertLease: () => Promise<void> = async () => {},
  ) {
    await assertLease();
    await this.assertCurrent(item);
    const current = (await this.prisma.rangeInstance.findUnique({ where: { id: item.instance.id } })) as unknown as RangeInstanceRecord | null;
    summary = { ...current?.resourceSummary, ...summary, dataDiskIds: { ...current?.resourceSummary?.dataDiskIds, ...summary.dataDiskIds } };
    await assertLease();
    if (!(await this.adminTx.commitSingleInstanceClaim(item.job, { resourceSummary: summary }))) throw new LostSingleInstanceClaimError();
    await assertLease();
    await syncRangeInstanceBillingLedger({
      prisma: this.prisma, adminTx: this.adminTx, instance: item.instance, resourceSummary: summary,
      regionId: account.defaultRegion, cloudAccountUid: account.accountUid, sourceProvisionJobId: item.job.id, billingStartAt: item.instance.createdAt,
    });
    const expectedTags: Record<string, string> = {
      CreatedBy: 'cyber-range-platform', RangeInstanceId: item.instance.id,
      PlatformScope: item.instance.ownerUserId ? 'user' : 'platform',
      ...(item.instance.ownerUserId ? { PlatformUserId: item.instance.ownerUserId } : {}),
      ...(item.instance.singleInstanceBatchId ? { SingleInstanceBatchId: item.instance.singleInstanceBatchId } : {}),
      ...(item.instance.singleInstanceConfig?.executionBackend === 'opentofu'
        ? { CloudAccountUid: account.accountUid!, CloudAccountContextId: account.cloudAccountContextId! }
        : {}),
    };
    const unverifiedSet = new Set(Object.values(summary.unverifiedDiskIds ?? {}));
    const knownSystemDiskIds = Object.values(summary.systemDiskIds ?? {}).filter((id) => !unverifiedSet.has(id));
    const knownDataDiskIds = Object.values(summary.dataDiskIds ?? {}).filter((id) => !unverifiedSet.has(id));
    const inventoriedHostIds = new Set(Object.values(summary.diskInventoryHostIds ?? {}));
    const hostInventories = await runWithBoundedConcurrency(Object.entries(summary.hostIds ?? {}), DISK_INVENTORY_CONCURRENCY, async ([hostKey, instanceId]) => {
      await this.assertCurrent(item);
      const disks: AttachedDiskInventory = account.provider === 'openstack'
        ? await readOpenStackAttachedDiskInventory(account, instanceId)
        : await readAttachedDiskInventory({
            rpc: (action, parameters) =>
              this.performAliyunRpcRequest({
                accessKeyId: account.accessKeyId,
                accessKeySecret: account.accessKeySecret,
                regionId: account.defaultRegion,
                action,
                parameters,
              }),
            instanceId, knownSystemDiskIds, knownDataDiskIds, previouslyInventoried: inventoriedHostIds.has(instanceId),
            expectedTags, optionalExpectedTags: { CloudAccountUid: account.accountUid!, CloudAccountContextId: account.cloudAccountContextId! },
          });
      await assertLease();
      return { hostKey, instanceId, disks };
    });
    const inventories: AttachedDiskInventory[] = [];
    for (const { hostKey, instanceId, disks } of hostInventories) {
      summary = mergeDiskInventory(summary, hostKey, disks, instanceId);
      inventories.push(disks);
    }
    await assertLease();
    await this.assertCurrent(item);
    await assertLease();
    if (!(await this.adminTx.commitSingleInstanceClaim(item.job, { resourceSummary: summary }))) throw new LostSingleInstanceClaimError();
    await assertLease();
    await syncRangeInstanceBillingLedger({
      prisma: this.prisma, adminTx: this.adminTx, instance: item.instance, resourceSummary: summary,
      regionId: account.defaultRegion, cloudAccountUid: account.accountUid, sourceProvisionJobId: item.job.id, billingStartAt: item.instance.createdAt,
    });
    await this.recordInstanceCreationInventory(item, account, summary);
    await assertLease();
    for (const disks of inventories) assertDiskInventorySafe(disks, destroying);
    return summary;
  }

  private async recordInstanceCreationInventory(item: SingleInstanceExecutionItem, account: SystemCloudAccountContext, summary: RangeResourceSummary) {
    const current = ((await this.prisma.rangeInstance.findUnique({ where: { id: item.instance.id } })) as unknown as RangeInstanceRecord | null) ?? item.instance;
    const config = current.singleInstanceConfig;
    const sourceId = config?.opentofuCreateJobId ?? config?.nativeCreateJobId;
    const source = sourceId ? ((await this.prisma.provisionJob.findUnique({ where: { id: sourceId } })) as unknown as ProvisionJobRecord | null) : null;
    if (!source || !source.startedAt || source.rangeInstanceId !== current.id || !['create', 'retry'].includes(source.jobType)
      || (source.cloudWorkspaceId ?? 'legacy-unbound') !== (current.cloudWorkspaceId ?? 'legacy-unbound')) return;
    const message = JSON.stringify({
      version: 1, cloudProvider: current.cloudProvider, cloudWorkspaceId: current.cloudWorkspaceId ?? 'legacy-unbound',
      rangeInstanceId: current.id, sourceJobId: source.id, ownerUserId: current.ownerUserId, singleInstanceBatchId: current.singleInstanceBatchId,
      executionContext: {
        provider: current.cloudProvider,
        cloudAccountContextId: account.cloudAccountContextId,
        cloudAccountUid: account.accountUid,
        regionId: account.defaultRegion,
        zoneId: config?.zoneId ?? account.defaultZoneId,
      },
      resources: {
        hostIds: summary.hostIds ?? {},
        systemDiskIds: summary.systemDiskIds ?? {},
        dataDiskIds: summary.dataDiskIds ?? {},
        diskInventoryHostIds: summary.diskInventoryHostIds ?? {},
        diskOwnershipProofs: summary.diskOwnershipProofs ?? {},
      },
    });
    const existingStepLogs = await this.prisma.provisionJobStepLog.findMany({
      where: { jobId: source.id },
      orderBy: { createdAt: 'asc' },
    });
    if (existingStepLogs.some((log) => log.stepName === 'range_resource_inventory' && log.status === 'succeeded' && log.message === message)) return;
    const now = new Date();
    await this.prisma.provisionJobStepLog.create({
      data: { jobId: source.id, stepName: 'range_resource_inventory', status: 'succeeded', message, startedAt: now, finishedAt: now, stdoutExcerpt: null, stderrExcerpt: null },
    });
  }

  async assertInstanceDisksAbsent(instance: RangeInstanceRecord, account: SystemCloudAccountContext) {
    const current = (await this.prisma.rangeInstance.findUnique({ where: { id: instance.id } })) as unknown as RangeInstanceRecord | null;
    const diskIds = inventoryDiskIds(current?.resourceSummary ?? instance.resourceSummary);
    if (account.provider === 'openstack') {
      if (!account.providerConfig) throw new Error('OpenStack Cinder volume absence verification requires providerConfig');
      if (!diskIds.length) return;
      const client = createOpenStackClientForProvisioning(account);
      const pollIntervalMs = Math.min(readDestroyRetryIntervalMs(), 1_000);
      for (let attempt = 0; attempt < 20; attempt += 1) {
        const remaining = (await Promise.all(diskIds.map((id) => client.getVolume(id, account.defaultRegion)))).filter((v): v is NonNullable<typeof v> => Boolean(v));
        if (!remaining.length) return;
        const allTransitional = remaining.every((v) => ['deleting', 'detaching', 'in-use'].includes((v.status ?? '').toLowerCase()));
        if (!allTransitional || attempt === 19) {
          throw new Error(`OpenStack Cinder volumes remain after instance deletion: ${remaining.map((v) => v.id).join(', ')}`);
        }
        await sleep(pollIntervalMs);
      }
      return;
    }
    const remaining = await findExistingInventoryDiskIds(
      (action, parameters) =>
        this.performAliyunRpcRequest({
          accessKeyId: account.accessKeyId,
          accessKeySecret: account.accessKeySecret,
          regionId: account.defaultRegion,
          action,
          parameters,
        }),
      diskIds,
    );
    if (remaining.length) throw new Error(`ECS disks remain after instance deletion: ${remaining.join(', ')}`);
  }

  readOpenTofuInstances(account: SystemCloudAccountContext, instanceIds: string[]) {
    return this.runWithSlot(() => this.describeInstances({ accountContext: account, instanceIds }));
  }

  readOpenTofuInstancesByTag(instance: RangeInstanceRecord) {
    return this.runWithSlot(async () => {
      const account = await this.resolveInstanceAccount(instance);
      if (account.provider === 'openstack') return this.describeOpenStackInstancesByRangeTag(account, instance.id);
      return this.findSingleInstanceDetailsByRangeInstanceTag(
        { accessKeyId: account.accessKeyId, accessKeySecret: account.accessKeySecret, regionId: account.defaultRegion, rangeInstanceId: instance.id },
        true,
      );
    });
  }

  async deleteOwnedUntrackedOpenTofuInstances(item: SingleInstanceExecutionItem, instanceIds: string[], assertLease: () => Promise<void>) {
    if ((item.instance.singleInstanceConfig as { executionBackend?: string } | null)?.executionBackend !== 'opentofu'
      || !item.instance.singleInstanceBatchId || !item.instance.singleInstanceConfig?.cloudAccountUid
      || !item.instance.singleInstanceConfig.cloudAccountContextId) {
      throw new Error('Emergency cleanup requires a new bound OpenTofu member');
    }
    const account = await this.resolveInstanceAccount(item.instance);
    const ids = [...new Set(instanceIds)];
    const isOpenStack = account.provider === 'openstack';
    if (isOpenStack && !ids.length) throw new Error('OpenStack emergency cleanup requires a recorded physical creation identity');

    const matches = (detail: NormalizedInstanceDetail) =>
      ids.includes(detail.instanceId) &&
      (!isOpenStack || detail.tags.CloudProvider === 'openstack') &&
      detail.tags.RangeInstanceId === item.instance.id &&
      detail.tags.SingleInstanceBatchId === item.instance.singleInstanceBatchId &&
      detail.tags.CloudAccountUid === item.instance.singleInstanceConfig?.cloudAccountUid &&
      detail.tags.CloudAccountContextId === item.instance.singleInstanceConfig?.cloudAccountContextId &&
      detail.tags.ExecutionBackend === 'opentofu' &&
      detail.tags.CreatedBy === 'cyber-range-platform' &&
      detail.tags.PlatformScope === (item.instance.ownerUserId ? 'user' : 'platform') &&
      (isOpenStack ? (detail.tags.PlatformUserId || null) : (detail.tags.PlatformUserId ?? null)) === item.instance.ownerUserId;

    const checkOwnership = async () => {
      const original = ((await this.prisma.rangeInstance.findUnique({ where: { id: item.instance.id } })) as unknown as RangeInstanceRecord | null) ?? item.instance;
      const proven = await readProvenSingleInstanceIds(this.prisma, original);
      if (ids.some((id) => !proven.has(id))) {
        throw new Error(`${isOpenStack ? 'OpenStack emergency' : 'Emergency'} cleanup ownership has no independent persisted physical creation identity`);
      }
    };

    if (isOpenStack) await checkOwnership();
    await assertLease();
    await this.assertCurrent(item);
    const before = isOpenStack
      ? await this.describeOpenStackInstancesByIds(account, ids)
      : await this.describeInstances({ accountContext: account, instanceIds: ids });
    if (before.some((d) => !matches(d))) throw new Error(`${isOpenStack ? 'OpenStack emergency' : 'Emergency'} cleanup ownership could not be verified`);
    if (!isOpenStack) await checkOwnership();

    if (isOpenStack) {
      const client = createOpenStackClientForProvisioning(account);
      for (const serverId of ids) {
        await assertLease();
        await this.assertCurrent(item);
        await client.deleteServer(serverId, { regionId: account.defaultRegion, ignoreNotFound: true });
      }
    } else {
      await assertLease();
      await this.assertCurrent(item);
      if (ids.length) {
        await this.deleteInstancesWithRetry({
          accessKeyId: account.accessKeyId,
          accessKeySecret: account.accessKeySecret,
          regionId: account.defaultRegion,
          instanceIds: ids,
          assertCurrent: async () => {
            await assertLease();
            await this.assertCurrent(item);
          },
        });
      }
    }

    let empty = 0;
    for (let attempt = 0; attempt < DESTROY_RETRY_ATTEMPTS; attempt += 1) {
      await assertLease();
      await this.assertCurrent(item);
      const [byId, byTag] = await Promise.all([
        isOpenStack ? this.describeOpenStackInstancesByIds(account, ids) : this.describeInstances({ accountContext: account, instanceIds: ids }),
        isOpenStack ? this.describeOpenStackInstancesByRangeTag(account, item.instance.id) : this.readOpenTofuInstancesByTag(item.instance),
      ]);
      if ([...byId, ...byTag].some((d) => !matches(d))) {
        throw new Error(`${isOpenStack ? 'OpenStack emergency' : 'Emergency'} cleanup found an unproven additional resource`);
      }
      if (!byId.length && !byTag.length) {
        if (++empty >= 2) {
          if (isOpenStack) await this.assertInstanceDisksAbsent(item.instance, account);
          return;
        }
      } else {
        empty = 0;
      }
      if (attempt < DESTROY_RETRY_ATTEMPTS - 1) await sleep(readDestroyRetryIntervalMs());
    }
    throw new Error(isOpenStack ? 'OpenStack Nova server disappearance has not been verified; preserve recovery evidence' : 'Emergency cleanup absence could not be confirmed');
  }

  private async isCurrent(item: SingleInstanceExecutionItem) {
    const current = (await this.prisma.rangeInstance.findUnique({ where: { id: item.instance.id } })) as unknown as RangeInstanceRecord | null;
    return current?.instanceMode === 'single' && !['destroyed', 'create_failed'].includes(current.status) && current.lastJobId === item.job.id
      && Boolean(item.job.startedAt) && (await this.adminTx.heartbeatProvisionJob(item.job.id, item.job.startedAt!, new Date()));
  }

  private async assertCurrent(item: SingleInstanceExecutionItem) {
    if (!(await this.isCurrent(item))) throw new LostSingleInstanceClaimError();
  }

  private async waitForSystemDisks(accountContext: SystemCloudAccountContext, instanceId: string) {
    for (let attempt = 0; attempt < DESCRIBE_INSTANCE_ATTEMPTS; attempt += 1) {
      const response = await this.performAliyunRpcRequest<{ Disks?: { Disk?: Array<{ DiskId?: string }> } }>({
        accessKeyId: accountContext.accessKeyId, accessKeySecret: accountContext.accessKeySecret, regionId: accountContext.defaultRegion,
        action: 'DescribeDisks', parameters: { InstanceId: instanceId, DiskType: 'system', PageSize: '100' },
      });
      if (!Array.isArray(response.Disks?.Disk)) throw new Error('Malformed DescribeDisks response');
      const ids = response.Disks.Disk.map((d) => d.DiskId?.trim() ?? '').filter(Boolean);
      if (ids.length) return ids;
      if (attempt < DESCRIBE_INSTANCE_ATTEMPTS - 1) await sleep(adaptivePollDelayMs(attempt, DESCRIBE_INSTANCE_POLL_SCHEDULE_MS));
    }
    throw new Error('Created ECS instance has no visible system disk');
  }

  private async verifyAbsent(item: SingleInstanceExecutionItem, account: SystemCloudAccountContext, knownIds: string[]) {
    let consecutiveEmpty = 0;
    for (let attempt = 0; attempt < DESTROY_RETRY_ATTEMPTS; attempt += 1) {
      await this.assertCurrent(item);
      const byId = knownIds.length ? await this.listExistingInstanceIds({ accountContext: account, instanceIds: knownIds }) : [];
      const byTag = await this.findSingleInstanceIdsByRangeInstanceTag({
        accessKeyId: account.accessKeyId, accessKeySecret: account.accessKeySecret, regionId: account.defaultRegion, rangeInstanceId: item.instance.id,
      });
      if (!byId.length && !byTag.length) {
        consecutiveEmpty += 1;
        if (consecutiveEmpty >= (knownIds.length ? 2 : DESTROY_RETRY_ATTEMPTS)) {
          const current = (await this.prisma.rangeInstance.findUnique({ where: { id: item.instance.id } })) as unknown as RangeInstanceRecord | null;
          if (!knownIds.length && current?.singleInstanceConfig?.nativeCreateJobId) throw new Error('ECS creation outcome is unknown; empty queries do not prove cleanup');
          await this.assertInstanceDisksAbsent(item.instance, account);
          return;
        }
      } else {
        consecutiveEmpty = 0;
        if (byTag.some((id) => !knownIds.includes(id))) {
          throw new Error('Late tagged ECS has no independent recorded identity; retain the unknown creation outcome for recovery');
        }
      }
      if (attempt < DESTROY_RETRY_ATTEMPTS - 1) await sleep(readDestroyRetryIntervalMs());
    }
    throw new Error('ECS deletion could not be confirmed');
  }

  async assertNetworkUnused(profile: SingleInstanceNetworkProfileRecord, account: SystemCloudAccountContext) {
    if (!profile.vpcId) return;
    if (account.provider === 'openstack') {
      if (!account.providerConfig) throw new Error('OpenStack network usage check requires providerConfig');
      const ports = await createOpenStackClientForProvisioning(account).listPorts({ network_id: profile.vpcId }, account.defaultRegion);
      if (ports.some((p) => typeof p.deviceOwner === 'string' && p.deviceOwner.startsWith('compute:'))) {
        throw new Error('Default network still contains OpenStack Nova instances');
      }
      return;
    }
    const response = await this.performAliyunRpcRequest<AliyunDescribeInstancesResponse>({
      accessKeyId: account.accessKeyId, accessKeySecret: account.accessKeySecret, regionId: account.defaultRegion,
      action: 'DescribeInstances', parameters: { VpcId: profile.vpcId, PageSize: '100' },
    });
    if (normalizeInstanceDetails(response).length) throw new Error('Default network still contains cloud ECS instances');
  }

  private async deleteInstancesWithRetry(input: {
    accessKeyId: string; accessKeySecret: string; regionId: string; instanceIds: string[];
    assertCurrent?: () => Promise<void>; requireDeleteAcceptance?: boolean;
  }) {
    let pendingInstanceIds = input.instanceIds.slice();
    let lastError: unknown;
    for (let attempt = 0; attempt < DESTROY_RETRY_ATTEMPTS; attempt += 1) {
      await input.assertCurrent?.();
      if (!pendingInstanceIds.length) return;
      try {
        await this.performAliyunRpcRequest({
          accessKeyId: input.accessKeyId, accessKeySecret: input.accessKeySecret, regionId: input.regionId,
          action: 'DeleteInstances', method: 'POST', parameters: { Force: 'true', ...buildAliyunArrayParameters('InstanceId', pendingInstanceIds) },
        });
        return;
      } catch (error) {
        lastError = error;
        const message = error instanceof Error ? error.message : 'Unknown single-instance batch destroy error';
        if (DESTROY_ALREADY_GONE_ERROR_CODES.some((code) => message.includes(code))) {
          pendingInstanceIds = await this.listExistingInstanceIds({
            accountContext: { defaultRegion: input.regionId, accessKeyId: input.accessKeyId, accessKeySecret: input.accessKeySecret } as SystemCloudAccountContext,
            instanceIds: pendingInstanceIds,
          });
          if (!pendingInstanceIds.length) {
            if (input.requireDeleteAcceptance) throw new Error('ECS creation has not been observed; a NotFound response does not prove cleanup');
            return;
          }
          continue;
        }
        if (!message.includes(DESTROY_RETRYABLE_ERROR_CODE) || attempt >= DESTROY_RETRY_ATTEMPTS - 1) throw error;
        await sleep(readDestroyRetryIntervalMs());
      }
    }
    throw lastError instanceof Error ? lastError : new Error('Single-instance batch destroy exhausted retry attempts.');
  }

  private async waitForInstancesVisible(input: {
    accountContext: SystemCloudAccountContext; instanceIds: string[]; requirePublicIp?: boolean; requireRunning?: boolean;
  }) {
    let lastVisibleDetails: NormalizedInstanceDetail[] = [];
    for (let attempt = 0; attempt < DESCRIBE_INSTANCE_ATTEMPTS; attempt += 1) {
      const visibleDetails = (await this.describeInstances(input)).filter((d) => input.instanceIds.includes(d.instanceId));
      if (visibleDetails.length >= input.instanceIds.length) {
        lastVisibleDetails = visibleDetails;
        if ((!input.requirePublicIp || visibleDetails.every((d) => Boolean(d.publicIp))) && (!input.requireRunning || visibleDetails.every((d) => d.status === 'Running'))) {
          return visibleDetails;
        }
      }
      if (attempt < DESCRIBE_INSTANCE_ATTEMPTS - 1) await sleep(adaptivePollDelayMs(attempt, DESCRIBE_INSTANCE_POLL_SCHEDULE_MS));
    }
    if (lastVisibleDetails.length >= input.instanceIds.length) return lastVisibleDetails;
    throw new Error('Timed out waiting for ECS instances to become visible.');
  }

  private describeInstances(input: InstanceDescribeInput): Promise<NormalizedInstanceDetail[]> {
    if (!input.instanceIds.length) return Promise.resolve([]);
    const account = input.accountContext;
    if (!account.accountUid || !account.accountUidResolved || !account.cloudAccountContextId) return this.requestInstanceDetails(input);
    const key = createHash('sha256')
      .update(
        JSON.stringify([
          account.provider,
          account.cloudAccountContextId,
          account.accountUid,
          account.defaultRegion,
          account.defaultZoneId,
          account.accessKeyId,
          account.accessKeySecret,
        ]),
      )
      .digest('hex');
    return new Promise((resolve, reject) => {
      let pending = this.pendingInstanceDescribes.get(key);
      if (!pending) {
        pending = [];
        this.pendingInstanceDescribes.set(key, pending);
        const batch = pending;
        setTimeout(() => void this.flushInstanceDescribes(key, batch), DESCRIBE_BATCH_WINDOW_MS);
      }
      pending.push({ input: { accountContext: { ...account }, instanceIds: [...new Set(input.instanceIds)] }, resolve, reject });
    });
  }

  private async flushInstanceDescribes(key: string, pending: PendingInstanceDescribe[]) {
    // No response cache or in-flight reuse: every subsequent verification round queries the cloud again.
    this.pendingInstanceDescribes.delete(key);
    const ids = [...new Set(pending.flatMap((r) => r.input.instanceIds))];
    try {
      const details: NormalizedInstanceDetail[] = [];
      for (let offset = 0; offset < ids.length; offset += DESCRIBE_BATCH_MAX_IDS) {
        details.push(...(await this.requestInstanceDetails({ accountContext: pending[0].input.accountContext, instanceIds: ids.slice(offset, offset + DESCRIBE_BATCH_MAX_IDS) })));
      }
      for (const request of pending) {
        const requested = new Set(request.input.instanceIds);
        request.resolve(details.filter((d) => requested.has(d.instanceId)).map((d) => ({ ...d, tags: { ...d.tags } })));
      }
    } catch (error) {
      for (const request of pending) request.reject(error);
    }
  }

  private async requestInstanceDetails(input: InstanceDescribeInput) {
    const account = input.accountContext;
    if (account.provider === 'openstack') return this.describeOpenStackInstancesByIds(account, input.instanceIds);
    const response = await this.performAliyunRpcRequest<AliyunDescribeInstancesResponse>({
      accessKeyId: account.accessKeyId, accessKeySecret: account.accessKeySecret, regionId: account.defaultRegion,
      action: 'DescribeInstances', parameters: { InstanceIds: JSON.stringify(input.instanceIds), PageSize: '100' },
    });
    const raw = response.Instances?.Instance;
    const rows = Array.isArray(raw) ? raw : raw && typeof raw === 'object' ? [raw] : null;
    if (!rows || rows.some((row) => !row || typeof row !== 'object' || Array.isArray(row) || typeof row.InstanceId !== 'string' || !row.InstanceId.trim())) {
      throw new Error('DescribeInstances response contains malformed instance identities');
    }
    const details = normalizeInstanceDetails(response);
    if ((response.TotalCount !== undefined && (!Number.isSafeInteger(response.TotalCount) || response.TotalCount !== details.length))
      || new Set(details.map((d) => d.instanceId)).size !== details.length
      || details.some((d) => !input.instanceIds.includes(d.instanceId))) {
      throw new Error('DescribeInstances response is incomplete or contains duplicate instance ids');
    }
    return details;
  }

  private async listExistingInstanceIds(input: InstanceDescribeInput) {
    return (await this.describeInstances(input)).map((d) => d.instanceId).filter((id) => input.instanceIds.includes(id));
  }

  private async markCreateSubmitted(input: {
    item: SingleInstanceExecutionItem; instanceId: string; systemDiskIds: string[];
    profile: SingleInstanceNetworkProfileRecord | null; resolvedInstanceType: string; accountContext: SystemCloudAccountContext;
  }) {
    const hostKey = input.item.instance.singleInstanceConfig?.hostKey ?? 'single-ecs';
    let resourceSummary: RangeResourceSummary = {
      mode: 'ecs-native', vpcId: input.profile?.vpcId ?? null,
      subnetIds: input.item.instance.singleInstanceConfig?.assignedVswitchId ? { [hostKey]: input.item.instance.singleInstanceConfig.assignedVswitchId } : null,
      hostIds: { [hostKey]: input.instanceId },
      systemDiskIds: input.systemDiskIds.length > 0 ? { [hostKey]: input.systemDiskIds[0] } : null,
      resolvedInstanceType: input.resolvedInstanceType, resolvedImageId: input.item.instance.singleInstanceConfig?.imageId ?? null,
    };
    resourceSummary = await this.captureInstanceDisks(input.item, input.accountContext, resourceSummary);
    if (!(await this.adminTx.commitSingleInstanceClaim(input.item.job, {
      status: 'creating', accessEntry: { hostRole: hostKey, publicIp: null, privateIp: null, ssh: null }, resourceSummary, errorSummary: null,
    }))) throw new LostSingleInstanceClaimError();
    await this.assertCurrent(input.item);
    await syncRangeInstanceBillingLedger({
      prisma: this.prisma, adminTx: this.adminTx, instance: input.item.instance,
      regionId: input.accountContext.defaultRegion, cloudAccountUid: input.accountContext.accountUid,
      resourceSummary, sourceProvisionJobId: input.item.job.id, billingStartAt: new Date(),
    });
    await this.adminTx.commitSingleInstanceClaim(input.item.job, {}, { status: 'succeeded', finishedAt: new Date(), errorSummary: null });
  }

  private async markCreateFailure(items: SingleInstanceExecutionItem[], message: string, clearRecoveredResourceState = false, cleanupFailed = false) {
    for (const item of items) {
      if (!(await this.isCurrent(item))) continue;
      const clearedConfig = { ...item.instance.singleInstanceConfig! };
      delete clearedConfig.nativeCreateJobId;
      if (clearRecoveredResourceState) {
        await releaseRangeInstanceBillingLedger(this.prisma, item.instance, new Date());
        await releaseOpenStackSingleVmPortMappings(this.portMappings, item.instance);
      }
      for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
          await this.adminTx.commitSingleInstanceClaim(
            item.job,
            {
              status: cleanupFailed ? 'destroy_failed' : 'create_failed', errorSummary: message,
              ...(clearRecoveredResourceState ? { accessEntry: null, resourceSummary: null, singleInstanceConfig: clearedConfig } : {}),
            },
            { status: 'failed', finishedAt: new Date(), errorSummary: message },
          );
          break;
        } catch (error) {
          if (attempt === 1 || !(await this.isCurrent(item))) throw error;
        }
      }
    }
  }

  private async cleanupFailedSingleInstanceCreate(item: SingleInstanceExecutionItem, account: SystemCloudAccountContext, knownIds: string[]) {
    try {
      await this.assertCurrent(item);
      const taggedIds = await this.findSingleInstanceIdsByRangeInstanceTag({
        accessKeyId: account.accessKeyId, accessKeySecret: account.accessKeySecret, regionId: account.defaultRegion, rangeInstanceId: item.instance.id,
      });
      if (taggedIds.some((id) => !knownIds.includes(id))) {
        throw new Error('Tagged candidate has no exact native RunInstances receipt or prior inventory; automatic cleanup requires recovery');
      }
      const ids = [...new Set([...knownIds, ...taggedIds])];
      if (ids.length) {
        await this.assertCurrent(item);
        await this.rememberCleanupResources(item, account, ids);
        await this.deleteInstancesWithRetry({
          accessKeyId: account.accessKeyId, accessKeySecret: account.accessKeySecret, regionId: account.defaultRegion,
          instanceIds: ids, requireDeleteAcceptance: !taggedIds.length, assertCurrent: () => this.assertCurrent(item),
        });
      }
      await this.verifyAbsent(item, account, ids);
      return null;
    } catch (error) {
      return error instanceof Error ? error.message : 'Automatic cleanup failed';
    }
  }

  private async hasUnresolvedNativeCreate(item: SingleInstanceExecutionItem) {
    const createJobId = item.instance.singleInstanceConfig?.nativeCreateJobId;
    return Boolean(createJobId && (await this.prisma.provisionJob.findUnique({ where: { id: createJobId } }))?.status !== 'succeeded');
  }

  private async rememberCleanupResources(item: SingleInstanceExecutionItem, account: SystemCloudAccountContext, ids: string[]) {
    await this.assertCurrent(item);
    const current = (await this.prisma.rangeInstance.findUnique({ where: { id: item.instance.id } })) as unknown as RangeInstanceRecord | null;
    const summary = {
      ...(current?.resourceSummary ?? item.instance.resourceSummary ?? {}), mode: 'ecs-native' as const,
      hostIds: Object.fromEntries(ids.map((id, index) => [index === 0 ? item.instance.singleInstanceConfig!.hostKey : `cleanup-${index}`, id])),
    };
    await this.captureInstanceDisks(item, account, summary, true);
  }

  private async findSingleInstanceDetailsByRangeInstanceTag(
    input: { accessKeyId: string; accessKeySecret: string; regionId: string; rangeInstanceId: string },
    validateResponse = false,
  ) {
    const details: NormalizedInstanceDetail[] = [];
    let page = 1;
    let total = 0;
    do {
      const response = await this.performAliyunRpcRequest<AliyunDescribeInstancesResponse & { TotalCount?: number }>({
        accessKeyId: input.accessKeyId, accessKeySecret: input.accessKeySecret, regionId: input.regionId, action: 'DescribeInstances',
        parameters: { 'Tag.1.Key': 'RangeInstanceId', 'Tag.1.Value': input.rangeInstanceId, PageSize: '100', PageNumber: String(page) },
      });
      if (validateResponse) {
        if (!response.RequestId?.trim() || !Number.isSafeInteger(response.TotalCount) || response.TotalCount! < 0
          || response.PageNumber !== page || response.PageSize !== 100 || !Array.isArray(response.Instances?.Instance)
          || response.Instances.Instance.length > 100 || response.Instances.Instance.some((v) => !v.InstanceId?.trim()
            || !Array.isArray(v.Tags?.Tag) || v.Tags.Tag.some((t) => typeof t.TagKey !== 'string' || typeof t.TagValue !== 'string')
            || new Set(v.Tags.Tag.map((t) => t.TagKey)).size !== v.Tags.Tag.length)) {
          throw new Error('Cloud status response is incomplete or malformed');
        }
      }
      const pageDetails = normalizeInstanceDetails(response);
      if (validateResponse && pageDetails.some((d) => d.tags.RangeInstanceId !== input.rangeInstanceId)) {
        throw new Error('Cloud status response does not match the requested RangeInstanceId');
      }
      details.push(...pageDetails);
      total = Number(response.TotalCount ?? details.length);
      page += 1;
    } while ((page - 1) * 100 < total);
    if (validateResponse && (details.length !== total || new Set(details.map((d) => d.instanceId)).size !== details.length)) {
      throw new Error('Cloud status pagination does not prove a complete result');
    }
    return details;
  }

  private async findSingleInstanceIdsByRangeInstanceTag(input: { accessKeyId: string; accessKeySecret: string; regionId: string; rangeInstanceId: string }) {
    const instance = (await this.prisma.rangeInstance.findUnique({ where: { id: input.rangeInstanceId } })) as unknown as RangeInstanceRecord | null;
    if (!instance) throw new Error('Native cloud lookup requires its bound platform instance');
    const details = await this.findSingleInstanceDetailsByRangeInstanceTag(input, true);
    if (details.some((d) => d.tags.CreatedBy !== 'cyber-range-platform' || (d.tags.PlatformUserId ?? null) !== instance.ownerUserId
      || d.tags.PlatformScope !== (instance.ownerUserId ? 'user' : 'platform') || (d.tags.SingleInstanceBatchId ?? null) !== instance.singleInstanceBatchId)) {
      throw new Error('Native cloud resource ownership cannot be verified');
    }
    return details.map((d) => d.instanceId);
  }

  private async markDestroyFailure(items: SingleInstanceExecutionItem[], message: string) {
    for (const item of items) {
      await this.adminTx.commitSingleInstanceClaim(item.job, { status: 'destroy_failed', errorSummary: message }, { status: 'failed', finishedAt: new Date(), errorSummary: message });
    }
  }

  private async markDestroySucceeded(items: SingleInstanceExecutionItem[]) {
    for (const item of items) {
      await this.assertCurrent(item);
      await releaseRangeInstanceBillingLedger(this.prisma, item.instance, new Date());
      await releaseOpenStackSingleVmPortMappings(this.portMappings, item.instance);
      await this.adminTx.commitSingleInstanceClaim(item.job, { status: 'destroyed', errorSummary: null }, { status: 'succeeded', finishedAt: new Date(), errorSummary: null });
    }
  }

  private async tagAliyunResources(input: { accountContext: SystemCloudAccountContext; resourceType: 'disk'; resourceIds: string[]; tags: Record<string, string> }) {
    if (!input.resourceIds.length) return;
    await this.performAliyunRpcRequest({
      accessKeyId: input.accountContext.accessKeyId, accessKeySecret: input.accountContext.accessKeySecret,
      regionId: input.accountContext.defaultRegion, action: 'TagResources', method: 'POST',
      parameters: { ResourceType: input.resourceType, ...buildAliyunArrayParameters('ResourceId', input.resourceIds), ...buildAliyunTagParameters(input.tags) },
    });
  }

  private performAliyunRpcRequest<ResponsePayload>(input: {
    accessKeyId: string; accessKeySecret: string; regionId: string; action: string; method?: 'GET' | 'POST'; parameters?: Record<string, string>;
  }): Promise<ResponsePayload> {
    return executeAliyunRpcRequest<ResponsePayload>({
      service: 'ecs', accessKeyId: input.accessKeyId, accessKeySecret: input.accessKeySecret,
      regionId: input.regionId, action: input.action, method: input.method, parameters: input.parameters, errorStyle: 'native',
    });
  }

  private async describeOpenStackInstancesByIds(account: SystemCloudAccountContext, instanceIds: string[]): Promise<NormalizedInstanceDetail[]> {
    const uniqueIds = [...new Set(instanceIds.filter(Boolean))];
    if (!uniqueIds.length) return [];
    const client = createOpenStackClientForProvisioning(account);
    const servers = await runWithBoundedConcurrency(uniqueIds, DISK_INVENTORY_CONCURRENCY, (id) => client.getServer(id, account.defaultRegion));
    return servers.filter((s): s is OpenStackServer => Boolean(s)).map(normalizeOpenStackServerDetail);
  }

  private async describeOpenStackInstancesByRangeTag(account: SystemCloudAccountContext, rangeInstanceId: string): Promise<NormalizedInstanceDetail[]> {
    const servers = await createOpenStackClientForProvisioning(account).listServers({}, account.defaultRegion);
    return servers.filter((s) => s.metadata?.RangeInstanceId === rangeInstanceId).map(normalizeOpenStackServerDetail);
  }
}

function singleExecutionGroupKey(instance: RangeInstanceRecord) {
  const c = instance.singleInstanceConfig;
  return JSON.stringify([
    instance.ownerUserId,
    instance.singleInstanceBatchId,
    c?.cloudAccountContextId,
    c?.cloudAccountUid,
    c?.regionId,
    c?.zoneId,
    c?.networkProfileId,
    c?.cpu,
    c?.memory,
  ]);
}
function readRuntimePassword(instance: RangeInstanceRecord) {
  const hostKey = instance.singleInstanceConfig?.hostKey;
  const password = hostKey ? instance.runtimeCredentials?.[hostKey]?.password?.trim() : '';
  if (!password) throw new Error('Single-instance runtime password is missing.');
  return password;
}
function appendCleanupFailureMessage(createFailureMessage: string, cleanupFailureMessage: string | null) {
  return cleanupFailureMessage ? `${createFailureMessage}\nAutomatic cleanup failed: ${cleanupFailureMessage}` : createFailureMessage;
}
function compareByQuantityIndex(left: SingleInstanceExecutionItem, right: SingleInstanceExecutionItem) {
  return (left.instance.singleInstanceConfig?.quantityIndex ?? 0) - (right.instance.singleInstanceConfig?.quantityIndex ?? 0);
}
function resolveHostInstanceId(instance: RangeInstanceRecord) {
  const hostKey = instance.singleInstanceConfig?.hostKey ?? '';
  return hostKey ? instance.resourceSummary?.hostIds?.[hostKey] ?? null : null;
}
function readSystemDiskCategory() {
  return process.env.OPENTOFU_SYSTEM_DISK_CATEGORY?.trim() || DEFAULT_SYSTEM_DISK_CATEGORY;
}
function readInternetMaxBandwidthOut() {
  const value = Number(process.env.OPENTOFU_INTERNET_MAX_BANDWIDTH_OUT ?? DEFAULT_INTERNET_MAX_BANDWIDTH_OUT);
  return Number.isFinite(value) && value > 0 ? value : DEFAULT_INTERNET_MAX_BANDWIDTH_OUT;
}
function readDestroyRetryIntervalMs() {
  const value = Number(process.env.SINGLE_INSTANCE_DESTROY_RETRY_INTERVAL_MS ?? DEFAULT_DESTROY_RETRY_INTERVAL_MS);
  return Number.isFinite(value) && value >= 0 ? value : DEFAULT_DESTROY_RETRY_INTERVAL_MS;
}
