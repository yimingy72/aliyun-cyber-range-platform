import { randomUUID } from 'node:crypto';
import { Prisma } from '@aliyun-cyber-range/database/generated/client';

import { AdminTransactionsService } from '../../src/database/admin-transactions.service';
import type { PrismaService } from '../../src/database/prisma.service';
import { getCurrentCloudWorkspaceId, getCurrentCloudWorkspaceScope } from '../../src/auth/cloud-workspace-scope';

type Row = Record<string, any>;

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

function cloneValue<T>(v: T): T {
  if (v === null || v === undefined || typeof v !== 'object') return v;
  if (v instanceof Date) return new Date(v.getTime()) as unknown as T;
  if (v instanceof Prisma.Decimal) return new Prisma.Decimal(v.toString()) as unknown as T;
  if (Array.isArray(v)) return v.map(cloneValue) as unknown as T;
  const out: Row = {};
  for (const [k, val] of Object.entries(v as Row)) out[k] = cloneValue(val);
  return out as T;
}

function isPlainObject(v: unknown): v is Record<string, any> {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Date) && !(v instanceof Prisma.Decimal);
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

function cmpScalar(a: unknown, b: unknown): number {
  if (typeof a === 'string' && typeof b === 'string') return a < b ? -1 : a > b ? 1 : 0;
  return toNum(a) - toNum(b);
}

function normalizeNull(v: unknown): unknown {
  if (v === Prisma.DbNull || v === Prisma.JsonNull || v === Prisma.AnyNull) return null;
  return v;
}

function expandWhere(where: Row | undefined): Row {
  if (!where) return {};
  const out: Row = {};
  for (const [k, v] of Object.entries(where)) {
    if (v === undefined) continue;
    if (k.includes('_') && isPlainObject(v) && !['AND', 'OR', 'NOT'].includes(k)) {
      Object.assign(out, v);
    } else {
      out[k] = v;
    }
  }
  return out;
}

function makePrismaError(code: string, message: string) {
  return new Prisma.PrismaClientKnownRequestError(message, { code, clientVersion: '6.0.0' });
}

export type PrismaStubStore = Record<string, Row[]>;

export function createPrismaStub() {
  const rawStore: PrismaStubStore = {};
  const store: PrismaStubStore = new Proxy(rawStore, {
    get(target, prop: string) {
      if (typeof prop !== 'string' || prop === 'then') return undefined;
      if (!(prop in target)) target[prop] = [];
      return target[prop];
    },
  });
  const table = (name: string): Row[] => (rawStore[name] ??= []);

  const currentWs = () => {
    const scope = getCurrentCloudWorkspaceScope();
    if (!scope || 'system' in scope) return null;
    return scope.cloudWorkspaceId;
  };
  const writeWs = () => getCurrentCloudWorkspaceId() ?? 'legacy-unbound';

  const matchesValue = (actual: any, cond: any): boolean => {
    if (cond === undefined) return true;
    if (cond === null) return actual === null || actual === undefined;
    if (!isPlainObject(cond)) {
      if (actual instanceof Date && cond instanceof Date) return actual.getTime() === cond.getTime();
      return actual === cond;
    }
    if ('path' in cond && Array.isArray(cond.path)) {
      let cur = actual;
      for (const key of cond.path) cur = cur != null && typeof cur === 'object' ? cur[key] : undefined;
      const { path: _p, ...rest } = cond;
      return matchesValue(cur, rest);
    }
    if ('equals' in cond) {
      return JSON.stringify(actual) === JSON.stringify(cond.equals);
    }
    if ('in' in cond && Array.isArray(cond.in)) return cond.in.includes(actual);
    if ('notIn' in cond && Array.isArray(cond.notIn)) return !cond.notIn.includes(actual);
    if ('not' in cond) return !matchesValue(actual, cond.not);
    if ('gt' in cond && !(actual != null && cmpScalar(actual, cond.gt) > 0)) return false;
    if ('gte' in cond && !(actual != null && cmpScalar(actual, cond.gte) >= 0)) return false;
    if ('lt' in cond && !(actual != null && cmpScalar(actual, cond.lt) < 0)) return false;
    if ('lte' in cond && !(actual != null && cmpScalar(actual, cond.lte) <= 0)) return false;
    if ('startsWith' in cond) {
      const prefix = String(cond.startsWith).replace(/\\_/g, '_');
      return typeof actual === 'string' && actual.startsWith(prefix);
    }
    if ('contains' in cond) return typeof actual === 'string' && actual.includes(String(cond.contains));
    return true;
  };

  const matchRow = (model: string, row: Row, where: Row | undefined): boolean => {
    const ws = currentWs();
    if (ws && !GLOBAL_MODELS.has(model) && row.cloudWorkspaceId !== ws) return false;
    const expanded = expandWhere(where);
    for (const [k, v] of Object.entries(expanded)) {
      if (v === undefined) continue;
      if (k === 'AND') {
        const list = Array.isArray(v) ? v : [v];
        if (!list.every((sub) => matchRow(model, row, sub))) return false;
        continue;
      }
      if (k === 'OR') {
        const list = Array.isArray(v) ? v : [v];
        if (!list.some((sub) => matchRow(model, row, sub))) return false;
        continue;
      }
      if (k === 'NOT') {
        const list = Array.isArray(v) ? v : [v];
        if (list.some((sub) => matchRow(model, row, sub))) return false;
        continue;
      }
      if (k === 'sourceSnapshot' && isPlainObject(v) && 'is' in v) {
        const snap = table('cloudImageSnapshot').find((s) => s.id === row.sourceSnapshotId);
        if (!snap || !matchRow('cloudImageSnapshot', snap, v.is)) return false;
        continue;
      }
      if (k === 'singleInstanceBatch' && isPlainObject(v) && 'is' in v) {
        const batch = table('singleInstanceBatch').find((b) => b.id === row.singleInstanceBatchId);
        if (!batch || !matchRow('singleInstanceBatch', batch, v.is)) return false;
        continue;
      }
      if (k === 'rangeInstance' && isPlainObject(v)) {
        const inst = table('rangeInstance').find((i) => i.id === row.rangeInstanceId);
        if (!inst || !matchRow('rangeInstance', inst, v)) return false;
        continue;
      }
      if (k === 'lastJob' && isPlainObject(v)) {
        const job = table('provisionJob').find((j) => j.id === row.lastJobId);
        if (!job || !matchRow('provisionJob', job, v)) return false;
        continue;
      }
      if (k === 'jobs' && isPlainObject(v)) {
        const jobs = table('provisionJob').filter((j) => j.rangeInstanceId === row.id);
        if ('none' in v && jobs.some((j) => matchRow('provisionJob', j, v.none))) return false;
        if ('some' in v && !jobs.some((j) => matchRow('provisionJob', j, v.some))) return false;
        continue;
      }
      if (k === 'teachingAttempt' && isPlainObject(v)) {
        const att = table('teachingAttempt').find((a) => a.id === row.teachingAttemptId);
        if (!att || !matchRow('teachingAttempt', att, v)) return false;
        continue;
      }
      if (!matchesValue(row[k], v)) return false;
    }
    return true;
  };

  const hydrate = (model: string, row: Row, args?: { include?: Row; select?: Row }): Row => {
    const out: Row = cloneValue(row);
    const inc = args?.include ?? {};
    const sel = args?.select;
    if (model === 'rangeTemplate') {
      if (inc.currentDraftVersion || sel?.currentDraftVersion) {
        out.currentDraftVersion = table('rangeTemplateVersion').find((v) => v.id === row.currentDraftVersionId) ?? null;
      }
      if (inc.currentPublishedVersion || sel?.currentPublishedVersion) {
        out.currentPublishedVersion = table('rangeTemplateVersion').find((v) => v.id === row.currentPublishedVersionId) ?? null;
      }
      if (inc.versions) {
        out.versions = table('rangeTemplateVersion').filter((v) => v.templateId === row.id);
      }
    }
    if (model === 'platformImageAsset' && inc.tags) {
      const links = table('platformImageAssetTag').filter((l) => l.assetId === row.id);
      out.tags = links
        .map((l) => ({ tag: table('platformImageTag').find((t) => t.id === l.tagId) }))
        .filter((e) => Boolean(e.tag))
        .sort((a, b) => String(a.tag!.name).localeCompare(String(b.tag!.name)));
    }
    if (model === 'singleInstanceBatch' && inc.instances) {
      out.instances = table('rangeInstance')
        .filter((i) => i.singleInstanceBatchId === row.id && matchRow('rangeInstance', i, undefined))
        .sort((a, b) => toNum(a.createdAt) - toNum(b.createdAt) || String(a.id).localeCompare(String(b.id)));
    }
    if (model === 'provisionJob' && (inc.stepLogs || sel?.stepLogs)) {
      const logWhere = isPlainObject(sel?.stepLogs) ? sel.stepLogs.where : isPlainObject(inc.stepLogs) ? inc.stepLogs.where : undefined;
      out.stepLogs = table('provisionJobStepLog')
        .filter((l) => l.jobId === row.id && matchRow('provisionJobStepLog', l, logWhere))
        .sort((a, b) => toNum(a.createdAt) - toNum(b.createdAt));
    }
    if (sel) {
      const picked: Row = {};
      for (const [k, v] of Object.entries(sel)) {
        if (v) picked[k] = out[k];
      }
      return picked;
    }
    return out;
  };

  const applyData = (model: string, row: Row, data: Row) => {
    for (const [k, raw] of Object.entries(data)) {
      if (raw === undefined) continue;
      if (model === 'platformImageAsset' && k === 'tags' && isPlainObject(raw)) {
        if (raw.deleteMany) {
          store.platformImageAssetTag = table('platformImageAssetTag').filter((l) => l.assetId !== row.id);
        }
        if (Array.isArray(raw.create)) {
          for (const entry of raw.create) {
            const tagId = entry?.tag?.connect?.id ?? entry?.tagId;
            if (!table('platformImageTag').some((t) => t.id === tagId)) {
              throw makePrismaError('P2003', `Tag not found: ${tagId}`);
            }
            table('platformImageAssetTag').push({ assetId: row.id, tagId });
          }
        }
        continue;
      }
      if (isPlainObject(raw) && typeof raw.increment === 'number') {
        row[k] = (typeof row[k] === 'number' ? row[k] : 0) + raw.increment;
      } else {
        row[k] = normalizeNull(raw);
      }
    }
    row.updatedAt = new Date();
  };

  const defaultRow = (model: string, data: Row): Row => {
    const now = new Date();
    const base: Row = {
      id: data.id ?? randomUUID(),
      createdAt: data.createdAt ?? now,
      updatedAt: data.updatedAt ?? now,
    };
    if (!GLOBAL_MODELS.has(model)) base.cloudWorkspaceId = data.cloudWorkspaceId ?? writeWs();
    if (model === 'platformUser') Object.assign(base, { loginUsername: String(data.username ?? data.id ?? '').toLowerCase(), role: 'user', status: 'active', isPlatformManager: false, lifecycleType: 'staff', accountDeletedAt: null, accessBlockReasons: [], classEnrollments: [], roleAssignments: [], classTeacherSeats: [], cloudWorkspaceId: currentWs() ?? null, selectedCloudWorkspaceId: null });
    if (model === 'rangeTemplate') Object.assign(base, { revision: 1, currentDraftVersionId: null, currentPublishedVersionId: null, visibility: 'private', description: null });
    if (model === 'rangeInstance') Object.assign(base, { draftRevision: 0, status: 'draft', cloudProvider: 'alibaba_cloud', ownerUserId: null, creatorUserId: null, instanceMode: 'range', lastJobId: null, errorSummary: null, accessEntry: null, resourceSummary: null, singleInstanceConfig: null, singleInstanceBatchId: null, teachingAttemptId: null, teachingPaperItemId: null, expiresAt: null, powerControl: null, allocatedCidr: null, templateId: null, sourceTemplateVersionId: null, templateNameSnapshot: null, templateSlugSnapshot: null, templateVersionSnapshot: null, templateModulePathSnapshot: null, runtimeTopologyGraph: null, runtimeScenarioTemplateSpec: null, runtimeCompiledProvisionSpec: null, runtimeCredentials: null, draftTopologyGraph: null, draftTopologySpec: null, draftScenarioTemplateSpec: null, draftCompiledProvisionSpec: null, draftUpdatedBy: null, draftUpdatedAt: null });
    if (model === 'provisionJob') Object.assign(base, { status: 'pending', retryCount: 0, startedAt: null, finishedAt: null, errorSummary: null, topologySnapshot: null, availableAt: data.availableAt ?? now });
    if (model === 'platformImageAsset') Object.assign(base, { enabled: true, visibility: 'private', ownerUserId: null, creatorUserId: null, sourceSnapshotId: null, defaultHostName: null, defaultPassword: null, description: null });
    if (model === 'cloudImageSnapshot') Object.assign(base, { isAvailable: true, status: 'Available', osType: null, platform: null, architecture: null, minimumSystemDiskSize: null });
    if (model === 'packedImageArtifact') Object.assign(base, { status: 'pending', imageId: null, sourceSnapshotId: null, platformImageAssetId: null, backingSnapshotIds: [], deletedSnapshotIds: [], cloudImageDeletedAt: null, completedAt: null, lastPolledAt: null, errorMessage: null, leaseToken: null, leaseExpiresAt: null, sourceSnapshotBaseline: null, assetConfigCiphertext: null });
    if (model === 'imageImportJob') Object.assign(base, { cloudProvider: 'alibaba_cloud', status: 'awaiting_upload', imageId: null, taskId: null, sourceSnapshotId: null, platformImageAssetId: null, backingSnapshotIds: [], deletedSnapshotIds: [], uploadCompletedAt: null, submissionRejected: false, lastPolledAt: null, cloudImageDeletedAt: null, snapshotCleanupCompletedAt: null, temporaryObjectDeletedAt: null, leaseToken: null, leaseExpiresAt: null, errorMessage: null, sourceObjectProof: null });
    if (model === 'operationConfirmation') Object.assign(base, { consumedAt: null, oauthClientId: null });
    if (model === 'idempotentOperation') Object.assign(base, { status: 'in_progress', result: null, errorCode: null });
    if (model === 'billingLedgerResource') Object.assign(base, { releasedAt: null, ownerUserId: null, rangeInstanceId: null, singleInstanceBatchId: null, platformImageAssetId: null, sourceProvisionJobId: null, tagsSnapshot: {} });
    applyData(model, base, data);
    if ((model === 'billingLineItem' || model === 'billingAnomaly') && base.pretaxAmount != null && !(base.pretaxAmount instanceof Prisma.Decimal)) {
      base.pretaxAmount = new Prisma.Decimal(String(base.pretaxAmount));
    }
    if ((model === 'billingLineItem' || model === 'billingAnomaly') && typeof base.billingDate === 'string') {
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
        if (!k) continue;
        const dir = isPlainObject(dirRaw) ? dirRaw.sort : dirRaw;
        const av = a[k], bv = b[k];
        if (av === bv) continue;
        if (av == null) return isPlainObject(dirRaw) && dirRaw.nulls === 'first' ? -1 : 1;
        if (bv == null) return isPlainObject(dirRaw) && dirRaw.nulls === 'first' ? 1 : -1;
        const cmp = av instanceof Date || bv instanceof Date || typeof av === 'number'
          ? toNum(av) - toNum(bv)
          : String(av).localeCompare(String(bv));
        if (cmp !== 0) return dir === 'desc' ? -cmp : cmp;
      }
      return 0;
    });
  };

  const makeDelegate = (model: string) => ({
    findMany: async (args: Row = {}) => {
      let rows = table(model).filter((r) => matchRow(model, r, args.where));
      rows = sortRows(rows, args.orderBy);
      if (typeof args.take === 'number') rows = rows.slice(0, args.take);
      return rows.map((r) => hydrate(model, r, args));
    },
    findFirst: async (args: Row = {}) => {
      let rows = table(model).filter((r) => matchRow(model, r, args.where));
      rows = sortRows(rows, args.orderBy);
      return rows[0] ? hydrate(model, rows[0], args) : null;
    },
    findUnique: async (args: Row) => {
      const row = table(model).find((r) => matchRow(model, r, args.where));
      return row ? hydrate(model, row, args) : null;
    },
    findUniqueOrThrow: async (args: Row) => {
      const row = table(model).find((r) => matchRow(model, r, args.where));
      if (!row) throw makePrismaError('P2025', `${model} record not found`);
      return hydrate(model, row, args);
    },
    count: async (args: Row = {}) => table(model).filter((r) => matchRow(model, r, args.where)).length,
    create: async (args: Row) => {
      const row = defaultRow(model, args.data ?? {});
      if (model === 'platformImageTag' && table(model).some((r) => r.normalizedName === row.normalizedName && r.cloudWorkspaceId === row.cloudWorkspaceId)) {
        throw makePrismaError('P2002', 'Duplicate platform image tag');
      }
      if (model === 'idempotentOperation' && table(model).some((r) => r.cloudWorkspaceId === row.cloudWorkspaceId && r.actorUserId === row.actorUserId && r.toolName === row.toolName && r.idempotencyKey === row.idempotencyKey)) {
        throw makePrismaError('P2002', 'Duplicate idempotent operation');
      }
      if (model === 'rangeTemplate' && table(model).some((r) => r.cloudWorkspaceId === row.cloudWorkspaceId && r.slug === row.slug)) {
        throw makePrismaError('P2002', 'Duplicate range template slug');
      }
      table(model).push(row);
      return hydrate(model, row, args);
    },
    createMany: async (args: Row) => {
      const items: Row[] = Array.isArray(args.data) ? args.data : [args.data];
      for (const item of items) table(model).push(defaultRow(model, item));
      return { count: items.length };
    },
    update: async (args: Row) => {
      const row = table(model).find((r) => matchRow(model, r, args.where));
      if (!row) throw makePrismaError('P2025', `${model} record not found for update`);
      applyData(model, row, args.data ?? {});
      return hydrate(model, row, args);
    },
    updateMany: async (args: Row) => {
      const rows = table(model).filter((r) => matchRow(model, r, args.where));
      for (const row of rows) applyData(model, row, args.data ?? {});
      return { count: rows.length };
    },
    upsert: async (args: Row) => {
      const existing = table(model).find((r) => matchRow(model, r, args.where));
      if (existing) {
        applyData(model, existing, args.update ?? {});
        return hydrate(model, existing, args);
      }
      const created = defaultRow(model, args.create ?? {});
      table(model).push(created);
      return hydrate(model, created, args);
    },
    delete: async (args: Row) => {
      const idx = table(model).findIndex((r) => matchRow(model, r, args.where));
      if (idx < 0) throw makePrismaError('P2025', `${model} record not found for delete`);
      const [removed] = table(model).splice(idx, 1);
      if (model === 'platformImageTag') {
        store.platformImageAssetTag = table('platformImageAssetTag').filter((l) => l.tagId !== removed.id);
      }
      return hydrate(model, removed, args);
    },
    deleteMany: async (args: Row = {}) => {
      const kept: Row[] = [];
      let count = 0;
      for (const r of table(model)) {
        if (matchRow(model, r, args.where)) {
          count += 1;
          if (model === 'platformImageTag') {
            store.platformImageAssetTag = table('platformImageAssetTag').filter((l) => l.tagId !== r.id);
          }
        } else {
          kept.push(r);
        }
      }
      store[model] = kept;
      return { count };
    },
  });

  const sqlText = (query: any) => (Array.isArray(query) ? query.join(' ') : String(query?.strings?.join(' ') ?? query ?? ''));
  const flattenSqlValues = (input: any[]): any[] => {
    const out: any[] = [];
    for (const v of input) {
      if (v && typeof v === 'object' && Array.isArray(v.strings) && Array.isArray(v.values)) {
        out.push(...flattenSqlValues(v.values));
      } else {
        out.push(v);
      }
    }
    return out;
  };

  const heldTryLocks = new Set<string>();
  const blockingLockTails = new Map<string, Promise<void>>();
  let activeTxCount = 0;

  const makeTxClient = (acquiredTryLocks: string[], releaseBlockers: Array<() => void>): any => new Proxy(
    {
      $queryRaw: async (query: any, ...rawValues: any[]) => {
        const sql = sqlText(query);
        const values = flattenSqlValues(Array.isArray(query) ? rawValues : Array.isArray(query?.values) ? query.values : rawValues);
        if (sql.includes('pg_try_advisory_xact_lock')) {
          const key = values.map(String).join(':');
          if (heldTryLocks.has(key)) return [{ acquired: false }];
          heldTryLocks.add(key);
          acquiredTryLocks.push(key);
          return [{ acquired: true }];
        }
        return rawPrisma.$queryRaw(query, ...rawValues);
      },
      $executeRaw: async (query: any, ...rawValues: any[]) => {
        const sql = sqlText(query);
        const values = flattenSqlValues(Array.isArray(query) ? rawValues : Array.isArray(query?.values) ? query.values : rawValues);
        if (sql.includes('pg_advisory_xact_lock')) {
          const key = values.map(String).join(':') || 'global';
          const prev = blockingLockTails.get(key) ?? Promise.resolve();
          let release!: () => void;
          const next = new Promise<void>((resolve) => { release = resolve; });
          blockingLockTails.set(key, next);
          await prev;
          releaseBlockers.push(() => {
            release();
            if (blockingLockTails.get(key) === next) blockingLockTails.delete(key);
          });
          return 1;
        }
        return rawPrisma.$executeRaw(query, ...rawValues);
      },
    },
    {
      get(target: Record<string, any>, prop: string | symbol) {
        if (typeof prop !== 'string') return undefined;
        if (prop in target) return target[prop];
        return rawPrisma[prop];
      },
    },
  );

  const rawPrisma: any = new Proxy(
    {
      $transaction: async <T>(work: (tx: any) => Promise<T>): Promise<T> => {
        if (typeof work !== 'function') return Promise.all(work as any) as unknown as T;
        const acquiredTryLocks: string[] = [];
        const releaseBlockers: Array<() => void> = [];
        const canSnapshot = activeTxCount === 0;
        const snapshot = canSnapshot ? Object.fromEntries(Object.entries(rawStore).map(([k, v]) => [k, v.map((r) => ({ ...r }))])) : null;
        activeTxCount += 1;
        const tx = makeTxClient(acquiredTryLocks, releaseBlockers);
        try {
          return await work(tx);
        } catch (err) {
          if (snapshot && activeTxCount === 1) {
            for (const k of Object.keys(rawStore)) delete rawStore[k];
            for (const [k, v] of Object.entries(snapshot)) rawStore[k] = v;
          }
          throw err;
        } finally {
          activeTxCount -= 1;
          for (const key of acquiredTryLocks) heldTryLocks.delete(key);
          for (const rel of releaseBlockers) rel();
        }
      },
      $queryRaw: async (query: any, ...rawValues: any[]) => {
        const sql = sqlText(query);
        const values = flattenSqlValues(Array.isArray(query) ? rawValues : Array.isArray(query?.values) ? query.values : rawValues);
        if (sql.includes('pg_try_advisory_xact_lock')) return [{ acquired: true }];
        if (sql.includes('FROM "CloudImageSnapshot"')) {
          const [wsId, provider, accountScopeKey, regionId, imageId] = values;
          return table('cloudImageSnapshot')
            .filter((s) => s.cloudWorkspaceId === wsId && s.provider === provider && s.accountScopeKey === accountScopeKey && s.regionId === regionId && s.imageId === imageId)
            .map((s) => ({ id: s.id, status: s.status ?? null, isAvailable: Boolean(s.isAvailable) }));
        }
        if (sql.includes('FROM "IdempotentOperation"')) {
          const ws = values[0];
          return table('idempotentOperation')
            .filter((r) => r.cloudWorkspaceId === ws && r.toolName === 'web_range_instance_launch' && r.status === 'succeeded' && typeof r.result?.id === 'string')
            .map((r) => ({ cloudWorkspaceId: r.cloudWorkspaceId, actorUserId: r.actorUserId, idempotencyKey: r.idempotencyKey, rangeInstanceId: r.result.id }));
        }
        if (sql.includes('FROM "ProvisionJob"') && sql.includes('topologySnapshot')) {
          const ws = values[0];
          return table('provisionJob')
            .filter((j) => j.cloudWorkspaceId === ws)
            .sort((a, b) => toNum(b.createdAt) - toNum(a.createdAt));
        }
        if (sql.includes('FOR UPDATE')) {
          if (sql.includes('"RangeInstance"')) {
            const inst = table('rangeInstance').find((i) => i.id === values[0]);
            return inst ? [{ id: inst.id }] : [];
          }
          if (sql.includes('"ProvisionJob"')) {
            const job = table('provisionJob').find((j) => j.id === values[0]);
            return job ? [{ id: job.id }] : [];
          }
          return [{ id: values[0] ?? 'locked' }];
        }
        if (sql.includes('FROM "Teaching') || sql.includes('FROM "Paper') || sql.includes('FROM "Question') || sql.includes('teaching_')) {
          return [];
        }
        return [{ '?column?': 1 }];
      },
      $executeRaw: async (query: any, ...rawValues: any[]) => {
        const sql = sqlText(query);
        const values = flattenSqlValues(Array.isArray(query) ? rawValues : Array.isArray(query?.values) ? query.values : rawValues);
        if (sql.includes('INSERT INTO "CloudImageSnapshot"')) {
          const [wsId, provider, accountUid, accountScopeKey, regionId, scope, observedAt, rowsJson] = values;
          const rows: Row[] = typeof rowsJson === 'string' ? JSON.parse(rowsJson) : [];
          for (const r of rows) {
            const existing = table('cloudImageSnapshot').find(
              (s) => s.cloudWorkspaceId === wsId && s.provider === provider && s.accountScopeKey === accountScopeKey && s.regionId === regionId && s.scope === scope && s.imageId === r.imageId,
            );
            if (existing) {
              if (!['Deleting', 'Deleted'].includes(existing.status ?? '')) {
                Object.assign(existing, {
                  sourceImageName: r.sourceImageName,
                  osType: r.osType ?? null,
                  platform: r.platform ?? null,
                  architecture: r.architecture ?? null,
                  minimumSystemDiskSize: r.minimumSystemDiskSize ?? existing.minimumSystemDiskSize ?? null,
                  status: r.status ?? null,
                  isAvailable: r.isAvailable ?? true,
                  lastSyncedAt: observedAt,
                  updatedAt: new Date(),
                });
              }
            } else {
              table('cloudImageSnapshot').push(defaultRow('cloudImageSnapshot', {
                cloudWorkspaceId: wsId, provider, accountUid, accountScopeKey, regionId, scope,
                imageId: r.imageId, sourceImageName: r.sourceImageName, osType: r.osType ?? null,
                platform: r.platform ?? null, architecture: r.architecture ?? null,
                minimumSystemDiskSize: r.minimumSystemDiskSize ?? null, status: r.status ?? null,
                isAvailable: r.isAvailable ?? true, lastSyncedAt: observedAt,
              }));
            }
          }
          return rows.length;
        }
        if (sql.includes('UPDATE "PlatformImageAsset"') && sql.includes('"sourceSnapshotId"=s.id')) {
          const [wsId, provider, accountScopeKey, regionId, scope, observedAt] = values;
          let updated = 0;
          for (const asset of table('platformImageAsset')) {
            if (asset.cloudWorkspaceId !== wsId || asset.provider !== provider || asset.accountScopeKey !== accountScopeKey || asset.regionId !== regionId || asset.sourceSnapshotId != null) continue;
            const snap = table('cloudImageSnapshot').find(
              (s) => s.cloudWorkspaceId === wsId && s.provider === provider && s.accountScopeKey === accountScopeKey && s.regionId === regionId && s.scope === scope && s.imageId === asset.imageId && toNum(s.lastSyncedAt) === toNum(observedAt),
            );
            if (snap) {
              asset.sourceSnapshotId = snap.id;
              asset.sourceScope = snap.scope;
              asset.updatedAt = new Date();
              updated += 1;
            }
          }
          return updated;
        }
        if (sql.includes('UPDATE "RangeInstance" AS r SET "lastJobId"')) {
          const wsId = values[values.length - 1];
          let updated = 0;
          for (let i = 0; i + 1 < values.length - 1; i += 2) {
            const inst = table('rangeInstance').find((r) => r.id === values[i] && r.cloudWorkspaceId === wsId);
            if (inst) {
              inst.lastJobId = values[i + 1];
              inst.updatedAt = new Date();
              updated += 1;
            }
          }
          return updated;
        }
        if (sql.includes('jsonb_set') && sql.includes('"RangeInstance"')) {
          const [hostKey, entryJson, id, wsId, _h2, nativeId, expectedClaim] = values;
          const row = table('rangeInstance').find(
            (i) => i.id === id && i.cloudWorkspaceId === wsId && i.status === 'running'
              && isPlainObject(i.resourceSummary?.hostIds)
              && Object.prototype.hasOwnProperty.call(i.resourceSummary.hostIds, hostKey)
              && i.resourceSummary.hostIds[hostKey] === nativeId,
          );
          if (!row) return 0;
          if ('dnsVerification' in (row.resourceSummary ?? {}) && !isPlainObject(row.resourceSummary.dnsVerification)) return 0;
          const prev = row.resourceSummary?.dnsVerification?.[hostKey];
          if (expectedClaim == null ? prev !== undefined : prev?.claimId !== expectedClaim) return 0;
          row.resourceSummary = { ...row.resourceSummary, dnsVerification: { ...(row.resourceSummary?.dnsVerification ?? {}), [hostKey]: JSON.parse(entryJson) } };
          row.updatedAt = new Date();
          return 1;
        }
        if (sql.includes('pg_advisory_xact_lock')) {
          return 1;
        }
        return 1;
      },
      $disconnect: async () => undefined,
    },
    {
      get(target: Record<string, any>, prop: string | symbol) {
        if (typeof prop !== 'string') return undefined;
        if (prop in target) return target[prop];
        if (prop.startsWith('$') || prop === 'then') return undefined;
        target[prop] = makeDelegate(prop);
        return target[prop];
      },
    },
  );

  const prisma = rawPrisma as PrismaService;
  const adminTx = new AdminTransactionsService(prisma);
  return { prisma, adminTx, store };
}
