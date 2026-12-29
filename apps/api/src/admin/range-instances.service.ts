import { portableRangeTemplateGraph } from './range-template-portable-graph';
import { TeachingMaintenanceAccess, type TeachingMaintenanceTarget } from '../teaching/teaching-maintenance-access';
import { teachingGraphDiff, teachingGraphDraft, teachingGraphFields } from '../teaching/teaching-topology-draft';
import { teachingRuntimeTopology } from '../teaching/teaching-runtime-topology';
import type { Prisma } from '@aliyun-cyber-range/database/generated/client';
import { compiledInstanceTopology } from '../provisioning/compiled-instance-topology';
import { assertPrivateInstanceUse, instanceListFilter, instanceListSource, instanceTeachingContexts, isTeachingRange, type InstanceListFilterInput } from './instance-list-source';
import { createHash, randomUUID } from 'node:crypto';
import { getCurrentCloudWorkspaceId, getCurrentCloudWorkspaceScope, requireCurrentCloudWorkspaceId, runInCloudWorkspace } from '../auth/cloud-workspace-scope';
import { buildRangeChangeApproval, expectedRangeChangeSummary, rangeChangeDigest, rangeDraftSourceDigest } from './range-draft-change-policy';
import { SaveRangeInstanceAsTemplateDto } from './dto/range-instance-template-copy.dto';
import { assertExistingHostBootstrapUnchanged } from './range-host-bootstrap-policy';
export { assertExistingHostBootstrapUnchanged } from './range-host-bootstrap-policy';
import { publicDnsVerification } from './range-dns-types';
import { publicPowerControl, type InstancePowerControl } from './instance-power-types';
import { rangePackedImageArtifactSummaries } from './packed-image-diagnostic';
import { createOpenStackClientForProvisioning } from '../provisioning/openstack-flavor-scheduler';

import { canAccessAllInstanceOwners, hasWorkspaceInstanceReadAll, instanceHistoryJobs, listAllReadableInstanceOwners } from './instance-list-owner';
import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException, Optional, ServiceUnavailableException } from '@nestjs/common';
import {
  compileTemplateTopology, type ScenarioGraphDraft,
  type TemplateAuthoringMetadata,
} from '@aliyun-cyber-range/scenario-runtime/compiled';
import {
  createOperationConfirmationQuery,
  getIdempotentOperationQuery,
  getOperationConfirmationByIdQuery,
  getPlatformImageAssetByIdQuery,
  getRangeTemplateByIdQuery,
  listRangeDirectoryQuery,
} from '../database/admin-queries';
import {
  AdminTransactionsService,
  findVisiblePlatformUserById,
  listRangeLaunchReceiptsQuery,
} from '../database/admin-transactions.service';
import { PrismaService } from '../database/prisma.service';

import {
  CloudImageSnapshotRecord,
  ProvisionJobRecord,
  ProvisionJobStepLogRecord,
  ProvisionJobTopologySnapshot,
  RangeInstanceRecord,
  RangeInstanceDraftRevisionConflictError,
  RangeTemplateRecord,
  TemplateRevisionConflictError,
  CreateRangeInstanceInput,
  type CreateIdempotentOperationInput,
  RangeTemplateCompiledSpec,
  RangeTemplateTopologySpec,
  RangeTemplateVersionRecord,
  RangeRuntimeCredentials,
} from './admin-record.types';
import type { SessionUserProfile } from '../auth/admin-auth.types';
import { attachCreatedByUsernames, matchesCreatorFilter } from './creator-display';
import { SaveRangeInstanceDraftDto } from './dto/range-instance-draft.dto';
import { ApplyRangeInstanceDraftDto, PreviewRangeInstanceDraftDto, LaunchRangeInstanceDto } from './dto/range-instance.dto';
import { SyncRangeInstanceTemplateDto } from './dto/range-instance-template-sync.dto';
import { generateAliyunEcsPassword } from './ecs-password-generator';
import { buildAliyunSignedRpcQuery } from './aliyun-rpc-client';
import { RangeTemplatesService } from './range-templates.service';
import { validateRangeInstanceDraftPayload } from './range-instance-draft.validation';
import { resolveTemplateImageOsHints } from './template-image-os-hints';
import { buildRangeRecoverySummary } from './range-instance-recovery';
import { SystemConfigService, type SystemCloudAccountContext } from './system-config.service';
import type { TeachingTemplateSource } from '../teaching/teaching-template-source';
import { CidrPoolService } from '../provisioning/cidr-pool.service';
import { PlatformPortMappingService, type PlatformAccessEntry } from './platform-port-mapping.service';
import type { OpenStackTargetAccessMode } from './openstack-types';
import { ProvisioningWorkerService } from '../provisioning/provisioning-worker.service';
import { TeachingEnvironmentClosureService } from '../provisioning/teaching-environment-closure.service';
import { assertPlatformExpirationSupportsCloudDeadline } from '../provisioning/cloud-release-deadlines';
import { RangeNetworkDiagnosticsService } from './range-network-diagnostics.service';
import { rangeLaunchBatches } from './range-launch-batches';

const ALICLOUD_ECS_API_VERSION = '2014-05-26';
const ALICLOUD_SIGNATURE_METHOD = 'HMAC-SHA1';
const ALICLOUD_SIGNATURE_VERSION = '1.0';
type AuthenticatedUser = Pick<SessionUserProfile, 'id' | 'role' | 'rbacMode' | 'isPlatformManager' | 'permissions' | 'cloudWorkspaceId'>;
type RangeTemplate = RangeTemplateRecord;
type LaunchTemplate = Pick<RangeTemplate, 'id' | 'name' | 'slug' | 'cloudProvider'>
  & Partial<Pick<RangeTemplate, 'topologyGraph' | 'topologySpec' | 'scenarioTemplateSpec' | 'compiledProvisionSpec' | 'compiledSpec'>>;
type TeachingRangeLaunch = { learnerId?: string; attemptId: string; paperItemId: string; requestId: string };

@Injectable()
export class RangeInstancesService {
  private readonly adminTx: AdminTransactionsService;

  constructor(
    private readonly prisma: PrismaService,
    private readonly rangeTemplatesService: RangeTemplatesService,
    private readonly systemConfigService: SystemConfigService,
    private readonly cidrPoolService: CidrPoolService,
    private readonly provisioningWorkerService: ProvisioningWorkerService,
    @Optional() private readonly rangeNetworkDiagnosticsService?: RangeNetworkDiagnosticsService,
    @Optional() private readonly teachingClosures?: TeachingEnvironmentClosureService,
    @Optional() private readonly teachingAccess?: TeachingMaintenanceAccess,
    @Optional() private readonly portMappings?: PlatformPortMappingService,
    @Optional() adminTx?: AdminTransactionsService,
  ) {
    this.adminTx = adminTx ?? new AdminTransactionsService(prisma);
  }

  async list(currentUser?: AuthenticatedUser, view: 'active' | 'history' = 'active', owner?: string, filterInput: InstanceListFilterInput = {}) {
    const filter = instanceListFilter(filterInput, currentUser?.id);
    const requestedAllOwners = listAllReadableInstanceOwners(currentUser, 'range', owner);
    const isManager = canAccessAllInstanceOwners(currentUser);
    const allOwners = requestedAllOwners || Boolean(filter.creatorUserId && isManager);
    const accessibleInstances = await listRangeDirectoryQuery(this.prisma, allOwners ? undefined : currentUser?.id);
    const matchingInstances = accessibleInstances.filter(instance =>
      matchesCreatorFilter(instance, filter.creatorUserId) && (!filter.id || instance.id === filter.id)
      && (filter.source === 'all' || instanceListSource(instance) === filter.source)
      && isRangeInstanceHistoryStatus(instance.status) === (view === 'history'));
    const missingNames = [...new Set(matchingInstances.flatMap(row => row.templateId && !row.templateNameSnapshot?.trim() ? [row.templateId] : []))];
    const openStackRangeIds = matchingInstances.filter((row) => row.cloudProvider === 'openstack').map((row) => row.id);
    const currentWorkspaceId = getCurrentCloudWorkspaceId() ?? null;
    const [templates, receipts, contexts, jobs, openStackPortState] = await Promise.all([
      missingNames.length ? this.prisma.rangeTemplate.findMany({ where: { id: { in: missingNames } }, select: { id: true, name: true, slug: true } }) : [],
      listRangeLaunchReceiptsQuery(this.prisma, accessibleInstances.map(row => row.id)),
      instanceTeachingContexts(this.prisma, matchingInstances, isManager || hasWorkspaceInstanceReadAll(currentUser, 'range')),
      instanceHistoryJobs(this.prisma, 'range', currentUser, matchingInstances, view === 'history' && filterInput.historyJobs === true),
      openStackRangeIds.length > 0 && currentWorkspaceId && this.portMappings
        ? Promise.all([
            this.portMappings.resolveWorkspaceAccessConfig(currentWorkspaceId),
            this.portMappings.listActiveMappingsForResources(currentWorkspaceId, ['range_dnat', 'range_vm'], openStackRangeIds),
          ])
            .then(([cfg, grouped]) => ({ targetAccessMode: cfg.targetAccessMode, grouped }))
            .catch(() => null)
        : Promise.resolve(null),
    ]);
    const templateNameById = new Map(templates.map(template => [template.id, template.name?.trim() || template.slug]));
    const batches = rangeLaunchBatches(accessibleInstances, receipts);
    const visibleBatchCounts = new Map<string, number>();
    for (const instance of matchingInstances) {
      const batch = batches.get(instance.id);
      if (batch) visibleBatchCounts.set(batch.id, (visibleBatchCounts.get(batch.id) ?? 0) + 1);
    }
    const filteredContext = Boolean(filter.creatorUserId || filter.id || filter.source !== 'all');
    return attachCreatedByUsernames(
      this.prisma,
      matchingInstances.map(instance => {
        const batch = batches.get(instance.id);
        // A filtered row must not retain a batch action that could affect hidden members.
        const completeBatch = batch && (!filteredContext || visibleBatchCounts.get(batch.id) === batch.quantity);
        const teaching = isTeachingRange(instance);
        const readOnly = Boolean(currentUser && !isManager && (instance.ownerUserId !== currentUser.id || teaching));
        const row = toRangeInstanceListItem(instance, templateNameById);
        const isOpenStack = instance.cloudProvider === 'openstack';
        const targetAccessMode: OpenStackTargetAccessMode =
          isOpenStack && openStackPortState ? openStackPortState.targetAccessMode : 'direct_fip';
        const platformPortMappings: PlatformAccessEntry[] =
          !readOnly && isOpenStack && openStackPortState
            ? openStackPortState.grouped.get(instance.id) ?? []
            : [];
        return {
          ...row,
          ...(isOpenStack ? { targetAccessMode, accessMode: targetAccessMode, platformPortMappings } : {}),
          ...(readOnly ? { powerControl: null, dnatPublicIp: null, errorSummary: null, readOnly: true } : {}),
          ...(readOnly && teaching ? { templateId: null, templateNameSnapshot: null, lastJobId: null } : {}),
          ...(jobs ? { historyJobs: jobs.get(instance.id) ?? [] } : {}),
          source: instanceListSource(instance),
          teachingContext: contexts.get(instance.id) ?? null,
          launchBatch: completeBatch && !readOnly ? batch : null,
        };
      }),
    );
  }

  async getById(id: string, currentUser?: AuthenticatedUser, options?: { includeNetworkDiagnostics?: boolean }) {
    const instance = (await this.prisma.rangeInstance.findUnique({ where: { id } }) as unknown as RangeInstanceRecord | null);

    if (!instance) {
      throw new NotFoundException('Range instance not found');
    }

    const readAllAllowed = hasWorkspaceInstanceReadAll(currentUser, 'range');
    const isManager = canAccessAllInstanceOwners(currentUser);
    if (currentUser && !isManager && (instance.ownerUserId !== currentUser.id || instanceListSource(instance) !== 'private') && instance.instanceMode === 'range' && readAllAllowed) {
      const contexts = await instanceTeachingContexts(this.prisma, [instance], true);
      return {
        ...await this.withCreatorUsername(toRangeInstanceListItem(instance, new Map())),
        powerControl: null, dnatPublicIp: null, errorSummary: null,
        source: instanceListSource(instance), teachingContext: contexts.get(instance.id) ?? null,
        readOnly: true as const,
      };
    }
    if (currentUser) {
      this.assertInstanceOwnerOrAdmin(instance, currentUser);
    }

    const hydrated = await this.attachRecoverySummary(instance);

    let networkDiagnostics: Awaited<ReturnType<RangeNetworkDiagnosticsService['get']>> | undefined;
    if (options?.includeNetworkDiagnostics) {
      if (!currentUser) {
        throw new ForbiddenException('Authenticated range owner or administrator required');
      }
      if (!this.rangeNetworkDiagnosticsService) {
        throw new ServiceUnavailableException('Network diagnostics are not configured');
      }
      networkDiagnostics = await this.rangeNetworkDiagnosticsService.get(hydrated, currentUser);
    }
    const nodeFacts = networkDiagnostics
      ? { nodeStatuses: Object.fromEntries(networkDiagnostics.instances.map((host) => [host.nodeId, host.status])), nodeBillingTags: null }
      : await this.resolveNodeFacts(hydrated);
    const sourceTemplateRevision = await this.resolveSourceTemplateRevision(hydrated);
    const packedImageArtifacts = await rangePackedImageArtifactSummaries(instance, this.prisma);
    const packSourceSnapshots: unknown[] = [];

    const { teachingAttemptId, teachingPaperItemId, ...detail } = hydrated;
    const contexts = await instanceTeachingContexts(this.prisma, [instance], isManager || readAllAllowed);
    const source = instanceListSource({ teachingAttemptId, teachingPaperItemId });
    const canReadCredentials = source === 'private' && (currentUser?.rbacMode !== 'enforce' || isManager || !!currentUser.permissions?.includes('range.credentials.read'));
    let openStackPortAccess:
      | { targetAccessMode: OpenStackTargetAccessMode; accessMode: OpenStackTargetAccessMode; platformPortMappings: PlatformAccessEntry[] }
      | undefined;
    const detailWsId = instance.cloudWorkspaceId ?? getCurrentCloudWorkspaceId() ?? null;
    if (instance.cloudProvider === 'openstack' && detailWsId && this.portMappings) {
      const [cfg, grouped] = await Promise.all([
        this.portMappings.resolveWorkspaceAccessConfig(detailWsId),
        canReadCredentials
          ? this.portMappings.listActiveMappingsForResources(detailWsId, ['range_dnat', 'range_vm'], [instance.id])
          : Promise.resolve(new Map<string, PlatformAccessEntry[]>()),
      ]).catch(() => [null, null] as const);
      if (cfg && grouped) {
        openStackPortAccess = {
          targetAccessMode: cfg.targetAccessMode,
          accessMode: cfg.targetAccessMode,
          platformPortMappings: canReadCredentials ? (grouped.get(instance.id) ?? []) : [],
        };
      }
    }
    return {
      ...await this.withCreatorUsername(detail),
      runtimeCredentials: canReadCredentials ? detail.runtimeCredentials : null,
      accessEntry: canReadCredentials ? detail.accessEntry : null,
      ...(openStackPortAccess ?? {}),
      source,
      teachingContext: contexts.get(instance.id) ?? null,
      powerControl: publicPowerControl(hydrated.powerControl),
      resourceSummary: hydrated.resourceSummary ? { ...hydrated.resourceSummary, dnsVerification: undefined } : hydrated.resourceSummary,
      dnsVerification: publicDnsVerification(hydrated.resourceSummary?.dnsVerification),
      ...nodeFacts,
      sourceTemplateRevision,
      packedImageArtifacts, packSourceSnapshots,
      ...(networkDiagnostics ? { networkDiagnostics } : {}),
      runtimeTopologySpec: ((await this.prisma.provisionJob.findMany({ where: { rangeInstanceId: id }, orderBy: { createdAt: 'desc' } })) as unknown as ProvisionJobRecord[]).find(job => job.rangeInstanceId === id
        && job.status === 'succeeded' && job.topologySnapshot && ['create','retry','update'].includes(job.jobType))?.topologySnapshot?.topologySpec ?? null,
    };
  }

  async getAccessById(id: string, currentUser?: AuthenticatedUser) {
    const instance = (await this.prisma.rangeInstance.findUnique({ where: { id } }) as unknown as RangeInstanceRecord | null);

    if (!instance) {
      throw new NotFoundException('Range instance not found');
    }

    if (currentUser) {
      this.assertInstanceOwnerOrAdmin(instance, currentUser);
    }

    assertPrivateInstanceUse(instance, '从通用入口读取凭据');
    let openStackPortAccess:
      | { targetAccessMode: OpenStackTargetAccessMode; accessMode: OpenStackTargetAccessMode; platformPortMappings: PlatformAccessEntry[] }
      | undefined;
    const accessWsId = instance.cloudWorkspaceId ?? getCurrentCloudWorkspaceId() ?? null;
    if (instance.cloudProvider === 'openstack' && accessWsId && this.portMappings) {
      const [cfg, grouped] = await Promise.all([
        this.portMappings.resolveWorkspaceAccessConfig(accessWsId),
        this.portMappings.listActiveMappingsForResources(accessWsId, ['range_dnat', 'range_vm'], [instance.id]),
      ]).catch(() => [null, null] as const);
      if (cfg && grouped) {
        openStackPortAccess = {
          targetAccessMode: cfg.targetAccessMode,
          accessMode: cfg.targetAccessMode,
          platformPortMappings: grouped.get(instance.id) ?? [],
        };
      }
    }
    return {
      id: instance.id,
      runtimeCredentials: instance.runtimeCredentials ?? null,
      accessEntry: instance.accessEntry ?? null,
      ...(openStackPortAccess ?? {}),
    };
  }

  async prepareLaunchConfirmation(input: LaunchRangeInstanceDto, currentUser?: AuthenticatedUser) {
    const template = await getRangeTemplateByIdQuery(this.prisma, input.templateId);

    if (!template) {
      throw new NotFoundException('Range template not found');
    }

    const sourceTemplateVersion = await this.rangeTemplatesService.resolveTemplateConsumptionVersion(template, currentUser, input.usePublishedVersion);

    if (!sourceTemplateVersion) {
      throw new ConflictException('Range template does not have an active template version');
    }

    const templateName = template.name?.trim() || template.slug;
    return {
      targetId: template.id,
      targetSnapshot: { templateId: template.id, templateName, templateRevision: template.revision,
        sourceTemplateVersionId: sourceTemplateVersion.id, rangeName: input.name, expiresAt: input.expiresAt },
      summary: { targetName: input.name, templateName, destructive: false },
    };
  }

  async prepareDestroyConfirmation(id: string, currentUser?: AuthenticatedUser) {
    return this.prepareActionConfirmation(id, 'destroy', currentUser, true);
  }

  async prepareActionConfirmation(
    id: string,
    action: string,
    currentUser?: AuthenticatedUser,
    destructive = false,
    details: Record<string, unknown> = {},
  ) {
    const instance = (await this.prisma.rangeInstance.findUnique({ where: { id } }) as unknown as RangeInstanceRecord | null);

    if (!instance) {
      throw new NotFoundException('Range instance not found');
    }

    if (currentUser) {
      this.assertInstanceOwnerOrAdmin(instance, currentUser);
    }

    return {
      targetId: instance.id,
      targetSnapshot: { status: instance.status, name: instance.name, action, ...details },
      summary: { targetName: instance.name || instance.id, action, destructive },
    };
  }

  async create(input: CreateRangeInstanceInput, currentUser?: AuthenticatedUser) {
    if (!input.templateId) {
      throw new ConflictException('Range instance requires a template id');
    }

    const template = await getRangeTemplateByIdQuery(this.prisma, input.templateId);

    if (!template) {
      throw new NotFoundException('Range template not found');
    }

    const sourceTemplateVersion = await this.rangeTemplatesService.resolveTemplateConsumptionVersion(template, currentUser);

    if (!sourceTemplateVersion) {
      throw new ConflictException('Range template does not have an active template version');
    }

    const instance = await this.adminTx.createRangeInstance({
      ...input,
      createdBy: currentUser?.id ?? input.createdBy,
      creatorUserId: currentUser?.id ?? null,
      ownerUserId: currentUser?.id ?? input.ownerUserId,
      sourceTemplateVersionId: sourceTemplateVersion.id,
      templateNameSnapshot: template.name,
      templateSlugSnapshot: template.slug,
      templateVersionSnapshot: sourceTemplateVersion.version,
      templateModulePathSnapshot: sourceTemplateVersion.modulePathOrRef,
    });

    return this.withCreatorUsername(instance);
  }

  async launch(input: LaunchRangeInstanceDto, currentUser?: AuthenticatedUser) {
    this.assertFutureInstanceExpiration(input.expiresAt);
    const template = await getRangeTemplateByIdQuery(this.prisma, input.templateId);

    if (!template) {
      throw new NotFoundException('Range template not found');
    }

    this.assertRangeProvisioningEnabled(template.cloudProvider);
    try { assertPlatformExpirationSupportsCloudDeadline(template.cloudProvider, input.expiresAt); }
    catch (error) { throw new ConflictException(error instanceof Error ? error.message : '云端截止时间不可用。'); }

    const sourceTemplateVersion = await this.rangeTemplatesService.resolveTemplateConsumptionVersion(template, currentUser, input.usePublishedVersion);
    const allowTemplateFallback = !input.usePublishedVersion && !this.isPlatformTemplateConsumer(template, currentUser);

    if (!sourceTemplateVersion) {
      throw new ConflictException('Range template does not have an active template version');
    }

    const material = await this.rangeLaunchMaterial(input, template, sourceTemplateVersion, null, { allowTemplateFallback, currentUser });
    const instance = await this.adminTx.createRangeInstance(material.instance, { ...material.initialJob, expectedTemplateRevision: template.revision }).catch(error => {
      if (error instanceof TemplateRevisionConflictError) throw new ConflictException('Range template changed before launch; refresh and confirm again');
      throw error;
    });

    // The insert checked this exact template revision in the job transaction.
    return this.withCreatorUsername({ ...instance, recoverySummary: null, sourceTemplateRevision: template.revision });
  }

  async preparePublishedTeachingLaunch(input: Pick<LaunchRangeInstanceDto, 'name' | 'expiresAt'>, actorId: string,
    source: TeachingTemplateSource, sourceVersion: RangeTemplateVersionRecord, teaching: TeachingRangeLaunch) {
    this.assertFutureInstanceExpiration(input.expiresAt);
    this.assertRangeProvisioningEnabled(source.provider);
    assertPlatformExpirationSupportsCloudDeadline(source.provider, input.expiresAt);
    const account = await this.systemConfigService.getExecutionAccountContext({ cloudAccountContextId: source.cloudAccountContextId });
    if (!account.accountUidResolved || account.provider !== source.provider || account.accountUid !== source.cloudAccountUid
      || account.cloudAccountContextId !== source.cloudAccountContextId || account.defaultRegion !== source.regionId || account.defaultZoneId !== source.zoneId
      || sourceVersion.id !== source.versionId || sourceVersion.templateId !== source.templateId) throw new ConflictException('原题目编排来源已变化。');
    const template = await getRangeTemplateByIdQuery(this.prisma, source.templateId);
    if (!template) throw new ConflictException('原题目编排来源已变化。');
    return this.rangeLaunchMaterial(input, { id: source.templateId, name: source.name, slug: template.slug, cloudProvider: source.provider },
      sourceVersion, account, { allowTemplateFallback: false, actorId, teaching });
  }

  private async rangeLaunchMaterial(input: Pick<LaunchRangeInstanceDto, 'name' | 'expiresAt'>, template: LaunchTemplate,
    sourceTemplateVersion: RangeTemplateVersionRecord, account: SystemCloudAccountContext | null,
    options: { allowTemplateFallback: boolean; currentUser?: AuthenticatedUser; actorId?: string; teaching?: TeachingRangeLaunch }) {
    const { allowTemplateFallback, currentUser, actorId = currentUser?.id, teaching } = options;
    const sourceTopologyGraph =
      sourceTemplateVersion.topologyGraph ??
      (allowTemplateFallback ? template.topologyGraph : null) ??
      undefined;
    const sourceTopologySpec =
      sourceTemplateVersion.topologySpec ??
      (allowTemplateFallback ? template.topologySpec : null) ??
      null;
    const runtimeScenarioTemplateSpec =
      sourceTemplateVersion.scenarioTemplateSpec ??
      (allowTemplateFallback ? template.scenarioTemplateSpec : null) ??
      null;
    const runtimeCompiledProvisionSpec =
      sourceTemplateVersion.compiledProvisionSpec ??
      (allowTemplateFallback ? template.compiledProvisionSpec : null) ??
      null;
    const sourceCompiledSpec =
      sourceTemplateVersion.compiledSpec ?? (allowTemplateFallback ? template.compiledSpec : null) ?? null;
    if (!teaching) {
      const imageRegion = await this.rangeTemplatesService.assertTemplateEcsImageSelections({
        topologyGraph: sourceTopologyGraph,
        topologySpec: sourceTopologySpec,
        scenarioTemplateSpec: runtimeScenarioTemplateSpec,
        compiledProvisionSpec: runtimeCompiledProvisionSpec,
        compiledSpec: sourceCompiledSpec,
      }, currentUser);
      const frozen = this.readRecord(runtimeScenarioTemplateSpec?.topology);
      const specRegion = this.readNonEmptyString(frozen?.defaultRegion);
      if (imageRegion && specRegion && imageRegion !== specRegion) throw new ConflictException('模板记录的区域与所选镜像不一致，请重新保存模板后开通。');
      const scope = getCurrentCloudWorkspaceScope();
      if (scope && !('system' in scope)) {
        account = await this.systemConfigService.getExecutionAccountContext({ regionId: imageRegion ?? specRegion ?? undefined });
        if (
          account.provider !== template.cloudProvider ||
          (account.provider !== 'openstack' && frozen?.defaultZoneId && frozen.defaultZoneId !== account.defaultZoneId)
        ) {
          throw new ConflictException('模板记录的云厂商或可用区与镜像执行配置不一致，请核对模板。');
        }
      }
    }
    if (
      template.cloudProvider === 'openstack' &&
      account?.providerConfig &&
      topologyHasDnatEntries({
        compiledProvisionSpec: runtimeCompiledProvisionSpec,
        compiledSpec: sourceCompiledSpec,
        topologyGraph: sourceTopologyGraph,
      })
    ) {
      const osClient = createOpenStackClientForProvisioning(account);
      const supported = await osClient.hasExtension('floating-ip-port-forwarding', account.defaultRegion);
      if (!supported) {
        throw new ConflictException(
          '当前 OpenStack Neutron 环境未启用 floating-ip-port-forwarding 扩展，无法开通含共享 EIP DNAT 规则的靶场。请改用直绑 Floating IP 或开启 Neutron 端口转发扩展。',
        );
      }
    }
    const runtimeCredentials = await this.resolveRuntimeCredentials(runtimeScenarioTemplateSpec);
    const triggeredBy = actorId ?? 'admin';
    const instance: CreateRangeInstanceInput = {
      name: input.name,
      createdBy: triggeredBy,
      creatorUserId: actorId ?? null,
      ownerUserId: teaching?.learnerId ?? actorId ?? null,
      ...(teaching ? { teachingAttemptId: teaching.attemptId, teachingPaperItemId: teaching.paperItemId } : {}),
      instanceMode: 'range',
      cloudProvider: template.cloudProvider,
      templateId: template.id,
      sourceTemplateVersionId: sourceTemplateVersion.id,
      templateNameSnapshot: template.name,
      templateSlugSnapshot: template.slug,
      templateVersionSnapshot: sourceTemplateVersion.version,
      templateModulePathSnapshot: sourceTemplateVersion.modulePathOrRef,
      runtimeTopologyGraph: sourceTopologyGraph ?? null,
      runtimeScenarioTemplateSpec,
      runtimeCompiledProvisionSpec,
      runtimeCredentials,
      ...(account ? { resourceSummary: { mode: 'opentofu' as const, creationAttempted: false,
        executionContext: { provider: account.provider, cloudAccountContextId: account.cloudAccountContextId!, cloudAccountUid: account.accountUid!,
          regionId: account.defaultRegion, zoneId: account.defaultZoneId } } } : {}),
      status: 'pending_create',
      expiresAt: input.expiresAt,
    };
    const topologySnapshot: ProvisionJobTopologySnapshot = {
      operation: 'create', draftRevision: 0, templateModulePath: sourceTemplateVersion.modulePathOrRef,
      ...(teaching ? { teachingRangeLaunchRequestId: teaching.requestId } : {}),
      topologyGraph: this.normalizeJsonRecord(sourceTopologyGraph ?? {}),
      topologySpec: this.normalizeJsonRecord(sourceTopologySpec ?? {}),
      scenarioTemplateSpec: this.normalizeJsonRecord(runtimeScenarioTemplateSpec ?? {}),
      compiledProvisionSpec: this.normalizeJsonRecord(runtimeCompiledProvisionSpec ?? {}),
      compiledSpec: this.normalizeJsonRecord(sourceCompiledSpec ?? {}), runtimeCredentials,
    };
    return { instance, initialJob: { triggeredBy, topologySnapshot } };
  }

  async teachingDraft(actor: AuthenticatedUser, workspaceId: string | undefined, id: string, action: 'read' | 'save' | 'discard' | 'preview' | 'apply' | 'copy' | 'sync',
    body: { expectedDraftRevision?: number; graph?: Record<string, unknown>; previewToken?: string; expectedTemplateRevision?: number; name?: string; requestId?: string } = {}) {
    if (!this.teachingAccess) throw new ForbiddenException('教学拓扑权限暂不可核验。');
    const { source, scope } = await this.teachingAccess.check(actor.id, workspaceId, id, 'range', 'teaching.instance.topology_write');
    return runInCloudWorkspace({ cloudWorkspaceId: scope.workspaceId, provider: source.provider, accountUid: source.cloudAccountUid,
      cloudAccountContextId: source.cloudAccountContextId, actorUserId: actor.id }, async () => {
      const instance = (await this.prisma.rangeInstance.findUnique({ where: { id } }) as unknown as RangeInstanceRecord | null);
      if (!instance?.runtimeTopologyGraph || instance.status !== 'running' || instance.ownerUserId !== scope.learnerId || instance.teachingAttemptId !== scope.attemptId
        || instance.teachingPaperItemId !== scope.paperItemId) throw new ConflictException('教学编排已变化。');
      const verifyTeaching = this.teachingAccess!.guard(actor.id, id, 'teaching.instance.topology_write', scope);
      const revision = instance.draftRevision ?? 0;
      const runtime = instance.runtimeTopologyGraph;
      const originalImages = new Map('nodes' in source ? source.nodes.flatMap(node => node.imageSource ? [[node.key, node.imageSource.assetId] as const] : []) : []);
      const allowedSources = new Set((Array.isArray(runtime.nodes) ? runtime.nodes : []).filter(node => node.kind === 'ecs' && originalImages.get(node.id) === node.platformImageAssetId
        && node.platformImageAssetId && Array.isArray(node.nics) && node.nics.length === 1).map(node => String(node.id)));
      const view = (graph: Record<string, unknown>, draftRevision: number, hasDraft: boolean) => ({
        ...teachingRuntimeTopology(graph as Prisma.JsonObject, null), draftRevision, hasDraft, changes: teachingGraphDiff(runtime, graph),
        sourceNodeIds: [...allowedSources], addedHosts: teachingGraphFields(graph, runtime).nodes.filter(node => node.sourceNodeId),
      });
      const draft = instance.draftTopologyGraph;
      if (action === 'read') {
        const template = actor.permissions?.includes('range.template.write') && instance.templateId ? await getRangeTemplateByIdQuery(this.prisma, instance.templateId) : null;
        return { ...view(draft ?? runtime, revision, Boolean(draft)), templateRevision: template?.ownerUserId === actor.id ? template.revision : null };
      }
      if (body.expectedDraftRevision !== revision) throw new ConflictException('草稿已有新版，请重新读取。');
      const metadata = await this.resolveDraftCompilationMetadata(instance, this.readPublicEntryProtocols(instance.draftTopologySpec ?? instance.runtimeCompiledProvisionSpec?.topology as Record<string, unknown>));
      if (draft) {
        const allowed = teachingGraphDraft(runtime, teachingGraphFields(draft, runtime), allowedSources);
        const hints = await resolveTemplateImageOsHints(this.prisma, allowed, runtime);
        const compiled = compileTemplateTopology(allowed as ScenarioGraphDraft, metadata, hints);
        if (rangeChangeDigest(this.normalizeJsonRecord(compiled.topologyGraph)) !== rangeChangeDigest(draft))
          throw new ConflictException('此草稿含有其他运维变更，请在靶场管理核对。');
      }
      if (action === 'discard') {
        if (!await this.adminTx.discardRangeInstanceDraft(id, revision, verifyTeaching)) throw new ConflictException('草稿已有新版。');
        return { discarded: true };
      }
      if (action === 'save') {
        if (!body.graph) throw new BadRequestException('缺少拓扑草稿。');
        const graph = teachingGraphDraft(runtime, body.graph, allowedSources);
        const hints = await resolveTemplateImageOsHints(this.prisma, graph, runtime);
        const compiled = compileTemplateTopology(graph as ScenarioGraphDraft, metadata, hints);
        await this.assertNewDraftHostImages(instance, this.normalizeJsonRecord(compiled.topologyGraph), actor);
        const saved = await this.adminTx.saveRangeInstanceDraft(id, revision, { verifyTeaching, draftTopologyGraph: this.normalizeJsonRecord(compiled.topologyGraph),
          draftTopologySpec: this.normalizeJsonRecord(compiled.topologySpec), draftScenarioTemplateSpec: this.normalizeJsonRecord(compiled.scenarioTemplateSpec),
          draftCompiledProvisionSpec: this.normalizeJsonRecord(compiled.compiledProvisionSpec), draftUpdatedBy: actor.id, draftUpdatedAt: new Date() });
        if (!saved?.draftTopologyGraph) throw new ConflictException('草稿已有新版。');
        return view(saved.draftTopologyGraph, saved.draftRevision!, true);
      }
      if (!draft) throw new ConflictException('请先保存草稿。');
      if (action === 'copy' || action === 'sync') {
        const template = instance.templateId && await getRangeTemplateByIdQuery(this.prisma, instance.templateId);
        if (!template || template.ownerUserId !== actor.id || template.revision !== body.expectedTemplateRevision) throw new ConflictException('原稿归属或版本已变化。');
        const verifyAuthor = (tx: Prisma.TransactionClient) => this.teachingAccess!.templateAuthor(tx, actor.id, scope.workspaceId, id, template.id, template.revision);
        if (action === 'copy') {
          if (typeof body.name !== 'string' || !body.name.trim() || body.name.length > 100 || typeof body.requestId !== 'string' || !/^[0-9a-f-]{36}$/i.test(body.requestId))
            throw new BadRequestException('请填写模板名称并提交有效请求编号。');
          const graph = portableRangeTemplateGraph(draft);
          for (const node of graph.nodes) if (node.kind === 'ecs') node.initScript = '';
          const copy = await this.rangeTemplatesService.preparePrivateTemplateFromInstance({ name: body.name.trim(), topologyGraph: graph }, metadata, actor);
          const saved = await this.adminTx.createRangeTemplateFromInstance({ rangeInstanceId: id, actorUserId: actor.id, isAdmin: false,
            expectedDraftRevision: revision, template: copy, operationId: randomUUID(), argumentsHash: rangeChangeDigest([id, revision, template.revision, body.name]),
            idempotencyKey: body.requestId, teaching: { learnerId: scope.learnerId, verifyAuthor } });
          if (!saved) throw new ConflictException('草稿已变化。');
          return { templateId: saved.templateId, name: saved.name };
        }
        const original = template.currentDraftVersion?.topologyGraph;
        if (!original) throw new ConflictException('没有可写回的拓扑原稿。');
        const graph = teachingGraphDraft(original, teachingGraphFields(draft, original), allowedSources);
        const version = template.currentDraftVersion!;
        const originalMetadata = version.scenarioTemplateSpec?.metadata as Record<string, unknown> | undefined;
        const topologySpec = version.topologySpec as RangeTemplateTopologySpec;
        const templateHints = await resolveTemplateImageOsHints(this.prisma, graph, original);
        const material = compileTemplateTopology(graph as ScenarioGraphDraft, { ...metadata, name: template.name, slug: template.slug, version: template.version,
          description: typeof originalMetadata?.description === 'string' ? originalMetadata.description : '', primaryVpcCidr: topologySpec.vpcCidr,
          publicEntryProtocols: topologySpec.publicEntry.protocols }, templateHints);
        const topology = await this.rangeTemplatesService.prepareTopologySave(template.id, { ...material, expectedRevision: template.revision,
          topologySpec: material.topologySpec as RangeTemplateTopologySpec }, actor);
        const saved = await this.adminTx.syncRangeInstanceDraftToTemplate({ rangeInstanceId: id, expectedDraftRevision: revision,
          expectedTemplateRevision: template.revision, topology: { ...topology, expectedRevision: template.revision }, verifyTeachingAuthor: verifyAuthor });
        if (!saved) throw new ConflictException('原稿或运行草稿已有新版。');
        return { templateId: saved.id, name: saved.name };
      }
      if (action === 'preview') {
        const preview = await this.previewDraft(id, { expectedDraftRevision: revision }, actor, scope);
        return { previewToken: preview.previewToken, draftRevision: revision, changes: teachingGraphDiff(runtime, draft) };
      }
      if (!body.previewToken) throw new BadRequestException('请先预览当前版本。');
      if (instance.expiresAt && instance.expiresAt.getTime() > Date.parse(scope.deadline)) throw new ConflictException('原实例晚于当前作答截止，须先收紧回收时间。');
      const job = await this.applyDraft(id, { expectedDraftRevision: revision, previewToken: body.previewToken }, actor, scope);
      return { jobId: job.id };
    });
  }

  async saveDraft(id: string, input: SaveRangeInstanceDraftDto, currentUser?: AuthenticatedUser) {
    const instance = (await this.prisma.rangeInstance.findUnique({ where: { id } }) as unknown as RangeInstanceRecord | null);

    if (!instance) {
      throw new NotFoundException('Range instance not found');
    }

    if (currentUser) {
      this.assertInstanceOwnerOrAdmin(instance, currentUser);
    }

    if (instance.status !== 'running') {
      throw new ConflictException('Only running instances can save draft changes');
    }

    const metadata = await this.resolveDraftCompilationMetadata(instance, this.readPublicEntryProtocols(input.draftTopologySpec));
    const compiled = await this.validateDraftPayloadWithImageOs(input, metadata, instance.draftTopologyGraph ?? instance.runtimeTopologyGraph);
    await this.assertNewDraftHostImages(instance, compiled.topologyGraph, currentUser);
    const viewport = this.readDraftViewport(input.draftTopologyGraph);
    const updated = await this.adminTx.saveRangeInstanceDraft(id, input.expectedDraftRevision, {
      draftTopologyGraph: this.normalizeJsonRecord({
        ...compiled.topologyGraph,
        ...(viewport ? { viewport } : {}),
      }),
      draftTopologySpec: this.normalizeJsonRecord(compiled.topologySpec),
      draftScenarioTemplateSpec: this.normalizeJsonRecord(compiled.scenarioTemplateSpec),
      draftCompiledProvisionSpec: this.normalizeJsonRecord(compiled.compiledProvisionSpec),
      draftUpdatedBy: currentUser?.id ?? null,
      draftUpdatedAt: new Date(),
    });

    if (!updated) {
      throw new ConflictException('Range instance draft has changed; refresh before saving again');
    }

    const hydrated = await this.attachRecoverySummary(updated);

    return this.withCreatorUsername(await this.withSourceTemplateRevision(hydrated));
  }

  async discardDraft(id: string, currentUser?: AuthenticatedUser, expectedDraftRevision?: number) {
    const instance = (await this.prisma.rangeInstance.findUnique({ where: { id } }) as unknown as RangeInstanceRecord | null);

    if (!instance) {
      throw new NotFoundException('Range instance not found');
    }

    if (currentUser) {
      this.assertInstanceOwnerOrAdmin(instance, currentUser);
    }

    if (instance.status !== 'running') {
      throw new ConflictException('Only running instances can discard draft changes');
    }

    if (expectedDraftRevision !== undefined && expectedDraftRevision !== (instance.draftRevision ?? 0)) {
      throw new ConflictException('Range instance draft has changed; refresh before discarding it');
    }

    const updated = await this.adminTx.discardRangeInstanceDraft(id, expectedDraftRevision ?? instance.draftRevision ?? 0);

    if (!updated) {
      throw new ConflictException('Range instance draft has changed; refresh before discarding it');
    }

    const hydrated = await this.attachRecoverySummary(updated);

    return this.withCreatorUsername(hydrated);
  }

  async previewDraft(id: string, input: PreviewRangeInstanceDraftDto, currentUser: AuthenticatedUser, teaching?: TeachingMaintenanceTarget) {
    const instance = (await this.prisma.rangeInstance.findUnique({ where: { id } }) as unknown as RangeInstanceRecord | null);
    if (!instance) throw new NotFoundException('Range instance not found');
    if (!teaching) this.assertInstanceOwnerOrAdmin(instance, currentUser);
    if (instance.instanceMode !== 'range' || instance.status !== 'running' || instance.draftRevision !== input.expectedDraftRevision
      || !instance.draftTopologyGraph || !instance.draftTopologySpec || !instance.draftScenarioTemplateSpec || !instance.draftCompiledProvisionSpec)
      throw new ConflictException('请先保存当前变更；实例状态或草稿版本已变化。');
    const pending = (await this.prisma.provisionJob.findMany({ where: { rangeInstanceId: instance.id }, orderBy: { createdAt: 'desc' } })).some(job => ['pending', 'running'].includes(job.status));
    if (pending) throw new ConflictException('实例存在未完成任务，请等待完成后重新预览。');
    const metadata = await this.resolveDraftCompilationMetadata(instance, this.readPublicEntryProtocols(instance.draftTopologySpec));
    const compiled = await this.validateDraftPayloadWithImageOs({ draftTopologyGraph: this.normalizeJsonRecord(instance.draftTopologyGraph),
      draftTopologySpec: this.normalizeJsonRecord(instance.draftTopologySpec), draftScenarioTemplateSpec: this.normalizeJsonRecord(instance.draftScenarioTemplateSpec),
      draftCompiledProvisionSpec: this.normalizeJsonRecord(instance.draftCompiledProvisionSpec) }, metadata);
    const snapshot: ProvisionJobTopologySnapshot = { operation: 'update', draftRevision: input.expectedDraftRevision,
      topologyGraph: { ...compiled.topologyGraph, ...(this.readDraftViewport(instance.draftTopologyGraph) ? { viewport: this.readDraftViewport(instance.draftTopologyGraph) } : {}) },
      topologySpec: compiled.topologySpec, scenarioTemplateSpec: compiled.scenarioTemplateSpec, compiledProvisionSpec: compiled.compiledProvisionSpec,
      compiledSpec: compiled.compiledSpec, templateModulePath: await this.resolveApplyTemplateModulePath(instance) };
    const approval = buildRangeChangeApproval(instance, snapshot);
    await this.assertNewDraftHostImages(instance, snapshot.topologyGraph, currentUser);
    const workspaceId = getCurrentCloudWorkspaceId() ?? instance.cloudWorkspaceId ?? 'legacy-unbound';
    const sourceDigest = rangeDraftSourceDigest(instance, currentUser.id, workspaceId);
    const expiresAt = new Date(Date.now() + 5 * 60_000);
    const preview = await createOperationConfirmationQuery(this.prisma, { cloudWorkspaceId: workspaceId, actorUserId: currentUser.id,
      oauthClientId: 'range-preview', toolName: 'range_instance_topology_preview', argumentsHash: sourceDigest,
      targetSnapshot: { rangeInstanceId: instance.id, sourceDigest, changeApproval: approval }, idempotencyKey: randomUUID(), expiresAt });
    return { ...expectedRangeChangeSummary(instance, snapshot, approval), previewToken: preview.id, expiresAt: expiresAt.toISOString(), sourceDigest };
  }

  private async assertNewDraftHostImages(instance: RangeInstanceRecord, graph: Record<string, unknown>, currentUser?: AuthenticatedUser) {
    const current = new Set((Array.isArray(instance.runtimeTopologyGraph?.nodes) ? instance.runtimeTopologyGraph.nodes : [])
      .filter((node: any) => node.kind === 'ecs').map((node: any) => node.id));
    const added = (Array.isArray(graph.nodes) ? graph.nodes : []).filter((node: any) => node.kind === 'ecs' && !current.has(node.id));
    if (added.some((node: any) => Object.hasOwn(instance.resourceSummary?.cloudReleaseDeadlines ?? {}, node.id))) {
      throw new BadRequestException('新增主机不能复用历史主机标识，请使用新的节点 ID。');
    }
    const region = instance.resourceSummary?.executionContext?.regionId ?? this.readNonEmptyString(this.readRecord(instance.runtimeScenarioTemplateSpec?.topology)?.defaultRegion);
    await this.rangeTemplatesService.assertTopologyGraphEcsImageSelections({ nodes: added }, currentUser, undefined, { requiredRegion: region ?? undefined });
  }

  async applyDraft(
    id: string,
    input: ApplyRangeInstanceDraftDto,
    currentUserOrTriggeredBy?: AuthenticatedUser | string,
    teaching?: TeachingMaintenanceTarget,
  ) {
    const instance = (await this.prisma.rangeInstance.findUnique({ where: { id } }) as unknown as RangeInstanceRecord | null);

    if (!instance) {
      throw new NotFoundException('Range instance not found');
    }

    const actorId =
      typeof currentUserOrTriggeredBy === 'string'
        ? currentUserOrTriggeredBy
        : currentUserOrTriggeredBy?.id ?? 'admin';

    if (!teaching && typeof currentUserOrTriggeredBy === 'object' && currentUserOrTriggeredBy) {
      this.assertInstanceOwnerOrAdmin(instance, currentUserOrTriggeredBy);
    }

    if (!teaching && isTeachingRange(instance)) {
      if (!this.teachingAccess) throw new ForbiddenException('教学运维权限暂不可核验。');
      teaching = (await this.teachingAccess.check(actorId, requireCurrentCloudWorkspaceId(), id, 'range', 'teaching.instance.topology_write')).scope;
    }
    this.assertRangeProvisioningEnabled(instance.cloudProvider);
    if (instance.status !== 'running') {
      throw new ConflictException('Only running instances can apply draft changes');
    }

    if (
      !instance.draftTopologyGraph ||
      !instance.draftTopologySpec ||
      !instance.draftScenarioTemplateSpec ||
      !instance.draftCompiledProvisionSpec
    ) {
      throw new ConflictException('Range instance does not have a pending draft');
    }

    if (instance.draftRevision !== input.expectedDraftRevision) {
      throw new ConflictException('Range instance draft has changed; refresh before applying it');
    }

    const draftTopologyGraph = this.normalizeJsonRecord(instance.draftTopologyGraph);
    const draftTopologySpec = this.normalizeJsonRecord(instance.draftTopologySpec);
    const draftScenarioTemplateSpec = this.normalizeJsonRecord(instance.draftScenarioTemplateSpec);
    const draftCompiledProvisionSpec = this.normalizeJsonRecord(instance.draftCompiledProvisionSpec);
    assertExistingHostBootstrapUnchanged(instance, draftTopologyGraph);
    const metadata = await this.resolveDraftCompilationMetadata(instance, this.readPublicEntryProtocols(draftTopologySpec));
    const compiled = await this.validateDraftPayloadWithImageOs(
      {
        draftTopologyGraph,
        draftTopologySpec,
        draftScenarioTemplateSpec,
        draftCompiledProvisionSpec,
      },
      metadata,
    );
    const imageUser = typeof currentUserOrTriggeredBy === 'object' ? currentUserOrTriggeredBy
      : instance.ownerUserId ? await findVisiblePlatformUserById(this.prisma, instance.ownerUserId) : undefined;
    await this.assertNewDraftHostImages(instance, compiled.topologyGraph, imageUser ?? undefined);
    const runtimeCredentials = await this.resolveRuntimeCredentials(compiled.scenarioTemplateSpec, instance.runtimeCredentials);
    const viewport = this.readDraftViewport(draftTopologyGraph);
    const templateModulePath = await this.resolveApplyTemplateModulePath(instance);
    const topologySnapshot: ProvisionJobTopologySnapshot = {
      operation: 'update', runtimeCredentials, ...(teaching ? { teachingMaintenance: teaching } : {}),
      draftRevision: input.expectedDraftRevision,
      topologyGraph: {
        ...compiled.topologyGraph,
        ...(viewport ? { viewport } : {}),
      },
      topologySpec: compiled.topologySpec,
      scenarioTemplateSpec: compiled.scenarioTemplateSpec,
      compiledProvisionSpec: compiled.compiledProvisionSpec,
      compiledSpec: compiled.compiledSpec,
      templateModulePath,
    };
    const changeApproval = buildRangeChangeApproval(instance, topologySnapshot);
    if (changeApproval.addedHostKeys.length) {
      this.assertFutureInstanceExpiration(instance.expiresAt);
      try { assertPlatformExpirationSupportsCloudDeadline(instance.cloudProvider, instance.expiresAt!.toISOString()); }
      catch (error) { throw new ConflictException(error instanceof Error ? error.message : '云端截止时间不可用。'); }
    }
    topologySnapshot.changeApproval = changeApproval;
    const workspaceId = getCurrentCloudWorkspaceId() ?? instance.cloudWorkspaceId ?? 'legacy-unbound';
    const expectedSourceDigest = rangeDraftSourceDigest(instance, actorId, workspaceId);
    const preview = input.previewToken ? await getOperationConfirmationByIdQuery(this.prisma, input.previewToken) : null;
    if (!preview || preview.cloudWorkspaceId !== workspaceId || preview.actorUserId !== actorId || preview.toolName !== 'range_instance_topology_preview'
      || preview.argumentsHash !== expectedSourceDigest || preview.consumedAt || preview.expiresAt.getTime() <= Date.now())
      throw new ConflictException('预览已失效或配置已变化，请重新预览后确认应用。');
    let job;

    try {
      job = await this.adminTx.applyRangeInstanceDraft({
        rangeInstanceId: id,
        expectedDraftRevision: input.expectedDraftRevision,
        previewToken: input.previewToken, expectedSourceDigest,
        ...(teaching ? { verifyTeaching: this.teachingAccess!.guard(actorId, id, 'teaching.instance.topology_write', teaching) } : {}),
        triggeredBy: actorId,
        topologySnapshot,
      });
    } catch (error) {
      if (error instanceof RangeInstanceDraftRevisionConflictError) {
        throw new ConflictException('Range instance draft has changed; refresh before applying it');
      }

      throw error;
    }

    if (!job) {
      throw new ConflictException('Range instance draft has changed; refresh before applying it');
    }

    this.provisioningWorkerService.dispatch(job.id);

    return job;
  }

  async saveAsNewTemplate(id: string, input: SaveRangeInstanceAsTemplateDto, currentUser: AuthenticatedUser, idempotencyKey: string) {
    const workspaceId = requireCurrentCloudWorkspaceId();
    const scope = getCurrentCloudWorkspaceScope();
    if (!idempotencyKey?.trim() || idempotencyKey.length > 128) throw new BadRequestException('A stable idempotency key of at most 128 characters is required');
    const argumentsHash = createHash('sha256').update(JSON.stringify({ workspaceId, rangeInstanceId: id, name: input.name,
      description: input.description ?? null, expectedDraftRevision: input.expectedDraftRevision })).digest('base64url');
    const replay = await getIdempotentOperationQuery(this.prisma, currentUser.id, 'range_instance_save_as_template', idempotencyKey);
    if (replay) {
      if (replay.cloudWorkspaceId !== workspaceId || replay.argumentsHash !== argumentsHash || replay.status !== 'succeeded' || !replay.result)
        throw new ConflictException('Template copy idempotency key is bound to another request');
      return replay.result;
    }
    const instance = (await this.prisma.rangeInstance.findUnique({ where: { id } }) as unknown as RangeInstanceRecord | null);
    if (!instance) throw new NotFoundException('Range instance not found');
    this.assertInstanceOwnerOrAdmin(instance, currentUser);
    assertPrivateInstanceUse(instance, '另存为模板');
    const context = instance.resourceSummary?.executionContext;
    if (!scope || 'system' in scope || scope.isReadOnly || instance.cloudWorkspaceId !== workspaceId || instance.cloudProvider !== scope.provider
      || context && ((context.provider ?? instance.cloudProvider) !== scope.provider || context.cloudAccountUid !== scope.accountUid || (scope.cloudAccountContextId && context.cloudAccountContextId !== scope.cloudAccountContextId)))
      throw new ConflictException('Template copy must use the original cloud workspace');
    if (instance.instanceMode !== 'range' || instance.status !== 'running') throw new ConflictException('Only running orchestration instances can be saved as a template');
    if (instance.draftRevision !== input.expectedDraftRevision || !instance.draftTopologyGraph || !instance.draftTopologySpec || !instance.draftScenarioTemplateSpec || !instance.draftCompiledProvisionSpec)
      throw new ConflictException('Saved draft has changed or is missing; save and refresh before copying');
    const frozen = await this.resolveDraftCompilationMetadata(instance, this.readPublicEntryProtocols(instance.draftTopologySpec));
    const account = await this.systemConfigService.getExecutionAccountContext(context ? { cloudAccountContextId: context.cloudAccountContextId } : { regionId: frozen.defaultRegion });
    const originalRegion = context?.regionId ?? frozen.defaultRegion;
    const originalZone = context?.zoneId ?? frozen.defaultZoneId;
    const requiresNonEmptyZone = scope.provider !== 'openstack';
    if (!originalRegion || (requiresNonEmptyZone && !originalZone) || frozen.cloudProvider !== scope.provider || account.provider !== scope.provider || !account.accountUidResolved
      || account.accountUid !== scope.accountUid || account.defaultRegion !== originalRegion || (account.defaultZoneId ?? '') !== (originalZone ?? '')
      || (context && account.cloudAccountContextId !== context.cloudAccountContextId))
      throw new ConflictException('当前云账号或地域配置已变化，请恢复实例原账号、地域和可用区后另存拓扑。');
    const compiled = await this.validateDraftPayloadWithImageOs({ draftTopologyGraph: this.normalizeJsonRecord(instance.draftTopologyGraph),
      draftTopologySpec: this.normalizeJsonRecord(instance.draftTopologySpec), draftScenarioTemplateSpec: this.normalizeJsonRecord(instance.draftScenarioTemplateSpec),
      draftCompiledProvisionSpec: this.normalizeJsonRecord(instance.draftCompiledProvisionSpec) }, frozen);
    const template = await this.rangeTemplatesService.preparePrivateTemplateFromInstance({ name: input.name, description: input.description,
      topologyGraph: { ...compiled.topologyGraph, ...(this.readDraftViewport(instance.draftTopologyGraph) ? { viewport: this.readDraftViewport(instance.draftTopologyGraph) } : {}) } }, { ...frozen, ...(context ? { defaultRegion: context.regionId, defaultZoneId: context.zoneId } : {}) }, currentUser);
    try {
      const created = await this.adminTx.createRangeTemplateFromInstance({ rangeInstanceId: id, expectedDraftRevision: input.expectedDraftRevision,
        actorUserId: currentUser.id, isAdmin: canAccessAllInstanceOwners(currentUser), idempotencyKey, argumentsHash, operationId: randomUUID(), template });
      if (!created) throw new ConflictException('Instance draft or ownership changed; refresh before copying');
      return created;
    } catch (error) {
      if (error instanceof RangeInstanceDraftRevisionConflictError) throw new ConflictException('Instance draft changed; refresh before copying');
      throw error;
    }
  }

  async syncTemplate(
    id: string,
    input: SyncRangeInstanceTemplateDto,
    currentUser?: AuthenticatedUser,
  ) {
    const instance = (await this.prisma.rangeInstance.findUnique({ where: { id } }) as unknown as RangeInstanceRecord | null);

    if (!instance) {
      throw new NotFoundException('Range instance not found');
    }

    if (currentUser) {
      this.assertInstanceOwnerOrAdmin(instance, currentUser);
    }

    if (!instance.templateId) {
      throw new ConflictException('Range instance does not reference an active template');
    }

    const template = await getRangeTemplateByIdQuery(this.prisma, instance.templateId);

    if (!template) {
      throw new NotFoundException('Range template not found');
    }

    if (instance.status !== 'running') {
      throw new ConflictException('Only running instances can sync draft changes to the template');
    }

    if (
      !instance.draftTopologyGraph ||
      !instance.draftTopologySpec ||
      !instance.draftScenarioTemplateSpec ||
      !instance.draftCompiledProvisionSpec
    ) {
      throw new ConflictException('Range instance does not have a complete saved draft to sync');
    }

    if (instance.draftRevision !== input.expectedDraftRevision) {
      throw new ConflictException('Range instance draft has changed; refresh before syncing the template');
    }

    if (template.revision !== input.expectedTemplateRevision) {
      throw new ConflictException('Range template has changed; refresh before syncing the template');
    }

    const compiled = await this.validateDraftPayloadWithImageOs(
      {
        draftTopologyGraph: this.normalizeJsonRecord(instance.draftTopologyGraph),
        draftTopologySpec: this.normalizeJsonRecord(instance.draftTopologySpec),
        draftScenarioTemplateSpec: this.normalizeJsonRecord(instance.draftScenarioTemplateSpec),
        draftCompiledProvisionSpec: this.normalizeJsonRecord(instance.draftCompiledProvisionSpec),
      },
      await this.resolveDraftCompilationMetadata(instance, this.readPublicEntryProtocols(instance.draftTopologySpec)),
    );
    const viewport = this.readDraftViewport(instance.draftTopologyGraph);
    const topology = await this.rangeTemplatesService.prepareTopologySave(
      template.id,
      {
        expectedRevision: input.expectedTemplateRevision,
        topologySpec: compiled.topologySpec as RangeTemplateTopologySpec,
        topologyGraph: this.normalizeJsonRecord({
          ...compiled.topologyGraph,
          ...(viewport ? { viewport } : {}),
        }),
        scenarioTemplateSpec: this.normalizeJsonRecord(compiled.scenarioTemplateSpec),
        compiledProvisionSpec: this.normalizeJsonRecord(compiled.compiledProvisionSpec),
        compiledSpec: this.normalizeJsonRecord(compiled.compiledSpec),
      },
      currentUser,
    );

    try {
      const synced = await this.adminTx.syncRangeInstanceDraftToTemplate({
        rangeInstanceId: id,
        expectedDraftRevision: input.expectedDraftRevision,
        expectedTemplateRevision: input.expectedTemplateRevision,
        topology: {
          ...topology,
          expectedRevision: input.expectedTemplateRevision,
        },
      });

      if (!synced) {
        throw new ConflictException('Range instance draft or template has changed; refresh before syncing the template');
      }
    } catch (error) {
      if (
        error instanceof RangeInstanceDraftRevisionConflictError ||
        error instanceof Error && error.message === 'TEMPLATE_REVISION_CONFLICT'
      ) {
        throw new ConflictException('Range instance draft or template has changed; refresh before syncing the template');
      }

      throw error;
    }

    return this.rangeTemplatesService.getById(template.id, currentUser);
  }

  async triggerCreate(id: string, currentUserOrTriggeredBy?: AuthenticatedUser | string) {
    const actorId =
      typeof currentUserOrTriggeredBy === 'string'
        ? currentUserOrTriggeredBy
        : currentUserOrTriggeredBy?.id ?? 'admin';
    const job = await this.cidrPoolService.serialize(async () => {
      const instance = (await this.prisma.rangeInstance.findUnique({ where: { id } }) as unknown as RangeInstanceRecord | null);

      if (!instance) {
        throw new NotFoundException('Range instance not found');
      }

      if (typeof currentUserOrTriggeredBy === 'object' && currentUserOrTriggeredBy) {
        this.assertInstanceOwnerOrAdmin(instance, currentUserOrTriggeredBy);
      }

      this.assertRangeProvisioningEnabled(instance.cloudProvider);
      this.assertFutureInstanceExpiration(instance.expiresAt);

      if (!instance.templateId) {
        throw new ConflictException('Range instance no longer references an active template');
      }

      const template = await getRangeTemplateByIdQuery(this.prisma, instance.templateId);

      if (!template) {
        throw new NotFoundException('Range template not found');
      }

      const sourceTemplateVersion = instance.sourceTemplateVersionId
        ? (await this.prisma.rangeTemplateVersion.findUnique({ where: { id: instance.sourceTemplateVersionId } }) as unknown as RangeTemplateVersionRecord | null)
        : template.currentDraftVersion ?? template.currentPublishedVersion;

      if (instance.sourceTemplateVersionId && !sourceTemplateVersion) {
        throw new ConflictException('Range instance source template version not found');
      }

      if (!['draft', 'create_failed', 'destroyed'].includes(instance.status)) {
        throw new ConflictException('Range instance cannot start a create job from the current status');
      }

      const cidrPool = this.cidrPoolService.getPool();
      const topologySnapshot = await this.resolveCreateSnapshot(instance, template, sourceTemplateVersion);
      const effectiveTopologySpec = topologySnapshot.topologySpec as RangeTemplateTopologySpec;
      const imageValidationUser =
        typeof currentUserOrTriggeredBy === 'object' && currentUserOrTriggeredBy
          ? currentUserOrTriggeredBy
          : instance.ownerUserId
            ? await findVisiblePlatformUserById(this.prisma, instance.ownerUserId)
            : undefined;
      await this.rangeTemplatesService.assertTemplateEcsImageSelections(
        {
          ...topologySnapshot,
          topologySpec: effectiveTopologySpec,
        },
        imageValidationUser ?? undefined,
      );
      const fixedVpcCidr = effectiveTopologySpec?.vpcCidr ?? null;

      let allocatedCidr = instance.allocatedCidr ?? fixedVpcCidr;
      if (!allocatedCidr && cidrPool.length > 0) {
        const occupiedCidrs = (await this.prisma.rangeInstance.findMany({ orderBy: { createdAt: 'desc' } }))
          .filter((item) => item.id !== instance.id)
          .filter((item) => item.status !== 'destroyed')
          .map((item) => item.allocatedCidr)
          .filter((value): value is string => Boolean(value));
        allocatedCidr = this.cidrPoolService.allocate(cidrPool, occupiedCidrs);
      }

      const nextJob = await this.adminTx.queueRangeInstanceJob({
        rangeInstanceId: instance.id, jobType: 'create', triggeredBy: actorId, topologySnapshot,
        retryCount: instance.status === 'draft' ? 0 : 1,
        expectedStatus: instance.status, expectedOwnerUserId: instance.ownerUserId,
        nextStatus: 'pending_create', allocatedCidr,
      });
      if (!nextJob) throw new ConflictException('Range instance has an active operation or its state has changed');

      return nextJob;
    });

    this.provisioningWorkerService.dispatch(job.id);

    return job;
  }

  async triggerDestroy(id: string, currentUserOrTriggeredBy?: AuthenticatedUser | string, intakeOperation?: CreateIdempotentOperationInput) {
    const instance = (await this.prisma.rangeInstance.findUnique({ where: { id } }) as unknown as RangeInstanceRecord | null);

    if (!instance) {
      throw new NotFoundException('Range instance not found');
    }

    const actorId =
      typeof currentUserOrTriggeredBy === 'string'
        ? currentUserOrTriggeredBy
        : currentUserOrTriggeredBy?.id ?? 'admin';

    if (typeof currentUserOrTriggeredBy === 'object' && currentUserOrTriggeredBy) {
      this.assertInstanceOwnerOrAdmin(instance, currentUserOrTriggeredBy);
    }

    if (!['running', 'create_failed', 'destroy_failed'].includes(instance.status)) {
      throw new ConflictException('Range instance cannot start a destroy job from the current status');
    }

    const job = await this.adminTx.queueRangeInstanceJob({
      rangeInstanceId: instance.id, jobType: 'destroy', triggeredBy: actorId,
      expectedStatus: instance.status, expectedOwnerUserId: instance.ownerUserId, nextStatus: 'pending_destroy',
      intakeOperation,
    });
    if (!job) throw new ConflictException('Range instance has an active operation or its state has changed');

    this.provisioningWorkerService.dispatch(job.id);

    return job;
  }

  private assertRangeProvisioningEnabled(provider: RangeInstanceRecord['cloudProvider']) {
    if (!['alibaba_cloud', 'openstack'].includes(provider)) {
      throw new ConflictException('当前云厂商的编排开通已停用。');
    }
  }

  private assertFutureInstanceExpiration(expiresAt: string | Date | null | undefined) {
    const expiration = expiresAt instanceof Date ? expiresAt : expiresAt ? new Date(expiresAt) : null;

    if (!expiration || !Number.isFinite(expiration.getTime()) || expiration <= new Date()) {
      throw new ConflictException('创建靶场实例前必须设置未来的到期时间。');
    }
  }

  async triggerRetry(id: string, currentUserOrTriggeredBy?: AuthenticatedUser | string, intakeOperation?: CreateIdempotentOperationInput) {
    const instance = (await this.prisma.rangeInstance.findUnique({ where: { id } }) as unknown as RangeInstanceRecord | null);

    if (!instance) {
      throw new NotFoundException('Range instance not found');
    }

    const actorId =
      typeof currentUserOrTriggeredBy === 'string'
        ? currentUserOrTriggeredBy
        : currentUserOrTriggeredBy?.id ?? 'admin';

    if (typeof currentUserOrTriggeredBy === 'object' && currentUserOrTriggeredBy) {
      this.assertInstanceOwnerOrAdmin(instance, currentUserOrTriggeredBy);
    }

    if (!instance.templateId && instance.status !== 'destroy_failed') {
      throw new ConflictException('Range instance no longer references an active template');
    }

    if (!['create_failed', 'destroy_failed'].includes(instance.status)) {
      throw new ConflictException('Range instance cannot start a retry job from the current status');
    }

    let topologySnapshot: ProvisionJobTopologySnapshot | undefined;
    if (instance.status === 'create_failed') {
      this.assertRangeProvisioningEnabled(instance.cloudProvider);
      this.assertFutureInstanceExpiration(instance.expiresAt);

      if (isTeachingRange(instance)) {
        if (!this.teachingClosures || !instance.lastJobId || !instance.cloudWorkspaceId)
          throw new ConflictException('原作答环境的创建失败记录无法核验。');
        topologySnapshot = await this.teachingClosures.prepareRangeCreateRetry(instance.id, instance.cloudWorkspaceId, instance.lastJobId, actorId);
      } else {
        const template = await getRangeTemplateByIdQuery(this.prisma, instance.templateId!);

        if (!template) {
          throw new NotFoundException('Range template not found');
        }

        const sourceTemplateVersion = instance.sourceTemplateVersionId
          ? (await this.prisma.rangeTemplateVersion.findUnique({ where: { id: instance.sourceTemplateVersionId } }) as unknown as RangeTemplateVersionRecord | null)
          : template.currentDraftVersion ?? template.currentPublishedVersion;
        const imageValidationUser =
          typeof currentUserOrTriggeredBy === 'object' && currentUserOrTriggeredBy
            ? currentUserOrTriggeredBy
            : instance.ownerUserId
              ? await findVisiblePlatformUserById(this.prisma, instance.ownerUserId)
              : undefined;
        topologySnapshot = await this.resolveCreateSnapshot(instance, template, sourceTemplateVersion);
        await this.rangeTemplatesService.assertTemplateEcsImageSelections({
          ...topologySnapshot, topologySpec: topologySnapshot.topologySpec as RangeTemplateTopologySpec,
        }, imageValidationUser ?? undefined);
      }
    }

    const previousJob = instance.lastJobId
      ? await this.prisma.provisionJob.findUnique({ where: { id: instance.lastJobId } }) as unknown as ProvisionJobRecord | null
      : null;

    const retryCount = (previousJob?.retryCount ?? 0) + 1;
    const pendingStatus = instance.status === 'create_failed' ? 'pending_create' : 'pending_destroy';
    if (pendingStatus === 'pending_destroy') topologySnapshot = { operation: 'destroy', draftRevision: 0, topologyGraph: {}, topologySpec: {},
      scenarioTemplateSpec: {}, compiledProvisionSpec: {}, compiledSpec: {}, templateModulePath: instance.templateModulePathSnapshot ?? '' };

    const job = await this.adminTx.queueRangeInstanceJob({
      rangeInstanceId: instance.id, jobType: 'retry', triggeredBy: actorId, retryCount, topologySnapshot,
      expectedStatus: instance.status, expectedOwnerUserId: instance.ownerUserId, nextStatus: pendingStatus,
      ...(topologySnapshot?.teachingRangeRetryOfJobId ? { expectedUpdatedAt: instance.updatedAt } : {}),
      intakeOperation,
    });
    if (!job) throw new ConflictException('Range instance has an active operation or its state has changed');

    this.provisioningWorkerService.dispatch(job.id);

    return job;
  }

  async getRecordedRecoveryJob(id: string, jobId: string, currentUser: AuthenticatedUser) {
    const instance = (await this.prisma.rangeInstance.findUnique({ where: { id } }) as unknown as RangeInstanceRecord | null);
    if (!instance) throw new NotFoundException('Range instance not found');
    this.assertInstanceOwnerOrAdmin(instance, currentUser);
    const job = await this.prisma.provisionJob.findUnique({ where: { id: jobId } }) as unknown as ProvisionJobRecord | null;
    if (!job || job.rangeInstanceId !== id) throw new ConflictException('恢复作业记录无法核验，请继续查询原请求。');
    return job;
  }

  private async resolveCreateSnapshot(
    instance: RangeInstanceRecord,
    template: RangeTemplateRecord,
    version: RangeTemplateVersionRecord | null | undefined,
  ): Promise<ProvisionJobTopologySnapshot> {
    const previous = ((await this.prisma.provisionJob.findMany({ where: { rangeInstanceId: instance.id }, orderBy: { createdAt: 'desc' } })) as unknown as ProvisionJobRecord[]).find(job => job.rangeInstanceId === instance.id
      && job.topologySnapshot && (job.topologySnapshot.operation === 'create' || job.jobType === 'create'
        || job.jobType === 'update' && job.status === 'succeeded'))?.topologySnapshot;
    if (previous) return { ...previous, operation: 'create', draftRevision: 0 };
    const scenarioTemplateSpec = version?.scenarioTemplateSpec ?? template.scenarioTemplateSpec ?? {};
    return {
      operation: 'create', draftRevision: 0,
      templateModulePath: instance.templateModulePathSnapshot ?? version?.modulePathOrRef ?? template.modulePathOrRef,
      topologyGraph: this.normalizeJsonRecord(instance.runtimeTopologyGraph ?? version?.topologyGraph ?? template.topologyGraph ?? {}),
      topologySpec: this.normalizeJsonRecord(this.resolveFrozenSourceTopologySpec(version) ?? template.topologySpec ?? {}),
      scenarioTemplateSpec: this.normalizeJsonRecord(scenarioTemplateSpec),
      compiledProvisionSpec: this.normalizeJsonRecord(instance.runtimeCompiledProvisionSpec ?? version?.compiledProvisionSpec ?? template.compiledProvisionSpec ?? {}),
      compiledSpec: this.normalizeJsonRecord(version?.compiledSpec ?? template.compiledSpec ?? {}),
      runtimeCredentials: await this.resolveRuntimeCredentials(scenarioTemplateSpec, instance.runtimeCredentials),
    };
  }

  private assertInstanceOwnerOrAdmin(
    instance: RangeInstanceRecord,
    currentUser: AuthenticatedUser,
  ) {
    if (canAccessAllInstanceOwners(currentUser)) {
      return;
    }

    if (instance.ownerUserId === currentUser.id && instanceListSource(instance) === 'private') {
      return;
    }

    throw new ForbiddenException('Range instance access denied');
  }

  private isPlatformTemplateConsumer(
    template: RangeTemplateRecord,
    currentUser?: AuthenticatedUser,
  ) {
    return Boolean(currentUser && template.ownerUserId !== currentUser.id);
  }

  private async attachRecoverySummary(instance: RangeInstanceRecord) {
    const jobId = instance.lastJobId;
    if (!instance.status.includes('failed')) return { ...instance, recoverySummary: null };
    const [job, steps] = jobId ? await Promise.all([
      this.prisma.provisionJob.findUnique({ where: { id: jobId } }) as unknown as Promise<ProvisionJobRecord | null>,
      this.prisma.provisionJobStepLog.findMany({ where: { jobId }, orderBy: { createdAt: 'asc' } }) as unknown as Promise<ProvisionJobStepLogRecord[]>,
    ]) : [null, []];
    return { ...instance, recoverySummary: buildRangeRecoverySummary({ instance, job, steps }) };
  }

  private async withCreatorUsername<T extends { creatorUserId?: string | null }>(instance: T) {
    const [normalizedInstance] = await attachCreatedByUsernames(this.prisma, [instance]);
    return normalizedInstance;
  }

  private async withSourceTemplateRevision<T extends { templateId: string | null }>(instance: T) {
    return {
      ...instance,
      sourceTemplateRevision: await this.resolveSourceTemplateRevision(instance),
    };
  }

  private async resolveSourceTemplateRevision(instance: { templateId: string | null }) {
    if (!instance.templateId) {
      return null;
    }

    return (await getRangeTemplateByIdQuery(this.prisma, instance.templateId))?.revision ?? null;
  }

  private async resolveNodeFacts(instance: RangeInstanceRecord | null) {
    const hostIds = instance?.resourceSummary?.hostIds ?? null;

    if (!hostIds || Object.keys(hostIds).length === 0) {
      return { nodeStatuses: null, nodeBillingTags: null };
    }

    try {
      const frozen = instance?.resourceSummary?.executionContext;
      const accountContext = frozen?.cloudAccountContextId
        ? await this.systemConfigService.getExecutionAccountContext({ cloudAccountContextId: frozen.cloudAccountContextId })
        : process.env.NODE_ENV === 'test' ? await this.systemConfigService.getAccountContext() : null;
      if (!accountContext || frozen && (frozen.cloudAccountUid !== accountContext.accountUid || frozen.regionId !== accountContext.defaultRegion)) {
        return { nodeStatuses: null, nodeBillingTags: null };
      }
      const instanceIds = Object.values(hostIds).filter((value): value is string => Boolean(value));

      if (instanceIds.length === 0) {
        return { nodeStatuses: null, nodeBillingTags: null };
      }

      if (accountContext.provider === 'openstack') {
        if (!accountContext.providerConfig) return { nodeStatuses: null, nodeBillingTags: null };
        const client = createOpenStackClientForProvisioning(accountContext);
        const servers = await Promise.all(
          Object.entries(hostIds).map(async ([hostKey, serverId]) => [
            hostKey,
            await client.getServer(serverId, accountContext.defaultRegion),
          ] as const),
        );
        const mapOpenStackStatus = (status: string) => {
          const upper = status.trim().toUpperCase();
          if (upper === 'ACTIVE') return 'Running';
          if (upper === 'SHUTOFF' || upper === 'SHELVED' || upper === 'SHELVED_OFFLOADED') return 'Stopped';
          if (upper === 'BUILD' || upper === 'REBOOT' || upper === 'HARD_REBOOT') return 'Starting';
          return status;
        };
        return {
          nodeStatuses: Object.fromEntries(
            servers.flatMap(([key, server]) => (server ? [[key, mapOpenStackStatus(server.status)]] : [])),
          ),
          nodeBillingTags: Object.fromEntries(
            servers.flatMap(([key, server]) => (server ? [[key, server.metadata]] : [])),
          ),
        };
      }

      const payload = await this.performAliyunRpcRequest<{
        Instances?: {
          Instance?:
            | Array<{
                InstanceId?: string;
                Status?: string;
                Tags?: { Tag?: Array<{ TagKey?: string; TagValue?: string }> | { TagKey?: string; TagValue?: string } };
              }>
            | {
                InstanceId?: string;
                Status?: string;
                Tags?: { Tag?: Array<{ TagKey?: string; TagValue?: string }> | { TagKey?: string; TagValue?: string } };
              };
        };
      }>({
        accessKeyId: accountContext.accessKeyId,
        accessKeySecret: accountContext.accessKeySecret,
        regionId: accountContext.defaultRegion,
        action: 'DescribeInstances',
        parameters: {
          InstanceIds: JSON.stringify(instanceIds),
        },
      });

      const items = payload.Instances?.Instance;
      const normalized = Array.isArray(items) ? items : items ? [items] : [];
      const statusByInstanceId = new Map(
        normalized
          .filter((item) => typeof item?.InstanceId === 'string' && typeof item?.Status === 'string')
          .map((item) => [item.InstanceId as string, item.Status as string]),
      );

      const billingTagsByInstanceId = new Map(normalized.filter(item => typeof item?.InstanceId === 'string').map(item => {
        const entries = item.Tags?.Tag;
        const tags = new Map((Array.isArray(entries) ? entries : entries ? [entries] : []).map(tag => [tag.TagKey, tag.TagValue]));
        const allowed = ['PlatformUserId', 'RangeInstanceId', 'SingleInstanceBatchId', 'CreatedBy', 'PlatformScope'];
        return [item.InstanceId!, Object.fromEntries(allowed.flatMap(key => {
          const value = tags.get(key); return typeof value === 'string' ? [[key, value]] : [];
        }))];
      }));
      return {
        nodeStatuses: Object.fromEntries(Object.entries(hostIds).flatMap(([nodeId, cloudInstanceId]) => {
          const status = statusByInstanceId.get(cloudInstanceId);
          return status ? [[nodeId, status]] : [];
        })),
        nodeBillingTags: Object.fromEntries(Object.entries(hostIds).flatMap(([nodeId, cloudInstanceId]) => {
          const tags = billingTagsByInstanceId.get(cloudInstanceId);
          return tags ? [[nodeId, tags]] : [];
        })),
      };
    } catch {
      return { nodeStatuses: null, nodeBillingTags: null };
    }
  }

  private async performAliyunRpcRequest<ResponsePayload>(input: {
    accessKeyId: string;
    accessKeySecret: string;
    regionId: string;
    action: string;
    parameters?: Record<string, string>;
  }): Promise<ResponsePayload> {
    const endpoint = `https://ecs.${input.regionId}.aliyuncs.com/`;
    const query = buildAliyunSignedRpcQuery({
      action: input.action,
      accessKeyId: input.accessKeyId,
      accessKeySecret: input.accessKeySecret,
      service: 'ecs',
      regionId: input.regionId,
      parameters: input.parameters,
    });
    const response = await fetch(`${endpoint}?${query}`, {
      method: 'GET',
      headers: {
        Accept: 'application/json',
      },
    });

    if (!response.ok) {
      throw new Error(`Aliyun ${input.action} request failed with status ${response.status}`);
    }

    return (await response.json()) as ResponsePayload;
  }

  private async resolveRuntimeCredentials(runtimeScenarioTemplateSpec: Record<string, unknown> | null, previous?: RangeRuntimeCredentials | null) {
    const hosts = Array.isArray(runtimeScenarioTemplateSpec?.hosts) ? runtimeScenarioTemplateSpec.hosts : [];

    if (hosts.length === 0) {
      return null;
    }

    const runtimeCredentials: RangeRuntimeCredentials = {};
    const pendingHosts = hosts.filter((host) => this.isRuntimeScenarioHost(host) && !previous?.[host.key]);
    const uniqueAssetIds = [
      ...new Set(
        pendingHosts
          .map((host) => (host as Record<string, unknown>).platformImageAssetId)
          .filter((id): id is string => typeof id === 'string' && id.length > 0),
      ),
    ];
    const assetsById = new Map(
      await Promise.all(
        uniqueAssetIds.map(async (assetId) => [
          assetId,
          await getPlatformImageAssetByIdQuery(this.prisma, assetId),
        ] as const),
      ),
    );
    const uniqueSnapshotIds = [
      ...new Set(
        [...assetsById.values()]
          .map((asset) => asset?.sourceSnapshotId)
          .filter((id): id is string => typeof id === 'string' && id.length > 0),
      ),
    ];
    const snapshotsById = new Map(
      await Promise.all(
        uniqueSnapshotIds.map(async (snapshotId) => [
          snapshotId,
          await this.prisma.cloudImageSnapshot.findUnique({ where: { id: snapshotId } }) as CloudImageSnapshotRecord | null,
        ] as const),
      ),
    );

    for (const host of hosts) {
      if (!this.isRuntimeScenarioHost(host)) {
        continue;
      }

      if (previous?.[host.key]) {
        runtimeCredentials[host.key] = { ...previous[host.key] };
        continue;
      }
      const record = host as Record<string, unknown>;
      const asset = typeof record.platformImageAssetId === 'string'
        ? assetsById.get(record.platformImageAssetId) ?? null : null;
      const snapshot = asset?.sourceSnapshotId ? snapshotsById.get(asset.sourceSnapshotId) ?? null : null;
      const windows = `${snapshot?.osType ?? ''} ${snapshot?.platform ?? ''} ${record.imageId ?? ''}`.toLowerCase().includes('windows');
      const password = typeof host.accountPreset?.password === 'string' && host.accountPreset.password.trim()
        ? host.accountPreset.password.trim() : previous?.[host.key]?.password ?? this.resolveHostPassword(undefined);
      runtimeCredentials[host.key] = { username: windows ? 'Administrator' : 'root', password };
    }

    return Object.keys(runtimeCredentials).length > 0 ? runtimeCredentials : null;
  }

  private resolveHostPassword(accountPreset: { password?: unknown } | undefined) {
    if (typeof accountPreset?.password === 'string') {
      const normalizedPassword = accountPreset.password.trim();

      if (normalizedPassword.length > 0) {
        return normalizedPassword;
      }
    }

    return generateAliyunEcsPassword();
  }

  private isRuntimeScenarioHost(
    value: unknown,
  ): value is {
    key: string;
    accountPreset?: {
      password?: unknown;
    };
  } {
    if (!value || typeof value !== 'object') {
      return false;
    }

    if (typeof (value as { key?: unknown }).key !== 'string') {
      return false;
    }

    const accountPreset = (value as { accountPreset?: unknown }).accountPreset;

    return accountPreset === undefined || (accountPreset !== null && typeof accountPreset === 'object');
  }

  private async validateDraftPayloadWithImageOs(
    input: Parameters<typeof validateRangeInstanceDraftPayload>[0],
    metadata: Parameters<typeof validateRangeInstanceDraftPayload>[1],
    sourceGraph?: Record<string, unknown> | null,
  ) {
    const imageOsHints = await resolveTemplateImageOsHints(this.prisma, input.draftTopologyGraph, sourceGraph);
    return validateRangeInstanceDraftPayload(input, metadata, sourceGraph, imageOsHints);
  }

  private async resolveDraftCompilationMetadata(instance: RangeInstanceRecord, publicEntryProtocols?: TemplateAuthoringMetadata['publicEntryProtocols']): Promise<TemplateAuthoringMetadata> {
    const scenarioTemplateSpec = this.readRecord(instance.runtimeScenarioTemplateSpec);
    const metadata = this.readRecord(scenarioTemplateSpec?.metadata);
    const runtimeTopology = this.readRecord(scenarioTemplateSpec?.topology);
    const compiledProvisionTopology = this.readRecord(
      this.readRecord(instance.runtimeCompiledProvisionSpec)?.topology,
    );
    const sourceTemplateVersion = instance.sourceTemplateVersionId
      ? (await this.prisma.rangeTemplateVersion.findUnique({ where: { id: instance.sourceTemplateVersionId } }) as unknown as RangeTemplateVersionRecord | null)
      : null;
    const sourceTemplate = instance.templateId
      ? await getRangeTemplateByIdQuery(this.prisma, instance.templateId)
      : null;
    const name = this.readNonEmptyString(metadata?.name) ?? this.readNonEmptyString(instance.name);
    const slug =
      this.readNonEmptyString(metadata?.slug) ??
      this.readNonEmptyString(instance.templateSlugSnapshot) ??
      this.readNonEmptyString(sourceTemplate?.slug);
    const version =
      this.readNonEmptyString(metadata?.version) ??
      this.readNonEmptyString(instance.templateVersionSnapshot) ??
      this.readNonEmptyString(sourceTemplate?.version);
    const modulePathOrRef =
      this.readNonEmptyString(instance.templateModulePathSnapshot) ??
      this.readNonEmptyString(sourceTemplateVersion?.modulePathOrRef) ??
      this.readNonEmptyString(sourceTemplate?.modulePathOrRef);
    const primaryVpcCidr =
      this.readNonEmptyString(runtimeTopology?.vpcCidr) ??
      this.readNonEmptyString(compiledProvisionTopology?.vpcCidr);
    const declaredProvider = metadata?.cloudProvider ?? sourceTemplate?.cloudProvider;
    const cloudProvider =
      declaredProvider === 'alibaba_cloud' || declaredProvider === 'tencent_cloud' || declaredProvider === 'openstack'
        ? declaredProvider
        : null;
    const iacType = metadata?.iacType === 'terraform' || metadata?.iacType === 'opentofu'
      ? metadata.iacType
      : sourceTemplate?.iacType === 'terraform' || sourceTemplate?.iacType === 'opentofu'
        ? sourceTemplate.iacType
        : null;
    publicEntryProtocols ??= this.readPublicEntryProtocols(sourceTemplateVersion?.topologySpec ?? sourceTemplate?.topologySpec);
    const description = this.readNonEmptyString(metadata?.description);
    const defaultRegion = this.readNonEmptyString(runtimeTopology?.defaultRegion);
    const defaultZoneId = this.readNonEmptyString(runtimeTopology?.defaultZoneId);

    if (!name || !slug || !version || !modulePathOrRef || !primaryVpcCidr || !cloudProvider || !iacType) {
      throw new ConflictException('Range instance runtime metadata is incomplete; refresh the instance before saving a draft');
    }

    return {
      name,
      slug,
      version,
      cloudProvider,
      iacType,
      modulePathOrRef,
      primaryVpcCidr,
      ...(publicEntryProtocols ? { publicEntryProtocols } : {}),
      ...(description ? { description } : {}),
      ...(defaultRegion ? { defaultRegion } : {}),
      ...(defaultZoneId ? { defaultZoneId } : {}),
    };
  }

  private readPublicEntryProtocols(topologySpec: Record<string, unknown> | null | undefined) {
    const protocols = this.readRecord(topologySpec?.publicEntry)?.protocols;
    return Array.isArray(protocols) ? protocols as TemplateAuthoringMetadata['publicEntryProtocols'] : undefined;
  }

  private async resolveApplyTemplateModulePath(instance: RangeInstanceRecord) {
    const savedModulePath = this.readNonEmptyString(instance.templateModulePathSnapshot);

    if (savedModulePath) {
      return savedModulePath;
    }

    if (!instance.sourceTemplateVersionId) {
      throw new ConflictException('Range instance source template module path is unavailable');
    }

    const sourceTemplateVersion = (await this.prisma.rangeTemplateVersion.findUnique({ where: { id: instance.sourceTemplateVersionId } }) as unknown as RangeTemplateVersionRecord | null);
    const sourceModulePath = this.readNonEmptyString(sourceTemplateVersion?.modulePathOrRef);

    if (!sourceModulePath) {
      throw new ConflictException('Range instance source template module path is unavailable');
    }

    return sourceModulePath;
  }

  private readNonEmptyString(value: unknown) {
    return typeof value === 'string' && value.trim() ? value.trim() : null;
  }

  private readDraftViewport(value: Record<string, unknown>) {
    const viewport = this.readRecord(value.viewport);
    const x = viewport?.x;
    const y = viewport?.y;
    const zoom = viewport?.zoom;

    if (
      typeof x !== 'number' ||
      typeof y !== 'number' ||
      typeof zoom !== 'number' ||
      !Number.isFinite(x) ||
      !Number.isFinite(y) ||
      !Number.isFinite(zoom) ||
      zoom <= 0
    ) {
      return null;
    }

    return { x, y, zoom };
  }

  private normalizeJsonRecord(value: Record<string, unknown>) {
    return JSON.parse(JSON.stringify(value)) as Record<string, unknown>;
  }

  private readRecord(value: unknown): Record<string, unknown> | null {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      return null;
    }

    return value as Record<string, unknown>;
  }

  private resolveFrozenSourceTopologySpec(
    sourceTemplateVersion: RangeTemplateVersionRecord | null | undefined,
  ): RangeTemplateTopologySpec | null {
    if (!sourceTemplateVersion) {
      return null;
    }

    return (
      compiledInstanceTopology(sourceTemplateVersion.compiledProvisionSpec, sourceTemplateVersion.compiledSpec as RangeTemplateCompiledSpec | null) ??
      sourceTemplateVersion.topologySpec
    );
  }



}

function toRangeInstanceListItem(
  instance: {
    id: string;
    name: string;
    createdBy: string | null;
    creatorUserId?: string | null;
    ownerUserId: string | null;
    status: string;
    templateId: string | null;
    templateNameSnapshot?: string | null;
    createdAt: Date;
    lastJobId: string | null;
    powerControl?: InstancePowerControl | null;
    errorSummary?: string | null;
    accessEntry?: { publicIp?: string | null } | null;
    expiresAt?: Date | null;
  },
  templateNameById: Map<string, string>,
) {
  return {
    id: instance.id,
    name: instance.name,
    createdBy: instance.createdBy,
    creatorUserId: instance.creatorUserId ?? null,
    ownerUserId: instance.ownerUserId,
    status: instance.status,
    templateId: instance.templateId,
    templateNameSnapshot:
      instance.templateNameSnapshot?.trim() ||
      (instance.templateId ? templateNameById.get(instance.templateId) ?? null : null),
    createdAt: instance.createdAt,
    expiresAt: instance.expiresAt ?? null,
    lastJobId: instance.lastJobId,
    powerControl: publicPowerControl(instance.powerControl),
    errorSummary: instance.errorSummary ?? null,
    dnatPublicIp: instance.accessEntry?.publicIp?.trim() || null,
  };
}

function topologyHasDnatEntries(input: {
  compiledProvisionSpec?: Record<string, unknown> | null;
  compiledSpec?: Record<string, unknown> | RangeTemplateCompiledSpec | null;
  topologyGraph?: Record<string, unknown> | null;
}): boolean {
  const compiledDnat = input.compiledProvisionSpec?.dnatEntries;
  if (Array.isArray(compiledDnat) && compiledDnat.length > 0) {
    return true;
  }
  const compiledResources = input.compiledSpec && 'resources' in input.compiledSpec ? input.compiledSpec.resources : null;
  if (Array.isArray(compiledResources) && compiledResources.some((resource) => Boolean(resource && typeof resource === 'object' && (resource as { type?: unknown }).type === 'dnat_entry'))) {
    return true;
  }
  const graphNodes = input.topologyGraph?.nodes;
  if (Array.isArray(graphNodes) && graphNodes.some((node) => {
    if (!node || typeof node !== 'object') return false;
    const record = node as Record<string, unknown>;
    const data = record.data && typeof record.data === 'object' ? (record.data as Record<string, unknown>) : null;
    return record.kind === 'dnat' || (Array.isArray(data?.dnatEntries) && data.dnatEntries.length > 0);
  })) {
    return true;
  }
  return false;
}

function isRangeInstanceHistoryStatus(status: string) {
  return status === 'destroyed' || status === 'create_failed';
}
