import type { Prisma } from '@aliyun-cyber-range/database/generated/client';
import { assertPrivateInstanceUse, instanceListFilter, instanceListSource, instanceTeachingContexts, type InstanceListFilterInput } from './instance-list-source';
import { canAccessAllInstanceOwners, hasWorkspaceInstanceReadAll, instanceHistoryJobs, listAllReadableInstanceOwners } from './instance-list-owner';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { describeAliyunEcsPasswordFailure, validateAliyunEcsPassword } from '@aliyun-cyber-range/scenario-runtime/compiled';
import { createHash, randomUUID } from 'node:crypto';

import type { SessionUserProfile } from './admin-user-auth';
import { loadCreatorDisplay, matchesCreatorFilter } from './creator-display';
import { generateAliyunEcsPassword } from './ecs-password-generator';
import {
  ADMIN_REPOSITORY,
  type AdminRepository,
  type CreateRangeInstanceInput,
  type RangeInstanceRecord,
  type PlatformImageAssetRecord,
} from './admin.repository';
import { RangeInstanceNodeActionsService } from './range-instance-node-actions.service';
import { SingleInstanceBatchExecutionService } from './single-instance-batch-execution.service';
import { SingleInstanceNetworkService } from './single-instance-network.service';
import { assertTencentImagesAvailable } from '../provisioning/tencent-cloud-zone-instance-scheduler';
import {
  assertOpenStackImagesAvailable,
  assertOpenStackNetworkAndVolumeQuotas,
  createOpenStackClientForProvisioning,
  probeOpenStackCinderAvailability,
  selectOpenStackHostFlavors,
  shouldBootOpenStackHostFromVolume,
} from '../provisioning/openstack-flavor-scheduler';
import { isOpenStackIdentifier, type OpenStackTargetAccessMode } from './openstack-types';
import { PlatformPortMappingService, sanitizeExtraMappedPorts, type PlatformAccessEntry } from './platform-port-mapping.service';
import { assertPlatformExpirationSupportsCloudDeadline, hasSingleInstanceLaunchWindow } from '../provisioning/cloud-release-deadlines';
import { SystemConfigService, type InstanceTypeAvailabilitySnapshot, type SystemCloudAccountContext } from './system-config.service';
import { isPowerJob, publicPowerControl } from './instance-power-types';
import type { LaunchSingleInstanceDto } from './dto/single-instance.dto';
import { ProvisioningWorkerService } from '../provisioning/provisioning-worker.service';
import { buildSingleInstanceBlueprint } from './single-instance-blueprint';
import {
  readOpenStackSingleRecordedResourceStatus,
  readTencentSingleRecordedResourceStatus,
} from './single-instance-recorded-resource-status';
import { packedImageArtifactSummaries } from './packed-image-diagnostic';
import { readPackedImageSourceSnapshots } from './packed-image-source-observation';
import { readAliyunImageSystemDisk } from './aliyun-image-capacity';
import { getCurrentCloudWorkspaceId, getCurrentCloudWorkspaceScope } from '../auth/cloud-workspace-scope';
import type { AuthenticatedPlatformRequest } from '../auth/request-auth-context';
import { TeachingInstancesService } from '../teaching/teaching-instances.service';
import type { TeachingImageSource } from '../teaching/teaching-image-source';

const SINGLE_INSTANCE_ACTION_ALLOWLIST = new Set(['reboot', 'open-vnc', 'pack-image']);

export type TeachingSingleInstanceIntake = {
  learnerId?: string;
  replacementId?: string;
  imageSource: TeachingImageSource;
  attemptId: string;
  paperItemId: string;
  requestId: string;
  verify(tx: Prisma.TransactionClient, member?: CreateRangeInstanceInput): Promise<Date>;
  record(tx: Prisma.TransactionClient, instance: RangeInstanceRecord): Promise<void>;
};

@Injectable()
export class SingleInstancesService {
  constructor(
    @Inject(ADMIN_REPOSITORY) private readonly adminRepository: AdminRepository,
    private readonly systemConfigService: SystemConfigService,
    private readonly singleInstanceNetworkService: SingleInstanceNetworkService,
    private readonly singleInstanceBatchExecutionService: SingleInstanceBatchExecutionService,
    private readonly provisioningWorkerService: ProvisioningWorkerService,
    private readonly rangeInstanceNodeActionsService: RangeInstanceNodeActionsService,
    @Optional() private readonly teaching?: TeachingInstancesService,
    @Optional() private readonly portMappings?: PlatformPortMappingService,
  ) {}

  async list(currentUser: SessionUserProfile, view: 'active' | 'history' = 'active', owner?: string, filterInput: InstanceListFilterInput = {}) {
    const filter = instanceListFilter(filterInput, currentUser.id);
    const requestedAllOwners = listAllReadableInstanceOwners(currentUser, 'single', owner);
    const allOwners = requestedAllOwners || Boolean(filter.creatorUserId && canAccessAllInstanceOwners(currentUser));
    const [instances, batches] = await Promise.all([
      this.adminRepository.listStandaloneSingleInstances(), this.adminRepository.listSingleInstanceBatchesWithInstances(),
    ]);
    const canSee = (instance: { ownerUserId: string | null; createdBy: string | null }) =>
      allOwners || this.isOwnedBy(instance.ownerUserId, instance.createdBy, currentUser.id);
    const matchesSource = (instance: RangeInstanceRecord) => filter.source === 'all' || instanceListSource(instance) === filter.source;
    const matchesCreator = (instance: RangeInstanceRecord) => matchesCreatorFilter(instance, filter.creatorUserId);
    const matchesId = (instance: RangeInstanceRecord) => !filter.id || instance.id === filter.id;
    const matchesView = (instance: RangeInstanceRecord) => isSingleInstanceHistoryStatus(instance.status) === (view === 'history');
    const standaloneInstances = instances.filter(instance => canSee(instance) && matchesSource(instance)
      && matchesCreator(instance) && matchesId(instance) && matchesView(instance));
    const matchingBatches = batches.filter(entry => canSee(entry.batch)).flatMap(entry => {
      const accessible = entry.instances.filter(canSee);
      const matching = accessible.filter(instance => matchesCreator(instance) && matchesSource(instance));
      const members = matching.filter(matchesView);
      if (!members.some(matchesId)) return [];
      if (matching.length !== accessible.length || (filter.source !== 'all' && members.length !== entry.instances.length)
        || this.isForeignRead(entry.batch, currentUser) || entry.instances.some(instance => this.isForeignRead(instance, currentUser))) {
        standaloneInstances.push(...members.filter(matchesId));
        return [];
      }
      return [{ batch: entry.batch, instances: members }];
    });
    const rows = [...standaloneInstances, ...matchingBatches.flatMap(entry => entry.instances)];
    const [toListItem, withCreator, jobs] = await Promise.all([
      this.listItemMapper(rows, currentUser),
      loadCreatorDisplay(this.adminRepository, [...rows, ...matchingBatches.map(entry => entry.batch)]),
      instanceHistoryJobs(this.adminRepository, 'single', currentUser, rows, view === 'history' && filterInput.historyJobs === true),
    ]);
    const item = (instance: RangeInstanceRecord) => withCreator({ ...toListItem(instance), ...(jobs ? { historyJobs: jobs.get(instance.id) ?? [] } : {}) });
    return {
      batches: matchingBatches.map(({ batch, instances }) => ({ batch: withCreator(batch), instances: instances.map(item) })),
      standaloneInstances: standaloneInstances.map(item),
    };
  }

  async getById(id: string, currentUser: SessionUserProfile) {
    const instance = await this.requireSingleInstance(id);
    const readOnly = this.isForeignRead(instance, currentUser);
    if (readOnly && !hasWorkspaceInstanceReadAll(currentUser, 'single')) throw new ForbiddenException('Single instance access denied');
    const [toListItem, withCreator] = await Promise.all([
      this.listItemMapper([instance], currentUser), loadCreatorDisplay(this.adminRepository, [instance]),
    ]);
    const detail = withCreator(toListItem(instance));
    if (readOnly) return { ...detail, packedImageArtifacts: [], packSourceSnapshots: [] };
    const packedImageArtifacts = packedImageArtifactSummaries(instance, await this.adminRepository.listPackedImageArtifacts({ sourceRangeInstanceId: id, cloudAccountUid: instance.singleInstanceConfig?.cloudAccountUid ?? undefined,
      regionId: instance.singleInstanceConfig?.regionId }));
    const packSourceSnapshots = await readPackedImageSourceSnapshots(packedImageArtifacts, this.systemConfigService);
    return { ...detail, packedImageArtifacts, packSourceSnapshots };
  }

  private async listItemMapper(rows: RangeInstanceRecord[], actor: SessionUserProfile) {
    const managedIds = this.workspaceManagedIds(rows, actor);
    const openStackRows = rows.filter((row) => row.cloudProvider === 'openstack');
    const workspaceId = openStackRows[0]?.cloudWorkspaceId ?? getCurrentCloudWorkspaceId() ?? null;
    const [contexts, powerActions, managed, portMappingState] = await Promise.all([
      instanceTeachingContexts(this.adminRepository, rows, canAccessAllInstanceOwners(actor) || hasWorkspaceInstanceReadAll(actor, 'single')),
      this.teachingPowerActions(rows, actor),
      this.teaching?.workspaceSingleActions(actor, managedIds),
      openStackRows.length > 0 && workspaceId && this.portMappings
        ? Promise.all([
            this.portMappings.resolveWorkspaceAccessConfig(workspaceId),
            this.portMappings.listActiveMappingsForResources(
              workspaceId,
              'single_vm',
              openStackRows.map((row) => row.id),
            ),
          ])
            .then(([cfg, grouped]) => ({ accessMode: cfg.targetAccessMode, grouped }))
            .catch(() => null)
        : Promise.resolve(null),
    ]);
    return (row: RangeInstanceRecord) => {
      const readOnly = this.isForeignRead(row, actor);
      const isOpenStack = row.cloudProvider === 'openstack';
      const accessMode: OpenStackTargetAccessMode =
        isOpenStack && portMappingState ? portMappingState.accessMode : 'direct_fip';
      const platformPortMappings: PlatformAccessEntry[] =
        !readOnly && isOpenStack && portMappingState
          ? portMappingState.grouped.get(row.id) ?? []
          : [];
      return {
        ...toSingleInstanceListItem(row, readOnly,
          actor.rbacMode !== 'enforce' || actor.isPlatformManager === true || !!actor.permissions?.includes('range.credentials.read')),
        ...(isOpenStack ? { accessMode, targetAccessMode: accessMode, platformPortMappings } : {}),
        teachingContext: contexts.get(row.id) ?? null, teachingPowerAction: powerActions.get(row.id) ?? null,
        ...managed?.get(row.id),
      };
    };
  }

  private workspaceManagedIds(rows: RangeInstanceRecord[], actor: SessionUserProfile) {
    return rows
      .filter(row => row.ownerUserId && row.singleInstanceConfig?.cloudAccountContextId && row.resourceSummary?.mode !== 'dry-run'
        && (instanceListSource(row) === 'class' || this.isForeignRead(row, actor)))
      .map(row => row.id);
  }

  workspaceReboot(request: AuthenticatedPlatformRequest, id: string, version: unknown, requestId: unknown) {
    if (!this.teaching) throw new ForbiddenException('委派重启入口不可用。');
    return this.teaching.workspaceReboot(request, id, version, requestId);
  }

  workspaceRebootStatus(request: AuthenticatedPlatformRequest, id: string, requestId: unknown) {
    if (!this.teaching) throw new ForbiddenException('委派重启入口不可用。');
    return this.teaching.workspaceRebootStatus(request, id, requestId);
  }

  async mcpUsesDelegation(request: AuthenticatedPlatformRequest, id: string, action: 'reboot' | 'release' | 'power') {
    const instance = await this.requireSingleInstance(id);
    const source = instanceListSource(instance);
    if (action === 'power' && source === 'unknown') throw new ForbiddenException('无法核验原单机来源。');
    if ((source === 'private' || action === 'release' || action === 'power' && canAccessAllInstanceOwners(request.adminUser)) && !this.isForeignRead(instance, request.adminUser)) return false;
    if (!this.teaching || source === 'unknown') throw new ForbiddenException('当前实例或账号不支持委派操作。');
    await this.teaching.assertWorkspaceSingleAccess(request, id, action);
    return true;
  }

  async prepareWorkspaceConfirmation(request: AuthenticatedPlatformRequest, id: string, action: 'reboot' | 'release', requestId: string) {
    const instance = await this.requireSingleInstance(id);
    const options = (await this.teaching?.workspaceSingleActions(request.adminUser, [id], [action]))?.get(id);
    const availability = action === 'reboot' ? options?.workspaceReboot : options?.workspaceRelease;
    if (!availability || !('canReboot' in availability ? availability.canReboot : availability.canRelease))
      throw new ConflictException('当前实例无法执行该操作，请核对状态和原请求。');
    return { targetId: id, targetSnapshot: { mode: 'workspace', targetId: id, expectedVersion: availability.version, requestId },
      summary: { targetName: instance.name || id, action: action === 'release' ? 'destroy' : 'reboot', destructive: true } };
  }

  async prepareWorkspacePowerConfirmation(request: AuthenticatedPlatformRequest, id: string, action: 'economical_stop' | 'resume') {
    const instance = await this.requireSingleInstance(id);
    const options = (await this.teaching?.workspaceSingleActions(request.adminUser, [id], ['power']))?.get(id)?.workspacePower;
    if (options?.action !== action) throw new ConflictException('实例状态已变化，请核对可用操作。');
    return { targetId: id, targetSnapshot: { mode: 'workspace', targetId: id, action, expectedVersion: options.version, requestId: randomUUID() },
      summary: { targetName: instance.name, action, impact: action === 'resume' ? '恢复原实例并继续计算费用。' : '停机将断开这台实例的连接。' } };
  }

  workspacePower(request: AuthenticatedPlatformRequest, id: string, body: Parameters<TeachingInstancesService['workspacePower']>[2],
    service: import('./instance-power.service').InstancePowerService) {
    if (!this.teaching) throw new ForbiddenException('委派电源入口不可用。');
    return this.teaching.workspacePower(request, id, body, service);
  }

  workspacePowerStatus(request: AuthenticatedPlatformRequest, id: string, requestId: unknown) {
    if (!this.teaching) throw new ForbiddenException('委派电源入口不可用。');
    return this.teaching.workspacePowerStatus(request, id, requestId);
  }

  workspaceLifecycleVerify(request: AuthenticatedPlatformRequest, id: string, jobId: string, version: unknown) {
    if (!this.teaching) throw new ForbiddenException('委派核验入口不可用。');
    return this.teaching.workspaceLifecycleVerify(request, id, jobId, version,
      row => this.singleInstanceBatchExecutionService.findCloudInstanceIdsByRangeInstanceId(id, row));
  }

  workspacePowerVerify(request: AuthenticatedPlatformRequest, id: string, jobId: string, version: unknown,
    service: import('./instance-power.service').InstancePowerService) {
    if (!this.teaching) throw new ForbiddenException('委派电源入口不可用。');
    return this.teaching.workspacePowerVerify(request, id, jobId, version, service);
  }

  workspaceRelease(request: AuthenticatedPlatformRequest, id: string, version: unknown, requestId: unknown) {
    if (!this.teaching) throw new ForbiddenException('委派回收入口不可用。');
    return this.teaching.workspaceRelease(request, id, version, requestId);
  }

  workspaceReleaseStatus(request: AuthenticatedPlatformRequest, id: string, requestId: unknown) {
    if (!this.teaching) throw new ForbiddenException('委派回收入口不可用。');
    return this.teaching.workspaceReleaseStatus(request, id, requestId);
  }

  private async teachingPowerActions(rows: RangeInstanceRecord[], actor: SessionUserProfile) {
    const workspaceId = getCurrentCloudWorkspaceId();
    return this.teaching && workspaceId && canAccessAllInstanceOwners(actor)
      && (actor.rbacMode !== 'enforce' || actor.permissions?.includes('range.instance.control'))
      ? this.teaching.rangePowerActions(actor, workspaceId, rows.filter(row => instanceListSource(row) === 'class').map(row => row.id))
      : new Map<string, import('./instance-power-types').PowerAction>();
  }

  private isForeignRead(instance: Pick<RangeInstanceRecord, 'ownerUserId' | 'createdBy'>, currentUser: SessionUserProfile) {
    return !canAccessAllInstanceOwners(currentUser) && !this.isOwnedBy(instance.ownerUserId, instance.createdBy, currentUser.id);
  }

  async getCloudResourceStatus(id: string, currentUser: SessionUserProfile) {
    const instance = await this.requireSingleInstance(id, currentUser);
    const recordedResourceStatus = instance.cloudProvider === 'tencent_cloud'
      ? await readTencentSingleRecordedResourceStatus(instance, await this.singleInstanceBatchExecutionService.resolveInstanceAccount(instance), this.adminRepository)
      : instance.cloudProvider === 'openstack'
        ? await readOpenStackSingleRecordedResourceStatus(instance, await this.singleInstanceBatchExecutionService.resolveInstanceAccount(instance), this.adminRepository)
        : undefined;
    const result = await this.singleInstanceBatchExecutionService.findCloudInstanceIdsByRangeInstanceId(instance.id, instance);

    return {
      singleInstanceId: instance.id,
      regionId: result.regionId,
      exists: result.instanceIds.length > 0,
      instanceIds: result.instanceIds,
      matchedInstances:result.matchedInstances,
      checkedAt: new Date().toISOString(),
      ...(recordedResourceStatus ? { recordedResourceStatus } : {}),
    };
  }

  async getAccessById(id: string, currentUser: SessionUserProfile) {
    const instance = await this.requireSingleInstance(id, currentUser);
    assertPrivateInstanceUse(instance, '从通用入口读取凭据');
    let openStackPortAccess:
      | { accessMode: OpenStackTargetAccessMode; targetAccessMode: OpenStackTargetAccessMode; platformPortMappings: PlatformAccessEntry[] }
      | undefined;
    const wsId = instance.cloudWorkspaceId ?? getCurrentCloudWorkspaceId() ?? null;
    if (instance.cloudProvider === 'openstack' && wsId && this.portMappings) {
      const [cfg, grouped] = await Promise.all([
        this.portMappings.resolveWorkspaceAccessConfig(wsId),
        this.portMappings.listActiveMappingsForResources(wsId, 'single_vm', [instance.id]),
      ]).catch(() => [null, null] as const);
      if (cfg && grouped) {
        openStackPortAccess = {
          accessMode: cfg.targetAccessMode,
          targetAccessMode: cfg.targetAccessMode,
          platformPortMappings: grouped.get(instance.id) ?? [],
        };
      }
    }
    return {
      id: instance.id,
      runtimeCredentials: instance.runtimeCredentials,
      accessEntry: instance.accessEntry
        ? {
            hostRole: instance.accessEntry.hostRole,
            publicIp: instance.accessEntry.publicIp,
            privateIp: instance.accessEntry.privateIp,
            ssh: instance.accessEntry.ssh,
          }
        : null,
      ...(openStackPortAccess ?? {}),
    };
  }

  async prepareLaunchConfirmation(input: LaunchSingleInstanceDto & { expiresAt: string }, currentUserId: string) {
    const { image, account } = await this.privateLaunchTarget(input.platformImageAssetId, currentUserId);
    const requestedFlavor = image.provider === 'openstack' ? normalizeOptionalValue(input.flavorName) : null;
    const explicitFlavor = requestedFlavor
      ? await this.resolveExplicitOpenStackFlavor(account, requestedFlavor)
      : null;
    const cpu = explicitFlavor?.cpu ?? input.cpu;
    const memory = explicitFlavor?.memory ?? input.memory;
    const systemDiskSize = image.provider === 'alibaba_cloud'
      ? await this.resolveAliyunSystemDiskSize(input.systemDiskSize, image.imageId, account)
      : image.provider === 'openstack'
        ? explicitFlavor
          ? (await this.resolveOpenStackExplicitFlavorDiskSize(input.systemDiskSize, explicitFlavor.flavor, image.imageId, account, explicitFlavor.cinderAvailable)).diskSize
          : await this.resolveOpenStackSystemDiskSize(input.systemDiskSize, image.imageId, account)
        : input.systemDiskSize ?? 50;
    const ingress = 'All protocols and ports from 0.0.0.0/0';
    return {
      targetId: image.id,
      targetSnapshot: {
        imageId: image.imageId,
        imageName: image.displayName,
        regionId: image.regionId,
        instanceName: input.name,
        ...(explicitFlavor ? { flavorName: explicitFlavor.flavor.name || explicitFlavor.flavor.id } : {}),
        cpu,
        memory,
        systemDiskSize,
        quantity: input.quantity,
        expiresAt: input.expiresAt,
        ingress,
      },
      summary: {
        targetName: input.name,
        imageName: image.displayName,
        ...(explicitFlavor ? { flavorName: explicitFlavor.flavor.name || explicitFlavor.flavor.id } : {}),
        cpu,
        memory,
        systemDiskSize,
        quantity: input.quantity,
        expiresAt: input.expiresAt,
        ingress,
        destructive: false,
      },
    };
  }

  async prepareDestroyConfirmation(id: string, currentUser: SessionUserProfile) {
    const instance = await this.requireSingleInstance(id, currentUser);
    return {
      targetId: instance.id,
      targetSnapshot: { status: instance.status, name: instance.name },
      summary: { targetName: instance.name || instance.id, destructive: true },
    };
  }

  async prepareDestroyBatchConfirmation(batchId: string, currentUser: SessionUserProfile) {
    const group = await this.requireOwnedBatch(batchId, currentUser);
    return {
      targetId: group.batch.id,
      targetSnapshot: {
        batchName: group.batch.name,
        instanceCount: group.instances.filter((instance) => !isSingleInstanceHistoryStatus(instance.status)).length,
      },
      summary: { targetName: group.batch.name, destructive: true },
    };
  }

  async prepareRetryConfirmation(id: string, currentUser: SessionUserProfile) {
    const instance = await this.requireSingleInstance(id, currentUser);
    return {
      targetId: instance.id,
      targetSnapshot: { status: instance.status, name: instance.name },
      summary: { targetName: instance.name || instance.id, destructive: false },
    };
  }

  async prepareActionConfirmation(id: string, action: 'reboot' | 'pack-image', currentUser: SessionUserProfile) {
    const instance = await this.requireSingleInstance(id, currentUser);
    if (action === 'reboot') assertPrivateInstanceUse(instance, '从通用入口重启');
    return {
      targetId: instance.id,
      targetSnapshot: { status: instance.status, name: instance.name, action },
      summary: { targetName: instance.name || instance.id, action, destructive: action === 'reboot' },
    };
  }

  async launch(input: LaunchSingleInstanceDto & { expiresAt: string }, currentUserId: string, teaching?: TeachingSingleInstanceIntake) {
    this.assertFutureInstanceExpiration(input.expiresAt);
    const target = teaching ? null : await this.privateLaunchTarget(input.platformImageAssetId, currentUserId);
    const accountContext = target?.account ?? await this.systemConfigService.getExecutionAccountContext({ cloudAccountContextId: teaching!.imageSource.cloudAccountContextId });
    try { assertPlatformExpirationSupportsCloudDeadline(accountContext.provider, input.expiresAt); }
    catch (error) { throw new ConflictException(error instanceof Error ? error.message : '云端截止时间不可用。'); }
    if (!accountContext.accountUid || !accountContext.cloudAccountContextId) throw new ConflictException('创建实例前必须配置并验证云账号。');
    if (!hasSingleInstanceLaunchWindow(accountContext.provider, new Date(input.expiresAt))) throw new ConflictException('腾讯云定时销毁需至少预留十分钟，请延长实例到期时间。');
    const launchImage = target?.image ?? await this.launchImage(input.platformImageAssetId, currentUserId, accountContext, teaching);
    const password = input.password?.trim();
    if (password && accountContext.provider === 'alibaba_cloud') {
      this.assertProvidedLaunchPassword(password, await this.launchUsername(launchImage));
    } else if (password && accountContext.provider === 'openstack') {
      this.assertProvidedOpenStackPassword(password);
    }
    const requestedFlavor = accountContext.provider === 'openstack' ? normalizeOptionalValue(input.flavorName) : null;
    let resolvedInput: LaunchSingleInstanceDto & { expiresAt: string } = input;
    let availability: InstanceTypeAvailabilitySnapshot;
    let diskSize: number;

    if (requestedFlavor) {
      const explicit = await this.resolveExplicitOpenStackFlavor(accountContext, requestedFlavor);
      resolvedInput = {
        ...input,
        flavorName: explicit.flavor.name || explicit.flavor.id,
        cpu: explicit.cpu,
        memory: explicit.memory,
      };
      availability = explicit.availability;
      const resolvedDisk = await this.resolveOpenStackExplicitFlavorDiskSize(
        input.systemDiskSize,
        explicit.flavor,
        launchImage.imageId,
        accountContext,
        explicit.cinderAvailable,
      );
      diskSize = resolvedDisk.diskSize;
    } else {
      const [availabilityResult, diskSizeResult] = await Promise.allSettled([
        this.systemConfigService.getInstanceTypeAvailabilityInContext({ cpu: input.cpu, memory: input.memory }, accountContext),
        accountContext.provider === 'alibaba_cloud'
          ? this.resolveAliyunSystemDiskSize(input.systemDiskSize, launchImage.imageId, accountContext)
          : accountContext.provider === 'openstack'
            ? this.resolveOpenStackSystemDiskSize(input.systemDiskSize, launchImage.imageId, accountContext)
            : Promise.resolve(input.systemDiskSize ?? 50),
      ]);
      if (availabilityResult.status === 'rejected') throw availabilityResult.reason;
      const offered = availabilityResult.value;
      const matches = accountContext.provider === 'tencent_cloud' ? offered.matches.filter(match => match.architecture === 'X86_64') : offered.matches;
      availability = { ...offered, matches, exactAvailable: offered.exactAvailable && matches.length > 0 };
      if (!availability.exactAvailable || !availability.matches.length) throw new ConflictException(availability.warning ?? '规格不可售');
      if (diskSizeResult.status === 'rejected') throw diskSizeResult.reason;
      diskSize = diskSizeResult.value;
    }

    const { batch, created } = await this.adminRepository.withSingleInstanceControlLock(() =>
      this.launchLocked(resolvedInput, currentUserId, accountContext, availability, launchImage.imageId, diskSize, teaching));
    const withCreator = await loadCreatorDisplay(this.adminRepository, [batch, ...created]);
    return { batch: withCreator(batch), instances: created.map(withCreator) };
  }

  private async launchLocked(input: LaunchSingleInstanceDto & { expiresAt: string }, currentUserId: string,
    accountContext: SystemCloudAccountContext, availability: InstanceTypeAvailabilitySnapshot, checkedImageId: string,
    systemDiskSize: number, teaching?: TeachingSingleInstanceIntake) {
    this.assertFutureInstanceExpiration(input.expiresAt);
    if (accountContext.provider === 'tencent_cloud' && availability.matches[0]?.architecture !== 'X86_64') throw new ConflictException('腾讯云实例需要已核验的 x86_64 可售机型。');

    if (accountContextFingerprint(accountContext) !== accountContextFingerprint(await this.systemConfigService.getExecutionAccountContext({ regionId: accountContext.defaultRegion,
      ...(teaching ? { cloudAccountContextId: teaching.imageSource.cloudAccountContextId } : {}) })))
      throw new ConflictException('云账号配置在规格检查期间发生变化，请重新提交。');
    const selectedImageForCapacity = await this.launchImage(input.platformImageAssetId, currentUserId, accountContext, teaching);
    if (selectedImageForCapacity.imageId !== checkedImageId) throw new ConflictException('镜像来源在规格检查期间发生变化，请重新提交。');
    if (accountContext.provider === 'tencent_cloud') {
      const metadata = await assertTencentImagesAvailable(accountContext,[selectedImageForCapacity.imageId]);
      if (systemDiskSize < metadata[selectedImageForCapacity.imageId].minimumSystemDiskSize) throw new ConflictException(`腾讯云镜像至少需要 ${metadata[selectedImageForCapacity.imageId].minimumSystemDiskSize} GiB 系统盘。`);
    }
    let resolvedOpenStackBootFromVolume: boolean | undefined;
    if (accountContext.provider === 'openstack') {
      const osClient = createOpenStackClientForProvisioning(accountContext);
      const [metadata, cinderAvailable] = await Promise.all([
        assertOpenStackImagesAvailable(accountContext, [selectedImageForCapacity.imageId], { client: osClient }),
        probeOpenStackCinderAvailability(osClient, accountContext.defaultRegion),
      ]);
      const minDisk = metadata[selectedImageForCapacity.imageId]?.minimumSystemDiskSize ?? 0;
      if (systemDiskSize < minDisk) {
        throw new ConflictException(`OpenStack 镜像至少需要 ${minDisk} GiB 系统盘，当前设置为 ${systemDiskSize} GiB。`);
      }
      const allocatePublicIp = Boolean(
        accountContext.providerConfig?.externalNetworkName?.trim() ||
          accountContext.providerConfig?.externalNetworkId?.trim(),
      );
      const chosenFlavor = availability.matches[0]?.instanceTypeId;
      try {
        const selectedFlavors = await selectOpenStackHostFlavors(
          accountContext,
          Array.from({ length: input.quantity }, (_, index) => ({
            key: `single-ecs-${index + 1}`,
            vcpus: input.cpu,
            memoryGiB: input.memory,
            systemDiskGiB: systemDiskSize,
            ...(chosenFlavor
              ? isOpenStackIdentifier(chosenFlavor)
                ? { flavorId: chosenFlavor }
                : { flavorName: chosenFlavor }
              : {}),
          })),
          { client: osClient, cinderAvailable },
        );
        const bfvCount = Object.values(selectedFlavors).filter((item) => item.bootFromVolume === true).length;
        resolvedOpenStackBootFromVolume = bfvCount > 0;
        if (resolvedOpenStackBootFromVolume && (!Number.isInteger(systemDiskSize) || systemDiskSize < 10 || systemDiskSize > 2048)) {
          throw new Error(`OpenStack 从卷启动系统盘大小须为 10–2048 GiB 的整数，当前设置为 ${systemDiskSize} GiB。`);
        }
        await assertOpenStackNetworkAndVolumeQuotas(
          accountContext,
          {
            network: {
              port: input.quantity,
              floatingip: allocatePublicIp ? input.quantity : 0,
            },
            volume: bfvCount > 0
              ? {
                  volumes: bfvCount,
                  gigabytes: bfvCount * Math.max(10, systemDiskSize),
                }
              : undefined,
          },
          { client: osClient },
        );
      } catch (error) {
        throw new ConflictException(error instanceof Error ? error.message : 'OpenStack 配额或规格校验失败。');
      }
    }
    const admissionDeadline = teaching ? await this.adminRepository.withSingleInstanceTransaction(async (_repository, tx) => {
      if (!tx) throw new Error('Teaching single-instance intake requires its database transaction');
      const expiresAt = await teaching.verify(tx);
      this.assertTeachingLaunchDeadline(accountContext, expiresAt);
      return expiresAt;
    }) : new Date(input.expiresAt);
    const profile = await this.singleInstanceNetworkService.ensureDefaultProfile(accountContext, teaching?.learnerId ?? currentUserId, Boolean(teaching));
    this.assertFutureInstanceExpiration(input.expiresAt);
    const [image, activeCount] = await Promise.all([
      this.launchImage(input.platformImageAssetId, currentUserId, accountContext, teaching),
      this.adminRepository.countCurrentSingleInstances(),
    ]);
    if (image.imageId !== checkedImageId) throw new ConflictException('镜像来源在网络准备期间发生变化，请重新提交。');
    if (accountContext.provider === 'tencent_cloud') {
      const metadata = await assertTencentImagesAvailable(accountContext,[image.imageId]);
      if (systemDiskSize < metadata[image.imageId].minimumSystemDiskSize) throw new ConflictException('腾讯云镜像系统盘要求已变化，请重新提交。');
    }
    if (accountContext.provider === 'openstack') {
      const metadata = await assertOpenStackImagesAvailable(accountContext, [image.imageId]);
      const minDisk = metadata[image.imageId]?.minimumSystemDiskSize ?? 0;
      if (systemDiskSize < minDisk) {
        throw new ConflictException(`OpenStack 镜像系统盘要求已变化（至少 ${minDisk} GiB），请重新提交。`);
      }
    }
    const extraMappedPorts = sanitizeExtraMappedPorts(input.extraMappedPorts);
    const runtimeUsername = await this.launchUsername(image);
    const sharedPassword = input.password?.trim() || null;
    if (sharedPassword && accountContext.provider === 'alibaba_cloud') this.assertProvidedLaunchPassword(sharedPassword, runtimeUsername);
    else if (sharedPassword && accountContext.provider === 'openstack') this.assertProvidedOpenStackPassword(sharedPassword);
    const quantity = input.quantity;
    const preparedMembers: CreateRangeInstanceInput[] = [];
    for (let index = 0; index < quantity; index += 1) {
      const quantityIndex = index + 1;
      const password = sharedPassword ?? generateAliyunEcsPassword();
      const network = this.singleInstanceNetworkService.allocateVswitch(profile, activeCount + index);
      const name = this.resolveIndexedValue(input.name, quantityIndex, quantity);
      const requestedHostBaseName =
        normalizeOptionalValue(input.hostName) ?? normalizeOptionalValue(image.defaultHostName) ?? null;
      const hostName = requestedHostBaseName
        ? this.resolveIndexedValue(requestedHostBaseName, quantityIndex, quantity)
        : null;
      const hostKey = `single-ecs-${quantityIndex}`;
      const blueprint = buildSingleInstanceBlueprint({
        resolvedInstanceType: availability.matches[0].instanceTypeId,
        name,
        hostKey,
        hostName: hostName ?? name,
        privateIp: network.privateIp,
        password,
        cpu: input.cpu,
        memory: input.memory,
        image,
        regionId: profile.regionId,
        zoneId: profile.zoneId,
        vpcCidr: profile.vpcCidr,
        zoneKey: network.zoneKey,
        zoneCidr: network.vswitchCidr,
      });

      preparedMembers.push({
        name,
        creatorUserId: currentUserId,
        createdBy: currentUserId,
        ownerUserId: teaching?.learnerId ?? currentUserId,
        cloudProvider: accountContext.provider,
        instanceMode: 'single',
        status: 'pending_create',
        expiresAt: input.expiresAt,
        runtimeTopologyGraph: blueprint.runtimeTopologyGraph,
        runtimeScenarioTemplateSpec: blueprint.runtimeScenarioTemplateSpec as Record<string, unknown>,
        runtimeCompiledProvisionSpec: blueprint.runtimeCompiledProvisionSpec as Record<string, unknown>,
        runtimeCredentials: {
          [hostKey]: {
            username: runtimeUsername,
            password,
          },
        },
        singleInstanceConfig: {
          executionBackend: 'opentofu',
          cloudAccountContextId: accountContext.cloudAccountContextId,
          cloudAccountUid: accountContext.accountUid, regionId: profile.regionId, zoneId: profile.zoneId,
          networkProfileId: profile.id, resolvedInstanceType: availability.matches[0].instanceTypeId,
          autoReleaseTime: null,
          baseName: input.name,
          quantityIndex,
          hostKey,
          hostName,
          platformImageAssetId: image.id,
          imageId: image.imageId,
          imageDisplayName: image.displayName,
          cpu: input.cpu,
          memory: input.memory,
          systemDiskSize,
          ...(resolvedOpenStackBootFromVolume !== undefined ? { bootFromVolume: resolvedOpenStackBootFromVolume } : {}),
          ...(extraMappedPorts.length > 0 ? { extraMappedPorts } : {}),
          remark: input.remark?.trim() || null,
          assignedVswitchId: network.vswitchId,
        },
      });
    }

    return this.adminRepository.withSingleInstanceTransaction(async (repository, tx) => {
      if (teaching && (!tx || preparedMembers.length !== 1)) throw new Error('Teaching single-instance intake requires its database transaction');
      const expiresAt = teaching ? new Date(Math.min(admissionDeadline.valueOf(), (await teaching.verify(tx!, preparedMembers[0])).valueOf())) : admissionDeadline;
      if (teaching) this.assertTeachingLaunchDeadline(accountContext, expiresAt);
      const batch = await repository.createSingleInstanceBatch({
        name: input.name,
        platformImageAssetId: image.id,
        imageId: image.imageId,
        imageDisplayName: image.displayName,
        cpu: input.cpu,
        memory: input.memory,
        systemDiskSize,
        quantity,
        remark: input.remark?.trim() || null,
        creatorUserId: currentUserId,
        createdBy: currentUserId,
        ownerUserId: teaching?.learnerId ?? currentUserId,
        expiresAt,
      });
      if (!teaching && preparedMembers.length > 1 && typeof repository.createSingleInstanceBatchMembers === 'function') {
        const created = await repository.createSingleInstanceBatchMembers({
          batchId: batch.id,
          members: preparedMembers,
          triggeredBy: currentUserId,
        });
        return { batch, created };
      }
      const created: RangeInstanceRecord[] = [];
      for (const member of preparedMembers) {
        const origin = teaching ? { id: teaching.replacementId, teachingAttemptId: teaching.attemptId, teachingPaperItemId: teaching.paperItemId,
          singleInstanceConfig: { ...member.singleInstanceConfig!, teachingLaunchRequestId: teaching.requestId }, expiresAt: expiresAt.toISOString() } : {};
        const instance = await repository.createRangeInstance({ ...member, ...origin, singleInstanceBatchId: batch.id });
        const job = await repository.createProvisionJob({ rangeInstanceId: instance.id, jobType: 'create', triggeredBy: currentUserId });
        const saved = await repository.updateRangeInstance(instance.id, { lastJobId: job.id });
        if (teaching) await teaching.record(tx!, saved);
        created.push(saved);
      }
      return { batch, created };
    });

  }

  private assertTeachingLaunchDeadline(account: SystemCloudAccountContext, expiresAt: Date) {
    this.assertFutureInstanceExpiration(expiresAt.toISOString());
    assertPlatformExpirationSupportsCloudDeadline(account.provider, expiresAt.toISOString());
    if (!hasSingleInstanceLaunchWindow(account.provider, expiresAt))
      throw new ConflictException('剩余作答时间不足以开启环境。');
  }

  async destroyBatch(batchId: string, currentUser: SessionUserProfile) {
    return this.adminRepository.withSingleInstanceControlLock(() => this.destroyBatchLocked(batchId, currentUser));
  }

  private async requireOwnedBatch(batchId: string, currentUser: SessionUserProfile) {
    const group = await this.adminRepository.getSingleInstanceBatchWithInstancesById(batchId);
    if (!group) throw new NotFoundException('Single instance batch not found');
    this.assertBatchAccess(group.batch.ownerUserId, group.batch.createdBy, currentUser);
    return group;
  }

  private async destroyBatchLocked(batchId: string, currentUser: SessionUserProfile) {
    const group = await this.requireOwnedBatch(batchId, currentUser);
    if(!canAccessAllInstanceOwners(currentUser) && group.instances.some(instance=>!this.isOwnedBy(instance.ownerUserId,instance.createdBy,currentUser.id))) throw new ForbiddenException('Single instance batch member access denied');
    if (group.instances.some(instance => ['pending_create','creating'].includes(instance.status))) throw new ConflictException('批次仍在创建，请等待创建完成后销毁。');
    await this.assertOpenTofuBatchCreationFinished(group.instances);
    const targetInstances = group.instances.filter((instance) => ['running','destroy_failed'].includes(instance.status));

    for (const instance of targetInstances) {
      const job = await this.adminRepository.createProvisionJob({
        rangeInstanceId: instance.id,
        jobType: 'destroy',
        triggeredBy: currentUser.id,
      });

      await this.adminRepository.updateRangeInstance(instance.id, {
        status: 'pending_destroy',
        lastJobId: job.id,
      });
    }

    return {
      batchId,
      jobCount: targetInstances.length,
    };
  }

  async destroy(id: string, currentUser: SessionUserProfile) {
    return this.adminRepository.withSingleInstanceControlLock(() => this.destroyLocked(id, currentUser));
  }

  private async destroyLocked(id: string, currentUser: SessionUserProfile) {
    const instance = await this.requireSingleInstance(id, currentUser);
    const power = instance.lastJobId ? await this.adminRepository.getProvisionJobById(instance.lastJobId) : null;
    if (isPowerJob(power) && power && ['pending', 'running'].includes(power.status)) throw new ConflictException('电源任务正在执行或核验，请等待结束后销毁。');
    if (instance.singleInstanceConfig?.executionBackend === 'opentofu' && instance.singleInstanceBatchId) {
      const group = await this.adminRepository.getSingleInstanceBatchWithInstancesById(instance.singleInstanceBatchId);
      if (!group) throw new ConflictException('OpenTofu 批次记录缺失，暂不能销毁。');
      await this.assertOpenTofuBatchCreationFinished(group.instances);
    }

    if (!['running', 'destroy_failed'].includes(instance.status)) {
      throw new ConflictException('Single instance cannot start a destroy job from the current status');
    }

    const job = await this.adminRepository.createProvisionJob({
      rangeInstanceId: id,
      jobType: 'destroy',
      triggeredBy: currentUser.id,
    });

    await this.adminRepository.updateRangeInstance(id, {
      status: 'pending_destroy',
      lastJobId: job.id,
    });

    return job;
  }

  async retry(id: string, currentUser: SessionUserProfile) {
    return this.adminRepository.withSingleInstanceControlLock(() => this.retryLocked(id, currentUser));
  }

  private async retryLocked(id: string, currentUser: SessionUserProfile) {
    const instance = await this.requireSingleInstance(id, currentUser);

    if (instance.status === 'create_failed') this.assertFutureInstanceExpiration(instance.expiresAt?.toISOString() ?? '');
    if (!['create_failed', 'destroy_failed'].includes(instance.status)) {
      throw new ConflictException('Single instance cannot start a retry job from the current status');
    }

    if (instance.singleInstanceConfig?.networkProfileId && !(await this.adminRepository.getSingleInstanceNetworkProfileById(instance.singleInstanceConfig.networkProfileId))) throw new ConflictException('实例来源网络已回收，请创建新的实例。');
    await this.singleInstanceBatchExecutionService.resolveInstanceAccount(instance);
    const previousJob = instance.lastJobId
      ? await this.adminRepository.getProvisionJobById(instance.lastJobId)
      : null;
    const job = await this.adminRepository.createProvisionJob({
      rangeInstanceId: id,
      jobType: 'retry',
      triggeredBy: currentUser.id,
      retryCount: (previousJob?.retryCount ?? 0) + 1,
      topologySnapshot: {
        operation: instance.status === 'create_failed' ? 'create' : 'destroy', draftRevision: 0,
        // Single-instance definitions stay on the instance; only retry intent belongs in this snapshot.
        topologyGraph: {}, topologySpec: {}, scenarioTemplateSpec: {}, compiledProvisionSpec: {}, compiledSpec: {},
        templateModulePath: instance.templateModulePathSnapshot ?? instance.resourceSummary?.modulePath
          ?? (instance.singleInstanceConfig?.executionBackend === 'opentofu'
            ? instance.cloudProvider === 'openstack'
              ? 'infra/opentofu/modules/openstack-single-instance-batch'
              : instance.cloudProvider === 'tencent_cloud'
                ? 'infra/opentofu/modules/tencentcloud-single-instance-batch'
                : 'infra/opentofu/modules/alicloud-single-instance-batch'
            : ''),
      },
    });

    await this.adminRepository.updateRangeInstance(id, {
      status: instance.status === 'create_failed' ? 'pending_create' : 'pending_destroy',
      errorSummary: null,
      lastJobId: job.id,
    });

    return job;
  }

  runAction(
    id: string,
    action: 'reboot' | 'open-vnc' | 'pack-image',
    currentUser: SessionUserProfile,
    payload: Record<string, string>,
  ) {
    if (!SINGLE_INSTANCE_ACTION_ALLOWLIST.has(action)) {
      throw new NotFoundException('Unsupported single instance action');
    }

    return this.rangeInstanceNodeActionsService.runSingleInstanceAction(id, action, payload, currentUser);
  }

  private async assertOpenTofuBatchCreationFinished(instances: RangeInstanceRecord[]) {
    const members = instances.filter(instance => instance.singleInstanceConfig?.executionBackend === 'opentofu');
    if (members.some(instance => ['pending_create', 'creating'].includes(instance.status))) throw new ConflictException('批次仍在创建，请等待创建完成后销毁。');
    const jobs = await Promise.all(members.map(instance => instance.lastJobId
      ? this.adminRepository.getProvisionJobById(instance.lastJobId) : Promise.resolve(null)));
    if (jobs.some(job => job && ['create', 'retry'].includes(job.jobType) && ['pending', 'running'].includes(job.status))) {
      throw new ConflictException('批次仍在创建，请等待创建完成后销毁。');
    }
  }

  private async launchUsername(image: { runtimeUsername?: string; sourceSnapshotId: string | null }) {
    if (image.runtimeUsername) return image.runtimeUsername;
    const snapshot = image.sourceSnapshotId ? await this.adminRepository.getImageSnapshotById(image.sourceSnapshotId) : null;
    return imageUsername(snapshot);
  }

  private assertProvidedOpenStackPassword(password: string) {
    if (password.length < 6 || password.length > 128 || /[\r\n\0]/.test(password)) {
      throw new BadRequestException('OpenStack 实例登录密码长度需在 6-128 字符之间，且不能包含换行符或空字节。');
    }
  }

  private assertProvidedLaunchPassword(password: string, runtimeUsername: string) {
    const validation = validateAliyunEcsPassword(password, { windows: runtimeUsername === 'Administrator' });
    if (!validation.valid && validation.code) {
      throw new BadRequestException(`密码不符合阿里云 ECS 要求：${describeAliyunEcsPasswordFailure(validation.code)}。`);
    }
  }

  private async resolveAliyunSystemDiskSize(requested: number | undefined, imageId: string, account: SystemCloudAccountContext) {
    const { minimumSystemDiskSize } = await readAliyunImageSystemDisk(account, imageId);
    const effectiveMinimum = Math.max(20, minimumSystemDiskSize);
    if (requested !== undefined && requested < effectiveMinimum)
      throw new ConflictException(`阿里云镜像至少需要 ${effectiveMinimum} GiB 系统盘，当前设置为 ${requested} GiB。`);
    return requested ?? Math.max(40, effectiveMinimum);
  }

  private async resolveOpenStackExplicitFlavorDiskSize(
    inputDisk: number | undefined,
    flavor: { id: string; name: string; disk: number },
    imageId: string,
    account: SystemCloudAccountContext,
    cinderAvailable?: boolean,
  ): Promise<{ diskSize: number; bootFromVolume: boolean }> {
    const configuredBootFromVolume = account.providerConfig?.bootFromVolume;
    const requestedDisk =
      inputDisk ?? (configuredBootFromVolume !== true && flavor.disk > 0 ? flavor.disk : undefined);
    const resolvedDisk = await this.resolveOpenStackSystemDiskSize(
      inputDisk,
      imageId,
      account,
      requestedDisk,
    );
    const diskSize =
      configuredBootFromVolume === true && inputDisk === undefined && flavor.disk > 0
        ? Math.max(resolvedDisk, flavor.disk)
        : resolvedDisk;
    const bootFromVolume = shouldBootOpenStackHostFromVolume({
      configuredBootFromVolume,
      cinderAvailable,
      flavorDiskGiB: flavor.disk,
      systemDiskGiB: diskSize,
    });
    if (bootFromVolume) {
      if (!Number.isInteger(diskSize) || diskSize < 10 || diskSize > 2048) {
        throw new ConflictException(
          `OpenStack 从卷启动系统盘大小须为 10–2048 GiB 的整数，当前设置为 ${diskSize} GiB。`,
        );
      }
    } else if (flavor.disk > 0 && diskSize > flavor.disk) {
      throw new ConflictException(
        `OpenStack Flavor「${flavor.name || flavor.id}」本地根盘（${flavor.disk} GiB）小于所需系统盘（${diskSize} GiB），请选择更大规格或启用从卷启动。`,
      );
    }
    return { diskSize, bootFromVolume };
  }

  private async resolveExplicitOpenStackFlavor(account: SystemCloudAccountContext, requestedFlavor: string) {
    let flavors;
    let cinderAvailable: boolean | undefined;
    try {
      const osClient = createOpenStackClientForProvisioning(account);
      [flavors, cinderAvailable] = await Promise.all([
        osClient.listFlavors(account.defaultRegion),
        probeOpenStackCinderAvailability(osClient, account.defaultRegion),
      ]);
    } catch (error) {
      throw new ConflictException(error instanceof Error ? error.message : 'OpenStack Flavor 查询失败。');
    }
    const matched = flavors.find(
      (flavor) => flavor && !flavor.disabled && (flavor.name === requestedFlavor || flavor.id === requestedFlavor),
    );
    if (!matched) {
      throw new ConflictException(
        `OpenStack 区域 ${account.defaultRegion} 不存在或已禁用指定的 Flavor「${requestedFlavor}」。`,
      );
    }
    const cpu = matched.vcpus;
    const memory = Math.max(1, Math.round(matched.ram / 1024));
    const instanceTypeId = matched.name || matched.id;
    const availability: InstanceTypeAvailabilitySnapshot = {
      cpu,
      memory,
      regionId: account.defaultRegion,
      zoneId: account.defaultZoneId,
      exactAvailable: true,
      matches: [
        {
          instanceTypeId,
          cpu,
          memoryGiB: memory,
          family: 'openstack',
          generation: '',
          architecture: 'X86_64',
        },
      ],
      warning: null,
    };
    return { flavor: matched, cpu, memory, availability, cinderAvailable };
  }

  private async resolveOpenStackSystemDiskSize(
    requested: number | undefined,
    imageId: string,
    account: SystemCloudAccountContext,
    fallbackDefaultDisk?: number,
  ) {
    let metadata;
    try {
      metadata = await assertOpenStackImagesAvailable(account, [imageId]);
    } catch (error) {
      throw new ConflictException(error instanceof Error ? error.message : 'OpenStack 镜像不可用。');
    }
    const minimumSystemDiskSize = metadata[imageId]?.minimumSystemDiskSize ?? 0;
    if (requested !== undefined && requested < minimumSystemDiskSize) {
      throw new ConflictException(`OpenStack 镜像至少需要 ${minimumSystemDiskSize} GiB 系统盘，当前设置为 ${requested} GiB。`);
    }
    const defaultDisk =
      fallbackDefaultDisk !== undefined
        ? fallbackDefaultDisk
        : account.providerConfig?.bootFromVolume === true
          ? 40
          : Math.max(20, minimumSystemDiskSize);
    return requested ?? Math.max(defaultDisk, minimumSystemDiskSize);
  }

  private assertFutureInstanceExpiration(expiresAt: string) {
    const expiration = new Date(expiresAt);

    if (!Number.isFinite(expiration.getTime()) || expiration <= new Date()) {
      throw new ConflictException('创建独立实例前必须设置未来的到期时间。');
    }
  }

  private async requireSingleInstance(id: string, currentUser?: SessionUserProfile) {
    const instance = await this.adminRepository.getRangeInstanceById(id);

    if (!instance) {
      throw new NotFoundException('Single instance not found');
    }

    if (instance.instanceMode !== 'single') {
      throw new ConflictException('Range instance is not a single instance');
    }

    if (currentUser && !canAccessAllInstanceOwners(currentUser) && !this.isOwnedBy(instance.ownerUserId, instance.createdBy, currentUser.id)) {
      throw new ForbiddenException('Single instance access denied');
    }

    return instance;
  }

  private async launchImage(id: string, userId: string, account: SystemCloudAccountContext, teaching?: TeachingSingleInstanceIntake) {
    if (!teaching) return this.requireEnabledPlatformImage(id, userId, account);
    // Only the learner intake can supply a published source. Its transaction rechecks the attempt before provisioning.
    const source = teaching.imageSource;
    if (source.assetId !== id || source.cloudWorkspaceId !== getCurrentCloudWorkspaceId() || source.provider !== account.provider
      || source.cloudAccountContextId !== account.cloudAccountContextId || source.cloudAccountUid !== account.accountUid
      || source.regionId !== account.defaultRegion || source.zoneId !== account.defaultZoneId) {
      throw new ConflictException('任务镜像与原执行配置不匹配。');
    }
    return { id: source.assetId, imageId: source.imageId, displayName: source.name, provider: source.provider,
      sourceSnapshotId: source.sourceSnapshotId, defaultHostName: null };
  }

  private async privateLaunchTarget(id: string, userId: string) {
    const image = await this.requireEnabledPlatformImage(id, userId);
    const account = await this.systemConfigService.getExecutionAccountContext({ regionId: image.regionId });
    if (!this.isPlatformImageInScope(image, account)) throw new NotFoundException('Platform image asset not found');
    return { image, account };
  }

  private async requireEnabledPlatformImage(id: string, currentUserId: string, preparedContext?: SystemCloudAccountContext) {
    const image = await this.adminRepository.getPlatformImageAssetById(id);
    const scope = getCurrentCloudWorkspaceScope();

    if (
      !image ||
      !image.enabled ||
      (scope && !('system' in scope) && (image.provider !== scope.provider || image.accountUid !== scope.accountUid)) ||
      (preparedContext && !this.isPlatformImageInScope(image, preparedContext)) ||
      (image.visibility !== 'platform' && image.ownerUserId !== currentUserId)
    ) {
      throw new NotFoundException('Platform image asset not found');
    }

    if (!image.sourceSnapshotId) throw new ConflictException('Platform image source is unavailable; sync the catalog before launching.');
    const sourceSnapshot = await this.adminRepository.getImageSnapshotById(image.sourceSnapshotId);
    if (!sourceSnapshot || !sourceSnapshot.isAvailable || sourceSnapshot.imageId !== image.imageId || sourceSnapshot.provider !== image.provider
      || sourceSnapshot.accountUid !== image.accountUid || sourceSnapshot.regionId !== image.regionId) {
      throw new ConflictException('Platform image asset source snapshot is still exporting');
    }
    return { ...image, runtimeUsername: imageUsername(sourceSnapshot) };
  }

  private isPlatformImageInScope(
    image: PlatformImageAssetRecord,
    accountContext: {
      provider: string;
      accountUid: string | null;
      defaultRegion: string;
    },
  ) {
    return (
      image.provider === accountContext.provider &&
      image.accountUid === accountContext.accountUid &&
      image.regionId === accountContext.defaultRegion
    );
  }

  private resolveIndexedValue(value: string, quantityIndex: number, quantity: number) {
    if (quantity <= 1) {
      return value;
    }

    return `${value}-${String(quantityIndex).padStart(2, '0')}`;
  }

  private assertBatchAccess(ownerUserId: string | null, createdBy: string | null, currentUser: SessionUserProfile) {
    if (canAccessAllInstanceOwners(currentUser)) {
      return;
    }

    if (!this.isOwnedBy(ownerUserId, createdBy, currentUser.id)) {
      throw new ForbiddenException('Single instance batch access denied');
    }
  }

  private isOwnedBy(ownerUserId: string | null, createdBy: string | null, currentUserId: string) {
    return (ownerUserId ?? createdBy) === currentUserId;
  }
}

function imageUsername(snapshot: { osType: string | null; platform: string | null } | null) {
  return `${snapshot?.osType ?? ''} ${snapshot?.platform ?? ''}`.toLowerCase().includes('windows') ? 'Administrator' : 'root';
}

function normalizeOptionalValue(value: string | null | undefined) {
  const normalized = value?.trim() ?? '';
  return normalized || null;
}

function accountContextFingerprint(context: SystemCloudAccountContext) {
  return createHash('sha256').update(JSON.stringify([
    context.provider, context.cloudAccountContextId, context.accountUid, context.accountUidResolved,
    context.defaultRegion, context.defaultZoneId, context.accessKeyId, context.accessKeySecret, context.imageImportBucket,
  ])).digest('hex');
}

function isSingleInstanceHistoryStatus(status: string) {
  return status === 'destroyed' || status === 'create_failed';
}

function toSingleInstanceListItem(instance: RangeInstanceRecord, readOnly = false, canReadCredentials = false) {
  const source = instanceListSource(instance);
  const showCredentials = !readOnly && canReadCredentials && source === 'private';
  const power = instance.powerControl;
  return {
    id: instance.id,
    name: instance.name,
    createdBy: instance.createdBy,
    creatorUserId: instance.creatorUserId ?? null,
    ownerUserId: instance.ownerUserId,
    instanceMode: instance.instanceMode,
    source,
    singleInstanceBatchId: instance.singleInstanceBatchId ?? null,
    ...(readOnly ? { readOnly: true as const } : {}),
    singleInstanceConfig: !readOnly && instance.singleInstanceConfig
      ? {
          networkProfileId: instance.singleInstanceConfig.networkProfileId,
          cloudAccountUid: instance.singleInstanceConfig.cloudAccountUid,
          regionId: instance.singleInstanceConfig.regionId,
          hostKey: instance.singleInstanceConfig.hostKey,
          hostName: instance.singleInstanceConfig.hostName ?? null,
          imageDisplayName: instance.singleInstanceConfig.imageDisplayName,
          platformImageAssetId: instance.singleInstanceConfig.platformImageAssetId,
          imageId: instance.singleInstanceConfig.imageId,
          cpu: instance.singleInstanceConfig.cpu,
          memory: instance.singleInstanceConfig.memory,
          systemDiskSize: instance.singleInstanceConfig.systemDiskSize,
          quantityIndex: instance.singleInstanceConfig.quantityIndex,
          baseName: instance.singleInstanceConfig.baseName,
          ...(Array.isArray(instance.singleInstanceConfig.extraMappedPorts) && instance.singleInstanceConfig.extraMappedPorts.length > 0
            ? { extraMappedPorts: instance.singleInstanceConfig.extraMappedPorts }
            : {}),
          cloudReleaseDeadline: instance.singleInstanceConfig.cloudReleaseDeadline ?? null,
        }
      : null,
    runtimeCredentials: showCredentials ? instance.runtimeCredentials : null,
    status: instance.status,
    createdAt: instance.createdAt,
    expiresAt: instance.expiresAt,
    accessEntry: !readOnly && instance.accessEntry
      ? {
          hostRole: instance.accessEntry.hostRole,
          publicIp: instance.accessEntry.publicIp,
          privateIp: instance.accessEntry.privateIp,
          ssh: showCredentials ? instance.accessEntry.ssh : null,
        }
      : null,
    resourceSummary: !readOnly && instance.resourceSummary
      ? {
          mode: instance.resourceSummary.mode,
          vpcId: instance.resourceSummary.vpcId ?? null,
          subnetIds: instance.resourceSummary.subnetIds ?? null,
          hostIds: instance.resourceSummary.hostIds ?? null,
          cloudReleaseDeadlines: instance.resourceSummary.cloudReleaseDeadlines ?? null,
          resolvedImageId: instance.resourceSummary.resolvedImageId ?? null,
          resolvedInstanceType: instance.resourceSummary.resolvedInstanceType ?? null,
        }
      : null,
    lastJobId: instance.lastJobId ?? null,
    powerControl: readOnly ? power && { version: power.version, state: power.state, phase: power.phase } : publicPowerControl(power),
    errorSummary: readOnly ? null : instance.errorSummary ?? null,
  };
}
