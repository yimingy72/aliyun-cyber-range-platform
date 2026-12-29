import { Prisma, PrismaClient } from '@aliyun-cyber-range/database/generated/client';
import { randomUUID } from 'node:crypto';
import { readTeachingBilling, TeachingBillingQuery } from '../src/teaching/teaching-billing-query';
import { assertLocalTestDatabaseUrl } from './support/postgres-teaching-harness';
const { seedTeachingBilling } = require('./fixtures/teaching-billing.cjs');

const url = process.env.TEACHING_BILLING_TEST_DATABASE_URL;
(url ? describe : describe.skip)('teaching billing against original PostgreSQL rows', () => {
  let db: PrismaClient, otherWorkspaceId: string;
  let seed: {
    prefix: string;
    workspaceId: string;
    classId: string;
    movedClassId: string;
    learnerId: string;
    pendingLearnerId: string;
    zeroLearnerId: string;
    taskId: string;
    billCycle: string;
  };
  const id = (suffix: string) => `${seed.prefix}-${suffix}`;
  const read = (
    view: TeachingBillingQuery['view'],
    filters: Partial<TeachingBillingQuery> = {},
    classIds: string[] | null = null,
    workspaceId = seed.workspaceId,
  ) =>
    db.$transaction(
      (tx) =>
        readTeachingBilling(tx, { workspaceId, classIds }, { view, page: 1, pageSize: 100, ...filters }),
      { isolationLevel: 'RepeatableRead' },
    );
  const expectedAmounts = [
    { currency: 'CNY', amount: '9.12' },
    { currency: 'USD', amount: '0.123456789012345678' },
  ];

  beforeAll(async () => {
    assertLocalTestDatabaseUrl(url!, 'Teaching billing test', '/teaching_billing_test');
    db = new PrismaClient({ datasources: { db: { url } } });
    const [workspace, other] = await Promise.all(
      ['费用验证', '另一空间'].map((displayName) =>
        db.cloudWorkspace.create({
          data: { provider: 'alibaba_cloud', accountUid: randomUUID(), displayName },
        }),
      ),
    );
    otherWorkspaceId = other.id;
    seed = await seedTeachingBilling(db, workspace.id);
  });
  afterAll(async () => {
    await db?.$disconnect();
  });

  it('uses frozen identity, sums all fee components by currency and isolates zero, pending, shared and conflicting rows', async () => {
    expect(await read('classes', { billCycle: seed.billCycle, pageSize: 1 })).toMatchObject({
      total: 1,
      items: [
        {
          classId: seed.classId,
          className: '原运营班',
          lineCount: 4,
          pendingCount: 1,
          sharedCount: 1,
          reviewCount: 1,
          amounts: expectedAmounts,
        },
      ],
    });
    const learners = await read('learners', { classId: seed.classId });
    expect(learners.total).toBe(3);
    expect(learners.items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          learnerId: seed.learnerId,
          username: '原学员名',
          lineCount: 3,
          amounts: expectedAmounts,
          sharedCount: 0,
          reviewCount: 0,
        }),
        expect.objectContaining({
          learnerId: seed.zeroLearnerId,
          lineCount: 1,
          amounts: [{ currency: 'CNY', amount: '0' }],
        }),
        expect.objectContaining({
          learnerId: seed.pendingLearnerId,
          lineCount: 0,
          pendingCount: 1,
          amounts: [],
          latestLineUpdatedAt: null,
        }),
      ]),
    );
    const last = await db.billingLineItem.aggregate({
      where: { sourceFingerprint: { in: ['charge', 'refund', 'usd', 'zero-charge'].map(id) } },
      _max: { updatedAt: true },
    });
    expect((await read('classes')).items[0]).toMatchObject({
      latestLineUpdatedAt: last._max.updatedAt?.toISOString(),
    });
  });
  it('keeps recorded learner charges when the same creation job is reclaimed after the ledger was written', async () => {
    const job = await db.provisionJob.findUniqueOrThrow({ where: { id: id('create-learner') } });
    try {
      await db.provisionJob.update({ where: { id: job.id }, data: { startedAt: new Date() } });
      const lines = await read('items', { classId: seed.classId, learnerId: seed.learnerId });
      const matched = lines.items.filter(
        (r) => 'sourceFingerprint' in r && r.sourceFingerprint === id('charge'),
      );
      expect(matched).toHaveLength(1);
      expect(matched[0]).toMatchObject({ amount: '10.23', status: 'billed', learnerId: seed.learnerId });
    } finally {
      await db.provisionJob.update({ where: { id: job.id }, data: { startedAt: job.startedAt } });
    }
  });
  it('pages stable original lines, redacts class-only facts and leaves the ledger untouched', async () => {
    const before = await db.billingLineItem.count(),
      all = await read('items', { classId: seed.classId });
    expect(all.total).toBe(7);
    for (const r of all.items)
      if ('status' in r && ['shared', 'needs_review'].includes(r.status))
        expect(
          Object.entries(r)
            .filter(([k]) => !['status', 'classId', 'className'].includes(k))
            .every(([, v]) => v === null),
        ).toBe(true);
    const summary = JSON.stringify(all);
    for (const forbidden of [
      '私人主机名称',
      'private-charge',
      'image-charge',
      'conflict-charge',
      'shared-charge',
      '调班后学员名',
    ])
      expect(summary).not.toContain(forbidden);
    const filter = {
      classId: seed.classId,
      learnerId: seed.learnerId,
      billCycle: seed.billCycle,
      taskId: seed.taskId,
    };
    const pages = await Promise.all([1, 2, 3].map((page) => read('items', { ...filter, page, pageSize: 1 })));
    expect(pages.every((p) => p.total === 3)).toBe(true);
    expect(pages.flatMap((p) => p.items)).toEqual(
      expect.arrayContaining(
        ['charge', 'refund', 'usd'].map((n) =>
          expect.objectContaining({
            sourceFingerprint: id(n),
            username: '原学员名',
            taskId: seed.taskId,
            round: 1,
            questionTitle: '实例费用核对',
          }),
        ),
      ),
    );
    expect(await db.billingLineItem.count()).toBe(before);
  });
  it('requires the original workspace, class, learner, billing cycle and confirmed filter dimensions', async () => {
    for (const res of await Promise.all([
      read('items', {}, []),
      read('classes', {}, [seed.movedClassId]),
      read('items', {}, null, otherWorkspaceId),
      read('items', { classId: seed.movedClassId, learnerId: seed.learnerId }),
      read('items', { billCycle: '1999-01' }),
    ]))
      expect(res).toMatchObject({ items: [], total: 0 });
    expect(
      (await read('items', { taskId: seed.taskId })).items.every(
        (i) => 'taskId' in i && i.taskId === seed.taskId,
      ),
    ).toBe(true);
  });
  it('applies environment mode and verified status before computing group totals and slicing pages', async () => {
    for (const [page, learnerId] of [
      [1, seed.learnerId],
      [2, seed.zeroLearnerId],
    ] as const)
      expect(await read('learners', { status: 'billed', mode: 'single', page, pageSize: 1 })).toMatchObject({
        total: 2,
        items: [{ learnerId }],
      });
    expect(await read('classes', { status: 'pending', mode: 'range' })).toMatchObject({
      total: 1,
      items: [
        {
          environmentCount: 1,
          taskCount: 1,
          pendingCount: 1,
          lineCount: 0,
          sharedCount: 0,
          reviewCount: 0,
          amounts: [],
        },
      ],
    });
    expect(await read('classes', { status: 'billed', mode: 'range' })).toMatchObject({ total: 0, items: [] });
    expect(await read('learners', { status: 'shared' })).toMatchObject({ total: 0, items: [] });
    expect(await read('items', { status: 'shared', mode: 'single' })).toMatchObject({
      total: 1,
      items: [{ status: 'shared', amount: null, learnerId: null }],
    });
    expect(await read('classes', { status: 'needs_review' })).toMatchObject({
      total: 1,
      items: [{ reviewCount: 1, taskCount: 0, environmentCount: 0, amounts: [] }],
    });
    expect(await read('items', { status: 'pending', mode: 'single' })).toMatchObject({ total: 0, items: [] });
  });
  it('sums every matched fee across the 256-row ledger cursor while returning one requested detail', async () => {
    const original = await db.billingLineItem.findUniqueOrThrow({ where: { id: id('fee-charge') } });
    const rows = Array.from({ length: 260 }, (_, i) => ({
      ...original,
      id: randomUUID(),
      sourceFingerprint: id(`batch-${i}`),
      rawPayload: original.rawPayload as object,
      pretaxAmount: '0.01',
    }));
    await db.billingLineItem.createMany({ data: rows });
    try {
      const filter = {
        status: 'billed' as const,
        classId: seed.classId,
        learnerId: seed.learnerId,
        pageSize: 1,
      };
      expect(await read('learners', filter)).toMatchObject({
        total: 1,
        items: [{ lineCount: 263, amounts: [{ currency: 'CNY', amount: '11.72' }, expectedAmounts[1]] }],
      });
      const last = await read('items', { ...filter, page: 263 });
      expect([last.total, last.items.length]).toEqual([263, 1]);
      expect(await read('items', { ...filter, page: 264 })).toMatchObject({ total: 263, items: [] });
    } finally {
      await db.billingLineItem.deleteMany({ where: { id: { in: rows.map((r) => r.id) } } });
    }
  });
  it('keeps the adopted financial revision and suppresses pending only for verified parent coverage', async () => {
    const original = await db.billingLineItem.findUniqueOrThrow({ where: { id: id('fee-charge') } });
    const host = await db.billingLedgerResource.findUniqueOrThrow({
      where: { id: original.matchedLedgerId! },
    });
    await db.billingReconcileTask.create({
      data: {
        cloudWorkspaceId: seed.workspaceId,
        cloudProvider: host.cloudProvider,
        cloudAccountUid: host.cloudAccountUid!,
        cloudAccountContextId: id('context'),
        regionId: host.regionId,
        billingDate: original.billingDate,
        groupKey: original.financialGroupKey!,
        kind: 'coordinator',
        targetLedgerIds: [host.id],
        writerGeneration: 1,
        currentRevisionId: original.revisionId,
      },
    });
    await db.billingLineItem.create({
      data: {
        ...original,
        rawPayload: original.rawPayload as object,
        id: randomUUID(),
        revisionId: 'superseded',
        sourceFingerprint: id('superseded'),
        pretaxAmount: '700',
      },
    });
    const disk = await db.billingLedgerResource.create({
      data: {
        ...host,
        tagsSnapshot: {},
        id: randomUUID(),
        cloudResourceId: `d-${seed.prefix}`,
        cloudResourceType: 'disk',
      },
    });
    const unit = await db.billingCoverageUnit.create({
      data: {
        cloudWorkspaceId: seed.workspaceId,
        ledgerId: disk.id,
        category: 'system-disk',
        billingDate: original.billingDate,
        state: 'covered_by_parent',
        parentBillingResourceId: host.cloudResourceId,
        lastVerifiedAt: original.updatedAt,
        adoptedAttemptId: original.revisionId,
      },
    });
    const filter = { classId: seed.classId, learnerId: seed.learnerId, billCycle: seed.billCycle };
    expect((await read('learners', filter)).items[0]).toMatchObject({
      lineCount: 3,
      pendingCount: 0,
      amounts: expectedAmounts,
    });
    await db.billingCoverageUnit.update({
      where: { id: unit.id },
      data: { parentBillingResourceId: 'i-another-private-host' },
    });
    expect((await read('learners', filter)).items[0]).toMatchObject({
      lineCount: 3,
      pendingCount: 1,
      amounts: expectedAmounts,
    });
  });
  it('keeps a late refund on the original class and withholds a fee with contradictory official owner tags', async () => {
    const ledger = await db.billingLedgerResource.findUniqueOrThrow({ where: { id: id('ledger-host') } });
    await db.billingLedgerResource.update({
      where: { id: ledger.id },
      data: { releasedAt: ledger.billingStartAt },
    });
    const [charge, usd] = await Promise.all(
      ['fee-charge', 'fee-usd'].map((s) => db.billingLineItem.findUniqueOrThrow({ where: { id: id(s) } })),
    );
    await db.billingLineItem.update({
      where: { id: charge.id },
      data: {
        rawPayload: {
          ...(charge.rawPayload as object),
          __platformPostReleaseCharge: true,
          Tag: 'key:PlatformUserId value:unrelated-owner',
        },
      },
    });
    await db.billingLineItem.update({
      where: { id: usd.id },
      data: { rawPayload: { ...(usd.rawPayload as object), __platformPostReleaseCharge: true } },
    });
    const rows = (await read('items', { classId: seed.classId, learnerId: seed.learnerId })).items;
    expect(rows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ sourceFingerprint: id('refund'), amount: '-1.11' }),
        expect.objectContaining({ sourceFingerprint: id('usd'), amount: '0.123456789012345678' }),
      ]),
    );
    expect(JSON.stringify(rows)).not.toContain(id('charge'));
  });
  it('ignores a physically similar unassigned fee in another region and withholds a mismatched shared row', async () => {
    const filter = { classId: seed.classId },
      before = await read('items', filter);
    const fee = await db.billingLineItem.findUniqueOrThrow({ where: { id: id('fee-shared-charge') } });
    await db.billingLineItem.create({
      data: {
        ...fee,
        id: randomUUID(),
        sourceFingerprint: randomUUID(),
        matchedLedgerId: null,
        rawPayload: { ...(fee.rawPayload as object), RegionId: 'cn-shanghai' },
      },
    });
    expect(await read('items', filter)).toEqual(before);
    await db.billingLineItem.update({
      where: { id: fee.id },
      data: { billingScope: 'platform', ownerUserId: null },
    });
    expect(await read('items', filter)).toEqual(before);
    await db.billingLineItem.update({
      where: { id: fee.id },
      data: { billingScope: 'user', ownerUserId: id('teacher') },
    });
    const after = await read('items', filter);
    expect([after.items.filter((r) => 'status' in r && r.status === 'shared').length, after.total]).toEqual([
      0,
      before.total,
    ]);
    expect(JSON.stringify(after)).not.toContain(fee.sourceFingerprint);
  });
  it('sums the hosts of one historical range for the original learner after an instructor retry', async () => {
    const workspace = await db.cloudWorkspace.create({
      data: { provider: 'alibaba_cloud', accountUid: randomUUID(), displayName: '编排费用验证' },
    });
    const rangeSeed = (await seedTeachingBilling(db, workspace.id)) as typeof seed,
      key = (n: string) => `${rangeSeed.prefix}-${n}`,
      learnerId = rangeSeed.pendingLearnerId;
    const [instance, original, fee] = await Promise.all([
      db.rangeInstance.findUniqueOrThrow({ where: { id: key('instance-pending') } }),
      db.provisionJob.findUniqueOrThrow({ where: { id: key('create-pending') } }),
      db.billingLineItem.findUniqueOrThrow({ where: { id: key('fee-charge') } }),
    ]);
    const regionId = 'cn-hangzhou',
      context = {
        provider: 'alibaba_cloud',
        cloudAccountContextId: key('context'),
        cloudAccountUid: workspace.accountUid,
        regionId,
        zoneId: 'cn-hangzhou-h',
      };
    const retry = await db.provisionJob.create({
      data: {
        cloudWorkspaceId: workspace.id,
        rangeInstanceId: instance.id,
        jobType: 'retry',
        triggeredBy: key('teacher'),
        topologySnapshot: { operation: 'create' },
        startedAt: original.startedAt,
        status: 'succeeded',
      },
    });
    await db.rangeInstance.update({
      where: { id: instance.id },
      data: {
        status: 'destroyed',
        lastJobId: retry.id,
        singleInstanceConfig: Prisma.DbNull,
        resourceSummary: { mode: 'opentofu', executionContext: context },
      },
    });
    await db.classEnrollment.updateMany({
      where: { classId: rangeSeed.classId, userId: learnerId },
      data: { removedAt: new Date() },
    });
    await db.classEnrollment.create({
      data: {
        classId: rangeSeed.movedClassId,
        userId: learnerId,
        username: '编排学员转入',
        normalizedUsername: '编排学员转入',
      },
    });
    for (const [jobId, amount] of [
      [original.id, '1.10'],
      [retry.id, '2.15'],
    ]) {
      const ledger = await db.billingLedgerResource.create({
        data: {
          cloudWorkspaceId: workspace.id,
          cloudAccountUid: workspace.accountUid,
          cloudResourceType: 'ecs',
          cloudResourceId: `i-${randomUUID()}`,
          regionId,
          rangeInstanceId: instance.id,
          sourceProvisionJobId: jobId,
          billingScope: 'user',
          ownerUserId: learnerId,
          billingStartAt: instance.createdAt,
          releasedAt: instance.createdAt,
        },
      });
      await db.billingLineItem.create({
        data: {
          cloudWorkspaceId: workspace.id,
          cloudAccountUid: workspace.accountUid,
          syncBatchId: fee.syncBatchId,
          sourceFingerprint: randomUUID(),
          billCycle: fee.billCycle,
          billingDate: fee.billingDate,
          productCode: 'ecs',
          billItem: '消费',
          cloudResourceType: 'ecs',
          cloudResourceId: ledger.cloudResourceId,
          billingScope: 'user',
          ownerUserId: learnerId,
          matchedLedgerId: ledger.id,
          pretaxAmount: amount,
          currency: 'CNY',
          rawPayload: {
            ...(fee.rawPayload as object),
            InstanceID: ledger.cloudResourceId,
            __platformPostReleaseCharge: true,
            Tag: `key:PlatformUserId value:${learnerId}`,
          },
        },
      });
    }
    const filters = { classId: rangeSeed.classId, learnerId, mode: 'range' as const };
    expect(await read('learners', filters, null, workspace.id)).toMatchObject({
      total: 1,
      items: [
        {
          learnerId,
          classId: rangeSeed.classId,
          environmentCount: 1,
          lineCount: 2,
          amounts: [{ currency: 'CNY', amount: '3.25' }],
        },
      ],
    });
    const detail = await read('items', filters, null, workspace.id);
    expect([
      detail.total,
      detail.items.every(
        (r) => 'status' in r && r.status === 'billed' && r.taskId === rangeSeed.taskId && r.round === 1,
      ),
    ]).toEqual([2, true]);
    expect(
      await read('items', { ...filters, classId: rangeSeed.movedClassId }, null, workspace.id),
    ).toMatchObject({ total: 0, items: [] });
  });
});
