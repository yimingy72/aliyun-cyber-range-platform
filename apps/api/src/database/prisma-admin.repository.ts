import { billingAmountFields } from '../admin/billing-amount';
import { assertTeachingSourceCanBeRemoved } from '../teaching/published-source-retention';
import { expiredSingleDestroyDecision } from '../provisioning/automatic-destroy-policy';
import { getCurrentCloudWorkspaceId, getCurrentCloudWorkspaceScope, requireCurrentCloudWorkspaceId, runInSystemCloudWorkspaceScope } from '../auth/cloud-workspace-scope';
import { rangeDraftSourceDigest } from '../admin/range-draft-change-policy';
import { isProvisionLaunchJob } from '../admin/provision-job-intent';
import type { RangeDnsVerification } from '../admin/range-dns-types';
import { ConflictException, ForbiddenException, Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

import { Prisma } from '@aliyun-cyber-range/database/generated/client';
import {
  AdminRepository,
  BillingAnomalyRecord,
  BillingImageImportResourceRecord,
  BillingLedgerResourceRecord,
  BillingLineItemRecord,
  CloudProvider,
  CloudResourceDriftRecord,
  CloudImageSnapshotRecord,
  CloudImageRemovalSource,
  CloudImageRemovalReservation,
  CollectImageCatalogItemInput,
  CollectPlatformImageAssetInput,
  CompleteRangeInstanceDraftApplyInput,
  CreatePlatformImageTagInput,
  CreateBillingAnomalyInput,
  CreateBillingLedgerResourceInput,
  CreateBillingLineItemInput,
  CreateIdempotentOperationInput,
  CreateOperationConfirmationInput,
  CreatePlatformUserInput,
  CreateProvisionJobInput,
  QueueRangeInstanceJobInput,
  ProvisionJobTopologySnapshot,
  CreateProvisionJobStepLogInput,
  CreateSingleInstanceBatchInput,
  CreateRangeInstanceInput,
  CreateRangeTemplateInput,
  CreateRangeTemplateFromInstanceInput,
  SaveRangeInstanceAsTemplateResult,
  ApplyRangeInstanceDraftInput,
  FindBillingLedgerResourceInput,
  ImageCatalogItemRecord,
  IdempotentOperationRecord,
  ListBillingAnomaliesFilter,
  ListBillingLineItemsFilter,
  ListImageCatalogItemsFilter,
  ListImageSnapshotsFilter,
  ListPlatformImageAssetsFilter,
  OperationAuditEventInput,
  OperationAuditEventRecord,
  OperationConfirmationRecord,
  PlatformUserRecord,
  PackedImageArtifactRecord,
  CreatePackedImageArtifactInput,
  UpdatePackedImageArtifactInput,
  PlatformImageAssetRecord,
  PlatformImageTagRecord,
  ProvisionJobRecord,
  ProvisionJobSchedulingRecord,
  ExpiryJobFilter,
  ListPendingProvisionJobsInput,
  SingleInstanceBatchProvisionLease,
  ProvisionJobStepLogRecord,
  ReconcileImageSnapshotsInput,
  RangeInstanceRecord, RangeDirectoryRecord, JobTimelineOwner,
  RangeLaunchReceipt,
  RangeResourceSummary,
  RangeInstanceSchedulingRecord,
  RangeInstanceDraftRevisionConflictError,
  SaveRangeInstanceDraftInput,
  SyncRangeInstanceDraftToTemplateInput,
  SingleInstanceBatchRecord,
  SingleInstanceBatchWithInstancesRecord,
  RangeTemplateRecord,
  type RangeTemplateDirectoryFilter,
  type RangeTemplateDirectoryRecord,
  SaveRangeTemplateTopologyInput,
  TemplateRevisionConflictError,
  UpsertImageSnapshotsInput,
  UpsertCloudResourceDriftInput,
  UpdateBillingLedgerResourceInput,
  RepairBillingLedgerOriginInput,
  UpdateIdempotentOperationInput,
  UpdatePlatformUserInput,
  UpdateProvisionJobInput,
  UpdateProvisionJobStepLogInput,
  UpdateRangeInstanceInput,
  UpdateRangeTemplateMetadataInput,
} from '../admin/admin.repository';
import { toAccountScopeKey } from '../admin/image-account-scope';
import { PrismaService } from './prisma.service';

function workspaceProvider(): CloudProvider {
  const scope = getCurrentCloudWorkspaceScope();
  return scope && !('system' in scope) ? scope.provider : 'alibaba_cloud';
}

const schedulingInstanceSelect = {
  cloudWorkspaceId: true,
  cloudProvider: true,
  id: true, instanceMode: true, singleInstanceBatchId: true, status: true,
  lastJobId: true, ownerUserId: true, expiresAt: true,
} as const;

function isSerializableTransactionConflict(error: unknown) {
  if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2034') {
    return true;
  }

  return error instanceof Error && /could not serialize access|write conflict|deadlock/i.test(error.message);
}

function toBillingLineItemRecord(
  record: {
    id: string;
    cloudProvider: CloudProvider;
    cloudAccountUid: string | null;
    syncBatchId: string;
    sourceFingerprint: string;
    billCycle: string;
    billingDate: Date;
    productCode: string;
    productDetail: string | null;
    billItem: string;
    cloudResourceId: string;
    cloudResourceType: BillingLineItemRecord['cloudResourceType'];
    pretaxAmount: Prisma.Decimal;
    currency: string;
    billingScope: BillingLineItemRecord['billingScope'];
    ownerUserId: string | null;
    matchedLedgerId: string | null;
    rawPayload: Prisma.JsonValue;
    createdAt: Date;
    updatedAt: Date;
  },
): BillingLineItemRecord {
  return {
    ...record,
    ...billingAmountFields(record.pretaxAmount),
    rawPayload: (record.rawPayload ?? {}) as Record<string, unknown>,
  };
}

function toBillingAnomalyRecord(
  record: {
    id: string;
    cloudProvider: CloudProvider;
    cloudAccountUid: string | null;
    syncBatchId: string;
    sourceFingerprint: string;
    billCycle: string;
    billingDate: Date;
    cloudResourceId: string;
    cloudResourceType: BillingAnomalyRecord['cloudResourceType'];
    pretaxAmount: Prisma.Decimal;
    currency: string;
    reason: string;
    rawPayload: Prisma.JsonValue;
    createdAt: Date;
    updatedAt: Date;
  },
): BillingAnomalyRecord {
  return {
    ...record,
    ...billingAmountFields(record.pretaxAmount),
    rawPayload: (record.rawPayload ?? {}) as Record<string, unknown>,
  };
}

function toCloudResourceDriftRecord(record: {
  id: string;
  cloudProvider: CloudResourceDriftRecord['cloudProvider'];
  regionId: string;
  cloudResourceType: string;
  cloudResourceId: string;
  rangeInstanceId: string | null;
  severity: CloudResourceDriftRecord['severity'];
  reason: string;
  tagsSnapshot: Prisma.JsonValue;
  firstSeenAt: Date;
  lastSeenAt: Date;
  resolvedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}): CloudResourceDriftRecord {
  return {
    ...record,
    tagsSnapshot: (record.tagsSnapshot ?? {}) as Record<string, unknown>,
  };
}

function toOperationJson(value: Record<string, unknown> | null) {
  return value === null ? Prisma.JsonNull : (value as Prisma.InputJsonValue);
}

function toOperationConfirmationRecord(record: {
  id: string;
  actorUserId: string;
  oauthClientId: string;
  toolName: string;
  argumentsHash: string;
  targetSnapshot: Prisma.JsonValue | null;
  idempotencyKey: string;
  expiresAt: Date;
  consumedAt: Date | null;
  createdAt: Date;
}): OperationConfirmationRecord {
  return {
    ...record,
    targetSnapshot: (record.targetSnapshot ?? null) as Record<string, unknown> | null,
  };
}

function toIdempotentOperationRecord(record: {
  id: string;
  actorUserId: string;
  toolName: string;
  idempotencyKey: string;
  argumentsHash: string;
  operationId: string;
  status: IdempotentOperationRecord['status'];
  result: Prisma.JsonValue | null;
  errorCode: string | null;
  createdAt: Date;
  updatedAt: Date;
}): IdempotentOperationRecord {
  return {
    ...record,
    result: (record.result ?? null) as Record<string, unknown> | null,
  };
}

const platformImageAssetTagInclude = {
  tags: {
    include: {
      tag: true,
    },
    orderBy: {
      tag: {
        name: 'asc',
      },
    },
  },
} as const;

type PlatformImageAssetWithTags = Omit<PlatformImageAssetRecord, 'tags'> & {
  tags: Array<{ tag: PlatformImageTagRecord }>;
};

function toPlatformImageAssetRecord(record: PlatformImageAssetWithTags): PlatformImageAssetRecord {
  const { tags, ...asset } = record;

  return {
    ...asset,
    tags: tags.map((entry) => entry.tag),
  };
}

function toOperationAuditEventRecord(record: {
  id: string;
  operationId: string;
  requestId: string;
  actorUserId: string;
  source: OperationAuditEventRecord['source'];
  oauthClientId: string | null;
  toolName: string;
  phase: OperationAuditEventRecord['phase'];
  targetType: string | null;
  targetId: string | null;
  sanitizedInput: Prisma.JsonValue | null;
  jobId: string | null;
  errorCode: string | null;
  durationMs: number | null;
  createdAt: Date;
}): OperationAuditEventRecord {
  return {
    ...record,
    sanitizedInput: (record.sanitizedInput ?? null) as Record<string, unknown> | null,
  };
}

@Injectable()
export class PrismaAdminRepository implements AdminRepository {
  constructor(private readonly prisma: PrismaService) {}

  async createPlatformUser(input: CreatePlatformUserInput): Promise<PlatformUserRecord> {
    return this.prisma.platformUser.create({
      data: {
        id: input.id,
        username: input.username,
        loginUsername: input.loginUsername ?? input.username,
        cloudWorkspaceId: input.isPlatformManager ? null : input.cloudWorkspaceId ?? getCurrentCloudWorkspaceId() ?? 'legacy-unbound',
        isPlatformManager: input.isPlatformManager ?? false,
        selectedCloudWorkspaceId: input.selectedCloudWorkspaceId ?? null,
        passwordHash: input.passwordHash,
        oidcIssuer: input.oidcIssuer ?? null,
        oidcSubject: input.oidcSubject ?? null,
        role: input.role,
        status: input.status ?? 'active',
      },
    }) as Promise<PlatformUserRecord>;
  }

  async listPlatformUsers(): Promise<PlatformUserRecord[]> {
    return this.prisma.platformUser.findMany({
      where: { isPlatformManager: false },
      orderBy: {
        createdAt: 'desc',
      },
    }) as Promise<PlatformUserRecord[]>;
  }

  private withUserVisibility<T>(read: (where: Prisma.PlatformUserWhereInput) => Promise<T>) {
    const cloudWorkspaceId = getCurrentCloudWorkspaceId();
    if (!cloudWorkspaceId) return read({});
    return runInSystemCloudWorkspaceScope(() => read({ OR: [{ cloudWorkspaceId }, { isPlatformManager: true, cloudWorkspaceId: null }] }));
  }

  async listCreatorUsernames(ids: string[]) {
    if (!ids.length) return [];
    return this.withUserVisibility(where => this.prisma.platformUser.findMany({
      where: { ...where, id: { in: ids } }, select: { id: true, username: true },
    }));
  }

  getPlatformUserById(id: string): Promise<PlatformUserRecord | null> {
    return this.withUserVisibility(where => this.prisma.platformUser.findFirst({ where: { ...where, id } }));
  }

  async getPlatformUserByUsername(username: string): Promise<PlatformUserRecord | null> {
    return this.prisma.platformUser.findFirst({
      where: { username },
    }) as Promise<PlatformUserRecord | null>;
  }

  async getPlatformUserByOidcIdentity(issuer: string, subject: string): Promise<PlatformUserRecord | null> {
    return this.prisma.platformUser.findUnique({
      where: {
        oidcIssuer_oidcSubject: {
          oidcIssuer: issuer,
          oidcSubject: subject,
        },
      },
    }) as Promise<PlatformUserRecord | null>;
  }

  async updatePlatformUser(id: string, input: UpdatePlatformUserInput): Promise<PlatformUserRecord> {
    return this.prisma.platformUser.update({
      where: { id },
      data: {
        ...(input.username !== undefined ? { username: input.username } : {}),
        ...(input.loginUsername !== undefined ? { loginUsername: input.loginUsername } : {}),
        ...(input.selectedCloudWorkspaceId !== undefined ? { selectedCloudWorkspaceId: input.selectedCloudWorkspaceId } : {}),
        ...(input.passwordHash !== undefined ? { passwordHash: input.passwordHash } : {}),
        ...(input.oidcIssuer !== undefined ? { oidcIssuer: input.oidcIssuer } : {}),
        ...(input.oidcSubject !== undefined ? { oidcSubject: input.oidcSubject } : {}),
        ...(input.role !== undefined ? { role: input.role } : {}),
        ...(input.status !== undefined ? { status: input.status } : {}),
      },
    }) as Promise<PlatformUserRecord>;
  }

  async countActiveAdmins(): Promise<number> {
    return this.prisma.platformUser.count({
      where: {
        role: 'admin',
        status: 'active',
      },
    });
  }

  async createOperationConfirmation(input: CreateOperationConfirmationInput): Promise<OperationConfirmationRecord> {
    return toOperationConfirmationRecord(
      await this.prisma.operationConfirmation.create({
        data: {
          ...input,
          targetSnapshot: toOperationJson(input.targetSnapshot),
        },
      }),
    );
  }

  async getOperationConfirmationById(id: string): Promise<OperationConfirmationRecord | null> {
    const record = await this.prisma.operationConfirmation.findUnique({ where: { id } });
    return record ? toOperationConfirmationRecord(record) : null;
  }

  async consumeOperationConfirmation(id: string, consumedAt: Date): Promise<OperationConfirmationRecord | null> {
    const updated = await this.prisma.operationConfirmation.updateMany({
      where: { id, consumedAt: null, expiresAt: { gt: consumedAt } },
      data: { consumedAt },
    });

    if (updated.count !== 1) {
      return null;
    }

    return this.getOperationConfirmationById(id);
  }

  async createIdempotentOperation(input: CreateIdempotentOperationInput): Promise<IdempotentOperationRecord> {
    return toIdempotentOperationRecord(await this.prisma.idempotentOperation.create({ data: input }));
  }

  async getIdempotentOperation(actorUserId: string, toolName: string, idempotencyKey: string): Promise<IdempotentOperationRecord | null> {
    const record = await this.prisma.idempotentOperation.findUnique({
      where: { cloudWorkspaceId_actorUserId_toolName_idempotencyKey: { cloudWorkspaceId: getCurrentCloudWorkspaceId() ?? 'legacy-unbound', actorUserId, toolName, idempotencyKey } },
    });
    return record ? toIdempotentOperationRecord(record) : null;
  }

  async getIdempotentOperationByOperationId(operationId: string): Promise<IdempotentOperationRecord | null> {
    const record = await this.prisma.idempotentOperation.findUnique({ where: { operationId } });
    return record ? toIdempotentOperationRecord(record) : null;
  }

  async updateIdempotentOperation(id: string, input: UpdateIdempotentOperationInput): Promise<IdempotentOperationRecord> {
    return toIdempotentOperationRecord(
      await this.prisma.idempotentOperation.update({
        where: { id },
        data: {
          ...(input.status !== undefined ? { status: input.status } : {}),
          ...(input.result !== undefined ? { result: toOperationJson(input.result) } : {}),
          ...(input.errorCode !== undefined ? { errorCode: input.errorCode } : {}),
        },
      }),
    );
  }

  async appendOperationAuditEvent(input: OperationAuditEventInput): Promise<OperationAuditEventRecord> {
    return toOperationAuditEventRecord(
      await this.prisma.operationAuditEvent.create({
        data: {
          operationId: input.operationId,
          requestId: input.requestId,
          actorUserId: input.actorUserId,
          source: input.source,
          oauthClientId: input.oauthClientId ?? null,
          toolName: input.toolName,
          phase: input.phase,
          targetType: input.targetType ?? null,
          targetId: input.targetId ?? null,
          sanitizedInput: toOperationJson(input.sanitizedInput ?? null),
          jobId: input.jobId ?? null,
          errorCode: input.errorCode ?? null,
          durationMs: input.durationMs ?? null,
        },
      }),
    );
  }

  async getDispatchedOperationByJobId(jobId: string): Promise<OperationAuditEventRecord | null> {
    const record = await this.prisma.operationAuditEvent.findFirst({
      where: { jobId, phase: 'dispatched' },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    });
    return record ? toOperationAuditEventRecord(record) : null;
  }

  listRangeTemplateNames(ids: string[]) {
    return this.prisma.rangeTemplate.findMany({ where: { id: { in: ids } }, select: { id: true, name: true, slug: true } });
  }

  async listRangeTemplates(): Promise<RangeTemplateRecord[]> {
    return this.prisma.rangeTemplate.findMany({
      include: {
        currentDraftVersion: true,
        currentPublishedVersion: true,
        versions: true,
      },
      orderBy: {
        createdAt: 'desc',
      },
    }) as Promise<RangeTemplateRecord[]>;
  }

  listRangeTemplateDirectory(filter: RangeTemplateDirectoryFilter) {
    const visible: Prisma.RangeTemplateWhereInput[] = [];
    if (filter.published) visible.push({ visibility: 'platform', currentPublishedVersionId: { not: null } });
    if (filter.ownerUserId !== undefined) visible.push({ ownerUserId: filter.ownerUserId });
    const conditions: Prisma.RangeTemplateWhereInput[] = [];
    if (filter.creatorUserId !== undefined) {
      conditions.push({ OR: [{ creatorUserId: filter.creatorUserId }, { creatorUserId: null, ownerUserId: filter.creatorUserId }] });
    }
    if (visible.length) conditions.push({ OR: visible });
    const topology = { topologyGraph: true, topologySpec: true } as const;
    return this.prisma.rangeTemplate.findMany({
      where: { id: filter.id, ...(conditions.length ? { AND: conditions } : {}) },
      select: { id: true, name: true, createdBy: true, creatorUserId: true, ownerUserId: true, description: true,
        slug: true, cloudProvider: true, iacType: true, visibility: true, revision: true, currentPublishedVersionId: true,
        createdAt: true, updatedAt: true, ...topology, currentPublishedVersion: { select: topology }, currentDraftVersion: { select: topology } },
      orderBy: { createdAt: 'desc' },
    }) as Promise<RangeTemplateDirectoryRecord[]>;
  }

  async getRangeTemplateById(id: string, includeHistory = true): Promise<RangeTemplateRecord | null> {
    return this.prisma.rangeTemplate.findUnique({
      where: {
        id,
      },
      include: {
        currentDraftVersion: true,
        currentPublishedVersion: true,
        versions: includeHistory,
      },
    }) as Promise<RangeTemplateRecord | null>;
  }

  async getRangeTemplateVersionById(id: string) {
    return this.prisma.rangeTemplateVersion.findUnique({
      where: { id },
    }) as Promise<import('../admin/admin.repository').RangeTemplateVersionRecord | null>;
  }

  async createRangeTemplate(input: CreateRangeTemplateInput): Promise<RangeTemplateRecord> {
    return this.prisma.$transaction(tx => this.createRangeTemplateInTransaction(tx, input));
  }

  async createRangeTemplateFromInstance(input: CreateRangeTemplateFromInstanceInput): Promise<SaveRangeInstanceAsTemplateResult | null> {
    const toolName = 'range_instance_save_as_template';
    const replay = async () => {
      const existing = await this.getIdempotentOperation(input.actorUserId, toolName, input.idempotencyKey);
      if (!existing) return null;
      if (existing.argumentsHash !== input.argumentsHash || existing.cloudWorkspaceId !== getCurrentCloudWorkspaceId() || existing.status !== 'succeeded' || !existing.result)
        throw new ConflictException('Template copy idempotency key is bound to another request');
      return existing.result as SaveRangeInstanceAsTemplateResult;
    };
    if (input.teaching) await this.prisma.$transaction(input.teaching.verifyAuthor);
    const prior = await replay();
    if (prior) return prior;
    try {
      return await this.prisma.$transaction(async tx => {
        if (input.teaching) await input.teaching.verifyAuthor(tx);
        // Lock the source revision; creation and replay receipt commit together.
        const locked = await tx.rangeInstance.updateMany({ where: {
          id: input.rangeInstanceId, instanceMode: 'range', status: 'running',
          draftRevision: input.expectedDraftRevision,
          ...(input.isAdmin ? {} : { ownerUserId: input.teaching?.learnerId ?? input.actorUserId }),
        }, data: { draftRevision: { increment: 0 } } });
        if (locked.count !== 1) return null;
        const source = await tx.rangeInstance.findUnique({ where: { id: input.rangeInstanceId } });
        if (!source?.draftTopologyGraph || !source.draftTopologySpec || !source.draftScenarioTemplateSpec || !source.draftCompiledProvisionSpec || source.cloudProvider !== input.template.cloudProvider) return null;
        const template = await this.createRangeTemplateInTransaction(tx, input.template);
        const result: SaveRangeInstanceAsTemplateResult = { id: template.id, templateId: template.id, name: template.name,
          visibility: 'private', rangeInstanceId: input.rangeInstanceId, sourceDraftRevision: input.expectedDraftRevision };
        await tx.idempotentOperation.create({ data: { actorUserId: input.actorUserId, toolName, idempotencyKey: input.idempotencyKey,
          argumentsHash: input.argumentsHash, operationId: input.operationId, status: 'succeeded', result } });
        return result;
      }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
    } catch (error) {
      const completed = await replay();
      if (completed) return completed;
      if (isSerializableTransactionConflict(error)) throw new RangeInstanceDraftRevisionConflictError();
      throw error;
    }
  }

  private async createRangeTemplateInTransaction(tx: Prisma.TransactionClient, input: CreateRangeTemplateInput): Promise<RangeTemplateRecord> {
    const template = await tx.rangeTemplate.create({
      data: {
        name: input.name,
        createdBy: input.createdBy ?? 'admin',
        creatorUserId: input.creatorUserId ?? null,
        ownerUserId: input.ownerUserId ?? null,
        description: input.description ?? null,
        slug: input.slug,
        version: input.version,
        cloudProvider: input.cloudProvider ?? workspaceProvider(),
        iacType: input.iacType ?? 'opentofu',
        modulePathOrRef: input.modulePathOrRef,
        topologySpec: input.topologySpec as Prisma.InputJsonValue,
        topologyGraph: (input.topologyGraph ?? null) as Prisma.InputJsonValue | Prisma.NullableJsonNullValueInput,
        scenarioTemplateSpec: (input.scenarioTemplateSpec ?? null) as
          | Prisma.InputJsonValue
          | Prisma.NullableJsonNullValueInput,
        compiledProvisionSpec: (input.compiledProvisionSpec ?? null) as
          | Prisma.InputJsonValue
          | Prisma.NullableJsonNullValueInput,
        compiledSpec: (input.compiledSpec ?? null) as Prisma.InputJsonValue | Prisma.NullableJsonNullValueInput,
        variableSchema: (input.variableSchema ?? {}) as Prisma.InputJsonValue,
        outputSchema: (input.outputSchema ?? {}) as Prisma.InputJsonValue,
        visibility: input.visibility ?? 'private',
        ...(input.defaultNetworkPolicy
          ? {
              defaultNetworkPolicy: input.defaultNetworkPolicy as Prisma.InputJsonValue,
            }
          : {}),
      },
    });

    const draftVersion = await tx.rangeTemplateVersion.create({
      data: {
        templateId: template.id,
        version: input.version,
        status: 'draft',
        modulePathOrRef: input.modulePathOrRef,
        topologySpec: input.topologySpec as Prisma.InputJsonValue,
        topologyGraph: (input.topologyGraph ?? null) as Prisma.InputJsonValue | Prisma.NullableJsonNullValueInput,
        scenarioTemplateSpec: (input.scenarioTemplateSpec ?? null) as
          | Prisma.InputJsonValue
          | Prisma.NullableJsonNullValueInput,
        compiledProvisionSpec: (input.compiledProvisionSpec ?? null) as
          | Prisma.InputJsonValue
          | Prisma.NullableJsonNullValueInput,
        compiledSpec: (input.compiledSpec ?? null) as Prisma.InputJsonValue | Prisma.NullableJsonNullValueInput,
        variableSchema: (input.variableSchema ?? {}) as Prisma.InputJsonValue,
        outputSchema: (input.outputSchema ?? {}) as Prisma.InputJsonValue,
        ...(input.defaultNetworkPolicy
          ? {
              defaultNetworkPolicy: input.defaultNetworkPolicy as Prisma.InputJsonValue,
            }
          : {}),
      },
    });

    await tx.rangeTemplate.update({
      where: { id: template.id },
      data: {
        currentDraftVersionId: draftVersion.id,
      },
    });

    return tx.rangeTemplate.findUnique({
      where: { id: template.id },
      include: {
        currentDraftVersion: true,
        currentPublishedVersion: true,
        versions: true,
      },
    }) as Promise<RangeTemplateRecord>;
  }

  async updateRangeTemplateMetadata(
    id: string,
    input: UpdateRangeTemplateMetadataInput,
  ): Promise<RangeTemplateRecord> {
    return this.prisma.$transaction(async (tx) => {
      const existing = await tx.rangeTemplate.findUniqueOrThrow({ where: { id } });

      if (existing.revision !== input.expectedRevision) {
        throw new TemplateRevisionConflictError();
      }

      const changed =
        (input.name !== undefined && input.name !== existing.name) ||
        (input.description !== undefined && input.description !== existing.description);

      if (changed) {
        const updated = await tx.rangeTemplate.updateMany({
          where: {
            id,
            revision: input.expectedRevision,
          },
          data: {
            ...(input.name !== undefined ? { name: input.name } : {}),
            ...(input.description !== undefined ? { description: input.description } : {}),
            revision: { increment: 1 },
          },
        });

        if (updated.count !== 1) {
          throw new TemplateRevisionConflictError();
        }
      }

      return tx.rangeTemplate.findUniqueOrThrow({
        where: { id },
        include: {
          currentDraftVersion: true,
          currentPublishedVersion: true,
          versions: true,
        },
      }) as Promise<RangeTemplateRecord>;
    });
  }

  async saveRangeTemplateTopology(
    id: string,
    input: SaveRangeTemplateTopologyInput,
  ): Promise<RangeTemplateRecord> {
    return this.prisma.$transaction(async (tx) => {
      const existing = await tx.rangeTemplate.findUniqueOrThrow({
        where: { id },
        include: {
          currentDraftVersion: true,
          currentPublishedVersion: true,
        },
      });

      if (existing.revision !== input.expectedRevision) {
        throw new TemplateRevisionConflictError();
      }

      if (!existing.currentDraftVersion) {
        throw new Error('Current editable template snapshot not found');
      }

      const topologyChanged =
        !isDeepStrictEqual(existing.currentDraftVersion.topologySpec, input.topologySpec) ||
        !isDeepStrictEqual(existing.currentDraftVersion.topologyGraph, input.topologyGraph) ||
        !isDeepStrictEqual(existing.currentDraftVersion.scenarioTemplateSpec, input.scenarioTemplateSpec) ||
        !isDeepStrictEqual(existing.currentDraftVersion.compiledProvisionSpec, input.compiledProvisionSpec) ||
        !isDeepStrictEqual(existing.currentDraftVersion.compiledSpec, input.compiledSpec);

      if (topologyChanged) {
        await tx.rangeTemplateVersion.update({
          where: { id: existing.currentDraftVersion.id },
          data: {
            topologySpec: input.topologySpec as Prisma.InputJsonValue,
            topologyGraph: input.topologyGraph as Prisma.InputJsonValue,
            scenarioTemplateSpec: input.scenarioTemplateSpec as Prisma.InputJsonValue,
            compiledProvisionSpec: input.compiledProvisionSpec as Prisma.InputJsonValue,
            compiledSpec: input.compiledSpec as Prisma.InputJsonValue,
          },
        });

        if (existing.currentPublishedVersion) {
          await tx.rangeTemplateVersion.update({
            where: { id: existing.currentPublishedVersion.id },
            data: { status: 'archived' },
          });
        }

        const updated = await tx.rangeTemplate.updateMany({
          where: {
            id,
            revision: input.expectedRevision,
          },
          data: {
            topologySpec: input.topologySpec as Prisma.InputJsonValue,
            topologyGraph: input.topologyGraph as Prisma.InputJsonValue,
            scenarioTemplateSpec: input.scenarioTemplateSpec as Prisma.InputJsonValue,
            compiledProvisionSpec: input.compiledProvisionSpec as Prisma.InputJsonValue,
            compiledSpec: input.compiledSpec as Prisma.InputJsonValue,
            visibility: 'private',
            currentPublishedVersionId: null,
            revision: { increment: 1 },
          },
        });

        if (updated.count !== 1) {
          throw new TemplateRevisionConflictError();
        }
      }

      return tx.rangeTemplate.findUniqueOrThrow({
        where: { id },
        include: {
          currentDraftVersion: true,
          currentPublishedVersion: true,
          versions: true,
        },
      }) as Promise<RangeTemplateRecord>;
    });
  }

  async syncRangeInstanceDraftToTemplate(
    input: SyncRangeInstanceDraftToTemplateInput,
  ): Promise<RangeTemplateRecord | null> {
    return this.prisma.$transaction(async (transaction) => {
      if (input.verifyTeachingAuthor) await input.verifyTeachingAuthor(transaction);
      const instance = await transaction.rangeInstance.findUnique({
        where: { id: input.rangeInstanceId },
      });

      if (
        !instance ||
        instance.status !== 'running' ||
        !instance.templateId ||
        instance.draftRevision !== input.expectedDraftRevision ||
        !instance.draftTopologyGraph ||
        !instance.draftTopologySpec ||
        !instance.draftScenarioTemplateSpec ||
        !instance.draftCompiledProvisionSpec
      ) {
        return null;
      }

      const template = await transaction.rangeTemplate.findUnique({
        where: { id: instance.templateId },
        include: {
          currentDraftVersion: true,
          currentPublishedVersion: true,
        },
      });

      if (
        !template ||
        template.revision !== input.expectedTemplateRevision ||
        !template.currentDraftVersion
      ) {
        return null;
      }

      const guardedInstance = await transaction.rangeInstance.updateMany({
        where: {
          id: instance.id,
          status: 'running',
          draftRevision: input.expectedDraftRevision,
        },
        data: {
          draftRevision: { increment: 0 },
        },
      });

      if (guardedInstance.count !== 1) {
        return null;
      }

      const topologyChanged =
        !isDeepStrictEqual(template.currentDraftVersion.topologySpec, input.topology.topologySpec) ||
        !isDeepStrictEqual(template.currentDraftVersion.topologyGraph, input.topology.topologyGraph) ||
        !isDeepStrictEqual(template.currentDraftVersion.scenarioTemplateSpec, input.topology.scenarioTemplateSpec) ||
        !isDeepStrictEqual(template.currentDraftVersion.compiledProvisionSpec, input.topology.compiledProvisionSpec) ||
        !isDeepStrictEqual(template.currentDraftVersion.compiledSpec, input.topology.compiledSpec);

      if (topologyChanged) {
        await transaction.rangeTemplateVersion.update({
          where: { id: template.currentDraftVersion.id },
          data: {
            topologySpec: input.topology.topologySpec as Prisma.InputJsonValue,
            topologyGraph: input.topology.topologyGraph as Prisma.InputJsonValue,
            scenarioTemplateSpec: input.topology.scenarioTemplateSpec as Prisma.InputJsonValue,
            compiledProvisionSpec: input.topology.compiledProvisionSpec as Prisma.InputJsonValue,
            compiledSpec: input.topology.compiledSpec as Prisma.InputJsonValue,
          },
        });

        const updatedTemplate = await transaction.rangeTemplate.updateMany({
          where: {
            id: template.id,
            revision: input.expectedTemplateRevision,
          },
          data: {
            topologySpec: input.topology.topologySpec as Prisma.InputJsonValue,
            topologyGraph: input.topology.topologyGraph as Prisma.InputJsonValue,
            scenarioTemplateSpec: input.topology.scenarioTemplateSpec as Prisma.InputJsonValue,
            compiledProvisionSpec: input.topology.compiledProvisionSpec as Prisma.InputJsonValue,
            compiledSpec: input.topology.compiledSpec as Prisma.InputJsonValue,
            revision: { increment: 1 },
          },
        });

        if (updatedTemplate.count !== 1) {
          throw new TemplateRevisionConflictError();
        }
      }

      return transaction.rangeTemplate.findUniqueOrThrow({
        where: { id: template.id },
        include: {
          currentDraftVersion: true,
          currentPublishedVersion: true,
          versions: true,
        },
      }) as Promise<RangeTemplateRecord>;
    });
  }

  async publishRangeTemplateToPlatform(id: string, expectedRevision: number): Promise<RangeTemplateRecord> {
    return this.prisma.$transaction(async (tx) => {
      const template = await tx.rangeTemplate.findUniqueOrThrow({
        where: { id },
        include: {
          currentDraftVersion: true,
          currentPublishedVersion: true,
        },
      });

      if (template.revision !== expectedRevision) {
        throw new TemplateRevisionConflictError();
      }

      if (template.currentPublishedVersion && template.visibility === 'platform') {
        return tx.rangeTemplate.findUniqueOrThrow({
          where: { id },
          include: {
            currentDraftVersion: true,
            currentPublishedVersion: true,
            versions: true,
          },
        }) as Promise<RangeTemplateRecord>;
      }

      if (!template.currentDraftVersion) {
        throw new Error('Current editable template snapshot not found');
      }

      let publishedVersionId = template.currentPublishedVersionId;
      let currentDraftVersionId = template.currentDraftVersionId;

      if (!template.currentPublishedVersion) {
        await tx.rangeTemplateVersion.updateMany({
          where: {
            templateId: id,
            status: 'published',
          },
          data: { status: 'archived' },
        });

        const publishedVersion = await tx.rangeTemplateVersion.update({
          where: { id: template.currentDraftVersion.id },
          data: { status: 'published', publishedAt: new Date() },
        });
        const nextDraft = await tx.rangeTemplateVersion.create({
          data: {
            templateId: template.id,
            version: publishedVersion.version,
            status: 'draft',
            modulePathOrRef: publishedVersion.modulePathOrRef,
            topologySpec: publishedVersion.topologySpec as Prisma.InputJsonValue,
            topologyGraph: publishedVersion.topologyGraph as
              | Prisma.InputJsonValue
              | Prisma.NullableJsonNullValueInput,
            scenarioTemplateSpec: publishedVersion.scenarioTemplateSpec as
              | Prisma.InputJsonValue
              | Prisma.NullableJsonNullValueInput,
            compiledProvisionSpec: publishedVersion.compiledProvisionSpec as
              | Prisma.InputJsonValue
              | Prisma.NullableJsonNullValueInput,
            compiledSpec: publishedVersion.compiledSpec as
              | Prisma.InputJsonValue
              | Prisma.NullableJsonNullValueInput,
            variableSchema: publishedVersion.variableSchema as Prisma.InputJsonValue,
            outputSchema: publishedVersion.outputSchema as Prisma.InputJsonValue,
            defaultNetworkPolicy: publishedVersion.defaultNetworkPolicy as
              | Prisma.InputJsonValue
              | Prisma.NullableJsonNullValueInput,
          },
        });

        publishedVersionId = publishedVersion.id;
        currentDraftVersionId = nextDraft.id;
      }

      const updated = await tx.rangeTemplate.updateMany({
        where: {
          id,
          revision: expectedRevision,
        },
        data: {
          visibility: 'platform',
          currentPublishedVersionId: publishedVersionId,
          currentDraftVersionId,
          revision: { increment: 1 },
        },
      });

      if (updated.count !== 1) {
        throw new TemplateRevisionConflictError();
      }

      return tx.rangeTemplate.findUniqueOrThrow({
        where: { id },
        include: {
          currentDraftVersion: true,
          currentPublishedVersion: true,
          versions: true,
        },
      }) as Promise<RangeTemplateRecord>;
    });
  }

  async unshareRangeTemplate(id: string, expectedRevision: number): Promise<RangeTemplateRecord> {
    return this.prisma.$transaction(async (tx) => {
      const template = await tx.rangeTemplate.findUniqueOrThrow({ where: { id } });

      if (template.revision !== expectedRevision) {
        throw new TemplateRevisionConflictError();
      }

      if (template.visibility === 'private') {
        return tx.rangeTemplate.findUniqueOrThrow({
          where: { id },
          include: {
            currentDraftVersion: true,
            currentPublishedVersion: true,
            versions: true,
          },
        }) as Promise<RangeTemplateRecord>;
      }

      const updated = await tx.rangeTemplate.updateMany({
        where: {
          id,
          revision: expectedRevision,
        },
        data: {
          visibility: 'private',
          revision: { increment: 1 },
        },
      });

      if (updated.count !== 1) {
        throw new TemplateRevisionConflictError();
      }

      return tx.rangeTemplate.findUniqueOrThrow({
        where: { id },
        include: {
          currentDraftVersion: true,
          currentPublishedVersion: true,
          versions: true,
        },
      }) as Promise<RangeTemplateRecord>;
    });
  }

  private async checkTemplateRemoval(tx: Prisma.TransactionClient, id: string) {
    const template = await tx.rangeTemplate.findUnique({ where: { id }, select: { id: true, cloudWorkspaceId: true } });
    if (!template) return;
    await tx.$queryRaw`SELECT id FROM "RangeTemplate" WHERE id=${id} AND "cloudWorkspaceId"=${template.cloudWorkspaceId} FOR UPDATE`;
    const reference = JSON.stringify({ templateSource: { templateId: id } });
    await assertTeachingSourceCanBeRemoved(tx, template.cloudWorkspaceId, Prisma.sql`q.item @> ${reference}::jsonb`);
  }

  async guardRangeTemplateRemoval(id: string) {
    await this.prisma.$transaction(tx => this.checkTemplateRemoval(tx, id));
  }

  async deleteRangeTemplate(id: string, expectedRevision?: number): Promise<void> {
    await this.prisma.$transaction(async tx => {
      await this.checkTemplateRemoval(tx, id);
      await tx.rangeTemplate.delete({ where: { id, ...(expectedRevision === undefined ? {} : { revision: expectedRevision, visibility: 'platform' }) } });
    });
  }

  private cloudImageRemovalFilter(source: CloudImageRemovalSource) {
    const workspaceId = source.cloudWorkspaceId ?? getCurrentCloudWorkspaceId() ?? 'legacy-unbound';
    const currentWorkspace = getCurrentCloudWorkspaceId();
    if (currentWorkspace && workspaceId !== currentWorkspace) throw new ForbiddenException('镜像不属于当前空间。');
    const { provider, accountUid, regionId, imageId } = source;
    return { cloudWorkspaceId: workspaceId, provider, accountScopeKey: toAccountScopeKey(accountUid), regionId, imageId };
  }

  private lockCloudImageRemovalRows(tx: Prisma.TransactionClient, where: ReturnType<PrismaAdminRepository['cloudImageRemovalFilter']>) {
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
    return this.prisma.$transaction(async tx => {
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
    await this.prisma.$transaction(async tx => {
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
    await this.prisma.$transaction(async tx => {
      await this.lockCloudImageRemovalRows(tx, where);
      await tx.cloudImageSnapshot.updateMany({ where, data: { status: 'Deleted', isAvailable: false, lastSyncedAt: new Date() } });
      await tx.platformImageAsset.updateMany({ where: { ...where, enabled: true }, data: { enabled: false } });
    });
  }

  async createSingleInstanceBatch(input: CreateSingleInstanceBatchInput): Promise<SingleInstanceBatchRecord> {
    return this.prisma.singleInstanceBatch.create({
      data: {
        name: input.name,
        platformImageAssetId: input.platformImageAssetId,
        imageId: input.imageId,
        imageDisplayName: input.imageDisplayName,
        cpu: input.cpu,
        memory: input.memory,
        systemDiskSize: input.systemDiskSize,
        quantity: input.quantity,
        remark: input.remark ?? null,
        creatorUserId: input.creatorUserId ?? null,
        createdBy: input.createdBy ?? null,
        ownerUserId: input.ownerUserId ?? null,
        expiresAt: input.expiresAt ?? null,
      },
    }) as Promise<SingleInstanceBatchRecord>;
  }

  async getSingleInstanceBatchById(id: string): Promise<SingleInstanceBatchRecord | null> {
    return this.prisma.singleInstanceBatch.findUnique({
      where: {
        id,
      },
    }) as Promise<SingleInstanceBatchRecord | null>;
  }

  async listSingleInstanceBatchNames(ids: string[]) {
    return ids.length ? this.prisma.singleInstanceBatch.findMany({ where: { id: { in: ids } }, select: { id: true, name: true } }) : [];
  }

  async listSingleInstanceBatchesWithInstances(id?: string): Promise<SingleInstanceBatchWithInstancesRecord[]> {
    const batches = await this.prisma.singleInstanceBatch.findMany({ where: { id },
      include: { instances: { orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] } }, orderBy: { createdAt: 'desc' },
    });
    return batches.map(({ instances, ...batch }) => ({ batch, instances: instances as unknown as RangeInstanceRecord[] }));
  }

  async getSingleInstanceBatchWithInstancesById(id: string) {
    if (!id) return null;
    const [batch] = await this.listSingleInstanceBatchesWithInstances(id);
    return batch ?? null;
  }

  async listStandaloneSingleInstances(): Promise<RangeInstanceRecord[]> {
    const workspace = getCurrentCloudWorkspaceId();
    // A legacy reference to a batch outside the visible workspace still belongs in the standalone list.
    return this.prisma.rangeInstance.findMany({ where: { instanceMode: 'single', OR: [
      { singleInstanceBatchId: null }, ...(workspace ? [{ singleInstanceBatch: { is: { cloudWorkspaceId: { not: workspace } } } }] : []),
    ] }, orderBy: { createdAt: 'desc' } }) as Promise<RangeInstanceRecord[]>;
  }

  countCurrentSingleInstances() {
    return this.prisma.rangeInstance.count({ where: { instanceMode: 'single', status: { notIn: ['destroyed', 'create_failed'] } } });
  }

  async listRangeDirectory(ownerId?: string) {
    return this.prisma.rangeInstance.findMany({ where: { instanceMode: 'range', ownerUserId: ownerId }, orderBy: { createdAt: 'desc' },
      select: { id: true, name: true, createdBy: true, creatorUserId: true, ownerUserId: true, cloudWorkspaceId: true, cloudProvider: true, instanceMode: true,
        status: true, templateId: true, templateNameSnapshot: true, teachingAttemptId: true, teachingPaperItemId: true,
        createdAt: true, expiresAt: true, lastJobId: true, powerControl: true, errorSummary: true, accessEntry: true } }) as Promise<RangeDirectoryRecord[]>;
  }

  async listRangeInstances(instanceMode?: RangeInstanceRecord['instanceMode']): Promise<RangeInstanceRecord[]> {
    return this.prisma.rangeInstance.findMany({ where: { instanceMode }, orderBy: { createdAt: 'desc' } }) as Promise<RangeInstanceRecord[]>;
  }

  async listRangeInstanceTeachingContexts(ids: string[]) {
    if (!ids.length) return [];
    const rows = await this.prisma.rangeInstance.findMany({
      where: { id: { in: ids }, teachingAttemptId: { not: null }, teachingPaperItemId: { not: null } },
      select: {
        id: true,
        teachingAttempt: { select: { participant: { select: {
          username: true, task: { select: { className: true, title: true } },
        } } } },
        teachingPaperItem: { select: { questionVersion: { select: { title: true } } } },
      },
    });
    return rows.flatMap(({ id, teachingAttempt, teachingPaperItem }) => {
      if (!teachingAttempt || !teachingPaperItem) return [];
      const { username, task } = teachingAttempt.participant;
      return [{ id, className: task.className, taskName: task.title, username, questionName: teachingPaperItem.questionVersion.title }];
    });
  }

  async listBillingSourceInstances(): Promise<import('../admin/admin.repository').BillingSourceInstance[]> {
    return this.prisma.rangeInstance.findMany({ orderBy: { createdAt: 'desc' }, select: {
      id: true, name: true, cloudWorkspaceId: true, cloudProvider: true, ownerUserId: true, instanceMode: true,
      singleInstanceBatchId: true, singleInstanceConfig: true, templateId: true, status: true, expiresAt: true,
      lastJobId: true, resourceSummary: true, createdAt: true,
    } }) as Promise<import('../admin/admin.repository').BillingSourceInstance[]>;
  }

  async listBillingSourceJobs() {
    const workspace = requireCurrentCloudWorkspaceId();
    // Keep the two display fields without transferring graphs, scripts or historical credentials.
    return this.prisma.$queryRaw<import('../admin/admin.repository').BillingSourceJob[]>`
      SELECT id, "cloudWorkspaceId", "rangeInstanceId", "jobType"::text AS "jobType", status::text AS status,
             "createdAt", "startedAt", "finishedAt", "retryCount",
             CASE WHEN "topologySnapshot" IS NOT NULL THEN jsonb_build_object('operation', "topologySnapshot"->'operation',
                 'expiryPlan', "topologySnapshot"->'expiryPlan') END AS "topologySnapshot"
      FROM "ProvisionJob" WHERE "cloudWorkspaceId" = ${workspace} ORDER BY "createdAt" DESC`;
  }

  async listRangeLaunchReceipts(instanceIds: string[]): Promise<RangeLaunchReceipt[]> {
    if (!instanceIds.length) return [];
    const workspaceId = requireCurrentCloudWorkspaceId();
    // Project only the public identity, not the large (and potentially sensitive) saved response.
    return this.prisma.$queryRaw<RangeLaunchReceipt[]>(Prisma.sql`
      SELECT "cloudWorkspaceId", "actorUserId", "idempotencyKey", "result"->>'id' AS "rangeInstanceId"
      FROM "IdempotentOperation"
      WHERE "cloudWorkspaceId" = ${workspaceId} AND "toolName" = 'web_range_instance_launch'
        AND "status" = 'succeeded' AND "result"->>'id' IN (${Prisma.join([...new Set(instanceIds)])})
    `);
  }

  async listProvisioningInstancesByIds(ids: string[]): Promise<RangeInstanceSchedulingRecord[]> {
    if (!ids.length) return [];
    return this.prisma.rangeInstance.findMany({ where: { id: { in: [...new Set(ids)] } }, select: schedulingInstanceSelect });
  }

  async listExpiredRangeInstances(now: Date): Promise<RangeInstanceSchedulingRecord[]> {
    return this.prisma.rangeInstance.findMany({ where: {
      expiresAt: { lte: now },
      OR: [{ instanceMode: 'single', status: { in: ['running', 'creating', 'destroy_failed'] } },
        { instanceMode: 'range', status: { in: ['running', 'destroy_failed'] } }],
    }, select: schedulingInstanceSelect, orderBy: [{ expiresAt: 'asc' }, { id: 'asc' }] });
  }

  async archiveDestroyedRangeInstancesForDeletedTemplate(template: RangeTemplateRecord): Promise<void> {
    await this.prisma.rangeInstance.updateMany({
      where: {
        templateId: template.id,
        status: 'destroyed',
      },
      data: {
        templateId: null,
        sourceTemplateVersionId: null,
        templateNameSnapshot: template.name,
        templateSlugSnapshot: template.slug,
        templateVersionSnapshot: template.version,
        templateModulePathSnapshot: template.modulePathOrRef,
      },
    });
  }

  private buildRangeInstanceCreateData(input: CreateRangeInstanceInput) {
    return {
      ...(input.id ? { id: input.id } : {}),
      ...(input.teachingAttemptId ? { teachingAttemptId: input.teachingAttemptId, teachingPaperItemId: input.teachingPaperItemId } : {}),
      cloudProvider: input.cloudProvider ?? workspaceProvider(),
      name: input.name,
      createdBy: input.createdBy ?? 'admin',
      creatorUserId: input.creatorUserId ?? null,
      ownerUserId: input.ownerUserId ?? null,
      templateId: input.templateId ?? null,
      sourceTemplateVersionId: input.sourceTemplateVersionId ?? null,
      templateNameSnapshot: input.templateNameSnapshot ?? null,
      templateSlugSnapshot: input.templateSlugSnapshot ?? null,
      templateVersionSnapshot: input.templateVersionSnapshot ?? null,
      templateModulePathSnapshot: input.templateModulePathSnapshot ?? null,
      runtimeTopologyGraph: (input.runtimeTopologyGraph ?? null) as
        | Prisma.InputJsonValue
        | Prisma.NullableJsonNullValueInput,
      runtimeScenarioTemplateSpec: (input.runtimeScenarioTemplateSpec ?? null) as
        | Prisma.InputJsonValue
        | Prisma.NullableJsonNullValueInput,
      runtimeCompiledProvisionSpec: (input.runtimeCompiledProvisionSpec ?? null) as
        | Prisma.InputJsonValue
        | Prisma.NullableJsonNullValueInput,
      runtimeCredentials: (input.runtimeCredentials ?? null) as
        | Prisma.InputJsonValue
        | Prisma.NullableJsonNullValueInput,
      draftTopologyGraph: (input.draftTopologyGraph ?? null) as
        | Prisma.InputJsonValue
        | Prisma.NullableJsonNullValueInput,
      draftTopologySpec: (input.draftTopologySpec ?? null) as
        | Prisma.InputJsonValue
        | Prisma.NullableJsonNullValueInput,
      draftScenarioTemplateSpec: (input.draftScenarioTemplateSpec ?? null) as
        | Prisma.InputJsonValue
        | Prisma.NullableJsonNullValueInput,
      draftCompiledProvisionSpec: (input.draftCompiledProvisionSpec ?? null) as
        | Prisma.InputJsonValue
        | Prisma.NullableJsonNullValueInput,
      draftRevision: input.draftRevision ?? 0,
      draftUpdatedBy: input.draftUpdatedBy ?? null,
      draftUpdatedAt: input.draftUpdatedAt ?? null,
      status: input.status ?? 'draft',
      instanceMode: input.instanceMode ?? 'range',
      singleInstanceBatchId: input.singleInstanceBatchId ?? null,
      singleInstanceConfig: (input.singleInstanceConfig ?? null) as
        | Prisma.InputJsonValue
        | Prisma.NullableJsonNullValueInput,
      allocatedCidr: input.allocatedCidr ?? null,
      accessEntry: (input.accessEntry ?? null) as Prisma.InputJsonValue | Prisma.NullableJsonNullValueInput,
      resourceSummary: (input.resourceSummary ?? null) as
        | Prisma.InputJsonValue
        | Prisma.NullableJsonNullValueInput,
      errorSummary: input.errorSummary ?? null,
      expiresAt: input.expiresAt ? new Date(input.expiresAt) : null,
      lastJobId: input.lastJobId ?? null,
    };
  }

  async createSingleInstanceBatchMembers(input: {
    batchId: string;
    members: CreateRangeInstanceInput[];
    triggeredBy: string;
  }): Promise<RangeInstanceRecord[]> {
    if (input.members.length === 0) return [];
    const pairs = input.members.map((member) => ({
      instanceId: member.id ?? `si_${randomUUID().replaceAll('-', '')}`,
      jobId: `pj_${randomUUID().replaceAll('-', '')}`,
      member,
    }));
    await this.prisma.rangeInstance.createMany({
      data: pairs.map(({ instanceId, member }) =>
        this.buildRangeInstanceCreateData({ ...member, id: instanceId, singleInstanceBatchId: input.batchId, lastJobId: null })),
    });
    await this.prisma.provisionJob.createMany({
      data: pairs.map(({ instanceId, jobId }) => ({
        id: jobId,
        rangeInstanceId: instanceId,
        jobType: 'create' as const,
        triggeredBy: input.triggeredBy,
        topologySnapshot: Prisma.DbNull,
        status: 'pending' as const,
        retryCount: 0,
      })),
    });
    const workspaceId = getCurrentCloudWorkspaceId() ?? 'legacy-unbound';
    const values = Prisma.join(pairs.map(({ instanceId, jobId }) => Prisma.sql`(${instanceId}, ${jobId})`));
    const updatedCount = await this.prisma.$executeRaw`
      UPDATE "RangeInstance" AS r
      SET "lastJobId" = v.job_id, "updatedAt" = CURRENT_TIMESTAMP
      FROM (VALUES ${values}) AS v(instance_id, job_id)
      WHERE r.id = v.instance_id AND r."cloudWorkspaceId" = ${workspaceId}`;
    if (updatedCount !== pairs.length) {
      throw new Error(
        `Batched single-instance lastJobId update count mismatch: expected ${pairs.length}, updated ${updatedCount}`,
      );
    }
    const rows = (await this.prisma.rangeInstance.findMany({
      where: { id: { in: pairs.map((pair) => pair.instanceId) } },
    })) as RangeInstanceRecord[];
    const byId = new Map(rows.map((row) => [row.id, row]));
    return pairs.map(({ instanceId }) => {
      const saved = byId.get(instanceId);
      if (!saved) throw new Error('Batched single-instance member could not be reloaded');
      return saved;
    });
  }

  async createRangeInstance(input: CreateRangeInstanceInput, initialJob?: { triggeredBy: string; topologySnapshot: ProvisionJobTopologySnapshot; expectedTemplateRevision?: number }): Promise<RangeInstanceRecord> {
    const data = this.buildRangeInstanceCreateData(input);
    if (!initialJob) {
      return this.prisma.rangeInstance.create({ data }) as Promise<RangeInstanceRecord>;
    }
    const write = async (transaction: Prisma.TransactionClient) => {
      if (initialJob.expectedTemplateRevision !== undefined && input.templateId) {
        const frozen = await transaction.rangeTemplate.updateMany({ where: { id: input.templateId, revision: initialJob.expectedTemplateRevision }, data: { revision: { increment: 0 } } });
        if (frozen.count !== 1) throw new TemplateRevisionConflictError();
      }
      const instance = await transaction.rangeInstance.create({ data });
      const job = await transaction.provisionJob.create({ data: {
        rangeInstanceId: instance.id, jobType: 'create', triggeredBy: initialJob.triggeredBy,
        topologySnapshot: initialJob.topologySnapshot as Prisma.InputJsonValue,
      } });
      return transaction.rangeInstance.update({ where: { id: instance.id }, data: { lastJobId: job.id } }) as Promise<RangeInstanceRecord>;
    };
    return typeof this.prisma.$transaction === 'function'
      ? this.prisma.$transaction(write)
      : write(this.prisma as unknown as Prisma.TransactionClient);
  }

  async getRangeInstanceById(id: string): Promise<RangeInstanceRecord | null> {
    return this.prisma.rangeInstance.findUnique({
      where: {
        id,
      },
    }) as Promise<RangeInstanceRecord | null>;
  }

  async updateRangeInstance(id: string, input: UpdateRangeInstanceInput): Promise<RangeInstanceRecord> {
    return this.prisma.rangeInstance.update({ where: { id }, data: this.rangeInstanceUpdateData(input) }) as Promise<RangeInstanceRecord>;
  }

  async saveInstancePowerControl(id: string, expectedUpdatedAt: Date, control: import('../admin/instance-power-types').InstancePowerControl, jobInput?: CreateProvisionJobInput) {
    return this.powerTransaction(async tx => {
      const locked = await tx.rangeInstance.updateMany({ where: { id, updatedAt: expectedUpdatedAt,
        ...(jobInput ? { status: 'running' as const } : {}) }, data: { draftRevision: { increment: 0 } } });
      if (locked.count !== 1) return null;
      if (jobInput && (jobInput.rangeInstanceId !== id || !['economical_stop', 'resume'].includes(jobInput.jobType)
        || await tx.provisionJob.count({ where: { rangeInstanceId: id, status: { in: ['pending', 'running'] } } }))) throw new ConflictException('实例存在活动任务，未提交电源操作。');
      const job = jobInput ? await tx.provisionJob.create({ data: { rangeInstanceId: id, jobType: jobInput.jobType, triggeredBy: jobInput.triggeredBy,
        topologySnapshot: jobInput.topologySnapshot as Prisma.InputJsonValue } }) : null;
      const updatedControl = job ? { ...control, jobId: job.id, ...(control.schedule?.status === 'queued' ? { schedule: { ...control.schedule, jobId: job.id } } : {}) } : control;
      const instance = await tx.rangeInstance.update({ where: { id }, data: { powerControl: updatedControl as unknown as Prisma.InputJsonValue,
        ...(job ? { lastJobId: job.id } : {}) } });
      return { instance: instance as unknown as RangeInstanceRecord, job: job as ProvisionJobRecord | null };
    });
  }

  async queueInstanceExpiryJob(id: string, expectedUpdatedAt: Date, job: CreateProvisionJobInput, effectiveExpiresAt: Date) {
    return this.powerTransaction(async tx => {
      const locked = await tx.rangeInstance.updateMany({ where: { id, status: 'running', updatedAt: expectedUpdatedAt,
        expiresAt: { gt: new Date(Date.now() + 5 * 60_000) } }, data: { draftRevision: { increment: 0 } } });
      if (locked.count !== 1) return null;
      if (job.rangeInstanceId !== id || job.jobType !== 'change_expiry' || !job.topologySnapshot?.expiryPlan
        || await tx.provisionJob.count({ where: { rangeInstanceId: id, status: { in: ['pending', 'running'] } } }))
        throw new ConflictException('实例存在活动任务，未提交回收时间修改。');
      const accepted = await tx.provisionJob.create({ data: { rangeInstanceId: id, jobType: 'change_expiry', triggeredBy: job.triggeredBy,
        topologySnapshot: job.topologySnapshot as Prisma.InputJsonValue } });
      // Shortening takes effect immediately; extension waits for all native timers to be verified.
      const source = await tx.rangeInstance.findUniqueOrThrow({ where: { id } });
      await tx.rangeInstance.update({ where: { id }, data: { expiresAt: effectiveExpiresAt, lastJobId: accepted.id,
        resourceSummary: { ...(source.resourceSummary as Record<string, Prisma.InputJsonValue>), expiryChangeJobId: accepted.id } } });
      return accepted as ProvisionJobRecord;
    });
  }

  async requeueInstanceExpiryJob(jobId: string, expectedInstanceUpdatedAt: Date, expectedJobUpdatedAt: Date) {
    return this.powerTransaction(async tx => {
      const job = await tx.provisionJob.findUnique({ where: { id: jobId } });
      if (!job || job.jobType !== 'change_expiry') return false;
      const locked = await tx.rangeInstance.updateMany({ where: { id: job.rangeInstanceId, status: 'running',
        lastJobId: job.id, updatedAt: expectedInstanceUpdatedAt }, data: { draftRevision: { increment: 0 } } });
      if (locked.count !== 1 || await tx.provisionJob.count({ where: { rangeInstanceId: job.rangeInstanceId, status: { in: ['pending', 'running'] } } })) return false;
      const changed = await tx.provisionJob.updateMany({ where: { id: job.id, status: 'failed', updatedAt: expectedJobUpdatedAt },
        data: { status: 'pending', startedAt: null, finishedAt: null, availableAt: new Date(),
          topologySnapshot: { ...(job.topologySnapshot as Record<string, Prisma.InputJsonValue>), expiryObserveOnly: true } } });
      return changed.count === 1;
    });
  }

  private powerTransaction<T>(work: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
    return typeof this.prisma.$transaction === 'function' ? this.prisma.$transaction(work) : work(this.prisma as unknown as Prisma.TransactionClient);
  }

  async listDuePowerSchedules(now: Date): Promise<RangeInstanceRecord[]> {
    return this.prisma.rangeInstance.findMany({ where: { AND: [
      { powerControl: { path: ['schedule', 'status'], equals: 'scheduled' } },
      { OR: [{ status: { not: 'running' } }, { powerControl: { path: ['schedule', 'at'], lte: now.toISOString() } }] },
    ] }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] }) as unknown as Promise<RangeInstanceRecord[]>;
  }

  async updateInstancePowerForClaim(id: string, startedAt: Date, input: UpdateRangeInstanceInput, jobInput: UpdateProvisionJobInput) {
    return this.powerTransaction(async tx => {
      const job = await tx.provisionJob.findUnique({ where: { id } });
      if (!job || !['economical_stop', 'resume', 'change_expiry'].includes(job.jobType)) return false;
      const source = await tx.rangeInstance.findUnique({ where: { id: job.rangeInstanceId } });
      // Singles share the job -> instance order with expiry and access refresh.
      // Range intake uses instance -> job; keep its existing ordering.
      if (source?.instanceMode === 'single') await tx.$queryRaw`SELECT id FROM "ProvisionJob" WHERE id = ${id}
        AND "cloudWorkspaceId" = ${job.cloudWorkspaceId} FOR UPDATE`;
      const locked = await tx.rangeInstance.updateMany({ where: { id: job.rangeInstanceId, lastJobId: id, status: 'running' }, data: { draftRevision: { increment: 0 } } });
      if (locked.count !== 1) {
        await tx.provisionJob.updateMany({ where: { id, status: 'running', startedAt }, data: {
          status: 'cancelled', finishedAt: new Date(), errorSummary: '原实例已进入其他操作；旧电源任务未继续执行。',
        } });
        return false;
      }
      const { topologySnapshot, ...jobData } = jobInput;
      const changed = await tx.provisionJob.updateMany({ where: { id, status: 'running', startedAt }, data: { ...jobData,
        ...(topologySnapshot ? { topologySnapshot: topologySnapshot as Prisma.InputJsonValue } : {}) } });
      if (changed.count !== 1) return false;
      await tx.rangeInstance.update({ where: { id: job.rangeInstanceId }, data: this.rangeInstanceUpdateData(input) });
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

  private rangeInstanceUpdateData(input: UpdateRangeInstanceInput) {
    return {
        ...(input.name !== undefined ? { name: input.name } : {}),
        ...(input.createdBy !== undefined ? { createdBy: input.createdBy } : {}),
        ...(input.ownerUserId !== undefined ? { ownerUserId: input.ownerUserId } : {}),
        ...(input.instanceMode !== undefined ? { instanceMode: input.instanceMode } : {}),
        ...(input.singleInstanceBatchId !== undefined
          ? { singleInstanceBatchId: input.singleInstanceBatchId }
          : {}),
        ...(input.singleInstanceConfig !== undefined
          ? {
              singleInstanceConfig: input.singleInstanceConfig as
                | Prisma.InputJsonValue
                | Prisma.NullableJsonNullValueInput,
            }
          : {}),
        ...(input.sourceTemplateVersionId !== undefined
          ? { sourceTemplateVersionId: input.sourceTemplateVersionId }
          : {}),
        ...(input.runtimeTopologyGraph !== undefined
          ? {
              runtimeTopologyGraph: input.runtimeTopologyGraph as
                | Prisma.InputJsonValue
                | Prisma.NullableJsonNullValueInput,
            }
          : {}),
        ...(input.runtimeScenarioTemplateSpec !== undefined
          ? {
              runtimeScenarioTemplateSpec: input.runtimeScenarioTemplateSpec as
                | Prisma.InputJsonValue
                | Prisma.NullableJsonNullValueInput,
            }
          : {}),
        ...(input.runtimeCompiledProvisionSpec !== undefined
          ? {
              runtimeCompiledProvisionSpec: input.runtimeCompiledProvisionSpec as
                | Prisma.InputJsonValue
                | Prisma.NullableJsonNullValueInput,
            }
          : {}),
        ...(input.runtimeCredentials !== undefined
          ? {
              runtimeCredentials: input.runtimeCredentials as
                | Prisma.InputJsonValue
                | Prisma.NullableJsonNullValueInput,
            }
          : {}),
        ...(input.draftTopologyGraph !== undefined
          ? {
              draftTopologyGraph: input.draftTopologyGraph as
                | Prisma.InputJsonValue
                | Prisma.NullableJsonNullValueInput,
            }
          : {}),
        ...(input.draftTopologySpec !== undefined
          ? {
              draftTopologySpec: input.draftTopologySpec as
                | Prisma.InputJsonValue
                | Prisma.NullableJsonNullValueInput,
            }
          : {}),
        ...(input.draftScenarioTemplateSpec !== undefined
          ? {
              draftScenarioTemplateSpec: input.draftScenarioTemplateSpec as
                | Prisma.InputJsonValue
                | Prisma.NullableJsonNullValueInput,
            }
          : {}),
        ...(input.draftCompiledProvisionSpec !== undefined
          ? {
              draftCompiledProvisionSpec: input.draftCompiledProvisionSpec as
                | Prisma.InputJsonValue
                | Prisma.NullableJsonNullValueInput,
            }
          : {}),
        ...(input.draftRevision !== undefined ? { draftRevision: input.draftRevision } : {}),
        ...(input.draftUpdatedBy !== undefined ? { draftUpdatedBy: input.draftUpdatedBy } : {}),
        ...(input.draftUpdatedAt !== undefined ? { draftUpdatedAt: input.draftUpdatedAt } : {}),
        ...(input.status ? { status: input.status } : {}),
        ...(input.allocatedCidr !== undefined ? { allocatedCidr: input.allocatedCidr } : {}),
        ...(input.accessEntry !== undefined
          ? {
              accessEntry: input.accessEntry as Prisma.InputJsonValue | Prisma.NullableJsonNullValueInput,
            }
          : {}),
        ...(input.resourceSummary !== undefined
          ? {
              resourceSummary: input.resourceSummary as
                | Prisma.InputJsonValue
                | Prisma.NullableJsonNullValueInput,
            }
          : {}),
        ...(input.errorSummary !== undefined ? { errorSummary: input.errorSummary } : {}),
        ...(input.powerControl !== undefined ? { powerControl: input.powerControl === null ? Prisma.DbNull : input.powerControl as unknown as Prisma.InputJsonValue } : {}),
        ...(input.expiresAt !== undefined ? { expiresAt: input.expiresAt } : {}),
        ...(input.lastJobId !== undefined ? { lastJobId: input.lastJobId } : {}),
      };
  }

  async saveRangeInstanceDraft(
    id: string,
    expectedDraftRevision: number,
    input: SaveRangeInstanceDraftInput,
  ): Promise<RangeInstanceRecord | null> {
    return this.prisma.$transaction(async (transaction) => {
      if (input.verifyTeaching) await input.verifyTeaching(transaction);
      const result = await transaction.rangeInstance.updateMany({
        where: {
          id,
          status: 'running',
          draftRevision: expectedDraftRevision,
        },
        data: {
          draftTopologyGraph: input.draftTopologyGraph as Prisma.InputJsonValue,
          draftTopologySpec: input.draftTopologySpec as Prisma.InputJsonValue,
          draftScenarioTemplateSpec: input.draftScenarioTemplateSpec as Prisma.InputJsonValue,
          draftCompiledProvisionSpec: input.draftCompiledProvisionSpec as Prisma.InputJsonValue,
          draftUpdatedBy: input.draftUpdatedBy,
          draftUpdatedAt: input.draftUpdatedAt,
          draftRevision: {
            increment: 1,
          },
        },
      });

      return result.count === 0
        ? null
        : transaction.rangeInstance.findUnique({ where: { id } }) as Promise<RangeInstanceRecord | null>;
    });
  }

  async discardRangeInstanceDraft(id: string, expectedDraftRevision: number, verifyTeaching?: (tx: Prisma.TransactionClient) => Promise<void>): Promise<RangeInstanceRecord | null> {
    return this.prisma.$transaction(async (transaction) => {
      if (verifyTeaching) await verifyTeaching(transaction);
      const result = await transaction.rangeInstance.updateMany({
        where: {
          id,
          status: 'running',
          draftRevision: expectedDraftRevision,
        },
        data: {
          draftTopologyGraph: Prisma.DbNull,
          draftTopologySpec: Prisma.DbNull,
          draftScenarioTemplateSpec: Prisma.DbNull,
          draftCompiledProvisionSpec: Prisma.DbNull,
          draftUpdatedBy: null,
          draftUpdatedAt: null,
          draftRevision: {
            increment: 1,
          },
        },
      });

      return result.count === 0
        ? null
        : transaction.rangeInstance.findUnique({ where: { id } }) as Promise<RangeInstanceRecord | null>;
    });
  }

  async applyRangeInstanceDraft(input: ApplyRangeInstanceDraftInput): Promise<ProvisionJobRecord | null> {
    try {
      return await this.prisma.$transaction(async (transaction) => {
        if (input.verifyTeaching) await input.verifyTeaching(transaction);
        await transaction.rangeInstance.updateMany({ where: { id: input.rangeInstanceId }, data: { draftRevision: { increment: 0 } } });
        const instance = await transaction.rangeInstance.findUnique({
          where: { id: input.rangeInstanceId },
        });

        if (
          !instance ||
          instance.status !== 'running' ||
          instance.draftRevision !== input.expectedDraftRevision ||
          !instance.draftTopologyGraph ||
          !instance.draftTopologySpec ||
          !instance.draftScenarioTemplateSpec ||
          !instance.draftCompiledProvisionSpec
        ) {
          return null;
        }

        const workspaceId = instance.cloudWorkspaceId;
        if (rangeDraftSourceDigest(instance as unknown as RangeInstanceRecord, input.triggeredBy, workspaceId) !== input.expectedSourceDigest) throw new RangeInstanceDraftRevisionConflictError();
        const preview = await transaction.operationConfirmation.findUnique({ where: { id: input.previewToken } });
        const now = new Date();
        if (!preview || preview.cloudWorkspaceId !== workspaceId || preview.actorUserId !== input.triggeredBy || preview.toolName !== 'range_instance_topology_preview'
          || preview.argumentsHash !== input.expectedSourceDigest || preview.consumedAt || preview.expiresAt <= now) throw new RangeInstanceDraftRevisionConflictError();
        const consumed = await transaction.operationConfirmation.updateMany({ where: { id: preview.id, consumedAt: null, expiresAt: { gt: now } }, data: { consumedAt: now } });
        if (consumed.count !== 1) throw new RangeInstanceDraftRevisionConflictError();
        const job = await transaction.provisionJob.create({
          data: {
            rangeInstanceId: input.rangeInstanceId,
            jobType: 'update',
            triggeredBy: input.triggeredBy,
            topologySnapshot: input.topologySnapshot as Prisma.InputJsonValue,
          },
        });
        const updated = await transaction.rangeInstance.updateMany({
          where: {
            id: input.rangeInstanceId,
            status: 'running',
            draftRevision: input.expectedDraftRevision,
            jobs: {
              none: {
                id: {
                  not: job.id,
                },
                status: {
                  in: ['pending', 'running'],
                },
              },
            },
          },
          data: {
            lastJobId: job.id,
            errorSummary: null,
          },
        });

        if (updated.count !== 1) {
          throw new RangeInstanceDraftRevisionConflictError();
        }

        return job as ProvisionJobRecord;
      }, {
        isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
      });
    } catch (error) {
      if (isSerializableTransactionConflict(error)) {
        throw new RangeInstanceDraftRevisionConflictError();
      }

      throw error;
    }
  }

  async completeRangeInstanceDraftApply(
    id: string,
    input: CompleteRangeInstanceDraftApplyInput,
  ): Promise<RangeInstanceRecord> {
    return this.prisma.$transaction(async (transaction) => {
      if (input.provisionJobId && input.claimStartedAt) {
        const owned = await this.lockRangeClaim(transaction, input.provisionJobId, input.claimStartedAt);
        if (!owned || owned.rangeInstanceId !== id) {
          throw new RangeInstanceDraftRevisionConflictError();
        }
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
      const cleared = await transaction.rangeInstance.updateMany({
        where: {
          id,
          draftRevision: input.expectedDraftRevision,
        },
        data: {
          ...runtimeData,
          draftTopologyGraph: Prisma.DbNull,
          draftTopologySpec: Prisma.DbNull,
          draftScenarioTemplateSpec: Prisma.DbNull,
          draftCompiledProvisionSpec: Prisma.DbNull,
          draftUpdatedBy: null,
          draftUpdatedAt: null,
          draftRevision: {
            increment: 1,
          },
        },
      });

      if (cleared.count === 1) {
        return transaction.rangeInstance.findUniqueOrThrow({
          where: { id },
        }) as Promise<RangeInstanceRecord>;
      }

      return transaction.rangeInstance.update({
        where: { id },
        data: runtimeData,
      }) as Promise<RangeInstanceRecord>;
    });
  }

  listInstancePowerHistory(instanceIds: string[]) {
    return this.prisma.provisionJob.findMany({
      where: { rangeInstanceId: { in: instanceIds }, jobType: { in: ['economical_stop', 'resume'] } },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: 100,
      select: { id: true, rangeInstanceId: true, jobType: true, status: true, errorSummary: true,
        createdAt: true, startedAt: true, finishedAt: true, stepLogs: {
          where: { stepName: { startsWith: 'power\\_' } }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
          select: { stepName: true, status: true, message: true, createdAt: true },
        } },
    });
  }

  listInstanceExpiryJobs(instanceIds: string[], filter: ExpiryJobFilter = {}) {
    return this.prisma.provisionJob.findMany({ where: { rangeInstanceId: { in: instanceIds }, jobType: 'change_expiry', status: filter.status,
      ...(filter.delegatedActorId !== undefined ? { triggeredBy: filter.delegatedActorId,
        topologySnapshot: { path: ['expiryPlan', 'workspaceTiming'], equals: 'expiry' } } : {}),
    }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: filter.take }) as Promise<ProvisionJobRecord[]>;
  }

  async hasActiveProvisionJob(instanceId: string) {
    return Boolean(await this.prisma.provisionJob.findFirst({ where: { rangeInstanceId: instanceId, status: { in: ['pending', 'running'] } }, select: { id: true } }));
  }

  async hasActiveImagePacking(instanceId: string) {
    return Boolean(await this.prisma.packedImageArtifact.findFirst({ where: { sourceRangeInstanceId: instanceId,
      status: { in: ['pending', 'creating', 'deleting'] } }, select: { id: true } }));
  }

  listHistoryJobTimeline(mode: RangeInstanceRecord['instanceMode'], ids: string[], owner?: JobTimelineOwner) {
    return this.prisma.provisionJob.findMany({ where: { rangeInstanceId: { in: ids }, rangeInstance: {
      instanceMode: mode, cloudWorkspaceId: getCurrentCloudWorkspaceId() ?? undefined, status: { in: ['create_failed', 'destroyed'] },
      ...(owner ? { OR: [{ ownerUserId: owner.id }, { createdBy: owner.id, ...(owner.legacy ? {} : { ownerUserId: null }) }],
        ...(mode === 'range' ? { teachingAttemptId: null, teachingPaperItemId: null } : {}) } : {}),
    } }, orderBy: { createdAt: 'desc' }, select: { id: true, rangeInstanceId: true, jobType: true, status: true,
      startedAt: true, finishedAt: true, createdAt: true, updatedAt: true, triggeredBy: true } });
  }

  async listProvisionJobs(rangeInstanceId?: string): Promise<ProvisionJobRecord[]> {
    return this.prisma.provisionJob.findMany({
      ...(rangeInstanceId ? { where: { rangeInstanceId } } : {}),
      orderBy: {
        createdAt: 'desc',
      },
    }) as Promise<ProvisionJobRecord[]>;
  }

  async listPendingProvisionJobs(input: ListPendingProvisionJobsInput = {}): Promise<ProvisionJobSchedulingRecord[]> {
    const limit = input.limit ?? 100;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000) throw new RangeError('Pending job page size must be between 1 and 1000');
    return this.prisma.provisionJob.findMany({ where: { status: 'pending', availableAt: { lte: input.now ?? new Date() },
      ...(input.instanceMode ? { rangeInstance: { instanceMode: input.instanceMode } } : {}),
      ...(input.after ? { OR: [{ createdAt: { gt: input.after.createdAt } },
        { createdAt: input.after.createdAt, id: { gt: input.after.id } }] } : {}),
    }, take: limit, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      select: { cloudWorkspaceId: true, id: true, rangeInstanceId: true, jobType: true, status: true, createdAt: true } });
  }

  async queueRangeInstanceJob(input: QueueRangeInstanceJobInput): Promise<ProvisionJobRecord | null> {
    const operation = input.intakeOperation;
    try {
      return await this.prisma.$transaction(async transaction => {
        if (input.verifyTeaching) await input.verifyTeaching(transaction);
        if (operation) {
          if (operation.actorUserId !== input.triggeredBy) throw new ConflictException('恢复请求身份不一致。');
          const previous = await this.lockRangeIntake(transaction, operation);
          if (previous) return typeof previous.result?.id === 'string'
            ? transaction.provisionJob.findFirst({ where: { id: previous.result.id, rangeInstanceId: input.rangeInstanceId } }) as Promise<ProvisionJobRecord | null> : null;
        }
        const locked = await transaction.rangeInstance.updateMany({
          where: { id: input.rangeInstanceId, instanceMode: 'range', status: input.expectedStatus, ownerUserId: input.expectedOwnerUserId,
            ...(input.expectedUpdatedAt ? {updatedAt:input.expectedUpdatedAt} : {}) },
          data: { draftRevision: { increment: 0 } },
        });
        if (locked.count !== 1 || await transaction.provisionJob.count({ where: {
          rangeInstanceId: input.rangeInstanceId, status: { in: ['pending', 'running'] },
        } }) > 0) {
          return null;
        }
        const job = await transaction.provisionJob.create({ data: {
          rangeInstanceId: input.rangeInstanceId, jobType: input.jobType, triggeredBy: input.triggeredBy,
          retryCount: input.retryCount ?? 0,
          topologySnapshot: (input.topologySnapshot ?? Prisma.DbNull) as Prisma.InputJsonValue,
        } });
        await transaction.rangeInstance.update({ where: { id: input.rangeInstanceId }, data: {
          status: input.nextStatus, lastJobId: job.id, errorSummary: null,
          ...(input.allocatedCidr !== undefined ? { allocatedCidr: input.allocatedCidr } : {}),
        } });
        if (operation) await transaction.idempotentOperation.create({ data: { ...operation, status: 'succeeded', result: { id: job.id }, errorCode: null } });
        return job as ProvisionJobRecord;
      });
    } catch (error) {
      if (!operation || (error as { code?: string }).code !== 'P2002') throw error;
      const previous = await this.getIdempotentOperation(operation.actorUserId, operation.toolName, operation.idempotencyKey);
      if (!previous) throw error;
      this.assertRangeIntakeMatch(previous, operation);
      return typeof previous.result?.id === 'string'
        ? this.prisma.provisionJob.findFirst({ where: { id: previous.result.id, rangeInstanceId: input.rangeInstanceId } }) as Promise<ProvisionJobRecord | null> : null;
    }
  }

  async rejectRangeInstanceIntake(operation: CreateIdempotentOperationInput, errorCode: string): Promise<IdempotentOperationRecord> {
    return this.prisma.$transaction(async transaction => {
      const previous = await this.lockRangeIntake(transaction, operation);
      if (previous) return previous;
      return toIdempotentOperationRecord(await transaction.idempotentOperation.create({ data: { ...operation,
        status: 'failed', result: Prisma.DbNull, errorCode } }));
    });
  }

  private assertRangeIntakeMatch(previous: IdempotentOperationRecord, operation: CreateIdempotentOperationInput) {
    if (previous.cloudWorkspaceId !== operation.cloudWorkspaceId || previous.argumentsHash !== operation.argumentsHash) {
      throw new ConflictException('操作标识已绑定另一恢复请求。');
    }
  }

  private async lockRangeIntake(transaction: Prisma.TransactionClient, operation: CreateIdempotentOperationInput) {
    const cloudWorkspaceId = getCurrentCloudWorkspaceId() ?? 'legacy-unbound';
    if (operation.cloudWorkspaceId !== cloudWorkspaceId) throw new ForbiddenException('恢复请求工作空间不一致。');
    await transaction.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`range-intake:${cloudWorkspaceId}:${operation.actorUserId}:${operation.toolName}:${operation.idempotencyKey}`}, 0))`;
    const previous = await transaction.idempotentOperation.findUnique({ where: { cloudWorkspaceId_actorUserId_toolName_idempotencyKey: {
      cloudWorkspaceId, actorUserId: operation.actorUserId, toolName: operation.toolName, idempotencyKey: operation.idempotencyKey } } });
    if (previous) this.assertRangeIntakeMatch(toIdempotentOperationRecord(previous), operation);
    return previous ? toIdempotentOperationRecord(previous) : null;
  }

  async queueExpiredSingleInstanceDestroy(input: { rangeInstanceId: string; now: Date }): Promise<ProvisionJobRecord | null> {
    return this.prisma.$transaction(async tx => {
      // Same intake lock as manual actions, but never wait behind a slow cloud launch.
      const [lock] = await tx.$queryRaw<Array<{ acquired: boolean }>>`SELECT pg_try_advisory_xact_lock(714921, 1) AS acquired`;
      if (!lock?.acquired) return null;
      const observed = await tx.rangeInstance.findUnique({ where: { id: input.rangeInstanceId } });
      if (!observed) return null;
      // Completion commits lock job -> instance. Use that order here too, otherwise
      // an expiring refresh and its completion can deadlock on each other's row.
      if (observed.lastJobId) await tx.$queryRaw`SELECT id FROM "ProvisionJob"
        WHERE id = ${observed.lastJobId} AND "rangeInstanceId" = ${observed.id}
          AND "cloudWorkspaceId" = ${observed.cloudWorkspaceId} FOR UPDATE`;
      const locked = await tx.rangeInstance.updateMany({
        where: { id: input.rangeInstanceId, instanceMode: 'single', expiresAt: { lte: input.now },
          status: { in: ['running', 'creating', 'destroy_failed'] } },
        data: { draftRevision: { increment: 0 } },
      });
      if (locked.count !== 1) return null;
      const instance = await tx.rangeInstance.findUnique({ where: { id: input.rangeInstanceId } });
      if (!instance || instance.lastJobId !== observed.lastJobId) return null;
      const previous = instance.lastJobId ? await tx.provisionJob.findUnique({ where: { id: instance.lastJobId } }) : null;
      // A recovered teaching power or create job can be pending with a cloud result still in flight.
      if (instance.teachingAttemptId && previous && ['pending', 'running'].includes(previous.status)
        && previous.jobType !== 'refresh_status') return null;
      const decision = expiredSingleDestroyDecision(instance, previous, input.now);
      if (!decision || await tx.provisionJob.count({ where: { rangeInstanceId: instance.id,
        status: { in: ['pending', 'running'] }, ...(decision.supersedeJobId ? { id: { not: decision.supersedeJobId } } : {}) } })) return null;
      if (decision.supersedeJobId && previous) {
        const superseded = await tx.provisionJob.updateMany({ where: { id: previous.id, rangeInstanceId: instance.id,
          status: previous.status, startedAt: previous.startedAt },
          data: { status: 'failed', finishedAt: input.now, errorSummary: 'Expired before access refresh completed' } });
        if (superseded.count !== 1) return null;
      }
      const job = await tx.provisionJob.create({ data: { rangeInstanceId: instance.id, jobType: 'destroy',
        triggeredBy: 'system:auto-expire', retryCount: decision.retryCount } });
      await tx.rangeInstance.update({ where: { id: instance.id }, data: { status: 'pending_destroy', lastJobId: job.id } });
      // Supersession, job insertion and lastJobId move commit together, or all roll back.
      return job as ProvisionJobRecord;
    }, { timeout: 10_000, maxWait: 5_000 });
  }

  async claimNodeResetIntent(job: ProvisionJobRecord, target: NonNullable<ProvisionJobTopologySnapshot['nodeReset']>, verifyTeaching?: (tx: Prisma.TransactionClient) => Promise<void>) {
    return this.prisma.$transaction(async tx => {
      if (verifyTeaching) await verifyTeaching(tx);
      const isOpenStack = target.provider === 'openstack';
      const [locked] = await tx.$queryRaw<{ id: string }[]>`SELECT i.id FROM "RangeInstance" i WHERE i.id = ${job.rangeInstanceId}
        AND i."cloudWorkspaceId" = ${target.cloudWorkspaceId} AND i."lastJobId" = ${job.id} AND i.status = 'running'
        AND i."ownerUserId" IS NOT DISTINCT FROM ${target.ownerUserId} AND (i."expiresAt" IS NULL OR i."expiresAt" > clock_timestamp())
        AND i."resourceSummary"->'hostIds'->>${target.nodeId} = ${target.instanceId}
        AND (
          (${isOpenStack} AND COALESCE(i."resourceSummary"->'systemDiskIds'->>${target.nodeId}, i."resourceSummary"->'hostIds'->>${target.nodeId}) = ${target.systemDiskId})
          OR (NOT ${isOpenStack} AND i."resourceSummary"->'systemDiskIds'->>${target.nodeId} = ${target.systemDiskId})
        ) FOR UPDATE`;
      if (!locked || !job.startedAt) return false;
      const [claim] = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM "ProvisionJob" WHERE id = ${job.id} AND "rangeInstanceId" = ${job.rangeInstanceId}
        AND "cloudWorkspaceId" = ${target.cloudWorkspaceId} AND "jobType" = 'reset' AND status = 'running' AND "startedAt" = ${job.startedAt} FOR UPDATE`;
      if (!claim || await tx.provisionJobStepLog.findFirst({ where: { jobId: job.id, stepName: 'node_reset_reinit_intent' }, select: { id: true } })) return false;
      const now = new Date();
      await tx.provisionJobStepLog.create({ data: { jobId: job.id, cloudWorkspaceId: target.cloudWorkspaceId, stepName: 'node_reset_reinit_intent',
        status: 'succeeded', startedAt: now, finishedAt: now, message: '已记录原系统盘的唯一恢复请求。' } });
      return true;
    });
  }

  async claimRangeProvisionJob(id: string, startedAt: Date): Promise<ProvisionJobRecord | null> {
    return this.prisma.$transaction(async transaction => {
      const candidate = await transaction.provisionJob.findUnique({ where: { id } });
      if (!candidate || candidate.status !== 'pending') return null;
      await transaction.rangeInstance.updateMany({ where: { id: candidate.rangeInstanceId, instanceMode: 'range' }, data: { draftRevision: { increment: 0 } } });
      const instance = await transaction.rangeInstance.findUnique({ where: { id: candidate.rangeInstanceId } });
      if (!instance || instance.instanceMode !== 'range') return null;
      if (instance.lastJobId && instance.lastJobId !== id) {
        await transaction.provisionJob.updateMany({ where: { id, status: 'pending' }, data: {
          status: 'cancelled', finishedAt: startedAt, errorSummary: 'Superseded by the current range operation',
        } });
        return null;
      }
      if (['update','reset'].includes(candidate.jobType) && instance.status !== 'running'
        || (candidate.jobType === 'create' || candidate.topologySnapshot && (candidate.topologySnapshot as Record<string, unknown>).operation === 'create')
          && ['pending_destroy', 'destroying', 'destroy_failed', 'destroyed'].includes(instance.status)) {
        await transaction.provisionJob.updateMany({ where: { id, status: 'pending' }, data: {
          status: 'cancelled', finishedAt: startedAt, errorSummary: 'Range operation is incompatible with the current instance state',
        } });
        return null;
      }
      if (instance.lastJobId === id) {
        await transaction.provisionJob.updateMany({ where: {
          rangeInstanceId: instance.id, id: { not: id }, status: 'pending',
        }, data: { status: 'cancelled', finishedAt: startedAt, errorSummary: 'Superseded by the current range operation' } });
      }
      const otherActive = await transaction.provisionJob.count({ where: {
        rangeInstanceId: instance.id, id: { not: id }, status: { in: ['pending', 'running'] },
      } });
      if (otherActive > 0) return null;
      const claimed = await transaction.provisionJob.updateMany({ where: { id, status: 'pending' }, data: {
        status: 'running', startedAt, finishedAt: null, errorSummary: null,
      } });
      if (claimed.count !== 1) return null;
      if (!instance.lastJobId) {
        await transaction.rangeInstance.update({ where: { id: instance.id }, data: { lastJobId: id } });
      }
      return transaction.provisionJob.findUnique({ where: { id } }) as Promise<ProvisionJobRecord>;
    });
  }

  async heartbeatRangeProvisionJob(id: string, startedAt: Date, heartbeatAt: Date): Promise<boolean> {
    const changed = await this.prisma.provisionJob.updateMany({ where: {
      id, status: 'running', startedAt, rangeInstance: { instanceMode: 'range', lastJobId: id },
    }, data: { updatedAt: heartbeatAt } });
    return changed.count === 1;
  }

  private async lockRangeClaim(transaction: Prisma.TransactionClient, id: string, startedAt: Date) {
    const job = await transaction.provisionJob.findUnique({ where: { id } });
    if (!job) return null;
    const locked = await transaction.rangeInstance.updateMany({ where: {
      id: job.rangeInstanceId, instanceMode: 'range', lastJobId: id,
    }, data: { draftRevision: { increment: 0 } } });
    if (locked.count !== 1) return null;
    const owned = await transaction.provisionJob.updateMany({ where: { id, startedAt, status: 'running' }, data: { updatedAt: new Date() } });
    return owned.count === 1 ? job : null;
  }

  async updateRangeInstanceForProvisionJob(id: string, startedAt: Date, input: UpdateRangeInstanceInput): Promise<RangeInstanceRecord | null> {
    return this.prisma.$transaction(async transaction => {
      const job = await this.lockRangeClaim(transaction, id, startedAt);
      if (!job) return null;
      const patch = await this.withoutClosedTeachingAccess(transaction, job.rangeInstanceId, input);
      return transaction.rangeInstance.update({ where: { id: job.rangeInstanceId }, data: this.rangeInstanceUpdateData(patch) }) as Promise<RangeInstanceRecord>;
    });
  }

  async updateRangeProvisionJob(id: string, startedAt: Date, input: UpdateProvisionJobInput): Promise<boolean> {
    const { topologySnapshot, ...data } = input;
    const changed = await this.prisma.provisionJob.updateMany({ where: {
      id, status: 'running', startedAt, rangeInstance: { instanceMode: 'range', lastJobId: id },
    }, data: { ...data, ...(topologySnapshot ? { topologySnapshot: topologySnapshot as Prisma.InputJsonValue } : {}) } });
    return changed.count === 1;
  }

  async createProvisionJob(input: CreateProvisionJobInput): Promise<ProvisionJobRecord> {
    return this.prisma.provisionJob.create({
      data: {
        rangeInstanceId: input.rangeInstanceId,
        jobType: input.jobType,
        triggeredBy: input.triggeredBy,
        topologySnapshot: (input.topologySnapshot ?? null) as
          | Prisma.InputJsonValue
          | Prisma.NullableJsonNullValueInput,
        status: input.status ?? 'pending',
        retryCount: input.retryCount ?? 0,
        availableAt: input.availableAt,
      },
    }) as Promise<ProvisionJobRecord>;
  }

  async getProvisionJobById(id: string): Promise<ProvisionJobRecord | null> {
    return this.prisma.provisionJob.findUnique({
      where: {
        id,
      },
    }) as Promise<ProvisionJobRecord | null>;
  }

  async claimProvisionJob(id: string, startedAt: Date): Promise<ProvisionJobRecord | null> {
    const result = await this.prisma.provisionJob.updateMany({
      where: { id, status: 'pending' },
      data: { status: 'running', startedAt, finishedAt: null, errorSummary: null },
    });

    if (result.count === 0) {
      return null;
    }

    const job = await this.getProvisionJobById(id);
    // A delayed read must never lend this worker the next worker's claim.
    return job?.status === 'running' && job.startedAt?.getTime() === startedAt.getTime() ? job : null;
  }

  async heartbeatProvisionJob(id: string, startedAt: Date, heartbeatAt: Date): Promise<boolean> {
    const result = await this.prisma.provisionJob.updateMany({
      where: { id, status: 'running', startedAt },
      data: { updatedAt: heartbeatAt },
    });

    return result.count === 1;
  }

  async requeueInterruptedProvisionJobs(staleBefore: Date): Promise<number> {
    const result = await this.prisma.provisionJob.updateMany({
      where: {
        status: 'running',
        updatedAt: {
          lte: staleBefore,
        },
      },
      data: {
        status: 'pending',
        startedAt: null,
        finishedAt: null,
        errorSummary: null,
        retryCount: {
          increment: 1,
        },
      },
    });

    await this.recoverSingleInstanceRefreshJobs(new Date());
    return result.count;
  }

  private async recoverSingleInstanceRefreshJobs(now: Date) {
    const mayContinue = { OR: [{ teachingAttemptId: null }, { teachingAttempt: { environmentCloseRequestedAt: null } }] };
    const candidates = await this.prisma.rangeInstance.findMany({ where: {
      ...mayContinue, instanceMode: 'single', status: 'creating', expiresAt: { gt: now },
      lastJob: { OR: [
        { status: 'succeeded', jobType: { in: ['create', 'retry', 'refresh_status'] } },
        { status: 'failed', jobType: 'refresh_status' },
      ] },
    }, select: { id: true }, take: 100, orderBy: [{ updatedAt: 'asc' }, { id: 'asc' }] });
    for (const candidate of candidates) {
      await this.prisma.$transaction(async tx => {
        const [lock] = await tx.$queryRaw<Array<{ acquired: boolean }>>`SELECT pg_try_advisory_xact_lock(714921, 1) AS acquired`;
        if (!lock?.acquired) return;
        const observed = await tx.rangeInstance.findUnique({ where: { id: candidate.id } });
        if (!observed?.lastJobId) return;
        // Use the same job -> instance lock order as completion and expiry.
        await tx.$queryRaw`SELECT id FROM "ProvisionJob" WHERE id = ${observed.lastJobId}
          AND "cloudWorkspaceId" = ${observed.cloudWorkspaceId} FOR UPDATE`;
        const locked = await tx.rangeInstance.updateMany({ where: { ...mayContinue, id: observed.id,
          lastJobId: observed.lastJobId, instanceMode: 'single', status: 'creating', expiresAt: { gt: now } },
          data: { draftRevision: { increment: 0 } } });
        if (locked.count !== 1) return;
        const instance = await tx.rangeInstance.findUniqueOrThrow({ where: { id: observed.id } });
        const config = instance.singleInstanceConfig as Record<string, unknown> | null;
        const summary = instance.resourceSummary as RangeResourceSummary | null;
        const hostKey = typeof config?.hostKey === 'string' ? config.hostKey : '';
        if (!hostKey || !summary || !['ecs-native', 'opentofu'].includes(summary.mode)
          || !summary.hostIds?.[hostKey] || !config?.cloudAccountUid || !config.cloudAccountContextId || !config.regionId) return;
        const previous = await tx.provisionJob.findUnique({ where: { id: observed.lastJobId } });
        if (!previous || previous.rangeInstanceId !== instance.id || previous.cloudWorkspaceId !== instance.cloudWorkspaceId
          || previous.status !== 'succeeded' && !(previous.status === 'failed' && previous.jobType === 'refresh_status')
          || !['create', 'retry', 'refresh_status'].includes(previous.jobType)
          || await tx.provisionJob.count({ where: { rangeInstanceId: instance.id, status: { in: ['pending', 'running'] } } })) return;
        const job = await tx.provisionJob.create({ data: { cloudWorkspaceId: instance.cloudWorkspaceId,
          rangeInstanceId: instance.id, jobType: 'refresh_status', triggeredBy: previous.triggeredBy,
          availableAt: new Date(now.getTime() + 2_000) } });
        await tx.rangeInstance.update({ where: { id: instance.id }, data: { lastJobId: job.id } });
      }, { timeout: 10_000, maxWait: 5_000 });
    }
  }

  async updateProvisionJob(id: string, input: UpdateProvisionJobInput): Promise<ProvisionJobRecord> {
    return this.prisma.provisionJob.update({
      where: {
        id,
      },
      data: {
        ...(input.status ? { status: input.status } : {}),
        ...(input.startedAt !== undefined ? { startedAt: input.startedAt } : {}),
        ...(input.availableAt !== undefined ? { availableAt: input.availableAt } : {}),
        ...(input.topologySnapshot !== undefined ? { topologySnapshot: input.topologySnapshot as Prisma.InputJsonValue } : {}),
        ...(input.finishedAt !== undefined ? { finishedAt: input.finishedAt } : {}),
        ...(input.retryCount !== undefined ? { retryCount: input.retryCount } : {}),
        ...(input.errorSummary !== undefined ? { errorSummary: input.errorSummary } : {}),
      },
    }) as Promise<ProvisionJobRecord>;
  }

  async listProvisionJobStepLogs(jobId: string): Promise<ProvisionJobStepLogRecord[]> {
    return this.prisma.provisionJobStepLog.findMany({
      where: {
        jobId,
      },
      orderBy: {
        createdAt: 'asc',
      },
    }) as Promise<ProvisionJobStepLogRecord[]>;
  }

  async createProvisionJobStepLog(input: CreateProvisionJobStepLogInput): Promise<ProvisionJobStepLogRecord> {
    return this.prisma.provisionJobStepLog.create({
      data: {
        jobId: input.jobId,
        stepName: input.stepName,
        status: input.status ?? 'pending',
        message: input.message ?? null,
        stdoutExcerpt: input.stdoutExcerpt ?? null,
        stderrExcerpt: input.stderrExcerpt ?? null,
        startedAt: input.startedAt ?? null,
        finishedAt: input.finishedAt ?? null,
      },
    }) as Promise<ProvisionJobStepLogRecord>;
  }

  async updateProvisionJobStepLog(
    id: string,
    input: UpdateProvisionJobStepLogInput,
  ): Promise<ProvisionJobStepLogRecord> {
    return this.prisma.provisionJobStepLog.update({
      where: {
        id,
      },
      data: {
        ...(input.status !== undefined ? { status: input.status } : {}),
        ...(input.message !== undefined ? { message: input.message } : {}),
        ...(input.stdoutExcerpt !== undefined ? { stdoutExcerpt: input.stdoutExcerpt } : {}),
        ...(input.stderrExcerpt !== undefined ? { stderrExcerpt: input.stderrExcerpt } : {}),
        ...(input.startedAt !== undefined ? { startedAt: input.startedAt } : {}),
        ...(input.finishedAt !== undefined ? { finishedAt: input.finishedAt } : {}),
      },
    }) as Promise<ProvisionJobStepLogRecord>;
  }

  async upsertCloudResourceDrift(input: UpsertCloudResourceDriftInput): Promise<CloudResourceDriftRecord> {
    const cloudProvider = input.cloudProvider ?? 'alibaba_cloud';
    const tagsSnapshot = input.tagsSnapshot ?? {};
    const record = await this.prisma.cloudResourceDrift.upsert({
      where: {
        cloudWorkspaceId_cloudProvider_regionId_cloudResourceType_cloudResourceId: { cloudWorkspaceId: getCurrentCloudWorkspaceId() ?? 'legacy-unbound',
          cloudProvider,
          regionId: input.regionId,
          cloudResourceType: input.cloudResourceType,
          cloudResourceId: input.cloudResourceId,
        },
      },
      create: {
        cloudProvider,
        regionId: input.regionId,
        cloudResourceType: input.cloudResourceType,
        cloudResourceId: input.cloudResourceId,
        rangeInstanceId: input.rangeInstanceId ?? null,
        severity: input.severity,
        reason: input.reason,
        tagsSnapshot: tagsSnapshot as Prisma.InputJsonValue,
        firstSeenAt: input.observedAt,
        lastSeenAt: input.observedAt,
        resolvedAt: null,
      },
      update: {
        rangeInstanceId: input.rangeInstanceId ?? null,
        severity: input.severity,
        reason: input.reason,
        tagsSnapshot: tagsSnapshot as Prisma.InputJsonValue,
        lastSeenAt: input.observedAt,
        resolvedAt: null,
      },
    });

    return toCloudResourceDriftRecord(record);
  }

  async resolveCloudResourceDrift(input: {
    cloudProvider?: CloudProvider;
    regionId: string;
    cloudResourceType: string;
    cloudResourceId: string;
    resolvedAt: Date;
  }): Promise<void> {
    const cloudProvider = input.cloudProvider ?? 'alibaba_cloud';
    await this.prisma.cloudResourceDrift.updateMany({
      where: {
        cloudProvider,
        regionId: input.regionId,
        cloudResourceType: input.cloudResourceType,
        cloudResourceId: input.cloudResourceId,
        resolvedAt: null,
      },
      data: {
        resolvedAt: input.resolvedAt,
      },
    });
  }

  async listImageSnapshots(filter: ListImageSnapshotsFilter): Promise<CloudImageSnapshotRecord[]> {
    return this.prisma.cloudImageSnapshot.findMany({
      where: {
        ...(filter.ids ? { id: { in: filter.ids } } : {}),
        ...(filter.provider !== undefined ? { provider: filter.provider } : {}),
        ...(filter.accountUid !== undefined ? { accountUid: filter.accountUid } : {}),
        ...(filter.regionId !== undefined ? { regionId: filter.regionId } : {}),
        ...(filter.scope !== undefined ? { scope: filter.scope } : {}),
        ...(filter.imageId !== undefined ? { imageId: filter.imageId } : {}),
      },
      orderBy: {
        createdAt: 'desc',
      },
    }) as Promise<CloudImageSnapshotRecord[]>;
  }

  async getImageSnapshotById(id: string): Promise<CloudImageSnapshotRecord | null> {
    return this.prisma.cloudImageSnapshot.findUnique({
      where: {
        id,
      },
    }) as Promise<CloudImageSnapshotRecord | null>;
  }

  async upsertImageSnapshots(input: UpsertImageSnapshotsInput): Promise<void> {
    for (const snapshot of input.snapshots) {
      const source = await this.prisma.cloudImageSnapshot.upsert({
        where: {
          cloudWorkspaceId_provider_accountScopeKey_regionId_scope_imageId: { cloudWorkspaceId: getCurrentCloudWorkspaceId() ?? 'legacy-unbound',
            provider: input.provider,
            accountScopeKey: toAccountScopeKey(input.accountUid),
            regionId: input.regionId,
            scope: input.scope,
            imageId: snapshot.imageId,
          },
        },
        update: {},
        create: {
          provider: input.provider,
          accountUid: input.accountUid,
          accountScopeKey: toAccountScopeKey(input.accountUid),
          regionId: input.regionId,
          scope: input.scope,
          imageId: snapshot.imageId,
          sourceImageName: snapshot.sourceImageName,
          minimumSystemDiskSize: snapshot.minimumSystemDiskSize ?? null,
          osType: snapshot.osType ?? null,
          platform: snapshot.platform ?? null,
          architecture: snapshot.architecture ?? null,
          status: snapshot.status ?? null,
          isAvailable: snapshot.isAvailable ?? true,
          lastSyncedAt: snapshot.lastSyncedAt,
        },
      });
      await this.prisma.cloudImageSnapshot.updateMany({
        where: { id: source.id, ...(['Deleting', 'Deleted'].includes(snapshot.status ?? '') ? {} : { OR: [{ status: null }, { status: { notIn: ['Deleting', 'Deleted'] } }] }) },
        data: { ...(snapshot.minimumSystemDiskSize !== undefined ? { minimumSystemDiskSize: snapshot.minimumSystemDiskSize } : {}), accountUid: input.accountUid, sourceImageName: snapshot.sourceImageName, osType: snapshot.osType ?? null, platform: snapshot.platform ?? null, architecture: snapshot.architecture ?? null, status: snapshot.status ?? null, isAvailable: snapshot.isAvailable ?? true, lastSyncedAt: snapshot.lastSyncedAt },
      });
      await this.prisma.platformImageAsset.updateMany({ where: { provider: input.provider, accountScopeKey: toAccountScopeKey(input.accountUid), regionId: input.regionId, imageId: snapshot.imageId, sourceSnapshotId: null }, data: { sourceSnapshotId: source.id, sourceScope: input.scope } });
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
    await this.prisma.$transaction(async tx => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${JSON.stringify(where)}, 0))`;
      const latest = await tx.cloudImageSnapshot.findFirst({ where, orderBy: { lastSyncedAt: 'desc' }, select: { lastSyncedAt: true } });
      if (latest && latest.lastSyncedAt > observedAt) return;
      if (rows.length) {
        // One complete regional page set is published atomically, including links to older unbound assets.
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
      const missing = { ...where, ...(rows.length ? { imageId: { notIn: rows.map(row => row.imageId) } } : {}) };
      await tx.cloudImageSnapshot.updateMany({ where: { ...missing, OR: [{ status: null }, { status: { notIn: ['Deleting','Deleted'] } }] },
        data: { status: 'Missing', isAvailable: false, lastSyncedAt: observedAt } });
      await tx.platformImageAsset.updateMany({ where: { cloudWorkspaceId: workspaceId, enabled: true, sourceSnapshot: { is: missing } }, data: { enabled: false } });
    }, { timeout: 30_000 });
  }

  async listImageCatalogItems(filter: ListImageCatalogItemsFilter = {}): Promise<ImageCatalogItemRecord[]> {
    return this.prisma.imageCatalogItem.findMany({
      where: {
        ...(filter.provider !== undefined ? { provider: filter.provider } : {}),
        ...(filter.scope !== undefined ? { scope: filter.scope } : {}),
        ...(filter.accountUid !== undefined ? { accountUid: filter.accountUid } : {}),
        ...(filter.regionId !== undefined ? { regionId: filter.regionId } : {}),
        ...(filter.enabled !== undefined ? { enabled: filter.enabled } : {}),
      },
      orderBy: {
        createdAt: 'desc',
      },
    }) as Promise<ImageCatalogItemRecord[]>;
  }

  async collectImageCatalogItem(input: CollectImageCatalogItemInput): Promise<ImageCatalogItemRecord> {
    return this.prisma.imageCatalogItem.upsert({
      where: {
        cloudWorkspaceId_provider_accountScopeKey_regionId_scope_imageId: { cloudWorkspaceId: getCurrentCloudWorkspaceId() ?? 'legacy-unbound',
          provider: input.provider,
          accountScopeKey: toAccountScopeKey(input.accountUid),
          regionId: input.regionId,
          scope: input.scope,
          imageId: input.imageId,
        },
      },
      update: {
        displayName: input.displayName,
        accountUid: input.accountUid,
        enabled: input.enabled ?? true,
        sourceSnapshotId: input.sourceSnapshotId ?? null,
      },
      create: {
        displayName: input.displayName,
        imageId: input.imageId,
        provider: input.provider,
        scope: input.scope,
        accountUid: input.accountUid,
        accountScopeKey: toAccountScopeKey(input.accountUid),
        regionId: input.regionId,
        enabled: input.enabled ?? true,
        sourceSnapshotId: input.sourceSnapshotId ?? null,
      },
    }) as Promise<ImageCatalogItemRecord>;
  }

  async listPlatformImageAssets(filter: ListPlatformImageAssetsFilter = {}): Promise<PlatformImageAssetRecord[]> {
    const assets = await this.prisma.platformImageAsset.findMany({
      where: {
        id: filter.id,
        ...(filter.creatorUserId !== undefined
          ? { OR: [{ creatorUserId: filter.creatorUserId }, { creatorUserId: null, ownerUserId: filter.creatorUserId }] }
          : {}),
        ...(filter.provider !== undefined ? { provider: filter.provider } : {}),
        ...(filter.accountUid !== undefined ? { accountUid: filter.accountUid } : {}),
        ...(filter.accountScopeKey !== undefined ? { accountScopeKey: filter.accountScopeKey } : {}),
        ...(filter.regionId !== undefined ? { regionId: filter.regionId } : {}),
        ...(filter.enabled !== undefined ? { enabled: filter.enabled } : {}),
        ...(filter.imageId !== undefined ? { imageId: filter.imageId } : {}),
        ...(filter.sourceSnapshotId !== undefined ? { sourceSnapshotId: filter.sourceSnapshotId } : {}),
        ...(filter.ownerUserId !== undefined ? { ownerUserId: filter.ownerUserId } : {}),
        ...(filter.visibility !== undefined ? { visibility: filter.visibility } : {}),
        ...(filter.onlyAvailableSourceSnapshots
          ? {
              sourceSnapshot: { is: { isAvailable: true } },
            }
          : {}),
      },
      orderBy: {
        createdAt: 'desc',
      },
      include: platformImageAssetTagInclude,
    });

    return assets.map((asset) => toPlatformImageAssetRecord(asset as PlatformImageAssetWithTags));
  }

  async getPlatformImageAssetById(id: string): Promise<PlatformImageAssetRecord | null> {
    const asset = await this.prisma.platformImageAsset.findUnique({
      where: {
        id,
      },
      include: platformImageAssetTagInclude,
    });

    return asset ? toPlatformImageAssetRecord(asset as PlatformImageAssetWithTags) : null;
  }

  async collectPlatformImageAsset(input: CollectPlatformImageAssetInput): Promise<PlatformImageAssetRecord> {
    const snapshot = await this.prisma.cloudImageSnapshot.findUniqueOrThrow({
      where: {
        id: input.snapshotId,
      },
    });

    const asset = await this.prisma.platformImageAsset.upsert({
      where: {
        cloudWorkspaceId_provider_accountScopeKey_regionId_imageId: { cloudWorkspaceId: getCurrentCloudWorkspaceId() ?? 'legacy-unbound',
          provider: snapshot.provider,
          accountScopeKey: snapshot.accountScopeKey,
          regionId: snapshot.regionId,
          imageId: snapshot.imageId,
        },
      },
      update: input.preserveExisting ? { sourceSnapshotId: snapshot.id } : {
        displayName: input.displayName,
        defaultHostName: input.defaultHostName ?? null,
        defaultPassword: input.defaultPassword ?? null,
        description: input.description ?? null,
        enabled: true,
        sourceScope: snapshot.scope,
        sourceSnapshotId: snapshot.id,
        accountUid: snapshot.accountUid,
        ...(input.ownerUserId !== undefined ? { ownerUserId: input.ownerUserId } : {}),
        ...(input.visibility !== undefined ? { visibility: input.visibility } : {}),
      },
      create: {
        provider: snapshot.provider,
        accountUid: snapshot.accountUid,
        accountScopeKey: snapshot.accountScopeKey,
        regionId: snapshot.regionId,
        sourceScope: snapshot.scope,
        sourceSnapshotId: snapshot.id,
        imageId: snapshot.imageId,
        displayName: input.displayName,
        defaultHostName: input.defaultHostName ?? null,
        defaultPassword: input.defaultPassword ?? null,
        description: input.description ?? null,
        ownerUserId: input.ownerUserId ?? null,
        creatorUserId: input.creatorUserId ?? null,
        visibility: input.visibility ?? 'private',
        enabled: true,
      },
      include: platformImageAssetTagInclude,
    });

    return toPlatformImageAssetRecord(asset as PlatformImageAssetWithTags);
  }

  async updatePlatformImageAsset(id: string, input: { displayName: string; visibility?: PlatformImageAssetRecord['visibility'] },
    expected?: Pick<PlatformImageAssetRecord, 'ownerUserId' | 'visibility'>): Promise<PlatformImageAssetRecord> {
    const asset = await this.prisma.platformImageAsset.update({
      where: { id, ...expected },
      data: input,
      include: platformImageAssetTagInclude,
    });

    return toPlatformImageAssetRecord(asset as PlatformImageAssetWithTags);
  }

  async findImageImportOwner(snapshot: CloudImageSnapshotRecord, assetId?: string): Promise<string | null> {
    const job = await this.prisma.imageImportJob.findFirst({
      where: { cloudProvider: snapshot.provider, cloudAccountUid: snapshot.accountUid, regionId: snapshot.regionId,
        imageId: snapshot.imageId, sourceSnapshotId: snapshot.id, ...(assetId ? { platformImageAssetId: assetId } : {}) },
      select: { ownerUserId: true },
    });
    return job?.ownerUserId ?? null;
  }

  async setPlatformImageAssetEnabled(id: string, enabled: boolean): Promise<PlatformImageAssetRecord> {
    const asset = await this.prisma.platformImageAsset.update({
      where: {
        id,
      },
      data: {
        enabled,
      },
      include: platformImageAssetTagInclude,
    });

    return toPlatformImageAssetRecord(asset as PlatformImageAssetWithTags);
  }

  async listPlatformImageTags(): Promise<PlatformImageTagRecord[]> {
    return this.prisma.platformImageTag.findMany({
      orderBy: {
        name: 'asc',
      },
    }) as Promise<PlatformImageTagRecord[]>;
  }

  async listPlatformImageTagsByIds(ids: string[]): Promise<PlatformImageTagRecord[]> {
    if (ids.length === 0) {
      return [];
    }

    return this.prisma.platformImageTag.findMany({
      where: {
        id: {
          in: ids,
        },
      },
    }) as Promise<PlatformImageTagRecord[]>;
  }

  async createPlatformImageTag(input: CreatePlatformImageTagInput): Promise<PlatformImageTagRecord> {
    return this.prisma.platformImageTag.create({
      data: input,
    }) as Promise<PlatformImageTagRecord>;
  }

  async deletePlatformImageTag(id: string): Promise<boolean> {
    // The scoped delete and FK cascade remove the definition and all associations atomically.
    return (await this.prisma.platformImageTag.deleteMany({ where: { id } })).count === 1;
  }

  async replacePlatformImageAssetTags(id: string, tagIds: string[]): Promise<PlatformImageAssetRecord> {
    const asset = await this.prisma.platformImageAsset.update({
      where: {
        id,
      },
      data: {
        tags: {
          deleteMany: {},
          create: tagIds.map((tagId) => ({
            tag: {
              connect: {
                id: tagId,
              },
            },
          })),
        },
      },
      include: platformImageAssetTagInclude,
    });

    return toPlatformImageAssetRecord(asset as PlatformImageAssetWithTags);
  }

  async hasActiveImageImportForArtifact(input: {
    regionId?: string;
    platformImageAssetId?: string | null;
    sourceSnapshotId?: string | null;
    imageId?: string | null;
  }): Promise<boolean> {
    const references = [
      input.platformImageAssetId ? { platformImageAssetId: input.platformImageAssetId } : null,
      input.sourceSnapshotId ? { sourceSnapshotId: input.sourceSnapshotId } : null,
      input.imageId ? { imageId: input.imageId, ...(input.regionId ? { OR: [{ regionId: input.regionId }, { regionId: null, cloudAccountContext: { regionId: input.regionId } }] } : {}) } : null,
    ].filter(
      (value): value is { platformImageAssetId: string } | { sourceSnapshotId: string } | { imageId: string } =>
        value !== null,
    );

    if (references.length === 0) {
      return false;
    }

    return (
      (await this.prisma.imageImportJob.count({
        where: {
          status: 'importing',
          OR: references,
        },
      })) > 0
    );
  }

  async deletePlatformImageAsset(id: string): Promise<void> {
    await this.prisma.platformImageAsset.delete({
      where: {
        id,
      },
    });
  }

  async deletePlatformImageAssetsBySnapshotId(snapshotId: string): Promise<void> {
    await this.prisma.platformImageAsset.deleteMany({
      where: {
        sourceSnapshotId: snapshotId,
      },
    });
  }

  withSingleInstanceControlLock<T>(work: () => Promise<T>): Promise<T> {
    return this.withSingleInstanceControlTransaction(work);
  }

  async withSingleInstanceControlTransaction<T>(work: (repository: AdminRepository) => Promise<T>): Promise<T> {
    return this.prisma.$transaction(async (tx) => {
      // Serialize native job intake/network lifecycle across API processes, not cloud execution.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(714921, 1)`;
      return work(new PrismaAdminRepository(tx as unknown as PrismaService));
    }, { timeout: 15 * 60_000, maxWait: 30_000 });
  }

  async withSingleInstanceTransaction<T>(work: (repository: AdminRepository, tx?: Prisma.TransactionClient) => Promise<T>): Promise<T> {
    // Network preparation and the outer control lock belong to the caller.
    return this.prisma.$transaction(tx => work(new PrismaAdminRepository(tx as unknown as PrismaService), tx),
      { timeout: 10_000, maxWait: 5_000 });
  }

  async tryWithSingleInstanceBatchProvisionLock<T>(batchId: string, work: (lease: SingleInstanceBatchProvisionLease) => Promise<T>): Promise<{ acquired: boolean; result?: T }> {
    const controller = new AbortController();
    try {
      return await this.prisma.$transaction(async (tx) => {
        // This lock spans cloud execution; hash collisions only serialize unrelated batches.
        const [lock] = await tx.$queryRaw<Array<{ acquired: boolean }>>`SELECT pg_try_advisory_xact_lock(714922, hashtext(${batchId})) AS acquired`;
        if (!lock?.acquired) return { acquired: false };
        let checking: Promise<void> | undefined;
        const assertHeld = () => {
          if (controller.signal.aborted) return Promise.reject(controller.signal.reason);
          if (!checking) checking = tx.$queryRaw`SELECT 1`.then(() => {
            if (controller.signal.aborted) throw controller.signal.reason;
          }).catch(() => {
            controller.abort(new Error('Single-instance batch provision lease is unavailable'));
            throw controller.signal.reason;
          }).finally(() => { checking = undefined; });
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
        }
        finally {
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

  async commitSingleInstanceClaim(job: ProvisionJobRecord, instancePatch: UpdateRangeInstanceInput, jobPatch?: UpdateProvisionJobInput, verifiedRelease = false) {
    return this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT id FROM "ProvisionJob" WHERE id = ${job.id} AND "cloudWorkspaceId" = ${getCurrentCloudWorkspaceId() ?? 'legacy-unbound'} FOR UPDATE`;
      await tx.$executeRaw`SELECT id FROM "RangeInstance" WHERE id = ${job.rangeInstanceId} AND "cloudWorkspaceId" = ${getCurrentCloudWorkspaceId() ?? 'legacy-unbound'} FOR UPDATE`;
      const currentJob = await tx.provisionJob.findUnique({ where: { id: job.id } });
      const instance = await tx.rangeInstance.findUnique({ where: { id: job.rangeInstanceId } });
      if (!job.startedAt || currentJob?.status !== 'running'
        || currentJob.startedAt?.getTime() !== job.startedAt.getTime()
        || instance?.lastJobId !== job.id || instance.instanceMode !== 'single' || ['destroyed','create_failed'].includes(instance.status)) return false;
      const jsonFields = new Set(['accessEntry', 'resourceSummary', 'singleInstanceConfig', 'runtimeTopologyGraph', 'runtimeScenarioTemplateSpec', 'runtimeCompiledProvisionSpec']);
      const patch = instance.teachingAttemptId ? await this.withoutClosedTeachingAccess(tx, instance.id, instancePatch) : instancePatch;
      const data = Object.fromEntries(Object.entries(patch).map(([key, value]) => [key, jsonFields.has(key) && value === null ? Prisma.DbNull : value]));
      await tx.rangeInstance.update({ where: { id: instance.id }, data: data as Prisma.RangeInstanceUncheckedUpdateInput });
      if (jobPatch) {
        const { topologySnapshot, ...data } = jobPatch;
        await tx.provisionJob.update({ where: { id: job.id }, data: { ...data,
          ...(topologySnapshot ? { topologySnapshot: topologySnapshot as Prisma.InputJsonValue } : {}) } });
      }
      if (verifiedRelease && instancePatch.status === 'destroyed' && jobPatch?.status === 'succeeded') {
        const now = new Date();
        await tx.provisionJobStepLog.create({ data: { jobId: job.id, cloudWorkspaceId: instance.cloudWorkspaceId, stepName: 'verify_destroy',
          status: 'succeeded', startedAt: now, finishedAt: now, message: '原单机已完成云端释放核验。' } });
      }
      return true;
    });
  }

  private async withoutClosedTeachingAccess(tx: Prisma.TransactionClient, id: string, input: UpdateRangeInstanceInput) {
    if (input.status !== 'running' && !(input.status === 'creating' && input.accessEntry)) return input;
    const closing = await tx.rangeInstance.count({ where: { id, teachingAttempt: { environmentCloseRequestedAt: { not: null } } } });
    // Keep late cloud inventory and the original job receipt while withholding a usable instance.
    return closing ? { ...input, status: 'creating' as const, accessEntry: null } : input;
  }

  async listSingleInstanceNetworkProfiles() {
    return this.prisma.singleInstanceNetworkProfile.findMany() as unknown as Promise<import('../admin/admin.repository').SingleInstanceNetworkProfileRecord[]>;
  }
  async getSingleInstanceNetworkProfileById(id: string) {
    return this.prisma.singleInstanceNetworkProfile.findUnique({ where: { id } }) as unknown as Promise<import('../admin/admin.repository').SingleInstanceNetworkProfileRecord | null>;
  }
  async registerSingleInstanceNetworkCleanup(id:string,runId:string,adminId:string,ownerIds:string[]) {
    await this.prisma.singleInstanceNetworkProfile.update({where:{id},data:{cleanupRunId:runId,cleanupRegisteredByUserId:adminId,cleanupOwnerUserIds:ownerIds}});
  }
  async markSingleInstanceNetworkDestroying(id: string) {
    await this.prisma.singleInstanceNetworkProfile.update({where:{id},data:{status:'destroying'}});
  }
  async deleteSingleInstanceNetworkProfile(id: string) {
    await this.prisma.singleInstanceNetworkProfile.delete({ where: { id } });
  }

  async createPackedImageArtifact(input: CreatePackedImageArtifactInput): Promise<PackedImageArtifactRecord> {
    return this.prisma.packedImageArtifact.create({ data: { ...input, sourceSnapshotBaseline: input.sourceSnapshotBaseline as Prisma.InputJsonValue | undefined } }) as unknown as Promise<PackedImageArtifactRecord>;
  }

  async getPackedImageArtifact(id: string): Promise<PackedImageArtifactRecord | null> {
    return this.prisma.packedImageArtifact.findUnique({ where: { id } }) as unknown as Promise<PackedImageArtifactRecord | null>;
  }

  async listPackedImageArtifacts(filter: Partial<Pick<PackedImageArtifactRecord, 'imageId' | 'sourceSnapshotId' | 'platformImageAssetId' | 'cloudAccountUid' | 'regionId' | 'sourceRangeInstanceId' | 'sourceInstanceId'>> = {}): Promise<PackedImageArtifactRecord[]> {
    return this.prisma.packedImageArtifact.findMany({ where: filter, orderBy: { createdAt: 'desc' } }) as unknown as Promise<PackedImageArtifactRecord[]>;
  }

  async updatePackedImageArtifact(id: string, input: UpdatePackedImageArtifactInput): Promise<PackedImageArtifactRecord> {
    return this.prisma.packedImageArtifact.update({ where: { id }, data: input }) as unknown as Promise<PackedImageArtifactRecord>;
  }

  async claimPackedImageArtifact(id: string, token: string, expiresAt: Date): Promise<boolean> {
    const result = await this.prisma.packedImageArtifact.updateMany({ where: { id, OR: [{ leaseToken: null }, { leaseExpiresAt: { lte: new Date() } }] }, data: { leaseToken: token, leaseExpiresAt: expiresAt } });
    return result.count === 1;
  }
  async renewPackedImageArtifactClaim(id: string, token: string, expiresAt: Date): Promise<boolean> {
    const result = await this.prisma.packedImageArtifact.updateMany({ where: { id, leaseToken: token }, data: { leaseExpiresAt: expiresAt } });
    return result.count === 1;
  }
  async releasePackedImageArtifactClaim(id: string, token: string): Promise<void> {
    await this.prisma.packedImageArtifact.updateMany({ where: { id, leaseToken: token }, data: { leaseToken: null, leaseExpiresAt: null } });
  }
  // Keep only local DB work inside this transaction. The row lock fences stale API/worker leases.
  async withPackedImageArtifactClaim<T>(id: string, token: string, work: (repository: AdminRepository) => Promise<T>): Promise<T> {
    return this.prisma.$transaction(async tx => {
      await tx.packedImageArtifact.update({ where: { id, leaseToken: token, leaseExpiresAt: { gt: new Date() } }, data: { leaseExpiresAt: new Date(Date.now() + 300_000) } });
      return work(new PrismaAdminRepository(tx as unknown as PrismaService));
    });
  }

  async getSingleInstanceNetworkProfile(input: {
    cloudAccountUid?: string;
    provider: CloudProvider;
    regionId: string;
    zoneId: string;
  }) {
    return this.prisma.singleInstanceNetworkProfile.findUnique({
      where: {
        cloudWorkspaceId_provider_cloudAccountUid_regionId_zoneId: { cloudWorkspaceId: getCurrentCloudWorkspaceId() ?? 'legacy-unbound',
          provider: input.provider,
          cloudAccountUid: input.cloudAccountUid ?? 'legacy-unbound',
          regionId: input.regionId,
          zoneId: input.zoneId,
        },
      },
    }) as Promise<import('../admin/admin.repository').SingleInstanceNetworkProfileRecord | null>;
  }

  async upsertSingleInstanceNetworkProfile(input: import('../admin/admin.repository').UpsertSingleInstanceNetworkProfileInput) {
    return this.prisma.singleInstanceNetworkProfile.upsert({
      where: {
        cloudWorkspaceId_provider_cloudAccountUid_regionId_zoneId: { cloudWorkspaceId: getCurrentCloudWorkspaceId() ?? 'legacy-unbound',
          cloudAccountUid: input.cloudAccountUid ?? 'legacy-unbound',
          provider: input.provider,
          regionId: input.regionId,
          zoneId: input.zoneId,
        },
      },
      update: {
        status:input.status,
        cloudAccountContextId: input.cloudAccountContextId,
        workspaceKey: input.workspaceKey,
        managedByPlatform: input.managedByPlatform,
        vpcId: input.vpcId,
        vpcCidr: input.vpcCidr,
        vswitchIds: input.vswitchIds as Prisma.InputJsonValue,
        vswitchCidrs: input.vswitchCidrs as Prisma.InputJsonValue,
        securityGroupId: input.securityGroupId,
        securityGroupName: input.securityGroupName,
      },
      create: {
        createdByUserId:input.createdByUserId,
        status:input.status??'ready',
        cloudAccountUid: input.cloudAccountUid ?? 'legacy-unbound',
        cloudAccountContextId: input.cloudAccountContextId ?? null,
        workspaceKey: input.workspaceKey ?? null,
        managedByPlatform: input.managedByPlatform ?? false,
        provider: input.provider,
        regionId: input.regionId,
        zoneId: input.zoneId,
        vpcId: input.vpcId,
        vpcCidr: input.vpcCidr,
        vswitchIds: input.vswitchIds as Prisma.InputJsonValue,
        vswitchCidrs: input.vswitchCidrs as Prisma.InputJsonValue,
        securityGroupId: input.securityGroupId,
        securityGroupName: input.securityGroupName,
      },
    }) as Promise<import('../admin/admin.repository').SingleInstanceNetworkProfileRecord>;
  }

  async listBillingImageImportResources(): Promise<BillingImageImportResourceRecord[]> {
    return this.prisma.imageImportJob.findMany({
      select: { id: true, cloudWorkspaceId: true, cloudProvider: true, cloudAccountContextId: true, managedBucketId: true, ownerUserId: true, taskId: true, sourceSizeBytes: true, sourceObjectProof: true, cloudAccountUid: true, regionId: true, imageImportBucket: true,
        objectKey: true, imageId: true, backingSnapshotIds: true, cloudImageDeletedAt: true, snapshotCleanupCompletedAt: true,
        createdAt: true, uploadCompletedAt: true, temporaryObjectDeletedAt: true },
    });
  }

  async listBillingManagedCosBuckets(): Promise<import('../admin/admin.repository').BillingManagedCosBucketRecord[]> {
    return this.prisma.cloudImageImportBucket.findMany({ select: { id: true, cloudWorkspaceId: true, cloudProvider: true, cloudAccountContextId: true, cloudAccountUid: true,
      appId: true, regionId: true, bucketName: true, creationNonce: true, creatorUserId: true, ownershipMarkerKey: true, status: true, preflightAbsentAt: true, creationStartedAt: true, ownershipProof: true, deletedAt: true } });
  }

  async createBillingLedgerResource(input: CreateBillingLedgerResourceInput): Promise<BillingLedgerResourceRecord> {
    return this.prisma.billingLedgerResource.create({
      data: {
        cloudProvider: input.cloudProvider ?? workspaceProvider(),
        cloudAccountUid: input.cloudAccountUid ?? null,
        regionId: input.regionId,
        cloudResourceId: input.cloudResourceId,
        cloudResourceType: input.cloudResourceType,
        billingScope: input.billingScope,
        ownerUserId: input.ownerUserId ?? null,
        rangeInstanceId: input.rangeInstanceId ?? null,
        singleInstanceBatchId: input.singleInstanceBatchId ?? null,
        platformImageAssetId: input.platformImageAssetId ?? null,
        sourceProvisionJobId: input.sourceProvisionJobId ?? null,
        billingStartAt: input.billingStartAt,
        releasedAt: input.releasedAt ?? null,
        tagsSnapshot: (input.tagsSnapshot ?? {}) as Prisma.InputJsonValue,
      },
    }) as Promise<BillingLedgerResourceRecord>;
  }

  async findBillingLedgerResource(input: FindBillingLedgerResourceInput): Promise<BillingLedgerResourceRecord | null> {
    return this.prisma.billingLedgerResource.findUnique({
      where: {
        cloudWorkspaceId_cloudProvider_regionId_cloudResourceId_cloudResourceType: { cloudWorkspaceId: getCurrentCloudWorkspaceId() ?? 'legacy-unbound',
          cloudProvider: input.cloudProvider ?? workspaceProvider(),
          regionId: input.regionId,
          cloudResourceId: input.cloudResourceId,
          cloudResourceType: input.cloudResourceType,
        },
      },
    }) as Promise<BillingLedgerResourceRecord | null>;
  }

  async updateBillingLedgerResource(id: string, input: UpdateBillingLedgerResourceInput): Promise<BillingLedgerResourceRecord> {
    return this.prisma.billingLedgerResource.update({
      where: { id },
      data: {
        ...(input.cloudAccountUid !== undefined ? { cloudAccountUid: input.cloudAccountUid } : {}),
        ...(input.billingScope !== undefined ? { billingScope: input.billingScope } : {}),
        ...(input.ownerUserId !== undefined ? { ownerUserId: input.ownerUserId } : {}),
        ...(input.rangeInstanceId !== undefined ? { rangeInstanceId: input.rangeInstanceId } : {}),
        ...(input.singleInstanceBatchId !== undefined ? { singleInstanceBatchId: input.singleInstanceBatchId } : {}),
        ...(input.platformImageAssetId !== undefined ? { platformImageAssetId: input.platformImageAssetId } : {}),
        ...(input.sourceProvisionJobId !== undefined ? { sourceProvisionJobId: input.sourceProvisionJobId } : {}),
        ...(input.billingStartAt !== undefined ? { billingStartAt: input.billingStartAt } : {}),
        ...(input.releasedAt !== undefined ? { releasedAt: input.releasedAt } : {}),
        ...(input.tagsSnapshot !== undefined ? { tagsSnapshot: input.tagsSnapshot as Prisma.InputJsonValue } : {}),
      },
    }) as Promise<BillingLedgerResourceRecord>;
  }

  async listBillingLedgerResources(filter: { rangeInstanceId?: string } = {}): Promise<BillingLedgerResourceRecord[]> {
    return this.prisma.billingLedgerResource.findMany({
      ...(filter.rangeInstanceId !== undefined ? { where: { rangeInstanceId: filter.rangeInstanceId } } : {}),
      orderBy: {
        createdAt: 'desc',
      },
    }) as Promise<BillingLedgerResourceRecord[]>;
  }

  async reopenObservedBillingLedger(expected: BillingLedgerResourceRecord, observedAt: Date): Promise<boolean> {
    const workspaceId = getCurrentCloudWorkspaceId() ?? 'legacy-unbound';
    if (!expected.releasedAt || expected.releasedAt > observedAt || expected.updatedAt > observedAt
      || !expected.sourceProvisionJobId || !expected.rangeInstanceId || !expected.cloudAccountUid
      || (expected.cloudWorkspaceId ?? 'legacy-unbound') !== workspaceId) return false;
    const { count } = await this.prisma.billingLedgerResource.updateMany({ where: {
      id: expected.id, cloudWorkspaceId: workspaceId, cloudProvider: expected.cloudProvider, cloudAccountUid: expected.cloudAccountUid,
      regionId: expected.regionId, cloudResourceType: expected.cloudResourceType, cloudResourceId: expected.cloudResourceId,
      rangeInstanceId: expected.rangeInstanceId, singleInstanceBatchId: expected.singleInstanceBatchId, sourceProvisionJobId: expected.sourceProvisionJobId,
      ownerUserId: expected.ownerUserId, billingScope: expected.billingScope, updatedAt: expected.updatedAt, releasedAt: expected.releasedAt,
    }, data: { releasedAt: null } });
    return count === 1;
  }

  async endOssBillingBinding(expected: BillingLedgerResourceRecord, endedAt: Date): Promise<boolean> {
    const proof = expected.tagsSnapshot.aliyunOssDedicatedBilling as Record<string, unknown> | undefined;
    const cloudWorkspaceId = getCurrentCloudWorkspaceId();
    if (!cloudWorkspaceId || expected.cloudWorkspaceId !== cloudWorkspaceId || expected.cloudProvider !== 'alibaba_cloud'
      || expected.cloudResourceType !== 'oss_bucket' || expected.billingScope !== 'platform' || !proof || proof.effectiveEndAt !== null
      || !Number.isFinite(endedAt.getTime()) || endedAt < expected.billingStartAt) return false;
    const updated = await this.prisma.billingLedgerResource.updateMany({ where: { id: expected.id, cloudWorkspaceId,
      cloudProvider: expected.cloudProvider, cloudAccountUid: expected.cloudAccountUid, regionId: expected.regionId,
      cloudResourceId: expected.cloudResourceId, cloudResourceType: 'oss_bucket', billingScope: 'platform',
      billingStartAt: expected.billingStartAt, releasedAt: null, ownerUserId: null, rangeInstanceId: null,
      singleInstanceBatchId: null, platformImageAssetId: null, sourceProvisionJobId: null,
      tagsSnapshot: { equals: expected.tagsSnapshot as Prisma.InputJsonValue } },
      data: { tagsSnapshot: { ...expected.tagsSnapshot, aliyunOssDedicatedBilling: { ...proof, effectiveEndAt: endedAt.toISOString() } } as Prisma.InputJsonValue } });
    return updated.count === 1;
  }

  async repairBillingLedgerOrigin(input: RepairBillingLedgerOriginInput): Promise<boolean> {
    const ledger = input.expected;
    const cloudWorkspaceId = getCurrentCloudWorkspaceId() ?? 'legacy-unbound';
    const rangeInstanceId = ledger.rangeInstanceId;
    if (!rangeInstanceId || (ledger.cloudWorkspaceId ?? 'legacy-unbound') !== cloudWorkspaceId
      || ledger.sourceProvisionJobId !== null && (!input.cloudAccountUid || ledger.sourceProvisionJobId !== input.sourceProvisionJobId)) return false;
    const scope = getCurrentCloudWorkspaceScope();
    if (input.cloudAccountUid && (!scope || 'system' in scope || scope.provider !== ledger.cloudProvider || scope.accountUid !== input.cloudAccountUid
      || ledger.cloudAccountUid && ledger.cloudAccountUid !== input.cloudAccountUid)) return false;
    return this.prisma.$transaction(async tx => {
      const source = await tx.provisionJob.findFirst({ where: { id: input.sourceProvisionJobId, cloudWorkspaceId,
        rangeInstanceId, jobType: { in: ['create', 'retry', ...(input.cloudAccountUid ? ['update' as const] : [])] } } });
      if (!source) return false;
      const operation = (source.topologySnapshot as { operation?: string } | null)?.operation;
      if (source.jobType === 'update' ? operation !== 'update' : !isProvisionLaunchJob(source)) return false;
      const updated = await tx.billingLedgerResource.updateMany({ where: { id: ledger.id, cloudWorkspaceId,
        cloudProvider: ledger.cloudProvider, cloudAccountUid: ledger.cloudAccountUid, regionId: ledger.regionId,
        cloudResourceId: ledger.cloudResourceId, cloudResourceType: ledger.cloudResourceType,
        rangeInstanceId: ledger.rangeInstanceId, ownerUserId: ledger.ownerUserId, singleInstanceBatchId: ledger.singleInstanceBatchId,
        billingScope: ledger.billingScope, billingStartAt: ledger.billingStartAt, releasedAt: ledger.releasedAt, sourceProvisionJobId: ledger.sourceProvisionJobId, updatedAt: ledger.updatedAt },
        data: { sourceProvisionJobId: input.sourceProvisionJobId, ...(input.cloudAccountUid ? { cloudAccountUid: input.cloudAccountUid } : {}),
          ...(input.cloudAccountContextId ? { tagsSnapshot: { ...ledger.tagsSnapshot, CloudAccountContextId: input.cloudAccountContextId } as Prisma.InputJsonValue } : {}) } });
      if (updated.count !== 1) return false;
      const now = new Date();
      await tx.provisionJobStepLog.create({ data: { cloudWorkspaceId, jobId: input.sourceProvisionJobId,
        stepName: 'platform_billing_origin_repair', status: 'succeeded', message: input.auditMessage,
        startedAt: now, finishedAt: now, stdoutExcerpt: null, stderrExcerpt: null } });
      return true;
    });
  }

  async getLatestBillingLineItemDate(cloudAccountUid?: string): Promise<Date | null> {
    const result = await this.prisma.billingLineItem.aggregate({
      ...(cloudAccountUid !== undefined ? { where: { cloudAccountUid } } : {}),
      _max: {
        billingDate: true,
      },
    });

    return result._max.billingDate;
  }

  async replaceBillingDay(input: { replacementSyncBatchId?: string; cloudProvider?: CloudProvider; cloudAccountUid: string; billingDate: string; lineItems: CreateBillingLineItemInput[]; anomalies: CreateBillingAnomalyInput[] }): Promise<void> {
    const cloudProvider = input.cloudProvider ?? 'alibaba_cloud';
    const cloudWorkspaceId = getCurrentCloudWorkspaceId() ?? 'legacy-unbound';
    const scope = getCurrentCloudWorkspaceScope();
    const billingDate = new Date(`${input.billingDate}T00:00:00.000Z`);
    const records = [...input.lineItems, ...input.anomalies];
    if (input.replacementSyncBatchId !== undefined && (!input.replacementSyncBatchId.startsWith('billing-current:')
      || records.some(item => item.syncBatchId !== input.replacementSyncBatchId))) throw new Error('Billing replacement scope mismatch');
    if (!input.cloudAccountUid || !Number.isFinite(billingDate.getTime())
      || scope && !('system' in scope) && (scope.provider !== cloudProvider || scope.accountUid !== input.cloudAccountUid)
      || records.some(item => (item.cloudProvider ?? 'alibaba_cloud') !== cloudProvider
        || item.cloudAccountUid !== input.cloudAccountUid || new Date(item.billingDate).getTime() !== billingDate.getTime()
        || item.cloudWorkspaceId !== undefined && item.cloudWorkspaceId !== cloudWorkspaceId)) {
      throw new Error('Billing replacement workspace, provider, account or date mismatch');
    }
    await this.prisma.$transaction(async tx => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`billing:${cloudWorkspaceId}:${cloudProvider}:${input.cloudAccountUid}:${input.billingDate}`}, 0))`;
      // The workspace lock also fences a legacy query that began before a mode switch.
      if (typeof tx.cloudWorkspace?.findUnique === 'function') {
        await tx.$executeRaw`SELECT id FROM "CloudWorkspace" WHERE id = ${cloudWorkspaceId} FOR NO KEY UPDATE`;
        const space = await tx.cloudWorkspace.findUnique({ where: { id: cloudWorkspaceId } });
        if (space?.billingReconciliationMode === 'resource') throw new Error('BILLING_LEGACY_WRITER_FENCED');
      }
      if (!input.replacementSyncBatchId) await tx.$executeRaw`UPDATE "BillingLineItem" b SET "cloudAccountUid" = ${input.cloudAccountUid}
        FROM "BillingLedgerResource" l WHERE b."cloudAccountUid" IS NULL
        AND b."matchedLedgerId" = l."id" AND l."cloudAccountUid" = ${input.cloudAccountUid}
        AND b."cloudProvider" = ${cloudProvider}::"CloudProvider" AND l."cloudProvider" = b."cloudProvider"
        AND l."cloudResourceId" = b."cloudResourceId" AND l."cloudResourceType" = b."cloudResourceType"
        AND b."billingDate" = ${billingDate} AND b."cloudWorkspaceId" = ${cloudWorkspaceId}
        AND l."cloudWorkspaceId" = b."cloudWorkspaceId"`;
      const offset=input.replacementSyncBatchId?.indexOf(':billing-sync:')??-1;
      const prefix=offset>=0?input.replacementSyncBatchId!.slice(0,offset):null;
      const where = { cloudWorkspaceId, cloudProvider, cloudAccountUid: input.cloudAccountUid, billingDate,
        ...(input.replacementSyncBatchId ? { OR:[{syncBatchId:input.replacementSyncBatchId},
          ...(prefix?[{financialGroupKey:{not:null},syncBatchId:{startsWith:prefix+':'}}]:[])] } : {}) };
      await tx.billingLineItem.deleteMany({ where });
      await tx.billingAnomaly.deleteMany({ where });
      if (input.lineItems.length) {
        await tx.billingLineItem.createMany({ data: input.lineItems.map(({ pretaxAmountExact, ...item }) => ({ ...item, cloudWorkspaceId, cloudProvider, billingDate, pretaxAmount: new Prisma.Decimal(pretaxAmountExact ?? item.pretaxAmount), rawPayload: (item.rawPayload ?? {}) as Prisma.InputJsonValue })) });
      }
      if (input.anomalies.length) {
        await tx.billingAnomaly.createMany({ data: input.anomalies.map(({ pretaxAmountExact, ...item }) => ({ ...item, cloudWorkspaceId, cloudProvider, billingDate, pretaxAmount: new Prisma.Decimal(pretaxAmountExact ?? item.pretaxAmount), rawPayload: (item.rawPayload ?? {}) as Prisma.InputJsonValue })) });
      }
    }, { timeout: 30_000 });
  }

  async deleteBillingLineItemsBySyncBatchId(syncBatchId: string): Promise<void> {
    await this.prisma.billingLineItem.deleteMany({
      where: {
        syncBatchId,
      },
    });
  }

  async upsertBillingLineItems(input: CreateBillingLineItemInput[]): Promise<BillingLineItemRecord[]> {
    const records = await this.prisma.$transaction(
      input.map((item) =>
        this.prisma.billingLineItem.upsert({
          where: {
            cloudWorkspaceId_cloudProvider_sourceFingerprint: { cloudProvider: item.cloudProvider ?? 'alibaba_cloud', cloudWorkspaceId: getCurrentCloudWorkspaceId() ?? 'legacy-unbound', sourceFingerprint: item.sourceFingerprint },
          },
          update: {
            cloudProvider: item.cloudProvider ?? 'alibaba_cloud',
            cloudAccountUid: item.cloudAccountUid ?? null,
            syncBatchId: item.syncBatchId,
            billCycle: item.billCycle,
            billingDate: item.billingDate instanceof Date ? item.billingDate : new Date(item.billingDate),
            productCode: item.productCode,
            productDetail: item.productDetail ?? null,
            billItem: item.billItem,
            cloudResourceId: item.cloudResourceId,
            cloudResourceType: item.cloudResourceType,
            pretaxAmount: new Prisma.Decimal(item.pretaxAmountExact ?? item.pretaxAmount),
            currency: item.currency,
            billingScope: item.billingScope,
            ownerUserId: item.ownerUserId ?? null,
            matchedLedgerId: item.matchedLedgerId ?? null,
            rawPayload: (item.rawPayload ?? {}) as Prisma.InputJsonValue,
          },
          create: {
            cloudProvider: item.cloudProvider ?? 'alibaba_cloud',
            cloudAccountUid: item.cloudAccountUid ?? null,
            syncBatchId: item.syncBatchId,
            sourceFingerprint: item.sourceFingerprint,
            billCycle: item.billCycle,
            billingDate: item.billingDate instanceof Date ? item.billingDate : new Date(item.billingDate),
            productCode: item.productCode,
            productDetail: item.productDetail ?? null,
            billItem: item.billItem,
            cloudResourceId: item.cloudResourceId,
            cloudResourceType: item.cloudResourceType,
            pretaxAmount: new Prisma.Decimal(item.pretaxAmountExact ?? item.pretaxAmount),
            currency: item.currency,
            billingScope: item.billingScope,
            ownerUserId: item.ownerUserId ?? null,
            matchedLedgerId: item.matchedLedgerId ?? null,
            rawPayload: (item.rawPayload ?? {}) as Prisma.InputJsonValue,
          },
        }),
      ),
    );

    return records.map(toBillingLineItemRecord);
  }

  async listBillingLineItems(filter: ListBillingLineItemsFilter = {}): Promise<BillingLineItemRecord[]> {
    const startAt = filter.startAt
      ? filter.startAt instanceof Date
        ? filter.startAt
        : new Date(filter.startAt)
      : null;
    const endAt = filter.endAt ? (filter.endAt instanceof Date ? filter.endAt : new Date(filter.endAt)) : null;
    const where: Prisma.BillingLineItemWhereInput = {
      ...(filter.cloudProvider !== undefined ? { cloudProvider: filter.cloudProvider } : {}),
      ...(filter.cloudAccountUid !== undefined ? { cloudAccountUid: filter.cloudAccountUid } : {}),
      ...(startAt || endAt
        ? {
            billingDate: {
              ...(startAt ? { gte: startAt } : {}),
              ...(endAt
                ? {
                    lt: new Date(
                      new Date(endAt).setUTCDate(new Date(endAt).getUTCDate() + 1),
                    ),
                  }
                : {}),
            },
          }
        : {}),
      ...(filter.ownerUserId !== undefined ? { ownerUserId: filter.ownerUserId } : {}),
      ...(filter.billingScope !== undefined ? { billingScope: filter.billingScope } : {}),
      ...(filter.matchedLedgerId !== undefined ? { matchedLedgerId: filter.matchedLedgerId } : {}),
      ...(filter.matchedLedgerIds !== undefined ? { matchedLedgerId: { in: filter.matchedLedgerIds.filter(id => filter.matchedLedgerId === undefined || id === filter.matchedLedgerId) } } : {}),
    };

    const records = await this.prisma.billingLineItem.findMany({
      where,
      orderBy: {
        billingDate: 'desc',
      },
    });

    return records.map(toBillingLineItemRecord);
  }

  async createBillingAnomaly(input: CreateBillingAnomalyInput): Promise<BillingAnomalyRecord> {
    const record = await this.prisma.billingAnomaly.upsert({
      where: {
        cloudWorkspaceId_cloudProvider_sourceFingerprint: { cloudProvider: input.cloudProvider ?? 'alibaba_cloud', cloudWorkspaceId: getCurrentCloudWorkspaceId() ?? 'legacy-unbound', sourceFingerprint: input.sourceFingerprint },
      },
      update: {
        cloudProvider: input.cloudProvider ?? 'alibaba_cloud',
        cloudAccountUid: input.cloudAccountUid ?? null,
        syncBatchId: input.syncBatchId,
        billCycle: input.billCycle,
        billingDate: input.billingDate instanceof Date ? input.billingDate : new Date(input.billingDate),
        cloudResourceId: input.cloudResourceId,
        cloudResourceType: input.cloudResourceType,
        pretaxAmount: new Prisma.Decimal(input.pretaxAmountExact ?? input.pretaxAmount),
        currency: input.currency,
        reason: input.reason,
        rawPayload: (input.rawPayload ?? {}) as Prisma.InputJsonValue,
      },
      create: {
        cloudProvider: input.cloudProvider ?? 'alibaba_cloud',
        cloudAccountUid: input.cloudAccountUid ?? null,
        syncBatchId: input.syncBatchId,
        sourceFingerprint: input.sourceFingerprint,
        billCycle: input.billCycle,
        billingDate: input.billingDate instanceof Date ? input.billingDate : new Date(input.billingDate),
        cloudResourceId: input.cloudResourceId,
        cloudResourceType: input.cloudResourceType,
        pretaxAmount: new Prisma.Decimal(input.pretaxAmountExact ?? input.pretaxAmount),
        currency: input.currency,
        reason: input.reason,
        rawPayload: (input.rawPayload ?? {}) as Prisma.InputJsonValue,
      },
    });

    return toBillingAnomalyRecord(record);
  }

  async deleteBillingAnomaliesBySyncBatchId(syncBatchId: string): Promise<void> {
    await this.prisma.billingAnomaly.deleteMany({
      where: {
        syncBatchId,
      },
    });
  }

  async listBillingAnomalies(filter: ListBillingAnomaliesFilter = {}): Promise<BillingAnomalyRecord[]> {
    const startAt = filter.startAt
      ? filter.startAt instanceof Date
        ? filter.startAt
        : new Date(filter.startAt)
      : null;
    const endAt = filter.endAt ? (filter.endAt instanceof Date ? filter.endAt : new Date(filter.endAt)) : null;
    const records = await this.prisma.billingAnomaly.findMany({
      where: {
        ...(filter.cloudProvider !== undefined ? { cloudProvider: filter.cloudProvider } : {}),
        ...(filter.cloudAccountUid !== undefined ? { cloudAccountUid: filter.cloudAccountUid } : {}),
        ...(startAt || endAt
          ? {
              billingDate: {
                ...(startAt ? { gte: startAt } : {}),
                ...(endAt
                  ? {
                      lt: new Date(
                        new Date(endAt).setUTCDate(new Date(endAt).getUTCDate() + 1),
                      ),
                    }
                  : {}),
              },
            }
          : {}),
      },
      orderBy: {
        billingDate: 'desc',
      },
    });

    return records.map(toBillingAnomalyRecord);
  }
}
