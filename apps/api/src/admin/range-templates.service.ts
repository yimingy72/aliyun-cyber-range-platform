import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException, Optional } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { compileTemplateTopology, type ScenarioGraphDraft } from '@aliyun-cyber-range/scenario-runtime/compiled';

import { getCurrentCloudWorkspaceScope } from '../auth/cloud-workspace-scope';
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
  RangeTemplateTopologySpec,
  RangeTemplateVersionRecord,
  SaveRangeTemplateTopologyInput,
  TemplateRevisionConflictError,
  UpdateRangeTemplateMetadataInput,
} from './admin-record.types';
import { attachCreatedByUsernames } from './creator-display';
import { portableRangeTemplateGraph } from './range-template-portable-graph';
import {
  assertCompiledEcsImageSelections,
  assertTemplateContainerSecurityPolicy,
  assertTemplateStateReadyForPublish,
  isPublishedTemplate,
  toPublicTemplateView,
  toRangeTemplateListItem,
  validateOptionalJsonObject,
  validateTopologySpec,
  type EcsImageSelection,
  type TemplateAuthenticatedUser,
  type TemplateEcsImageValidationInput,
} from './range-template-validation';
import { resourceListFilter, type ResourceListFilterInput } from './resource-list-filter';
import { SystemConfigService } from './system-config.service';
import { resolveTemplateImageOsHints } from './template-image-os-hints';
import { preserveOmittedHostPasswords } from './topology-secret-preservation';

type ExistingRangeTemplate = RangeTemplateRecord;
type AuthenticatedUser = TemplateAuthenticatedUser;
type RangeTemplateView = 'platform' | 'mine';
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
  return cloudProvider === 'openstack' ? OPENSTACK_TEMPLATE_MODULE_PATH : INTERNAL_TEMPLATE_MODULE_PATH;
}

function asPlainRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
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
      return attachCreatedByUsernames(this.prisma, templates.map((t) => toRangeTemplateListItem(t)));
    }

    const view = this.normalizeView(viewText);
    const canReadOwn = this.canReadOwnTemplates(currentUser);
    if (!filter.creatorUserId && view === 'mine' && !canReadOwn) {
      throw new ForbiddenException('当前账号没有查看私有拓扑的权限。');
    }
    const visibleTemplates = await listRangeTemplateDirectoryQuery(this.prisma, {
      ...filter,
      published: Boolean(filter.creatorUserId) || view === 'platform',
      ownerUserId: canReadOwn && (filter.creatorUserId || view === 'mine') ? currentUser.id : undefined,
    });
    return attachCreatedByUsernames(this.prisma, visibleTemplates.map((t) => toRangeTemplateListItem(t, currentUser)));
  }

  async getById(id: string, currentUser?: AuthenticatedUser) {
    const existingTemplate = await this.requireTemplateById(id, false);
    if (!currentUser) {
      return toPublicTemplateView(await this.withCreatorUsername(existingTemplate));
    }

    this.assertTemplateReadable(existingTemplate, currentUser);
    if (!this.isSharedTemplateConsumer(existingTemplate, currentUser)) {
      return toPublicTemplateView(await this.withCreatorUsername(existingTemplate), undefined, currentUser);
    }

    const sourceVersion = await this.resolveTemplateConsumptionVersion(existingTemplate, currentUser);
    if (!sourceVersion) {
      throw new ConflictException('Shared template must be published before other users can consume it');
    }
    return toPublicTemplateView(await this.withCreatorUsername(existingTemplate), sourceVersion, currentUser);
  }

  async create(input: CreateRangeTemplateRequest, currentUser?: AuthenticatedUser) {
    const workspaceScope = getCurrentCloudWorkspaceScope();
    const cloudProvider = workspaceScope && !('system' in workspaceScope) ? workspaceScope.provider : 'alibaba_cloud';
    const slug = this.buildServerTemplateSlug(input.name);
    const topology = await this.normalizeTopologyMetadata(
      input, { name: input.name, slug, version: INTERNAL_TEMPLATE_VERSION }, currentUser,
    );
    await this.validateTopologyPayload(topology, currentUser);

    const template = await this.adminTx.createRangeTemplate({
      name: input.name, description: input.description, createdBy: currentUser?.id ?? 'admin',
      creatorUserId: currentUser?.id ?? null, ownerUserId: currentUser?.id ?? null,
      slug, version: INTERNAL_TEMPLATE_VERSION, cloudProvider, iacType: 'opentofu',
      modulePathOrRef: resolveTemplateModulePath(cloudProvider), ...topology,
      variableSchema: input.variableSchema ?? {}, outputSchema: input.outputSchema ?? {},
      defaultNetworkPolicy: input.defaultNetworkPolicy, visibility: 'private',
    });
    return toPublicTemplateView(await this.withCreatorUsername(template), undefined, currentUser);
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
      compiled = compileTemplateTopology(graph, {
        ...frozen, name: input.name, slug, version: INTERNAL_TEMPLATE_VERSION,
        description: input.description ?? '', iacType: 'opentofu',
      }, imageOsHints);
    } catch (error) {
      throw new BadRequestException(error instanceof Error ? error.message : 'Invalid instance draft');
    }

    const topology = JSON.parse(JSON.stringify(compiled));
    await this.validateTopologyPayload(topology, currentUser);
    await this.assertTemplateEcsImageSelections(topology, currentUser);
    const scope = getCurrentCloudWorkspaceScope();
    for (const node of graph.nodes) {
      if (node.kind !== 'ecs') continue;
      const asset = await getPlatformImageAssetByIdQuery(this.prisma, node.platformImageAssetId!);
      if (!asset || asset.provider !== frozen.cloudProvider || asset.regionId !== frozen.defaultRegion
        || (asset.accountUid && (!scope || 'system' in scope || asset.accountUid !== scope.accountUid))) {
        throw new ConflictException('镜像账号或地域与实例原部署不一致，请重新选择原地域镜像。');
      }
    }
    return {
      ...topology, name: input.name, description: input.description, slug, version: INTERNAL_TEMPLATE_VERSION,
      cloudProvider: frozen.cloudProvider, iacType: 'opentofu', modulePathOrRef: frozen.modulePathOrRef,
      createdBy: currentUser.id, creatorUserId: currentUser.id, ownerUserId: currentUser.id,
      visibility: 'private', variableSchema: {}, outputSchema: {},
    };
  }

  async clone(id: string, currentUser?: AuthenticatedUser, usePublishedVersion = false) {
    const existingTemplate = await this.requireTemplateById(id);
    const sourceVersion = await this.resolveTemplateConsumptionVersion(existingTemplate, currentUser, usePublishedVersion);
    const allowFallback = !usePublishedVersion && !this.isSharedTemplateConsumer(existingTemplate, currentUser);
    const pick = <K extends keyof RangeTemplateVersionRecord & keyof ExistingRangeTemplate>(key: K) =>
      sourceVersion?.[key] ?? (allowFallback ? existingTemplate[key] : undefined) ?? undefined;

    const topologySpec = sourceVersion?.topologySpec ?? (allowFallback ? existingTemplate.topologySpec : null);
    const modulePathOrRef = sourceVersion?.modulePathOrRef ?? (allowFallback ? existingTemplate.modulePathOrRef : null);
    if (!topologySpec) throw new BadRequestException('Template topology spec not found');
    if (!modulePathOrRef) throw new BadRequestException('Template module path not found');

    const topologyGraph = pick('topologyGraph');
    const scenarioTemplateSpec = pick('scenarioTemplateSpec');
    const compiledProvisionSpec = pick('compiledProvisionSpec');
    const compiledSpec = pick('compiledSpec');

    await this.assertTemplateEcsImageSelections(
      { topologyGraph, topologySpec, scenarioTemplateSpec, compiledProvisionSpec, compiledSpec },
      currentUser,
    );

    const template = await this.adminTx.createRangeTemplate({
      name: `${existingTemplate.name} 副本`,
      createdBy: currentUser?.id ?? existingTemplate.createdBy,
      creatorUserId: currentUser?.id ?? null,
      ownerUserId: currentUser?.id ?? existingTemplate.ownerUserId,
      description: existingTemplate.description ?? undefined,
      slug: `${existingTemplate.slug}-copy-${randomUUID().slice(0, 8)}`,
      visibility: 'private',
      version: sourceVersion?.version ?? existingTemplate.version,
      cloudProvider: existingTemplate.cloudProvider,
      iacType: existingTemplate.iacType,
      modulePathOrRef, topologySpec, topologyGraph, scenarioTemplateSpec, compiledProvisionSpec, compiledSpec,
      variableSchema: sourceVersion?.variableSchema ?? (allowFallback ? existingTemplate.variableSchema : {}),
      outputSchema: sourceVersion?.outputSchema ?? (allowFallback ? existingTemplate.outputSchema : {}),
      defaultNetworkPolicy: pick('defaultNetworkPolicy'),
    });
    return toPublicTemplateView(await this.withCreatorUsername(template), undefined, currentUser);
  }

  async validateAndSave(id: string, input: SaveRangeTemplateTopologyInput, currentUser?: AuthenticatedUser) {
    const existingTemplate = await this.requireTemplateById(id);
    if (currentUser) this.assertTemplateOwner(existingTemplate, currentUser);
    const topology = await this.normalizeAndValidateTopology(existingTemplate, input, currentUser);

    try {
      const template = await this.adminTx.saveRangeTemplateTopology(id, { ...topology, expectedRevision: input.expectedRevision });
      return toPublicTemplateView(await this.withCreatorUsername(template), undefined, currentUser);
    } catch (error) {
      this.rethrowRevisionConflict(error);
    }
  }

  async prepareTopologySave(
    id: string,
    input: SaveRangeTemplateTopologyInput,
    currentUser?: AuthenticatedUser,
  ): Promise<TemplateTopologyPayload> {
    const existingTemplate = await this.requireTemplateById(id);
    if (currentUser) this.assertTemplateOwner(existingTemplate, currentUser);
    return this.normalizeAndValidateTopology(existingTemplate, input, currentUser);
  }

  async updateMetadata(id: string, input: UpdateRangeTemplateMetadataInput, currentUser?: AuthenticatedUser) {
    const existingTemplate = await this.requireTemplateById(id);
    if (currentUser) this.assertTemplateOwner(existingTemplate, currentUser);

    try {
      const template = await this.adminTx.updateRangeTemplateMetadata(id, input);
      return toPublicTemplateView(await this.withCreatorUsername(template), undefined, currentUser);
    } catch (error) {
      this.rethrowRevisionConflict(error);
    }
  }

  async returnToPrivate(id: string, expectedRevision: number, currentUser?: AuthenticatedUser) {
    const existingTemplate = await this.requireTemplateById(id);
    if (currentUser) this.assertTemplateOwnerOrModerator(existingTemplate, currentUser);

    try {
      const template = await this.adminTx.unshareRangeTemplate(id, expectedRevision);
      if (currentUser && !this.isTemplateOwner(existingTemplate, currentUser)) {
        const published = toRangeTemplateListItem(existingTemplate, currentUser);
        return { ...published, visibility: 'private' as const, status: 'private' as const, revision: template.revision };
      }
      return toPublicTemplateView(await this.withCreatorUsername(template), undefined, currentUser);
    } catch (error) {
      this.rethrowRevisionConflict(error);
    }
  }

  async publishToPlatform(id: string, expectedRevision: number, currentUser?: AuthenticatedUser) {
    const existingTemplate = await this.requireTemplateById(id);
    if (currentUser) this.assertTemplateOwner(existingTemplate, currentUser);

    const draftInput = this.getCurrentDraftTemplateEcsImageValidationInput(existingTemplate);
    await this.assertTemplateEcsImageSelections(draftInput, currentUser, { requirePlatformVisibility: true });
    this.assertTemplateReadyForPublish(existingTemplate);
    this.assertTemplateContainerSecurityPolicy(draftInput, currentUser);

    try {
      const template = await this.adminTx.publishRangeTemplateToPlatform(id, expectedRevision);
      return toPublicTemplateView(await this.withCreatorUsername(template), undefined, currentUser);
    } catch (error) {
      this.rethrowRevisionConflict(error);
    }
  }

  async delete(id: string, currentUser?: AuthenticatedUser) {
    const existingTemplate = await this.requireTemplateById(id);
    if (currentUser) this.assertTemplateOwnerOrModerator(existingTemplate, currentUser);

    const linkedInstances = await this.prisma.rangeInstance.findMany({ where: { templateId: id }, orderBy: { createdAt: 'desc' } });
    if (linkedInstances.some((instance) => instance.status !== 'destroyed')) {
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
      await this.adminTx.deleteRangeTemplate(
        id,
        currentUser && !this.isTemplateOwner(existingTemplate, currentUser) ? existingTemplate.revision : undefined,
      );
    } catch (error) {
      const code = error && typeof error === 'object' && 'code' in error ? (error as { code?: unknown }).code : undefined;
      if (code === 'P2025') throw new ConflictException('模板发布状态或版本已变化，请刷新后重试。');
      if (code === 'P2003') throw new ConflictException('Range template cannot be deleted while instances still reference it');
      throw error;
    }
  }

  async resolveTemplateConsumptionVersion(
    template: ExistingRangeTemplate,
    currentUser?: AuthenticatedUser,
    usePublishedVersion = false,
  ): Promise<RangeTemplateVersionRecord | null> {
    if (!usePublishedVersion && (!currentUser || this.isOwnerWithPrivateRead(template, currentUser))) {
      return (
        (await this.resolveVersionRecord(template.currentDraftVersion, template.currentDraftVersionId)) ??
        (await this.resolveVersionRecord(template.currentPublishedVersion, template.currentPublishedVersionId))
      );
    }

    if (currentUser) this.assertTemplateReadable(template, currentUser);
    if (!isPublishedTemplate(template)) throw new ConflictException('模板已回退为私有，请刷新平台拓扑。');

    const publishedVersion = await this.resolveVersionRecord(template.currentPublishedVersion, template.currentPublishedVersionId);
    if (!publishedVersion) {
      throw new ConflictException('Shared template must be published before other users can consume it');
    }
    return publishedVersion;
  }

  private async requireTemplateById(id: string, includeVersions = true): Promise<ExistingRangeTemplate> {
    const existing = await getRangeTemplateByIdQuery(this.prisma, id, includeVersions);
    if (!existing) throw new NotFoundException('Range template not found');
    return existing;
  }

  private async resolveVersionRecord(
    inlineVersion: RangeTemplateVersionRecord | null | undefined,
    versionId: string | null | undefined,
  ): Promise<RangeTemplateVersionRecord | null> {
    if (inlineVersion) return inlineVersion;
    if (!versionId) return null;
    return this.prisma.rangeTemplateVersion.findUnique({ where: { id: versionId } }) as unknown as Promise<RangeTemplateVersionRecord | null>;
  }

  private normalizeView(viewText?: string): RangeTemplateView {
    if (!viewText || viewText === 'mine') return 'mine';
    if (viewText === 'platform') return viewText;
    throw new BadRequestException('view must be one of: platform, mine');
  }

  private canReadOwnTemplates(currentUser: AuthenticatedUser): boolean {
    return currentUser.rbacMode !== 'enforce' || Boolean(currentUser.permissions?.includes('range.template.private.read'));
  }

  private isTemplateOwner(template: ExistingRangeTemplate, currentUser: AuthenticatedUser): boolean {
    return template.ownerUserId === currentUser.id;
  }

  private isOwnerWithPrivateRead(template: ExistingRangeTemplate, currentUser: AuthenticatedUser): boolean {
    return this.isTemplateOwner(template, currentUser) && this.canReadOwnTemplates(currentUser);
  }

  private assertTemplateReadable(template: ExistingRangeTemplate, currentUser: AuthenticatedUser): void {
    if (this.isOwnerWithPrivateRead(template, currentUser) || isPublishedTemplate(template)) return;
    throw new ForbiddenException('Template access denied');
  }

  private assertTemplateOwner(template: ExistingRangeTemplate, currentUser: AuthenticatedUser): void {
    if (!this.isTemplateOwner(template, currentUser)) throw new ForbiddenException('Template access denied');
  }

  private assertTemplateOwnerOrModerator(template: ExistingRangeTemplate, currentUser: AuthenticatedUser): void {
    if (currentUser.role === 'admin' && isPublishedTemplate(template)) return;
    this.assertTemplateOwner(template, currentUser);
  }

  private isSharedTemplateConsumer(template: ExistingRangeTemplate, currentUser?: AuthenticatedUser): boolean {
    return Boolean(currentUser && !this.isOwnerWithPrivateRead(template, currentUser) && template.visibility === 'platform');
  }

  private buildServerTemplateSlug(name: string): string {
    const base = name.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'scenario';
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
    validateTopologySpec(input.topologySpec, cloudProvider);
    const selections = await this.assertTopologyGraphEcsImageSelections(input.topologyGraph, currentUser, input.topologySpec);
    const regionId = Object.values(selections)[0]?.regionId;
    const systemDefaults = this.systemConfigService ? await this.getTemplatePlacementDefaults(regionId) : null;
    const modulePathOrRef = resolveTemplateModulePath(cloudProvider);

    const scenarioMetadata = asPlainRecord(input.scenarioTemplateSpec.metadata);
    const scenarioTopology = asPlainRecord(input.scenarioTemplateSpec.topology);
    const compiledIdentity = asPlainRecord(input.compiledProvisionSpec.identity);
    const compiledTopology = asPlainRecord(input.compiledProvisionSpec.topology);
    const placementDefaults = systemDefaults
      ? { defaultRegion: systemDefaults.defaultRegion, defaultZoneId: systemDefaults.defaultZoneId }
      : {};

    const normalized: TemplateTopologyPayload = {
      topologySpec: input.topologySpec,
      topologyGraph: input.topologyGraph,
      scenarioTemplateSpec: {
        ...input.scenarioTemplateSpec,
        topology: { ...scenarioTopology, ...placementDefaults },
        metadata: { ...scenarioMetadata, name: identity.name, slug: identity.slug, version: identity.version, cloudProvider, iacType: 'opentofu' },
      },
      compiledProvisionSpec: {
        ...input.compiledProvisionSpec,
        topology: { ...compiledTopology, ...placementDefaults },
        identity: { ...compiledIdentity, templateSlug: identity.slug, templateVersion: identity.version, cloudProvider, iacType: 'opentofu' },
      },
      compiledSpec: input.compiledSpec,
    };

    // Only the graph and display metadata are inputs; executable snapshots must match the server compiler.
    assertCompiledEcsImageSelections(normalized, selections);
    const compilationMetadata: Parameters<typeof compileTemplateTopology>[1] = {
      name: identity.name, slug: identity.slug, version: identity.version, cloudProvider, iacType: 'opentofu', modulePathOrRef,
      ...(typeof scenarioMetadata.description === 'string' ? { description: scenarioMetadata.description } : {}),
      primaryVpcCidr: input.topologySpec.vpcCidr,
      ...(Array.isArray(scenarioTopology.secondaryVpcCidrs) ? { secondaryVpcCidrs: scenarioTopology.secondaryVpcCidrs as string[] } : {}),
      ...placementDefaults,
      publicEntryProtocols: input.topologySpec.publicEntry.protocols,
    };
    const imageOsHints = await resolveTemplateImageOsHints(this.prisma, input.topologyGraph as Record<string, unknown>, sourceGraph);
    let compiled: ReturnType<typeof compileTemplateTopology>;
    try {
      compiled = compileTemplateTopology(input.topologyGraph as ScenarioGraphDraft, compilationMetadata, imageOsHints);
    } catch (error) {
      throw new BadRequestException(error instanceof Error ? error.message : 'Invalid template topology graph');
    }

    const canonical = JSON.parse(JSON.stringify(compiled)) as TemplateTopologyPayload;
    canonical.compiledProvisionSpec.topology = { ...asPlainRecord(canonical.compiledProvisionSpec.topology), ...placementDefaults };
    for (const key of ['topologySpec', 'scenarioTemplateSpec', 'compiledProvisionSpec', 'compiledSpec'] as const) {
      if (!isDeepStrictEqual(JSON.parse(JSON.stringify(normalized[key])), canonical[key])) {
        throw new BadRequestException(`${key} does not match topologyGraph`);
      }
    }
    const preserved = preserveOmittedHostPasswords(sourceGraph, input.topologyGraph);
    if (preserved !== input.topologyGraph) {
      Object.assign(canonical, JSON.parse(JSON.stringify(compileTemplateTopology(preserved as ScenarioGraphDraft, compilationMetadata, imageOsHints))));
      canonical.compiledProvisionSpec.topology = { ...asPlainRecord(canonical.compiledProvisionSpec.topology), ...placementDefaults };
    }
    return {
      ...canonical,
      topologyGraph: { ...canonical.topologyGraph, ...(input.topologyGraph.viewport ? { viewport: input.topologyGraph.viewport } : {}) },
    };
  }

  private async normalizeAndValidateTopology(
    template: ExistingRangeTemplate,
    input: TemplateTopologyPayload,
    currentUser?: AuthenticatedUser,
  ) {
    const topology = await this.normalizeTopologyMetadata(
      input,
      { name: template.name, slug: template.slug, version: template.version },
      currentUser,
      template.currentDraftVersion?.topologyGraph ?? template.topologyGraph,
    );
    await this.validateTopologyPayload(topology, currentUser);
    return topology;
  }

  private async getTemplatePlacementDefaults(regionId?: string) {
    const snapshot = typeof this.systemConfigService!.getExecutionAccountContext === 'function'
      ? await this.systemConfigService!.getExecutionAccountContext({ regionId })
      : await this.systemConfigService!.getSnapshot();
    if (!snapshot.defaultRegion || !snapshot.defaultZoneId) {
      throw new BadRequestException('无法核实所选镜像的部署区域和可用区。');
    }
    return snapshot;
  }

  private getCurrentDraftTemplateEcsImageValidationInput(template: ExistingRangeTemplate): TemplateEcsImageValidationInput {
    const draft = template.currentDraftVersion;
    return {
      topologyGraph: draft?.topologyGraph ?? template.topologyGraph ?? undefined,
      topologySpec: draft?.topologySpec ?? template.topologySpec,
      scenarioTemplateSpec: draft?.scenarioTemplateSpec ?? template.scenarioTemplateSpec ?? undefined,
      compiledProvisionSpec: draft?.compiledProvisionSpec ?? template.compiledProvisionSpec ?? undefined,
      compiledSpec: draft?.compiledSpec ?? template.compiledSpec ?? undefined,
    };
  }

  async assertTemplateEcsImageSelections(
    input: TemplateEcsImageValidationInput,
    currentUser?: AuthenticatedUser,
    options?: { requirePlatformVisibility?: boolean },
  ) {
    const selections = await this.assertTopologyGraphEcsImageSelections(input.topologyGraph, currentUser, input.topologySpec, options);
    assertCompiledEcsImageSelections(input, selections);
    return Object.values(selections)[0]?.regionId;
  }

  private async validateTopologyPayload(input: TemplateTopologyPayload, currentUser?: AuthenticatedUser) {
    const scenarioMetadata = asPlainRecord(input.scenarioTemplateSpec?.metadata);
    const workspaceScope = getCurrentCloudWorkspaceScope();
    const cloudProvider = typeof scenarioMetadata.cloudProvider === 'string'
      ? scenarioMetadata.cloudProvider
      : workspaceScope && !('system' in workspaceScope) ? workspaceScope.provider : undefined;

    validateTopologySpec(input.topologySpec, cloudProvider);
    validateOptionalJsonObject(input.topologyGraph, 'topologyGraph');
    validateOptionalJsonObject(input.scenarioTemplateSpec, 'scenarioTemplateSpec');
    validateOptionalJsonObject(input.compiledProvisionSpec, 'compiledProvisionSpec');
    validateOptionalJsonObject(input.compiledSpec, 'compiledSpec');

    assertTemplateStateReadyForPublish({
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
    assertTemplateContainerSecurityPolicy(input, currentUser);
  }

  private rethrowRevisionConflict(error: unknown): never {
    if (error instanceof TemplateRevisionConflictError || (error instanceof Error && error.message === 'TEMPLATE_REVISION_CONFLICT')) {
      throw new ConflictException('Template changed since it was loaded; refresh and try again');
    }
    throw error;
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

    const ecsNodes: Array<{ node: Record<string, unknown>; nodeData: Record<string, unknown>; assetId: string }> = [];
    const uniqueAssetIds = new Set<string>();
    for (const nodeValue of nodes) {
      if (!nodeValue || typeof nodeValue !== 'object') continue;
      const node = nodeValue as Record<string, unknown>;
      const nodeData = node.data && typeof node.data === 'object' ? (node.data as Record<string, unknown>) : node;
      if ((typeof node.kind === 'string' ? node.kind : nodeData.kind) !== 'ecs') continue;
      const assetId = typeof nodeData.platformImageAssetId === 'string' ? nodeData.platformImageAssetId.trim() : '';
      if (assetId) uniqueAssetIds.add(assetId);
      ecsNodes.push({ node, nodeData, assetId });
    }

    const assets = new Map<string, PlatformImageAssetRecord | null>(
      await Promise.all([...uniqueAssetIds].map(async (assetId) => [assetId, await getPlatformImageAssetByIdQuery(this.prisma, assetId)] as const)),
    );

    for (const { node, nodeData, assetId: platformImageAssetId } of ecsNodes) {
      const label = (typeof node.label === 'string' && node.label.trim())
        || (typeof nodeData.label === 'string' && nodeData.label.trim())
        || (typeof node.id === 'string' && node.id) || 'ECS';
      if (!platformImageAssetId) throw new BadRequestException(`${label} 请选择镜像`);
      const asset = assets.get(platformImageAssetId);
      if (
        !asset ||
        !asset.enabled ||
        (workspace &&
          !('system' in workspace) &&
          (asset.provider !== workspace.provider || (asset.accountUid && asset.accountUid !== workspace.accountUid)))
      ) {
        throw new BadRequestException(`${label} 选择的镜像不可用`);
      }
      if (currentUser && asset.visibility !== 'platform' && asset.ownerUserId !== currentUser.id) throw new ForbiddenException(`${label} 无权使用所选镜像`);
      if (options?.requirePlatformVisibility && asset.visibility !== 'platform') throw new ForbiddenException(`${label} 选择的镜像未发布到平台`);
      if (options?.requiredRegion && asset.regionId !== options.requiredRegion) {
        throw new BadRequestException(`${label} 的镜像位于 ${asset.regionId}，请选用实例部署区域 ${options.requiredRegion} 的镜像。`);
      }
      if (first && first.region !== asset.regionId) {
        throw new BadRequestException(`${first.label} 的镜像位于 ${first.region}，${label} 的镜像位于 ${asset.regionId}。同一编排须选择同一区域的镜像。`);
      }
      first ??= { region: asset.regionId, label };

      const selectedImageId = typeof nodeData.imageId === 'string' ? nodeData.imageId.trim() : '';
      const strategy = asPlainRecord(nodeData.imageStrategy);
      const strategyImageId = typeof strategy.imageId === 'string' ? strategy.imageId.trim() : '';
      if (selectedImageId !== asset.imageId || strategyImageId !== asset.imageId) {
        throw new BadRequestException(`${label} 的镜像配置与所选镜像不一致`);
      }
      const hostKey = typeof node.id === 'string' ? node.id.trim() : '';
      if (hostKey) selectedImageIds[hostKey] = { regionId: asset.regionId, platformImageAssetId, imageId: asset.imageId };
    }
    for (const host of topologySpec?.hosts ?? []) {
      if (!selectedImageIds[host.key]?.imageId) throw new BadRequestException(`${host.name || host.key} 请选择镜像`);
    }
    return selectedImageIds;
  }

  private assertTemplateReadyForPublish(existingTemplate: ExistingRangeTemplate) {
    const draft = existingTemplate.currentDraftVersion;
    const scenarioTemplateSpec = draft?.scenarioTemplateSpec ?? existingTemplate.scenarioTemplateSpec;
    const topologySpec = draft?.topologySpec ?? existingTemplate.topologySpec;
    if (!topologySpec && !scenarioTemplateSpec) throw new BadRequestException('Template topology spec not found');
    assertTemplateStateReadyForPublish({
      scenarioTemplateSpec,
      compiledProvisionSpec: draft?.compiledProvisionSpec ?? existingTemplate.compiledProvisionSpec,
      topologySpec,
      compiledSpec: draft?.compiledSpec as RangeTemplateCompiledSpec | null | undefined,
      cloudProvider: existingTemplate.cloudProvider,
    });
  }

  private async withCreatorUsername<T extends ExistingRangeTemplate>(template: T) {
    const [normalizedTemplate] = await attachCreatedByUsernames(this.prisma, [template]);
    return normalizedTemplate;
  }
}
