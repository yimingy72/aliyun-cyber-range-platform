import { randomUUID } from 'node:crypto';
import { Prisma } from '@aliyun-cyber-range/database/generated/client';

import {
  getCurrentCloudWorkspaceId,
  getCurrentCloudWorkspaceScope,
} from '../../src/auth/cloud-workspace-scope';
import { AdminTransactionsService } from '../../src/database/admin-transactions.service';
import type { PrismaService } from '../../src/database/prisma.service';

type Row = Record<string, any>;
export type PrismaStubStore = Record<string, Row[]>;

const GLOBAL_MODELS = new Set([
  'platformUser',
  'cloudWorkspace',
  'cloudAccountContext',
  'systemConfig',
  'platformRole',
  'platformUserRole',
  'platformPermission',
  'platformRolePermission',
]);
const isPlainObject = (v: unknown): v is Row =>
  Boolean(v) &&
  typeof v === 'object' &&
  !Array.isArray(v) &&
  !(v instanceof Date) &&
  !(v instanceof Prisma.Decimal);
const normalizeNull = (v: unknown) =>
  v === Prisma.DbNull || v === Prisma.JsonNull || v === Prisma.AnyNull ? null : v;
const makePrismaError = (code: string, message: string) =>
  new Prisma.PrismaClientKnownRequestError(message, { code, clientVersion: '6.0.0' });

function cloneValue<T>(v: T): T {
  if (v === null || v === undefined || typeof v !== 'object') return v;
  if (v instanceof Date) return new Date(v.getTime()) as unknown as T;
  if (v instanceof Prisma.Decimal) return new Prisma.Decimal(v.toString()) as unknown as T;
  if (Array.isArray(v)) return v.map(cloneValue) as unknown as T;
  return Object.fromEntries(Object.entries(v as Row).map(([k, val]) => [k, cloneValue(val)])) as T;
}

function toNum(v: unknown): number {
  if (v instanceof Date) return v.getTime();
  if (v instanceof Prisma.Decimal) return Number(v.toString());
  if (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}/.test(v)) {
    const t = Date.parse(v);
    if (!Number.isNaN(t)) return t;
  }
  return Number(v);
}

const cmpScalar = (a: unknown, b: unknown) =>
  typeof a === 'string' && typeof b === 'string' ? (a < b ? -1 : a > b ? 1 : 0) : toNum(a) - toNum(b);

function expandWhere(where: Row | undefined): Row {
  const out: Row = {};
  for (const [k, v] of Object.entries(where ?? {})) {
    if (v === undefined) continue;
    if (k.includes('_') && isPlainObject(v) && !['AND', 'OR', 'NOT'].includes(k)) Object.assign(out, v);
    else out[k] = v;
  }
  return out;
}

const MODEL_DEFAULTS: Record<string, (data: Row, ws: string | null) => Row> = {
  platformUser: (d, ws) => ({
    loginUsername: String(d.username ?? d.id ?? '').toLowerCase(),
    role: 'user',
    status: 'active',
    isPlatformManager: false,
    lifecycleType: 'staff',
    accountDeletedAt: null,
    accessBlockReasons: [],
    classEnrollments: [],
    roleAssignments: [],
    classTeacherSeats: [],
    cloudWorkspaceId: ws,
    selectedCloudWorkspaceId: null,
  }),
  rangeTemplate: () => ({
    revision: 1,
    currentDraftVersionId: null,
    currentPublishedVersionId: null,
    visibility: 'private',
    description: null,
  }),
  rangeInstance: () => ({
    draftRevision: 0,
    status: 'draft',
    cloudProvider: 'alibaba_cloud',
    ownerUserId: null,
    creatorUserId: null,
    instanceMode: 'range',
    lastJobId: null,
    errorSummary: null,
    accessEntry: null,
    resourceSummary: null,
    singleInstanceConfig: null,
    singleInstanceBatchId: null,
    teachingAttemptId: null,
    teachingPaperItemId: null,
    expiresAt: null,
    powerControl: null,
    allocatedCidr: null,
    templateId: null,
    sourceTemplateVersionId: null,
    templateNameSnapshot: null,
    templateSlugSnapshot: null,
    templateVersionSnapshot: null,
    templateModulePathSnapshot: null,
    runtimeTopologyGraph: null,
    runtimeScenarioTemplateSpec: null,
    runtimeCompiledProvisionSpec: null,
    runtimeCredentials: null,
    draftTopologyGraph: null,
    draftTopologySpec: null,
    draftScenarioTemplateSpec: null,
    draftCompiledProvisionSpec: null,
    draftUpdatedBy: null,
    draftUpdatedAt: null,
  }),
  provisionJob: (d) => ({
    status: 'pending',
    retryCount: 0,
    startedAt: null,
    finishedAt: null,
    errorSummary: null,
    topologySnapshot: null,
    availableAt: d.availableAt ?? new Date(),
  }),
  platformImageAsset: () => ({
    enabled: true,
    visibility: 'private',
    ownerUserId: null,
    creatorUserId: null,
    sourceSnapshotId: null,
    defaultHostName: null,
    defaultPassword: null,
    description: null,
  }),
  cloudImageSnapshot: () => ({
    isAvailable: true,
    status: 'Available',
    osType: null,
    platform: null,
    architecture: null,
    minimumSystemDiskSize: null,
  }),
  packedImageArtifact: () => ({
    status: 'pending',
    imageId: null,
    sourceSnapshotId: null,
    platformImageAssetId: null,
    backingSnapshotIds: [],
    deletedSnapshotIds: [],
    cloudImageDeletedAt: null,
    completedAt: null,
    lastPolledAt: null,
    errorMessage: null,
    leaseToken: null,
    leaseExpiresAt: null,
    sourceSnapshotBaseline: null,
    assetConfigCiphertext: null,
  }),
  imageImportJob: () => ({
    cloudProvider: 'alibaba_cloud',
    status: 'awaiting_upload',
    imageId: null,
    taskId: null,
    sourceSnapshotId: null,
    platformImageAssetId: null,
    backingSnapshotIds: [],
    deletedSnapshotIds: [],
    uploadCompletedAt: null,
    submissionRejected: false,
    lastPolledAt: null,
    cloudImageDeletedAt: null,
    snapshotCleanupCompletedAt: null,
    temporaryObjectDeletedAt: null,
    leaseToken: null,
    leaseExpiresAt: null,
    errorMessage: null,
    sourceObjectProof: null,
  }),
  operationConfirmation: () => ({ consumedAt: null, oauthClientId: null }),
  idempotentOperation: () => ({ status: 'in_progress', result: null, errorCode: null }),
  billingLedgerResource: () => ({
    releasedAt: null,
    ownerUserId: null,
    rangeInstanceId: null,
    singleInstanceBatchId: null,
    platformImageAssetId: null,
    sourceProvisionJobId: null,
    tagsSnapshot: {},
  }),
};

const REL_FILTERS: Record<string, [string, string, boolean]> = {
  sourceSnapshot: ['cloudImageSnapshot', 'sourceSnapshotId', true],
  singleInstanceBatch: ['singleInstanceBatch', 'singleInstanceBatchId', true],
  rangeInstance: ['rangeInstance', 'rangeInstanceId', false],
  lastJob: ['provisionJob', 'lastJobId', false],
  teachingAttempt: ['teachingAttempt', 'teachingAttemptId', false],
};

export function createPrismaStub() {
  const rawStore: PrismaStubStore = {};
  const store: PrismaStubStore = new Proxy(rawStore, {
    get(t, p: string) {
      return typeof p !== 'string' || p === 'then' ? undefined : (t[p] ??= []);
    },
  });
  const table = (name: string): Row[] => (rawStore[name] ??= []);
  const currentWs = () => {
    const s = getCurrentCloudWorkspaceScope();
    return !s || 'system' in s ? null : s.cloudWorkspaceId;
  };
  const writeWs = () => getCurrentCloudWorkspaceId() ?? 'legacy-unbound';

  const matchesValue = (actual: any, cond: any): boolean => {
    if (cond === undefined) return true;
    if (cond === null) return actual === null || actual === undefined;
    if (!isPlainObject(cond))
      return actual instanceof Date && cond instanceof Date
        ? actual.getTime() === cond.getTime()
        : actual === cond;
    if ('path' in cond && Array.isArray(cond.path)) {
      let cur = actual;
      for (const k of cond.path) cur = cur != null && typeof cur === 'object' ? cur[k] : undefined;
      const { path: _p, ...rest } = cond;
      return matchesValue(cur, rest);
    }
    if ('equals' in cond) return JSON.stringify(actual) === JSON.stringify(cond.equals);
    if ('in' in cond && Array.isArray(cond.in)) return cond.in.includes(actual);
    if ('notIn' in cond && Array.isArray(cond.notIn)) return !cond.notIn.includes(actual);
    if ('not' in cond) return !matchesValue(actual, cond.not);
    if ('gt' in cond && !(actual != null && cmpScalar(actual, cond.gt) > 0)) return false;
    if ('gte' in cond && !(actual != null && cmpScalar(actual, cond.gte) >= 0)) return false;
    if ('lt' in cond && !(actual != null && cmpScalar(actual, cond.lt) < 0)) return false;
    if ('lte' in cond && !(actual != null && cmpScalar(actual, cond.lte) <= 0)) return false;
    if ('startsWith' in cond)
      return typeof actual === 'string' && actual.startsWith(String(cond.startsWith).replace(/\\_/g, '_'));
    if ('contains' in cond) return typeof actual === 'string' && actual.includes(String(cond.contains));
    return true;
  };

  const matchRow = (model: string, row: Row, where: Row | undefined): boolean => {
    const ws = currentWs();
    if (ws && !GLOBAL_MODELS.has(model) && row.cloudWorkspaceId !== ws) return false;
    for (const [k, v] of Object.entries(expandWhere(where))) {
      if (v === undefined) continue;
      if (k === 'AND') {
        if (!(Array.isArray(v) ? v : [v]).every((s) => matchRow(model, row, s))) return false;
        continue;
      }
      if (k === 'OR') {
        if (!(Array.isArray(v) ? v : [v]).some((s) => matchRow(model, row, s))) return false;
        continue;
      }
      if (k === 'NOT') {
        if ((Array.isArray(v) ? v : [v]).some((s) => matchRow(model, row, s))) return false;
        continue;
      }
      if (k === 'jobs' && isPlainObject(v)) {
        const jobs = table('provisionJob').filter((j) => j.rangeInstanceId === row.id);
        if (
          ('none' in v && jobs.some((j) => matchRow('provisionJob', j, v.none))) ||
          ('some' in v && !jobs.some((j) => matchRow('provisionJob', j, v.some)))
        )
          return false;
        continue;
      }
      const rel = REL_FILTERS[k];
      if (rel && isPlainObject(v) && (!rel[2] || 'is' in v)) {
        const target = table(rel[0]).find((x) => x.id === row[rel[1]]);
        if (!target || !matchRow(rel[0], target, rel[2] ? v.is : v)) return false;
        continue;
      }
      if (!matchesValue(row[k], v)) return false;
    }
    return true;
  };

  const hydrate = (model: string, row: Row, args?: { include?: Row; select?: Row }): Row => {
    const out: Row = cloneValue(row),
      inc = args?.include ?? {},
      sel = args?.select;
    if (model === 'rangeTemplate') {
      if (inc.currentDraftVersion || sel?.currentDraftVersion)
        out.currentDraftVersion =
          table('rangeTemplateVersion').find((v) => v.id === row.currentDraftVersionId) ?? null;
      if (inc.currentPublishedVersion || sel?.currentPublishedVersion)
        out.currentPublishedVersion =
          table('rangeTemplateVersion').find((v) => v.id === row.currentPublishedVersionId) ?? null;
      if (inc.versions) out.versions = table('rangeTemplateVersion').filter((v) => v.templateId === row.id);
    }
    if (model === 'platformImageAsset' && inc.tags)
      out.tags = table('platformImageAssetTag')
        .filter((l) => l.assetId === row.id)
        .map((l) => ({ tag: table('platformImageTag').find((t) => t.id === l.tagId) }))
        .filter((e) => Boolean(e.tag))
        .sort((a, b) => String(a.tag!.name).localeCompare(String(b.tag!.name)));
    if (model === 'singleInstanceBatch' && inc.instances)
      out.instances = table('rangeInstance')
        .filter((i) => i.singleInstanceBatchId === row.id && matchRow('rangeInstance', i, undefined))
        .sort((a, b) => toNum(a.createdAt) - toNum(b.createdAt) || String(a.id).localeCompare(String(b.id)));
    if (model === 'provisionJob' && (inc.stepLogs || sel?.stepLogs)) {
      const lw = isPlainObject(sel?.stepLogs)
        ? sel.stepLogs.where
        : isPlainObject(inc.stepLogs)
          ? inc.stepLogs.where
          : undefined;
      out.stepLogs = table('provisionJobStepLog')
        .filter((l) => l.jobId === row.id && matchRow('provisionJobStepLog', l, lw))
        .sort((a, b) => toNum(a.createdAt) - toNum(b.createdAt));
    }
    return sel
      ? Object.fromEntries(
          Object.entries(sel)
            .filter(([, v]) => Boolean(v))
            .map(([k]) => [k, out[k]]),
        )
      : out;
  };

  const applyData = (model: string, row: Row, data: Row) => {
    for (const [k, raw] of Object.entries(data)) {
      if (raw === undefined) continue;
      if (model === 'platformImageAsset' && k === 'tags' && isPlainObject(raw)) {
        if (raw.deleteMany)
          store.platformImageAssetTag = table('platformImageAssetTag').filter((l) => l.assetId !== row.id);
        for (const e of Array.isArray(raw.create) ? raw.create : []) {
          const tagId = e?.tag?.connect?.id ?? e?.tagId;
          if (!table('platformImageTag').some((t) => t.id === tagId))
            throw makePrismaError('P2003', `Tag not found: ${tagId}`);
          table('platformImageAssetTag').push({ assetId: row.id, tagId });
        }
        continue;
      }
      row[k] =
        isPlainObject(raw) && typeof raw.increment === 'number'
          ? (typeof row[k] === 'number' ? row[k] : 0) + raw.increment
          : normalizeNull(raw);
    }
    row.updatedAt = new Date();
  };

  const defaultRow = (model: string, data: Row): Row => {
    const now = new Date();
    const base: Row = {
      id: data.id ?? randomUUID(),
      createdAt: data.createdAt ?? now,
      updatedAt: data.updatedAt ?? now,
      ...(GLOBAL_MODELS.has(model) ? {} : { cloudWorkspaceId: data.cloudWorkspaceId ?? writeWs() }),
      ...(MODEL_DEFAULTS[model]?.(data, currentWs()) ?? {}),
    };
    applyData(model, base, data);
    if (model === 'billingLineItem' || model === 'billingAnomaly') {
      if (base.pretaxAmount != null && !(base.pretaxAmount instanceof Prisma.Decimal))
        base.pretaxAmount = new Prisma.Decimal(String(base.pretaxAmount));
      if (typeof base.billingDate === 'string')
        base.billingDate = new Date(`${base.billingDate.slice(0, 10)}T00:00:00.000Z`);
    }
    base.createdAt = data.createdAt ?? now;
    base.updatedAt = data.updatedAt ?? now;
    return base;
  };

  const sortRows = (rows: Row[], orderBy?: Row | Row[]) => {
    if (!orderBy) return rows;
    const specs = Array.isArray(orderBy) ? orderBy : [orderBy];
    return [...rows].sort((a, b) => {
      for (const spec of specs) {
        const [k, dirRaw] = Object.entries(spec)[0] ?? [];
        if (!k || a[k] === b[k]) continue;
        if (a[k] == null) return isPlainObject(dirRaw) && dirRaw.nulls === 'first' ? -1 : 1;
        if (b[k] == null) return isPlainObject(dirRaw) && dirRaw.nulls === 'first' ? 1 : -1;
        const cmp =
          a[k] instanceof Date || b[k] instanceof Date || typeof a[k] === 'number'
            ? toNum(a[k]) - toNum(b[k])
            : String(a[k]).localeCompare(String(b[k]));
        if (cmp !== 0) return (isPlainObject(dirRaw) ? dirRaw.sort : dirRaw) === 'desc' ? -cmp : cmp;
      }
      return 0;
    });
  };

  const makeDelegate = (model: string) => ({
    findMany: async (args: Row = {}) => {
      let r = sortRows(
        table(model).filter((x) => matchRow(model, x, args.where)),
        args.orderBy,
      );
      if (typeof args.take === 'number') r = r.slice(0, args.take);
      return r.map((x) => hydrate(model, x, args));
    },
    findFirst: async (args: Row = {}) => {
      const r = sortRows(
        table(model).filter((x) => matchRow(model, x, args.where)),
        args.orderBy,
      )[0];
      return r ? hydrate(model, r, args) : null;
    },
    findUnique: async (args: Row) => {
      const r = table(model).find((x) => matchRow(model, x, args.where));
      return r ? hydrate(model, r, args) : null;
    },
    findUniqueOrThrow: async (args: Row) => {
      const r = table(model).find((x) => matchRow(model, x, args.where));
      if (!r) throw makePrismaError('P2025', `${model} record not found`);
      return hydrate(model, r, args);
    },
    count: async (args: Row = {}) => table(model).filter((x) => matchRow(model, x, args.where)).length,
    create: async (args: Row) => {
      const row = defaultRow(model, args.data ?? {});
      if (
        model === 'platformImageTag' &&
        table(model).some(
          (r) => r.normalizedName === row.normalizedName && r.cloudWorkspaceId === row.cloudWorkspaceId,
        )
      )
        throw makePrismaError('P2002', 'Duplicate platform image tag');
      if (
        model === 'idempotentOperation' &&
        table(model).some(
          (r) =>
            r.cloudWorkspaceId === row.cloudWorkspaceId &&
            r.actorUserId === row.actorUserId &&
            r.toolName === row.toolName &&
            r.idempotencyKey === row.idempotencyKey,
        )
      )
        throw makePrismaError('P2002', 'Duplicate idempotent operation');
      if (
        model === 'rangeTemplate' &&
        table(model).some((r) => r.cloudWorkspaceId === row.cloudWorkspaceId && r.slug === row.slug)
      )
        throw makePrismaError('P2002', 'Duplicate range template slug');
      table(model).push(row);
      return hydrate(model, row, args);
    },
    createMany: async (args: Row) => {
      const items: Row[] = Array.isArray(args.data) ? args.data : [args.data];
      items.forEach((i) => table(model).push(defaultRow(model, i)));
      return { count: items.length };
    },
    update: async (args: Row) => {
      const r = table(model).find((x) => matchRow(model, x, args.where));
      if (!r) throw makePrismaError('P2025', `${model} not found`);
      applyData(model, r, args.data ?? {});
      return hydrate(model, r, args);
    },
    updateMany: async (args: Row) => {
      const rows = table(model).filter((x) => matchRow(model, x, args.where));
      rows.forEach((r) => applyData(model, r, args.data ?? {}));
      return { count: rows.length };
    },
    upsert: async (args: Row) => {
      const ex = table(model).find((x) => matchRow(model, x, args.where));
      if (ex) {
        applyData(model, ex, args.update ?? {});
        return hydrate(model, ex, args);
      }
      const c = defaultRow(model, args.create ?? {});
      table(model).push(c);
      return hydrate(model, c, args);
    },
    delete: async (args: Row) => {
      const i = table(model).findIndex((x) => matchRow(model, x, args.where));
      if (i < 0) throw makePrismaError('P2025', `${model} not found`);
      const [rm] = table(model).splice(i, 1);
      if (model === 'platformImageTag')
        store.platformImageAssetTag = table('platformImageAssetTag').filter((l) => l.tagId !== rm.id);
      return hydrate(model, rm, args);
    },
    deleteMany: async (args: Row = {}) => {
      const kept: Row[] = [];
      let count = 0;
      for (const r of table(model)) {
        if (matchRow(model, r, args.where)) {
          count++;
          if (model === 'platformImageTag')
            store.platformImageAssetTag = table('platformImageAssetTag').filter((l) => l.tagId !== r.id);
        } else kept.push(r);
      }
      store[model] = kept;
      return { count };
    },
  });

  const sqlText = (q: any) => (Array.isArray(q) ? q.join(' ') : String(q?.strings?.join(' ') ?? q ?? ''));
  const flatVals = (inp: any[]): any[] =>
    inp.flatMap((v) =>
      v && typeof v === 'object' && Array.isArray(v.strings) && Array.isArray(v.values)
        ? flatVals(v.values)
        : [v],
    );
  const queryVals = (q: any, raw: any[]) =>
    flatVals(Array.isArray(q) ? raw : Array.isArray(q?.values) ? q.values : raw);
  const heldTryLocks = new Set<string>(),
    blockingLockTails = new Map<string, Promise<void>>();
  let activeTxCount = 0;

  const makeTxClient = (acquired: string[], releases: Array<() => void>): any =>
    new Proxy(
      {
        $queryRaw: async (q: any, ...raw: any[]) => {
          if (sqlText(q).includes('pg_try_advisory_xact_lock')) {
            const k = queryVals(q, raw).map(String).join(':');
            if (heldTryLocks.has(k)) return [{ acquired: false }];
            heldTryLocks.add(k);
            acquired.push(k);
            return [{ acquired: true }];
          }
          return rawPrisma.$queryRaw(q, ...raw);
        },
        $executeRaw: async (q: any, ...raw: any[]) => {
          if (sqlText(q).includes('pg_advisory_xact_lock')) {
            const k = queryVals(q, raw).map(String).join(':') || 'global',
              prev = blockingLockTails.get(k) ?? Promise.resolve();
            let rel!: () => void;
            const next = new Promise<void>((r) => {
              rel = r;
            });
            blockingLockTails.set(k, next);
            await prev;
            releases.push(() => {
              rel();
              if (blockingLockTails.get(k) === next) blockingLockTails.delete(k);
            });
            return 1;
          }
          return rawPrisma.$executeRaw(q, ...raw);
        },
      },
      {
        get(t: Row, p: string | symbol) {
          return typeof p === 'string' ? (p in t ? t[p] : rawPrisma[p]) : undefined;
        },
      },
    );

  const rawPrisma: any = new Proxy(
    {
      $transaction: async <T>(work: (tx: any) => Promise<T>): Promise<T> => {
        if (typeof work !== 'function') return Promise.all(work as any) as unknown as T;
        const acquired: string[] = [],
          releases: Array<() => void> = [];
        const snap =
          activeTxCount === 0
            ? Object.fromEntries(Object.entries(rawStore).map(([k, v]) => [k, v.map((r) => ({ ...r }))]))
            : null;
        activeTxCount++;
        try {
          return await work(makeTxClient(acquired, releases));
        } catch (err) {
          if (snap && activeTxCount === 1) {
            Object.keys(rawStore).forEach((k) => delete rawStore[k]);
            Object.assign(rawStore, snap);
          }
          throw err;
        } finally {
          activeTxCount--;
          acquired.forEach((k) => heldTryLocks.delete(k));
          releases.forEach((r) => r());
        }
      },
      $queryRaw: async (q: any, ...raw: any[]) => {
        const sql = sqlText(q),
          values = queryVals(q, raw);
        if (sql.includes('pg_try_advisory_xact_lock')) return [{ acquired: true }];
        if (sql.includes('FROM "CloudImageSnapshot"')) {
          const [wsId, provider, accountScopeKey, regionId, imageId] = values;
          return table('cloudImageSnapshot')
            .filter(
              (s) =>
                s.cloudWorkspaceId === wsId &&
                s.provider === provider &&
                s.accountScopeKey === accountScopeKey &&
                s.regionId === regionId &&
                s.imageId === imageId,
            )
            .map((s) => ({ id: s.id, status: s.status ?? null, isAvailable: Boolean(s.isAvailable) }));
        }
        if (sql.includes('FROM "IdempotentOperation"'))
          return table('idempotentOperation')
            .filter(
              (r) =>
                r.cloudWorkspaceId === values[0] &&
                r.toolName === 'web_range_instance_launch' &&
                r.status === 'succeeded' &&
                typeof r.result?.id === 'string',
            )
            .map((r) => ({
              cloudWorkspaceId: r.cloudWorkspaceId,
              actorUserId: r.actorUserId,
              idempotencyKey: r.idempotencyKey,
              rangeInstanceId: r.result.id,
            }));
        if (sql.includes('FROM "ProvisionJob"') && sql.includes('topologySnapshot'))
          return table('provisionJob')
            .filter((j) => j.cloudWorkspaceId === values[0])
            .sort((a, b) => toNum(b.createdAt) - toNum(a.createdAt));
        if (sql.includes('FOR UPDATE')) {
          if (sql.includes('"RangeInstance"')) {
            const i = table('rangeInstance').find((x) => x.id === values[0]);
            return i ? [{ id: i.id }] : [];
          }
          if (sql.includes('"ProvisionJob"')) {
            const j = table('provisionJob').find((x) => x.id === values[0]);
            return j ? [{ id: j.id }] : [];
          }
          return [{ id: values[0] ?? 'locked' }];
        }
        return /FROM "(?:Teaching|Paper|Question)|teaching_/.test(sql) ? [] : [{ '?column?': 1 }];
      },
      $executeRaw: async (q: any, ...raw: any[]) => {
        const sql = sqlText(q),
          values = queryVals(q, raw);
        if (sql.includes('INSERT INTO "CloudImageSnapshot"')) {
          const [wsId, provider, accountUid, accountScopeKey, regionId, scope, observedAt, rowsJson] = values,
            rows: Row[] = typeof rowsJson === 'string' ? JSON.parse(rowsJson) : [];
          for (const r of rows) {
            const ex = table('cloudImageSnapshot').find(
              (s) =>
                s.cloudWorkspaceId === wsId &&
                s.provider === provider &&
                s.accountScopeKey === accountScopeKey &&
                s.regionId === regionId &&
                s.scope === scope &&
                s.imageId === r.imageId,
            );
            if (ex) {
              if (!['Deleting', 'Deleted'].includes(ex.status ?? ''))
                Object.assign(ex, {
                  sourceImageName: r.sourceImageName,
                  osType: r.osType ?? null,
                  platform: r.platform ?? null,
                  architecture: r.architecture ?? null,
                  minimumSystemDiskSize: r.minimumSystemDiskSize ?? ex.minimumSystemDiskSize ?? null,
                  status: r.status ?? null,
                  isAvailable: r.isAvailable ?? true,
                  lastSyncedAt: observedAt,
                  updatedAt: new Date(),
                });
            } else
              table('cloudImageSnapshot').push(
                defaultRow('cloudImageSnapshot', {
                  cloudWorkspaceId: wsId,
                  provider,
                  accountUid,
                  accountScopeKey,
                  regionId,
                  scope,
                  imageId: r.imageId,
                  sourceImageName: r.sourceImageName,
                  osType: r.osType ?? null,
                  platform: r.platform ?? null,
                  architecture: r.architecture ?? null,
                  minimumSystemDiskSize: r.minimumSystemDiskSize ?? null,
                  status: r.status ?? null,
                  isAvailable: r.isAvailable ?? true,
                  lastSyncedAt: observedAt,
                }),
              );
          }
          return rows.length;
        }
        if (sql.includes('UPDATE "PlatformImageAsset"') && sql.includes('"sourceSnapshotId"=s.id')) {
          const [wsId, provider, accountScopeKey, regionId, scope, observedAt] = values;
          let updated = 0;
          for (const a of table('platformImageAsset')) {
            if (
              a.cloudWorkspaceId !== wsId ||
              a.provider !== provider ||
              a.accountScopeKey !== accountScopeKey ||
              a.regionId !== regionId ||
              a.sourceSnapshotId != null
            )
              continue;
            const snap = table('cloudImageSnapshot').find(
              (s) =>
                s.cloudWorkspaceId === wsId &&
                s.provider === provider &&
                s.accountScopeKey === accountScopeKey &&
                s.regionId === regionId &&
                s.scope === scope &&
                s.imageId === a.imageId &&
                toNum(s.lastSyncedAt) === toNum(observedAt),
            );
            if (snap) {
              a.sourceSnapshotId = snap.id;
              a.sourceScope = snap.scope;
              a.updatedAt = new Date();
              updated++;
            }
          }
          return updated;
        }
        if (sql.includes('UPDATE "RangeInstance" AS r SET "lastJobId"')) {
          const wsId = values[values.length - 1];
          let updated = 0;
          for (let i = 0; i + 1 < values.length - 1; i += 2) {
            const inst = table('rangeInstance').find(
              (r) => r.id === values[i] && r.cloudWorkspaceId === wsId,
            );
            if (inst) {
              inst.lastJobId = values[i + 1];
              inst.updatedAt = new Date();
              updated++;
            }
          }
          return updated;
        }
        if (sql.includes('jsonb_set') && sql.includes('"RangeInstance"')) {
          const [hostKey, entryJson, id, wsId, _h2, nativeId, expectedClaim] = values;
          const row = table('rangeInstance').find(
            (i) =>
              i.id === id &&
              i.cloudWorkspaceId === wsId &&
              i.status === 'running' &&
              isPlainObject(i.resourceSummary?.hostIds) &&
              Object.prototype.hasOwnProperty.call(i.resourceSummary.hostIds, hostKey) &&
              i.resourceSummary.hostIds[hostKey] === nativeId,
          );
          if (
            !row ||
            ('dnsVerification' in (row.resourceSummary ?? {}) &&
              !isPlainObject(row.resourceSummary.dnsVerification))
          )
            return 0;
          const prev = row.resourceSummary?.dnsVerification?.[hostKey];
          if (expectedClaim == null ? prev !== undefined : prev?.claimId !== expectedClaim) return 0;
          row.resourceSummary = {
            ...row.resourceSummary,
            dnsVerification: {
              ...(row.resourceSummary?.dnsVerification ?? {}),
              [hostKey]: JSON.parse(entryJson),
            },
          };
          row.updatedAt = new Date();
          return 1;
        }
        return 1;
      },
      $disconnect: async () => undefined,
    },
    {
      get(t: Row, p: string | symbol) {
        return typeof p !== 'string'
          ? undefined
          : p in t
            ? t[p]
            : p.startsWith('$') || p === 'then'
              ? undefined
              : (t[p] = makeDelegate(p));
      },
    },
  );

  const prisma = rawPrisma as PrismaService;
  return { prisma, adminTx: new AdminTransactionsService(prisma), store };
}
