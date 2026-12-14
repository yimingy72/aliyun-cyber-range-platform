import { teachingCreatorSql } from './teaching-instance-origin';
import { Prisma } from '@aliyun-cyber-range/database/generated/client';
import { BillingDecimal, parseBillingAmount } from '../admin/billing-amount';
import { billingExpenseScope } from '../admin/billing-expense-scope';
import { billingInstanceIdentityTagsAgree, parseAliyunBillingTags } from '../admin/billing-tagging';
import type { BillingLedgerResourceRecord } from '../admin/admin.repository';
import { billRegionConflict, billRegionId, classifyPlatformBillLine, classifyTencentBillLine, isAlibabaBillingPayload, isTencentBillingPayload, ledgerBillingDateMatches, tencentBillRegionId } from '../admin/billing-platform-scope';
import { currentBillingSyncBatchId, readPlatformBillingStartedAt } from '../admin/billing-current-scope';

export type TeachingBillingView = 'classes' | 'learners' | 'items';
export type TeachingBillingQuery = { view: TeachingBillingView; classId?: string; learnerId?: string; taskId?: string;
  billCycle?: string; mode?: 'single' | 'range'; status?: TeachingBillingItem['status']; page: number; pageSize: number };
// null is the verified whole workspace grant. An empty array grants no classes.
export type TeachingBillingScope = { workspaceId: string; classIds: readonly string[] | null };
export type TeachingBillingAmounts = { currency: string; amount: string }[];
export type TeachingBillingSummary = { classId: string; className: string; learnerId: string | null; username: string | null;
  taskCount: number; environmentCount: number; lineCount: number; pendingCount: number; reviewCount: number; sharedCount: number;
  amounts: TeachingBillingAmounts; latestLineUpdatedAt: string | null };
export type TeachingBillingItem = { classId: string; className: string; learnerId: string | null; username: string | null;
  taskId: string | null; taskTitle: string | null; instanceId: string | null; instanceName: string | null; round: number | null; questionTitle: string | null;
  status: 'billed' | 'pending' | 'shared' | 'needs_review'; resourceType: string | null; billItem: string | null;
  billCycle: string | null; billingDate: string | null; sourceFingerprint: string | null; amount: string | null; currency: string | null };
export type TeachingBillingPage = {
  view: TeachingBillingView;
  items: (TeachingBillingSummary | TeachingBillingItem)[];
  total: number;
  page: number;
  pageSize: number;
  billingMode?: 'public_cloud' | 'private_cloud_unbilled';
  currency?: string;
  totalAmount?: string;
  notice?: string;
};
export const OPENSTACK_TEACHING_BILLING_NOTICE = '私有云 OpenStack 工作空间不计费（零公有云账单费用）。';

type Tx = Prisma.TransactionClient;
type Environment = { classId: string; className: string; learnerId: string; username: string; taskId: string; taskTitle: string;
  instanceId: string; instanceName: string; round: number; questionTitle: string; owned: boolean; createdAt: Date };
type Ledger = BillingLedgerResourceRecord & { sourceValid: boolean; currentBirth: Date; instanceId: string };
type Fee = Prisma.BillingLineItemGetPayload<{}>;
const supportedTypes = ['ecs', 'disk', 'eip', 'nat_gateway', 'snat_entry', 'dnat_entry'] as const;
const groupKey = (classId: string, learnerId?: string | null) => JSON.stringify([classId, learnerId ?? null]);

export function environments(scope: TeachingBillingScope, q: TeachingBillingQuery) {
  const classes = scope.classIds === null ? Prisma.empty : scope.classIds.length ? Prisma.sql`AND t."classId" IN (${Prisma.join([...scope.classIds])})` : Prisma.sql`AND FALSE`;
  return Prisma.sql`SELECT i.id AS "instanceId", i.name AS "instanceName", i."createdAt", a.number AS round,
    t.id AS "taskId", t.title AS "taskTitle", t."classId", t."className", a."userId" AS "learnerId", p.username,
    COALESCE(frozen.title, '待核对') AS "questionTitle",
    COALESCE(i."ownerUserId" = a."userId" AND ${teachingCreatorSql} AND pi."paperVersionId" = COALESCE(s."paperVersionId", t."paperVersionId")
      AND v.type = 'practical' AND frozen.title IS NOT NULL, FALSE) AS owned
  FROM "RangeInstance" i JOIN "TheoryAssessmentAttempt" a ON a.id = i."teachingAttemptId"
  JOIN "TheoryAssessmentParticipant" p ON (p."taskId",p."userId") = (a."taskId",a."userId")
  JOIN "TheoryAssessmentTask" t ON t.id = p."taskId"
  JOIN "TeachingClass" c ON c.id = t."classId" AND c."cloudWorkspaceId" = i."cloudWorkspaceId"
  LEFT JOIN "TheoryAssessmentPaperSnapshot" s ON (s."taskId", s.revision) = (a."taskId", a."paperRevision")
  LEFT JOIN "TheoryPaperItem" pi ON pi.id = i."teachingPaperItemId"
  LEFT JOIN "TheoryQuestionVersion" v ON v.id = pi."questionVersionId"
  LEFT JOIN LATERAL (SELECT entry->>'title' AS title FROM jsonb_array_elements(
    CASE WHEN jsonb_typeof(COALESCE(s.questions, t.questions)) = 'array' THEN COALESCE(s.questions, t.questions) ELSE '[]'::jsonb END
  ) entry
    WHERE entry->>'id' = pi.id AND entry->>'type' = 'practical' LIMIT 1) frozen ON TRUE
  WHERE i."cloudWorkspaceId" = ${scope.workspaceId} AND t."publishedAt" IS NOT NULL AND (i."teachingPaperItemId" IS NOT NULL OR (${teachingCreatorSql} AND i."ownerUserId" = a."userId")) ${classes}
    ${q.mode ? Prisma.sql`AND i."instanceMode" = ${q.mode}::"RangeInstanceMode"` : Prisma.empty}
    ${q.classId ? Prisma.sql`AND t."classId" = ${q.classId}` : Prisma.empty}
    ${q.learnerId ? Prisma.sql`AND a."userId" = ${q.learnerId}` : Prisma.empty}
    ${q.taskId ? Prisma.sql`AND t.id = ${q.taskId}` : Prisma.empty}
    ${q.billCycle ? Prisma.sql`AND ( (i."createdAt" < ((to_date(${q.billCycle},'YYYY-MM') + interval '1 month') AT TIME ZONE 'Asia/Shanghai' AT TIME ZONE 'UTC')
      AND (i.status <> 'destroyed' OR i."updatedAt" >= (to_date(${q.billCycle},'YYYY-MM')::timestamp AT TIME ZONE 'Asia/Shanghai' AT TIME ZONE 'UTC')))
      OR EXISTS (SELECT 1 FROM "BillingLedgerResource" l JOIN "BillingLineItem" f ON f."matchedLedgerId" = l.id
        WHERE l."rangeInstanceId" = i.id AND l."cloudWorkspaceId" = i."cloudWorkspaceId" AND f."cloudWorkspaceId" = i."cloudWorkspaceId" AND f."billCycle" = ${q.billCycle}))` : Prisma.empty}`;
}

async function environmentLedgers(tx: Tx, workspaceId: string, ids: string[]) {
  // Do not select credentials from the frozen instance configuration. Tencent requires its independent creation inventory.
  return tx.$queryRaw<Ledger[]>(Prisma.sql`SELECT l.*, i.id AS "instanceId",
    greatest(l."billingStartAt", j."createdAt") AS "currentBirth",
    coalesce(l."cloudProvider" = i."cloudProvider" AND l."cloudProvider" = w.provider AND l."cloudAccountUid" = w."accountUid"
      AND j."rangeInstanceId" = i.id AND j."cloudWorkspaceId" = i."cloudWorkspaceId" AND j."jobType" IN ('create','retry','update')
      AND (j."jobType" <> 'create' OR j."triggeredBy" = i."creatorUserId")
      AND j."createdAt" <= l."createdAt" 
      AND l."singleInstanceBatchId" IS NOT DISTINCT FROM i."singleInstanceBatchId" AND l."regionId" <> ''
      AND cfg->>'cloudAccountUid' = l."cloudAccountUid" AND cfg->>'regionId' = l."regionId"
      AND coalesce(cfg->>'cloudAccountContextId','') <> '' AND (cfg->>'provider' IS NULL OR cfg->>'provider' = l."cloudProvider"::text)
      AND (i."instanceMode" <> 'single' OR j."jobType" <> 'create' OR coalesce(cfg->>'nativeCreateJobId',cfg->>'opentofuCreateJobId',j.id) = j.id)
      AND (l."cloudProvider" <> 'tencent_cloud' OR EXISTS ( SELECT 1 FROM "ProvisionJobStepLog" log
        CROSS JOIN LATERAL (SELECT CASE WHEN pg_input_is_valid(log.message,'jsonb') THEN log.message::jsonb ELSE '{}'::jsonb END AS inv) inventory
        WHERE log."jobId"=j.id AND log."cloudWorkspaceId"=w.id AND log.status='succeeded' AND log."stepName"='platform_billing_creation_inventory'
          AND log."createdAt"<=l."createdAt" AND inv @> jsonb_build_object('version',1,'cloudProvider','tencent_cloud','cloudWorkspaceId',w.id,
           'rangeInstanceId',i.id,'sourceJobId',j.id,'ownerUserId',i."ownerUserId",'executionContext',jsonb_build_object('provider','tencent_cloud',
           'cloudAccountContextId',cfg->>'cloudAccountContextId','cloudAccountUid',l."cloudAccountUid",'regionId',l."regionId",'zoneId',cfg->>'zoneId'),
           'resources',jsonb_build_array(jsonb_build_object('cloudResourceId',l."cloudResourceId",'cloudResourceType',l."cloudResourceType"))) )),false) AS "sourceValid"
    FROM "RangeInstance" i JOIN "BillingLedgerResource" l ON l."rangeInstanceId"=i.id AND l."cloudWorkspaceId"=i."cloudWorkspaceId"
    JOIN "CloudWorkspace" w ON w.id=i."cloudWorkspaceId" LEFT JOIN "ProvisionJob" j ON j.id=l."sourceProvisionJobId"
    CROSS JOIN LATERAL (SELECT coalesce(nullif(i."singleInstanceConfig",'null'::jsonb),i."resourceSummary"->'executionContext') AS cfg) binding
    WHERE i."cloudWorkspaceId"=${workspaceId} AND i.id IN (${Prisma.join(ids)})
      AND l."platformImageAssetId" IS NULL AND l."cloudResourceType"::text IN (${Prisma.join([...supportedTypes])}) ORDER BY i.id,l.id`);
}

function feeMatches(f: Fee, l: Ledger) {
  if (f.cloudProvider === 'openstack' || l.cloudProvider === 'openstack') return false;
  if (f.cloudProvider !== l.cloudProvider || f.cloudAccountUid !== l.cloudAccountUid || f.matchedLedgerId !== l.id ||
    f.cloudResourceId !== l.cloudResourceId || f.cloudResourceType !== l.cloudResourceType || !f.sourceFingerprint.trim() || !f.currency.trim()) return false;
  const raw = f.rawPayload;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  const day = f.billingDate.toISOString().slice(0, 10);
  if (f.cloudProvider === 'tencent_cloud') {
    const source = classifyTencentBillLine(raw), index = raw.__platformBillingComponentIndex;
    const component = typeof index === 'number' && Number.isSafeInteger(index) && Array.isArray(raw.ComponentSet) ? raw.ComponentSet[index] : null;
    return isTencentBillingPayload(raw) && raw.OwnerUin === l.cloudAccountUid && raw.PayerUin === l.cloudAccountUid
      && raw.ResourceId === l.cloudResourceId && tencentBillRegionId(raw) === l.regionId && raw.BillDay === `${day} 00:00:00`
      && raw.BillMonth === `${f.billCycle}-01 00:00:00` && source.kind === 'direct' && source.cloudResourceType === l.cloudResourceType
      && component && typeof component === 'object' && !Array.isArray(component) && typeof component.RealCost === 'string'
      && /^-?\d+(?:\.\d+)?$/.test(component.RealCost) && f.pretaxAmount.equals(component.RealCost) && f.currency === 'CNY'
      && raw.BusinessCode === f.productCode && (!raw.Currency || raw.Currency === 'CNY') && (!component.Currency || component.Currency === 'CNY')
      && ledgerBillingDateMatches(l, day, raw.__platformPostReleaseCharge === true);
  }
  const classified = classifyPlatformBillLine(raw);
  if (raw.PretaxAmount != null) {
    const value = parseBillingAmount(raw.PretaxAmount);
    if (!value || !f.pretaxAmount.equals(value)) return false;
  }
  return isAlibabaBillingPayload(raw) && (!raw.Currency || raw.Currency === f.currency) && evidenceAgrees(l, parseAliyunBillingTags(raw.Tag)) && (!raw.OwnerID || String(raw.OwnerID) === l.cloudAccountUid)
    && (!raw.BillAccountID || String(raw.BillAccountID) === l.cloudAccountUid) && (!raw.SplitAccountID || String(raw.SplitAccountID) === l.cloudAccountUid) && (!raw.BillingDate || raw.BillingDate === day)
    && (!raw.ProductCode || raw.ProductCode === f.productCode) && !billRegionConflict(raw) && (!billRegionId(raw) || billRegionId(raw) === l.regionId)
    && classified.kind === 'direct' && classified.cloudResourceId === f.cloudResourceId && classified.cloudResourceType === f.cloudResourceType
    && ledgerBillingDateMatches(l, day, raw.Item === 'Refund' || raw.Item === 'Adjustment' || raw.__platformPostReleaseCharge === true);
}

function entry(e: Environment, status: TeachingBillingItem['status'], ledger?: Ledger, fee?: Fee): TeachingBillingItem {
  const attributed = status === 'billed' || status === 'pending';
  return { classId: e.classId, className: e.className, learnerId: attributed ? e.learnerId : null, username: attributed ? e.username : null,
    taskId: attributed ? e.taskId : null, taskTitle: attributed ? e.taskTitle : null, instanceId: attributed ? e.instanceId : null,
    instanceName: attributed ? e.instanceName : null, round: attributed ? e.round : null, questionTitle: attributed ? e.questionTitle : null,
    status, resourceType: attributed && ledger ? ledger.cloudResourceType : null, billItem: fee?.billItem ?? null,
    billingDate: fee?.billingDate.toISOString().slice(0, 10) ?? null, billCycle: fee?.billCycle ?? null,
    sourceFingerprint: fee?.sourceFingerprint ?? null, amount: fee?.pretaxAmount.toFixed() ?? null, currency: fee?.currency ?? null };
}

function evidenceAgrees(l: Ledger, tags = l.tagsSnapshot) {
  return Boolean(tags && typeof tags === 'object' && !Array.isArray(tags) && billingInstanceIdentityTagsAgree(l, tags)
    && (tags.PlatformCreateJobId === undefined || tags.PlatformCreateJobId === l.sourceProvisionJobId));
}

const physicalKey = (l: { cloudProvider?: string; cloudAccountUid?: string | null; cloudResourceType: string; cloudResourceId: string }) =>
  JSON.stringify([l.cloudProvider, l.cloudAccountUid, l.cloudResourceType, l.cloudResourceId]);

async function readBatch(tx: Tx, workspaceId: string, environments: Environment[], cycle: string | undefined,
  epoch: Date | null, emit: (e: Environment, item: TeachingBillingItem, updatedAt?: Date) => void) {
  const byId = new Map(environments.map(e => [e.instanceId, e]));
  const ledgers = await environmentLedgers(tx, workspaceId, [...byId.keys()]);
  const tracked = ledgers.filter(l => !epoch || l.currentBirth >= epoch);
  const byLedger = new Map(tracked.map(l => [l.id, l]));
  const known = new Set(ledgers.map(l => l.instanceId));
  const hasLine = new Set<string>(), ambiguous = new Set<string>();
  const pendingOrReview = (e: Environment, state: 'needs_review' | 'shared' | 'pending', l?: Ledger) => emit(e, entry(e, state, l));
  const billedStatus = (l: Ledger, e: Environment): 'billed' | 'shared' | 'needs_review' => {
    if (!e.owned || !l.sourceValid || !evidenceAgrees(l)) return 'needs_review';
    if (l.billingScope === 'platform' && l.ownerUserId === null || l.tagsSnapshot?.PlatformNetworkProfileKey) return 'shared';
    return l.billingScope === 'user' && l.ownerUserId === e.learnerId ? 'billed' : 'needs_review';
  };
  const disks = tracked.filter(l => l.cloudResourceType === 'disk');
  const cycleStart = cycle ? new Date(cycle + '-01T00:00:00Z') : null;
  const nextCycle = cycleStart ? new Date(cycleStart) : null;
  if (nextCycle) nextCycle.setUTCMonth(nextCycle.getUTCMonth() + 1);
  const parentCoverage = disks.length ? await tx.billingCoverageUnit.findMany({ where: {
    cloudWorkspaceId: workspaceId, ledgerId: { in: disks.map(l => l.id) }, supersededAt: null,
    ...(cycleStart && nextCycle ? { billingDate: { gte: cycleStart, lt: nextCycle } } : {}),
  }, select: { ledgerId: true, billingDate: true, state: true, parentBillingResourceId: true, lastVerifiedAt: true, adoptedAttemptId: true } }) : [];
  const unitsByDisk = new Map<string, typeof parentCoverage>();
  for (const unit of parentCoverage) {
    const units = unitsByDisk.get(unit.ledgerId) ?? [];
    units.push(unit);
    unitsByDisk.set(unit.ledgerId, units);
  }
  const hostKey = (l: Ledger, resourceId: string, date: Date) => JSON.stringify([l.instanceId, l.cloudProvider, l.cloudAccountUid,
    l.regionId, l.sourceProvisionJobId, l.ownerUserId, resourceId, date.toISOString().slice(0, 10)]);
  const billedHosts = new Set<string>();
  if (tracked.length) {
    const ids = [...byLedger.keys()], physical = [...new Set(tracked.map(l => l.cloudResourceId))];
    const physicalCandidates = new Map<string, Ledger[]>();
    for (const l of tracked) {
      const key = physicalKey(l);
      physicalCandidates.set(key, [...physicalCandidates.get(key) ?? [], l]);
    }
    let after: string | undefined;
    do {
      const fees: Fee[] = await tx.billingLineItem.findMany({ where: { cloudWorkspaceId: workspaceId, billCycle: cycle,
        ...(after ? { id: { gt: after } } : {}), ...(epoch ? { syncBatchId: { startsWith: currentBillingSyncBatchId('', epoch) } } : {}),
        OR: [{ matchedLedgerId: { in: ids } }, { matchedLedgerId: null, cloudResourceId: { in: physical } }],
        productCode: { notIn: ['image', 'snapshot'] }, cloudResourceType: { notIn: ['image', 'snapshot', 'snapshot_region'] },
      }, orderBy: { id: 'asc' }, take: 256 });
      const groupKeys = [...new Set(fees.flatMap(f => f.financialGroupKey ? [f.financialGroupKey] : []))];
      const revisions = groupKeys.length ? await tx.billingReconcileTask.findMany({ where: { cloudWorkspaceId: workspaceId,
        kind: 'coordinator', groupKey: { in: groupKeys } }, select: { groupKey: true, currentRevisionId: true } }) : [];
      const currentRevisions = new Map(revisions.map(row => [row.groupKey, row.currentRevisionId]));
      for (const f of fees) {
        if (f.financialGroupKey && currentRevisions.has(f.financialGroupKey) && currentRevisions.get(f.financialGroupKey) !== f.revisionId) continue;
        if (!f.matchedLedgerId) {
          if (f.cloudProvider === 'openstack') continue;
          const raw = f.rawPayload;
          if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
          const region = f.cloudProvider === 'tencent_cloud' ? tencentBillRegionId(raw) : billRegionId(raw);
          if (!region || (f.cloudProvider === 'alibaba_cloud' && billRegionConflict(raw))) continue;
          for (const l of physicalCandidates.get(physicalKey(f)) ?? []) if (l.regionId === region) ambiguous.add(l.id);
          continue;
        }
        const l = byLedger.get(f.matchedLedgerId)!;
        const e = byId.get(l.instanceId)!;
        hasLine.add(l.id);
        const status = billedStatus(l, e);
        const expense = billingExpenseScope(l, f.productCode);
        const matchesExpense = f.billingScope === expense.billingScope && f.ownerUserId === expense.ownerUserId;
        const matchesSource = f.billingScope === l.billingScope && f.ownerUserId === l.ownerUserId;
        if (status === 'needs_review' || (!matchesExpense && !matchesSource) || !feeMatches(f, l)) {
          pendingOrReview(e, 'needs_review');
        } else if (status === 'shared') pendingOrReview(e, 'shared');
        else {
          if (disks.length && l.cloudResourceType === 'ecs') billedHosts.add(hostKey(l, l.cloudResourceId, f.billingDate));
          emit(e, entry(e, 'billed', l, f), f.updatedAt);
        }
      }
      after = fees.length === 256 ? fees[fees.length - 1].id : undefined;
    } while (after);
  }
  for (const l of tracked) {
    const e = byId.get(l.instanceId)!;
    if (ambiguous.has(l.id)) { pendingOrReview(e, 'needs_review'); continue; }
    if (hasLine.has(l.id)) continue;
    const month = (d: Date) => new Date(d.getTime() + 8 * 3_600_000).toISOString().slice(0, 7);
    if (cycle && (month(l.currentBirth) > cycle || l.releasedAt && month(l.releasedAt) < cycle)) continue;
    const status = billedStatus(l, e);
    const units = unitsByDisk.get(l.id);
    if (status === 'billed' && units?.length && units.every(unit => unit.state === 'covered_by_parent' && unit.lastVerifiedAt && unit.adoptedAttemptId
      && unit.parentBillingResourceId && billedHosts.has(hostKey(l, unit.parentBillingResourceId, unit.billingDate)))) continue;
    pendingOrReview(e, status === 'billed' ? 'pending' : status, l);
  }
  for (const e of environments) {
    if (!known.has(e.instanceId) && (!epoch || e.createdAt >= epoch)) pendingOrReview(e, e.owned ? 'pending' : 'needs_review');
  }
}

async function readCandidatePage(tx: Tx, scope: TeachingBillingScope, query: TeachingBillingQuery): Promise<TeachingBillingPage> {
  const base = environments(scope, query), { view, page, pageSize } = query, offset = (page - 1) * pageSize;
  const response: TeachingBillingPage = { view, page, pageSize, items: [], total: 0 };
  if (scope.classIds?.length === 0) return response;
  const epoch = readPlatformBillingStartedAt();
  type Aggregate = { row: TeachingBillingSummary; tasks: Set<string>; matched: boolean;
    amounts: Map<string, Prisma.Decimal>; namedAt: number };
  const groups = new Map<string, Aggregate>();
  let selected = Prisma.empty;
  if (view !== 'items') {
    const learner = view === 'learners' ? Prisma.sql`"learnerId"` : Prisma.sql`NULL::text`;
    const [meta] = await tx.$queryRaw<{ count: number; groups: { classId: string; learnerId: string | null }[] }[]>(Prisma.sql`
      WITH env AS (${base}), groups AS (SELECT DISTINCT "classId", ${learner} AS "learnerId" FROM env ${view === 'learners' ? Prisma.sql`WHERE owned` : Prisma.empty}),
      paged AS (SELECT * FROM groups ORDER BY "classId","learnerId" LIMIT ${pageSize} OFFSET ${offset})
      SELECT (SELECT count(*)::int FROM groups) AS count, COALESCE((SELECT jsonb_agg(to_jsonb(paged) ORDER BY "classId","learnerId") FROM paged),'[]'::jsonb) AS groups`);
    response.total = meta.count;
    if (!meta.groups.length) return response;
    selected = Prisma.sql`AND (${Prisma.join(meta.groups.map(g => g.learnerId
      ? Prisma.sql`("classId"=${g.classId} AND "learnerId"=${g.learnerId} AND owned)` : Prisma.sql`"classId"=${g.classId}`), ' OR ')})`;
    for (const g of meta.groups) groups.set(groupKey(g.classId, g.learnerId), { row: { ...g, className: '', username: null,
      taskCount: 0, environmentCount: 0, lineCount: 0, pendingCount: 0, reviewCount: 0, sharedCount: 0, amounts: [], latestLineUpdatedAt: null },
      tasks: new Set(), matched: false, amounts: new Map(), namedAt: -Infinity });
  }
  let cursor = '';
  do {
    const batch = await tx.$queryRaw<Environment[]>(Prisma.sql`WITH env AS (${base}) SELECT * FROM env WHERE "instanceId" > ${cursor} ${selected} ORDER BY "instanceId" LIMIT 64`);
    if (!batch.length) break;
    const countedEnvironments = new Set<string>();
    const pendingEnvironments = new Set<string>();
    for (const e of batch) {
      const group = groups.get(groupKey(e.classId, view === 'learners' ? e.learnerId : null));
      if (!group) continue;
      if (e.createdAt.getTime() >= group.namedAt) {
        group.namedAt = e.createdAt.getTime(); group.row.className = e.className; group.row.username = view === 'learners' ? e.username : null;
      }
      if (e.owned && !query.status) { group.tasks.add(e.taskId); group.row.environmentCount++; }
    }
    await readBatch(tx, scope.workspaceId, batch, query.billCycle, epoch, (e, item, updatedAt) => {
      if (query.status && item.status !== query.status) return;
      if (((view === 'learners' || query.learnerId) && !item.learnerId) || (query.taskId && !item.taskId)) return;
      if (view === 'items') {
        if (response.total >= offset && response.items.length < pageSize) response.items.push(item);
        response.total++;
        return;
      }
      const group = groups.get(groupKey(e.classId, view === 'learners' ? e.learnerId : null))!;
      group.matched = true;
      if (query.status && item.instanceId && !countedEnvironments.has(item.instanceId)) {
        group.tasks.add(e.taskId); group.row.environmentCount++; countedEnvironments.add(item.instanceId);
      }
      if (item.status === 'billed' && item.currency && item.amount !== null) {
        group.row.lineCount++;
        if (updatedAt && (!group.row.latestLineUpdatedAt || updatedAt.toISOString() > group.row.latestLineUpdatedAt)) {
          group.row.latestLineUpdatedAt = updatedAt.toISOString();
        }
        group.amounts.set(item.currency, (group.amounts.get(item.currency) ?? new BillingDecimal(0)).plus(item.amount));
      } else if (item.status === 'pending') {
        if (!pendingEnvironments.has(e.instanceId)) { group.row.pendingCount++; pendingEnvironments.add(e.instanceId); }
      }
      else if (item.status === 'shared') group.row.sharedCount++;
      else group.row.reviewCount++;
    });
    cursor = batch.length === 64 ? batch[batch.length - 1].instanceId : '';
  } while (cursor);
  if (view !== 'items') response.items = [...groups.values()].filter(g => !query.status || g.matched).map(g => ({ ...g.row, taskCount: g.tasks.size,
    amounts: [...g.amounts].sort(([a], [b]) => a.localeCompare(b)).map(([currency, amount]) => ({ currency, amount: amount.toFixed() })) }));
  return response;
}

async function readOpenStackPrivateCloudBilling(tx: Tx, scope: TeachingBillingScope, query: TeachingBillingQuery): Promise<TeachingBillingPage> {
  const { view, page, pageSize } = query;
  const offset = (page - 1) * pageSize;
  const baseResponse: TeachingBillingPage = {
    view,
    items: [],
    total: 0,
    page,
    pageSize,
    billingMode: 'private_cloud_unbilled',
    currency: 'CNY',
    totalAmount: '0',
    notice: OPENSTACK_TEACHING_BILLING_NOTICE,
  };
  if (scope.classIds?.length === 0 || view === 'items' || query.status) {
    return baseResponse;
  }
  const base = environments(scope, query);
  const learner = view === 'learners' ? Prisma.sql`"learnerId"` : Prisma.sql`NULL::text`;
  const [meta] = await tx.$queryRaw<{ count: number; groups: { classId: string; learnerId: string | null }[] }[]>(Prisma.sql`
    WITH env AS (${base}), groups AS (SELECT DISTINCT "classId", ${learner} AS "learnerId" FROM env ${view === 'learners' ? Prisma.sql`WHERE owned` : Prisma.empty}),
    paged AS (SELECT * FROM groups ORDER BY "classId","learnerId" LIMIT ${pageSize} OFFSET ${offset})
    SELECT (SELECT count(*)::int FROM groups) AS count, COALESCE((SELECT jsonb_agg(to_jsonb(paged) ORDER BY "classId","learnerId") FROM paged),'[]'::jsonb) AS groups`);
  if (!meta?.groups?.length) {
    return { ...baseResponse, total: meta?.count ?? 0 };
  }
  const selected = Prisma.sql`AND (${Prisma.join(meta.groups.map(g => g.learnerId
    ? Prisma.sql`("classId"=${g.classId} AND "learnerId"=${g.learnerId} AND owned)` : Prisma.sql`"classId"=${g.classId}`), ' OR ')})`;
  type PrivateAggregate = { row: TeachingBillingSummary; tasks: Set<string>; namedAt: number };
  const groups = new Map<string, PrivateAggregate>();
  for (const g of meta.groups) {
    groups.set(groupKey(g.classId, g.learnerId), {
      row: {
        ...g,
        className: '',
        username: null,
        taskCount: 0,
        environmentCount: 0,
        lineCount: 0,
        pendingCount: 0,
        reviewCount: 0,
        sharedCount: 0,
        amounts: [{ currency: 'CNY', amount: '0' }],
        latestLineUpdatedAt: null,
      },
      tasks: new Set(),
      namedAt: -Infinity,
    });
  }
  let cursor = '';
  do {
    const batch = await tx.$queryRaw<Environment[]>(Prisma.sql`WITH env AS (${base}) SELECT * FROM env WHERE "instanceId" > ${cursor} ${selected} ORDER BY "instanceId" LIMIT 64`);
    if (!batch.length) break;
    for (const e of batch) {
      const group = groups.get(groupKey(e.classId, view === 'learners' ? e.learnerId : null));
      if (!group) continue;
      if (e.createdAt.getTime() >= group.namedAt) {
        group.namedAt = e.createdAt.getTime();
        group.row.className = e.className;
        group.row.username = view === 'learners' ? e.username : null;
      }
      if (e.owned) {
        group.tasks.add(e.taskId);
        group.row.environmentCount++;
      }
    }
    cursor = batch.length === 64 ? batch[batch.length - 1].instanceId : '';
  } while (cursor);
  return {
    ...baseResponse,
    total: meta.count,
    items: [...groups.values()].map(g => ({ ...g.row, taskCount: g.tasks.size })),
  };
}

export async function readTeachingBilling(tx: Tx, scope: TeachingBillingScope, query: TeachingBillingQuery): Promise<TeachingBillingPage> {
  const workspace = typeof tx.cloudWorkspace?.findUnique === 'function'
    ? await tx.cloudWorkspace.findUnique({ where: { id: scope.workspaceId }, select: { provider: true } })
    : null;
  if (workspace?.provider === 'openstack') {
    return readOpenStackPrivateCloudBilling(tx, scope, query);
  }
  if (!query.status || query.view === 'items') return readCandidatePage(tx, scope, query);
  // A group's billing status exists only after checking source and coverage. Page candidate groups
  // separately from the matching groups so rows, total and amounts use the same verified facts.
  const result: TeachingBillingPage = { view: query.view, page: query.page, pageSize: query.pageSize, items: [], total: 0 };
  const offset = (query.page - 1) * query.pageSize;
  const batchSize = 32;
  for (let candidatePage = 1; ; candidatePage++) {
    const batch = await readCandidatePage(tx, scope, { ...query, page: candidatePage, pageSize: batchSize });
    for (const item of batch.items) {
      if (result.total >= offset && result.items.length < query.pageSize) result.items.push(item);
      result.total++;
    }
    if (candidatePage * batchSize >= batch.total) return result;
  }
}
