import { resourceListFilter, type ResourceListFilterInput } from './resource-list-filter';
import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException, Optional } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { preserveOmittedHostPasswords } from './topology-secret-preservation';
import { resolveTemplateImageOsHints } from './template-image-os-hints';
import { portableRangeTemplateGraph } from './range-template-portable-graph';
import { getCurrentCloudWorkspaceScope } from '../auth/cloud-workspace-scope';
import { isDeepStrictEqual } from 'node:util';
import { compileTemplateTopology, type ScenarioGraphDraft } from '@aliyun-cyber-range/scenario-runtime/compiled';
import {
  getPlatformImageAssetByIdQuery,
  getRangeTemplateByIdQuery,
  listRangeTemplateDirectoryQuery,
} from '../database/admin-queries';
import { AdminTransactionsService } from '../database/admin-transactions.service';
import { PrismaService } from '../database/prisma.service';

import {
  CreateRangeTemplateInput,
  PlatformImageAssetRecord,
  RangeTemplateCompiledSpec,
  RangeTemplateRecord,
  SaveRangeTemplateTopologyInput,
  TemplateRevisionConflictError,
  RangeTemplateVersionRecord,
  type RangeTemplateDirectoryRecord,
  RangeTemplateTopologySpec,
  UpdateRangeTemplateMetadataInput,
} from './admin-record.types';
import type { SessionUserProfile } from '../auth/admin-auth.types';
import { attachCreatedByUsernames } from './creator-display';
import { SystemConfigService } from './system-config.service';
import {
  assertIpv4AddressInCidr,
  resolveAlibabaCloudVpcCidrs,
  resolveOpenStackVpcCidrs,
} from '../provisioning/alibaba-cloud-vpc-cidrs';

type ExistingRangeTemplate = RangeTemplateRecord;
type AuthenticatedUser = Pick<SessionUserProfile, 'id' | 'role' | 'isPlatformManager' | 'rbacMode' | 'permissions'>;
type RangeTemplateView = 'platform' | 'mine';
type EcsImageSelection = {
  regionId: string;
  platformImageAssetId: string;
  imageId: string;
};
type TemplateEcsImageValidationInput = {
  topologyGraph?: Record<string, unknown>;
  topologySpec?: RangeTemplateTopologySpec | null;
  scenarioTemplateSpec?: Record<string, unknown> | null;
  compiledProvisionSpec?: Record<string, unknown> | null;
  compiledSpec?: Record<string, unknown> | null;
};
type TemplateTopologyPayload = Omit<SaveRangeTemplateTopologyInput, 'expectedRevision'>;
type CreateRangeTemplateRequest = TemplateTopologyPayload & {
  name: string;
  description?: string;
  variableSchema?: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
  defaultNetworkPolicy?: Record<string, unknown>;
};

const INTERNAL_TEMPLATE_VERSION = 'v1';
const INTERNAL_TEMPLATE_MODULE_PATH = 'infra/opentofu/modules/alicloud-enterprise-range';
const OPENSTACK_TEMPLATE_MODULE_PATH = 'infra/opentofu/modules/openstack-enterprise-range';

function resolveTemplateModulePath(cloudProvider: string): string {
  if (cloudProvider === 'openstack') return OPENSTACK_TEMPLATE_MODULE_PATH;
  return INTERNAL_TEMPLATE_MODULE_PATH;
}

@Injectable()
export class RangeTemplatesService {
  private readonly adminTx: AdminTransactionsService;

  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly systemConfigService?: SystemConfigService,
    @Optional() adminTx?: AdminTransactionsService,
  ) {
    this.adminTx = adminTx ?? new AdminTransactionsService(prisma);
  }

  async list(currentUser?: AuthenticatedUser, viewText?: string, filterInput: ResourceListFilterInput = {}) {
    const filter = resourceListFilter(filterInput, currentUser?.id);
    if (!currentUser) {
      const templates = await listRangeTemplateDirectoryQuery(this.prisma, filter);
      return this.withCreatorUsernames(templates.map((template) => toRangeTemplateListItem(template)));
    }

    const view = this.normalizeView(viewText);
    const canReadOwn = currentUser.rbacMode !== 'enforce' || currentUser.permissions?.includes('range.template.private.read');
    if (!filter.creatorUserId && view === 'mine' && !canReadOwn) {
      throw new ForbiddenException('当前账号没有查看私有拓扑的权限。');
    }
    const visibleTemplates = await listRangeTemplateDirectoryQuery(this.prisma, { ...filter,
      published: Boolean(filter.creatorUserId) || view === 'platform',
      ownerUserId: canReadOwn && (filter.creatorUserId || view === 'mine') ? currentUser.id : undefined,
    });

    return this.withCreatorUsernames(visibleTemplates.map((template) => toRangeTemplateListItem(template, currentUser)));
  }

  async getById(id: string, currentUser?: AuthenticatedUser) {
    const existingTemplate = await getRangeTemplateByIdQuery(this.prisma, id, false);

    if (!existingTemplate) {
      throw new NotFoundException('Range template not found');
    }

    if (!currentUser) {
      return this.toPublicTemplateView(await this.withCreatorUsername(existingTemplate));
    }

    this.assertTemplateReadable(existingTemplate, currentUser);

    if (!this.isSharedTemplateConsumer(existingTemplate, currentUser)) {
      return this.toPublicTemplateView(await this.withCreatorUsername(existingTemplate), undefined, currentUser);
    }

    const sourceVersion = await this.resolveTemplateConsumptionVersion(existingTemplate, currentUser);

    if (!sourceVersion) {
      throw new ConflictException('Shared template must be published before other users can consume it');
    }

    return this.toPublicTemplateView(
      await this.withCreatorUsername(existingTemplate),
      sourceVersion,
      currentUser,
    );
  }

  async create(input: CreateRangeTemplateRequest, currentUser?: AuthenticatedUser) {
    const workspaceScope = getCurrentCloudWorkspaceScope();
    const cloudProvider = workspaceScope && !('system' in workspaceScope) ? workspaceScope.provider : 'alibaba_cloud';
    const actorId = currentUser?.id ?? 'admin';
    const slug = this.buildServerTemplateSlug(input.name);
    const topology = await this.normalizeTopologyMetadata(input, {
      name: input.name,
      slug,
      version: INTERNAL_TEMPLATE_VERSION,
    }, currentUser);

    await this.validateTopologyPayload(topology, currentUser);

    const template = await this.adminTx.createRangeTemplate({
      name: input.name,
      description: input.description,
      createdBy: actorId,
      creatorUserId: currentUser?.id ?? null,
      ownerUserId: currentUser?.id ?? null,
      slug,
      version: INTERNAL_TEMPLATE_VERSION,
      cloudProvider,
      iacType: 'opentofu',
      modulePathOrRef: resolveTemplateModulePath(cloudProvider),
      ...topology,
      variableSchema: input.variableSchema ?? {},
      outputSchema: input.outputSchema ?? {},
      defaultNetworkPolicy: input.defaultNetworkPolicy,
      visibility: 'private',
    });

    return this.toPublicTemplateView(await this.withCreatorUsername(template), undefined, currentUser);
  }

  async preparePrivateTemplateFromInstance(
    input: { name: string; description?: string; topologyGraph: Record<string, unknown> },
    frozen: Parameters<typeof compileTemplateTopology>[1],
    currentUser: AuthenticatedUser,
  ): Promise<CreateRangeTemplateInput> {
    const slug = this.buildServerTemplateSlug(input.name);
    // Only portable graph configuration enters the compiler, never native resource state.
    const graph = portableRangeTemplateGraph(input.topologyGraph);
    const imageOsHints = await resolveTemplateImageOsHints(this.prisma, graph as Record<string, unknown>, input.topologyGraph);
    let compiled: ReturnType<typeof compileTemplateTopology>;
    try {
      compiled = compileTemplateTopology(graph, { ...frozen, name: input.name, slug, version: INTERNAL_TEMPLATE_VERSION,
        description: input.description ?? '', iacType: 'opentofu' }, imageOsHints);
    } catch (error) { throw new BadRequestException(error instanceof Error ? error.message : 'Invalid instance draft'); }
    const topology = JSON.parse(JSON.stringify(compiled));
    await this.validateTopologyPayload(topology, currentUser);
    await this.assertTemplateEcsImageSelections(topology, currentUser);
    const scope = getCurrentCloudWorkspaceScope();
    for (const node of graph.nodes) {
      if (node.kind !== 'ecs') continue;
      const asset = await getPlatformImageAssetByIdQuery(this.prisma, node.platformImageAssetId!);
      if (!asset || asset.provider !== frozen.cloudProvider || asset.regionId !== frozen.defaultRegion
        || (asset.accountUid && (!scope || 'system' in scope || asset.accountUid !== scope.accountUid)))
        throw new ConflictException('镜像账号或地域与实例原部署不一致，请重新选择原地域镜像。');
    }
    return { ...topology, name: input.name, description: input.description, slug, version: INTERNAL_TEMPLATE_VERSION,
      cloudProvider: frozen.cloudProvider, iacType: 'opentofu', modulePathOrRef: frozen.modulePathOrRef,
      createdBy: currentUser.id, creatorUserId: currentUser.id, ownerUserId: currentUser.id, visibility: 'private', variableSchema: {}, outputSchema: {} };
  }

  async clone(id: string, currentUser?: AuthenticatedUser, usePublishedVersion = false) {
    const existingTemplate = await getRangeTemplateByIdQuery(this.prisma, id);

    if (!existingTemplate) {
      throw new NotFoundException('Range template not found');
    }

    const sourceVersion = await this.resolveTemplateConsumptionVersion(existingTemplate, currentUser, usePublishedVersion);
    const allowTemplateFallback = !usePublishedVersion && !this.isSharedTemplateConsumer(existingTemplate, currentUser);

    const topologySpec =
      sourceVersion?.topologySpec ??
      (allowTemplateFallback ? existingTemplate.topologySpec : null);
    const modulePathOrRef =
      sourceVersion?.modulePathOrRef ??
      (allowTemplateFallback ? existingTemplate.modulePathOrRef : null);

    if (!topologySpec) {
      throw new BadRequestException('Template topology spec not found');
    }

    if (!modulePathOrRef) {
      throw new BadRequestException('Template module path not found');
    }

    await this.assertTemplateEcsImageSelections(
      {
        topologyGraph:
          sourceVersion?.topologyGraph ?? (allowTemplateFallback ? existingTemplate.topologyGraph : undefined) ?? undefined,
        topologySpec,
        scenarioTemplateSpec:
          sourceVersion?.scenarioTemplateSpec ??
          (allowTemplateFallback ? existingTemplate.scenarioTemplateSpec : undefined) ??
          undefined,
        compiledProvisionSpec:
          sourceVersion?.compiledProvisionSpec ??
          (allowTemplateFallback ? existingTemplate.compiledProvisionSpec : undefined) ??
          undefined,
        compiledSpec:
          sourceVersion?.compiledSpec ?? (allowTemplateFallback ? existingTemplate.compiledSpec : undefined) ?? undefined,
      },
      currentUser,
    );

    const actorId = currentUser?.id ?? existingTemplate.createdBy;

    const template = await this.adminTx.createRangeTemplate({
      name: `${existingTemplate.name} 副本`,
      createdBy: actorId,
      creatorUserId: currentUser?.id ?? null,
      ownerUserId: currentUser?.id ?? existingTemplate.ownerUserId,
      description: existingTemplate.description ?? undefined,
      slug: this.buildClonedSlug(existingTemplate.slug),
      visibility: 'private',
      version: sourceVersion?.version ?? (allowTemplateFallback ? existingTemplate.version : existingTemplate.version),
      cloudProvider: existingTemplate.cloudProvider,
      iacType: existingTemplate.iacType,
      modulePathOrRef,
      topologySpec,
      topologyGraph:
        sourceVersion?.topologyGraph ?? (allowTemplateFallback ? existingTemplate.topologyGraph : undefined) ?? undefined,
      scenarioTemplateSpec:
        sourceVersion?.scenarioTemplateSpec ??
        (allowTemplateFallback ? existingTemplate.scenarioTemplateSpec : undefined) ??
        undefined,
      compiledProvisionSpec:
        sourceVersion?.compiledProvisionSpec ??
        (allowTemplateFallback ? existingTemplate.compiledProvisionSpec : undefined) ??
        undefined,
      compiledSpec:
        sourceVersion?.compiledSpec ?? (allowTemplateFallback ? existingTemplate.compiledSpec : undefined) ?? undefined,
      variableSchema: sourceVersion?.variableSchema ?? (allowTemplateFallback ? existingTemplate.variableSchema : {}),
      outputSchema: sourceVersion?.outputSchema ?? (allowTemplateFallback ? existingTemplate.outputSchema : {}),
      defaultNetworkPolicy:
        sourceVersion?.defaultNetworkPolicy ??
        (allowTemplateFallback ? existingTemplate.defaultNetworkPolicy : undefined) ??
        undefined,
    });

    return this.toPublicTemplateView(await this.withCreatorUsername(template), undefined, currentUser);
  }

  async validateAndSave(
    id: string,
    input: SaveRangeTemplateTopologyInput,
    currentUser?: AuthenticatedUser,
  ) {
    const existingTemplate = await getRangeTemplateByIdQuery(this.prisma, id);

    if (!existingTemplate) {
      throw new NotFoundException('Range template not found');
    }

    if (currentUser) {
      this.assertTemplateOwner(existingTemplate, currentUser);
    }

    const topology = await this.normalizeAndValidateTopology(existingTemplate, input, currentUser);

    try {
      const template = await this.adminTx.saveRangeTemplateTopology(id, {
        ...topology,
        expectedRevision: input.expectedRevision,
      });
      return this.toPublicTemplateView(await this.withCreatorUsername(template), undefined, currentUser);
    } catch (error) {
      this.rethrowRevisionConflict(error);
    }
  }

  async prepareTopologySave(
    id: string,
    input: SaveRangeTemplateTopologyInput,
    currentUser?: AuthenticatedUser,
  ): Promise<TemplateTopologyPayload> {
    const existingTemplate = await getRangeTemplateByIdQuery(this.prisma, id);

    if (!existingTemplate) {
      throw new NotFoundException('Range template not found');
    }

    if (currentUser) {
      this.assertTemplateOwner(existingTemplate, currentUser);
    }

    return this.normalizeAndValidateTopology(existingTemplate, input, currentUser);
  }

  async updateMetadata(
    id: string,
    input: UpdateRangeTemplateMetadataInput,
    currentUser?: AuthenticatedUser,
  ) {
    const existingTemplate = await getRangeTemplateByIdQuery(this.prisma, id);

    if (!existingTemplate) {
      throw new NotFoundException('Range template not found');
    }

    if (currentUser) {
      this.assertTemplateOwner(existingTemplate, currentUser);
    }

    try {
      const template = await this.adminTx.updateRangeTemplateMetadata(id, input);
      return this.toPublicTemplateView(await this.withCreatorUsername(template), undefined, currentUser);
    } catch (error) {
      this.rethrowRevisionConflict(error);
    }
  }

  async returnToPrivate(id: string, expectedRevision: number, currentUser?: AuthenticatedUser) {
    const existingTemplate = await getRangeTemplateByIdQuery(this.prisma, id);

    if (!existingTemplate) {
      throw new NotFoundException('Range template not found');
    }

    if (currentUser) {
      this.assertTemplateOwnerOrModerator(existingTemplate, currentUser);
    }

    try {
      const template = await this.adminTx.unshareRangeTemplate(id, expectedRevision);
      if (currentUser && !this.isTemplateOwner(existingTemplate, currentUser)) {
        const published = toRangeTemplateListItem(existingTemplate, currentUser);
        return { ...published, visibility: 'private' as const, status: 'private' as const, revision: template.revision };
      }
      return this.toPublicTemplateView(await this.withCreatorUsername(template), undefined, currentUser);
    } catch (error) {
      this.rethrowRevisionConflict(error);
    }
  }

  async publishToPlatform(id: string, expectedRevision: number, currentUser?: AuthenticatedUser) {
    const existingTemplate = await getRangeTemplateByIdQuery(this.prisma, id);

    if (!existingTemplate) {
      throw new NotFoundException('Range template not found');
    }

    if (currentUser) {
      this.assertTemplateOwner(existingTemplate, currentUser);
    }

    await this.assertTemplateEcsImageSelections(
      this.getCurrentDraftTemplateEcsImageValidationInput(existingTemplate),
      currentUser,
      { requirePlatformVisibility: true },
    );
    this.assertTemplateReadyForPublish(existingTemplate);
    this.assertTemplateContainerSecurityPolicy(
      {
        topologyGraph: existingTemplate.currentDraftVersion?.topologyGraph ?? existingTemplate.topologyGraph ?? undefined,
        topologySpec: existingTemplate.currentDraftVersion?.topologySpec ?? existingTemplate.topologySpec,
        scenarioTemplateSpec:
          existingTemplate.currentDraftVersion?.scenarioTemplateSpec ?? existingTemplate.scenarioTemplateSpec ?? undefined,
        compiledProvisionSpec:
          existingTemplate.currentDraftVersion?.compiledProvisionSpec ?? existingTemplate.compiledProvisionSpec ?? undefined,
      },
      currentUser,
    );

    try {
      const template = await this.adminTx.publishRangeTemplateToPlatform(id, expectedRevision);
      return this.toPublicTemplateView(await this.withCreatorUsername(template), undefined, currentUser);
    } catch (error) {
      this.rethrowRevisionConflict(error);
    }
  }

  async delete(id: string, currentUser?: AuthenticatedUser) {
    const existingTemplate = await getRangeTemplateByIdQuery(this.prisma, id);

    if (!existingTemplate) {
      throw new NotFoundException('Range template not found');
    }

    if (currentUser) {
      this.assertTemplateOwnerOrModerator(existingTemplate, currentUser);
    }

    const linkedInstances = await this.prisma.rangeInstance.findMany({ where: { templateId: id }, orderBy: { createdAt: 'desc' } });
    const blockingInstances = linkedInstances.filter((instance) => instance.status !== 'destroyed');

    if (blockingInstances.length > 0) {
      throw new ConflictException('Range template cannot be deleted while non-destroyed instances still reference it');
    }

    if (linkedInstances.length > 0) {
      await this.adminTx.guardRangeTemplateRemoval(id);
      await this.prisma.rangeInstance.updateMany({
        where: { templateId: existingTemplate.id, status: 'destroyed' },
        data: {
          templateId: null,
          sourceTemplateVersionId: null,
          templateNameSnapshot: existingTemplate.name,
          templateSlugSnapshot: existingTemplate.slug,
          templateVersionSnapshot: existingTemplate.version,
          templateModulePathSnapshot: existingTemplate.modulePathOrRef,
        },
      });
    }

    try {
      await this.adminTx.deleteRangeTemplate(id,
        currentUser && !this.isTemplateOwner(existingTemplate, currentUser) ? existingTemplate.revision : undefined);
    } catch (error) {
      if (error && typeof error === 'object' && 'code' in error && error.code === 'P2025') {
        throw new ConflictException('模板发布状态或版本已变化，请刷新后重试。');
      }
      if (
        typeof error === 'object' &&
        error !== null &&
        'code' in error &&
        (error as { code?: unknown }).code === 'P2003'
      ) {
        throw new ConflictException('Range template cannot be deleted while instances still reference it');
      }

      throw error;
    }
  }

  async resolveTemplateConsumptionVersion(
    template: ExistingRangeTemplate,
    currentUser?: AuthenticatedUser,
    usePublishedVersion = false,
  ): Promise<RangeTemplateVersionRecord | null> {
    if (!usePublishedVersion && (!currentUser || this.isTemplateOwner(template, currentUser)
      && (currentUser.rbacMode !== 'enforce' || currentUser.permissions?.includes('range.template.private.read')))) {
      return (
        template.currentDraftVersion ??
        (template.currentDraftVersionId
          ? await this.prisma.rangeTemplateVersion.findUnique({ where: { id: template.currentDraftVersionId } }) as unknown as RangeTemplateVersionRecord | null
          : null) ??
        template.currentPublishedVersion ??
        (template.currentPublishedVersionId
          ? await this.prisma.rangeTemplateVersion.findUnique({ where: { id: template.currentPublishedVersionId } }) as unknown as RangeTemplateVersionRecord | null
          : null)
      );
    }

    if (currentUser) this.assertTemplateReadable(template, currentUser);
    if (!isPublishedTemplate(template)) throw new ConflictException('模板已回退为私有，请刷新平台拓扑。');

    const publishedVersion =
      template.currentPublishedVersion ??
      (template.currentPublishedVersionId
        ? await this.prisma.rangeTemplateVersion.findUnique({ where: { id: template.currentPublishedVersionId } }) as unknown as RangeTemplateVersionRecord | null
        : null);

    if (!publishedVersion) {
      throw new ConflictException('Shared template must be published before other users can consume it');
    }

    return publishedVersion;
  }

  private normalizeView(viewText?: string): RangeTemplateView {
    if (!viewText || viewText === 'mine') {
      return 'mine';
    }

    if (viewText === 'platform') {
      return viewText;
    }

    throw new BadRequestException('view must be one of: platform, mine');
  }

  private assertTemplateReadable(template: ExistingRangeTemplate, currentUser: AuthenticatedUser) {
    if (this.isTemplateOwner(template, currentUser)
      && (currentUser.rbacMode !== 'enforce' || currentUser.permissions?.includes('range.template.private.read'))) {
      return;
    }

    if (isPublishedTemplate(template)) {
      return;
    }

    throw new ForbiddenException('Template access denied');
  }

  private assertTemplateOwner(template: ExistingRangeTemplate, currentUser: AuthenticatedUser) {
    if (this.isTemplateOwner(template, currentUser)) {
      return;
    }

    throw new ForbiddenException('Template access denied');
  }

  private assertTemplateOwnerOrModerator(template: ExistingRangeTemplate, currentUser: AuthenticatedUser) {
    if (currentUser.role === 'admin' && isPublishedTemplate(template)) return;
    this.assertTemplateOwner(template, currentUser);
  }

  private isTemplateOwner(template: ExistingRangeTemplate, currentUser: AuthenticatedUser) {
    return template.ownerUserId === currentUser.id;
  }

  private isSharedTemplateConsumer(template: ExistingRangeTemplate, currentUser?: AuthenticatedUser) {
    if (!currentUser) {
      return false;
    }

    return (!this.isTemplateOwner(template, currentUser)
      || currentUser.rbacMode === 'enforce' && !currentUser.permissions?.includes('range.template.private.read'))
      && template.visibility === 'platform';
  }

  private buildClonedSlug(sourceSlug: string) {
    return `${sourceSlug}-copy-${randomUUID().slice(0, 8)}`;
  }

  private buildServerTemplateSlug(name: string) {
    const base =
      name
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '') || 'scenario';

    return `${base}-${randomUUID().slice(0, 8)}`;
  }

  private async normalizeTopologyMetadata(
    input: TemplateTopologyPayload,
    identity: { name: string; slug: string; version: string },
    currentUser?: AuthenticatedUser,
    sourceGraph?: Record<string, unknown> | null,
  ): Promise<TemplateTopologyPayload> {
    const workspaceScope = getCurrentCloudWorkspaceScope();
    const cloudProvider = workspaceScope && !('system' in workspaceScope) ? workspaceScope.provider : 'alibaba_cloud';
    this.validateTopologySpec(input.topologySpec, cloudProvider);
    const selections = await this.assertTopologyGraphEcsImageSelections(input.topologyGraph, currentUser, input.topologySpec);
    const regionId = Object.values(selections)[0]?.regionId;
    const systemDefaults = this.systemConfigService ? await this.getTemplatePlacementDefaults(regionId) : null;
    const modulePathOrRef = resolveTemplateModulePath(cloudProvider);
    const scenarioMetadata =
      input.scenarioTemplateSpec.metadata &&
      typeof input.scenarioTemplateSpec.metadata === 'object' &&
      !Array.isArray(input.scenarioTemplateSpec.metadata)
        ? input.scenarioTemplateSpec.metadata as Record<string, unknown>
        : {};
    const scenarioTopology =
      input.scenarioTemplateSpec.topology &&
      typeof input.scenarioTemplateSpec.topology === 'object' &&
      !Array.isArray(input.scenarioTemplateSpec.topology)
        ? input.scenarioTemplateSpec.topology as Record<string, unknown>
        : {};
    const compiledIdentity =
      input.compiledProvisionSpec.identity &&
      typeof input.compiledProvisionSpec.identity === 'object' &&
      !Array.isArray(input.compiledProvisionSpec.identity)
        ? input.compiledProvisionSpec.identity as Record<string, unknown>
        : {};
    const compiledTopology =
      input.compiledProvisionSpec.topology &&
      typeof input.compiledProvisionSpec.topology === 'object' &&
      !Array.isArray(input.compiledProvisionSpec.topology)
        ? input.compiledProvisionSpec.topology as Record<string, unknown>
        : {};
    const placementDefaults = systemDefaults
      ? {
          defaultRegion: systemDefaults.defaultRegion,
          defaultZoneId: systemDefaults.defaultZoneId,
        }
      : {};

    const normalized: TemplateTopologyPayload = {
      topologySpec: input.topologySpec,
      topologyGraph: input.topologyGraph,
      scenarioTemplateSpec: {
        ...input.scenarioTemplateSpec,
        topology: {
          ...scenarioTopology,
          ...placementDefaults,
        },
        metadata: {
          ...scenarioMetadata,
          name: identity.name,
          slug: identity.slug,
          version: identity.version,
          cloudProvider,
          iacType: 'opentofu',
        },
      },
      compiledProvisionSpec: {
        ...input.compiledProvisionSpec,
        topology: {
          ...compiledTopology,
          ...placementDefaults,
        },
        identity: {
          ...compiledIdentity,
          templateSlug: identity.slug,
          templateVersion: identity.version,
          cloudProvider,
          iacType: 'opentofu',
        },
      },
      compiledSpec: input.compiledSpec,
    };

    // Only the graph and display metadata are inputs; executable snapshots must match the server compiler.
    this.assertCompiledEcsImageSelections(normalized, selections);
    let compiled: ReturnType<typeof compileTemplateTopology>;
    const compilationMetadata: Parameters<typeof compileTemplateTopology>[1] = {
        name: identity.name,
        slug: identity.slug,
        version: identity.version,
        cloudProvider,
        iacType: 'opentofu',
        modulePathOrRef,
        ...(typeof scenarioMetadata.description === 'string' ? { description: scenarioMetadata.description } : {}),
        primaryVpcCidr: input.topologySpec.vpcCidr,
        ...(Array.isArray(scenarioTopology.secondaryVpcCidrs) ? { secondaryVpcCidrs: scenarioTopology.secondaryVpcCidrs as string[] } : {}),
        ...placementDefaults,
        publicEntryProtocols: input.topologySpec.publicEntry.protocols,
      };
    const imageOsHints = await resolveTemplateImageOsHints(this.prisma, input.topologyGraph as Record<string, unknown>, sourceGraph);
    try {
      compiled = compileTemplateTopology(input.topologyGraph as ScenarioGraphDraft, compilationMetadata, imageOsHints);
    } catch (error) {
      throw new BadRequestException(error instanceof Error ? error.message : 'Invalid template topology graph');
    }
    const canonical = JSON.parse(JSON.stringify(compiled)) as TemplateTopologyPayload;
    canonical.compiledProvisionSpec.topology = {
      ...(canonical.compiledProvisionSpec.topology as Record<string, unknown>),
      ...placementDefaults,
    };
    for (const key of ['topologySpec', 'scenarioTemplateSpec', 'compiledProvisionSpec', 'compiledSpec'] as const) {
      if (!isDeepStrictEqual(JSON.parse(JSON.stringify(normalized[key])), canonical[key])) {
        throw new BadRequestException(`${key} does not match topologyGraph`);
      }
    }
    const preserved = preserveOmittedHostPasswords(sourceGraph, input.topologyGraph);
    if (preserved !== input.topologyGraph) {
      Object.assign(canonical, JSON.parse(JSON.stringify(compileTemplateTopology(preserved as ScenarioGraphDraft, compilationMetadata, imageOsHints))));
      canonical.compiledProvisionSpec.topology = { ...(canonical.compiledProvisionSpec.topology as Record<string, unknown>), ...placementDefaults };
    }
    return {
      ...canonical,
      topologyGraph: {
        ...canonical.topologyGraph,
        ...(input.topologyGraph.viewport ? { viewport: input.topologyGraph.viewport } : {}),
      },
    };
  }

  private async normalizeAndValidateTopology(
    template: ExistingRangeTemplate,
    input: TemplateTopologyPayload,
    currentUser?: AuthenticatedUser,
  ) {
    const topology = await this.normalizeTopologyMetadata(input, {
      name: template.name,
      slug: template.slug,
      version: template.version,
    }, currentUser, template.currentDraftVersion?.topologyGraph ?? template.topologyGraph);

    await this.validateTopologyPayload(topology, currentUser);
    return topology;
  }

  private async getTemplatePlacementDefaults(regionId?: string) {
    const snapshot = typeof this.systemConfigService!.getExecutionAccountContext === 'function'
      ? await this.systemConfigService!.getExecutionAccountContext({ regionId }) : await this.systemConfigService!.getSnapshot();

    if (!snapshot.defaultRegion || !snapshot.defaultZoneId) {
      throw new BadRequestException('无法核实所选镜像的部署区域和可用区。');
    }

    return snapshot;
  }

  private getCurrentDraftTemplateEcsImageValidationInput(
    template: ExistingRangeTemplate,
  ): TemplateEcsImageValidationInput {
    return {
      topologyGraph: template.currentDraftVersion?.topologyGraph ?? template.topologyGraph ?? undefined,
      topologySpec: template.currentDraftVersion?.topologySpec ?? template.topologySpec,
      scenarioTemplateSpec:
        template.currentDraftVersion?.scenarioTemplateSpec ?? template.scenarioTemplateSpec ?? undefined,
      compiledProvisionSpec:
        template.currentDraftVersion?.compiledProvisionSpec ?? template.compiledProvisionSpec ?? undefined,
      compiledSpec: template.currentDraftVersion?.compiledSpec ?? template.compiledSpec ?? undefined,
    };
  }

  async assertTemplateEcsImageSelections(
    input: TemplateEcsImageValidationInput,
    currentUser?: AuthenticatedUser,
    options?: { requirePlatformVisibility?: boolean },
  ) {
    const selections = await this.assertTopologyGraphEcsImageSelections(
      input.topologyGraph,
      currentUser,
      input.topologySpec,
      options,
    );
    this.assertCompiledEcsImageSelections(input, selections);
    return Object.values(selections)[0]?.regionId;
  }

  private async validateTopologyPayload(
    input: TemplateTopologyPayload,
    currentUser?: AuthenticatedUser,
  ) {
    const scenarioMetadata =
      input.scenarioTemplateSpec?.metadata &&
      typeof input.scenarioTemplateSpec.metadata === 'object' &&
      !Array.isArray(input.scenarioTemplateSpec.metadata)
        ? (input.scenarioTemplateSpec.metadata as Record<string, unknown>)
        : null;
    const workspaceScope = getCurrentCloudWorkspaceScope();
    const cloudProvider =
      typeof scenarioMetadata?.cloudProvider === 'string'
        ? scenarioMetadata.cloudProvider
        : workspaceScope && !('system' in workspaceScope)
          ? workspaceScope.provider
          : undefined;
    this.validateTopologySpec(input.topologySpec, cloudProvider);
    this.validateOptionalJsonObject(input.topologyGraph, 'topologyGraph');
    this.validateOptionalJsonObject(input.scenarioTemplateSpec, 'scenarioTemplateSpec');
    this.validateOptionalJsonObject(input.compiledProvisionSpec, 'compiledProvisionSpec');
    this.validateOptionalJsonObject(input.compiledSpec, 'compiledSpec');

    this.assertTemplateStateReadyForPublish({
      scenarioTemplateSpec: input.scenarioTemplateSpec,
      compiledProvisionSpec: input.compiledProvisionSpec,
      topologySpec: input.topologySpec,
      compiledSpec: input.compiledSpec as RangeTemplateCompiledSpec,
      cloudProvider,
    });
    this.assertTemplateContainerSecurityPolicy(input, currentUser);
  }

  private assertTemplateContainerSecurityPolicy(
    input: {
      topologyGraph?: Record<string, unknown> | null;
      topologySpec?: RangeTemplateTopologySpec | null;
      scenarioTemplateSpec?: Record<string, unknown> | null;
      compiledProvisionSpec?: Record<string, unknown> | null;
    },
    currentUser?: AuthenticatedUser,
  ) {
    const isPlatformManager = currentUser?.isPlatformManager === true;
    const containerRecords: Array<Record<string, unknown>> = [];

    const collectArray = (value: unknown, onlyContainerKind = false) => {
      if (!Array.isArray(value)) return;
      for (const item of value) {
        if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
        const rec = item as Record<string, unknown>;
        if (onlyContainerKind && rec.kind !== 'container' && rec.runtimeKind !== 'container') continue;
        containerRecords.push(rec);
      }
    };

    collectArray((input.topologyGraph as { nodes?: unknown } | null | undefined)?.nodes, true);
    collectArray((input.topologySpec as { containers?: unknown } | null | undefined)?.containers);
    collectArray((input.scenarioTemplateSpec as { containers?: unknown } | null | undefined)?.containers);
    collectArray((input.compiledProvisionSpec as { containers?: unknown } | null | undefined)?.containers);

    for (const container of containerRecords) {
      if (Array.isArray(container.bindMounts) && container.bindMounts.length > 0) {
        throw new BadRequestException('模板容器节点禁止配置宿主机目录挂载（bindMounts）。');
      }
      if (Array.isArray(container.devices) && container.devices.length > 0) {
        throw new BadRequestException('模板容器节点禁止配置宿主机设备透传（devices）。');
      }
      if (container.hostNetwork === true || container.hostPid === true || container.hostIpc === true) {
        throw new BadRequestException('模板容器节点禁止启用宿主机命名空间共享（hostNetwork / hostPid / hostIpc）。');
      }
      if (Array.isArray(container.capabilitiesDrop) && container.capabilitiesDrop.length > 0) {
        throw new BadRequestException('模板容器节点禁止覆写默认能力裁剪策略（capabilitiesDrop）。');
      }
      if (
        Array.isArray(container.ports) &&
        container.ports.some(
          (p) =>
            p &&
            typeof p === 'object' &&
            ((p as Record<string, unknown>).hostIp !== undefined ||
              (p as Record<string, unknown>).hostPort !== undefined),
        )
      ) {
        throw new BadRequestException('模板容器节点禁止指定宿主机端口映射（ports.hostIp / ports.hostPort）。');
      }
      const hasElevatedCaps = Array.isArray(container.capabilitiesAdd) && container.capabilitiesAdd.length > 0;
      if ((container.privileged === true || hasElevatedCaps) && !isPlatformManager) {
        throw new ForbiddenException('仅平台管理员可在模板中配置特权容器（privileged）或附加 Linux 能力（capabilitiesAdd）。');
      }
    }
  }

  private rethrowRevisionConflict(error: unknown): never {
    if (
      error instanceof TemplateRevisionConflictError ||
      (error instanceof Error && error.message === 'TEMPLATE_REVISION_CONFLICT')
    ) {
      throw new ConflictException('Template changed since it was loaded; refresh and try again');
    }

    throw error;
  }

  private toPublicTemplateView(
    template: ExistingRangeTemplate & { createdBy?: string },
    topologyOverride?: RangeTemplateVersionRecord,
    currentUser?: AuthenticatedUser,
  ) {
    const topology =
      topologyOverride ??
      template.currentDraftVersion ??
      template.currentPublishedVersion;

    return {
      id: template.id,
      name: template.name,
      createdBy: template.createdBy,
      ownerUserId: template.ownerUserId,
      description: template.description,
      slug: template.slug,
      cloudProvider: template.cloudProvider,
      iacType: template.iacType,
      visibility: template.visibility,
      ...(currentUser ? { canManage: this.isTemplateOwner(template, currentUser)
        && (currentUser.rbacMode !== 'enforce' || currentUser.permissions?.includes('range.template.write')) } : {}),
      status:
        template.visibility === 'platform' && Boolean(template.currentPublishedVersionId)
          ? ('published' as const)
          : ('private' as const),
      revision: template.revision,
      topologySpec: topology?.topologySpec ?? (topologyOverride ? undefined : template.topologySpec),
      topologyGraph: topology?.topologyGraph ?? (topologyOverride ? undefined : template.topologyGraph) ?? null,
      scenarioTemplateSpec:
        topology?.scenarioTemplateSpec ?? (topologyOverride ? undefined : template.scenarioTemplateSpec) ?? null,
      compiledProvisionSpec:
        topology?.compiledProvisionSpec ?? (topologyOverride ? undefined : template.compiledProvisionSpec) ?? null,
      compiledSpec: topology?.compiledSpec ?? (topologyOverride ? undefined : template.compiledSpec) ?? null,
      variableSchema: topology?.variableSchema ?? (topologyOverride ? undefined : template.variableSchema),
      outputSchema: topology?.outputSchema ?? (topologyOverride ? undefined : template.outputSchema),
      defaultNetworkPolicy:
        topology?.defaultNetworkPolicy ?? (topologyOverride ? undefined : template.defaultNetworkPolicy),
      createdAt: template.createdAt,
      updatedAt: template.updatedAt,
    };
  }

  private validateTopologySpec(topologySpec: RangeTemplateTopologySpec, cloudProvider?: string) {
    this.resolveSecondaryVpcCidrs(topologySpec, cloudProvider);
    const zoneKeys = new Set<string>();
    const networkZoneCidrs = new Map<string, string>();
    const hostKeys = new Set<string>();

    for (const zone of topologySpec.networkZones) {
      if (zoneKeys.has(zone.key)) {
        throw new BadRequestException(`Duplicate network zone key: ${zone.key}`);
      }

      zoneKeys.add(zone.key);
      networkZoneCidrs.set(zone.key, zone.cidr);
    }

    for (const host of topologySpec.hosts) {
      if (hostKeys.has(host.key)) {
        throw new BadRequestException(`Duplicate host key: ${host.key}`);
      }

      if (!zoneKeys.has(host.zoneKey)) {
        throw new BadRequestException(`Host ${host.key} references unknown network zone: ${host.zoneKey}`);
      }

      this.assertHostPrivateIpInNetworkZone(host.key, host.privateIp, networkZoneCidrs.get(host.zoneKey)!);
      hostKeys.add(host.key);
    }

    const containerKeys = new Set(
      Array.isArray((topologySpec as { containers?: Array<{ key?: string }> }).containers)
        ? ((topologySpec as { containers?: Array<{ key?: string }> }).containers ?? [])
            .map((c) => c?.key)
            .filter((k): k is string => typeof k === 'string' && Boolean(k))
        : [],
    );

    if (!hostKeys.has(topologySpec.publicEntry.hostKey) && !containerKeys.has(topologySpec.publicEntry.hostKey)) {
      throw new BadRequestException(
        `Public entry host does not exist in hosts: ${topologySpec.publicEntry.hostKey}`,
      );
    }
  }

  private resolveSecondaryVpcCidrs(topologySpec: RangeTemplateTopologySpec, cloudProvider?: string) {
    try {
      if (cloudProvider === 'openstack') {
        return resolveOpenStackVpcCidrs({
          vpcCidr: topologySpec.vpcCidr,
          networkZoneCidrs: topologySpec.networkZones.map((zone) => zone.cidr),
        });
      }
      return resolveAlibabaCloudVpcCidrs({
        vpcCidr: topologySpec.vpcCidr,
        networkZoneCidrs: topologySpec.networkZones.map((zone) => zone.cidr),
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'VPC CIDR 校验失败';
      throw new BadRequestException(message);
    }
  }

  private assertHostPrivateIpInNetworkZone(hostKey: string, privateIp: string, networkZoneCidr: string) {
    try {
      assertIpv4AddressInCidr(privateIp, networkZoneCidr, `Host ${hostKey} private IP`);
    } catch (error) {
      const message = error instanceof Error ? error.message : '主机私网 IP 校验失败';
      throw new BadRequestException(message);
    }
  }

  async assertTopologyGraphEcsImageSelections(
    topologyGraph: Record<string, unknown> | undefined,
    currentUser?: AuthenticatedUser,
    topologySpec?: RangeTemplateTopologySpec | null,
    options?: { requirePlatformVisibility?: boolean; requiredRegion?: string },
  ): Promise<Record<string, EcsImageSelection>> {
    const nodes = Array.isArray(topologyGraph?.nodes) ? topologyGraph.nodes : [];
    const selectedImageIds: Record<string, EcsImageSelection> = {};

    const workspace = getCurrentCloudWorkspaceScope();
    let first: { region: string; label: string } | undefined;
    const uniqueAssetIds = new Set<string>();
    for (const nodeValue of nodes) {
      if (!nodeValue || typeof nodeValue !== 'object') continue;
      const node = nodeValue as Record<string, unknown>;
      const nodeData = node.data && typeof node.data === 'object' ? (node.data as Record<string, unknown>) : node;
      const kind = typeof node.kind === 'string' ? node.kind : nodeData.kind;
      if (kind !== 'ecs') continue;
      const assetId = typeof nodeData.platformImageAssetId === 'string' ? nodeData.platformImageAssetId.trim() : '';
      if (assetId) uniqueAssetIds.add(assetId);
    }
    const assets = new Map<string, PlatformImageAssetRecord | null>(
      await Promise.all(
        [...uniqueAssetIds].map(async (assetId) => [
          assetId,
          await getPlatformImageAssetByIdQuery(this.prisma, assetId),
        ] as const),
      ),
    );
    for (const nodeValue of nodes) {
      if (!nodeValue || typeof nodeValue !== 'object') {
        continue;
      }

      const node = nodeValue as Record<string, unknown>;
      const nodeData = node.data && typeof node.data === 'object' ? (node.data as Record<string, unknown>) : node;
      const kind = typeof node.kind === 'string' ? node.kind : nodeData.kind;

      if (kind !== 'ecs') {
        continue;
      }

      const label =
        (typeof node.label === 'string' && node.label.trim()) ||
        (typeof nodeData.label === 'string' && nodeData.label.trim()) ||
        (typeof node.id === 'string' && node.id) ||
        'ECS';
      const platformImageAssetId =
        typeof nodeData.platformImageAssetId === 'string' ? nodeData.platformImageAssetId.trim() : '';

      if (!platformImageAssetId) {
        throw new BadRequestException(`${label} 请选择镜像`);
      }

      if (!assets.has(platformImageAssetId)) assets.set(platformImageAssetId, await getPlatformImageAssetByIdQuery(this.prisma, platformImageAssetId));
      const asset = assets.get(platformImageAssetId);

      if (!asset || !asset.enabled || workspace && !('system' in workspace) && (asset.provider !== workspace.provider
        || asset.accountUid && asset.accountUid !== workspace.accountUid)) {
        throw new BadRequestException(`${label} 选择的镜像不可用`);
      }

      if (
        currentUser &&
        asset.visibility !== 'platform' &&
        asset.ownerUserId !== currentUser.id
      ) {
        throw new ForbiddenException(`${label} 无权使用所选镜像`);
      }

      if (options?.requirePlatformVisibility && asset.visibility !== 'platform') {
        throw new ForbiddenException(`${label} 选择的镜像未发布到平台`);
      }

      if (options?.requiredRegion && asset.regionId !== options.requiredRegion) {
        throw new BadRequestException(`${label} 的镜像位于 ${asset.regionId}，请选用实例部署区域 ${options.requiredRegion} 的镜像。`);
      }
      if (first && first.region !== asset.regionId) {
        throw new BadRequestException(`${first.label} 的镜像位于 ${first.region}，${label} 的镜像位于 ${asset.regionId}。同一编排须选择同一区域的镜像。`);
      }
      first ??= { region: asset.regionId, label };
      const selectedImageId = typeof nodeData.imageId === 'string' ? nodeData.imageId.trim() : '';
      const strategy = nodeData.imageStrategy && typeof nodeData.imageStrategy === 'object'
        ? (nodeData.imageStrategy as Record<string, unknown>)
        : null;
      const strategyImageId = typeof strategy?.imageId === 'string' ? strategy.imageId.trim() : '';

      if (selectedImageId !== asset.imageId || strategyImageId !== asset.imageId) {
        throw new BadRequestException(`${label} 的镜像配置与所选镜像不一致`);
      }

      const hostKey = typeof node.id === 'string' ? node.id.trim() : '';
      if (hostKey) {
        selectedImageIds[hostKey] = {
          regionId: asset.regionId,
          platformImageAssetId,
          imageId: asset.imageId,
        };
      }
    }

    for (const host of topologySpec?.hosts ?? []) {
      if (!selectedImageIds[host.key]?.imageId) {
        throw new BadRequestException(`${host.name || host.key} 请选择镜像`);
      }
    }

    return selectedImageIds;
  }

  private assertCompiledEcsImageSelections(
    input: TemplateEcsImageValidationInput,
    selections: Record<string, EcsImageSelection>,
  ) {
    const assertHostSelection = (hostKey: string, value: unknown) => {
      const expected = selections[hostKey];

      if (!expected) {
        return;
      }

      const record = value && typeof value === 'object' && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : null;
      const imageStrategy = record?.imageStrategy && typeof record.imageStrategy === 'object'
        ? (record.imageStrategy as Record<string, unknown>)
        : null;

      if (
        !record ||
        record.platformImageAssetId !== expected.platformImageAssetId ||
        record.imageId !== expected.imageId ||
        (imageStrategy && imageStrategy.imageId !== expected.imageId)
      ) {
        throw new BadRequestException(`${hostKey} 的编译镜像配置与所选镜像不一致`);
      }
    };

    const scenarioHosts = Array.isArray(input.scenarioTemplateSpec?.hosts) ? input.scenarioTemplateSpec.hosts : [];
    for (const hostValue of scenarioHosts) {
      const host = hostValue && typeof hostValue === 'object' && !Array.isArray(hostValue)
        ? (hostValue as Record<string, unknown>)
        : null;

      if (typeof host?.key === 'string') {
        assertHostSelection(host.key, host);
      }
    }

    const compiledProvisionHosts = Array.isArray(input.compiledProvisionSpec?.hosts)
      ? input.compiledProvisionSpec.hosts
      : [];
    for (const hostValue of compiledProvisionHosts) {
      const host = hostValue && typeof hostValue === 'object' && !Array.isArray(hostValue)
        ? (hostValue as Record<string, unknown>)
        : null;

      if (typeof host?.key === 'string') {
        assertHostSelection(host.key, host);
      }
    }

    const compiledResources = Array.isArray(input.compiledSpec?.resources) ? input.compiledSpec.resources : [];
    for (const resourceValue of compiledResources) {
      const resource = resourceValue && typeof resourceValue === 'object' && !Array.isArray(resourceValue)
        ? (resourceValue as Record<string, unknown>)
        : null;

      if (resource?.type === 'host' && typeof resource.id === 'string') {
        assertHostSelection(resource.id, resource.config);
      }
    }
  }

  private validateOptionalJsonObject(value: Record<string, unknown> | undefined, fieldName: string) {
    if (value !== undefined && (typeof value !== 'object' || value === null || Array.isArray(value))) {
      throw new BadRequestException(`${fieldName} must be an object`);
    }
  }

  private collectSpecTopologyKeys(spec: Record<string, unknown>, prefix: string, label: string, checkDuplicates: boolean) {
    const topology = this.readJsonObject(spec.topology, `${prefix}.topology`);
    const zoneKeys = new Set<string>();
    const hostKeys = new Set<string>();
    const containerKeys = new Set<string>();
    for (const raw of this.readJsonArray(spec.networkZones, `${prefix}.networkZones`)) {
      const zoneKey = this.readRequiredString(this.readJsonObject(raw, `${prefix}.networkZones[]`).key, `${prefix}.networkZones[].key`);
      if (checkDuplicates && zoneKeys.has(zoneKey)) throw new BadRequestException(`Duplicate ${label.toLowerCase()} network zone key: ${zoneKey}`);
      zoneKeys.add(zoneKey);
    }
    for (const raw of this.readJsonArray(spec.hosts, `${prefix}.hosts`)) {
      const host = this.readJsonObject(raw, `${prefix}.hosts[]`);
      const hostKey = this.readRequiredString(host.key, `${prefix}.hosts[].key`);
      const zoneKey = this.readRequiredString(host.zoneKey, `${prefix}.hosts[${hostKey}].zoneKey`);
      if (checkDuplicates && hostKeys.has(hostKey)) throw new BadRequestException(`Duplicate ${label.toLowerCase()} host key: ${hostKey}`);
      if (!zoneKeys.has(zoneKey)) throw new BadRequestException(`${label} host ${hostKey} references unknown network zone: ${zoneKey}`);
      hostKeys.add(hostKey);
    }
    for (const raw of Array.isArray(spec.containers) ? spec.containers : []) {
      const container = this.readJsonObject(raw, `${prefix}.containers[]`);
      const key = this.readRequiredString(container.key, `${prefix}.containers[].key`);
      const zoneKey = this.readRequiredString(container.zoneKey, `${prefix}.containers[${key}].zoneKey`);
      if (checkDuplicates && (hostKeys.has(key) || containerKeys.has(key))) throw new BadRequestException(`Duplicate ${label.toLowerCase()} container key: ${key}`);
      if (!zoneKeys.has(zoneKey)) throw new BadRequestException(`${label} container ${key} references unknown network zone: ${zoneKey}`);
      containerKeys.add(key);
    }
    const entryHostKey = this.readRequiredString(topology.entryHostKey, `${prefix}.topology.entryHostKey`);
    if (!hostKeys.has(entryHostKey) && !containerKeys.has(entryHostKey)) {
      throw new BadRequestException(`${label} entry host does not exist in hosts: ${entryHostKey}`);
    }
    return { topology, zoneKeys, hostKeys, containerKeys };
  }

  private assertTemplateReadyForPublish(existingTemplate: ExistingRangeTemplate) {
    const draft = existingTemplate.currentDraftVersion;
    const scenarioTemplateSpec = draft?.scenarioTemplateSpec ?? existingTemplate.scenarioTemplateSpec;
    const topologySpec = draft?.topologySpec ?? existingTemplate.topologySpec;
    if (!topologySpec && !scenarioTemplateSpec) throw new BadRequestException('Template topology spec not found');
    this.assertTemplateStateReadyForPublish({
      scenarioTemplateSpec,
      compiledProvisionSpec: draft?.compiledProvisionSpec ?? existingTemplate.compiledProvisionSpec,
      topologySpec,
      compiledSpec: draft?.compiledSpec as RangeTemplateCompiledSpec | null | undefined,
      cloudProvider: existingTemplate.cloudProvider,
    });
  }

  private assertTemplateStateReadyForPublish(input: {
    scenarioTemplateSpec?: Record<string, unknown> | null;
    compiledProvisionSpec?: Record<string, unknown> | null;
    topologySpec?: RangeTemplateTopologySpec | null;
    compiledSpec?: RangeTemplateCompiledSpec | null;
    cloudProvider?: string;
  }) {
    const { scenarioTemplateSpec, compiledProvisionSpec, topologySpec, compiledSpec } = input;
    const scenarioMeta = scenarioTemplateSpec?.metadata && typeof scenarioTemplateSpec.metadata === 'object' && !Array.isArray(scenarioTemplateSpec.metadata)
      ? (scenarioTemplateSpec.metadata as Record<string, unknown>) : null;
    const effectiveCloudProvider = input.cloudProvider ?? (typeof scenarioMeta?.cloudProvider === 'string' ? scenarioMeta.cloudProvider : undefined);
    if (scenarioTemplateSpec) this.collectSpecTopologyKeys(scenarioTemplateSpec, 'scenarioTemplateSpec', 'Scenario', true);
    if (topologySpec) this.validateTopologySpec(topologySpec, effectiveCloudProvider);
    if (compiledProvisionSpec) this.validateCompiledProvisionSpec(compiledProvisionSpec, scenarioTemplateSpec);
    if (compiledSpec?.topology && topologySpec) {
      const ct = compiledSpec.topology;
      const matches = ct.vpcCidr === topologySpec.vpcCidr && ct.publicEntryHostKey === topologySpec.publicEntry.hostKey
        && this.sameOrderedValues(ct.networkZoneKeys, topologySpec.networkZones.map(z => z.key))
        && this.sameOrderedValues(ct.hostKeys, topologySpec.hosts.map(h => h.key));
      if (!matches) throw new BadRequestException('compiledSpec topology does not match topologySpec');
    }
    if (compiledSpec?.resources && topologySpec) this.validateCompiledResourceCoverage(compiledSpec, topologySpec);
  }

  private validateCompiledProvisionSpec(compiledProvisionSpec: Record<string, unknown>, scenarioTemplateSpec?: Record<string, unknown> | null) {
    const { topology, zoneKeys, hostKeys, containerKeys } = this.collectSpecTopologyKeys(compiledProvisionSpec, 'compiledProvisionSpec', 'Compiled provision', false);
    const collectKeySet = (arr: unknown, name: string) => new Set(this.readJsonArray(arr, `compiledProvisionSpec.${name}`)
      .map(v => this.readRequiredString(this.readJsonObject(v, `compiledProvisionSpec.${name}[]`).key, `compiledProvisionSpec.${name}[].key`)));
    const natGatewayKeys = collectKeySet(compiledProvisionSpec.natGateways, 'natGateways');
    const eipKeys = collectKeySet(compiledProvisionSpec.eips, 'eips');
    for (const raw of this.readJsonArray(compiledProvisionSpec.snatEntries, 'compiledProvisionSpec.snatEntries')) {
      const entry = this.readJsonObject(raw, 'compiledProvisionSpec.snatEntries[]');
      const zoneKey = this.readRequiredString(entry.zoneKey, 'compiledProvisionSpec.snatEntries[].zoneKey');
      const natGatewayKey = this.readRequiredString(entry.natGatewayKey, 'compiledProvisionSpec.snatEntries[].natGatewayKey');
      const eipKey = this.readRequiredString(entry.eipKey, 'compiledProvisionSpec.snatEntries[].eipKey');
      if (!zoneKeys.has(zoneKey)) throw new BadRequestException(`Compiled provision SNAT entry references unknown network zone: ${zoneKey}`);
      if (!natGatewayKeys.has(natGatewayKey)) throw new BadRequestException(`Compiled provision SNAT entry references unknown nat gateway: ${natGatewayKey}`);
      if (!eipKeys.has(eipKey)) throw new BadRequestException(`Compiled provision SNAT entry references unknown EIP: ${eipKey}`);
    }
    for (const raw of this.readJsonArray(compiledProvisionSpec.dnatEntries, 'compiledProvisionSpec.dnatEntries')) {
      const entry = this.readJsonObject(raw, 'compiledProvisionSpec.dnatEntries[]');
      const hostKey = this.readRequiredString(entry.hostKey, 'compiledProvisionSpec.dnatEntries[].hostKey');
      const natGatewayKey = this.readRequiredString(entry.natGatewayKey, 'compiledProvisionSpec.dnatEntries[].natGatewayKey');
      const eipKey = this.readRequiredString(entry.eipKey, 'compiledProvisionSpec.dnatEntries[].eipKey');
      if (!hostKeys.has(hostKey) && !containerKeys.has(hostKey)) throw new BadRequestException(`Compiled provision DNAT entry references unknown host: ${hostKey}`);
      if (!natGatewayKeys.has(natGatewayKey)) throw new BadRequestException(`Compiled provision DNAT entry references unknown nat gateway: ${natGatewayKey}`);
      if (!eipKeys.has(eipKey)) throw new BadRequestException(`Compiled provision DNAT entry references unknown EIP: ${eipKey}`);
    }
    if (scenarioTemplateSpec) {
      const scenarioVpcCidr = this.readRequiredString(this.readJsonObject(scenarioTemplateSpec.topology, 'scenarioTemplateSpec.topology').vpcCidr, 'scenarioTemplateSpec.topology.vpcCidr');
      const compiledVpcCidr = this.readRequiredString(topology.vpcCidr, 'compiledProvisionSpec.topology.vpcCidr');
      if (scenarioVpcCidr !== compiledVpcCidr) throw new BadRequestException('compiledProvisionSpec topology does not match scenarioTemplateSpec');
    }
  }

  private readJsonObject(value: unknown, fieldName: string): Record<string, unknown> {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new BadRequestException(`${fieldName} must be an object`);
    return value as Record<string, unknown>;
  }

  private readJsonArray(value: unknown, fieldName: string): unknown[] {
    if (!Array.isArray(value)) throw new BadRequestException(`${fieldName} must be an array`);
    return value;
  }

  private readRequiredString(value: unknown, fieldName: string): string {
    if (typeof value !== 'string' || value.trim().length === 0) throw new BadRequestException(`${fieldName} must be a non-empty string`);
    return value;
  }

  private validateCompiledResourceCoverage(compiledSpec: RangeTemplateCompiledSpec, topologySpec: RangeTemplateTopologySpec) {
    const issues: string[] = [];
    const zoneKeys = new Set(topologySpec.networkZones.map(z => z.key));
    const hostKeys = new Set(topologySpec.hosts.map(h => h.key));
    const containerKeys = new Set(
      (Array.isArray((topologySpec as { containers?: Array<{ key?: string }> }).containers) ? (topologySpec as { containers?: Array<{ key?: string }> }).containers ?? [] : [])
        .map(c => c.key).filter((k): k is string => typeof k === 'string' && k.length > 0),
    );
    const switchesByZone = new Map<string, Record<string, unknown>>();
    const hostsById = new Map<string, Record<string, unknown>>();
    const natById = new Map<string, Record<string, unknown>>();
    const eipById = new Map<string, Record<string, unknown>>();
    for (const r of compiledSpec.resources) {
      if (r.type === 'switch') { const z = this.readString(r.config?.zoneKey); if (z) switchesByZone.set(z, r.config); }
      else if (r.type === 'host') hostsById.set(r.id, r.config);
      else if (r.type === 'nat_gateway') natById.set(r.id, r.config);
      else if (r.type === 'eip') eipById.set(r.id, r.config);
    }
    const checkField = (actual: string, expected: string, missingMsg: string, mismatchMsg: string) => {
      if (!actual) issues.push(missingMsg);
      else if (actual !== expected) issues.push(mismatchMsg);
    };
    const checkRef = (val: string, set: { has(k: string): boolean }, missingMsg: string, unknownMsg: string) => {
      if (!val) issues.push(missingMsg);
      else if (!set.has(val)) issues.push(unknownMsg);
    };
    for (const zone of topologySpec.networkZones) {
      const cfg = switchesByZone.get(zone.key);
      if (!cfg) { issues.push(`Missing switch resource for network zone: ${zone.key}`); continue; }
      checkField(this.readString(cfg.cidr), zone.cidr, `Compiled switch resource is missing cidr for zone ${zone.key}`, `Compiled switch resource cidr mismatch for zone ${zone.key}`);
    }
    for (const host of topologySpec.hosts) {
      const cfg = hostsById.get(host.key);
      if (!cfg) { issues.push(`Missing host resource for topology host: ${host.key}`); continue; }
      checkField(this.readString(cfg.zoneKey), host.zoneKey, `Compiled host resource is missing zoneKey for host ${host.key}`, `Compiled host resource zoneKey mismatch for host ${host.key}`);
      checkField(this.readString(cfg.role), host.role, `Compiled host resource is missing role for host ${host.key}`, `Compiled host resource role mismatch for host ${host.key}`);
      checkField(this.readString(cfg.privateIp), host.privateIp, `Compiled host resource is missing privateIp for host ${host.key}`, `Compiled host resource privateIp mismatch for host ${host.key}`);
      const exposePublic = host.exposePublic ?? (host.key === topologySpec.publicEntry.hostKey);
      if ((cfg.exposePublic === true) !== exposePublic) issues.push(`Compiled host resource public access mismatch for host ${host.key}`);
    }
    for (const r of compiledSpec.resources) {
      const c = r.config;
      if (r.type === 'nat_gateway') checkRef(this.readString(c?.zoneKey), zoneKeys, `Compiled nat gateway is missing zoneKey: ${r.id}`, `Compiled nat gateway references unknown network zone: ${this.readString(c?.zoneKey)}`);
      else if (r.type === 'acl') checkRef(this.readString(c?.zoneKey), zoneKeys, `Compiled ACL is missing zoneKey: ${r.id}`, `Compiled ACL references unknown network zone: ${this.readString(c?.zoneKey)}`);
      else if (r.type === 'security_group_rule') checkRef(this.readString(c?.targetHostKey), hostKeys, `Compiled security group rule is missing targetHostKey: ${r.id}`, `Compiled security group rule references unknown host target: ${this.readString(c?.targetHostKey)}`);
      else if (r.type === 'eip') {
        const t = this.readString(c?.bindTargetType), k = this.readString(c?.bindTargetKey);
        if (!t) issues.push(`Compiled EIP is missing bindTargetType: ${r.id}`);
        if (!k) issues.push(`Compiled EIP is missing bindTargetKey: ${r.id}`);
        else if (t === 'host' && !hostKeys.has(k)) issues.push(`Compiled EIP references unknown host target: ${k}`);
        else if (t === 'nat_gateway' && !natById.has(k)) issues.push(`Compiled EIP references unknown nat gateway target: ${k}`);
      } else if (r.type === 'snat_entry') {
        checkRef(this.readString(c?.natGatewayKey), natById, `Compiled SNAT entry is missing natGatewayKey: ${r.id}`, `Compiled SNAT entry references unknown nat gateway target: ${this.readString(c?.natGatewayKey)}`);
        checkRef(this.readString(c?.sourceZoneKey), zoneKeys, `Compiled SNAT entry is missing sourceZoneKey: ${r.id}`, `Compiled SNAT entry references unknown source network zone: ${this.readString(c?.sourceZoneKey)}`);
        checkRef(this.readString(c?.eipKey), eipById, `Compiled SNAT entry is missing eipKey: ${r.id}`, `Compiled SNAT entry references unknown EIP target: ${this.readString(c?.eipKey)}`);
      } else if (r.type === 'dnat_entry') {
        checkRef(this.readString(c?.natGatewayKey), natById, `Compiled DNAT entry is missing natGatewayKey: ${r.id}`, `Compiled DNAT entry references unknown nat gateway target: ${this.readString(c?.natGatewayKey)}`);
        checkRef(this.readString(c?.eipKey), eipById, `Compiled DNAT entry is missing eipKey: ${r.id}`, `Compiled DNAT entry references unknown EIP target: ${this.readString(c?.eipKey)}`);
        const bh = this.readString(c?.backendHostKey);
        if (!bh) issues.push(`Compiled DNAT entry is missing backendHostKey: ${r.id}`);
        else if (!hostKeys.has(bh) && !containerKeys.has(bh)) issues.push(`Compiled DNAT entry references unknown backend host target: ${bh}`);
      }
    }
    if (issues.length > 0) throw new BadRequestException(issues);
  }

  private readString(value: unknown) {
    return typeof value === 'string' && value.trim().length > 0 ? value : '';
  }

  private sameOrderedValues(left: string[], right: string[]) {
    return left.length === right.length && left.every((value, index) => value === right[index]);
  }

  private async withCreatorUsername<T extends ExistingRangeTemplate>(template: T) {
    const [normalizedTemplate] = await attachCreatedByUsernames(this.prisma, [template]);
    return normalizedTemplate;
  }

  private withCreatorUsernames<T extends { creatorUserId?: string | null }>(templates: T[]) {
    return attachCreatedByUsernames(this.prisma, templates);
  }
}

function isPublishedTemplate(template: ExistingRangeTemplate) {
  return template.visibility === 'platform' && Boolean(template.currentPublishedVersionId);
}

function toRangeTemplateListItem(template: RangeTemplateDirectoryRecord, currentUser?: AuthenticatedUser) {
  const externallyPublished =
    template.visibility === 'platform' && Boolean(template.currentPublishedVersionId);
  const visibleVersion = externallyPublished
    ? template.currentPublishedVersion
    : template.currentDraftVersion ?? template.currentPublishedVersion;
  const topologyGraph = visibleVersion?.topologyGraph ?? (externallyPublished ? null : template.topologyGraph ?? null);
  const topologySpec = visibleVersion?.topologySpec ?? (externallyPublished ? null : template.topologySpec ?? null);

  return {
    id: template.id,
    name: template.name,
    createdBy: template.createdBy,
    creatorUserId: template.creatorUserId ?? null,
    ownerUserId: template.ownerUserId,
    description: template.description,
    slug: template.slug,
    cloudProvider: template.cloudProvider,
    iacType: template.iacType,
    visibility: template.visibility,
    ...(currentUser
      ? { canManage: template.ownerUserId === currentUser.id
        && (currentUser.rbacMode !== 'enforce' || currentUser.permissions?.includes('range.template.write')) }
      : {}),
    status: externallyPublished ? ('published' as const) : ('private' as const),
    revision: template.revision,
    createdAt: template.createdAt,
    updatedAt: template.updatedAt,
    nodeCount: topologyGraph && typeof topologyGraph === 'object' && Array.isArray(topologyGraph.nodes)
      ? topologyGraph.nodes.length
      : 0,
    zoneCount: Array.isArray(topologySpec?.networkZones) ? topologySpec.networkZones.length : 0,
    hostCount: Array.isArray(topologySpec?.hosts) ? topologySpec.hosts.length : 0,
  };
}
