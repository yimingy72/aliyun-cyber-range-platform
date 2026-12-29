import { ConflictException, ForbiddenException, Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { Prisma } from '@aliyun-cyber-range/database/generated/client';

import { toAccountScopeKey } from '../admin/image-account-scope';
import type { InstancePowerControl } from '../admin/instance-power-types';
import type { RangeDnsVerification } from '../admin/range-dns-types';
import { rangeDraftSourceDigest } from '../admin/range-draft-change-policy';
import {
  ApplyRangeInstanceDraftInput, BillingLedgerResourceRecord, CloudImageRemovalReservation,
  CloudImageRemovalSource, CloudProvider, CompleteRangeInstanceDraftApplyInput,
  CreateBillingAnomalyInput, CreateBillingLineItemInput, CreateIdempotentOperationInput,
  CreateProvisionJobInput, CreateRangeInstanceInput, CreateRangeTemplateFromInstanceInput,
  CreateRangeTemplateInput, IdempotentOperationRecord, ProvisionJobRecord,
  ProvisionJobTopologySnapshot, QueueRangeInstanceJobInput, RangeInstanceDraftRevisionConflictError,
  RangeInstanceRecord, RangeResourceSummary, RangeTemplateRecord, ReconcileImageSnapshotsInput,
  RepairBillingLedgerOriginInput, SaveRangeInstanceAsTemplateResult, SaveRangeInstanceDraftInput,
  SaveRangeTemplateTopologyInput, SingleInstanceBatchProvisionLease, SyncRangeInstanceDraftToTemplateInput,
  TemplateRevisionConflictError, UpdateProvisionJobInput, UpdateRangeInstanceInput,
  UpdateRangeTemplateMetadataInput, UpsertImageSnapshotsInput,
} from '../admin/admin-record.types';
import { getCurrentCloudWorkspaceId, getCurrentCloudWorkspaceScope } from '../auth/cloud-workspace-scope';
import { expiredSingleDestroyDecision } from '../provisioning/automatic-destroy-policy';
import { assertTeachingSourceCanBeRemoved } from '../teaching/published-source-retention';
import {
  buildRangeInstanceCreateData, rangeInstanceUpdateData, toIdempotentOperationRecord,
  workspaceProvider, type PrismaDb,
} from './admin-transactions-queries';
import {
  endOssBillingBindingTx, reopenObservedBillingLedgerTx, repairBillingLedgerOriginTx, replaceBillingDayTx,
} from './admin-transactions-billing';
import { PrismaService } from './prisma.service';

export * from './admin-transactions-queries';

function isSerializableTransactionConflict(error: unknown) {
  return (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2034')
    || (error instanceof Error && /could not serialize access|write conflict|deadlock/i.test(error.message));
}

const TEMPLATE_INCLUDE = { currentDraftVersion: true, currentPublishedVersion: true, versions: true } as const;

@Injectable()
export class AdminTransactionsService {
  constructor(private readonly prisma: PrismaService) {}

  forClient(db: PrismaDb): AdminTransactionsService {
    return new AdminTransactionsService(db as PrismaService);
  }

  private runTx<T>(work: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
    return typeof this.prisma.$transaction === 'function'
      ? this.prisma.$transaction(work)
      : work(this.prisma as unknown as Prisma.TransactionClient);
  }

  // --- Range Template Transactions ---

  async createRangeTemplate(input: CreateRangeTemplateInput): Promise<RangeTemplateRecord> {
    return this.prisma.$transaction((tx) => this.createRangeTemplateInTx(tx, input));
  }

  async createRangeTemplateFromInstance(input: CreateRangeTemplateFromInstanceInput): Promise<SaveRangeInstanceAsTemplateResult | null> {
    const toolName = 'range_instance_save_as_template';
    const replay = async () => {
      const existing = await this.prisma.idempotentOperation.findUnique({
        where: { cloudWorkspaceId_actorUserId_toolName_idempotencyKey: {
          cloudWorkspaceId: getCurrentCloudWorkspaceId() ?? 'legacy-unbound',
          actorUserId: input.actorUserId, toolName, idempotencyKey: input.idempotencyKey,
        } },
      });
      if (!existing) return null;
      const rec = toIdempotentOperationRecord(existing);
      if (rec.argumentsHash !== input.argumentsHash || rec.cloudWorkspaceId !== getCurrentCloudWorkspaceId() || rec.status !== 'succeeded' || !rec.result) {
        throw new ConflictException('Template copy idempotency key is bound to another request');
      }
      return rec.result as SaveRangeInstanceAsTemplateResult;
    };
    if (input.teaching) await this.prisma.$transaction(input.teaching.verifyAuthor);
    const prior = await replay();
    if (prior) return prior;
    try {
      return await this.prisma.$transaction(async (tx) => {
        if (input.teaching) await input.teaching.verifyAuthor(tx);
        const locked = await tx.rangeInstance.updateMany({
          where: {
            id: input.rangeInstanceId, instanceMode: 'range', status: 'running',
            draftRevision: input.expectedDraftRevision,
            ...(input.isAdmin ? {} : { ownerUserId: input.teaching?.learnerId ?? input.actorUserId }),
          },
          data: { draftRevision: { increment: 0 } },
        });
        if (locked.count !== 1) return null;
        const source = await tx.rangeInstance.findUnique({ where: { id: input.rangeInstanceId } });
        if (!source?.draftTopologyGraph || !source.draftTopologySpec || !source.draftScenarioTemplateSpec || !source.draftCompiledProvisionSpec || source.cloudProvider !== input.template.cloudProvider) return null;
        const template = await this.createRangeTemplateInTx(tx, input.template);
        const result: SaveRangeInstanceAsTemplateResult = {
          id: template.id, templateId: template.id, name: template.name,
          visibility: 'private', rangeInstanceId: input.rangeInstanceId, sourceDraftRevision: input.expectedDraftRevision,
        };
        await tx.idempotentOperation.create({
          data: { actorUserId: input.actorUserId, toolName, idempotencyKey: input.idempotencyKey, argumentsHash: input.argumentsHash, operationId: input.operationId, status: 'succeeded', result },
        });
        return result;
      }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
    } catch (error) {
      const completed = await replay();
      if (completed) return completed;
      if (isSerializableTransactionConflict(error)) throw new RangeInstanceDraftRevisionConflictError();
      throw error;
    }
  }

  private async createRangeTemplateInTx(tx: Prisma.TransactionClient, input: CreateRangeTemplateInput): Promise<RangeTemplateRecord> {
    const shared = {
      version: input.version, modulePathOrRef: input.modulePathOrRef,
      topologySpec: input.topologySpec as Prisma.InputJsonValue,
      topologyGraph: (input.topologyGraph ?? null) as Prisma.InputJsonValue | Prisma.NullableJsonNullValueInput,
      scenarioTemplateSpec: (input.scenarioTemplateSpec ?? null) as Prisma.InputJsonValue | Prisma.NullableJsonNullValueInput,
      compiledProvisionSpec: (input.compiledProvisionSpec ?? null) as Prisma.InputJsonValue | Prisma.NullableJsonNullValueInput,
      compiledSpec: (input.compiledSpec ?? null) as Prisma.InputJsonValue | Prisma.NullableJsonNullValueInput,
      variableSchema: (input.variableSchema ?? {}) as Prisma.InputJsonValue,
      outputSchema: (input.outputSchema ?? {}) as Prisma.InputJsonValue,
      ...(input.defaultNetworkPolicy ? { defaultNetworkPolicy: input.defaultNetworkPolicy as Prisma.InputJsonValue } : {}),
    };
    const template = await tx.rangeTemplate.create({
      data: {
        ...shared, name: input.name, createdBy: input.createdBy ?? 'admin',
        creatorUserId: input.creatorUserId ?? null, ownerUserId: input.ownerUserId ?? null,
        description: input.description ?? null, slug: input.slug,
        cloudProvider: input.cloudProvider ?? workspaceProvider(), iacType: input.iacType ?? 'opentofu',
        visibility: input.visibility ?? 'private',
      },
    });
    const draftVersion = await tx.rangeTemplateVersion.create({ data: { ...shared, templateId: template.id, status: 'draft' } });
    await tx.rangeTemplate.update({ where: { id: template.id }, data: { currentDraftVersionId: draftVersion.id } });
    return tx.rangeTemplate.findUnique({ where: { id: template.id }, include: TEMPLATE_INCLUDE }) as Promise<RangeTemplateRecord>;
  }

  async updateRangeTemplateMetadata(id: string, input: UpdateRangeTemplateMetadataInput): Promise<RangeTemplateRecord> {
    return this.prisma.$transaction(async (tx) => {
      const existing = await tx.rangeTemplate.findUniqueOrThrow({ where: { id } });
      if (existing.revision !== input.expectedRevision) throw new TemplateRevisionConflictError();
      const changed = (input.name !== undefined && input.name !== existing.name)
        || (input.description !== undefined && input.description !== existing.description);
      if (changed) {
        const updated = await tx.rangeTemplate.updateMany({
          where: { id, revision: input.expectedRevision },
          data: { ...(input.name !== undefined ? { name: input.name } : {}), ...(input.description !== undefined ? { description: input.description } : {}), revision: { increment: 1 } },
        });
        if (updated.count !== 1) throw new TemplateRevisionConflictError();
      }
      return tx.rangeTemplate.findUniqueOrThrow({ where: { id }, include: TEMPLATE_INCLUDE }) as Promise<RangeTemplateRecord>;
    });
  }

  async saveRangeTemplateTopology(id: string, input: SaveRangeTemplateTopologyInput): Promise<RangeTemplateRecord> {
    return this.prisma.$transaction(async (tx) => {
      const existing = await tx.rangeTemplate.findUniqueOrThrow({ where: { id }, include: { currentDraftVersion: true, currentPublishedVersion: true } });
      if (existing.revision !== input.expectedRevision) throw new TemplateRevisionConflictError();
      if (!existing.currentDraftVersion) throw new Error('Current editable template snapshot not found');
      const changed = !this.isTopologyEqual(existing.currentDraftVersion, input);
      if (changed) {
        const topologyFields = this.topologyJsonFields(input);
        await tx.rangeTemplateVersion.update({ where: { id: existing.currentDraftVersion.id }, data: topologyFields });
        if (existing.currentPublishedVersion) {
          await tx.rangeTemplateVersion.update({ where: { id: existing.currentPublishedVersion.id }, data: { status: 'archived' } });
        }
        const updated = await tx.rangeTemplate.updateMany({
          where: { id, revision: input.expectedRevision },
          data: { ...topologyFields, visibility: 'private', currentPublishedVersionId: null, revision: { increment: 1 } },
        });
        if (updated.count !== 1) throw new TemplateRevisionConflictError();
      }
      return tx.rangeTemplate.findUniqueOrThrow({ where: { id }, include: TEMPLATE_INCLUDE }) as Promise<RangeTemplateRecord>;
    });
  }

  async syncRangeInstanceDraftToTemplate(input: SyncRangeInstanceDraftToTemplateInput): Promise<RangeTemplateRecord | null> {
    return this.prisma.$transaction(async (tx) => {
      if (input.verifyTeachingAuthor) await input.verifyTeachingAuthor(tx);
      const instance = await tx.rangeInstance.findUnique({ where: { id: input.rangeInstanceId } });
      if (!instance || instance.status !== 'running' || !instance.templateId || instance.draftRevision !== input.expectedDraftRevision
        || !instance.draftTopologyGraph || !instance.draftTopologySpec || !instance.draftScenarioTemplateSpec || !instance.draftCompiledProvisionSpec) return null;
      const template = await tx.rangeTemplate.findUnique({ where: { id: instance.templateId }, include: { currentDraftVersion: true, currentPublishedVersion: true } });
      if (!template || template.revision !== input.expectedTemplateRevision || !template.currentDraftVersion) return null;
      const guarded = await tx.rangeInstance.updateMany({
        where: { id: instance.id, status: 'running', draftRevision: input.expectedDraftRevision },
        data: { draftRevision: { increment: 0 } },
      });
      if (guarded.count !== 1) return null;
      if (!this.isTopologyEqual(template.currentDraftVersion, input.topology)) {
        const topologyFields = this.topologyJsonFields(input.topology);
        await tx.rangeTemplateVersion.update({ where: { id: template.currentDraftVersion.id }, data: topologyFields });
        const updated = await tx.rangeTemplate.updateMany({
          where: { id: template.id, revision: input.expectedTemplateRevision },
          data: { ...topologyFields, revision: { increment: 1 } },
        });
        if (updated.count !== 1) throw new TemplateRevisionConflictError();
      }
      return tx.rangeTemplate.findUniqueOrThrow({ where: { id: template.id }, include: TEMPLATE_INCLUDE }) as Promise<RangeTemplateRecord>;
    });
  }

  async publishRangeTemplateToPlatform(id: string, expectedRevision: number): Promise<RangeTemplateRecord> {
    return this.prisma.$transaction(async (tx) => {
      const template = await tx.rangeTemplate.findUniqueOrThrow({ where: { id }, include: { currentDraftVersion: true, currentPublishedVersion: true } });
      if (template.revision !== expectedRevision) throw new TemplateRevisionConflictError();
      if (template.currentPublishedVersion && template.visibility === 'platform') {
        return tx.rangeTemplate.findUniqueOrThrow({ where: { id }, include: TEMPLATE_INCLUDE }) as Promise<RangeTemplateRecord>;
      }
      if (!template.currentDraftVersion) throw new Error('Current editable template snapshot not found');
      let publishedVersionId = template.currentPublishedVersionId;
      let currentDraftVersionId = template.currentDraftVersionId;
      if (!template.currentPublishedVersion) {
        await tx.rangeTemplateVersion.updateMany({ where: { templateId: id, status: 'published' }, data: { status: 'archived' } });
        const published = await tx.rangeTemplateVersion.update({ where: { id: template.currentDraftVersion.id }, data: { status: 'published', publishedAt: new Date() } });
        const nextDraft = await tx.rangeTemplateVersion.create({
          data: {
            templateId: template.id, version: published.version, status: 'draft', modulePathOrRef: published.modulePathOrRef,
            topologySpec: published.topologySpec as Prisma.InputJsonValue,
            topologyGraph: published.topologyGraph as Prisma.InputJsonValue | Prisma.NullableJsonNullValueInput,
            scenarioTemplateSpec: published.scenarioTemplateSpec as Prisma.InputJsonValue | Prisma.NullableJsonNullValueInput,
            compiledProvisionSpec: published.compiledProvisionSpec as Prisma.InputJsonValue | Prisma.NullableJsonNullValueInput,
            compiledSpec: published.compiledSpec as Prisma.InputJsonValue | Prisma.NullableJsonNullValueInput,
            variableSchema: published.variableSchema as Prisma.InputJsonValue,
            outputSchema: published.outputSchema as Prisma.InputJsonValue,
            defaultNetworkPolicy: published.defaultNetworkPolicy as Prisma.InputJsonValue | Prisma.NullableJsonNullValueInput,
          },
        });
        publishedVersionId = published.id;
        currentDraftVersionId = nextDraft.id;
      }
      const updated = await tx.rangeTemplate.updateMany({
        where: { id, revision: expectedRevision },
        data: { visibility: 'platform', currentPublishedVersionId: publishedVersionId, currentDraftVersionId, revision: { increment: 1 } },
      });
      if (updated.count !== 1) throw new TemplateRevisionConflictError();
      return tx.rangeTemplate.findUniqueOrThrow({ where: { id }, include: TEMPLATE_INCLUDE }) as Promise<RangeTemplateRecord>;
    });
  }

  async unshareRangeTemplate(id: string, expectedRevision: number): Promise<RangeTemplateRecord> {
    return this.prisma.$transaction(async (tx) => {
      const template = await tx.rangeTemplate.findUniqueOrThrow({ where: { id } });
      if (template.revision !== expectedRevision) throw new TemplateRevisionConflictError();
      if (template.visibility !== 'private') {
        const updated = await tx.rangeTemplate.updateMany({
          where: { id, revision: expectedRevision },
          data: { visibility: 'private', revision: { increment: 1 } },
        });
        if (updated.count !== 1) throw new TemplateRevisionConflictError();
      }
      return tx.rangeTemplate.findUniqueOrThrow({ where: { id }, include: TEMPLATE_INCLUDE }) as Promise<RangeTemplateRecord>;
    });
  }

  private async checkTemplateRemoval(tx: Prisma.TransactionClient, id: string) {
    const template = await tx.rangeTemplate.findUnique({ where: { id }, select: { id: true, cloudWorkspaceId: true } });
    if (!template) return;
    await tx.$queryRaw`SELECT id FROM "RangeTemplate" WHERE id=${id} AND "cloudWorkspaceId"=${template.cloudWorkspaceId} FOR UPDATE`;
    const reference = JSON.stringify({ templateSource: { templateId: id } });
    await assertTeachingSourceCanBeRemoved(tx, template.cloudWorkspaceId, Prisma.sql`q.item @> ${reference}::jsonb`);
  }

  async guardRangeTemplateRemoval(id: string): Promise<void> {
    await this.prisma.$transaction((tx) => this.checkTemplateRemoval(tx, id));
  }

  async deleteRangeTemplate(id: string, expectedRevision?: number): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      await this.checkTemplateRemoval(tx, id);
      await tx.rangeTemplate.delete({ where: { id, ...(expectedRevision === undefined ? {} : { revision: expectedRevision, visibility: 'platform' }) } });
    });
  }

  private isTopologyEqual(current: Record<string, unknown>, next: SaveRangeTemplateTopologyInput) {
    return isDeepStrictEqual(current.topologySpec, next.topologySpec)
      && isDeepStrictEqual(current.topologyGraph, next.topologyGraph)
      && isDeepStrictEqual(current.scenarioTemplateSpec, next.scenarioTemplateSpec)
      && isDeepStrictEqual(current.compiledProvisionSpec, next.compiledProvisionSpec)
      && isDeepStrictEqual(current.compiledSpec, next.compiledSpec);
  }

  private topologyJsonFields(input: SaveRangeTemplateTopologyInput) {
    return {
      topologySpec: input.topologySpec as Prisma.InputJsonValue,
      topologyGraph: input.topologyGraph as Prisma.InputJsonValue,
      scenarioTemplateSpec: input.scenarioTemplateSpec as Prisma.InputJsonValue,
      compiledProvisionSpec: input.compiledProvisionSpec as Prisma.InputJsonValue,
      compiledSpec: input.compiledSpec as Prisma.InputJsonValue,
    };
  }

  // --- Cloud Image Removal & Snapshot Reconciliation ---

  private cloudImageRemovalFilter(source: CloudImageRemovalSource) {
    const workspaceId = source.cloudWorkspaceId ?? getCurrentCloudWorkspaceId() ?? 'legacy-unbound';
    const currentWorkspace = getCurrentCloudWorkspaceId();
    if (currentWorkspace && workspaceId !== currentWorkspace) throw new ForbiddenException('镜像不属于当前空间。');
    const { provider, accountUid, regionId, imageId } = source;
    return { cloudWorkspaceId: workspaceId, provider, accountScopeKey: toAccountScopeKey(accountUid), regionId, imageId };
  }

  private lockCloudImageRemovalRows(tx: Prisma.TransactionClient, where: ReturnType<AdminTransactionsService['cloudImageRemovalFilter']>) {
    const { cloudWorkspaceId, provider, accountScopeKey, regionId, imageId } = where;
    return tx.$queryRaw<CloudImageRemovalReservation['snapshots']>`
      SELECT id, status, "isAvailable" FROM "CloudImageSnapshot"
      WHERE "cloudWorkspaceId"=${cloudWorkspaceId} AND provider::text=${provider}
        AND "accountScopeKey"=${accountScopeKey} AND "regionId"=${regionId} AND "imageId"=${imageId}
      ORDER BY id FOR UPDATE`;
  }

  async guardCloudImageRemoval(source: CloudImageRemovalSource, reserve: boolean): Promise<CloudImageRemovalReservation | null> {
    const where = this.cloudImageRemovalFilter(source);
    const { cloudWorkspaceId, provider, regionId, imageId } = where;
    const physical = { cloudWorkspaceId, provider, cloudAccountUid: source.accountUid, regionId, imageId };
    const single = JSON.stringify({ imageSource: physical });
    const topology = JSON.stringify({ templateSource: { nodes: [{ imageSource: physical }] } });
    return this.prisma.$transaction(async (tx) => {
      let snapshots: CloudImageRemovalReservation['snapshots'] = [];
      if (reserve) {
        const key = { ...where, scope: 'custom' };
        await tx.cloudImageSnapshot.upsert({
          where: { cloudWorkspaceId_provider_accountScopeKey_regionId_scope_imageId: key },
          update: {},
          create: { ...key, accountUid: source.accountUid, sourceImageName: imageId, status: 'Missing', isAvailable: false, lastSyncedAt: new Date() },
        });
        snapshots = await this.lockCloudImageRemovalRows(tx, where);
      }
      await assertTeachingSourceCanBeRemoved(tx, cloudWorkspaceId, Prisma.sql`q.item @> ${single}::jsonb OR q.item @> ${topology}::jsonb`);
      if (!reserve || snapshots.some(({ status }) => status === 'Deleting' || status === 'Deleted')) return null;
      const reservedAt = new Date();
      await tx.cloudImageSnapshot.updateMany({
        where: { ...where, id: { in: snapshots.map(({ id }) => id) } },
        data: { status: 'Deleting', isAvailable: false, updatedAt: reservedAt },
      });
      return { cloudWorkspaceId, reservedAt, snapshots };
    });
  }

  async restoreRejectedCloudImageRemoval(reservation: CloudImageRemovalReservation): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      for (const { id, status, isAvailable } of reservation.snapshots) {
        await tx.cloudImageSnapshot.updateMany({
          where: { id, cloudWorkspaceId: reservation.cloudWorkspaceId, status: 'Deleting', updatedAt: reservation.reservedAt },
          data: { status, isAvailable },
        });
      }
    });
  }

  async disableCloudImageAssets(source: CloudImageRemovalSource): Promise<void> {
    await this.prisma.platformImageAsset.updateMany({
      where: { ...this.cloudImageRemovalFilter(source), enabled: true },
      data: { enabled: false },
    });
  }

  async completeCloudImageRemoval(source: CloudImageRemovalSource): Promise<void> {
    const where = this.cloudImageRemovalFilter(source);
    await this.prisma.$transaction(async (tx) => {
      await this.lockCloudImageRemovalRows(tx, where);
      await tx.cloudImageSnapshot.updateMany({ where, data: { status: 'Deleted', isAvailable: false, lastSyncedAt: new Date() } });
      await tx.platformImageAsset.updateMany({ where: { ...where, enabled: true }, data: { enabled: false } });
    });
  }

  async upsertImageSnapshots(input: UpsertImageSnapshotsInput): Promise<void> {
    const accountScopeKey = toAccountScopeKey(input.accountUid);
    const cloudWorkspaceId = getCurrentCloudWorkspaceId() ?? 'legacy-unbound';
    for (const snapshot of input.snapshots) {
      const source = await this.prisma.cloudImageSnapshot.upsert({
        where: { cloudWorkspaceId_provider_accountScopeKey_regionId_scope_imageId: { cloudWorkspaceId, provider: input.provider, accountScopeKey, regionId: input.regionId, scope: input.scope, imageId: snapshot.imageId } },
        update: {},
        create: {
          provider: input.provider, accountUid: input.accountUid, accountScopeKey, regionId: input.regionId,
          scope: input.scope, imageId: snapshot.imageId, sourceImageName: snapshot.sourceImageName,
          minimumSystemDiskSize: snapshot.minimumSystemDiskSize ?? null, osType: snapshot.osType ?? null,
          platform: snapshot.platform ?? null, architecture: snapshot.architecture ?? null,
          status: snapshot.status ?? null, isAvailable: snapshot.isAvailable ?? true, lastSyncedAt: snapshot.lastSyncedAt,
        },
      });
      await this.prisma.cloudImageSnapshot.updateMany({
        where: { id: source.id, ...(['Deleting', 'Deleted'].includes(snapshot.status ?? '') ? {} : { OR: [{ status: null }, { status: { notIn: ['Deleting', 'Deleted'] } }] }) },
        data: {
          ...(snapshot.minimumSystemDiskSize !== undefined ? { minimumSystemDiskSize: snapshot.minimumSystemDiskSize } : {}),
          accountUid: input.accountUid, sourceImageName: snapshot.sourceImageName, osType: snapshot.osType ?? null,
          platform: snapshot.platform ?? null, architecture: snapshot.architecture ?? null,
          status: snapshot.status ?? null, isAvailable: snapshot.isAvailable ?? true, lastSyncedAt: snapshot.lastSyncedAt,
        },
      });
      await this.prisma.platformImageAsset.updateMany({
        where: { provider: input.provider, accountScopeKey, regionId: input.regionId, imageId: snapshot.imageId, sourceSnapshotId: null },
        data: { sourceSnapshotId: source.id, sourceScope: input.scope },
      });
    }
  }

  async reconcileImageSnapshots(input: ReconcileImageSnapshotsInput): Promise<void> {
    const workspace = getCurrentCloudWorkspaceScope();
    if (workspace && !('system' in workspace) && (workspace.isReadOnly || workspace.provider !== input.provider || workspace.accountUid !== input.accountUid)) {
      throw new ConflictException('镜像目录与账号工作空间不一致。');
    }
    const workspaceId = getCurrentCloudWorkspaceId() ?? 'legacy-unbound';
    const accountScopeKey = toAccountScopeKey(input.accountUid);
    const where = { cloudWorkspaceId: workspaceId, provider: input.provider, accountScopeKey, regionId: input.regionId, scope: input.scope };
    const observedAt = input.observedAt ?? new Date();
    const rows = input.snapshots;
    await this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${JSON.stringify(where)}, 0))`;
      const latest = await tx.cloudImageSnapshot.findFirst({ where, orderBy: { lastSyncedAt: 'desc' }, select: { lastSyncedAt: true } });
      if (latest && latest.lastSyncedAt > observedAt) return;
      if (rows.length) {
        await tx.$executeRaw`INSERT INTO "CloudImageSnapshot" AS old
          (id, "cloudWorkspaceId", provider, "accountUid", "accountScopeKey", "regionId", scope, "imageId", "sourceImageName",
           "osType", platform, architecture, "minimumSystemDiskSize", status, "isAvailable", "lastSyncedAt", "updatedAt")
          SELECT gen_random_uuid()::text, ${workspaceId}, ${input.provider}::"CloudProvider", ${input.accountUid}, ${accountScopeKey},
            ${input.regionId}, ${input.scope}, r."imageId", r."sourceImageName", r."osType", r.platform, r.architecture,
            r."minimumSystemDiskSize", r.status, COALESCE(r."isAvailable", true), ${observedAt}, now()
          FROM jsonb_to_recordset(${JSON.stringify(rows)}::jsonb) AS r("imageId" text, "sourceImageName" text, "osType" text,
            platform text, architecture text, "minimumSystemDiskSize" integer, status text, "isAvailable" boolean)
          ORDER BY r."imageId"
          ON CONFLICT ("cloudWorkspaceId", provider, "accountScopeKey", "regionId", scope, "imageId") DO UPDATE SET
            "sourceImageName"=EXCLUDED."sourceImageName", "osType"=EXCLUDED."osType", platform=EXCLUDED.platform,
            architecture=EXCLUDED.architecture, "minimumSystemDiskSize"=COALESCE(EXCLUDED."minimumSystemDiskSize",old."minimumSystemDiskSize"),
            status=EXCLUDED.status, "isAvailable"=EXCLUDED."isAvailable", "lastSyncedAt"=EXCLUDED."lastSyncedAt", "updatedAt"=now()
          WHERE old.status IS NULL OR old.status NOT IN ('Deleting','Deleted')`;
        await tx.$executeRaw`UPDATE "PlatformImageAsset" a SET "sourceSnapshotId"=s.id, "sourceScope"=s.scope, "updatedAt"=now()
          FROM "CloudImageSnapshot" s WHERE s."cloudWorkspaceId"=${workspaceId} AND s.provider=${input.provider}::"CloudProvider"
            AND s."accountScopeKey"=${accountScopeKey} AND s."regionId"=${input.regionId} AND s.scope=${input.scope} AND s."lastSyncedAt"=${observedAt}
            AND a."cloudWorkspaceId"=s."cloudWorkspaceId" AND a.provider=s.provider AND a."accountScopeKey"=s."accountScopeKey"
            AND a."regionId"=s."regionId" AND a."imageId"=s."imageId" AND a."sourceSnapshotId" IS NULL`;
      }
      const missing = { ...where, ...(rows.length ? { imageId: { notIn: rows.map((row) => row.imageId) } } : {}) };
      await tx.cloudImageSnapshot.updateMany({ where: { ...missing, OR: [{ status: null }, { status: { notIn: ['Deleting', 'Deleted'] } }] }, data: { status: 'Missing', isAvailable: false, lastSyncedAt: observedAt } });
      await tx.platformImageAsset.updateMany({ where: { cloudWorkspaceId: workspaceId, enabled: true, sourceSnapshot: { is: missing } }, data: { enabled: false } });
    }, { timeout: 30_000 });
  }

  // --- Range & Single Instance Atomic Operations ---

  async createSingleInstanceBatchMembers(input: { batchId: string; members: CreateRangeInstanceInput[]; triggeredBy: string }): Promise<RangeInstanceRecord[]> {
    if (input.members.length === 0) return [];
    const pairs = input.members.map((member) => ({
      instanceId: member.id ?? `si_${randomUUID().replaceAll('-', '')}`,
      jobId: `pj_${randomUUID().replaceAll('-', '')}`,
      member,
    }));
    await this.prisma.rangeInstance.createMany({
      data: pairs.map(({ instanceId, member }) => buildRangeInstanceCreateData({ ...member, id: instanceId, singleInstanceBatchId: input.batchId, lastJobId: null })),
    });
    await this.prisma.provisionJob.createMany({
      data: pairs.map(({ instanceId, jobId }) => ({ id: jobId, rangeInstanceId: instanceId, jobType: 'create' as const, triggeredBy: input.triggeredBy, topologySnapshot: Prisma.DbNull, status: 'pending' as const, retryCount: 0 })),
    });
    const workspaceId = getCurrentCloudWorkspaceId() ?? 'legacy-unbound';
    const values = Prisma.join(pairs.map(({ instanceId, jobId }) => Prisma.sql`(${instanceId}, ${jobId})`));
    const updatedCount = await this.prisma.$executeRaw`
      UPDATE "RangeInstance" AS r SET "lastJobId" = v.job_id, "updatedAt" = CURRENT_TIMESTAMP
      FROM (VALUES ${values}) AS v(instance_id, job_id)
      WHERE r.id = v.instance_id AND r."cloudWorkspaceId" = ${workspaceId}`;
    if (updatedCount !== pairs.length) throw new Error(`Batched single-instance lastJobId update count mismatch: expected ${pairs.length}, updated ${updatedCount}`);
    const rows = (await this.prisma.rangeInstance.findMany({ where: { id: { in: pairs.map((p) => p.instanceId) } } })) as unknown as RangeInstanceRecord[];
    const byId = new Map(rows.map((r) => [r.id, r]));
    return pairs.map(({ instanceId }) => {
      const saved = byId.get(instanceId);
      if (!saved) throw new Error('Batched single-instance member could not be reloaded');
      return saved;
    });
  }

  async createRangeInstance(input: CreateRangeInstanceInput, initialJob?: { triggeredBy: string; topologySnapshot: ProvisionJobTopologySnapshot; expectedTemplateRevision?: number }): Promise<RangeInstanceRecord> {
    const data = buildRangeInstanceCreateData(input);
    if (!initialJob) return this.prisma.rangeInstance.create({ data }) as unknown as Promise<RangeInstanceRecord>;
    return this.runTx(async (tx) => {
      if (initialJob.expectedTemplateRevision !== undefined && input.templateId) {
        const frozen = await tx.rangeTemplate.updateMany({ where: { id: input.templateId, revision: initialJob.expectedTemplateRevision }, data: { revision: { increment: 0 } } });
        if (frozen.count !== 1) throw new TemplateRevisionConflictError();
      }
      const instance = await tx.rangeInstance.create({ data });
      const job = await tx.provisionJob.create({ data: { rangeInstanceId: instance.id, jobType: 'create', triggeredBy: initialJob.triggeredBy, topologySnapshot: initialJob.topologySnapshot as Prisma.InputJsonValue } });
      return tx.rangeInstance.update({ where: { id: instance.id }, data: { lastJobId: job.id } }) as unknown as Promise<RangeInstanceRecord>;
    });
  }

  async saveInstancePowerControl(id: string, expectedUpdatedAt: Date, control: InstancePowerControl, jobInput?: CreateProvisionJobInput) {
    return this.runTx(async (tx) => {
      const locked = await tx.rangeInstance.updateMany({ where: { id, updatedAt: expectedUpdatedAt, ...(jobInput ? { status: 'running' as const } : {}) }, data: { draftRevision: { increment: 0 } } });
      if (locked.count !== 1) return null;
      if (jobInput && (jobInput.rangeInstanceId !== id || !['economical_stop', 'resume'].includes(jobInput.jobType)
        || await tx.provisionJob.count({ where: { rangeInstanceId: id, status: { in: ['pending', 'running'] } } }))) {
        throw new ConflictException('实例存在活动任务，未提交电源操作。');
      }
      const job = jobInput ? await tx.provisionJob.create({ data: { rangeInstanceId: id, jobType: jobInput.jobType, triggeredBy: jobInput.triggeredBy, topologySnapshot: jobInput.topologySnapshot as Prisma.InputJsonValue } }) : null;
      const updatedControl = job ? { ...control, jobId: job.id, ...(control.schedule?.status === 'queued' ? { schedule: { ...control.schedule, jobId: job.id } } : {}) } : control;
      const instance = await tx.rangeInstance.update({ where: { id }, data: { powerControl: updatedControl as unknown as Prisma.InputJsonValue, ...(job ? { lastJobId: job.id } : {}) } });
      return { instance: instance as unknown as RangeInstanceRecord, job: job as unknown as ProvisionJobRecord | null };
    });
  }

  async queueInstanceExpiryJob(id: string, expectedUpdatedAt: Date, job: CreateProvisionJobInput, effectiveExpiresAt: Date) {
    return this.runTx(async (tx) => {
      const locked = await tx.rangeInstance.updateMany({ where: { id, status: 'running', updatedAt: expectedUpdatedAt, expiresAt: { gt: new Date(Date.now() + 5 * 60_000) } }, data: { draftRevision: { increment: 0 } } });
      if (locked.count !== 1) return null;
      if (job.rangeInstanceId !== id || job.jobType !== 'change_expiry' || !job.topologySnapshot?.expiryPlan
        || await tx.provisionJob.count({ where: { rangeInstanceId: id, status: { in: ['pending', 'running'] } } })) {
        throw new ConflictException('实例存在活动任务，未提交回收时间修改。');
      }
      const accepted = await tx.provisionJob.create({ data: { rangeInstanceId: id, jobType: 'change_expiry', triggeredBy: job.triggeredBy, topologySnapshot: job.topologySnapshot as Prisma.InputJsonValue } });
      const source = await tx.rangeInstance.findUniqueOrThrow({ where: { id } });
      await tx.rangeInstance.update({ where: { id }, data: { expiresAt: effectiveExpiresAt, lastJobId: accepted.id, resourceSummary: { ...(source.resourceSummary as Record<string, Prisma.InputJsonValue>), expiryChangeJobId: accepted.id } } });
      return accepted as unknown as ProvisionJobRecord;
    });
  }

  async requeueInstanceExpiryJob(jobId: string, expectedInstanceUpdatedAt: Date, expectedJobUpdatedAt: Date): Promise<boolean> {
    return this.runTx(async (tx) => {
      const job = await tx.provisionJob.findUnique({ where: { id: jobId } });
      if (!job || job.jobType !== 'change_expiry') return false;
      const locked = await tx.rangeInstance.updateMany({ where: { id: job.rangeInstanceId, status: 'running', lastJobId: job.id, updatedAt: expectedInstanceUpdatedAt }, data: { draftRevision: { increment: 0 } } });
      if (locked.count !== 1 || await tx.provisionJob.count({ where: { rangeInstanceId: job.rangeInstanceId, status: { in: ['pending', 'running'] } } })) return false;
      const changed = await tx.provisionJob.updateMany({
        where: { id: job.id, status: 'failed', updatedAt: expectedJobUpdatedAt },
        data: { status: 'pending', startedAt: null, finishedAt: null, availableAt: new Date(), topologySnapshot: { ...(job.topologySnapshot as Record<string, Prisma.InputJsonValue>), expiryObserveOnly: true } },
      });
      return changed.count === 1;
    });
  }

  async updateInstancePowerForClaim(id: string, startedAt: Date, input: UpdateRangeInstanceInput, jobInput: UpdateProvisionJobInput): Promise<boolean> {
    return this.runTx(async (tx) => {
      const job = await tx.provisionJob.findUnique({ where: { id } });
      if (!job || !['economical_stop', 'resume', 'change_expiry'].includes(job.jobType)) return false;
      const source = await tx.rangeInstance.findUnique({ where: { id: job.rangeInstanceId } });
      if (source?.instanceMode === 'single') {
        await tx.$queryRaw`SELECT id FROM "ProvisionJob" WHERE id = ${id} AND "cloudWorkspaceId" = ${job.cloudWorkspaceId} FOR UPDATE`;
      }
      const locked = await tx.rangeInstance.updateMany({ where: { id: job.rangeInstanceId, lastJobId: id, status: 'running' }, data: { draftRevision: { increment: 0 } } });
      if (locked.count !== 1) {
        await tx.provisionJob.updateMany({ where: { id, status: 'running', startedAt }, data: { status: 'cancelled', finishedAt: new Date(), errorSummary: '原实例已进入其他操作；旧电源任务未继续执行。' } });
        return false;
      }
      const { topologySnapshot, ...jobData } = jobInput;
      const changed = await tx.provisionJob.updateMany({
        where: { id, status: 'running', startedAt },
        data: { ...jobData, ...(topologySnapshot ? { topologySnapshot: topologySnapshot as Prisma.InputJsonValue } : {}) },
      });
      if (changed.count !== 1) return false;
      await tx.rangeInstance.update({ where: { id: job.rangeInstanceId }, data: rangeInstanceUpdateData(input) });
      return true;
    });
  }

  async updateRangeInstanceDnsState(id: string, hostKey: string, nativeId: string, expectedClaim: string | null, entry: RangeDnsVerification): Promise<boolean> {
    const scope = getCurrentCloudWorkspaceScope();
    if (!scope || 'system' in scope) throw new ForbiddenException('Cloud workspace scope is required');
    if (scope.isReadOnly) throw new ForbiddenException('Historical cloud workspace is read-only');
    if (!hostKey || !nativeId || entry.instanceId !== nativeId || !entry.claimId) return false;
    const changed = await this.prisma.$executeRaw`
      UPDATE "RangeInstance"
      SET "resourceSummary" = jsonb_set(
        "resourceSummary" || jsonb_build_object('dnsVerification', COALESCE("resourceSummary"->'dnsVerification', '{}'::jsonb)),
        ARRAY['dnsVerification', ${hostKey}]::text[], ${JSON.stringify(entry)}::jsonb, true), "updatedAt" = NOW()
      WHERE id = ${id} AND "cloudWorkspaceId" = ${scope.cloudWorkspaceId} AND status = 'running'
        AND "resourceSummary"->'hostIds'->>${hostKey} = ${nativeId}
        AND ("resourceSummary"->'dnsVerification' IS NULL OR jsonb_typeof("resourceSummary"->'dnsVerification') = 'object')
        AND ((${expectedClaim}::text IS NULL AND "resourceSummary"#>ARRAY['dnsVerification', ${hostKey}]::text[] IS NULL)
          OR (${expectedClaim}::text IS NOT NULL AND "resourceSummary"#>>ARRAY['dnsVerification', ${hostKey}, 'claimId']::text[] = ${expectedClaim}))`;
    return changed === 1;
  }

  async saveRangeInstanceDraft(id: string, expectedDraftRevision: number, input: SaveRangeInstanceDraftInput): Promise<RangeInstanceRecord | null> {
    return this.prisma.$transaction(async (tx) => {
      if (input.verifyTeaching) await input.verifyTeaching(tx);
      const result = await tx.rangeInstance.updateMany({
        where: { id, status: 'running', draftRevision: expectedDraftRevision },
        data: {
          draftTopologyGraph: input.draftTopologyGraph as Prisma.InputJsonValue,
          draftTopologySpec: input.draftTopologySpec as Prisma.InputJsonValue,
          draftScenarioTemplateSpec: input.draftScenarioTemplateSpec as Prisma.InputJsonValue,
          draftCompiledProvisionSpec: input.draftCompiledProvisionSpec as Prisma.InputJsonValue,
          draftUpdatedBy: input.draftUpdatedBy, draftUpdatedAt: input.draftUpdatedAt,
          draftRevision: { increment: 1 },
        },
      });
      return result.count === 0 ? null : tx.rangeInstance.findUnique({ where: { id } }) as unknown as Promise<RangeInstanceRecord | null>;
    });
  }

  async discardRangeInstanceDraft(id: string, expectedDraftRevision: number, verifyTeaching?: (tx: Prisma.TransactionClient) => Promise<void>): Promise<RangeInstanceRecord | null> {
    return this.prisma.$transaction(async (tx) => {
      if (verifyTeaching) await verifyTeaching(tx);
      const result = await tx.rangeInstance.updateMany({
        where: { id, status: 'running', draftRevision: expectedDraftRevision },
        data: {
          draftTopologyGraph: Prisma.DbNull, draftTopologySpec: Prisma.DbNull,
          draftScenarioTemplateSpec: Prisma.DbNull, draftCompiledProvisionSpec: Prisma.DbNull,
          draftUpdatedBy: null, draftUpdatedAt: null, draftRevision: { increment: 1 },
        },
      });
      return result.count === 0 ? null : tx.rangeInstance.findUnique({ where: { id } }) as unknown as Promise<RangeInstanceRecord | null>;
    });
  }

  async applyRangeInstanceDraft(input: ApplyRangeInstanceDraftInput): Promise<ProvisionJobRecord | null> {
    try {
      return await this.prisma.$transaction(async (tx) => {
        if (input.verifyTeaching) await input.verifyTeaching(tx);
        await tx.rangeInstance.updateMany({ where: { id: input.rangeInstanceId }, data: { draftRevision: { increment: 0 } } });
        const instance = await tx.rangeInstance.findUnique({ where: { id: input.rangeInstanceId } });
        if (!instance || instance.status !== 'running' || instance.draftRevision !== input.expectedDraftRevision
          || !instance.draftTopologyGraph || !instance.draftTopologySpec || !instance.draftScenarioTemplateSpec || !instance.draftCompiledProvisionSpec) return null;
        const workspaceId = instance.cloudWorkspaceId;
        if (rangeDraftSourceDigest(instance as unknown as RangeInstanceRecord, input.triggeredBy, workspaceId) !== input.expectedSourceDigest) throw new RangeInstanceDraftRevisionConflictError();
        const preview = await tx.operationConfirmation.findUnique({ where: { id: input.previewToken } });
        const now = new Date();
        if (!preview || preview.cloudWorkspaceId !== workspaceId || preview.actorUserId !== input.triggeredBy || preview.toolName !== 'range_instance_topology_preview'
          || preview.argumentsHash !== input.expectedSourceDigest || preview.consumedAt || preview.expiresAt <= now) throw new RangeInstanceDraftRevisionConflictError();
        const consumed = await tx.operationConfirmation.updateMany({ where: { id: preview.id, consumedAt: null, expiresAt: { gt: now } }, data: { consumedAt: now } });
        if (consumed.count !== 1) throw new RangeInstanceDraftRevisionConflictError();
        const job = await tx.provisionJob.create({ data: { rangeInstanceId: input.rangeInstanceId, jobType: 'update', triggeredBy: input.triggeredBy, topologySnapshot: input.topologySnapshot as Prisma.InputJsonValue } });
        const updated = await tx.rangeInstance.updateMany({
          where: { id: input.rangeInstanceId, status: 'running', draftRevision: input.expectedDraftRevision, jobs: { none: { id: { not: job.id }, status: { in: ['pending', 'running'] } } } },
          data: { lastJobId: job.id, errorSummary: null },
        });
        if (updated.count !== 1) throw new RangeInstanceDraftRevisionConflictError();
        return job as unknown as ProvisionJobRecord;
      }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
    } catch (error) {
      if (isSerializableTransactionConflict(error)) throw new RangeInstanceDraftRevisionConflictError();
      throw error;
    }
  }

  async completeRangeInstanceDraftApply(id: string, input: CompleteRangeInstanceDraftApplyInput): Promise<RangeInstanceRecord> {
    return this.prisma.$transaction(async (tx) => {
      if (input.provisionJobId && input.claimStartedAt) {
        const owned = await this.lockRangeClaim(tx, input.provisionJobId, input.claimStartedAt);
        if (!owned || owned.rangeInstanceId !== id) throw new RangeInstanceDraftRevisionConflictError();
      }
      const runtimeData = {
        runtimeTopologyGraph: input.runtimeTopologyGraph as Prisma.InputJsonValue,
        runtimeScenarioTemplateSpec: input.runtimeScenarioTemplateSpec as Prisma.InputJsonValue,
        runtimeCompiledProvisionSpec: input.runtimeCompiledProvisionSpec as Prisma.InputJsonValue,
        ...(input.runtimeCredentials !== undefined ? { runtimeCredentials: input.runtimeCredentials as Prisma.InputJsonValue } : {}),
        accessEntry: (input.accessEntry ?? null) as Prisma.InputJsonValue | Prisma.NullableJsonNullValueInput,
        resourceSummary: (input.resourceSummary ?? null) as Prisma.InputJsonValue | Prisma.NullableJsonNullValueInput,
        errorSummary: input.errorSummary ?? null,
      };
      const cleared = await tx.rangeInstance.updateMany({
        where: { id, draftRevision: input.expectedDraftRevision },
        data: { ...runtimeData, draftTopologyGraph: Prisma.DbNull, draftTopologySpec: Prisma.DbNull, draftScenarioTemplateSpec: Prisma.DbNull, draftCompiledProvisionSpec: Prisma.DbNull, draftUpdatedBy: null, draftUpdatedAt: null, draftRevision: { increment: 1 } },
      });
      if (cleared.count === 1) return tx.rangeInstance.findUniqueOrThrow({ where: { id } }) as unknown as Promise<RangeInstanceRecord>;
      return tx.rangeInstance.update({ where: { id }, data: runtimeData }) as unknown as Promise<RangeInstanceRecord>;
    });
  }

  // --- Job Intake, Claims, Locks & Recovery ---

  async queueRangeInstanceJob(input: QueueRangeInstanceJobInput): Promise<ProvisionJobRecord | null> {
    const operation = input.intakeOperation;
    try {
      return await this.prisma.$transaction(async (tx) => {
        if (input.verifyTeaching) await input.verifyTeaching(tx);
        if (operation) {
          if (operation.actorUserId !== input.triggeredBy) throw new ConflictException('恢复请求身份不一致。');
          const previous = await this.lockRangeIntake(tx, operation);
          if (previous) {
            return typeof previous.result?.id === 'string'
              ? tx.provisionJob.findFirst({ where: { id: previous.result.id, rangeInstanceId: input.rangeInstanceId } }) as unknown as Promise<ProvisionJobRecord | null>
              : null;
          }
        }
        const locked = await tx.rangeInstance.updateMany({
          where: { id: input.rangeInstanceId, instanceMode: 'range', status: input.expectedStatus, ownerUserId: input.expectedOwnerUserId, ...(input.expectedUpdatedAt ? { updatedAt: input.expectedUpdatedAt } : {}) },
          data: { draftRevision: { increment: 0 } },
        });
        if (locked.count !== 1 || await tx.provisionJob.count({ where: { rangeInstanceId: input.rangeInstanceId, status: { in: ['pending', 'running'] } } }) > 0) return null;
        const job = await tx.provisionJob.create({
          data: { rangeInstanceId: input.rangeInstanceId, jobType: input.jobType, triggeredBy: input.triggeredBy, retryCount: input.retryCount ?? 0, topologySnapshot: (input.topologySnapshot ?? Prisma.DbNull) as Prisma.InputJsonValue },
        });
        await tx.rangeInstance.update({
          where: { id: input.rangeInstanceId },
          data: { status: input.nextStatus, lastJobId: job.id, errorSummary: null, ...(input.allocatedCidr !== undefined ? { allocatedCidr: input.allocatedCidr } : {}) },
        });
        if (operation) await tx.idempotentOperation.create({ data: { ...operation, status: 'succeeded', result: { id: job.id }, errorCode: null } });
        return job as unknown as ProvisionJobRecord;
      });
    } catch (error) {
      if (!operation || (error as { code?: string }).code !== 'P2002') throw error;
      const previous = await this.prisma.idempotentOperation.findUnique({
        where: { cloudWorkspaceId_actorUserId_toolName_idempotencyKey: { cloudWorkspaceId: getCurrentCloudWorkspaceId() ?? 'legacy-unbound', actorUserId: operation.actorUserId, toolName: operation.toolName, idempotencyKey: operation.idempotencyKey } },
      });
      if (!previous) throw error;
      const rec = toIdempotentOperationRecord(previous);
      this.assertRangeIntakeMatch(rec, operation);
      return typeof rec.result?.id === 'string'
        ? this.prisma.provisionJob.findFirst({ where: { id: rec.result.id, rangeInstanceId: input.rangeInstanceId } }) as unknown as Promise<ProvisionJobRecord | null>
        : null;
    }
  }

  async rejectRangeInstanceIntake(operation: CreateIdempotentOperationInput, errorCode: string): Promise<IdempotentOperationRecord> {
    return this.prisma.$transaction(async (tx) => {
      const previous = await this.lockRangeIntake(tx, operation);
      if (previous) return previous;
      return toIdempotentOperationRecord(await tx.idempotentOperation.create({ data: { ...operation, status: 'failed', result: Prisma.DbNull, errorCode } }));
    });
  }

  private assertRangeIntakeMatch(previous: IdempotentOperationRecord, operation: CreateIdempotentOperationInput) {
    if (previous.cloudWorkspaceId !== operation.cloudWorkspaceId || previous.argumentsHash !== operation.argumentsHash) {
      throw new ConflictException('操作标识已绑定另一恢复请求。');
    }
  }

  private async lockRangeIntake(tx: Prisma.TransactionClient, operation: CreateIdempotentOperationInput) {
    const cloudWorkspaceId = getCurrentCloudWorkspaceId() ?? 'legacy-unbound';
    if (operation.cloudWorkspaceId !== cloudWorkspaceId) throw new ForbiddenException('恢复请求工作空间不一致。');
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`range-intake:${cloudWorkspaceId}:${operation.actorUserId}:${operation.toolName}:${operation.idempotencyKey}`}, 0))`;
    const previous = await tx.idempotentOperation.findUnique({
      where: { cloudWorkspaceId_actorUserId_toolName_idempotencyKey: { cloudWorkspaceId, actorUserId: operation.actorUserId, toolName: operation.toolName, idempotencyKey: operation.idempotencyKey } },
    });
    if (previous) this.assertRangeIntakeMatch(toIdempotentOperationRecord(previous), operation);
    return previous ? toIdempotentOperationRecord(previous) : null;
  }

  async queueExpiredSingleInstanceDestroy(input: { rangeInstanceId: string; now: Date }): Promise<ProvisionJobRecord | null> {
    return this.prisma.$transaction(async (tx) => {
      const [lock] = await tx.$queryRaw<Array<{ acquired: boolean }>>`SELECT pg_try_advisory_xact_lock(714921, 1) AS acquired`;
      if (!lock?.acquired) return null;
      const observed = await tx.rangeInstance.findUnique({ where: { id: input.rangeInstanceId } });
      if (!observed) return null;
      if (observed.lastJobId) {
        await tx.$queryRaw`SELECT id FROM "ProvisionJob" WHERE id = ${observed.lastJobId} AND "rangeInstanceId" = ${observed.id} AND "cloudWorkspaceId" = ${observed.cloudWorkspaceId} FOR UPDATE`;
      }
      const locked = await tx.rangeInstance.updateMany({
        where: { id: input.rangeInstanceId, instanceMode: 'single', expiresAt: { lte: input.now }, status: { in: ['running', 'creating', 'destroy_failed'] } },
        data: { draftRevision: { increment: 0 } },
      });
      if (locked.count !== 1) return null;
      const instance = await tx.rangeInstance.findUnique({ where: { id: input.rangeInstanceId } });
      if (!instance || instance.lastJobId !== observed.lastJobId) return null;
      const previous = instance.lastJobId ? await tx.provisionJob.findUnique({ where: { id: instance.lastJobId } }) : null;
      if (instance.teachingAttemptId && previous && ['pending', 'running'].includes(previous.status) && previous.jobType !== 'refresh_status') return null;
      const decision = expiredSingleDestroyDecision(instance, previous, input.now);
      if (!decision || await tx.provisionJob.count({ where: { rangeInstanceId: instance.id, status: { in: ['pending', 'running'] }, ...(decision.supersedeJobId ? { id: { not: decision.supersedeJobId } } : {}) } })) return null;
      if (decision.supersedeJobId && previous) {
        const superseded = await tx.provisionJob.updateMany({
          where: { id: previous.id, rangeInstanceId: instance.id, status: previous.status, startedAt: previous.startedAt },
          data: { status: 'failed', finishedAt: input.now, errorSummary: 'Expired before access refresh completed' },
        });
        if (superseded.count !== 1) return null;
      }
      const job = await tx.provisionJob.create({ data: { rangeInstanceId: instance.id, jobType: 'destroy', triggeredBy: 'system:auto-expire', retryCount: decision.retryCount } });
      await tx.rangeInstance.update({ where: { id: instance.id }, data: { status: 'pending_destroy', lastJobId: job.id } });
      return job as unknown as ProvisionJobRecord;
    }, { timeout: 10_000, maxWait: 5_000 });
  }

  async claimNodeResetIntent(job: ProvisionJobRecord, target: NonNullable<ProvisionJobTopologySnapshot['nodeReset']>, verifyTeaching?: (tx: Prisma.TransactionClient) => Promise<void>): Promise<boolean> {
    return this.prisma.$transaction(async (tx) => {
      if (verifyTeaching) await verifyTeaching(tx);
      const isOpenStack = target.provider === 'openstack';
      const [locked] = await tx.$queryRaw<{ id: string }[]>`SELECT i.id FROM "RangeInstance" i WHERE i.id = ${job.rangeInstanceId}
        AND i."cloudWorkspaceId" = ${target.cloudWorkspaceId} AND i."lastJobId" = ${job.id} AND i.status = 'running'
        AND i."ownerUserId" IS NOT DISTINCT FROM ${target.ownerUserId} AND (i."expiresAt" IS NULL OR i."expiresAt" > clock_timestamp())
        AND i."resourceSummary"->'hostIds'->>${target.nodeId} = ${target.instanceId}
        AND ((${isOpenStack} AND COALESCE(i."resourceSummary"->'systemDiskIds'->>${target.nodeId}, i."resourceSummary"->'hostIds'->>${target.nodeId}) = ${target.systemDiskId})
          OR (NOT ${isOpenStack} AND i."resourceSummary"->'systemDiskIds'->>${target.nodeId} = ${target.systemDiskId})) FOR UPDATE`;
      if (!locked || !job.startedAt) return false;
      const [claim] = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM "ProvisionJob" WHERE id = ${job.id} AND "rangeInstanceId" = ${job.rangeInstanceId}
        AND "cloudWorkspaceId" = ${target.cloudWorkspaceId} AND "jobType" = 'reset' AND status = 'running' AND "startedAt" = ${job.startedAt} FOR UPDATE`;
      if (!claim || await tx.provisionJobStepLog.findFirst({ where: { jobId: job.id, stepName: 'node_reset_reinit_intent' }, select: { id: true } })) return false;
      const now = new Date();
      await tx.provisionJobStepLog.create({ data: { jobId: job.id, cloudWorkspaceId: target.cloudWorkspaceId, stepName: 'node_reset_reinit_intent', status: 'succeeded', startedAt: now, finishedAt: now, message: '已记录原系统盘的唯一恢复请求。' } });
      return true;
    });
  }

  async claimRangeProvisionJob(id: string, startedAt: Date): Promise<ProvisionJobRecord | null> {
    return this.prisma.$transaction(async (tx) => {
      const candidate = await tx.provisionJob.findUnique({ where: { id } });
      if (!candidate || candidate.status !== 'pending') return null;
      await tx.rangeInstance.updateMany({ where: { id: candidate.rangeInstanceId, instanceMode: 'range' }, data: { draftRevision: { increment: 0 } } });
      const instance = await tx.rangeInstance.findUnique({ where: { id: candidate.rangeInstanceId } });
      if (!instance || instance.instanceMode !== 'range') return null;
      if (instance.lastJobId && instance.lastJobId !== id) {
        await tx.provisionJob.updateMany({ where: { id, status: 'pending' }, data: { status: 'cancelled', finishedAt: startedAt, errorSummary: 'Superseded by the current range operation' } });
        return null;
      }
      if ((['update', 'reset'].includes(candidate.jobType) && instance.status !== 'running')
        || ((candidate.jobType === 'create' || (candidate.topologySnapshot as Record<string, unknown> | null)?.operation === 'create')
          && ['pending_destroy', 'destroying', 'destroy_failed', 'destroyed'].includes(instance.status))) {
        await tx.provisionJob.updateMany({ where: { id, status: 'pending' }, data: { status: 'cancelled', finishedAt: startedAt, errorSummary: 'Range operation is incompatible with the current instance state' } });
        return null;
      }
      if (instance.lastJobId === id) {
        await tx.provisionJob.updateMany({ where: { rangeInstanceId: instance.id, id: { not: id }, status: 'pending' }, data: { status: 'cancelled', finishedAt: startedAt, errorSummary: 'Superseded by the current range operation' } });
      }
      if (await tx.provisionJob.count({ where: { rangeInstanceId: instance.id, id: { not: id }, status: { in: ['pending', 'running'] } } }) > 0) return null;
      const claimed = await tx.provisionJob.updateMany({ where: { id, status: 'pending' }, data: { status: 'running', startedAt, finishedAt: null, errorSummary: null } });
      if (claimed.count !== 1) return null;
      if (!instance.lastJobId) await tx.rangeInstance.update({ where: { id: instance.id }, data: { lastJobId: id } });
      return tx.provisionJob.findUnique({ where: { id } }) as unknown as Promise<ProvisionJobRecord>;
    });
  }

  async heartbeatRangeProvisionJob(id: string, startedAt: Date, heartbeatAt: Date): Promise<boolean> {
    const changed = await this.prisma.provisionJob.updateMany({
      where: { id, status: 'running', startedAt, rangeInstance: { instanceMode: 'range', lastJobId: id } },
      data: { updatedAt: heartbeatAt },
    });
    return changed.count === 1;
  }

  private async lockRangeClaim(tx: Prisma.TransactionClient, id: string, startedAt: Date) {
    const job = await tx.provisionJob.findUnique({ where: { id } });
    if (!job) return null;
    const locked = await tx.rangeInstance.updateMany({ where: { id: job.rangeInstanceId, instanceMode: 'range', lastJobId: id }, data: { draftRevision: { increment: 0 } } });
    if (locked.count !== 1) return null;
    const owned = await tx.provisionJob.updateMany({ where: { id, startedAt, status: 'running' }, data: { updatedAt: new Date() } });
    return owned.count === 1 ? job : null;
  }

  async updateRangeInstanceForProvisionJob(id: string, startedAt: Date, input: UpdateRangeInstanceInput): Promise<RangeInstanceRecord | null> {
    return this.prisma.$transaction(async (tx) => {
      const job = await this.lockRangeClaim(tx, id, startedAt);
      if (!job) return null;
      const patch = await this.withoutClosedTeachingAccess(tx, job.rangeInstanceId, input);
      return tx.rangeInstance.update({ where: { id: job.rangeInstanceId }, data: rangeInstanceUpdateData(patch) }) as unknown as Promise<RangeInstanceRecord>;
    });
  }

  async updateRangeProvisionJob(id: string, startedAt: Date, input: UpdateProvisionJobInput): Promise<boolean> {
    const { topologySnapshot, ...data } = input;
    const changed = await this.prisma.provisionJob.updateMany({
      where: { id, status: 'running', startedAt, rangeInstance: { instanceMode: 'range', lastJobId: id } },
      data: { ...data, ...(topologySnapshot ? { topologySnapshot: topologySnapshot as Prisma.InputJsonValue } : {}) },
    });
    return changed.count === 1;
  }

  async claimProvisionJob(id: string, startedAt: Date): Promise<ProvisionJobRecord | null> {
    const result = await this.prisma.provisionJob.updateMany({ where: { id, status: 'pending' }, data: { status: 'running', startedAt, finishedAt: null, errorSummary: null } });
    if (result.count === 0) return null;
    const job = await this.prisma.provisionJob.findUnique({ where: { id } }) as unknown as ProvisionJobRecord | null;
    return job?.status === 'running' && job.startedAt?.getTime() === startedAt.getTime() ? job : null;
  }

  async heartbeatProvisionJob(id: string, startedAt: Date, heartbeatAt: Date): Promise<boolean> {
    return (await this.prisma.provisionJob.updateMany({ where: { id, status: 'running', startedAt }, data: { updatedAt: heartbeatAt } })).count === 1;
  }

  async requeueInterruptedProvisionJobs(staleBefore: Date): Promise<number> {
    const result = await this.prisma.provisionJob.updateMany({
      where: { status: 'running', updatedAt: { lte: staleBefore } },
      data: { status: 'pending', startedAt: null, finishedAt: null, errorSummary: null, retryCount: { increment: 1 } },
    });
    await this.recoverSingleInstanceRefreshJobs(new Date());
    return result.count;
  }

  private async recoverSingleInstanceRefreshJobs(now: Date) {
    const mayContinue = { OR: [{ teachingAttemptId: null }, { teachingAttempt: { environmentCloseRequestedAt: null } }] };
    const candidates = await this.prisma.rangeInstance.findMany({
      where: {
        ...mayContinue, instanceMode: 'single', status: 'creating', expiresAt: { gt: now },
        lastJob: { OR: [{ status: 'succeeded', jobType: { in: ['create', 'retry', 'refresh_status'] } }, { status: 'failed', jobType: 'refresh_status' }] },
      },
      select: { id: true }, take: 100, orderBy: [{ updatedAt: 'asc' }, { id: 'asc' }],
    });
    for (const candidate of candidates) {
      await this.prisma.$transaction(async (tx) => {
        const [lock] = await tx.$queryRaw<Array<{ acquired: boolean }>>`SELECT pg_try_advisory_xact_lock(714921, 1) AS acquired`;
        if (!lock?.acquired) return;
        const observed = await tx.rangeInstance.findUnique({ where: { id: candidate.id } });
        if (!observed?.lastJobId) return;
        await tx.$queryRaw`SELECT id FROM "ProvisionJob" WHERE id = ${observed.lastJobId} AND "cloudWorkspaceId" = ${observed.cloudWorkspaceId} FOR UPDATE`;
        const locked = await tx.rangeInstance.updateMany({
          where: { ...mayContinue, id: observed.id, lastJobId: observed.lastJobId, instanceMode: 'single', status: 'creating', expiresAt: { gt: now } },
          data: { draftRevision: { increment: 0 } },
        });
        if (locked.count !== 1) return;
        const instance = await tx.rangeInstance.findUniqueOrThrow({ where: { id: observed.id } });
        const config = instance.singleInstanceConfig as Record<string, unknown> | null;
        const summary = instance.resourceSummary as RangeResourceSummary | null;
        const hostKey = typeof config?.hostKey === 'string' ? config.hostKey : '';
        if (!hostKey || !summary || !['ecs-native', 'opentofu'].includes(summary.mode)
          || !summary.hostIds?.[hostKey] || !config?.cloudAccountUid || !config.cloudAccountContextId || !config.regionId) return;
        const previous = await tx.provisionJob.findUnique({ where: { id: observed.lastJobId } });
        if (!previous || previous.rangeInstanceId !== instance.id || previous.cloudWorkspaceId !== instance.cloudWorkspaceId
          || (previous.status !== 'succeeded' && !(previous.status === 'failed' && previous.jobType === 'refresh_status'))
          || !['create', 'retry', 'refresh_status'].includes(previous.jobType)
          || await tx.provisionJob.count({ where: { rangeInstanceId: instance.id, status: { in: ['pending', 'running'] } } })) return;
        const job = await tx.provisionJob.create({
          data: { cloudWorkspaceId: instance.cloudWorkspaceId, rangeInstanceId: instance.id, jobType: 'refresh_status', triggeredBy: previous.triggeredBy, availableAt: new Date(now.getTime() + 2_000) },
        });
        await tx.rangeInstance.update({ where: { id: instance.id }, data: { lastJobId: job.id } });
      }, { timeout: 10_000, maxWait: 5_000 });
    }
  }

  withSingleInstanceControlLock<T>(work: () => Promise<T>): Promise<T> {
    return this.withSingleInstanceControlTransaction(() => work());
  }

  async withSingleInstanceControlTransaction<T>(work: (tx: PrismaService, txAdmin: AdminTransactionsService) => Promise<T>): Promise<T> {
    return this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(714921, 1)`;
      const scoped = tx as unknown as PrismaService;
      return work(scoped, new AdminTransactionsService(scoped));
    }, { timeout: 15 * 60_000, maxWait: 30_000 });
  }

  async withSingleInstanceTransaction<T>(work: (tx: PrismaService, txAdmin: AdminTransactionsService, rawTx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
    return this.prisma.$transaction((tx) => {
      const scoped = tx as unknown as PrismaService;
      return work(scoped, new AdminTransactionsService(scoped), tx);
    }, { timeout: 10_000, maxWait: 5_000 });
  }

  async tryWithSingleInstanceBatchProvisionLock<T>(batchId: string, work: (lease: SingleInstanceBatchProvisionLease) => Promise<T>): Promise<{ acquired: boolean; result?: T }> {
    const controller = new AbortController();
    try {
      return await this.prisma.$transaction(async (tx) => {
        const [lock] = await tx.$queryRaw<Array<{ acquired: boolean }>>`SELECT pg_try_advisory_xact_lock(714922, hashtext(${batchId})) AS acquired`;
        if (!lock?.acquired) return { acquired: false };
        let checking: Promise<void> | undefined;
        const assertHeld = () => {
          if (controller.signal.aborted) return Promise.reject(controller.signal.reason);
          if (!checking) {
            checking = tx.$queryRaw`SELECT 1`.then(() => {
              if (controller.signal.aborted) throw controller.signal.reason;
            }).catch(() => {
              controller.abort(new Error('Single-instance batch provision lease is unavailable'));
              throw controller.signal.reason;
            }).finally(() => { checking = undefined; });
          }
          return checking;
        };
        const heartbeat = setInterval(() => { void assertHeld().catch(() => undefined); }, 30_000);
        const deadline = setTimeout(() => controller.abort(new Error('Single-instance batch provision lease reached its execution deadline')), 14 * 60_000);
        heartbeat.unref();
        deadline.unref();
        try {
          const result = await work({ signal: controller.signal, assertHeld });
          await assertHeld();
          return { acquired: true, result };
        } finally {
          clearInterval(heartbeat);
          clearTimeout(deadline);
          controller.abort(new Error('Single-instance batch provision lease has ended'));
          await checking?.catch(() => undefined);
        }
      }, { timeout: 15 * 60_000, maxWait: 30_000 });
    } finally {
      controller.abort(new Error('Single-instance batch provision lease has ended'));
    }
  }

  async commitSingleInstanceClaim(job: ProvisionJobRecord, instancePatch: UpdateRangeInstanceInput, jobPatch?: UpdateProvisionJobInput, verifiedRelease = false): Promise<boolean> {
    return this.prisma.$transaction(async (tx) => {
      const ws = getCurrentCloudWorkspaceId() ?? 'legacy-unbound';
      await tx.$executeRaw`SELECT id FROM "ProvisionJob" WHERE id = ${job.id} AND "cloudWorkspaceId" = ${ws} FOR UPDATE`;
      await tx.$executeRaw`SELECT id FROM "RangeInstance" WHERE id = ${job.rangeInstanceId} AND "cloudWorkspaceId" = ${ws} FOR UPDATE`;
      const currentJob = await tx.provisionJob.findUnique({ where: { id: job.id } });
      const instance = await tx.rangeInstance.findUnique({ where: { id: job.rangeInstanceId } });
      if (!job.startedAt || currentJob?.status !== 'running' || currentJob.startedAt?.getTime() !== job.startedAt.getTime()
        || instance?.lastJobId !== job.id || instance.instanceMode !== 'single' || ['destroyed', 'create_failed'].includes(instance.status)) return false;
      const jsonFields = new Set(['accessEntry', 'resourceSummary', 'singleInstanceConfig', 'runtimeTopologyGraph', 'runtimeScenarioTemplateSpec', 'runtimeCompiledProvisionSpec']);
      const patch = instance.teachingAttemptId ? await this.withoutClosedTeachingAccess(tx, instance.id, instancePatch) : instancePatch;
      const data = Object.fromEntries(Object.entries(patch).map(([k, v]) => [k, jsonFields.has(k) && v === null ? Prisma.DbNull : v]));
      await tx.rangeInstance.update({ where: { id: instance.id }, data: data as Prisma.RangeInstanceUncheckedUpdateInput });
      if (jobPatch) {
        const { topologySnapshot, ...rest } = jobPatch;
        await tx.provisionJob.update({ where: { id: job.id }, data: { ...rest, ...(topologySnapshot ? { topologySnapshot: topologySnapshot as Prisma.InputJsonValue } : {}) } });
      }
      if (verifiedRelease && instancePatch.status === 'destroyed' && jobPatch?.status === 'succeeded') {
        const now = new Date();
        await tx.provisionJobStepLog.create({ data: { jobId: job.id, cloudWorkspaceId: instance.cloudWorkspaceId, stepName: 'verify_destroy', status: 'succeeded', startedAt: now, finishedAt: now, message: '原单机已完成云端释放核验。' } });
      }
      return true;
    });
  }

  private async withoutClosedTeachingAccess(tx: Prisma.TransactionClient, id: string, input: UpdateRangeInstanceInput) {
    if (input.status !== 'running' && !(input.status === 'creating' && input.accessEntry)) return input;
    const closing = await tx.rangeInstance.count({ where: { id, teachingAttempt: { environmentCloseRequestedAt: { not: null } } } });
    return closing ? { ...input, status: 'creating' as const, accessEntry: null } : input;
  }

  // --- Packed Image Artifact Lease ---

  async claimPackedImageArtifact(id: string, token: string, expiresAt: Date): Promise<boolean> {
    return (await this.prisma.packedImageArtifact.updateMany({ where: { id, OR: [{ leaseToken: null }, { leaseExpiresAt: { lte: new Date() } }] }, data: { leaseToken: token, leaseExpiresAt: expiresAt } })).count === 1;
  }

  async renewPackedImageArtifactClaim(id: string, token: string, expiresAt: Date): Promise<boolean> {
    return (await this.prisma.packedImageArtifact.updateMany({ where: { id, leaseToken: token }, data: { leaseExpiresAt: expiresAt } })).count === 1;
  }

  async releasePackedImageArtifactClaim(id: string, token: string): Promise<void> {
    await this.prisma.packedImageArtifact.updateMany({ where: { id, leaseToken: token }, data: { leaseToken: null, leaseExpiresAt: null } });
  }

  async withPackedImageArtifactClaim<T>(id: string, token: string, work: (tx: PrismaService, txAdmin: AdminTransactionsService) => Promise<T>): Promise<T> {
    return this.prisma.$transaction(async (tx) => {
      await tx.packedImageArtifact.update({ where: { id, leaseToken: token, leaseExpiresAt: { gt: new Date() } }, data: { leaseExpiresAt: new Date(Date.now() + 300_000) } });
      const scoped = tx as unknown as PrismaService;
      return work(scoped, new AdminTransactionsService(scoped));
    });
  }

  // --- Billing Atomic Transactions ---

  reopenObservedBillingLedger(expected: BillingLedgerResourceRecord, observedAt: Date): Promise<boolean> {
    return reopenObservedBillingLedgerTx(this.prisma, expected, observedAt);
  }

  endOssBillingBinding(expected: BillingLedgerResourceRecord, endedAt: Date): Promise<boolean> {
    return endOssBillingBindingTx(this.prisma, expected, endedAt);
  }

  repairBillingLedgerOrigin(input: RepairBillingLedgerOriginInput): Promise<boolean> {
    return repairBillingLedgerOriginTx(this.prisma, input);
  }

  replaceBillingDay(input: {
    replacementSyncBatchId?: string; cloudProvider?: CloudProvider; cloudAccountUid: string;
    billingDate: string; lineItems: CreateBillingLineItemInput[]; anomalies: CreateBillingAnomalyInput[];
  }): Promise<void> {
    return replaceBillingDayTx(this.prisma, input);
  }
}
