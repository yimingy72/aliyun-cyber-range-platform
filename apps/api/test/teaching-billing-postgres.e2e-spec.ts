import { Prisma, PrismaClient } from '@aliyun-cyber-range/database/generated/client';
import { randomUUID } from 'node:crypto';
import { readTeachingBilling, TeachingBillingQuery } from '../src/teaching/teaching-billing-query';
const { seedTeachingBilling } = require('./fixtures/teaching-billing.cjs');

const url = process.env.TEACHING_BILLING_TEST_DATABASE_URL;
(url ? describe : describe.skip)('teaching billing against original PostgreSQL rows', () => {
  let db: PrismaClient;
  let seed: { prefix: string; workspaceId: string; classId: string; movedClassId: string; learnerId: string; pendingLearnerId: string;
    zeroLearnerId: string; taskId: string; billCycle: string };
  let otherWorkspaceId: string;
  const read = (view: TeachingBillingQuery['view'], filters: Partial<TeachingBillingQuery> = {}, classIds: string[] | null = null, workspaceId = seed.workspaceId) =>
    db.$transaction(tx => readTeachingBilling(tx, { workspaceId, classIds }, { view, page: 1, pageSize: 100, ...filters }), { isolationLevel: 'RepeatableRead' });
  beforeAll(async () => {
    if (!url || !['127.0.0.1', 'teaching-ci-postgres'].includes(new URL(url).hostname) || new URL(url).pathname !== '/teaching_billing_test') throw new Error('Requires disposable local PostgreSQL');
    db = new PrismaClient({ datasources: { db: { url } } });
    const workspace = await db.cloudWorkspace.create({ data: { provider: 'alibaba_cloud', accountUid: randomUUID(), displayName: '费用验证' } });
    const other = await db.cloudWorkspace.create({ data: { provider: 'alibaba_cloud', accountUid: randomUUID(), displayName: '另一空间' } });
    otherWorkspaceId = other.id;
    seed = await seedTeachingBilling(db, workspace.id);
  });
  afterAll(async () => { await db?.$disconnect(); });
  const expectedAmounts = [{ currency: 'CNY', amount: '9.12' }, { currency: 'USD', amount: '0.123456789012345678' }];
  it('uses frozen identity, sums all fee components by currency and isolates zero, pending, shared and conflicting rows', async () => {
    const row = { classId: seed.classId, className: '原运营班', lineCount: 4, pendingCount: 1, sharedCount: 1, reviewCount: 1, amounts: expectedAmounts };
    expect(await read('classes', { billCycle: seed.billCycle, pageSize: 1 })).toMatchObject({ total: 1, items: [row] });
    const learners = await read('learners', { classId: seed.classId });
    expect(learners.items).toEqual(expect.arrayContaining([
      expect.objectContaining({ learnerId: seed.learnerId, username: '原学员名', lineCount: 3, amounts: expectedAmounts, sharedCount: 0, reviewCount: 0 }),
      expect.objectContaining({ learnerId: seed.zeroLearnerId, lineCount: 1, amounts: [{ currency: 'CNY', amount: '0' }] }),
      expect.objectContaining({ learnerId: seed.pendingLearnerId, lineCount: 0, pendingCount: 1, amounts: [] }),
    ]));
    expect(learners.total).toBe(3);
    expect(learners.items.find(row => row.learnerId === seed.pendingLearnerId)).toMatchObject({latestLineUpdatedAt: null});
    const last = await db.billingLineItem.aggregate({ where: {sourceFingerprint: {in: ['charge','refund','usd','zero-charge'].map(suffix => `${seed.prefix}-${suffix}`)}}, _max: {updatedAt:true} });
    expect((await read('classes')).items[0]).toMatchObject({latestLineUpdatedAt:last._max.updatedAt?.toISOString()});
  });
  it('keeps recorded learner charges when the same creation job is reclaimed after the ledger was written', async () => {
    const jobId = `${seed.prefix}-create-learner`;
    const job = await db.provisionJob.findUniqueOrThrow({ where: { id: jobId } });
    try {
      await db.provisionJob.update({ where: { id: jobId }, data: { startedAt: new Date() } });
      const lines = await read('items', { classId: seed.classId, learnerId: seed.learnerId });
      expect(lines.items.filter(row => 'sourceFingerprint' in row && row.sourceFingerprint === `${seed.prefix}-charge`)).toHaveLength(1);
      expect(lines.items.find(row => 'sourceFingerprint' in row && row.sourceFingerprint === `${seed.prefix}-charge`)).toMatchObject({ amount: '10.23', status: 'billed', learnerId: seed.learnerId });
    } finally { await db.provisionJob.update({ where: { id: jobId }, data: { startedAt: job.startedAt } }); }
  });

  it('pages stable original lines, redacts class-only facts and leaves the ledger untouched', async () => {
    const before = await db.billingLineItem.count();
    const all = await read('items', { classId: seed.classId });
    expect(all.total).toBe(7);
    for (const row of all.items) if ('status' in row && ['shared','needs_review'].includes(row.status)) {
      expect(Object.entries(row).filter(([key]) => !['status','classId','className'].includes(key)).every(([, value]) => value === null)).toBe(true);
    }
    const summary = JSON.stringify(all);
    for (const forbidden of ['私人主机名称','private-charge','image-charge','conflict-charge','shared-charge','调班后学员名']) expect(summary).not.toContain(forbidden);
    const filter = { classId: seed.classId, learnerId: seed.learnerId, billCycle: seed.billCycle, taskId: seed.taskId };
    const pages = await Promise.all([1,2,3].map(page => read('items', { ...filter, page, pageSize: 1 })));
    expect(pages.every(p => p.total === 3)).toBe(true);
    expect(pages.flatMap(p => p.items)).toEqual(expect.arrayContaining(['charge','refund','usd'].map(name =>
      expect.objectContaining({ sourceFingerprint: `${seed.prefix}-${name}`, username: '原学员名', taskId: seed.taskId, round: 1, questionTitle: '实例费用核对' }))));
    expect(await db.billingLineItem.count()).toBe(before);
  });
  it('requires the original workspace, class, learner, billing cycle and confirmed filter dimensions', async () => {
    for (const result of await Promise.all([
      read('items', {}, []), read('classes', {}, [seed.movedClassId]), read('items', {}, null, otherWorkspaceId),
      read('items', { classId: seed.movedClassId, learnerId: seed.learnerId }), read('items', { billCycle: '1999-01' }),
    ])) expect(result).toMatchObject({ items: [], total: 0 });
    const task = await read('items', { taskId: seed.taskId });
    expect(task.items.every(item => 'taskId' in item && item.taskId === seed.taskId)).toBe(true);
  });
  it('applies environment mode and verified status before computing group totals and slicing pages', async () => {
    for (const [page, learnerId] of [[1, seed.learnerId], [2, seed.zeroLearnerId]] as const) {
      expect(await read('learners', { status: 'billed', mode: 'single', page, pageSize: 1 })).toMatchObject({total: 2, items: [{learnerId}]});
    }
    expect(await read('classes', {status: 'pending', mode: 'range'})).toMatchObject({total: 1, items: [{environmentCount: 1,
      taskCount: 1, pendingCount: 1, lineCount: 0, sharedCount: 0, reviewCount: 0, amounts: []}]});
    expect(await read('classes', {status: 'billed', mode: 'range'})).toMatchObject({total: 0, items: []});
    expect(await read('learners', {status: 'shared'})).toMatchObject({total: 0, items: []});
    expect(await read('items', {status: 'shared', mode: 'single'})).toMatchObject({total: 1, items: [{status:'shared',amount:null,learnerId:null}]});
    expect(await read('classes', {status: 'needs_review'})).toMatchObject({total:1,items:[{reviewCount:1,taskCount:0,environmentCount:0,amounts:[]}]});
    expect(await read('items', {status: 'pending', mode: 'single'})).toMatchObject({total: 0, items: []});
  });
  it('sums every matched fee across the 256-row ledger cursor while returning one requested detail', async () => {
    const original = await db.billingLineItem.findUniqueOrThrow({ where: {id: `${seed.prefix}-fee-charge`} });
    const rows = Array.from({length:260}, (_,i) => ({...original, id:randomUUID(), sourceFingerprint:`${seed.prefix}-batch-${i}`,
      rawPayload: original.rawPayload as object, pretaxAmount:'0.01'}));
    await db.billingLineItem.createMany({data:rows});
    try {
      const filter = {status:'billed' as const, classId:seed.classId, learnerId:seed.learnerId, pageSize:1};
      expect(await read('learners', filter)).toMatchObject({total:1,items:[{lineCount:263,amounts:[{currency:'CNY',amount:'11.72'},expectedAmounts[1]]}]});
      const last = await read('items', {...filter,page:263});
      expect(last.total).toBe(263); expect(last.items).toHaveLength(1);
      expect(await read('items', {...filter,page:264})).toMatchObject({total:263,items:[]});
    } finally {
      await db.billingLineItem.deleteMany({where:{id:{in:rows.map(row => row.id)}}});
    }
  });
  it('keeps the adopted financial revision and suppresses pending only for verified parent coverage', async () => {
    const original = await db.billingLineItem.findUniqueOrThrow({ where: { id: `${seed.prefix}-fee-charge` } });
    const host = await db.billingLedgerResource.findUniqueOrThrow({ where: { id: original.matchedLedgerId! } });
    await db.billingReconcileTask.create({ data: { cloudWorkspaceId: seed.workspaceId, cloudProvider: host.cloudProvider,
      cloudAccountUid: host.cloudAccountUid!, cloudAccountContextId: `${seed.prefix}-context`, regionId: host.regionId,
      billingDate: original.billingDate, groupKey: original.financialGroupKey!, kind: 'coordinator', targetLedgerIds: [host.id],
      writerGeneration: 1, currentRevisionId: original.revisionId } });
    await db.billingLineItem.create({ data: { ...original, rawPayload: original.rawPayload as object, id: randomUUID(),
      revisionId: 'superseded', sourceFingerprint: `${seed.prefix}-superseded`, pretaxAmount: '700' } });
    const disk = await db.billingLedgerResource.create({ data: { ...host, tagsSnapshot: {}, id: randomUUID(),
      cloudResourceId: `d-${seed.prefix}`, cloudResourceType: 'disk' } });
    const unit = await db.billingCoverageUnit.create({ data: { cloudWorkspaceId: seed.workspaceId, ledgerId: disk.id,
      category: 'system-disk', billingDate: original.billingDate, state: 'covered_by_parent', parentBillingResourceId: host.cloudResourceId,
      lastVerifiedAt: original.updatedAt, adoptedAttemptId: original.revisionId } });
    const filter = { classId: seed.classId, learnerId: seed.learnerId, billCycle: seed.billCycle };
    expect((await read('learners', filter)).items[0]).toMatchObject({lineCount:3, pendingCount:0, amounts:expectedAmounts});
    await db.billingCoverageUnit.update({ where: { id: unit.id }, data: { parentBillingResourceId: 'i-another-private-host' } });
    expect((await read('learners', filter)).items[0]).toMatchObject({lineCount:3, pendingCount:1, amounts:expectedAmounts});
  });
  it('keeps a late refund on the original class and withholds a fee with contradictory official owner tags', async () => {
    const id = (suffix: string) => `${seed.prefix}-${suffix}`;
    const ledger = await db.billingLedgerResource.findUniqueOrThrow({ where: { id: id('ledger-host') } });
    await db.billingLedgerResource.update({ where: { id: ledger.id }, data: { releasedAt: ledger.billingStartAt } });
    const charge = await db.billingLineItem.findUniqueOrThrow({ where: { id: id('fee-charge') } });
    await db.billingLineItem.update({ where: { id: charge.id }, data: { rawPayload: { ...charge.rawPayload as object,
      __platformPostReleaseCharge: true, Tag: 'key:PlatformUserId value:unrelated-owner' } } });
    const usd = await db.billingLineItem.findUniqueOrThrow({ where: { id: id('fee-usd') } });
    await db.billingLineItem.update({ where: { id: usd.id }, data: { rawPayload: { ...usd.rawPayload as object, __platformPostReleaseCharge: true } } });
    const rows = (await read('items', { classId: seed.classId, learnerId: seed.learnerId })).items;
    expect(rows).toEqual(expect.arrayContaining([expect.objectContaining({ sourceFingerprint: id('refund'), amount: '-1.11' }),
      expect.objectContaining({ sourceFingerprint: id('usd'), amount: '0.123456789012345678' })]));
    expect(JSON.stringify(rows)).not.toContain(id('charge'));
  });
  it('ignores a physically similar unassigned fee in another region and withholds a mismatched shared row', async () => {
    const id = (suffix: string) => `${seed.prefix}-${suffix}`;
    const filter = {classId:seed.classId};
    const before = await read('items', filter);
    const fee = await db.billingLineItem.findUniqueOrThrow({where:{id:id('fee-shared-charge')}});
    await db.billingLineItem.create({data:{...fee, id:randomUUID(), sourceFingerprint:randomUUID(), matchedLedgerId:null,
      rawPayload:{...fee.rawPayload as object, RegionId:'cn-shanghai'}}});
    expect(await read('items', filter)).toEqual(before);
    await db.billingLineItem.update({where:{id:fee.id},data:{billingScope:'platform',ownerUserId:null}});
    expect(await read('items', filter)).toEqual(before);
    await db.billingLineItem.update({where:{id:fee.id},data:{billingScope:'user',ownerUserId:id('teacher')}});
    const after = await read('items', filter);
    expect(after.items.filter(row => 'status' in row && row.status === 'shared')).toHaveLength(0);
    expect(after.total).toBe(before.total);
    expect(JSON.stringify(after)).not.toContain(fee.sourceFingerprint);
  });
  it('sums the hosts of one historical range for the original learner after an instructor retry', async () => {
    const workspace = await db.cloudWorkspace.create({ data: { provider: 'alibaba_cloud', accountUid: randomUUID(), displayName: '编排费用验证' } });
    const rangeSeed = await seedTeachingBilling(db, workspace.id) as typeof seed;
    const key = (name: string) => `${rangeSeed.prefix}-${name}`;
    const learnerId = rangeSeed.pendingLearnerId;
    const instance = await db.rangeInstance.findUniqueOrThrow({ where: { id: key('instance-pending') } });
    const original = await db.provisionJob.findUniqueOrThrow({ where: { id: key('create-pending') } });
    const fee = await db.billingLineItem.findUniqueOrThrow({ where: { id: key('fee-charge') } });
    const regionId = 'cn-hangzhou';
    const context = { provider: 'alibaba_cloud', cloudAccountContextId: key('context'), cloudAccountUid: workspace.accountUid,
      regionId, zoneId: 'cn-hangzhou-h' };
    const retry = await db.provisionJob.create({ data: { cloudWorkspaceId: workspace.id, rangeInstanceId: instance.id, jobType: 'retry',
      triggeredBy: key('teacher'), topologySnapshot: { operation: 'create' }, startedAt: original.startedAt, status: 'succeeded' } });
    await db.rangeInstance.update({ where: { id: instance.id }, data: { status: 'destroyed', lastJobId: retry.id,
      singleInstanceConfig: Prisma.DbNull, resourceSummary: { mode: 'opentofu', executionContext: context } } });
    await db.classEnrollment.updateMany({ where: { classId: rangeSeed.classId, userId: learnerId }, data: { removedAt: new Date() } });
    await db.classEnrollment.create({ data: { classId: rangeSeed.movedClassId, userId: learnerId, username: '编排学员转入', normalizedUsername: '编排学员转入' } });
    for (const [jobId, amount] of [[original.id, '1.10'], [retry.id, '2.15']]) {
      const ledger = await db.billingLedgerResource.create({ data: { cloudWorkspaceId: workspace.id, cloudAccountUid: workspace.accountUid,
        cloudResourceType: 'ecs', cloudResourceId: `i-${randomUUID()}`, regionId, rangeInstanceId: instance.id, sourceProvisionJobId: jobId,
        billingScope: 'user', ownerUserId: learnerId, billingStartAt: instance.createdAt, releasedAt: instance.createdAt } });
      await db.billingLineItem.create({ data: { cloudWorkspaceId: workspace.id, cloudAccountUid: workspace.accountUid, syncBatchId: fee.syncBatchId,
        sourceFingerprint: randomUUID(), billCycle: fee.billCycle, billingDate: fee.billingDate, productCode: 'ecs', billItem: '消费',
        cloudResourceType: 'ecs', cloudResourceId: ledger.cloudResourceId, billingScope: 'user', ownerUserId: learnerId,
        matchedLedgerId: ledger.id, pretaxAmount: amount, currency: 'CNY', rawPayload: { ...fee.rawPayload as object, InstanceID: ledger.cloudResourceId,
          __platformPostReleaseCharge: true, Tag: `key:PlatformUserId value:${learnerId}` } } });
    }
    const filters = { classId: rangeSeed.classId, learnerId, mode: 'range' as const };
    expect(await read('learners', filters, null, workspace.id)).toMatchObject({ total: 1, items: [{ learnerId, classId: rangeSeed.classId,
      environmentCount: 1, lineCount: 2, amounts: [{ currency: 'CNY', amount: '3.25' }] }] });
    const detail = await read('items', filters, null, workspace.id);
    expect(detail.total).toBe(2);
    expect(detail.items.every(row => 'status' in row && row.status === 'billed' && row.taskId === rangeSeed.taskId && row.round === 1)).toBe(true);
    expect(await read('items', { ...filters, classId: rangeSeed.movedClassId }, null, workspace.id)).toMatchObject({ total: 0, items: [] });
  });

  it('requires an independent Tencent inventory and the official component amount, day and region', async () => {
    const workspace = await db.cloudWorkspace.create({ data: {provider:'alibaba_cloud', accountUid:'987654321', displayName:'腾讯费用验证'} });
    const other = await seedTeachingBilling(db, workspace.id);
    const id = (suffix: string) => `${other.prefix}-${suffix}`;
    const host = await db.billingLedgerResource.findUniqueOrThrow({where:{id:id('ledger-host')}});
    const fee = await db.billingLineItem.findUniqueOrThrow({where:{id:id('fee-charge')}});
    const context = {provider:'tencent_cloud', cloudAccountContextId:id('context'), cloudAccountUid:workspace.accountUid,
      regionId:'ap-guangzhou', zoneId:'ap-guangzhou-1'};
    const resource = {cloudResourceType:'ecs',cloudResourceId:'ins-' + other.prefix};
    const day = fee.billingDate.toISOString().slice(0,10);
    const raw = {__platformCloudProvider:'tencent_cloud', __platformBillingSource:'DescribeBillDetail', __platformBillingComponentIndex:0,
      BusinessCode:'p_cvm', OwnerUin:workspace.accountUid, PayerUin:workspace.accountUid, ResourceId:resource.cloudResourceId,
      RegionId:'1', BillDay:day+' 00:00:00', BillMonth:other.billCycle+'-01 00:00:00', ComponentSet:[{RealCost:'10.23'}]};
    await db.cloudWorkspace.update({where:{id:workspace.id},data:{provider:'tencent_cloud'}});
    await db.rangeInstance.update({where:{id:host.rangeInstanceId!},data:{cloudProvider:'tencent_cloud', singleInstanceConfig:context}});
    await db.billingLedgerResource.update({where:{id:host.id},data:{cloudProvider:'tencent_cloud',cloudResourceId:resource.cloudResourceId,regionId:context.regionId}});
    await db.billingLineItem.update({where:{id:fee.id},data:{cloudProvider:'tencent_cloud',cloudResourceId:resource.cloudResourceId,productCode:'p_cvm',rawPayload:raw}});
    const billed = async () => (await read('items',{classId:other.classId,learnerId:other.learnerId},null,workspace.id)).items.filter(row => 'status' in row && row.status === 'billed');
    expect(await billed()).toHaveLength(0);
    const proof = {version:1,cloudProvider:'tencent_cloud',cloudWorkspaceId:workspace.id,rangeInstanceId:host.rangeInstanceId,
      sourceJobId:host.sourceProvisionJobId,ownerUserId:host.ownerUserId,executionContext:context,resources:[resource]};
    await db.provisionJobStepLog.createMany({data:['malformed',JSON.stringify(proof)].map(message => ({cloudWorkspaceId:workspace.id,
      jobId:host.sourceProvisionJobId!,stepName:'platform_billing_creation_inventory',status:'succeeded',createdAt:host.createdAt,message}))});
    expect(await billed()).toEqual([expect.objectContaining({sourceFingerprint:fee.sourceFingerprint,amount:'10.23'})]);
    for (const mismatch of [{RegionId:'4'}, {ComponentSet:[{RealCost:'777'}]}, {BillDay:'2000-01-01 00:00:00'}]) {
      await db.billingLineItem.update({where:{id:fee.id},data:{rawPayload:{...raw,...mismatch}}});
      expect(await billed()).toHaveLength(0);
    }
  });
});
