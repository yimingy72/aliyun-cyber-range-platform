import { BadRequestException, ConflictException, ForbiddenException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { Prisma } from '@aliyun-cyber-range/database/generated/client';
import { compileTemplateTopology, type ScenarioGraphDraft, type TemplateAuthoringMetadata } from '@aliyun-cyber-range/scenario-runtime/compiled';
import type { SessionUserProfile } from '../auth/admin-auth.types';
import { getCurrentCloudWorkspaceId, runInCloudWorkspace } from '../auth/cloud-workspace-scope';
import { readOptionalString, readRecord } from '../common/value-parsers';
import { getPlatformImageAssetByIdQuery, getRangeTemplateByIdQuery } from '../database/admin-queries';
import type { AdminTransactionsService } from '../database/admin-transactions.service';
import type { PrismaService } from '../database/prisma.service';
import { compiledInstanceTopology } from '../provisioning/compiled-instance-topology';
import { createOpenStackClientForProvisioning } from '../provisioning/openstack-flavor-scheduler';
import type { TeachingMaintenanceAccess, TeachingMaintenanceTarget } from '../teaching/teaching-maintenance-access';
import { teachingGraphDiff, teachingGraphDraft, teachingGraphFields } from '../teaching/teaching-topology-draft';
import { teachingRuntimeTopology } from '../teaching/teaching-runtime-topology';
import type {
  CloudImageSnapshotRecord,
  RangeInstanceRecord,
  RangeRuntimeCredentials,
  RangeTemplateCompiledSpec,
  RangeTemplateTopologySpec,
  RangeTemplateVersionRecord,
} from './admin-record.types';
import { buildAliyunSignedRpcQuery } from './aliyun-rpc-client';
import { generateAliyunEcsPassword } from './ecs-password-generator';
import { publicPowerControl, type InstancePowerControl } from './instance-power-types';
import type { OpenStackTargetAccessMode } from './openstack-types';
import type { PlatformAccessEntry, PlatformPortMappingService } from './platform-port-mapping.service';
import { rangeChangeDigest } from './range-draft-change-policy';
import { portableRangeTemplateGraph } from './range-template-portable-graph';
import type { RangeTemplatesService } from './range-templates.service';
import type { SystemConfigService } from './system-config.service';
import { resolveTemplateImageOsHints } from './template-image-os-hints';

export function normalizeJsonRecord(value: Record<string, unknown>): Record<string, unknown> {
  return JSON.parse(JSON.stringify(value)) as Record<string, unknown>;
}

export function readDraftViewport(value: Record<string, unknown>): { x: number; y: number; zoom: number } | null {
  const viewport = readRecord(value.viewport);
  const x = viewport?.x, y = viewport?.y, zoom = viewport?.zoom;
  if (typeof x !== 'number' || typeof y !== 'number' || typeof zoom !== 'number' || !Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(zoom) || zoom <= 0) {
    return null;
  }
  return { x, y, zoom };
}

export function readPublicEntryProtocols(topologySpec: Record<string, unknown> | null | undefined) {
  const protocols = readRecord(topologySpec?.publicEntry)?.protocols;
  return Array.isArray(protocols) ? (protocols as TemplateAuthoringMetadata['publicEntryProtocols']) : undefined;
}

export function resolveFrozenSourceTopologySpec(sourceTemplateVersion: RangeTemplateVersionRecord | null | undefined): RangeTemplateTopologySpec | null {
  if (!sourceTemplateVersion) return null;
  return (
    compiledInstanceTopology(sourceTemplateVersion.compiledProvisionSpec, sourceTemplateVersion.compiledSpec as RangeTemplateCompiledSpec | null) ??
    sourceTemplateVersion.topologySpec
  );
}

export function toRangeInstanceListItem(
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
    templateNameSnapshot: instance.templateNameSnapshot?.trim() || (instance.templateId ? templateNameById.get(instance.templateId) ?? null : null),
    createdAt: instance.createdAt,
    expiresAt: instance.expiresAt ?? null,
    lastJobId: instance.lastJobId,
    powerControl: publicPowerControl(instance.powerControl),
    errorSummary: instance.errorSummary ?? null,
    dnatPublicIp: instance.accessEntry?.publicIp?.trim() || null,
  };
}

export function topologyHasDnatEntries(input: {
  compiledProvisionSpec?: Record<string, unknown> | null;
  compiledSpec?: Record<string, unknown> | RangeTemplateCompiledSpec | null;
  topologyGraph?: Record<string, unknown> | null;
}): boolean {
  if (Array.isArray(input.compiledProvisionSpec?.dnatEntries) && input.compiledProvisionSpec.dnatEntries.length > 0) return true;
  const compiledResources = input.compiledSpec && 'resources' in input.compiledSpec ? input.compiledSpec.resources : null;
  if (Array.isArray(compiledResources) && compiledResources.some((r) => Boolean(r && typeof r === 'object' && (r as { type?: unknown }).type === 'dnat_entry'))) return true;
  const graphNodes = input.topologyGraph?.nodes;
  return (
    Array.isArray(graphNodes) &&
    graphNodes.some((node) => {
      const record = readRecord(node);
      if (!record) return false;
      const data = readRecord(record.data);
      return record.kind === 'dnat' || (Array.isArray(data?.dnatEntries) && data.dnatEntries.length > 0);
    })
  );
}

export function isRangeInstanceHistoryStatus(status: string): boolean {
  return status === 'destroyed' || status === 'create_failed';
}

export async function readOpenStackRangePortAccess(
  portMappings: PlatformPortMappingService | undefined,
  instance: Pick<RangeInstanceRecord, 'id' | 'cloudProvider' | 'cloudWorkspaceId'>,
  includeMappings: boolean,
): Promise<{ targetAccessMode: OpenStackTargetAccessMode; accessMode: OpenStackTargetAccessMode; platformPortMappings: PlatformAccessEntry[] } | undefined> {
  const wsId = instance.cloudWorkspaceId ?? getCurrentCloudWorkspaceId() ?? null;
  if (instance.cloudProvider !== 'openstack' || !wsId || !portMappings) return undefined;
  const [cfg, grouped] = await Promise.all([
    portMappings.resolveWorkspaceAccessConfig(wsId),
    includeMappings
      ? portMappings.listActiveMappingsForResources(wsId, ['range_dnat', 'range_vm'], [instance.id])
      : Promise.resolve(new Map<string, PlatformAccessEntry[]>()),
  ]).catch(() => [null, null] as const);
  if (!cfg || !grouped) return undefined;
  return { targetAccessMode: cfg.targetAccessMode, accessMode: cfg.targetAccessMode, platformPortMappings: includeMappings ? (grouped.get(instance.id) ?? []) : [] };
}

export async function resolveRangeNodeFacts(
  systemConfigService: SystemConfigService,
  instance: RangeInstanceRecord | null,
): Promise<{ nodeStatuses: Record<string, string> | null; nodeBillingTags: Record<string, Record<string, string>> | null }> {
  const hostIds = instance?.resourceSummary?.hostIds ?? null;
  if (!hostIds || Object.keys(hostIds).length === 0) return { nodeStatuses: null, nodeBillingTags: null };
  try {
    const frozen = instance?.resourceSummary?.executionContext;
    const accountContext = frozen?.cloudAccountContextId
      ? await systemConfigService.getExecutionAccountContext({ cloudAccountContextId: frozen.cloudAccountContextId })
      : process.env.NODE_ENV === 'test' ? await systemConfigService.getAccountContext() : null;
    if (!accountContext || (frozen && (frozen.cloudAccountUid !== accountContext.accountUid || frozen.regionId !== accountContext.defaultRegion))) {
      return { nodeStatuses: null, nodeBillingTags: null };
    }
    const instanceIds = Object.values(hostIds).filter((value): value is string => Boolean(value));
    if (instanceIds.length === 0) return { nodeStatuses: null, nodeBillingTags: null };

    if (accountContext.provider === 'openstack') {
      if (!accountContext.providerConfig) return { nodeStatuses: null, nodeBillingTags: null };
      const client = createOpenStackClientForProvisioning(accountContext);
      const servers = await Promise.all(
        Object.entries(hostIds).map(async ([hostKey, serverId]) => [hostKey, await client.getServer(serverId, accountContext.defaultRegion)] as const),
      );
      const mapStatus = (status: string) => {
        const upper = status.trim().toUpperCase();
        if (upper === 'ACTIVE') return 'Running';
        if (upper === 'SHUTOFF' || upper === 'SHELVED' || upper === 'SHELVED_OFFLOADED') return 'Stopped';
        if (upper === 'BUILD' || upper === 'REBOOT' || upper === 'HARD_REBOOT') return 'Starting';
        return status;
      };
      return {
        nodeStatuses: Object.fromEntries(servers.flatMap(([key, server]) => (server ? [[key, mapStatus(server.status)]] : []))),
        nodeBillingTags: Object.fromEntries(servers.flatMap(([key, server]) => (server ? [[key, server.metadata]] : []))),
      };
    }

    const query = buildAliyunSignedRpcQuery({
      action: 'DescribeInstances',
      accessKeyId: accountContext.accessKeyId,
      accessKeySecret: accountContext.accessKeySecret,
      service: 'ecs',
      regionId: accountContext.defaultRegion,
      parameters: { InstanceIds: JSON.stringify(instanceIds) },
    });
    const response = await fetch(`https://ecs.${accountContext.defaultRegion}.aliyuncs.com/?${query}`, { method: 'GET', headers: { Accept: 'application/json' } });
    if (!response.ok) throw new Error(`Aliyun DescribeInstances request failed with status ${response.status}`);
    type AliyunTagEntry = { TagKey?: string; TagValue?: string };
    type AliyunInstanceEntry = {
      InstanceId?: string;
      Status?: string;
      Tags?: { Tag?: AliyunTagEntry[] | AliyunTagEntry };
    };
    const payload = (await response.json()) as {
      Instances?: { Instance?: AliyunInstanceEntry[] | AliyunInstanceEntry };
    };
    const items = payload.Instances?.Instance;
    const normalized = Array.isArray(items) ? items : items ? [items] : [];
    const statusById = new Map(normalized.filter((i) => typeof i?.InstanceId === 'string' && typeof i?.Status === 'string').map((i) => [i.InstanceId!, i.Status!]));
    const allowedTags = ['PlatformUserId', 'RangeInstanceId', 'SingleInstanceBatchId', 'CreatedBy', 'PlatformScope'];
    const tagsById = new Map(
      normalized.filter((i) => typeof i?.InstanceId === 'string').map((i) => {
        const entries = i.Tags?.Tag;
        const tags = new Map((Array.isArray(entries) ? entries : entries ? [entries] : []).map((t) => [t.TagKey, t.TagValue]));
        return [i.InstanceId!, Object.fromEntries(allowedTags.flatMap((key) => (typeof tags.get(key) === 'string' ? [[key, tags.get(key)!]] : [])))];
      }),
    );
    return {
      nodeStatuses: Object.fromEntries(Object.entries(hostIds).flatMap(([nodeId, cid]) => (statusById.has(cid) ? [[nodeId, statusById.get(cid)!]] : []))),
      nodeBillingTags: Object.fromEntries(Object.entries(hostIds).flatMap(([nodeId, cid]) => (tagsById.has(cid) ? [[nodeId, tagsById.get(cid)!]] : []))),
    };
  } catch {
    return { nodeStatuses: null, nodeBillingTags: null };
  }
}

export async function resolveRangeRuntimeCredentials(
  prisma: PrismaService,
  runtimeScenarioTemplateSpec: Record<string, unknown> | null,
  previous?: RangeRuntimeCredentials | null,
): Promise<RangeRuntimeCredentials | null> {
  const hosts = Array.isArray(runtimeScenarioTemplateSpec?.hosts) ? runtimeScenarioTemplateSpec.hosts : [];
  if (hosts.length === 0) return null;
  const isScenarioHost = (v: unknown): v is { key: string; accountPreset?: { password?: unknown } } => {
    if (!v || typeof v !== 'object') return false;
    const candidate = v as { key?: unknown; accountPreset?: unknown };
    return (
      typeof candidate.key === 'string' &&
      (candidate.accountPreset === undefined ||
        (candidate.accountPreset !== null && typeof candidate.accountPreset === 'object'))
    );
  };
  const pendingHosts = hosts.filter((host) => isScenarioHost(host) && !previous?.[host.key]);
  const uniqueAssetIds = [
    ...new Set(
      pendingHosts
        .map((h) => (h as Record<string, unknown>).platformImageAssetId)
        .filter((id): id is string => typeof id === 'string' && id.length > 0),
    ),
  ];
  const assetsById = new Map(await Promise.all(uniqueAssetIds.map(async (id) => [id, await getPlatformImageAssetByIdQuery(prisma, id)] as const)));
  const uniqueSnapshotIds = [...new Set([...assetsById.values()].map((a) => a?.sourceSnapshotId).filter((id): id is string => typeof id === 'string' && id.length > 0))];
  const snapshotsById = new Map(
    await Promise.all(uniqueSnapshotIds.map(async (id) => [id, (await prisma.cloudImageSnapshot.findUnique({ where: { id } })) as CloudImageSnapshotRecord | null] as const)),
  );
  const runtimeCredentials: RangeRuntimeCredentials = {};
  for (const host of hosts) {
    if (!isScenarioHost(host)) continue;
    if (previous?.[host.key]) {
      runtimeCredentials[host.key] = { ...previous[host.key] };
      continue;
    }
    const record = host as Record<string, unknown>;
    const asset = typeof record.platformImageAssetId === 'string' ? assetsById.get(record.platformImageAssetId) ?? null : null;
    const snapshot = asset?.sourceSnapshotId ? snapshotsById.get(asset.sourceSnapshotId) ?? null : null;
    const windows = `${snapshot?.osType ?? ''} ${snapshot?.platform ?? ''} ${record.imageId ?? ''}`.toLowerCase().includes('windows');
    const presetPwd = typeof host.accountPreset?.password === 'string' && host.accountPreset.password.trim() ? host.accountPreset.password.trim() : null;
    runtimeCredentials[host.key] = { username: windows ? 'Administrator' : 'root', password: presetPwd ?? previous?.[host.key]?.password ?? generateAliyunEcsPassword() };
  }
  return Object.keys(runtimeCredentials).length > 0 ? runtimeCredentials : null;
}

export async function resolveDraftCompilationMetadata(
  prisma: PrismaService,
  instance: RangeInstanceRecord,
  publicEntryProtocols?: TemplateAuthoringMetadata['publicEntryProtocols'],
): Promise<TemplateAuthoringMetadata> {
  const scenarioTemplateSpec = readRecord(instance.runtimeScenarioTemplateSpec);
  const metadata = readRecord(scenarioTemplateSpec?.metadata);
  const runtimeTopology = readRecord(scenarioTemplateSpec?.topology);
  const compiledProvisionTopology = readRecord(readRecord(instance.runtimeCompiledProvisionSpec)?.topology);
  const sourceTemplateVersion = instance.sourceTemplateVersionId
    ? ((await prisma.rangeTemplateVersion.findUnique({ where: { id: instance.sourceTemplateVersionId } })) as unknown as RangeTemplateVersionRecord | null)
    : null;
  const sourceTemplate = instance.templateId ? await getRangeTemplateByIdQuery(prisma, instance.templateId) : null;
  const name = readOptionalString(metadata?.name) ?? readOptionalString(instance.name);
  const slug = readOptionalString(metadata?.slug) ?? readOptionalString(instance.templateSlugSnapshot) ?? readOptionalString(sourceTemplate?.slug);
  const version = readOptionalString(metadata?.version) ?? readOptionalString(instance.templateVersionSnapshot) ?? readOptionalString(sourceTemplate?.version);
  const modulePathOrRef =
    readOptionalString(instance.templateModulePathSnapshot) ??
    readOptionalString(sourceTemplateVersion?.modulePathOrRef) ??
    readOptionalString(sourceTemplate?.modulePathOrRef);
  const primaryVpcCidr = readOptionalString(runtimeTopology?.vpcCidr) ?? readOptionalString(compiledProvisionTopology?.vpcCidr);
  const declaredProvider = metadata?.cloudProvider ?? sourceTemplate?.cloudProvider;
  const cloudProvider = declaredProvider === 'alibaba_cloud' || declaredProvider === 'tencent_cloud' || declaredProvider === 'openstack' ? declaredProvider : null;
  const iacType =
    metadata?.iacType === 'terraform' || metadata?.iacType === 'opentofu'
      ? metadata.iacType
      : sourceTemplate?.iacType === 'terraform' || sourceTemplate?.iacType === 'opentofu'
        ? sourceTemplate.iacType
        : null;
  publicEntryProtocols ??= readPublicEntryProtocols(sourceTemplateVersion?.topologySpec ?? sourceTemplate?.topologySpec);
  const description = readOptionalString(metadata?.description);
  const defaultRegion = readOptionalString(runtimeTopology?.defaultRegion);
  const defaultZoneId = readOptionalString(runtimeTopology?.defaultZoneId);
  if (!name || !slug || !version || !modulePathOrRef || !primaryVpcCidr || !cloudProvider || !iacType) {
    throw new ConflictException('Range instance runtime metadata is incomplete; refresh the instance before saving a draft');
  }
  return {
    name, slug, version, cloudProvider, iacType, modulePathOrRef, primaryVpcCidr,
    ...(publicEntryProtocols ? { publicEntryProtocols } : {}),
    ...(description ? { description } : {}),
    ...(defaultRegion ? { defaultRegion } : {}),
    ...(defaultZoneId ? { defaultZoneId } : {}),
  };
}

export async function resolveApplyTemplateModulePath(prisma: PrismaService, instance: RangeInstanceRecord): Promise<string> {
  const savedModulePath = readOptionalString(instance.templateModulePathSnapshot);
  if (savedModulePath) return savedModulePath;
  if (!instance.sourceTemplateVersionId) throw new ConflictException('Range instance source template module path is unavailable');
  const sourceTemplateVersion = (await prisma.rangeTemplateVersion.findUnique({ where: { id: instance.sourceTemplateVersionId } })) as unknown as RangeTemplateVersionRecord | null;
  const sourceModulePath = readOptionalString(sourceTemplateVersion?.modulePathOrRef);
  if (!sourceModulePath) throw new ConflictException('Range instance source template module path is unavailable');
  return sourceModulePath;
}

type DraftActor = Pick<
  SessionUserProfile,
  'id' | 'role' | 'rbacMode' | 'isPlatformManager' | 'permissions' | 'cloudWorkspaceId'
>;

export type TeachingRangeDraftHost = {
  prisma: PrismaService;
  adminTx: AdminTransactionsService;
  rangeTemplatesService: RangeTemplatesService;
  teachingAccess?: TeachingMaintenanceAccess;
  assertNewDraftHostImages: (
    instance: RangeInstanceRecord,
    graph: Record<string, unknown>,
    actor: DraftActor,
  ) => Promise<void>;
  previewDraft: (
    id: string,
    input: { expectedDraftRevision: number },
    actor: DraftActor,
    teaching: TeachingMaintenanceTarget,
  ) => Promise<{ previewToken: string }>;
  applyDraft: (
    id: string,
    input: { expectedDraftRevision: number; previewToken: string },
    actor: DraftActor,
    teaching: TeachingMaintenanceTarget,
  ) => Promise<{ id: string }>;
};

export async function executeTeachingRangeDraft(
  host: TeachingRangeDraftHost,
  actor: DraftActor,
  workspaceId: string | undefined,
  id: string,
  action: 'read' | 'save' | 'discard' | 'preview' | 'apply' | 'copy' | 'sync',
  body: { expectedDraftRevision?: number; graph?: Record<string, unknown>; previewToken?: string; expectedTemplateRevision?: number; name?: string; requestId?: string } = {},
) {
  if (!host.teachingAccess) throw new ForbiddenException('教学拓扑权限暂不可核验。');
  const { source, scope } = await host.teachingAccess.check(actor.id, workspaceId, id, 'range', 'teaching.instance.topology_write');
  return runInCloudWorkspace(
    {
      cloudWorkspaceId: scope.workspaceId,
      provider: source.provider,
      accountUid: source.cloudAccountUid,
      cloudAccountContextId: source.cloudAccountContextId,
      actorUserId: actor.id,
    },
    async () => {
      const instance = (await host.prisma.rangeInstance.findUnique({ where: { id } })) as unknown as RangeInstanceRecord | null;
      if (
        !instance?.runtimeTopologyGraph ||
        instance.status !== 'running' ||
        instance.ownerUserId !== scope.learnerId ||
        instance.teachingAttemptId !== scope.attemptId ||
        instance.teachingPaperItemId !== scope.paperItemId
      ) {
        throw new ConflictException('教学编排已变化。');
      }
      const verifyTeaching = host.teachingAccess!.guard(actor.id, id, 'teaching.instance.topology_write', scope);
      const revision = instance.draftRevision ?? 0;
      const runtime = instance.runtimeTopologyGraph;
      const originalImages = new Map('nodes' in source ? source.nodes.flatMap((node) => (node.imageSource ? [[node.key, node.imageSource.assetId] as const] : [])) : []);
      const allowedSources = new Set(
        (Array.isArray(runtime.nodes) ? runtime.nodes : [])
          .filter(
            (node) =>
              node.kind === 'ecs' &&
              originalImages.get(node.id) === node.platformImageAssetId &&
              node.platformImageAssetId &&
              Array.isArray(node.nics) &&
              node.nics.length === 1,
          )
          .map((node) => String(node.id)),
      );
      const view = (graph: Record<string, unknown>, draftRevision: number, hasDraft: boolean) => ({
        ...teachingRuntimeTopology(graph as Prisma.JsonObject, null),
        draftRevision,
        hasDraft,
        changes: teachingGraphDiff(runtime, graph),
        sourceNodeIds: [...allowedSources],
        addedHosts: teachingGraphFields(graph, runtime).nodes.filter((node) => node.sourceNodeId),
      });
      const draft = instance.draftTopologyGraph;
      if (action === 'read') {
        const template = actor.permissions?.includes('range.template.write') && instance.templateId ? await getRangeTemplateByIdQuery(host.prisma, instance.templateId) : null;
        return { ...view(draft ?? runtime, revision, Boolean(draft)), templateRevision: template?.ownerUserId === actor.id ? template.revision : null };
      }
      if (body.expectedDraftRevision !== revision) throw new ConflictException('草稿已有新版，请重新读取。');
      const metadata = await resolveDraftCompilationMetadata(
        host.prisma,
        instance,
        readPublicEntryProtocols(
          instance.draftTopologySpec ?? (instance.runtimeCompiledProvisionSpec?.topology as Record<string, unknown>),
        ),
      );
      if (draft) {
        const allowed = teachingGraphDraft(runtime, teachingGraphFields(draft, runtime), allowedSources);
        const compiled = compileTemplateTopology(allowed as ScenarioGraphDraft, metadata, await resolveTemplateImageOsHints(host.prisma, allowed, runtime));
        if (rangeChangeDigest(normalizeJsonRecord(compiled.topologyGraph)) !== rangeChangeDigest(draft)) {
          throw new ConflictException('此草稿含有其他运维变更，请在靶场管理核对。');
        }
      }
      if (action === 'discard') {
        if (!(await host.adminTx.discardRangeInstanceDraft(id, revision, verifyTeaching))) throw new ConflictException('草稿已有新版。');
        return { discarded: true };
      }
      if (action === 'save') {
        if (!body.graph) throw new BadRequestException('缺少拓扑草稿。');
        const graph = teachingGraphDraft(runtime, body.graph, allowedSources);
        const compiled = compileTemplateTopology(graph as ScenarioGraphDraft, metadata, await resolveTemplateImageOsHints(host.prisma, graph, runtime));
        await host.assertNewDraftHostImages(instance, normalizeJsonRecord(compiled.topologyGraph), actor);
        const saved = await host.adminTx.saveRangeInstanceDraft(id, revision, {
          verifyTeaching,
          draftTopologyGraph: normalizeJsonRecord(compiled.topologyGraph),
          draftTopologySpec: normalizeJsonRecord(compiled.topologySpec),
          draftScenarioTemplateSpec: normalizeJsonRecord(compiled.scenarioTemplateSpec),
          draftCompiledProvisionSpec: normalizeJsonRecord(compiled.compiledProvisionSpec),
          draftUpdatedBy: actor.id,
          draftUpdatedAt: new Date(),
        });
        if (!saved?.draftTopologyGraph) throw new ConflictException('草稿已有新版。');
        return view(saved.draftTopologyGraph, saved.draftRevision!, true);
      }
      if (!draft) throw new ConflictException('请先保存草稿。');
      if (action === 'copy' || action === 'sync') {
        const template = instance.templateId && (await getRangeTemplateByIdQuery(host.prisma, instance.templateId));
        if (!template || template.ownerUserId !== actor.id || template.revision !== body.expectedTemplateRevision) throw new ConflictException('原稿归属或版本已变化。');
        const verifyAuthor = (tx: Prisma.TransactionClient) => host.teachingAccess!.templateAuthor(tx, actor.id, scope.workspaceId, id, template.id, template.revision);
        if (action === 'copy') {
          if (typeof body.name !== 'string' || !body.name.trim() || body.name.length > 100 || typeof body.requestId !== 'string' || !/^[0-9a-f-]{36}$/i.test(body.requestId)) {
            throw new BadRequestException('请填写模板名称并提交有效请求编号。');
          }
          const graph = portableRangeTemplateGraph(draft);
          for (const node of graph.nodes) if (node.kind === 'ecs') node.initScript = '';
          const copy = await host.rangeTemplatesService.preparePrivateTemplateFromInstance({ name: body.name.trim(), topologyGraph: graph }, metadata, actor);
          const saved = await host.adminTx.createRangeTemplateFromInstance({
            rangeInstanceId: id,
            actorUserId: actor.id,
            isAdmin: false,
            expectedDraftRevision: revision,
            template: copy,
            operationId: randomUUID(),
            argumentsHash: rangeChangeDigest([id, revision, template.revision, body.name]),
            idempotencyKey: body.requestId,
            teaching: { learnerId: scope.learnerId, verifyAuthor },
          });
          if (!saved) throw new ConflictException('草稿已变化。');
          return { templateId: saved.templateId, name: saved.name };
        }
        const original = template.currentDraftVersion?.topologyGraph;
        if (!original) throw new ConflictException('没有可写回的拓扑原稿。');
        const graph = teachingGraphDraft(original, teachingGraphFields(draft, original), allowedSources);
        const version = template.currentDraftVersion!;
        const originalMetadata = version.scenarioTemplateSpec?.metadata as Record<string, unknown> | undefined;
        const topologySpec = version.topologySpec as RangeTemplateTopologySpec;
        const material = compileTemplateTopology(
          graph as ScenarioGraphDraft,
          {
            ...metadata,
            name: template.name,
            slug: template.slug,
            version: template.version,
            description: typeof originalMetadata?.description === 'string' ? originalMetadata.description : '',
            primaryVpcCidr: topologySpec.vpcCidr,
            publicEntryProtocols: topologySpec.publicEntry.protocols,
          },
          await resolveTemplateImageOsHints(host.prisma, graph, original),
        );
        const topology = await host.rangeTemplatesService.prepareTopologySave(
          template.id,
          { ...material, expectedRevision: template.revision, topologySpec: material.topologySpec as RangeTemplateTopologySpec },
          actor,
        );
        const saved = await host.adminTx.syncRangeInstanceDraftToTemplate({
          rangeInstanceId: id,
          expectedDraftRevision: revision,
          expectedTemplateRevision: template.revision,
          topology: { ...topology, expectedRevision: template.revision },
          verifyTeachingAuthor: verifyAuthor,
        });
        if (!saved) throw new ConflictException('原稿或运行草稿已有新版。');
        return { templateId: saved.id, name: saved.name };
      }
      if (action === 'preview') {
        const preview = await host.previewDraft(id, { expectedDraftRevision: revision }, actor, scope);
        return { previewToken: preview.previewToken, draftRevision: revision, changes: teachingGraphDiff(runtime, draft) };
      }
      if (!body.previewToken) throw new BadRequestException('请先预览当前版本。');
      if (instance.expiresAt && instance.expiresAt.getTime() > Date.parse(scope.deadline)) throw new ConflictException('原实例晚于当前作答截止，须先收紧回收时间。');
      const job = await host.applyDraft(id, { expectedDraftRevision: revision, previewToken: body.previewToken }, actor, scope);
      return { jobId: job.id };
    },
  );
}
