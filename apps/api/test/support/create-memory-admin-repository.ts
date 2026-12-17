import { expiredSingleDestroyDecision } from '../../src/provisioning/automatic-destroy-policy';
import { rangeDraftSourceDigest } from '../../src/admin/range-draft-change-policy';
import { matchesCreatorFilter } from '../../src/admin/creator-display';
import { isProvisionLaunchJob } from '../../src/admin/provision-job-intent';
import type { RangeDnsVerification } from '../../src/admin/range-dns-types';
import {
  AdminRepository,
  BillingAnomalyRecord,
  BillingLedgerResourceRecord,
  BillingLineItemRecord,
  CloudResourceDriftRecord,
  CloudImageSnapshotRecord,
  CollectImageCatalogItemInput,
  CollectPlatformImageAssetInput,
  CreatePlatformImageTagInput,
  CreateBillingAnomalyInput,
  CreateBillingLedgerResourceInput,
  CreateBillingLineItemInput,
  CreateIdempotentOperationInput,
  CreateOperationConfirmationInput,
  CreatePlatformUserInput,
  CreateSingleInstanceBatchInput,
  ApplyRangeInstanceDraftInput,
  CompleteRangeInstanceDraftApplyInput,
  CreateProvisionJobInput,
  QueueRangeInstanceJobInput,
  ProvisionJobTopologySnapshot,
  RangeInstanceDraftRevisionConflictError,
  CreateProvisionJobStepLogInput,
  CreateRangeInstanceInput,
  CreateRangeTemplateInput,
  CreateRangeTemplateFromInstanceInput,
  SaveRangeInstanceAsTemplateResult,
  ImageCatalogItemRecord,
  IdempotentOperationRecord,
  ListImageCatalogItemsFilter,
  ListImageSnapshotsFilter,
  ListPlatformImageAssetsFilter,
  OperationAuditEventInput,
  OperationAuditEventRecord,
  OperationConfirmationRecord,
  PlatformUserRecord,
  PackedImageArtifactRecord,
  PlatformImageAssetRecord,
  PlatformImageTagRecord,
  ProvisionJobRecord,
  ListPendingProvisionJobsInput,
  ProvisionJobStepLogRecord,
  ReconcileImageSnapshotsInput,
  RangeInstanceRecord,
  RangeTemplateRecord,
  RangeTemplateVersionRecord,
  SaveRangeInstanceDraftInput,
  FindBillingLedgerResourceInput,
  ListBillingAnomaliesFilter,
  ListBillingLineItemsFilter,
  SingleInstanceNetworkProfileRecord,
  SingleInstanceBatchRecord,
  TemplateRevisionConflictError,
  UpsertImageSnapshotsInput,
  UpsertCloudResourceDriftInput,
  UpsertSingleInstanceNetworkProfileInput,
  UpdateBillingLedgerResourceInput,
  RepairBillingLedgerOriginInput,
  UpdateIdempotentOperationInput,
  UpdatePlatformUserInput,
  UpdateProvisionJobInput,
  UpdateProvisionJobStepLogInput,
  UpdateRangeInstanceInput,
} from '../../src/admin/admin.repository';
import { toAccountScopeKey } from '../../src/admin/image-account-scope';
import { getCurrentCloudWorkspaceId, getCurrentCloudWorkspaceScope, runInSystemCloudWorkspaceScope } from '../../src/auth/cloud-workspace-scope';

function workspaceProvider(): 'alibaba_cloud' | 'tencent_cloud' | 'openstack' {
  const scope = getCurrentCloudWorkspaceScope();
  return scope && !('system' in scope) ? scope.provider : 'alibaba_cloud';
}

function visibleInWorkspace(record: { cloudWorkspaceId?: string | null; isPlatformManager?: boolean }) {
  const id = getCurrentCloudWorkspaceId();
  return !id || record.cloudWorkspaceId === id || record.isPlatformManager === true;
}

function workspaceRecords<T extends { cloudWorkspaceId?: string | null }>() {
  const records: T[] = [];
  const visible = () => records.filter(visibleInWorkspace);
  const stamp = (record: T) => {
    const id = getCurrentCloudWorkspaceId();
    if (id && record.cloudWorkspaceId !== undefined && record.cloudWorkspaceId !== null && record.cloudWorkspaceId !== id) {
      throw new Error('Resources cannot move between cloud workspaces');
    }
    if (record.cloudWorkspaceId === undefined) record.cloudWorkspaceId = id ?? 'legacy-unbound';
    return record;
  };
  return new Proxy(records, {
    get(target, property) {
      if (property === 'push' || property === 'unshift') return (...items: T[]) => target[property](...items.map(stamp));
      if (property === 'find' || property === 'filter' || property === 'some' || property === 'every' || property === 'findIndex') {
        return (predicate: (record: T, index: number) => boolean) => {
          if (property === 'every') return target.every((record, index) => !visibleInWorkspace(record) || predicate(record, index));
          return target[property]((record, index) => visibleInWorkspace(record) && predicate(record, index));
        };
      }
      if (['map', 'slice', 'sort', 'reduce', 'forEach', 'values', 'entries', 'keys'].includes(String(property))) {
        return (...args: any[]) => (visible() as any)[property](...args);
      }
      if (property === Symbol.iterator) return () => visible()[Symbol.iterator]();
      if (property === 'splice') return (start: number, count: number, ...items: T[]) => {
        if (getCurrentCloudWorkspaceId() && target.slice(start, start + count).some(record => !visibleInWorkspace(record))) {
          throw new Error('Cannot remove data from another cloud workspace');
        }
        return target.splice(start, count, ...items.map(stamp));
      };
      const value = Reflect.get(target, property);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

function schedulingInstance({ cloudWorkspaceId, id, instanceMode, singleInstanceBatchId, status, lastJobId, ownerUserId, expiresAt }: RangeInstanceRecord) {
  return { cloudWorkspaceId, id, instanceMode, singleInstanceBatchId, status, lastJobId, ownerUserId, expiresAt };
}

export function createMemoryAdminRepository(): AdminRepository {
  const packedImageArtifacts = workspaceRecords<PackedImageArtifactRecord>();
  const packedImageClaims = new Map<string, { token: string; expiresAt: Date }>();
  const platformUsers = workspaceRecords<PlatformUserRecord>();
  const rangeTemplates = workspaceRecords<RangeTemplateRecord>();
  const rangeTemplateVersions = workspaceRecords<RangeTemplateVersionRecord>();
  const singleInstanceBatches = workspaceRecords<SingleInstanceBatchRecord>();
  const rangeInstances = workspaceRecords<RangeInstanceRecord>();
  const provisionJobs = workspaceRecords<ProvisionJobRecord>();
  const provisionJobStepLogs = workspaceRecords<ProvisionJobStepLogRecord>();
  const imageSnapshots = workspaceRecords<CloudImageSnapshotRecord>();
  const imageCatalogItems = workspaceRecords<ImageCatalogItemRecord>();
  const platformImageAssets = workspaceRecords<PlatformImageAssetRecord>();
  const platformImageTags = workspaceRecords<PlatformImageTagRecord>();
  const singleInstanceNetworkProfiles = workspaceRecords<SingleInstanceNetworkProfileRecord>();
  const billingLedgerResources = workspaceRecords<BillingLedgerResourceRecord>();
  const billingLineItems = workspaceRecords<BillingLineItemRecord>();
  const billingAnomalies = workspaceRecords<BillingAnomalyRecord>();
  const cloudResourceDrifts = workspaceRecords<CloudResourceDriftRecord>();
  const operationConfirmations = workspaceRecords<OperationConfirmationRecord>();
  const idempotentOperations = workspaceRecords<IdempotentOperationRecord>();
  const operationAuditEvents = workspaceRecords<OperationAuditEventRecord>();

  let idCounter = 1;
  let templateCopyQueue: Promise<unknown> = Promise.resolve();
  let singleControlQueue: Promise<unknown> = Promise.resolve();
  let singleControlPending = 0;
  const singleBatchProvisionLocks = new Set<string>();

  const nextId = () => `memory-${idCounter++}`;
  const now = () => new Date();
  const clone = <T>(record: T): T => structuredClone(record);
  const cloneIfDefined = <T>(value: T): T => (value == null ? value : structuredClone(value));
  const cloneList = <T extends Record<string, unknown>>(records: T[]): T[] => records.map((record) => clone(record));
  const createJobRecord = (input: CreateProvisionJobInput): ProvisionJobRecord => {
    const record: ProvisionJobRecord = {
      id: nextId(), rangeInstanceId: input.rangeInstanceId, jobType: input.jobType,
      topologySnapshot: cloneIfDefined(input.topologySnapshot ?? null), status: input.status ?? 'pending',
      triggeredBy: input.triggeredBy, startedAt: null, finishedAt: null, retryCount: input.retryCount ?? 0,
      errorSummary: null, createdAt: now(), updatedAt: now(),
      availableAt: clone(input.availableAt ?? now()),
    };
    provisionJobs.unshift(record);
    return record;
  };
  const ownsRangeClaim = (id: string, startedAt: Date) => {
    const job = provisionJobs.find(record => record.id === id && record.status === 'running' && record.startedAt?.getTime() === startedAt.getTime());
    const instance = job && rangeInstances.find(record => record.id === job.rangeInstanceId && record.instanceMode === 'range' && record.lastJobId === id);
    return instance ? { job: job!, instance } : null;
  };

  const assignIfDefined = <T extends Record<string, unknown>, K extends keyof T>(
    target: T,
    key: K,
    value: T[K] | undefined,
  ) => {
    if (value !== undefined) {
      target[key] = value;
    }
  };
  const assignClonedIfDefined = <T extends Record<string, unknown>, K extends keyof T>(
    target: T,
    key: K,
    value: T[K] | undefined,
  ) => {
    if (value !== undefined) {
      target[key] = cloneIfDefined(value);
    }
  };
  const parseDateValue = (value: string | Date) => (value instanceof Date ? new Date(value) : new Date(value));
  const inDateRange = (value: Date, startAt?: string | Date, endAt?: string | Date) => {
    const start = startAt ? parseDateValue(startAt) : null;
    const end = endAt ? parseDateValue(endAt) : null;

    if (start && value < start) {
      return false;
    }

    if (end) {
      const exclusiveEnd = new Date(end);
      exclusiveEnd.setUTCDate(exclusiveEnd.getUTCDate() + 1);

      if (value >= exclusiveEnd) {
        return false;
      }
    }

    return true;
  };

  const matchesImageSnapshotFilter = (
    record: CloudImageSnapshotRecord,
    filter: ListImageSnapshotsFilter,
  ) =>
    (!filter.ids || filter.ids.includes(record.id)) &&
    (filter.provider === undefined || record.provider === filter.provider) &&
    (filter.accountUid === undefined || record.accountUid === filter.accountUid) &&
    (filter.regionId === undefined || record.regionId === filter.regionId) &&
    (filter.scope === undefined || record.scope === filter.scope) &&
    (filter.imageId === undefined || record.imageId === filter.imageId);

  const matchesImageCatalogItemFilter = (
    record: ImageCatalogItemRecord,
    filter: ListImageCatalogItemsFilter,
  ) =>
    (filter.provider === undefined || record.provider === filter.provider) &&
    (filter.scope === undefined || record.scope === filter.scope) &&
    (filter.accountUid === undefined || record.accountUid === filter.accountUid) &&
    (filter.regionId === undefined || record.regionId === filter.regionId) &&
    (filter.enabled === undefined || record.enabled === filter.enabled);

  const matchesPlatformImageAssetFilter = (
    record: PlatformImageAssetRecord,
    filter: ListPlatformImageAssetsFilter,
  ) =>
    (filter.id === undefined || record.id === filter.id) &&
    matchesCreatorFilter(record, filter.creatorUserId) &&
    (filter.provider === undefined || record.provider === filter.provider) &&
    (filter.accountUid === undefined || record.accountUid === filter.accountUid) &&
    (filter.accountScopeKey === undefined || record.accountScopeKey === filter.accountScopeKey) &&
    (filter.regionId === undefined || record.regionId === filter.regionId) &&
    (filter.enabled === undefined || record.enabled === filter.enabled) &&
    (filter.imageId === undefined || record.imageId === filter.imageId) &&
    (filter.sourceSnapshotId === undefined || record.sourceSnapshotId === filter.sourceSnapshotId) &&
    (filter.ownerUserId === undefined || record.ownerUserId === filter.ownerUserId) &&
    (filter.visibility === undefined || record.visibility === filter.visibility) &&
    (!filter.onlyAvailableSourceSnapshots ||
      imageSnapshots.some((snapshot) => snapshot.id === record.sourceSnapshotId && snapshot.isAvailable));

  const findPlatformUserOrThrow = (id: string) => {
    const record = platformUsers.find((user) => user.id === id);

    if (!record) {
      throw new Error(`Platform user not found: ${id}`);
    }

    return record;
  };

  const assertPlatformUserUnique = (
    input: { id?: string; username?: string; loginUsername?: string; cloudWorkspaceId?: string | null; isPlatformManager?: boolean; oidcIssuer?: string | null; oidcSubject?: string | null },
    ignoreId?: string,
  ) => {
    const cloudWorkspaceId = input.isPlatformManager ? null : input.cloudWorkspaceId ?? getCurrentCloudWorkspaceId() ?? 'legacy-unbound';
    if (input.loginUsername && runInSystemCloudWorkspaceScope(() => platformUsers.some(user => user.loginUsername === input.loginUsername && user.id !== ignoreId))) throw new Error('Platform user unique constraint failed: loginUsername');
    if (
      input.id !== undefined &&
      runInSystemCloudWorkspaceScope(() => platformUsers.some((user) => user.id === input.id && user.id !== ignoreId))
    ) {
      throw new Error(`Platform user unique constraint failed: id (${input.id})`);
    }

    if (
      input.username !== undefined &&
      runInSystemCloudWorkspaceScope(() => platformUsers.some((user) => user.username === input.username && user.cloudWorkspaceId === cloudWorkspaceId && user.id !== ignoreId))
    ) {
      throw new Error(`Platform user unique constraint failed: username (${input.username})`);
    }

    if (
      input.oidcIssuer != null &&
      input.oidcSubject != null &&
      runInSystemCloudWorkspaceScope(() => platformUsers.some(
        (user) =>
          user.oidcIssuer === input.oidcIssuer &&
          user.oidcSubject === input.oidcSubject &&
          user.id !== ignoreId,
      ))
    ) {
      throw new Error(`Platform user unique constraint failed: oidc identity (${input.oidcIssuer}, ${input.oidcSubject})`);
    }
  };

  const findPlatformImageAssetOrThrow = (id: string) => {
    const record = platformImageAssets.find((asset) => asset.id === id);

    if (!record) {
      throw new Error(`Platform image asset not found: ${id}`);
    }

    return record;
  };

  const repository: AdminRepository = {
    async guardRangeTemplateRemoval() {}, // This test repository contains no teaching tasks.
    async guardCloudImageRemoval(source, reserve) {
      if (!reserve) return null;
      const cloudWorkspaceId = source.cloudWorkspaceId ?? getCurrentCloudWorkspaceId() ?? 'legacy-unbound';
      const rows = imageSnapshots.filter(row => (row.cloudWorkspaceId ?? 'legacy-unbound') === cloudWorkspaceId
        && row.provider === source.provider && row.accountUid === source.accountUid && row.regionId === source.regionId && row.imageId === source.imageId);
      if (!rows.some(row => row.scope === 'custom')) {
        const sourceRow = {
          ...source, cloudWorkspaceId, id: nextId(), scope: 'custom' as const, sourceImageName: source.imageId,
          status: 'Missing', isAvailable: false, osType: null, platform: null, architecture: null,
          lastSyncedAt: now(), createdAt: now(), updatedAt: now(),
        };
        imageSnapshots.unshift(sourceRow);
        rows.push(sourceRow);
      }
      if (rows.some(({ status }) => status === 'Deleting' || status === 'Deleted')) return null;
      const reservedAt = now();
      const snapshots = rows.map(({ id, status, isAvailable }) => ({ id, status, isAvailable }));
      for (const snapshot of rows) {
        Object.assign(snapshot, { status: 'Deleting', isAvailable: false, updatedAt: reservedAt });
      }
      return { cloudWorkspaceId, reservedAt, snapshots };
    },
    async restoreRejectedCloudImageRemoval(reservation) {
      for (const { id, status, isAvailable } of reservation.snapshots) {
        const row = imageSnapshots.find(snapshot => snapshot.id === id && (snapshot.cloudWorkspaceId ?? 'legacy-unbound') === reservation.cloudWorkspaceId);
        if (row?.status === 'Deleting' && row.updatedAt.getTime() === reservation.reservedAt.getTime()) {
          Object.assign(row, { status, isAvailable, updatedAt: now() });
        }
      }
    },
    async disableCloudImageAssets(source) {
      const cloudWorkspaceId = source.cloudWorkspaceId ?? getCurrentCloudWorkspaceId() ?? 'legacy-unbound';
      for (const asset of platformImageAssets.filter(row => (row.cloudWorkspaceId ?? 'legacy-unbound') === cloudWorkspaceId
        && row.provider === source.provider && row.accountUid === source.accountUid && row.regionId === source.regionId
        && row.imageId === source.imageId && row.enabled)) {
        Object.assign(asset, { enabled: false, updatedAt: now() });
      }
    },
    async completeCloudImageRemoval(source) {
      const cloudWorkspaceId = source.cloudWorkspaceId ?? getCurrentCloudWorkspaceId() ?? 'legacy-unbound';
      for (const row of imageSnapshots.filter(snapshot => (snapshot.cloudWorkspaceId ?? 'legacy-unbound') === cloudWorkspaceId
        && snapshot.provider === source.provider && snapshot.accountUid === source.accountUid
        && snapshot.regionId === source.regionId && snapshot.imageId === source.imageId)) {
        Object.assign(row, { status: 'Deleted', isAvailable: false, lastSyncedAt: now(), updatedAt: now() });
      }
      await this.disableCloudImageAssets(source);
    },
    async createPlatformUser(input: CreatePlatformUserInput) {
      assertPlatformUserUnique({
        id: input.id,
        username: input.username,
        loginUsername: input.loginUsername ?? input.username,
        cloudWorkspaceId: input.cloudWorkspaceId,
        isPlatformManager: input.isPlatformManager,
      });

      const record: PlatformUserRecord = {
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
        createdAt: now(),
        updatedAt: now(),
      };

      platformUsers.unshift(record);

      return clone(record);
    },
    async listPlatformUsers() {
      return cloneList(platformUsers.filter(user => !user.isPlatformManager));
    },
    async listCreatorUsernames(ids) {
      return platformUsers.filter(user => ids.includes(user.id)).map(({ id, username }) => ({ id, username }));
    },
    async getPlatformUserById(id: string) {
      const record = platformUsers.find((user) => user.id === id);

      return record ? clone(record) : null;
    },
    async getPlatformUserByUsername(username: string) {
      const record = platformUsers.find((user) => user.username === username && (!getCurrentCloudWorkspaceId() || !user.isPlatformManager));

      return record ? clone(record) : null;
    },
    async getPlatformUserByOidcIdentity(issuer: string, subject: string) {
      const record = platformUsers.find((user) => user.oidcIssuer === issuer && user.oidcSubject === subject);

      return record ? clone(record) : null;
    },
    async updatePlatformUser(id: string, input: UpdatePlatformUserInput) {
      const record = findPlatformUserOrThrow(id);

      const oidcIssuer = input.oidcIssuer !== undefined ? input.oidcIssuer : record.oidcIssuer;
      const oidcSubject = input.oidcSubject !== undefined ? input.oidcSubject : record.oidcSubject;

      assertPlatformUserUnique(
        {
          username: input.username,
          loginUsername: input.loginUsername,
          cloudWorkspaceId: record.cloudWorkspaceId,
          isPlatformManager: record.isPlatformManager,
          oidcIssuer,
          oidcSubject,
        },
        id,
      );

      Object.assign(record, {
        username: input.username ?? record.username,
        loginUsername: input.loginUsername ?? record.loginUsername,
        selectedCloudWorkspaceId: input.selectedCloudWorkspaceId !== undefined ? input.selectedCloudWorkspaceId : record.selectedCloudWorkspaceId,
        passwordHash: input.passwordHash ?? record.passwordHash,
        oidcIssuer,
        oidcSubject,
        role: input.role ?? record.role,
        status: input.status ?? record.status,
        updatedAt: now(),
      });

      return clone(record);
    },
    async countActiveAdmins() {
      return platformUsers.filter((user) => !user.isPlatformManager && user.role === 'admin' && user.status === 'active').length;
    },
    async createOperationConfirmation(input: CreateOperationConfirmationInput) {
      const record: OperationConfirmationRecord = {
        id: nextId(),
        ...clone(input),
        consumedAt: null,
        createdAt: now(),
      };
      operationConfirmations.unshift(record);
      return clone(record);
    },
    async getOperationConfirmationById(id: string) {
      const record = operationConfirmations.find((item) => item.id === id);
      return record ? clone(record) : null;
    },
    async consumeOperationConfirmation(id: string, consumedAt: Date) {
      const record = operationConfirmations.find((item) => item.id === id);
      if (!record || record.consumedAt || record.expiresAt <= consumedAt) {
        return null;
      }
      record.consumedAt = new Date(consumedAt);
      return clone(record);
    },
    async createIdempotentOperation(input: CreateIdempotentOperationInput) {
      if (idempotentOperations.some((item) => item.actorUserId === input.actorUserId && item.toolName === input.toolName && item.idempotencyKey === input.idempotencyKey)) {
        throw new Error('Idempotent operation unique constraint failed');
      }
      const record: IdempotentOperationRecord = {
        id: nextId(),
        ...clone(input),
        status: 'accepted',
        result: null,
        errorCode: null,
        createdAt: now(),
        updatedAt: now(),
      };
      idempotentOperations.unshift(record);
      return clone(record);
    },
    async getIdempotentOperation(actorUserId: string, toolName: string, idempotencyKey: string) {
      const record = idempotentOperations.find((item) => item.actorUserId === actorUserId && item.toolName === toolName && item.idempotencyKey === idempotencyKey);
      return record ? clone(record) : null;
    },
    async getIdempotentOperationByOperationId(operationId: string) {
      const record = idempotentOperations.find((item) => item.operationId === operationId);
      return record ? clone(record) : null;
    },
    async updateIdempotentOperation(id: string, input: UpdateIdempotentOperationInput) {
      const record = idempotentOperations.find((item) => item.id === id);
      if (!record) {
        throw new Error(`Idempotent operation not found: ${id}`);
      }
      Object.assign(record, clone(input), { updatedAt: now() });
      return clone(record);
    },
    async appendOperationAuditEvent(input: OperationAuditEventInput) {
      const record: OperationAuditEventRecord = {
        id: nextId(),
        operationId: input.operationId,
        requestId: input.requestId,
        actorUserId: input.actorUserId,
        source: input.source,
        oauthClientId: input.oauthClientId ?? null,
        toolName: input.toolName,
        phase: input.phase,
        targetType: input.targetType ?? null,
        targetId: input.targetId ?? null,
        sanitizedInput: cloneIfDefined(input.sanitizedInput ?? null),
        jobId: input.jobId ?? null,
        errorCode: input.errorCode ?? null,
        durationMs: input.durationMs ?? null,
        createdAt: now(),
      };
      operationAuditEvents.unshift(record);
      return clone(record);
    },
    async getDispatchedOperationByJobId(jobId: string) {
      const record = operationAuditEvents.find((item) => item.jobId === jobId && item.phase === 'dispatched');
      return record ? clone(record) : null;
    },
    async listRangeTemplateNames(ids) {
      return rangeTemplates.filter(row => ids.includes(row.id)).map(({ id, name, slug }) => ({ id, name, slug }));
    },
    async listRangeTemplates() {
      return cloneList(rangeTemplates);
    },
    async listRangeTemplateDirectory(filter) {
      return cloneList(rangeTemplates.filter(row => (!filter.id || row.id === filter.id)
        && matchesCreatorFilter(row, filter.creatorUserId)
        && (!filter.published && filter.ownerUserId === undefined || filter.published && row.visibility === 'platform' && row.currentPublishedVersionId
          || filter.ownerUserId !== undefined && row.ownerUserId === filter.ownerUserId)));
    },
    async createRangeTemplate(input: CreateRangeTemplateInput) {
      const draftVersion: RangeTemplateVersionRecord = {
        id: nextId(),
        templateId: '',
        version: input.version,
        status: 'draft',
        modulePathOrRef: input.modulePathOrRef,
        topologySpec: clone(input.topologySpec),
        topologyGraph: cloneIfDefined(input.topologyGraph),
        scenarioTemplateSpec: cloneIfDefined(input.scenarioTemplateSpec),
        compiledProvisionSpec: cloneIfDefined(input.compiledProvisionSpec),
        compiledSpec: cloneIfDefined(input.compiledSpec),
        variableSchema: clone(input.variableSchema ?? {}),
        outputSchema: clone(input.outputSchema ?? {}),
        defaultNetworkPolicy: cloneIfDefined(input.defaultNetworkPolicy ?? null),
        createdAt: now(),
        updatedAt: now(),
      };

      const record: RangeTemplateRecord = {
        id: nextId(),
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
        topologySpec: clone(input.topologySpec),
        topologyGraph: cloneIfDefined(input.topologyGraph),
        scenarioTemplateSpec: cloneIfDefined(input.scenarioTemplateSpec),
        compiledProvisionSpec: cloneIfDefined(input.compiledProvisionSpec),
        compiledSpec: cloneIfDefined(input.compiledSpec),
        variableSchema: clone(input.variableSchema ?? {}),
        outputSchema: clone(input.outputSchema ?? {}),
        defaultNetworkPolicy: cloneIfDefined(input.defaultNetworkPolicy ?? null),
        visibility: input.visibility ?? 'private',
        revision: 1,
        currentDraftVersionId: draftVersion.id,
        currentPublishedVersionId: null,
        currentDraftVersion: null,
        currentPublishedVersion: null,
        versions: [],
        createdAt: now(),
        updatedAt: now(),
      };

      draftVersion.templateId = record.id;
      record.currentDraftVersion = clone(draftVersion);
      record.versions = [clone(draftVersion)];

      rangeTemplateVersions.unshift(draftVersion);
      rangeTemplates.unshift(record);

      return clone(record);
    },
    async createRangeTemplateFromInstance(input: CreateRangeTemplateFromInstanceInput) {
      const run = async () => {
      const toolName = 'range_instance_save_as_template';
      const previous = idempotentOperations.find(value => value.actorUserId === input.actorUserId && value.toolName === toolName && value.idempotencyKey === input.idempotencyKey);
      if (previous) {
        if (previous.argumentsHash !== input.argumentsHash || previous.status !== 'succeeded' || !previous.result) throw new Error('Template copy idempotency key is bound to another request');
        return clone(previous.result) as SaveRangeInstanceAsTemplateResult;
      }
      const source = rangeInstances.find(value => value.id === input.rangeInstanceId);
      if (!source || source.status !== 'running' || source.instanceMode !== 'range' || source.draftRevision !== input.expectedDraftRevision || (!input.isAdmin && source.ownerUserId !== (input.teaching?.learnerId ?? input.actorUserId))
        || !source.draftTopologyGraph || !source.draftTopologySpec || !source.draftScenarioTemplateSpec || !source.draftCompiledProvisionSpec || source.cloudProvider !== input.template.cloudProvider) return null;
      const template = await this.createRangeTemplate(input.template);
      const result: SaveRangeInstanceAsTemplateResult = { id: template.id, templateId: template.id, name: template.name, visibility: 'private', rangeInstanceId: source.id, sourceDraftRevision: input.expectedDraftRevision };
      idempotentOperations.unshift({id: nextId(), actorUserId: input.actorUserId, toolName, idempotencyKey: input.idempotencyKey, argumentsHash: input.argumentsHash,
        operationId: input.operationId, status: 'succeeded', result: clone(result), errorCode: null, createdAt: now(), updatedAt: now() });
      return clone(result);
      };
      const queued = templateCopyQueue.then(run, run);
      templateCopyQueue = queued;
      return queued;
    },
    async getRangeTemplateById(id: string) {
      const record = rangeTemplates.find((template) => template.id === id);

      return record ? clone(record) : null;
    },
    async getRangeTemplateVersionById(id: string) {
      const record = rangeTemplateVersions.find((version) => version.id === id);

      return record ? clone(record) : null;
    },
    async updateRangeTemplateMetadata(id, input) {
      const record = rangeTemplates.find((template) => template.id === id)!;

      if (record.revision !== input.expectedRevision) {
        throw new TemplateRevisionConflictError();
      }

      const changed =
        (input.name !== undefined && input.name !== record.name) ||
        (input.description !== undefined && input.description !== record.description);

      if (changed) {
        assignIfDefined(record, 'name', input.name);
        assignIfDefined(record, 'description', input.description);
        record.revision += 1;
        record.updatedAt = now();
      }

      return clone(record);
    },
    async saveRangeTemplateTopology(id, input) {
      const record = rangeTemplates.find((template) => template.id === id)!;

      if (record.revision !== input.expectedRevision) {
        throw new TemplateRevisionConflictError();
      }

      const draftVersion = rangeTemplateVersions.find((item) => item.id === record.currentDraftVersionId)!;
      const topologyChanged =
        JSON.stringify(draftVersion.topologySpec) !== JSON.stringify(input.topologySpec) ||
        JSON.stringify(draftVersion.topologyGraph) !== JSON.stringify(input.topologyGraph) ||
        JSON.stringify(draftVersion.scenarioTemplateSpec) !== JSON.stringify(input.scenarioTemplateSpec) ||
        JSON.stringify(draftVersion.compiledProvisionSpec) !== JSON.stringify(input.compiledProvisionSpec) ||
        JSON.stringify(draftVersion.compiledSpec) !== JSON.stringify(input.compiledSpec);

      if (topologyChanged) {
        Object.assign(draftVersion, {
          topologySpec: clone(input.topologySpec),
          topologyGraph: clone(input.topologyGraph),
          scenarioTemplateSpec: clone(input.scenarioTemplateSpec),
          compiledProvisionSpec: clone(input.compiledProvisionSpec),
          compiledSpec: clone(input.compiledSpec),
          updatedAt: now(),
        });

        const publishedVersion = record.currentPublishedVersionId
          ? rangeTemplateVersions.find((item) => item.id === record.currentPublishedVersionId) ?? null
          : null;
        if (publishedVersion) {
          publishedVersion.status = 'archived';
          publishedVersion.updatedAt = now();
        }

        Object.assign(record, {
          topologySpec: clone(input.topologySpec),
          topologyGraph: clone(input.topologyGraph),
          scenarioTemplateSpec: clone(input.scenarioTemplateSpec),
          compiledProvisionSpec: clone(input.compiledProvisionSpec),
          compiledSpec: clone(input.compiledSpec),
          visibility: 'private',
          currentPublishedVersionId: null,
          currentPublishedVersion: null,
          currentDraftVersion: clone(draftVersion),
          revision: record.revision + 1,
          updatedAt: now(),
        });
        record.versions = cloneList(rangeTemplateVersions.filter((item) => item.templateId === record.id));
      }

      return clone(record);
    },
    async syncRangeInstanceDraftToTemplate(input) {
      const instance = rangeInstances.find((record) => record.id === input.rangeInstanceId);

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

      const template = rangeTemplates.find((record) => record.id === instance.templateId);

      if (
        !template ||
        template.revision !== input.expectedTemplateRevision ||
        !template.currentDraftVersionId
      ) {
        return null;
      }

      const draftVersion = rangeTemplateVersions.find((item) => item.id === template.currentDraftVersionId);

      if (!draftVersion) {
        return null;
      }

      const topologyChanged =
        JSON.stringify(draftVersion.topologySpec) !== JSON.stringify(input.topology.topologySpec) ||
        JSON.stringify(draftVersion.topologyGraph) !== JSON.stringify(input.topology.topologyGraph) ||
        JSON.stringify(draftVersion.scenarioTemplateSpec) !== JSON.stringify(input.topology.scenarioTemplateSpec) ||
        JSON.stringify(draftVersion.compiledProvisionSpec) !== JSON.stringify(input.topology.compiledProvisionSpec) ||
        JSON.stringify(draftVersion.compiledSpec) !== JSON.stringify(input.topology.compiledSpec);

      if (topologyChanged) {
        Object.assign(draftVersion, {
          topologySpec: clone(input.topology.topologySpec),
          topologyGraph: clone(input.topology.topologyGraph),
          scenarioTemplateSpec: clone(input.topology.scenarioTemplateSpec),
          compiledProvisionSpec: clone(input.topology.compiledProvisionSpec),
          compiledSpec: clone(input.topology.compiledSpec),
          updatedAt: now(),
        });

        Object.assign(template, {
          topologySpec: clone(input.topology.topologySpec),
          topologyGraph: clone(input.topology.topologyGraph),
          scenarioTemplateSpec: clone(input.topology.scenarioTemplateSpec),
          compiledProvisionSpec: clone(input.topology.compiledProvisionSpec),
          compiledSpec: clone(input.topology.compiledSpec),
          currentDraftVersion: clone(draftVersion),
          revision: template.revision + 1,
          updatedAt: now(),
        });
        template.versions = cloneList(rangeTemplateVersions.filter((item) => item.templateId === template.id));
      }

      return clone(template);
    },
    async publishRangeTemplateToPlatform(id, expectedRevision) {
      const record = rangeTemplates.find((template) => template.id === id)!;

      if (record.revision !== expectedRevision) {
        throw new TemplateRevisionConflictError();
      }

      if (record.currentPublishedVersionId && record.visibility === 'platform') {
        return clone(record);
      }

      if (!record.currentPublishedVersionId) {
        const currentDraft = rangeTemplateVersions.find((item) => item.id === record.currentDraftVersionId)!;
        rangeTemplateVersions
          .filter((item) => item.templateId === id && item.status === 'published')
          .forEach((item) => {
            item.status = 'archived';
            item.updatedAt = now();
          });
        currentDraft.status = 'published';
        currentDraft.updatedAt = now();

        const nextDraft: RangeTemplateVersionRecord = {
          ...clone(currentDraft),
          id: nextId(),
          status: 'draft',
          createdAt: now(),
          updatedAt: now(),
        };
        rangeTemplateVersions.unshift(nextDraft);
        Object.assign(record, {
          currentPublishedVersionId: currentDraft.id,
          currentDraftVersionId: nextDraft.id,
          currentPublishedVersion: clone(currentDraft),
          currentDraftVersion: clone(nextDraft),
        });
      }

      record.visibility = 'platform';
      record.revision += 1;
      record.updatedAt = now();
      record.versions = cloneList(rangeTemplateVersions.filter((item) => item.templateId === record.id));
      return clone(record);
    },
    async unshareRangeTemplate(id, expectedRevision) {
      const record = rangeTemplates.find((template) => template.id === id)!;

      if (record.revision !== expectedRevision) {
        throw new TemplateRevisionConflictError();
      }

      if (record.visibility === 'private') {
        return clone(record);
      }

      record.visibility = 'private';
      record.revision += 1;
      record.updatedAt = now();
      return clone(record);
    },
    async deleteRangeTemplate(id: string, expectedRevision?: number) {
      const index = rangeTemplates.findIndex((template) => template.id === id);
      if (expectedRevision !== undefined && (rangeTemplates[index]?.revision !== expectedRevision || rangeTemplates[index]?.visibility !== 'platform')) {
        throw Object.assign(new Error('Template publication changed'), { code: 'P2025' });
      }

      if (index >= 0) {
        rangeTemplates.splice(index, 1);
      }

      for (let i = rangeTemplateVersions.length - 1; i >= 0; i -= 1) {
        if (visibleInWorkspace(rangeTemplateVersions[i]) && rangeTemplateVersions[i].templateId === id) {
          rangeTemplateVersions.splice(i, 1);
        }
      }
    },
    async createSingleInstanceBatch(input: CreateSingleInstanceBatchInput) {
      const timestamp = now();
      const record: SingleInstanceBatchRecord = {
        id: nextId(),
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
        createdAt: timestamp,
        updatedAt: timestamp,
      };

      singleInstanceBatches.unshift(record);

      return clone(record);
    },
    async getSingleInstanceBatchById(id: string) {
      const record = singleInstanceBatches.find((batch) => batch.id === id);

      return record ? clone(record) : null;
    },
    async listSingleInstanceBatchNames(ids) {
      return singleInstanceBatches.filter(batch => ids.includes(batch.id)).map(({id, name}) => ({id, name}));
    },
    async listSingleInstanceBatchesWithInstances() {
      return cloneList(
        singleInstanceBatches.map((batch) => ({
          batch,
          instances: rangeInstances.filter((instance) => instance.singleInstanceBatchId === batch.id),
        })),
      );
    },
    async getSingleInstanceBatchWithInstancesById(id: string) {
      const batch = singleInstanceBatches.find(value => value.id === id);
      return batch ? clone({ batch, instances: rangeInstances.filter(value => value.singleInstanceBatchId === id)
        .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id)) }) : null;
    },
    async listStandaloneSingleInstances() {
      const batchIds = new Set(singleInstanceBatches.map(batch => batch.id));
      return cloneList(rangeInstances.filter(row => row.instanceMode === 'single' && (!row.singleInstanceBatchId || !batchIds.has(row.singleInstanceBatchId))));
    },
    async countCurrentSingleInstances() { return rangeInstances.filter(row => row.instanceMode === 'single' && !['destroyed', 'create_failed'].includes(row.status)).length; },
    async listRangeDirectory(ownerId) {
      return cloneList(rangeInstances.filter(row => row.instanceMode === 'range' && (!ownerId || row.ownerUserId === ownerId)));
    },
    async listRangeInstances(mode) {
      return cloneList(mode ? rangeInstances.filter(row => row.instanceMode === mode) : rangeInstances);
    },
    async listRangeInstanceTeachingContexts() {
      return [];
    },
    async listRangeLaunchReceipts(instanceIds: string[]) {
      const selected = new Set(instanceIds);
      return idempotentOperations.filter(operation => operation.toolName === 'web_range_instance_launch' && operation.status === 'succeeded'
        && typeof operation.result?.id === 'string' && selected.has(operation.result.id)).map(operation => ({
        cloudWorkspaceId: operation.cloudWorkspaceId ?? 'legacy-unbound', actorUserId: operation.actorUserId,
        idempotencyKey: operation.idempotencyKey, rangeInstanceId: operation.result!.id as string,
      }));
    },
    async listProvisioningInstancesByIds(ids: string[]) {
      const selected = new Set(ids);
      return cloneList(rangeInstances.filter(value => selected.has(value.id)).map(schedulingInstance));
    },
    async listExpiredRangeInstances(timestamp: Date) {
      return cloneList(rangeInstances.filter(value => value.expiresAt && value.expiresAt <= timestamp
        && (value.instanceMode === 'single' && ['running', 'creating', 'destroy_failed'].includes(value.status)
          || value.instanceMode === 'range' && ['running', 'destroy_failed'].includes(value.status)))
        .sort((a, b) => a.expiresAt!.getTime() - b.expiresAt!.getTime() || a.id.localeCompare(b.id)).map(schedulingInstance));
    },
    async archiveDestroyedRangeInstancesForDeletedTemplate(template) {
      for (const instance of rangeInstances) {
        if (instance.templateId !== template.id || instance.status !== 'destroyed') {
          continue;
        }

        instance.templateId = null;
        instance.sourceTemplateVersionId = null;
        instance.templateNameSnapshot = template.name;
        instance.templateSlugSnapshot = template.slug;
        instance.templateVersionSnapshot = template.version;
        instance.templateModulePathSnapshot = template.modulePathOrRef;
        instance.updatedAt = now();
      }
    },
    async createRangeInstance(input: CreateRangeInstanceInput, initialJob?: { triggeredBy: string; topologySnapshot: ProvisionJobTopologySnapshot; expectedTemplateRevision?: number }) {
      if (initialJob?.expectedTemplateRevision !== undefined && input.templateId
        && rangeTemplates.find(template => template.id === input.templateId)?.revision !== initialJob.expectedTemplateRevision) {
        throw new TemplateRevisionConflictError();
      }
      const record: RangeInstanceRecord = {
        id: input.id ?? nextId(),
        ...(input.teachingAttemptId ? { teachingAttemptId: input.teachingAttemptId, teachingPaperItemId: input.teachingPaperItemId } : {}),
        name: input.name,
        createdBy: input.createdBy ?? 'admin',
        creatorUserId: input.creatorUserId ?? null,
        ownerUserId: input.ownerUserId ?? null,
        instanceMode: input.instanceMode ?? 'range',
        singleInstanceBatchId: input.singleInstanceBatchId ?? null,
        singleInstanceConfig: cloneIfDefined(input.singleInstanceConfig ?? null),
        templateId: input.templateId ?? null,
        sourceTemplateVersionId: input.sourceTemplateVersionId ?? null,
        templateNameSnapshot: input.templateNameSnapshot ?? null,
        templateSlugSnapshot: input.templateSlugSnapshot ?? null,
        templateVersionSnapshot: input.templateVersionSnapshot ?? null,
        templateModulePathSnapshot: input.templateModulePathSnapshot ?? null,
        runtimeTopologyGraph: cloneIfDefined(input.runtimeTopologyGraph ?? null),
        runtimeScenarioTemplateSpec: cloneIfDefined(input.runtimeScenarioTemplateSpec ?? null),
        runtimeCompiledProvisionSpec: cloneIfDefined(input.runtimeCompiledProvisionSpec ?? null),
        runtimeCredentials: cloneIfDefined(input.runtimeCredentials ?? null),
        draftTopologyGraph: cloneIfDefined(input.draftTopologyGraph ?? null),
        draftTopologySpec: cloneIfDefined(input.draftTopologySpec ?? null),
        draftScenarioTemplateSpec: cloneIfDefined(input.draftScenarioTemplateSpec ?? null),
        draftCompiledProvisionSpec: cloneIfDefined(input.draftCompiledProvisionSpec ?? null),
        draftRevision: input.draftRevision ?? 0,
        draftUpdatedBy: input.draftUpdatedBy ?? null,
        draftUpdatedAt: input.draftUpdatedAt ?? null,
        status: input.status ?? 'draft',
        allocatedCidr: input.allocatedCidr ?? null,
        cloudProvider: input.cloudProvider ?? workspaceProvider(),
        accessEntry: cloneIfDefined(input.accessEntry ?? null),
        resourceSummary: cloneIfDefined(input.resourceSummary ?? null),
        errorSummary: input.errorSummary ?? null,
        expiresAt: input.expiresAt ? new Date(input.expiresAt) : null,
        lastJobId: input.lastJobId ?? null,
        createdAt: now(),
        updatedAt: now(),
      };

      rangeInstances.unshift(record);
      if (initialJob) {
        const job = createJobRecord({ rangeInstanceId: record.id, jobType: 'create', ...initialJob });
        record.lastJobId = job.id;
      }

      return clone(record);
    },
    async getRangeInstanceById(id: string) {
      const record = rangeInstances.find((instance) => instance.id === id);

      return record ? clone(record) : null;
    },
    async saveInstancePowerControl(id, expectedUpdatedAt, control, jobInput) {
      const record = rangeInstances.find(row => row.id === id && row.updatedAt.getTime() === expectedUpdatedAt.getTime());
      if (!record || jobInput && record.status !== 'running') return null;
      if (jobInput && provisionJobs.some(row => row.rangeInstanceId === id && ['pending', 'running'].includes(row.status))) throw new Error('实例存在活动任务');
      const job = jobInput ? createJobRecord(jobInput) : null;
      const updatedControl = job ? { ...control, jobId: job.id, ...(control.schedule?.status === 'queued' ? { schedule: { ...control.schedule, jobId: job.id } } : {}) } : control;
      const instance = await this.updateRangeInstance(id, { powerControl: updatedControl, ...(job ? { lastJobId: job.id } : {}) });
      return { instance, job: job ? clone(job) : null };
    },
    async queueInstanceExpiryJob(id, expectedUpdatedAt, jobInput, effectiveExpiresAt) {
      const record = rangeInstances.find(row => row.id === id && row.status === 'running' && row.updatedAt.getTime() === expectedUpdatedAt.getTime()
        && row.expiresAt && row.expiresAt.getTime() > Date.now() + 5 * 60_000);
      if (!record) return null;
      if (provisionJobs.some(row => row.rangeInstanceId === id && ['pending', 'running'].includes(row.status))) throw new Error('实例存在活动任务');
      const job = createJobRecord(jobInput);
      await this.updateRangeInstance(id, { expiresAt: effectiveExpiresAt, lastJobId: job.id,
        resourceSummary: { ...record.resourceSummary!, expiryChangeJobId: job.id } });
      return clone(job);
    },
    async requeueInstanceExpiryJob(jobId, expectedInstanceUpdatedAt, expectedJobUpdatedAt) {
      const job = provisionJobs.find(row => row.id === jobId && row.jobType === 'change_expiry' && row.status === 'failed'
        && row.updatedAt.getTime() === expectedJobUpdatedAt.getTime());
      const instance = job && rangeInstances.find(row => row.id === job.rangeInstanceId && row.lastJobId === jobId && row.status === 'running'
        && row.updatedAt.getTime() === expectedInstanceUpdatedAt.getTime());
      if (!job || !instance || provisionJobs.some(row => row.rangeInstanceId === instance.id && ['pending', 'running'].includes(row.status))) return false;
      await this.updateProvisionJob(jobId, { status: 'pending', startedAt: null, finishedAt: null, availableAt: now(),
        topologySnapshot: { ...job.topologySnapshot!, expiryObserveOnly: true } });
      return true;
    },
    async listDuePowerSchedules(date) {
      return cloneList(rangeInstances.filter(row => row.powerControl?.schedule?.status === 'scheduled'
        && (row.status !== 'running' || Date.parse(row.powerControl.schedule.at) <= date.getTime())));
    },
    async updateInstancePowerForClaim(id, startedAt, input, jobInput) {
      const job = provisionJobs.find(row => row.id === id && row.status === 'running' && row.startedAt?.getTime() === startedAt.getTime());
      const instance = job && rangeInstances.find(row => row.id === job.rangeInstanceId && row.lastJobId === id && row.status === 'running');
      if (!job || !instance) {
        if (job) Object.assign(job, { status: 'cancelled', finishedAt: now(), errorSummary: '原实例已进入其他操作；旧电源任务未继续执行。' });
        return false;
      }
      Object.assign(job, jobInput, { updatedAt: now() });
      await this.updateRangeInstance(instance.id, input);
      return true;
    },
    async updateRangeInstanceDnsState(id: string, hostKey: string, nativeId: string, expectedClaim: string | null, entry: RangeDnsVerification) {
      const scope = getCurrentCloudWorkspaceScope();
      if (!scope || 'system' in scope) throw new Error('Cloud workspace scope is required');
      if (scope.isReadOnly) throw new Error('Historical cloud workspace is read-only');
      if (!hostKey || !nativeId || entry.instanceId !== nativeId || !entry.claimId) return false;
      const instance = rangeInstances.find((record) => record.id === id && record.cloudWorkspaceId === scope.cloudWorkspaceId);
      const summary = instance?.resourceSummary;
      if (!instance || instance.status !== 'running' || summary?.hostIds?.[hostKey] !== nativeId) return false;
      const states = summary.dnsVerification;
      if (states !== undefined && (!states || typeof states !== 'object' || Array.isArray(states))) return false;
      const present = !!states && Object.prototype.hasOwnProperty.call(states, hostKey);
      if (expectedClaim === null ? present : !present || states![hostKey]?.claimId !== expectedClaim) return false;
      instance.resourceSummary = { ...summary, dnsVerification: { ...states, [hostKey]: clone(entry) } };
      instance.updatedAt = now();
      return true;
    },
    async updateRangeInstance(id: string, input: UpdateRangeInstanceInput) {
      const record = rangeInstances.find((instance) => instance.id === id)!;

      Object.assign(record, {
        name: input.name ?? record.name,
        createdBy: input.createdBy !== undefined ? input.createdBy : record.createdBy,
        ownerUserId: input.ownerUserId !== undefined ? input.ownerUserId : record.ownerUserId,
        instanceMode: input.instanceMode ?? record.instanceMode,
        singleInstanceBatchId:
          input.singleInstanceBatchId !== undefined ? input.singleInstanceBatchId : record.singleInstanceBatchId,
        singleInstanceConfig:
          input.singleInstanceConfig !== undefined
            ? cloneIfDefined(input.singleInstanceConfig)
            : record.singleInstanceConfig,
        sourceTemplateVersionId:
          input.sourceTemplateVersionId !== undefined ? input.sourceTemplateVersionId : record.sourceTemplateVersionId,
        runtimeTopologyGraph:
          input.runtimeTopologyGraph !== undefined ? cloneIfDefined(input.runtimeTopologyGraph) : record.runtimeTopologyGraph,
        runtimeScenarioTemplateSpec:
          input.runtimeScenarioTemplateSpec !== undefined
            ? cloneIfDefined(input.runtimeScenarioTemplateSpec)
            : record.runtimeScenarioTemplateSpec,
        runtimeCompiledProvisionSpec:
          input.runtimeCompiledProvisionSpec !== undefined
            ? cloneIfDefined(input.runtimeCompiledProvisionSpec)
            : record.runtimeCompiledProvisionSpec,
        runtimeCredentials:
          input.runtimeCredentials !== undefined ? cloneIfDefined(input.runtimeCredentials) : record.runtimeCredentials,
        draftTopologyGraph:
          input.draftTopologyGraph !== undefined ? cloneIfDefined(input.draftTopologyGraph) : record.draftTopologyGraph,
        draftTopologySpec:
          input.draftTopologySpec !== undefined ? cloneIfDefined(input.draftTopologySpec) : record.draftTopologySpec,
        draftScenarioTemplateSpec:
          input.draftScenarioTemplateSpec !== undefined
            ? cloneIfDefined(input.draftScenarioTemplateSpec)
            : record.draftScenarioTemplateSpec,
        draftCompiledProvisionSpec:
          input.draftCompiledProvisionSpec !== undefined
            ? cloneIfDefined(input.draftCompiledProvisionSpec)
            : record.draftCompiledProvisionSpec,
        draftRevision: input.draftRevision !== undefined ? input.draftRevision : record.draftRevision,
        draftUpdatedBy: input.draftUpdatedBy !== undefined ? input.draftUpdatedBy : record.draftUpdatedBy,
        draftUpdatedAt: input.draftUpdatedAt !== undefined ? input.draftUpdatedAt : record.draftUpdatedAt,
        status: input.status ?? record.status,
        allocatedCidr: input.allocatedCidr !== undefined ? input.allocatedCidr : record.allocatedCidr,
        accessEntry: input.accessEntry !== undefined ? cloneIfDefined(input.accessEntry) : record.accessEntry,
        resourceSummary: input.resourceSummary !== undefined ? cloneIfDefined(input.resourceSummary) : record.resourceSummary,
        powerControl: input.powerControl !== undefined ? cloneIfDefined(input.powerControl) : record.powerControl,
        errorSummary: input.errorSummary !== undefined ? input.errorSummary : record.errorSummary,
        expiresAt: input.expiresAt !== undefined ? input.expiresAt : record.expiresAt,
        lastJobId: input.lastJobId !== undefined ? input.lastJobId : record.lastJobId,
        updatedAt: now(),
      });

      return clone(record);
    },
    async saveRangeInstanceDraft(id: string, expectedDraftRevision: number, input: SaveRangeInstanceDraftInput) {
      const record = rangeInstances.find((instance) => instance.id === id);

      if (
        !record ||
        record.status !== 'running' ||
        (record.draftRevision ?? 0) !== expectedDraftRevision
      ) {
        return null;
      }

      Object.assign(record, {
        draftTopologyGraph: cloneIfDefined(input.draftTopologyGraph),
        draftTopologySpec: cloneIfDefined(input.draftTopologySpec),
        draftScenarioTemplateSpec: cloneIfDefined(input.draftScenarioTemplateSpec),
        draftCompiledProvisionSpec: cloneIfDefined(input.draftCompiledProvisionSpec),
        draftUpdatedBy: input.draftUpdatedBy,
        draftUpdatedAt: input.draftUpdatedAt,
        draftRevision: (record.draftRevision ?? 0) + 1,
        updatedAt: now(),
      });

      return clone(record);
    },
    async discardRangeInstanceDraft(id: string, expectedDraftRevision: number) {
      const record = rangeInstances.find((instance) => instance.id === id);

      if (
        !record ||
        record.status !== 'running' ||
        (record.draftRevision ?? 0) !== expectedDraftRevision
      ) {
        return null;
      }

      Object.assign(record, {
        draftTopologyGraph: null,
        draftTopologySpec: null,
        draftScenarioTemplateSpec: null,
        draftCompiledProvisionSpec: null,
        draftUpdatedBy: null,
        draftUpdatedAt: null,
        draftRevision: (record.draftRevision ?? 0) + 1,
        updatedAt: now(),
      });

      return clone(record);
    },
    async applyRangeInstanceDraft(input: ApplyRangeInstanceDraftInput) {
      const instance = rangeInstances.find((record) => record.id === input.rangeInstanceId);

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

      if (
        provisionJobs.some(
          (job) =>
            job.rangeInstanceId === input.rangeInstanceId &&
            (job.status === 'pending' || job.status === 'running'),
        )
      ) {
        return null;
      }

      if (rangeDraftSourceDigest(instance, input.triggeredBy, instance.cloudWorkspaceId ?? 'legacy-unbound') !== input.expectedSourceDigest) return null;
      const preview = operationConfirmations.find(value => value.id === input.previewToken);
      if (!preview || preview.cloudWorkspaceId !== instance.cloudWorkspaceId || preview.actorUserId !== input.triggeredBy || preview.toolName !== 'range_instance_topology_preview'
        || preview.argumentsHash !== input.expectedSourceDigest || preview.consumedAt || preview.expiresAt.getTime() <= Date.now()) return null;
      preview.consumedAt = now();
      const job: ProvisionJobRecord = {
        id: nextId(),
        rangeInstanceId: input.rangeInstanceId,
        jobType: 'update',
        topologySnapshot: clone(input.topologySnapshot),
        status: 'pending',
        triggeredBy: input.triggeredBy,
        startedAt: null,
        finishedAt: null,
        retryCount: 0,
        errorSummary: null,
        createdAt: now(),
        updatedAt: now(),
      };

      provisionJobs.unshift(job);
      instance.lastJobId = job.id;
      instance.errorSummary = null;
      instance.updatedAt = now();

      return clone(job);
    },
    async completeRangeInstanceDraftApply(id: string, input: CompleteRangeInstanceDraftApplyInput) {
      if (input.provisionJobId && input.claimStartedAt && !ownsRangeClaim(input.provisionJobId, input.claimStartedAt)) {
        throw new RangeInstanceDraftRevisionConflictError();
      }
      const instance = rangeInstances.find((record) => record.id === id)!;
      const shouldClearDraft = instance.draftRevision === input.expectedDraftRevision;

      Object.assign(instance, {
        runtimeTopologyGraph: clone(input.runtimeTopologyGraph),
        runtimeScenarioTemplateSpec: clone(input.runtimeScenarioTemplateSpec),
        runtimeCompiledProvisionSpec: clone(input.runtimeCompiledProvisionSpec),
        ...(input.runtimeCredentials !== undefined ? { runtimeCredentials: clone(input.runtimeCredentials) } : {}),
        accessEntry: cloneIfDefined(input.accessEntry ?? null),
        resourceSummary: cloneIfDefined(input.resourceSummary ?? null),
        errorSummary: input.errorSummary ?? null,
        ...(shouldClearDraft
          ? {
              draftTopologyGraph: null,
              draftTopologySpec: null,
              draftScenarioTemplateSpec: null,
              draftCompiledProvisionSpec: null,
              draftUpdatedBy: null,
              draftUpdatedAt: null,
              draftRevision: (instance.draftRevision ?? 0) + 1,
            }
          : {}),
        updatedAt: now(),
      });

      return clone(instance);
    },
    async listInstancePowerHistory(instanceIds) {
      return cloneList(provisionJobs.filter(job => instanceIds.includes(job.rangeInstanceId) && ['economical_stop', 'resume'].includes(job.jobType))
        .sort((a, b) => +b.createdAt - +a.createdAt || b.id.localeCompare(a.id)).slice(0, 100).map(job => ({ ...job,
          stepLogs: provisionJobStepLogs.filter(step => step.jobId === job.id && step.stepName.startsWith('power_'))
            .sort((a, b) => +a.createdAt - +b.createdAt || a.id.localeCompare(b.id)),
        })));
    },
    async listInstanceExpiryJobs(instanceIds, filter = {}) {
      const jobs = provisionJobs.filter(job => instanceIds.includes(job.rangeInstanceId) && job.jobType === 'change_expiry'
        && (!filter.status || job.status === filter.status) && (filter.delegatedActorId === undefined
          || job.triggeredBy === filter.delegatedActorId && job.topologySnapshot?.expiryPlan?.workspaceTiming === 'expiry'));
      return cloneList(jobs.sort((a, b) => +b.createdAt - +a.createdAt || b.id.localeCompare(a.id)).slice(0, filter.take));
    },
    async hasActiveProvisionJob(instanceId) {
      return provisionJobs.some(job => job.rangeInstanceId === instanceId && ['pending', 'running'].includes(job.status));
    },
    async hasActiveImagePacking(instanceId) {
      return packedImageArtifacts.some(pack => pack.sourceRangeInstanceId === instanceId && ['pending', 'creating', 'deleting'].includes(pack.status));
    },
    async listHistoryJobTimeline(mode, selectedIds, owner) {
      const selected = new Set(selectedIds);
      const ids = new Set(rangeInstances.filter(row => selected.has(row.id) && row.instanceMode === mode && ['destroyed', 'create_failed'].includes(row.status)
        && (!owner || ((row.ownerUserId === owner.id || (owner.legacy || !row.ownerUserId) && row.createdBy === owner.id)
          && (mode === 'single' || !row.teachingAttemptId && !row.teachingPaperItemId)))).map(row => row.id));
      return cloneList(provisionJobs.filter(job => ids.has(job.rangeInstanceId)).map(({ id, rangeInstanceId, jobType, status,
        startedAt, finishedAt, createdAt, updatedAt, triggeredBy }) => ({ id, rangeInstanceId, jobType, status, startedAt, finishedAt, createdAt, updatedAt, triggeredBy })));
    },
    async listProvisionJobs(rangeInstanceId?: string) {
      return cloneList(rangeInstanceId ? provisionJobs.filter(job => job.rangeInstanceId === rangeInstanceId) : provisionJobs);
    },
    async listPendingProvisionJobs(input: ListPendingProvisionJobsInput = {}) {
      const limit = input.limit ?? 100;
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000) throw new RangeError('Pending job page size must be between 1 and 1000');
      const timestamp = input.now ?? now();
      const instanceIds = input.instanceMode && new Set(rangeInstances.filter(instance => instance.instanceMode === input.instanceMode).map(instance => instance.id));
      return cloneList(provisionJobs.filter(value => value.status === 'pending' && (value.availableAt ?? value.createdAt) <= timestamp
        && (!instanceIds || instanceIds.has(value.rangeInstanceId)) && (!input.after
        || value.createdAt > input.after.createdAt || value.createdAt.getTime() === input.after.createdAt.getTime() && value.id > input.after.id))
        .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id)).slice(0, limit)
        .map(({ cloudWorkspaceId, id, rangeInstanceId, jobType, status, createdAt }) => ({ cloudWorkspaceId, id, rangeInstanceId, jobType, status, createdAt })));
    },
    async createProvisionJob(input: CreateProvisionJobInput) {
      return clone(createJobRecord(input));
    },
    async queueRangeInstanceJob(input: QueueRangeInstanceJobInput) {
      const operation = input.intakeOperation;
      if (operation) {
        const previous = idempotentOperations.find(row => row.actorUserId === operation.actorUserId
          && row.toolName === operation.toolName && row.idempotencyKey === operation.idempotencyKey);
        if (previous) {
          if (previous.argumentsHash !== operation.argumentsHash || previous.cloudWorkspaceId !== operation.cloudWorkspaceId) throw new Error('Operation key is bound to another request');
          return typeof previous.result?.id === 'string'
            ? cloneIfDefined(provisionJobs.find(job => job.id === previous.result!.id) ?? null) : null;
        }
      }
      const instance = rangeInstances.find(record => record.id === input.rangeInstanceId && record.instanceMode === 'range'
        && record.status === input.expectedStatus && record.ownerUserId === input.expectedOwnerUserId
        && (!input.expectedUpdatedAt || record.updatedAt.getTime() === input.expectedUpdatedAt.getTime()));
      if (!instance || provisionJobs.some(job => job.rangeInstanceId === input.rangeInstanceId && ['pending', 'running'].includes(job.status))) return null;
      const job = createJobRecord(input);
      Object.assign(instance, { status: input.nextStatus, lastJobId: job.id, errorSummary: null, updatedAt: now(),
        ...(input.allocatedCidr !== undefined ? { allocatedCidr: input.allocatedCidr } : {}),
      });
      if (operation) idempotentOperations.unshift({ ...clone(operation), id: nextId(), status: 'succeeded', result: { id: job.id },
        errorCode: null, createdAt: now(), updatedAt: now() });
      return clone(job);
    },
    async rejectRangeInstanceIntake(operation, errorCode) {
      const previous = idempotentOperations.find(row => row.actorUserId === operation.actorUserId
        && row.toolName === operation.toolName && row.idempotencyKey === operation.idempotencyKey);
      if (previous) {
        if (previous.argumentsHash !== operation.argumentsHash || previous.cloudWorkspaceId !== operation.cloudWorkspaceId) throw new Error('Operation key is bound to another request');
        return clone(previous);
      }
      const rejected: IdempotentOperationRecord = { ...clone(operation), id: nextId(), status: 'failed', result: null,
        errorCode, createdAt: now(), updatedAt: now() };
      idempotentOperations.unshift(rejected);
      return clone(rejected);
    },
    async queueExpiredSingleInstanceDestroy(input) {
      if (singleControlPending) return null;
      return this.withSingleInstanceControlLock(async () => {
        const instance = rangeInstances.find(record => record.id === input.rangeInstanceId);
        if (!instance) return null;
        const previous = provisionJobs.find(job => job.id === instance.lastJobId) ?? null;
        const decision = expiredSingleDestroyDecision(instance, previous, input.now);
        if (!decision || provisionJobs.some(job => job.rangeInstanceId === instance.id && ['pending', 'running'].includes(job.status)
          && job.id !== decision.supersedeJobId)) return null;
        // No await between the first mutation and the complete new intake state.
        const job = createJobRecord({ rangeInstanceId: instance.id, jobType: 'destroy',
          triggeredBy: 'system:auto-expire', retryCount: decision.retryCount });
        if (decision.supersedeJobId && previous) Object.assign(previous, { status: 'failed', finishedAt: input.now,
          errorSummary: 'Expired before access refresh completed', updatedAt: now() });
        Object.assign(instance, { status: 'pending_destroy', lastJobId: job.id, updatedAt: now() });
        return clone(job);
      });
    },
    async claimNodeResetIntent(job, target) {
      const current = await this.getProvisionJobById(job.id), instance = await this.getRangeInstanceById(job.rangeInstanceId);
      if (!job.startedAt || current?.status !== 'running' || current.startedAt?.getTime() !== job.startedAt.getTime() || instance?.lastJobId !== job.id
        || instance.resourceSummary?.hostIds?.[target.nodeId] !== target.instanceId || (await this.listProvisionJobStepLogs(job.id)).some(s => s.stepName === 'node_reset_reinit_intent')) return false;
      await this.createProvisionJobStepLog({ jobId: job.id, stepName: 'node_reset_reinit_intent', status: 'succeeded', message: '已记录请求', startedAt: now(), finishedAt: now() });
      return true;
    },
    async claimRangeProvisionJob(id: string, startedAt: Date) {
      const job = provisionJobs.find(record => record.id === id && record.status === 'pending');
      const instance = job && rangeInstances.find(record => record.id === job.rangeInstanceId && record.instanceMode === 'range');
      if (!job || !instance) return null;
      if (instance.lastJobId && instance.lastJobId !== id) {
        Object.assign(job, { status: 'cancelled', finishedAt: startedAt, errorSummary: 'Superseded by the current range operation' });
        return null;
      }
      if (['update','reset'].includes(job.jobType) && instance.status !== 'running'
        || (job.jobType === 'create' || job.topologySnapshot?.operation === 'create')
          && ['pending_destroy', 'destroying', 'destroy_failed', 'destroyed'].includes(instance.status)) {
        Object.assign(job, { status: 'cancelled', finishedAt: startedAt, errorSummary: 'Range operation is incompatible with the current instance state' });
        return null;
      }
      if (instance.lastJobId === id) {
        provisionJobs.filter(other => other.rangeInstanceId === instance.id && other.id !== id && other.status === 'pending')
          .forEach(other => Object.assign(other, { status: 'cancelled', finishedAt: startedAt, errorSummary: 'Superseded by the current range operation' }));
      }
      if (provisionJobs.some(other => other.rangeInstanceId === instance.id && other.id !== id && ['pending', 'running'].includes(other.status))) return null;
      Object.assign(job, { status: 'running', startedAt, finishedAt: null, errorSummary: null, updatedAt: now() });
      instance.lastJobId = id;
      return clone(job);
    },
    async heartbeatRangeProvisionJob(id: string, startedAt: Date, heartbeatAt: Date) {
      const owned = ownsRangeClaim(id, startedAt);
      if (!owned) return false;
      owned.job.updatedAt = heartbeatAt;
      return true;
    },
    async updateRangeInstanceForProvisionJob(id: string, startedAt: Date, input: UpdateRangeInstanceInput) {
      const owned = ownsRangeClaim(id, startedAt);
      if (!owned) return null;
      return this.updateRangeInstance(owned.instance.id, input);
    },
    async updateRangeProvisionJob(id: string, startedAt: Date, input: UpdateProvisionJobInput) {
      const owned = ownsRangeClaim(id, startedAt);
      if (!owned) return false;
      Object.assign(owned.job, input, { updatedAt: now() });
      return true;
    },
    async getProvisionJobById(id: string) {
      const record = provisionJobs.find((job) => job.id === id);

      return record ? clone(record) : null;
    },
    async claimProvisionJob(id: string, startedAt: Date) {
      const record = provisionJobs.find((job) => job.id === id && job.status === 'pending');

      if (!record) {
        return null;
      }

      Object.assign(record, {
        status: 'running',
        startedAt,
        finishedAt: null,
        errorSummary: null,
        updatedAt: now(),
      });

      return clone(record);
    },
    async heartbeatProvisionJob(id: string, startedAt: Date, heartbeatAt: Date) {
      const record = provisionJobs.find((job) =>
        job.id === id && job.status === 'running' && job.startedAt?.getTime() === startedAt.getTime(),
      );

      if (!record) {
        return false;
      }

      record.updatedAt = heartbeatAt;
      return true;
    },
    async requeueInterruptedProvisionJobs(staleBefore: Date) {
      const interruptedJobs = provisionJobs.filter(
        (job) => job.status === 'running' && job.updatedAt <= staleBefore,
      );

      for (const job of interruptedJobs) {
        Object.assign(job, {
          status: 'pending',
          startedAt: null,
          finishedAt: null,
          errorSummary: null,
          retryCount: job.retryCount + 1,
          updatedAt: now(),
        });
      }

      return interruptedJobs.length;
    },
    async updateProvisionJob(id: string, input: UpdateProvisionJobInput) {
      const record = provisionJobs.find((job) => job.id === id)!;

      Object.assign(record, {
        status: input.status ?? record.status,
        startedAt: input.startedAt !== undefined ? input.startedAt : record.startedAt,
        finishedAt: input.finishedAt !== undefined ? input.finishedAt : record.finishedAt,
        retryCount: input.retryCount ?? record.retryCount,
        errorSummary: input.errorSummary !== undefined ? input.errorSummary : record.errorSummary,
        updatedAt: now(),
      });

      return clone(record);
    },
    async listProvisionJobStepLogs(jobId: string) {
      return cloneList(provisionJobStepLogs.filter((stepLog) => stepLog.jobId === jobId));
    },
    async createProvisionJobStepLog(input: CreateProvisionJobStepLogInput) {
      const record: ProvisionJobStepLogRecord = {
        id: nextId(),
        jobId: input.jobId,
        stepName: input.stepName,
        status: input.status ?? 'pending',
        message: input.message ?? null,
        stdoutExcerpt: input.stdoutExcerpt ?? null,
        stderrExcerpt: input.stderrExcerpt ?? null,
        startedAt: input.startedAt ?? null,
        finishedAt: input.finishedAt ?? null,
        createdAt: now(),
        updatedAt: now(),
      };

      provisionJobStepLogs.push(record);

      return clone(record);
    },
    async updateProvisionJobStepLog(id: string, input: UpdateProvisionJobStepLogInput) {
      const record = provisionJobStepLogs.find((stepLog) => stepLog.id === id)!;

      Object.assign(record, {
        status: input.status ?? record.status,
        message: input.message !== undefined ? input.message : record.message,
        stdoutExcerpt: input.stdoutExcerpt !== undefined ? input.stdoutExcerpt : record.stdoutExcerpt,
        stderrExcerpt: input.stderrExcerpt !== undefined ? input.stderrExcerpt : record.stderrExcerpt,
        startedAt: input.startedAt !== undefined ? input.startedAt : record.startedAt,
        finishedAt: input.finishedAt !== undefined ? input.finishedAt : record.finishedAt,
        updatedAt: now(),
      });

      return clone(record);
    },
    async upsertCloudResourceDrift(input: UpsertCloudResourceDriftInput) {
      const cloudProvider = input.cloudProvider ?? workspaceProvider();
      const existing = cloudResourceDrifts.find(
        (record) =>
          record.cloudProvider === cloudProvider &&
          record.regionId === input.regionId &&
          record.cloudResourceType === input.cloudResourceType &&
          record.cloudResourceId === input.cloudResourceId,
      );

      if (existing) {
        Object.assign(existing, {
          rangeInstanceId: input.rangeInstanceId ?? null,
          severity: input.severity,
          reason: input.reason,
          tagsSnapshot: clone(input.tagsSnapshot ?? {}),
          lastSeenAt: new Date(input.observedAt),
          resolvedAt: null,
          updatedAt: now(),
        });
        return clone(existing);
      }

      const record: CloudResourceDriftRecord = {
        id: nextId(),
        cloudProvider,
        regionId: input.regionId,
        cloudResourceType: input.cloudResourceType,
        cloudResourceId: input.cloudResourceId,
        rangeInstanceId: input.rangeInstanceId ?? null,
        severity: input.severity,
        reason: input.reason,
        tagsSnapshot: clone(input.tagsSnapshot ?? {}),
        firstSeenAt: new Date(input.observedAt),
        lastSeenAt: new Date(input.observedAt),
        resolvedAt: null,
        createdAt: now(),
        updatedAt: now(),
      };
      cloudResourceDrifts.unshift(record);
      return clone(record);
    },
    async resolveCloudResourceDrift(input) {
      const cloudProvider = input.cloudProvider ?? workspaceProvider();
      const record = cloudResourceDrifts.find(
        (item) =>
          item.cloudProvider === cloudProvider &&
          item.regionId === input.regionId &&
          item.cloudResourceType === input.cloudResourceType &&
          item.cloudResourceId === input.cloudResourceId &&
          item.resolvedAt === null,
      );

      if (record) {
        record.resolvedAt = new Date(input.resolvedAt);
        record.updatedAt = now();
      }
    },
    async listImageSnapshots(filter: ListImageSnapshotsFilter) {
      return cloneList(
        imageSnapshots
          .filter((record) => matchesImageSnapshotFilter(record, filter))
          .sort((left, right) => right.createdAt.getTime() - left.createdAt.getTime()),
      );
    },
    async getImageSnapshotById(id: string) {
      const record = imageSnapshots.find((snapshot) => snapshot.id === id);

      return record ? clone(record) : null;
    },
    async upsertImageSnapshots(input: UpsertImageSnapshotsInput) {
      for (const snapshot of input.snapshots) {
        const existing = imageSnapshots.find(
          (record) =>
            record.provider === input.provider &&
            toAccountScopeKey(record.accountUid) === toAccountScopeKey(input.accountUid) &&
            record.regionId === input.regionId &&
            record.scope === input.scope &&
            record.imageId === snapshot.imageId,
        );

        if (existing) {
          if (['Deleting', 'Deleted'].includes(existing.status ?? '') && !['Deleting', 'Deleted'].includes(snapshot.status ?? '')) continue;
          Object.assign(existing, {
            ...(snapshot.minimumSystemDiskSize !== undefined ? { minimumSystemDiskSize: snapshot.minimumSystemDiskSize } : {}),
            sourceImageName: snapshot.sourceImageName,
            osType: snapshot.osType ?? null,
            platform: snapshot.platform ?? null,
            architecture: snapshot.architecture ?? null,
            status: snapshot.status ?? null,
            isAvailable: snapshot.isAvailable ?? true,
            lastSyncedAt: snapshot.lastSyncedAt,
            updatedAt: now(),
          });
          continue;
        }

        imageSnapshots.unshift({
          minimumSystemDiskSize: snapshot.minimumSystemDiskSize ?? null,
          id: nextId(),
          provider: input.provider,
          accountUid: input.accountUid,
          regionId: input.regionId,
          scope: input.scope,
          imageId: snapshot.imageId,
          sourceImageName: snapshot.sourceImageName,
          osType: snapshot.osType ?? null,
          platform: snapshot.platform ?? null,
          architecture: snapshot.architecture ?? null,
          status: snapshot.status ?? null,
          isAvailable: snapshot.isAvailable ?? true,
          lastSyncedAt: snapshot.lastSyncedAt,
          createdAt: now(),
          updatedAt: now(),
        });
      }
      for (const asset of platformImageAssets.filter(item => !item.sourceSnapshotId && item.provider === input.provider && item.accountUid === input.accountUid && item.regionId === input.regionId)) {
        const source = imageSnapshots.find(item => item.provider === input.provider && item.accountUid === input.accountUid && item.regionId === input.regionId && item.scope === input.scope && item.imageId === asset.imageId);
        if (source) { asset.sourceSnapshotId = source.id; asset.sourceScope = source.scope; }
      }
    },
    async reconcileImageSnapshots(input: ReconcileImageSnapshotsInput) {
      await this.upsertImageSnapshots(input);

      const imageIds = new Set(input.snapshots.map((snapshot) => snapshot.imageId));

      for (let index = imageSnapshots.length - 1; index >= 0; index -= 1) {
        const record = imageSnapshots[index];
        if (!visibleInWorkspace(record)) continue;

        if (
          record.provider === input.provider &&
          toAccountScopeKey(record.accountUid) === toAccountScopeKey(input.accountUid) &&
          record.regionId === input.regionId &&
          record.scope === input.scope &&
          !imageIds.has(record.imageId)
        ) {
          if (!['Deleting', 'Deleted'].includes(record.status ?? '')) record.status = 'Missing';
          record.isAvailable = false;
          record.updatedAt = now();
          for (const asset of platformImageAssets) {
            if (asset.sourceSnapshotId === record.id) { asset.enabled = false; asset.updatedAt = now(); }
          }
        }
      }
    },
    async listImageCatalogItems(filter: ListImageCatalogItemsFilter = {}) {
      return cloneList(
        imageCatalogItems
          .filter((record) => matchesImageCatalogItemFilter(record, filter))
          .sort((left, right) => right.createdAt.getTime() - left.createdAt.getTime()),
      );
    },
    async collectImageCatalogItem(input: CollectImageCatalogItemInput) {
      const existing = imageCatalogItems.find(
        (record) =>
          record.provider === input.provider &&
          toAccountScopeKey(record.accountUid) === toAccountScopeKey(input.accountUid) &&
          record.regionId === input.regionId &&
          record.scope === input.scope &&
          record.imageId === input.imageId,
      );

      if (existing) {
        Object.assign(existing, {
          displayName: input.displayName,
          accountUid: input.accountUid,
          enabled: input.enabled ?? true,
          sourceSnapshotId: input.sourceSnapshotId ?? null,
          updatedAt: now(),
        });

        return clone(existing);
      }

      const record: ImageCatalogItemRecord = {
        id: nextId(),
        displayName: input.displayName,
        imageId: input.imageId,
        provider: input.provider,
        scope: input.scope,
        accountUid: input.accountUid,
        regionId: input.regionId,
        enabled: input.enabled ?? true,
        sourceSnapshotId: input.sourceSnapshotId ?? null,
        createdAt: now(),
        updatedAt: now(),
      };

      imageCatalogItems.unshift(record);

      return clone(record);
    },
    async listPlatformImageTags() {
      return cloneList(platformImageTags.slice().sort((left, right) => left.name.localeCompare(right.name)));
    },
    async listPlatformImageTagsByIds(ids: string[]) {
      const requestedIds = new Set(ids);
      return cloneList(platformImageTags.filter((tag) => requestedIds.has(tag.id)));
    },
    async createPlatformImageTag(input: CreatePlatformImageTagInput) {
      if (platformImageTags.some((tag) => tag.normalizedName === input.normalizedName)) {
        throw new Error(`Platform image tag unique constraint failed: normalizedName (${input.normalizedName})`);
      }

      const record: PlatformImageTagRecord = {
        id: nextId(),
        name: input.name,
        normalizedName: input.normalizedName,
        createdByUserId: input.createdByUserId,
        createdAt: now(),
        updatedAt: now(),
      };
      platformImageTags.push(record);

      return clone(record);
    },
    async deletePlatformImageTag(id: string) {
      const index = platformImageTags.findIndex((tag) => tag.id === id);
      if (index < 0) return false;
      platformImageTags.splice(index, 1);
      for (const asset of platformImageAssets) asset.tags = asset.tags.filter((tag) => tag.id !== id);
      return true;
    },
    async listPlatformImageAssets(filter: ListPlatformImageAssetsFilter = {}) {
      return cloneList(
        platformImageAssets
          .filter((record) => matchesPlatformImageAssetFilter(record, filter))
          .sort((left, right) => right.createdAt.getTime() - left.createdAt.getTime()),
      );
    },
    async getPlatformImageAssetById(id: string) {
      const record = platformImageAssets.find((asset) => asset.id === id);

      return record ? clone(record) : null;
    },
    async collectPlatformImageAsset(input: CollectPlatformImageAssetInput) {
      const snapshot = imageSnapshots.find((record) => record.id === input.snapshotId);

      if (!snapshot) {
        throw new Error(`Platform image asset source snapshot not found: ${input.snapshotId}`);
      }

      const accountScopeKey = toAccountScopeKey(snapshot.accountUid);
      const existing = platformImageAssets.find(
        (record) =>
          record.provider === snapshot.provider &&
          record.accountScopeKey === accountScopeKey &&
          record.regionId === snapshot.regionId &&
          record.imageId === snapshot.imageId,
      );

      if (existing) {
        if (input.preserveExisting) return clone(existing);
        Object.assign(existing, {
          displayName: input.displayName,
          defaultHostName: input.defaultHostName ?? null,
          defaultPassword: input.defaultPassword ?? null,
          description: input.description ?? null,
          enabled: true,
          sourceScope: snapshot.scope,
          sourceSnapshotId: snapshot.id,
          accountUid: snapshot.accountUid,
          accountScopeKey,
          ownerUserId: input.ownerUserId !== undefined ? input.ownerUserId : existing.ownerUserId,
          visibility: input.visibility ?? existing.visibility,
          updatedAt: now(),
        });

        return clone(existing);
      }

      const record: PlatformImageAssetRecord = {
        id: nextId(),
        provider: snapshot.provider,
        accountUid: snapshot.accountUid,
        accountScopeKey,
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
        tags: [],
        createdAt: now(),
        updatedAt: now(),
      };

      platformImageAssets.unshift(record);

      return clone(record);
    },
    async updatePlatformImageAsset(id: string, input: { displayName: string; visibility?: PlatformImageAssetRecord['visibility'] },
      expected?: Pick<PlatformImageAssetRecord, 'ownerUserId' | 'visibility'>) {
      const record = findPlatformImageAssetOrThrow(id);
      if (expected && (expected.ownerUserId !== record.ownerUserId || expected.visibility !== record.visibility)) {
        throw Object.assign(new Error('Image ownership or visibility changed'), { code: 'P2025' });
      }
      Object.assign(record, input, { updatedAt: now() });
      return clone(record);
    },
    async findImageImportOwner() {
      return null;
    },
    async setPlatformImageAssetEnabled(id: string, enabled: boolean) {
      const record = findPlatformImageAssetOrThrow(id);

      Object.assign(record, {
        enabled,
        updatedAt: now(),
      });

      return clone(record);
    },
    async replacePlatformImageAssetTags(id: string, tagIds: string[]) {
      const record = findPlatformImageAssetOrThrow(id);
      const tagIdsSet = new Set(tagIds);

      record.tags = platformImageTags
        .filter((tag) => tagIdsSet.has(tag.id))
        .sort((left, right) => left.name.localeCompare(right.name))
        .map((tag) => clone(tag));
      record.updatedAt = now();

      return clone(record);
    },
    async hasActiveImageImportForArtifact() {
      return false;
    },
    async deletePlatformImageAsset(id: string) {
      findPlatformImageAssetOrThrow(id);

      const index = platformImageAssets.findIndex((asset) => asset.id === id);
      platformImageAssets.splice(index, 1);
    },
    async deletePlatformImageAssetsBySnapshotId(snapshotId: string) {
      for (let index = platformImageAssets.length - 1; index >= 0; index -= 1) {
        if (visibleInWorkspace(platformImageAssets[index]) && platformImageAssets[index].sourceSnapshotId === snapshotId) {
          platformImageAssets.splice(index, 1);
        }
      }
    },
    async withSingleInstanceControlLock(work) {
      singleControlPending += 1;
      const run = singleControlQueue.then(work, work);
      singleControlQueue = run.then(() => { singleControlPending -= 1; }, () => { singleControlPending -= 1; });
      return run;
    },
    withSingleInstanceControlTransaction(work) {
      return this.withSingleInstanceControlLock(() => this.withSingleInstanceTransaction(work));
    },
    async withSingleInstanceTransaction(work) {
      const stores = [singleInstanceBatches, rangeInstances, provisionJobs] as Array<Array<{ id: string; cloudWorkspaceId?: string }>>;
      const snapshots = stores.map(records => cloneList(records));
      try {
        return await work(scopedRepository);
      } catch (error) {
        stores.forEach((records, storeIndex) => {
          for (let index = records.length - 1; index >= 0; index--) {
            if (visibleInWorkspace(records[index])) records.splice(index, 1);
          }
          records.push(...snapshots[storeIndex]);
        });
        throw error;
      }
    },
    async tryWithSingleInstanceBatchProvisionLock(batchId, work) {
      if (singleBatchProvisionLocks.has(batchId)) return { acquired: false };
      singleBatchProvisionLocks.add(batchId);
      const controller = new AbortController();
      const deadline = setTimeout(() => controller.abort(new Error('Single-instance batch provision lease reached its execution deadline')), 14 * 60_000);
      deadline.unref();
      const assertHeld = async () => { if (controller.signal.aborted) throw controller.signal.reason; };
      try {
        const result = await work({ signal: controller.signal, assertHeld });
        await assertHeld();
        return { acquired: true, result };
      }
      finally { clearTimeout(deadline); controller.abort(new Error('Single-instance batch provision lease has ended')); singleBatchProvisionLocks.delete(batchId); }
    },
    async commitSingleInstanceClaim(job, instancePatch, jobPatch) {
      const current = provisionJobs.find((value) => value.id === job.id);
      const instance = rangeInstances.find((value) => value.id === job.rangeInstanceId);
      if (!job.startedAt || current?.status !== 'running' || current.startedAt?.getTime() !== job.startedAt.getTime() || instance?.lastJobId !== job.id || instance.instanceMode !== 'single' || ['destroyed','create_failed'].includes(instance.status)) return false;
      Object.assign(instance, clone(instancePatch), {updatedAt: now()});
      if (jobPatch) Object.assign(current, clone(jobPatch), {updatedAt: now()});
      return true;
    },
    async listSingleInstanceNetworkProfiles() { return cloneList(singleInstanceNetworkProfiles); },
    async getSingleInstanceNetworkProfileById(id) { return clone(singleInstanceNetworkProfiles.find((value) => value.id === id) ?? null); },
    async registerSingleInstanceNetworkCleanup(id,runId,adminId,ownerIds) {const profile=singleInstanceNetworkProfiles.find(value=>value.id===id);if(profile)Object.assign(profile,{cleanupRunId:runId,cleanupRegisteredByUserId:adminId,cleanupOwnerUserIds:ownerIds});},
    async markSingleInstanceNetworkDestroying(id) {const profile=singleInstanceNetworkProfiles.find(value=>value.id===id);if(profile)profile.status='destroying';},
    async deleteSingleInstanceNetworkProfile(id) { const index = singleInstanceNetworkProfiles.findIndex((value) => value.id === id); if (index >= 0) singleInstanceNetworkProfiles.splice(index, 1); },
    async createPackedImageArtifact(input) {
      const record: PackedImageArtifactRecord = { cloudProvider: input.cloudProvider ?? 'alibaba_cloud', creatorUserId: input.creatorUserId ?? null, sourceSnapshotBaseline: null, ...input, id: input.id ?? nextId(), imageId: null, sourceSnapshotId: null, platformImageAssetId: null, status: 'pending', backingSnapshotIds: [], deletedSnapshotIds: [], cloudImageDeletedAt: null, completedAt: null, lastPolledAt: null, errorMessage: null, createdAt: now(), updatedAt: now() };
      packedImageArtifacts.push(record);
      if (input.leaseToken && input.leaseExpiresAt) {
        packedImageClaims.set(record.id, { token: input.leaseToken, expiresAt: input.leaseExpiresAt });
      }
      return clone(record);
    },
    async getPackedImageArtifact(id) { return cloneIfDefined(packedImageArtifacts.find(item => item.id === id) ?? null); },
    async claimPackedImageArtifact(id, token, expiresAt) {
      const claim = packedImageClaims.get(id);
      if (claim && claim.expiresAt > new Date()) return false;
      packedImageClaims.set(id, { token, expiresAt }); return true;
    },
    async renewPackedImageArtifactClaim(id, token, expiresAt) {
      if (packedImageClaims.get(id)?.token !== token) return false;
      packedImageClaims.set(id, { token, expiresAt }); return true;
    },
    async releasePackedImageArtifactClaim(id, token) { if (packedImageClaims.get(id)?.token === token) packedImageClaims.delete(id); },
    async withPackedImageArtifactClaim(id, token, work) {
      const claim = packedImageClaims.get(id);
      if (claim?.token !== token || claim.expiresAt <= new Date()) throw new Error('Packed image lease expired');
      return work(this);
    },
    async listPackedImageArtifacts(filter = {}) { return cloneList(packedImageArtifacts.filter(item => Object.entries(filter).every(([key, value]) => item[key as keyof PackedImageArtifactRecord] === value))); },
    async updatePackedImageArtifact(id, input) {
      const record = packedImageArtifacts.find(item => item.id === id);
      if (!record) throw new Error('Packed image artifact not found');
      if ('sourceSnapshotBaseline' in input || record.sourceSnapshotBaseline && ['cloudProvider','cloudWorkspaceId','cloudAccountContextId','cloudAccountUid','regionId','ownerUserId','sourceRangeInstanceId','sourceHostKey','sourceInstanceId','sourceDiskIds']
        .some(key => key in input && JSON.stringify((input as any)[key]) !== JSON.stringify((record as any)[key]))) throw new Error('Packed snapshot baseline and creation source are immutable');
      Object.assign(record, clone(input), { updatedAt: now() }); return clone(record);
    },
    async getSingleInstanceNetworkProfile(input) {
      const record = singleInstanceNetworkProfiles.find(
        (profile) =>
          profile.provider === input.provider &&
          (profile.cloudAccountUid ?? 'legacy-unbound') === (input.cloudAccountUid ?? 'legacy-unbound') &&
          profile.regionId === input.regionId &&
          profile.zoneId === input.zoneId,
      );

      return record ? clone(record) : null;
    },
    async upsertSingleInstanceNetworkProfile(input: UpsertSingleInstanceNetworkProfileInput) {
      const existing = singleInstanceNetworkProfiles.find(
        (profile) =>
          profile.provider === input.provider &&
          (profile.cloudAccountUid ?? 'legacy-unbound') === (input.cloudAccountUid ?? 'legacy-unbound') &&
          profile.regionId === input.regionId &&
          profile.zoneId === input.zoneId,
      );

      if (existing) {
        Object.assign(existing, {
          status:input.status??existing.status,
          cloudAccountContextId: input.cloudAccountContextId ?? existing.cloudAccountContextId,
          workspaceKey: input.workspaceKey ?? existing.workspaceKey,
          managedByPlatform: input.managedByPlatform ?? existing.managedByPlatform,
          vpcId: input.vpcId,
          vpcCidr: input.vpcCidr,
          vswitchIds: clone(input.vswitchIds),
          vswitchCidrs: clone(input.vswitchCidrs),
          securityGroupId: input.securityGroupId,
          securityGroupName: input.securityGroupName,
          updatedAt: now(),
        });

        return clone(existing);
      }

      const record: SingleInstanceNetworkProfileRecord = {
        createdByUserId:input.createdByUserId??null,
        status:input.status??'ready',
        cloudAccountUid: input.cloudAccountUid ?? 'legacy-unbound',
        cloudAccountContextId: input.cloudAccountContextId ?? null,
        workspaceKey: input.workspaceKey ?? null,
        managedByPlatform: input.managedByPlatform ?? false,
        id: nextId(),
        provider: input.provider,
        regionId: input.regionId,
        zoneId: input.zoneId,
        vpcId: input.vpcId,
        vpcCidr: input.vpcCidr,
        vswitchIds: clone(input.vswitchIds),
        vswitchCidrs: clone(input.vswitchCidrs),
        securityGroupId: input.securityGroupId,
        securityGroupName: input.securityGroupName,
        createdAt: now(),
        updatedAt: now(),
      };

      singleInstanceNetworkProfiles.unshift(record);

      return clone(record);
    },
    async listBillingImageImportResources() { return []; },
    async listBillingManagedCosBuckets() { return []; },
    async createBillingLedgerResource(input: CreateBillingLedgerResourceInput) {
      const timestamp = now();
      const record: BillingLedgerResourceRecord = {
        id: nextId(),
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
        billingStartAt: clone(input.billingStartAt),
        releasedAt: input.releasedAt ?? null,
        tagsSnapshot: clone(input.tagsSnapshot ?? {}),
        createdAt: timestamp,
        updatedAt: timestamp,
      };

      billingLedgerResources.unshift(record);

      return clone(record);
    },
    async findBillingLedgerResource(input: FindBillingLedgerResourceInput) {
      const record = billingLedgerResources.find(
        (item) =>
          item.cloudProvider === (input.cloudProvider ?? workspaceProvider()) &&
          item.regionId === input.regionId &&
          item.cloudResourceId === input.cloudResourceId &&
          item.cloudResourceType === input.cloudResourceType,
      );

      return record ? clone(record) : null;
    },
    async updateBillingLedgerResource(id: string, input: UpdateBillingLedgerResourceInput) {
      const record = billingLedgerResources.find((item) => item.id === id);

      if (!record) {
        throw new Error(`Billing ledger resource not found: ${id}`);
      }

      assignIfDefined(record, 'cloudAccountUid', input.cloudAccountUid);
      assignIfDefined(record, 'billingScope', input.billingScope);
      assignIfDefined(record, 'ownerUserId', input.ownerUserId);
      assignIfDefined(record, 'rangeInstanceId', input.rangeInstanceId);
      assignIfDefined(record, 'singleInstanceBatchId', input.singleInstanceBatchId);
      assignIfDefined(record, 'platformImageAssetId', input.platformImageAssetId);
      assignIfDefined(record, 'sourceProvisionJobId', input.sourceProvisionJobId);
      assignClonedIfDefined(record, 'billingStartAt', input.billingStartAt);
      assignClonedIfDefined(record, 'releasedAt', input.releasedAt);
      assignClonedIfDefined(record, 'tagsSnapshot', input.tagsSnapshot);
      record.updatedAt = now();

      return clone(record);
    },
    async listBillingLedgerResources(filter = {}) {
      return cloneList(billingLedgerResources.filter(item => filter.rangeInstanceId === undefined || item.rangeInstanceId === filter.rangeInstanceId));
    },
    async reopenObservedBillingLedger(expected, observedAt) {
      const row = billingLedgerResources.find(item => item.id === expected.id);
      if (!row?.releasedAt || row.releasedAt > observedAt || row.updatedAt > observedAt
        || row.releasedAt.getTime() !== expected.releasedAt?.getTime() || row.updatedAt.getTime() !== expected.updatedAt.getTime()
        || !row.sourceProvisionJobId || !row.rangeInstanceId || !row.cloudAccountUid
        || row.sourceProvisionJobId !== expected.sourceProvisionJobId || row.ownerUserId !== expected.ownerUserId
        || row.cloudWorkspaceId !== expected.cloudWorkspaceId || row.cloudAccountUid !== expected.cloudAccountUid) return false;
      row.releasedAt = null;
      row.updatedAt = now();
      return true;
    },
    async endOssBillingBinding(expected, endedAt) {
      const proof = expected.tagsSnapshot.aliyunOssDedicatedBilling as Record<string, unknown> | undefined;
      const namespace = getCurrentCloudWorkspaceId();
      const row = billingLedgerResources.find(item => item.id === expected.id);
      if (!namespace || expected.cloudWorkspaceId !== namespace || !row || row.cloudProvider !== 'alibaba_cloud'
        || row.cloudResourceType !== 'oss_bucket' || row.billingScope !== 'platform' || row.cloudAccountUid !== expected.cloudAccountUid
        || row.regionId !== expected.regionId || row.cloudResourceId !== expected.cloudResourceId
        || row.billingStartAt.getTime() !== expected.billingStartAt.getTime() || row.releasedAt !== null || row.ownerUserId !== null
        || row.rangeInstanceId !== null || row.singleInstanceBatchId !== null || row.platformImageAssetId !== null || row.sourceProvisionJobId !== null
        || JSON.stringify(row.tagsSnapshot) !== JSON.stringify(expected.tagsSnapshot) || !proof || proof.effectiveEndAt !== null
        || !Number.isFinite(endedAt.getTime()) || endedAt < expected.billingStartAt) return false;
      row.tagsSnapshot = clone({ ...row.tagsSnapshot, aliyunOssDedicatedBilling: { ...proof, effectiveEndAt: endedAt.toISOString() } });
      row.updatedAt = now();
      return true;
    },
    async repairBillingLedgerOrigin(input: RepairBillingLedgerOriginInput) {
      const expected = input.expected;
      const namespace = expected.cloudWorkspaceId ?? 'legacy-unbound';
      if (namespace !== (getCurrentCloudWorkspaceId() ?? 'legacy-unbound')
        || expected.sourceProvisionJobId !== null && (!input.cloudAccountUid || expected.sourceProvisionJobId !== input.sourceProvisionJobId)) return false;
      const scope = getCurrentCloudWorkspaceScope();
      if (input.cloudAccountUid && (!scope || 'system' in scope || scope.provider !== expected.cloudProvider || scope.accountUid !== input.cloudAccountUid
        || expected.cloudAccountUid && expected.cloudAccountUid !== input.cloudAccountUid)) return false;
      const source = provisionJobs.find(job => job.id === input.sourceProvisionJobId && (job.cloudWorkspaceId ?? 'legacy-unbound') === namespace
        && job.rangeInstanceId === expected.rangeInstanceId
        && (isProvisionLaunchJob(job) || input.cloudAccountUid && job.jobType === 'update' && job.topologySnapshot?.operation === 'update'));
      const record = billingLedgerResources.find(row => row.id === expected.id && row.sourceProvisionJobId === expected.sourceProvisionJobId && row.updatedAt.getTime() === expected.updatedAt.getTime()
        && ['cloudProvider', 'cloudAccountUid', 'regionId', 'cloudResourceId', 'cloudResourceType', 'rangeInstanceId', 'ownerUserId', 'singleInstanceBatchId', 'billingScope'].every(key => row[key as keyof BillingLedgerResourceRecord] === expected[key as keyof BillingLedgerResourceRecord])
        && (row.cloudWorkspaceId ?? 'legacy-unbound') === namespace && row.billingStartAt.getTime() === expected.billingStartAt.getTime()
        && (row.releasedAt?.getTime() ?? null) === (expected.releasedAt?.getTime() ?? null));
      if (!record || !source) return false;
      const timestamp = now();
      provisionJobStepLogs.push({ id: nextId(), jobId: input.sourceProvisionJobId, stepName: 'platform_billing_origin_repair', status: 'succeeded',
        message: input.auditMessage, startedAt: timestamp, finishedAt: timestamp, stdoutExcerpt: null, stderrExcerpt: null, createdAt: timestamp, updatedAt: timestamp });
      record.sourceProvisionJobId = input.sourceProvisionJobId; record.updatedAt = timestamp;
      if (input.cloudAccountUid) record.cloudAccountUid = input.cloudAccountUid;
      if (input.cloudAccountContextId) record.tagsSnapshot = { ...record.tagsSnapshot, CloudAccountContextId: input.cloudAccountContextId };
      return true;
    },
    async getLatestBillingLineItemDate(cloudAccountUid?: string) {
      const latest = billingLineItems.filter(item => cloudAccountUid === undefined || item.cloudAccountUid === cloudAccountUid).reduce<Date | null>(
        (current, item) => (!current || item.billingDate > current ? item.billingDate : current),
        null,
      );

      return latest ? new Date(latest) : null;
    },
    async replaceBillingDay(input) {
      if (input.replacementSyncBatchId !== undefined && (!input.replacementSyncBatchId.startsWith('billing-current:')
        || [...input.lineItems, ...input.anomalies].some(item => item.syncBatchId !== input.replacementSyncBatchId))) throw new Error('Billing replacement scope mismatch');
      const cloudProvider = input.cloudProvider ?? 'alibaba_cloud';
      const scope = getCurrentCloudWorkspaceScope();
      if (scope && !('system' in scope) && (scope.provider !== cloudProvider || scope.accountUid !== input.cloudAccountUid)) throw new Error('Billing replacement workspace, provider, account or date mismatch');
      const date = new Date(input.billingDate).getTime();
      if (!input.cloudAccountUid || !Number.isFinite(date) || [...input.lineItems, ...input.anomalies].some(item => (item.cloudProvider ?? 'alibaba_cloud') !== cloudProvider || item.cloudWorkspaceId !== undefined && item.cloudWorkspaceId !== (getCurrentCloudWorkspaceId() ?? 'legacy-unbound') || item.cloudAccountUid !== input.cloudAccountUid || new Date(item.billingDate).getTime() !== date)) throw new Error('Billing replacement account or date mismatch');
      const oldLines = cloneList(billingLineItems);
      const oldAnomalies = cloneList(billingAnomalies);
      try {
        for (const item of billingLineItems) if (!input.replacementSyncBatchId && (item.cloudProvider ?? 'alibaba_cloud') === cloudProvider && item.cloudAccountUid == null && item.billingDate.getTime() === date && billingLedgerResources.some(ledger => ledger.id === item.matchedLedgerId && ledger.cloudProvider === cloudProvider && ledger.cloudResourceId === item.cloudResourceId && ledger.cloudResourceType === item.cloudResourceType && ledger.cloudAccountUid === input.cloudAccountUid)) item.cloudAccountUid = input.cloudAccountUid;
        for (let i = billingLineItems.length - 1; i >= 0; i--) if (visibleInWorkspace(billingLineItems[i]) && (billingLineItems[i].cloudProvider ?? 'alibaba_cloud') === cloudProvider && billingLineItems[i].cloudAccountUid === input.cloudAccountUid && billingLineItems[i].billingDate.getTime() === date && (!input.replacementSyncBatchId || billingLineItems[i].syncBatchId === input.replacementSyncBatchId)) billingLineItems.splice(i, 1);
        for (let i = billingAnomalies.length - 1; i >= 0; i--) if (visibleInWorkspace(billingAnomalies[i]) && (billingAnomalies[i].cloudProvider ?? 'alibaba_cloud') === cloudProvider && billingAnomalies[i].cloudAccountUid === input.cloudAccountUid && billingAnomalies[i].billingDate.getTime() === date && (!input.replacementSyncBatchId || billingAnomalies[i].syncBatchId === input.replacementSyncBatchId)) billingAnomalies.splice(i, 1);
        await this.upsertBillingLineItems(input.lineItems);
        for (const item of input.anomalies) await this.createBillingAnomaly(item);
      } catch (error) {
        for (let index = billingLineItems.length - 1; index >= 0; index--) if (visibleInWorkspace(billingLineItems[index])) billingLineItems.splice(index, 1);
        for (let index = billingAnomalies.length - 1; index >= 0; index--) if (visibleInWorkspace(billingAnomalies[index])) billingAnomalies.splice(index, 1);
        billingLineItems.push(...oldLines);
        billingAnomalies.push(...oldAnomalies);
        throw error;
      }
    },
    async deleteBillingLineItemsBySyncBatchId(syncBatchId: string) {
      for (let index = billingLineItems.length - 1; index >= 0; index -= 1) {
        if (visibleInWorkspace(billingLineItems[index]) && billingLineItems[index]?.syncBatchId === syncBatchId) {
          billingLineItems.splice(index, 1);
        }
      }
    },
    async upsertBillingLineItems(input: CreateBillingLineItemInput[]) {
      const timestamp = now();

      return input.map((item) => {
        const existing = billingLineItems.find((entry) => entry.sourceFingerprint === item.sourceFingerprint && (entry.cloudProvider ?? 'alibaba_cloud') === (item.cloudProvider ?? 'alibaba_cloud'));

        if (existing) {
          existing.cloudProvider = item.cloudProvider ?? 'alibaba_cloud';
          existing.cloudAccountUid = item.cloudAccountUid ?? null;
          existing.syncBatchId = item.syncBatchId;
          existing.billCycle = item.billCycle;
          existing.billingDate = parseDateValue(item.billingDate);
          existing.productCode = item.productCode;
          existing.productDetail = item.productDetail ?? null;
          existing.billItem = item.billItem;
          existing.cloudResourceId = item.cloudResourceId;
          existing.cloudResourceType = item.cloudResourceType;
          existing.pretaxAmount = item.pretaxAmount;
          existing.pretaxAmountExact = item.pretaxAmountExact;
          existing.currency = item.currency;
          existing.billingScope = item.billingScope;
          existing.ownerUserId = item.ownerUserId ?? null;
          existing.matchedLedgerId = item.matchedLedgerId ?? null;
          existing.rawPayload = clone(item.rawPayload ?? {});
          existing.updatedAt = timestamp;

          return clone(existing);
        }

        const created: BillingLineItemRecord = {
          id: nextId(),
          cloudProvider: item.cloudProvider ?? 'alibaba_cloud',
          cloudAccountUid: item.cloudAccountUid ?? null,
          syncBatchId: item.syncBatchId,
          sourceFingerprint: item.sourceFingerprint,
          billCycle: item.billCycle,
          billingDate: parseDateValue(item.billingDate),
          productCode: item.productCode,
          productDetail: item.productDetail ?? null,
          billItem: item.billItem,
          cloudResourceId: item.cloudResourceId,
          cloudResourceType: item.cloudResourceType,
          pretaxAmount: item.pretaxAmount, ...(item.pretaxAmountExact ? { pretaxAmountExact: item.pretaxAmountExact } : {}),
          currency: item.currency,
          billingScope: item.billingScope,
          ownerUserId: item.ownerUserId ?? null,
          matchedLedgerId: item.matchedLedgerId ?? null,
          rawPayload: clone(item.rawPayload ?? {}),
          createdAt: timestamp,
          updatedAt: timestamp,
        };

        billingLineItems.unshift(created);
        return clone(created);
      });
    },
    async listBillingLineItems(filter: ListBillingLineItemsFilter = {}) {
      return cloneList(
        billingLineItems.filter(
          (item) =>
            inDateRange(item.billingDate, filter.startAt, filter.endAt) && (filter.cloudProvider === undefined || (item.cloudProvider ?? 'alibaba_cloud') === filter.cloudProvider) &&
            (filter.cloudAccountUid === undefined || item.cloudAccountUid === filter.cloudAccountUid) &&
            (filter.ownerUserId === undefined || item.ownerUserId === filter.ownerUserId) &&
            (filter.billingScope === undefined || item.billingScope === filter.billingScope) &&
            (filter.matchedLedgerId === undefined || item.matchedLedgerId === filter.matchedLedgerId) &&
            (filter.matchedLedgerIds === undefined || item.matchedLedgerId !== null && filter.matchedLedgerIds.includes(item.matchedLedgerId)),
        ),
      );
    },
    async createBillingAnomaly(input: CreateBillingAnomalyInput) {
      const existing = billingAnomalies.find((item) => item.sourceFingerprint === input.sourceFingerprint && (item.cloudProvider ?? 'alibaba_cloud') === (input.cloudProvider ?? 'alibaba_cloud'));

      if (existing) {
        existing.cloudProvider = input.cloudProvider ?? 'alibaba_cloud';
        existing.cloudAccountUid = input.cloudAccountUid ?? null;
        existing.syncBatchId = input.syncBatchId;
        existing.billCycle = input.billCycle;
        existing.billingDate = parseDateValue(input.billingDate);
        existing.cloudResourceId = input.cloudResourceId;
        existing.cloudResourceType = input.cloudResourceType;
        existing.pretaxAmount = input.pretaxAmount;
          existing.pretaxAmountExact = input.pretaxAmountExact;
        existing.currency = input.currency;
        existing.reason = input.reason;
        existing.rawPayload = clone(input.rawPayload ?? {});
        existing.updatedAt = now();

        return clone(existing);
      }

      const timestamp = now();
      const record: BillingAnomalyRecord = {
        id: nextId(),
        cloudProvider: input.cloudProvider ?? 'alibaba_cloud',
        cloudAccountUid: input.cloudAccountUid ?? null,
        syncBatchId: input.syncBatchId,
        sourceFingerprint: input.sourceFingerprint,
        billCycle: input.billCycle,
        billingDate: parseDateValue(input.billingDate),
        cloudResourceId: input.cloudResourceId,
        cloudResourceType: input.cloudResourceType,
        pretaxAmount: input.pretaxAmount, ...(input.pretaxAmountExact ? { pretaxAmountExact: input.pretaxAmountExact } : {}),
        currency: input.currency,
        reason: input.reason,
        rawPayload: clone(input.rawPayload ?? {}),
        createdAt: timestamp,
        updatedAt: timestamp,
      };

      billingAnomalies.unshift(record);

      return clone(record);
    },
    async deleteBillingAnomaliesBySyncBatchId(syncBatchId: string) {
      for (let index = billingAnomalies.length - 1; index >= 0; index -= 1) {
        if (visibleInWorkspace(billingAnomalies[index]) && billingAnomalies[index]?.syncBatchId === syncBatchId) {
          billingAnomalies.splice(index, 1);
        }
      }
    },
    async listBillingAnomalies(filter: ListBillingAnomaliesFilter = {}) {
      return cloneList(billingAnomalies.filter((item) => inDateRange(item.billingDate, filter.startAt, filter.endAt) && (filter.cloudProvider === undefined || (item.cloudProvider ?? 'alibaba_cloud') === filter.cloudProvider) && (filter.cloudAccountUid === undefined || item.cloudAccountUid === filter.cloudAccountUid)));
    },
  };
  const scopedRepository = new Proxy(repository, {
    get(target, property) {
      const value = Reflect.get(target, property);
      if (typeof value !== 'function' || value._isMockFunction) return value;
      return (...args: unknown[]) => {
        const scope = getCurrentCloudWorkspaceScope();
        const operation = String(property);
        if (scope && !('system' in scope) && scope.isReadOnly
          && /^(create|update|delete|set|collect|replace|reconcile|upsert|queue|claim|consume|apply|complete|save|sync|release|mark|register|renew)/.test(operation)
          && !/(Operation|Confirmation|Audit)/.test(operation)) return Promise.reject(new Error('Historical cloud workspace is read-only'));
        return value.apply(target, args);
      };
    },
  });
  return scopedRepository;
}
