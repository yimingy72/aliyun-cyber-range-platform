import { createHash, randomUUID } from 'node:crypto';
import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException, Optional, ServiceUnavailableException } from '@nestjs/common';

import type { SessionUserProfile } from '../auth/admin-auth.types';
import { getCurrentCloudWorkspaceId, getCurrentCloudWorkspaceScope, requireCurrentCloudWorkspaceId } from '../auth/cloud-workspace-scope';
import { readOptionalString, readRecord } from '../common/value-parsers';
import {
  createOperationConfirmationQuery,
  getIdempotentOperationQuery,
  getOperationConfirmationByIdQuery,
  getRangeTemplateByIdQuery,
  listRangeDirectoryQuery,
} from '../database/admin-queries';
import { AdminTransactionsService, findVisiblePlatformUserById, listRangeLaunchReceiptsQuery } from '../database/admin-transactions.service';
import { PrismaService } from '../database/prisma.service';
import { CidrPoolService } from '../provisioning/cidr-pool.service';
import { assertPlatformExpirationSupportsCloudDeadline } from '../provisioning/cloud-release-deadlines';
import { createOpenStackClientForProvisioning } from '../provisioning/openstack-flavor-scheduler';
import { ProvisioningWorkerService } from '../provisioning/provisioning-worker.service';
import { TeachingEnvironmentClosureService } from '../provisioning/teaching-environment-closure.service';
import { TeachingMaintenanceAccess, type TeachingMaintenanceTarget } from '../teaching/teaching-maintenance-access';
import type { TeachingTemplateSource } from '../teaching/teaching-template-source';
import {
  CreateRangeInstanceInput,
  ProvisionJobRecord,
  ProvisionJobStepLogRecord,
  ProvisionJobTopologySnapshot,
  RangeInstanceDraftRevisionConflictError,
  RangeInstanceRecord,
  RangeTemplateRecord,
  RangeTemplateTopologySpec,
  RangeTemplateVersionRecord,
  TemplateRevisionConflictError,
  type CreateIdempotentOperationInput,
} from './admin-record.types';
import { attachCreatedByUsernames, matchesCreatorFilter } from './creator-display';
import { SaveRangeInstanceDraftDto } from './dto/range-instance-draft.dto';
import { SaveRangeInstanceAsTemplateDto } from './dto/range-instance-template-copy.dto';
import { SyncRangeInstanceTemplateDto } from './dto/range-instance-template-sync.dto';
import { ApplyRangeInstanceDraftDto, LaunchRangeInstanceDto, PreviewRangeInstanceDraftDto } from './dto/range-instance.dto';
import { canAccessAllInstanceOwners, hasWorkspaceInstanceReadAll, instanceHistoryJobs, listAllReadableInstanceOwners } from './instance-list-owner';
import { assertPrivateInstanceUse, instanceListFilter, instanceListSource, instanceTeachingContexts, isTeachingRange, type InstanceListFilterInput } from './instance-list-source';
import { publicPowerControl } from './instance-power-types';
import type { OpenStackTargetAccessMode } from './openstack-types';
import { rangePackedImageArtifactSummaries } from './packed-image-diagnostic';
import { PlatformPortMappingService, type PlatformAccessEntry } from './platform-port-mapping.service';
import { publicDnsVerification } from './range-dns-types';
import { buildRangeChangeApproval, expectedRangeChangeSummary, rangeDraftSourceDigest } from './range-draft-change-policy';
import { assertExistingHostBootstrapUnchanged } from './range-host-bootstrap-policy';
export { assertExistingHostBootstrapUnchanged } from './range-host-bootstrap-policy';
import { validateRangeInstanceDraftPayload } from './range-instance-draft.validation';
import {
  executeTeachingRangeDraft,
  isRangeInstanceHistoryStatus,
  normalizeJsonRecord,
  readDraftViewport,
  readOpenStackRangePortAccess,
  readPublicEntryProtocols,
  resolveApplyTemplateModulePath,
  resolveDraftCompilationMetadata,
  resolveFrozenSourceTopologySpec,
  resolveRangeNodeFacts,
  resolveRangeRuntimeCredentials,
  toRangeInstanceListItem,
  topologyHasDnatEntries,
} from './range-instance-helpers';
import { buildRangeRecoverySummary } from './range-instance-recovery';
import { rangeLaunchBatches } from './range-launch-batches';
import { RangeNetworkDiagnosticsService } from './range-network-diagnostics.service';
import { RangeTemplatesService } from './range-templates.service';
import { SystemConfigService, type SystemCloudAccountContext } from './system-config.service';
import { resolveTemplateImageOsHints } from './template-image-os-hints';

type AuthenticatedUser = Pick<SessionUserProfile, 'id' | 'role' | 'rbacMode' | 'isPlatformManager' | 'permissions' | 'cloudWorkspaceId'>;
type LaunchTemplate = Pick<RangeTemplateRecord, 'id' | 'name' | 'slug' | 'cloudProvider'>
  & Partial<Pick<RangeTemplateRecord, 'topologyGraph' | 'topologySpec' | 'scenarioTemplateSpec' | 'compiledProvisionSpec' | 'compiledSpec'>>;
type TeachingRangeLaunch = { learnerId?: string; attemptId: string; paperItemId: string; requestId: string };

function resolveActorId(actor?: AuthenticatedUser | string): string {
  return typeof actor === 'string' ? actor : actor?.id ?? 'admin';
}

function hasCompleteDraft(instance: RangeInstanceRecord): boolean {
  return Boolean(instance.draftTopologyGraph && instance.draftTopologySpec && instance.draftScenarioTemplateSpec && instance.draftCompiledProvisionSpec);
}

function draftPayloadOf(instance: RangeInstanceRecord) {
  return {
    draftTopologyGraph: normalizeJsonRecord(instance.draftTopologyGraph!),
    draftTopologySpec: normalizeJsonRecord(instance.draftTopologySpec!),
    draftScenarioTemplateSpec: normalizeJsonRecord(instance.draftScenarioTemplateSpec!),
    draftCompiledProvisionSpec: normalizeJsonRecord(instance.draftCompiledProvisionSpec!),
  };
}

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
    const matchingInstances = accessibleInstances.filter((instance) =>
      matchesCreatorFilter(instance, filter.creatorUserId) && (!filter.id || instance.id === filter.id)
      && (filter.source === 'all' || instanceListSource(instance) === filter.source)
      && isRangeInstanceHistoryStatus(instance.status) === (view === 'history'));
    const missingNames = [...new Set(matchingInstances.flatMap((row) => (row.templateId && !row.templateNameSnapshot?.trim() ? [row.templateId] : [])))];
    const openStackRangeIds = matchingInstances.filter((row) => row.cloudProvider === 'openstack').map((row) => row.id);
    const currentWorkspaceId = getCurrentCloudWorkspaceId() ?? null;
    const [templates, receipts, contexts, jobs, openStackPortState] = await Promise.all([
      missingNames.length ? this.prisma.rangeTemplate.findMany({ where: { id: { in: missingNames } }, select: { id: true, name: true, slug: true } }) : [],
      listRangeLaunchReceiptsQuery(this.prisma, accessibleInstances.map((row) => row.id)),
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
    const templateNameById = new Map(templates.map((t) => [t.id, t.name?.trim() || t.slug]));
    const batches = rangeLaunchBatches(accessibleInstances, receipts);
    const visibleBatchCounts = new Map<string, number>();
    for (const instance of matchingInstances) {
      const batch = batches.get(instance.id);
      if (batch) visibleBatchCounts.set(batch.id, (visibleBatchCounts.get(batch.id) ?? 0) + 1);
    }
    const filteredContext = Boolean(filter.creatorUserId || filter.id || filter.source !== 'all');
    return attachCreatedByUsernames(
      this.prisma,
      matchingInstances.map((instance) => {
        const batch = batches.get(instance.id);
        // A filtered row must not retain a batch action that could affect hidden members.
        const completeBatch = batch && (!filteredContext || visibleBatchCounts.get(batch.id) === batch.quantity);
        const teaching = isTeachingRange(instance);
        const readOnly = Boolean(currentUser && !isManager && (instance.ownerUserId !== currentUser.id || teaching));
        const row = toRangeInstanceListItem(instance, templateNameById);
        const isOpenStack = instance.cloudProvider === 'openstack';
        const targetAccessMode: OpenStackTargetAccessMode = isOpenStack && openStackPortState ? openStackPortState.targetAccessMode : 'direct_fip';
        const platformPortMappings: PlatformAccessEntry[] = !readOnly && isOpenStack && openStackPortState ? openStackPortState.grouped.get(instance.id) ?? [] : [];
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
    const instance = await this.requireInstance(id);
    const readAllAllowed = hasWorkspaceInstanceReadAll(currentUser, 'range');
    const isManager = canAccessAllInstanceOwners(currentUser);
    if (currentUser && !isManager && (instance.ownerUserId !== currentUser.id || instanceListSource(instance) !== 'private') && instance.instanceMode === 'range' && readAllAllowed) {
      const contexts = await instanceTeachingContexts(this.prisma, [instance], true);
      return {
        ...(await this.withCreatorUsername(toRangeInstanceListItem(instance, new Map()))),
        powerControl: null, dnatPublicIp: null, errorSummary: null,
        source: instanceListSource(instance), teachingContext: contexts.get(instance.id) ?? null, readOnly: true as const,
      };
    }
    if (currentUser) this.assertInstanceOwnerOrAdmin(instance, currentUser);

    const hydrated = await this.attachRecoverySummary(instance);
    let networkDiagnostics: Awaited<ReturnType<RangeNetworkDiagnosticsService['get']>> | undefined;
    if (options?.includeNetworkDiagnostics) {
      if (!currentUser) throw new ForbiddenException('Authenticated range owner or administrator required');
      if (!this.rangeNetworkDiagnosticsService) throw new ServiceUnavailableException('Network diagnostics are not configured');
      networkDiagnostics = await this.rangeNetworkDiagnosticsService.get(hydrated, currentUser);
    }
    const nodeFacts = networkDiagnostics
      ? { nodeStatuses: Object.fromEntries(networkDiagnostics.instances.map((h) => [h.nodeId, h.status])), nodeBillingTags: null }
      : await resolveRangeNodeFacts(this.systemConfigService, hydrated);
    const sourceTemplateRevision = await this.resolveSourceTemplateRevision(hydrated);
    const packedImageArtifacts = await rangePackedImageArtifactSummaries(instance, this.prisma);

    const { teachingAttemptId, teachingPaperItemId, ...detail } = hydrated;
    const contexts = await instanceTeachingContexts(this.prisma, [instance], isManager || readAllAllowed);
    const source = instanceListSource({ teachingAttemptId, teachingPaperItemId });
    const canReadCredentials = source === 'private' && (currentUser?.rbacMode !== 'enforce' || isManager || !!currentUser.permissions?.includes('range.credentials.read'));
    const openStackPortAccess = await readOpenStackRangePortAccess(this.portMappings, instance, canReadCredentials);
    return {
      ...(await this.withCreatorUsername(detail)),
      runtimeCredentials: canReadCredentials ? detail.runtimeCredentials : null,
      accessEntry: canReadCredentials ? detail.accessEntry : null,
      ...(openStackPortAccess ?? {}),
      source, teachingContext: contexts.get(instance.id) ?? null,
      powerControl: publicPowerControl(hydrated.powerControl),
      resourceSummary: hydrated.resourceSummary ? { ...hydrated.resourceSummary, dnsVerification: undefined } : hydrated.resourceSummary,
      dnsVerification: publicDnsVerification(hydrated.resourceSummary?.dnsVerification),
      ...nodeFacts, sourceTemplateRevision, packedImageArtifacts, packSourceSnapshots: [] as unknown[],
      ...(networkDiagnostics ? { networkDiagnostics } : {}),
      runtimeTopologySpec: ((await this.prisma.provisionJob.findMany({ where: { rangeInstanceId: id }, orderBy: { createdAt: 'desc' } })) as unknown as ProvisionJobRecord[])
        .find((job) => job.rangeInstanceId === id && job.status === 'succeeded' && job.topologySnapshot && ['create', 'retry', 'update'].includes(job.jobType))
        ?.topologySnapshot?.topologySpec ?? null,
    };
  }

  async getAccessById(id: string, currentUser?: AuthenticatedUser) {
    const instance = await this.requireInstance(id, currentUser);
    assertPrivateInstanceUse(instance, '从通用入口读取凭据');
    const openStackPortAccess = await readOpenStackRangePortAccess(this.portMappings, instance, true);
    return { id: instance.id, runtimeCredentials: instance.runtimeCredentials ?? null, accessEntry: instance.accessEntry ?? null, ...(openStackPortAccess ?? {}) };
  }

  async prepareLaunchConfirmation(input: LaunchRangeInstanceDto, currentUser?: AuthenticatedUser) {
    const template = await this.requireTemplate(input.templateId);
    const sourceTemplateVersion = await this.rangeTemplatesService.resolveTemplateConsumptionVersion(template, currentUser, input.usePublishedVersion);
    if (!sourceTemplateVersion) throw new ConflictException('Range template does not have an active template version');
    const templateName = template.name?.trim() || template.slug;
    return {
      targetId: template.id,
      targetSnapshot: {
        templateId: template.id,
        templateName,
        templateRevision: template.revision,
        sourceTemplateVersionId: sourceTemplateVersion.id,
        rangeName: input.name,
        expiresAt: input.expiresAt,
      },
      summary: { targetName: input.name, templateName, destructive: false },
    };
  }

  prepareDestroyConfirmation(id: string, currentUser?: AuthenticatedUser) {
    return this.prepareActionConfirmation(id, 'destroy', currentUser, true);
  }

  async prepareActionConfirmation(id: string, action: string, currentUser?: AuthenticatedUser, destructive = false, details: Record<string, unknown> = {}) {
    const instance = await this.requireInstance(id, currentUser);
    return {
      targetId: instance.id,
      targetSnapshot: { status: instance.status, name: instance.name, action, ...details },
      summary: { targetName: instance.name || instance.id, action, destructive },
    };
  }

  async create(input: CreateRangeInstanceInput, currentUser?: AuthenticatedUser) {
    if (!input.templateId) throw new ConflictException('Range instance requires a template id');
    const template = await this.requireTemplate(input.templateId);
    const sourceTemplateVersion = await this.rangeTemplatesService.resolveTemplateConsumptionVersion(template, currentUser);
    if (!sourceTemplateVersion) throw new ConflictException('Range template does not have an active template version');
    const instance = await this.adminTx.createRangeInstance({
      ...input, createdBy: currentUser?.id ?? input.createdBy, creatorUserId: currentUser?.id ?? null,
      ownerUserId: currentUser?.id ?? input.ownerUserId, sourceTemplateVersionId: sourceTemplateVersion.id,
      templateNameSnapshot: template.name, templateSlugSnapshot: template.slug,
      templateVersionSnapshot: sourceTemplateVersion.version, templateModulePathSnapshot: sourceTemplateVersion.modulePathOrRef,
    });
    return this.withCreatorUsername(instance);
  }

  async launch(input: LaunchRangeInstanceDto, currentUser?: AuthenticatedUser) {
    this.assertFutureInstanceExpiration(input.expiresAt);
    const template = await this.requireTemplate(input.templateId);
    this.assertRangeProvisioningEnabled(template.cloudProvider);
    try { assertPlatformExpirationSupportsCloudDeadline(template.cloudProvider, input.expiresAt); }
    catch (error) { throw new ConflictException(error instanceof Error ? error.message : '云端截止时间不可用。'); }
    const sourceTemplateVersion = await this.rangeTemplatesService.resolveTemplateConsumptionVersion(template, currentUser, input.usePublishedVersion);
    const allowTemplateFallback = !input.usePublishedVersion && !(currentUser && template.ownerUserId !== currentUser.id);
    if (!sourceTemplateVersion) throw new ConflictException('Range template does not have an active template version');
    const material = await this.rangeLaunchMaterial(input, template, sourceTemplateVersion, null, { allowTemplateFallback, currentUser });
    const instance = await this.adminTx.createRangeInstance(material.instance, { ...material.initialJob, expectedTemplateRevision: template.revision }).catch((error) => {
      if (error instanceof TemplateRevisionConflictError) throw new ConflictException('Range template changed before launch; refresh and confirm again');
      throw error;
    });
    return this.withCreatorUsername({ ...instance, recoverySummary: null, sourceTemplateRevision: template.revision });
  }

  async preparePublishedTeachingLaunch(
    input: Pick<LaunchRangeInstanceDto, 'name' | 'expiresAt'>,
    actorId: string,
    source: TeachingTemplateSource,
    sourceVersion: RangeTemplateVersionRecord,
    teaching: TeachingRangeLaunch,
  ) {
    this.assertFutureInstanceExpiration(input.expiresAt);
    this.assertRangeProvisioningEnabled(source.provider);
    assertPlatformExpirationSupportsCloudDeadline(source.provider, input.expiresAt);
    const account = await this.systemConfigService.getExecutionAccountContext({ cloudAccountContextId: source.cloudAccountContextId });
    if (!account.accountUidResolved || account.provider !== source.provider || account.accountUid !== source.cloudAccountUid
      || account.cloudAccountContextId !== source.cloudAccountContextId || account.defaultRegion !== source.regionId || account.defaultZoneId !== source.zoneId
      || sourceVersion.id !== source.versionId || sourceVersion.templateId !== source.templateId) {
      throw new ConflictException('原题目编排来源已变化。');
    }
    const template = await getRangeTemplateByIdQuery(this.prisma, source.templateId);
    if (!template) throw new ConflictException('原题目编排来源已变化。');
    return this.rangeLaunchMaterial(
      input, { id: source.templateId, name: source.name, slug: template.slug, cloudProvider: source.provider },
      sourceVersion, account, { allowTemplateFallback: false, actorId, teaching },
    );
  }

  private async rangeLaunchMaterial(
    input: Pick<LaunchRangeInstanceDto, 'name' | 'expiresAt'>,
    template: LaunchTemplate,
    sourceTemplateVersion: RangeTemplateVersionRecord,
    account: SystemCloudAccountContext | null,
    options: { allowTemplateFallback: boolean; currentUser?: AuthenticatedUser; actorId?: string; teaching?: TeachingRangeLaunch },
  ) {
    const { allowTemplateFallback, currentUser, actorId = currentUser?.id, teaching } = options;
    const sourceTopologyGraph = sourceTemplateVersion.topologyGraph ?? (allowTemplateFallback ? template.topologyGraph : null) ?? undefined;
    const sourceTopologySpec = sourceTemplateVersion.topologySpec ?? (allowTemplateFallback ? template.topologySpec : null) ?? null;
    const runtimeScenarioTemplateSpec = sourceTemplateVersion.scenarioTemplateSpec ?? (allowTemplateFallback ? template.scenarioTemplateSpec : null) ?? null;
    const runtimeCompiledProvisionSpec = sourceTemplateVersion.compiledProvisionSpec ?? (allowTemplateFallback ? template.compiledProvisionSpec : null) ?? null;
    const sourceCompiledSpec = sourceTemplateVersion.compiledSpec ?? (allowTemplateFallback ? template.compiledSpec : null) ?? null;

    if (!teaching) {
      const imageRegion = await this.rangeTemplatesService.assertTemplateEcsImageSelections(
        {
          topologyGraph: sourceTopologyGraph,
          topologySpec: sourceTopologySpec,
          scenarioTemplateSpec: runtimeScenarioTemplateSpec,
          compiledProvisionSpec: runtimeCompiledProvisionSpec,
          compiledSpec: sourceCompiledSpec,
        },
        currentUser,
      );
      const frozen = readRecord(runtimeScenarioTemplateSpec?.topology);
      const specRegion = readOptionalString(frozen?.defaultRegion) ?? null;
      if (imageRegion && specRegion && imageRegion !== specRegion) throw new ConflictException('模板记录的区域与所选镜像不一致，请重新保存模板后开通。');
      const scope = getCurrentCloudWorkspaceScope();
      if (scope && !('system' in scope)) {
        account = await this.systemConfigService.getExecutionAccountContext({ regionId: imageRegion ?? specRegion ?? undefined });
        if (account.provider !== template.cloudProvider || (account.provider !== 'openstack' && frozen?.defaultZoneId && frozen.defaultZoneId !== account.defaultZoneId)) {
          throw new ConflictException('模板记录的云厂商或可用区与镜像执行配置不一致，请核对模板。');
        }
      }
    }
    if (template.cloudProvider === 'openstack' && account?.providerConfig
      && topologyHasDnatEntries({ compiledProvisionSpec: runtimeCompiledProvisionSpec, compiledSpec: sourceCompiledSpec, topologyGraph: sourceTopologyGraph })) {
      const supported = await createOpenStackClientForProvisioning(account).hasExtension('floating-ip-port-forwarding', account.defaultRegion);
      if (!supported) {
        throw new ConflictException('当前 OpenStack Neutron 环境未启用 floating-ip-port-forwarding 扩展，无法开通含共享 EIP DNAT 规则的靶场。请改用直绑 Floating IP 或开启 Neutron 端口转发扩展。');
      }
    }
    const runtimeCredentials = await resolveRangeRuntimeCredentials(this.prisma, runtimeScenarioTemplateSpec);
    const triggeredBy = actorId ?? 'admin';
    const instance: CreateRangeInstanceInput = {
      name: input.name, createdBy: triggeredBy, creatorUserId: actorId ?? null, ownerUserId: teaching?.learnerId ?? actorId ?? null,
      ...(teaching ? { teachingAttemptId: teaching.attemptId, teachingPaperItemId: teaching.paperItemId } : {}),
      instanceMode: 'range', cloudProvider: template.cloudProvider, templateId: template.id,
      sourceTemplateVersionId: sourceTemplateVersion.id, templateNameSnapshot: template.name, templateSlugSnapshot: template.slug,
      templateVersionSnapshot: sourceTemplateVersion.version, templateModulePathSnapshot: sourceTemplateVersion.modulePathOrRef,
      runtimeTopologyGraph: sourceTopologyGraph ?? null, runtimeScenarioTemplateSpec, runtimeCompiledProvisionSpec, runtimeCredentials,
      ...(account ? { resourceSummary: { mode: 'opentofu' as const, creationAttempted: false, executionContext: {
        provider: account.provider, cloudAccountContextId: account.cloudAccountContextId!, cloudAccountUid: account.accountUid!,
        regionId: account.defaultRegion, zoneId: account.defaultZoneId,
      } } } : {}),
      status: 'pending_create', expiresAt: input.expiresAt,
    };
    const topologySnapshot: ProvisionJobTopologySnapshot = {
      operation: 'create', draftRevision: 0, templateModulePath: sourceTemplateVersion.modulePathOrRef,
      ...(teaching ? { teachingRangeLaunchRequestId: teaching.requestId } : {}),
      topologyGraph: normalizeJsonRecord(sourceTopologyGraph ?? {}), topologySpec: normalizeJsonRecord(sourceTopologySpec ?? {}),
      scenarioTemplateSpec: normalizeJsonRecord(runtimeScenarioTemplateSpec ?? {}),
      compiledProvisionSpec: normalizeJsonRecord(runtimeCompiledProvisionSpec ?? {}),
      compiledSpec: normalizeJsonRecord(sourceCompiledSpec ?? {}), runtimeCredentials,
    };
    return { instance, initialJob: { triggeredBy, topologySnapshot } };
  }

  teachingDraft(
    actor: AuthenticatedUser, workspaceId: string | undefined, id: string,
    action: 'read' | 'save' | 'discard' | 'preview' | 'apply' | 'copy' | 'sync',
    body: { expectedDraftRevision?: number; graph?: Record<string, unknown>; previewToken?: string; expectedTemplateRevision?: number; name?: string; requestId?: string } = {},
  ) {
    return executeTeachingRangeDraft(
      {
        prisma: this.prisma, adminTx: this.adminTx, rangeTemplatesService: this.rangeTemplatesService, teachingAccess: this.teachingAccess,
        assertNewDraftHostImages: (instance, graph, user) => this.assertNewDraftHostImages(instance, graph, user),
        previewDraft: (instanceId, input, user, teaching) => this.previewDraft(instanceId, input, user, teaching),
        applyDraft: (instanceId, input, user, teaching) => this.applyDraft(instanceId, input, user, teaching),
      },
      actor, workspaceId, id, action, body,
    );
  }

  async saveDraft(id: string, input: SaveRangeInstanceDraftDto, currentUser?: AuthenticatedUser) {
    const instance = await this.requireInstance(id, currentUser);
    if (instance.status !== 'running') throw new ConflictException('Only running instances can save draft changes');
    const metadata = await this.resolveDraftCompilationMetadata(instance, readPublicEntryProtocols(input.draftTopologySpec));
    const compiled = await this.validateDraftPayloadWithImageOs(input, metadata, instance.draftTopologyGraph ?? instance.runtimeTopologyGraph);
    await this.assertNewDraftHostImages(instance, compiled.topologyGraph, currentUser);
    const viewport = readDraftViewport(input.draftTopologyGraph);
    const updated = await this.adminTx.saveRangeInstanceDraft(id, input.expectedDraftRevision, {
      draftTopologyGraph: normalizeJsonRecord({ ...compiled.topologyGraph, ...(viewport ? { viewport } : {}) }),
      draftTopologySpec: normalizeJsonRecord(compiled.topologySpec),
      draftScenarioTemplateSpec: normalizeJsonRecord(compiled.scenarioTemplateSpec),
      draftCompiledProvisionSpec: normalizeJsonRecord(compiled.compiledProvisionSpec),
      draftUpdatedBy: currentUser?.id ?? null, draftUpdatedAt: new Date(),
    });
    if (!updated) throw new ConflictException('Range instance draft has changed; refresh before saving again');
    return this.withCreatorUsername(await this.withSourceTemplateRevision(await this.attachRecoverySummary(updated)));
  }

  async discardDraft(id: string, currentUser?: AuthenticatedUser, expectedDraftRevision?: number) {
    const instance = await this.requireInstance(id, currentUser);
    if (instance.status !== 'running') throw new ConflictException('Only running instances can discard draft changes');
    if (expectedDraftRevision !== undefined && expectedDraftRevision !== (instance.draftRevision ?? 0)) {
      throw new ConflictException('Range instance draft has changed; refresh before discarding it');
    }
    const updated = await this.adminTx.discardRangeInstanceDraft(id, expectedDraftRevision ?? instance.draftRevision ?? 0);
    if (!updated) throw new ConflictException('Range instance draft has changed; refresh before discarding it');
    return this.withCreatorUsername(await this.attachRecoverySummary(updated));
  }

  async previewDraft(id: string, input: PreviewRangeInstanceDraftDto, currentUser: AuthenticatedUser, teaching?: TeachingMaintenanceTarget) {
    const instance = await this.requireInstance(id, teaching ? undefined : currentUser);
    if (instance.instanceMode !== 'range' || instance.status !== 'running' || instance.draftRevision !== input.expectedDraftRevision || !hasCompleteDraft(instance)) {
      throw new ConflictException('请先保存当前变更；实例状态或草稿版本已变化。');
    }
    const jobs = await this.prisma.provisionJob.findMany({
      where: { rangeInstanceId: instance.id },
      orderBy: { createdAt: 'desc' },
    });
    const pending = jobs.some((job) => ['pending', 'running'].includes(job.status));
    if (pending) throw new ConflictException('实例存在未完成任务，请等待完成后重新预览。');
    const metadata = await this.resolveDraftCompilationMetadata(instance, readPublicEntryProtocols(instance.draftTopologySpec));
    const compiled = await this.validateDraftPayloadWithImageOs(draftPayloadOf(instance), metadata);
    const viewport = readDraftViewport(instance.draftTopologyGraph!);
    const snapshot: ProvisionJobTopologySnapshot = {
      operation: 'update', draftRevision: input.expectedDraftRevision,
      topologyGraph: { ...compiled.topologyGraph, ...(viewport ? { viewport } : {}) },
      topologySpec: compiled.topologySpec, scenarioTemplateSpec: compiled.scenarioTemplateSpec,
      compiledProvisionSpec: compiled.compiledProvisionSpec, compiledSpec: compiled.compiledSpec,
      templateModulePath: await resolveApplyTemplateModulePath(this.prisma, instance),
    };
    const approval = buildRangeChangeApproval(instance, snapshot);
    await this.assertNewDraftHostImages(instance, snapshot.topologyGraph, currentUser);
    const workspaceId = getCurrentCloudWorkspaceId() ?? instance.cloudWorkspaceId ?? 'legacy-unbound';
    const sourceDigest = rangeDraftSourceDigest(instance, currentUser.id, workspaceId);
    const expiresAt = new Date(Date.now() + 5 * 60_000);
    const preview = await createOperationConfirmationQuery(this.prisma, {
      cloudWorkspaceId: workspaceId, actorUserId: currentUser.id, oauthClientId: 'range-preview',
      toolName: 'range_instance_topology_preview', argumentsHash: sourceDigest,
      targetSnapshot: { rangeInstanceId: instance.id, sourceDigest, changeApproval: approval },
      idempotencyKey: randomUUID(), expiresAt,
    });
    return { ...expectedRangeChangeSummary(instance, snapshot, approval), previewToken: preview.id, expiresAt: expiresAt.toISOString(), sourceDigest };
  }

  private resolveDraftCompilationMetadata(
    instance: RangeInstanceRecord,
    publicEntryProtocols?: Parameters<typeof resolveDraftCompilationMetadata>[2],
  ) {
    return resolveDraftCompilationMetadata(this.prisma, instance, publicEntryProtocols);
  }

  private async assertNewDraftHostImages(instance: RangeInstanceRecord, graph: Record<string, unknown>, currentUser?: AuthenticatedUser) {
    const current = new Set((Array.isArray(instance.runtimeTopologyGraph?.nodes) ? instance.runtimeTopologyGraph.nodes : [])
      .filter((node: any) => node.kind === 'ecs').map((node: any) => node.id));
    const added = (Array.isArray(graph.nodes) ? graph.nodes : []).filter((node: any) => node.kind === 'ecs' && !current.has(node.id));
    if (added.some((node: any) => Object.hasOwn(instance.resourceSummary?.cloudReleaseDeadlines ?? {}, node.id))) {
      throw new BadRequestException('新增主机不能复用历史主机标识，请使用新的节点 ID。');
    }
    const region = instance.resourceSummary?.executionContext?.regionId ?? readOptionalString(readRecord(instance.runtimeScenarioTemplateSpec?.topology)?.defaultRegion) ?? null;
    await this.rangeTemplatesService.assertTopologyGraphEcsImageSelections({ nodes: added }, currentUser, undefined, { requiredRegion: region ?? undefined });
  }

  async applyDraft(
    id: string,
    input: ApplyRangeInstanceDraftDto,
    currentUserOrTriggeredBy?: AuthenticatedUser | string,
    teaching?: TeachingMaintenanceTarget,
  ) {
    const actorId = resolveActorId(currentUserOrTriggeredBy);
    const userArg = !teaching && typeof currentUserOrTriggeredBy === 'object' ? currentUserOrTriggeredBy : undefined;
    const instance = await this.requireInstance(id, userArg);

    if (!teaching && isTeachingRange(instance)) {
      if (!this.teachingAccess) throw new ForbiddenException('教学运维权限暂不可核验。');
      teaching = (await this.teachingAccess.check(actorId, requireCurrentCloudWorkspaceId(), id, 'range', 'teaching.instance.topology_write')).scope;
    }
    this.assertRangeProvisioningEnabled(instance.cloudProvider);
    if (instance.status !== 'running') throw new ConflictException('Only running instances can apply draft changes');
    if (!hasCompleteDraft(instance)) throw new ConflictException('Range instance does not have a pending draft');
    if (instance.draftRevision !== input.expectedDraftRevision) throw new ConflictException('Range instance draft has changed; refresh before applying it');

    const draft = draftPayloadOf(instance);
    assertExistingHostBootstrapUnchanged(instance, draft.draftTopologyGraph);
    const metadata = await this.resolveDraftCompilationMetadata(instance, readPublicEntryProtocols(draft.draftTopologySpec));
    const compiled = await this.validateDraftPayloadWithImageOs(draft, metadata);
    const imageUser = typeof currentUserOrTriggeredBy === 'object'
      ? currentUserOrTriggeredBy
      : instance.ownerUserId ? await findVisiblePlatformUserById(this.prisma, instance.ownerUserId) : undefined;
    await this.assertNewDraftHostImages(instance, compiled.topologyGraph, imageUser ?? undefined);
    const runtimeCredentials = await resolveRangeRuntimeCredentials(this.prisma, compiled.scenarioTemplateSpec, instance.runtimeCredentials);
    const viewport = readDraftViewport(draft.draftTopologyGraph);
    const topologySnapshot: ProvisionJobTopologySnapshot = {
      operation: 'update', runtimeCredentials, ...(teaching ? { teachingMaintenance: teaching } : {}),
      draftRevision: input.expectedDraftRevision,
      topologyGraph: { ...compiled.topologyGraph, ...(viewport ? { viewport } : {}) },
      topologySpec: compiled.topologySpec, scenarioTemplateSpec: compiled.scenarioTemplateSpec,
      compiledProvisionSpec: compiled.compiledProvisionSpec, compiledSpec: compiled.compiledSpec,
      templateModulePath: await resolveApplyTemplateModulePath(this.prisma, instance),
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
      || preview.argumentsHash !== expectedSourceDigest || preview.consumedAt || preview.expiresAt.getTime() <= Date.now()) {
      throw new ConflictException('预览已失效或配置已变化，请重新预览后确认应用。');
    }

    let job;
    try {
      job = await this.adminTx.applyRangeInstanceDraft({
        rangeInstanceId: id, expectedDraftRevision: input.expectedDraftRevision,
        previewToken: input.previewToken, expectedSourceDigest,
        ...(teaching ? { verifyTeaching: this.teachingAccess!.guard(actorId, id, 'teaching.instance.topology_write', teaching) } : {}),
        triggeredBy: actorId, topologySnapshot,
      });
    } catch (error) {
      if (error instanceof RangeInstanceDraftRevisionConflictError) throw new ConflictException('Range instance draft has changed; refresh before applying it');
      throw error;
    }
    if (!job) throw new ConflictException('Range instance draft has changed; refresh before applying it');
    this.provisioningWorkerService.dispatch(job.id);
    return job;
  }

  async saveAsNewTemplate(id: string, input: SaveRangeInstanceAsTemplateDto, currentUser: AuthenticatedUser, idempotencyKey: string) {
    const workspaceId = requireCurrentCloudWorkspaceId();
    const scope = getCurrentCloudWorkspaceScope();
    if (!idempotencyKey?.trim() || idempotencyKey.length > 128) throw new BadRequestException('A stable idempotency key of at most 128 characters is required');
    const argumentsHash = createHash('sha256').update(JSON.stringify({
      workspaceId, rangeInstanceId: id, name: input.name, description: input.description ?? null, expectedDraftRevision: input.expectedDraftRevision,
    })).digest('base64url');
    const replay = await getIdempotentOperationQuery(this.prisma, currentUser.id, 'range_instance_save_as_template', idempotencyKey);
    if (replay) {
      if (replay.cloudWorkspaceId !== workspaceId || replay.argumentsHash !== argumentsHash || replay.status !== 'succeeded' || !replay.result) {
        throw new ConflictException('Template copy idempotency key is bound to another request');
      }
      return replay.result;
    }
    const instance = await this.requireInstance(id, currentUser);
    assertPrivateInstanceUse(instance, '另存为模板');
    const context = instance.resourceSummary?.executionContext;
    if (
      !scope ||
      'system' in scope ||
      scope.isReadOnly ||
      instance.cloudWorkspaceId !== workspaceId ||
      instance.cloudProvider !== scope.provider ||
      (context &&
        ((context.provider ?? instance.cloudProvider) !== scope.provider ||
          context.cloudAccountUid !== scope.accountUid ||
          (scope.cloudAccountContextId && context.cloudAccountContextId !== scope.cloudAccountContextId)))
    ) {
      throw new ConflictException('Template copy must use the original cloud workspace');
    }
    if (instance.instanceMode !== 'range' || instance.status !== 'running') throw new ConflictException('Only running orchestration instances can be saved as a template');
    if (instance.draftRevision !== input.expectedDraftRevision || !hasCompleteDraft(instance)) {
      throw new ConflictException('Saved draft has changed or is missing; save and refresh before copying');
    }
    const frozen = await this.resolveDraftCompilationMetadata(instance, readPublicEntryProtocols(instance.draftTopologySpec));
    const account = await this.systemConfigService.getExecutionAccountContext(context ? { cloudAccountContextId: context.cloudAccountContextId } : { regionId: frozen.defaultRegion });
    const originalRegion = context?.regionId ?? frozen.defaultRegion;
    const originalZone = context?.zoneId ?? frozen.defaultZoneId;
    if (
      !originalRegion ||
      (scope.provider !== 'openstack' && !originalZone) ||
      frozen.cloudProvider !== scope.provider ||
      account.provider !== scope.provider ||
      !account.accountUidResolved ||
      account.accountUid !== scope.accountUid ||
      account.defaultRegion !== originalRegion ||
      (account.defaultZoneId ?? '') !== (originalZone ?? '') ||
      (context && account.cloudAccountContextId !== context.cloudAccountContextId)
    ) {
      throw new ConflictException('当前云账号或地域配置已变化，请恢复实例原账号、地域和可用区后另存拓扑。');
    }
    const compiled = await this.validateDraftPayloadWithImageOs(draftPayloadOf(instance), frozen);
    const viewport = readDraftViewport(instance.draftTopologyGraph!);
    const template = await this.rangeTemplatesService.preparePrivateTemplateFromInstance(
      { name: input.name, description: input.description, topologyGraph: { ...compiled.topologyGraph, ...(viewport ? { viewport } : {}) } },
      { ...frozen, ...(context ? { defaultRegion: context.regionId, defaultZoneId: context.zoneId } : {}) },
      currentUser,
    );
    try {
      const created = await this.adminTx.createRangeTemplateFromInstance({
        rangeInstanceId: id, expectedDraftRevision: input.expectedDraftRevision,
        actorUserId: currentUser.id, isAdmin: canAccessAllInstanceOwners(currentUser),
        idempotencyKey, argumentsHash, operationId: randomUUID(), template,
      });
      if (!created) throw new ConflictException('Instance draft or ownership changed; refresh before copying');
      return created;
    } catch (error) {
      if (error instanceof RangeInstanceDraftRevisionConflictError) throw new ConflictException('Instance draft changed; refresh before copying');
      throw error;
    }
  }

  async syncTemplate(id: string, input: SyncRangeInstanceTemplateDto, currentUser?: AuthenticatedUser) {
    const instance = await this.requireInstance(id, currentUser);
    if (!instance.templateId) throw new ConflictException('Range instance does not reference an active template');
    const template = await this.requireTemplate(instance.templateId);
    if (instance.status !== 'running') throw new ConflictException('Only running instances can sync draft changes to the template');
    if (!hasCompleteDraft(instance)) throw new ConflictException('Range instance does not have a complete saved draft to sync');
    if (instance.draftRevision !== input.expectedDraftRevision) throw new ConflictException('Range instance draft has changed; refresh before syncing the template');
    if (template.revision !== input.expectedTemplateRevision) throw new ConflictException('Range template has changed; refresh before syncing the template');

    const compiled = await this.validateDraftPayloadWithImageOs(
      draftPayloadOf(instance),
      await this.resolveDraftCompilationMetadata(instance, readPublicEntryProtocols(instance.draftTopologySpec)),
    );
    const viewport = readDraftViewport(instance.draftTopologyGraph!);
    const topology = await this.rangeTemplatesService.prepareTopologySave(
      template.id,
      {
        expectedRevision: input.expectedTemplateRevision,
        topologySpec: compiled.topologySpec as RangeTemplateTopologySpec,
        topologyGraph: normalizeJsonRecord({ ...compiled.topologyGraph, ...(viewport ? { viewport } : {}) }),
        scenarioTemplateSpec: normalizeJsonRecord(compiled.scenarioTemplateSpec),
        compiledProvisionSpec: normalizeJsonRecord(compiled.compiledProvisionSpec),
        compiledSpec: normalizeJsonRecord(compiled.compiledSpec),
      },
      currentUser,
    );
    try {
      const synced = await this.adminTx.syncRangeInstanceDraftToTemplate({
        rangeInstanceId: id, expectedDraftRevision: input.expectedDraftRevision,
        expectedTemplateRevision: input.expectedTemplateRevision,
        topology: { ...topology, expectedRevision: input.expectedTemplateRevision },
      });
      if (!synced) throw new ConflictException('Range instance draft or template has changed; refresh before syncing the template');
    } catch (error) {
      if (error instanceof RangeInstanceDraftRevisionConflictError || (error instanceof Error && error.message === 'TEMPLATE_REVISION_CONFLICT')) {
        throw new ConflictException('Range instance draft or template has changed; refresh before syncing the template');
      }
      throw error;
    }
    return this.rangeTemplatesService.getById(template.id, currentUser);
  }

  async triggerCreate(id: string, currentUserOrTriggeredBy?: AuthenticatedUser | string) {
    const actorId = resolveActorId(currentUserOrTriggeredBy);
    const userArg = typeof currentUserOrTriggeredBy === 'object' ? currentUserOrTriggeredBy : undefined;
    const job = await this.cidrPoolService.serialize(async () => {
      const instance = await this.requireInstance(id, userArg);
      this.assertRangeProvisioningEnabled(instance.cloudProvider);
      this.assertFutureInstanceExpiration(instance.expiresAt);
      if (!instance.templateId) throw new ConflictException('Range instance no longer references an active template');
      const template = await this.requireTemplate(instance.templateId);
      const sourceTemplateVersion = instance.sourceTemplateVersionId
        ? ((await this.prisma.rangeTemplateVersion.findUnique({ where: { id: instance.sourceTemplateVersionId } })) as unknown as RangeTemplateVersionRecord | null)
        : template.currentDraftVersion ?? template.currentPublishedVersion;
      if (instance.sourceTemplateVersionId && !sourceTemplateVersion) throw new ConflictException('Range instance source template version not found');
      if (!['draft', 'create_failed', 'destroyed'].includes(instance.status)) throw new ConflictException('Range instance cannot start a create job from the current status');

      const cidrPool = this.cidrPoolService.getPool();
      const topologySnapshot = await this.resolveCreateSnapshot(instance, template, sourceTemplateVersion);
      const effectiveTopologySpec = topologySnapshot.topologySpec as RangeTemplateTopologySpec;
      const imageValidationUser = userArg ?? (instance.ownerUserId ? await findVisiblePlatformUserById(this.prisma, instance.ownerUserId) : undefined);
      await this.rangeTemplatesService.assertTemplateEcsImageSelections({ ...topologySnapshot, topologySpec: effectiveTopologySpec }, imageValidationUser ?? undefined);

      let allocatedCidr = instance.allocatedCidr ?? effectiveTopologySpec?.vpcCidr ?? null;
      if (!allocatedCidr && cidrPool.length > 0) {
        const occupiedCidrs = (await this.prisma.rangeInstance.findMany({ orderBy: { createdAt: 'desc' } }))
          .filter((item) => item.id !== instance.id && item.status !== 'destroyed')
          .map((item) => item.allocatedCidr)
          .filter((v): v is string => Boolean(v));
        allocatedCidr = this.cidrPoolService.allocate(cidrPool, occupiedCidrs);
      }

      const nextJob = await this.adminTx.queueRangeInstanceJob({
        rangeInstanceId: instance.id, jobType: 'create', triggeredBy: actorId, topologySnapshot,
        retryCount: instance.status === 'draft' ? 0 : 1,
        expectedStatus: instance.status, expectedOwnerUserId: instance.ownerUserId, nextStatus: 'pending_create', allocatedCidr,
      });
      if (!nextJob) throw new ConflictException('Range instance has an active operation or its state has changed');
      return nextJob;
    });

    this.provisioningWorkerService.dispatch(job.id);
    return job;
  }

  async triggerDestroy(id: string, currentUserOrTriggeredBy?: AuthenticatedUser | string, intakeOperation?: CreateIdempotentOperationInput) {
    const actorId = resolveActorId(currentUserOrTriggeredBy);
    const instance = await this.requireInstance(id, typeof currentUserOrTriggeredBy === 'object' ? currentUserOrTriggeredBy : undefined);
    if (!['running', 'create_failed', 'destroy_failed'].includes(instance.status)) {
      throw new ConflictException('Range instance cannot start a destroy job from the current status');
    }
    const job = await this.adminTx.queueRangeInstanceJob({
      rangeInstanceId: instance.id, jobType: 'destroy', triggeredBy: actorId,
      expectedStatus: instance.status, expectedOwnerUserId: instance.ownerUserId, nextStatus: 'pending_destroy', intakeOperation,
    });
    if (!job) throw new ConflictException('Range instance has an active operation or its state has changed');
    this.provisioningWorkerService.dispatch(job.id);
    return job;
  }

  async triggerRetry(id: string, currentUserOrTriggeredBy?: AuthenticatedUser | string, intakeOperation?: CreateIdempotentOperationInput) {
    const actorId = resolveActorId(currentUserOrTriggeredBy);
    const userArg = typeof currentUserOrTriggeredBy === 'object' ? currentUserOrTriggeredBy : undefined;
    const instance = await this.requireInstance(id, userArg);
    if (!instance.templateId && instance.status !== 'destroy_failed') throw new ConflictException('Range instance no longer references an active template');
    if (!['create_failed', 'destroy_failed'].includes(instance.status)) throw new ConflictException('Range instance cannot start a retry job from the current status');

    let topologySnapshot: ProvisionJobTopologySnapshot | undefined;
    if (instance.status === 'create_failed') {
      this.assertRangeProvisioningEnabled(instance.cloudProvider);
      this.assertFutureInstanceExpiration(instance.expiresAt);
      if (isTeachingRange(instance)) {
        if (!this.teachingClosures || !instance.lastJobId || !instance.cloudWorkspaceId) {
          throw new ConflictException('原作答环境的创建失败记录无法核验。');
        }
        topologySnapshot = await this.teachingClosures.prepareRangeCreateRetry(instance.id, instance.cloudWorkspaceId, instance.lastJobId, actorId);
      } else {
        const template = await this.requireTemplate(instance.templateId!);
        const sourceTemplateVersion = instance.sourceTemplateVersionId
          ? ((await this.prisma.rangeTemplateVersion.findUnique({ where: { id: instance.sourceTemplateVersionId } })) as unknown as RangeTemplateVersionRecord | null)
          : template.currentDraftVersion ?? template.currentPublishedVersion;
        const imageValidationUser = userArg ?? (instance.ownerUserId ? await findVisiblePlatformUserById(this.prisma, instance.ownerUserId) : undefined);
        topologySnapshot = await this.resolveCreateSnapshot(instance, template, sourceTemplateVersion);
        await this.rangeTemplatesService.assertTemplateEcsImageSelections(
          { ...topologySnapshot, topologySpec: topologySnapshot.topologySpec as RangeTemplateTopologySpec },
          imageValidationUser ?? undefined,
        );
      }
    }

    const previousJob = instance.lastJobId
      ? ((await this.prisma.provisionJob.findUnique({ where: { id: instance.lastJobId } })) as unknown as ProvisionJobRecord | null)
      : null;
    const pendingStatus = instance.status === 'create_failed' ? 'pending_create' : 'pending_destroy';
    if (pendingStatus === 'pending_destroy') {
      topologySnapshot = {
        operation: 'destroy', draftRevision: 0, topologyGraph: {}, topologySpec: {},
        scenarioTemplateSpec: {}, compiledProvisionSpec: {}, compiledSpec: {}, templateModulePath: instance.templateModulePathSnapshot ?? '',
      };
    }

    const job = await this.adminTx.queueRangeInstanceJob({
      rangeInstanceId: instance.id, jobType: 'retry', triggeredBy: actorId, retryCount: (previousJob?.retryCount ?? 0) + 1,
      topologySnapshot, expectedStatus: instance.status, expectedOwnerUserId: instance.ownerUserId, nextStatus: pendingStatus,
      ...(topologySnapshot?.teachingRangeRetryOfJobId ? { expectedUpdatedAt: instance.updatedAt } : {}), intakeOperation,
    });
    if (!job) throw new ConflictException('Range instance has an active operation or its state has changed');
    this.provisioningWorkerService.dispatch(job.id);
    return job;
  }

  async getRecordedRecoveryJob(id: string, jobId: string, currentUser: AuthenticatedUser) {
    await this.requireInstance(id, currentUser);
    const job = (await this.prisma.provisionJob.findUnique({ where: { id: jobId } })) as unknown as ProvisionJobRecord | null;
    if (!job || job.rangeInstanceId !== id) throw new ConflictException('恢复作业记录无法核验，请继续查询原请求。');
    return job;
  }

  private async requireInstance(id: string, currentUser?: AuthenticatedUser): Promise<RangeInstanceRecord> {
    const instance = (await this.prisma.rangeInstance.findUnique({ where: { id } })) as unknown as RangeInstanceRecord | null;
    if (!instance) throw new NotFoundException('Range instance not found');
    if (currentUser) this.assertInstanceOwnerOrAdmin(instance, currentUser);
    return instance;
  }

  private async requireTemplate(templateId: string): Promise<RangeTemplateRecord> {
    const template = await getRangeTemplateByIdQuery(this.prisma, templateId);
    if (!template) throw new NotFoundException('Range template not found');
    return template;
  }

  private assertRangeProvisioningEnabled(provider: RangeInstanceRecord['cloudProvider']) {
    if (!['alibaba_cloud', 'openstack'].includes(provider)) throw new ConflictException('当前云厂商的编排开通已停用。');
  }

  private assertFutureInstanceExpiration(expiresAt: string | Date | null | undefined) {
    const expiration = expiresAt instanceof Date ? expiresAt : expiresAt ? new Date(expiresAt) : null;
    if (!expiration || !Number.isFinite(expiration.getTime()) || expiration <= new Date()) {
      throw new ConflictException('创建靶场实例前必须设置未来的到期时间。');
    }
  }

  private async resolveCreateSnapshot(
    instance: RangeInstanceRecord,
    template: RangeTemplateRecord,
    version: RangeTemplateVersionRecord | null | undefined,
  ): Promise<ProvisionJobTopologySnapshot> {
    const previous = ((await this.prisma.provisionJob.findMany({ where: { rangeInstanceId: instance.id }, orderBy: { createdAt: 'desc' } })) as unknown as ProvisionJobRecord[])
      .find((job) => job.rangeInstanceId === instance.id && job.topologySnapshot
        && (job.topologySnapshot.operation === 'create' || job.jobType === 'create' || (job.jobType === 'update' && job.status === 'succeeded')))
      ?.topologySnapshot;
    if (previous) return { ...previous, operation: 'create', draftRevision: 0 };
    const scenarioTemplateSpec = version?.scenarioTemplateSpec ?? template.scenarioTemplateSpec ?? {};
    return {
      operation: 'create', draftRevision: 0,
      templateModulePath: instance.templateModulePathSnapshot ?? version?.modulePathOrRef ?? template.modulePathOrRef,
      topologyGraph: normalizeJsonRecord(instance.runtimeTopologyGraph ?? version?.topologyGraph ?? template.topologyGraph ?? {}),
      topologySpec: normalizeJsonRecord(resolveFrozenSourceTopologySpec(version) ?? template.topologySpec ?? {}),
      scenarioTemplateSpec: normalizeJsonRecord(scenarioTemplateSpec),
      compiledProvisionSpec: normalizeJsonRecord(instance.runtimeCompiledProvisionSpec ?? version?.compiledProvisionSpec ?? template.compiledProvisionSpec ?? {}),
      compiledSpec: normalizeJsonRecord(version?.compiledSpec ?? template.compiledSpec ?? {}),
      runtimeCredentials: await resolveRangeRuntimeCredentials(this.prisma, scenarioTemplateSpec, instance.runtimeCredentials),
    };
  }

  private assertInstanceOwnerOrAdmin(instance: RangeInstanceRecord, currentUser: AuthenticatedUser) {
    if (canAccessAllInstanceOwners(currentUser)) return;
    if (instance.ownerUserId === currentUser.id && instanceListSource(instance) === 'private') return;
    throw new ForbiddenException('Range instance access denied');
  }

  private async attachRecoverySummary(instance: RangeInstanceRecord) {
    const jobId = instance.lastJobId;
    if (!instance.status.includes('failed')) return { ...instance, recoverySummary: null };
    const [job, steps] = jobId
      ? await Promise.all([
          this.prisma.provisionJob.findUnique({ where: { id: jobId } }) as unknown as Promise<ProvisionJobRecord | null>,
          this.prisma.provisionJobStepLog.findMany({ where: { jobId }, orderBy: { createdAt: 'asc' } }) as unknown as Promise<ProvisionJobStepLogRecord[]>,
        ])
      : [null, []];
    return { ...instance, recoverySummary: buildRangeRecoverySummary({ instance, job, steps }) };
  }

  private async withCreatorUsername<T extends { creatorUserId?: string | null }>(instance: T) {
    const [normalizedInstance] = await attachCreatedByUsernames(this.prisma, [instance]);
    return normalizedInstance;
  }

  private async withSourceTemplateRevision<T extends { templateId: string | null }>(instance: T) {
    return { ...instance, sourceTemplateRevision: await this.resolveSourceTemplateRevision(instance) };
  }

  private async resolveSourceTemplateRevision(instance: { templateId: string | null }) {
    return instance.templateId ? (await getRangeTemplateByIdQuery(this.prisma, instance.templateId))?.revision ?? null : null;
  }

  private async validateDraftPayloadWithImageOs(
    input: Parameters<typeof validateRangeInstanceDraftPayload>[0],
    metadata: Parameters<typeof validateRangeInstanceDraftPayload>[1],
    sourceGraph?: Record<string, unknown> | null,
  ) {
    const imageOsHints = await resolveTemplateImageOsHints(this.prisma, input.draftTopologyGraph, sourceGraph);
    return validateRangeInstanceDraftPayload(input, metadata, sourceGraph, imageOsHints);
  }
}
