const { randomUUID } = require('node:crypto');

// The caller owns the disposable database. Only original teaching and billing tables are seeded.
async function seedTeachingBilling(prisma, workspaceId) {
  const prefix = 'r52-' + randomUUID().slice(0, 8);
  const key = name => `${prefix}-${name}`;
  const now = new Date();
  const epoch = process.env.PLATFORM_BILLING_STARTED_AT;
  const birth = new Date(Math.max(+now - 3 * 86400000, epoch ? Date.parse(epoch) : 0));
  const day = date => new Date(+date + 8 * 3600000).toISOString().slice(0, 10);
  const dayText = day(now), billCycle = dayText.slice(0, 7);
  const future = new Date(+now + 86400000);
  const names = { learner: '原学员名', zero: '零额学员', pending: '待出账学员' };
  const regionId = 'cn-hangzhou';
  return prisma.$transaction(async tx => {
    const workspace = await tx.cloudWorkspace.findUniqueOrThrow({ where: { id: workspaceId } });
    if (workspace.provider !== 'alibaba_cloud' || !workspace.accountUid) throw new Error('Fixture needs an Aliyun workspace with a bound account in the disposable database');
    const account = workspace.accountUid;
    for (const user of ['teacher', ...Object.keys(names)]) {
      await tx.platformUser.create({ data: { id: key(user), username: key(user), loginUsername: key(user), passwordHash: '',
        cloudWorkspaceId: workspaceId, lifecycleType: user === 'teacher' ? 'staff' : 'class_managed' } });
    }
    for (const [suffix, name] of [['old', '原运营班'], ['new', '转入班']]) {
      await tx.teachingClass.create({ data: { id: key(suffix), name, cloudWorkspaceId: workspaceId,
        createdByUserId: key('teacher'), expiresAt: future, teachers: { create: { userId: key('teacher') } } } });
    }
    for (const [user, username] of Object.entries(names)) await tx.classEnrollment.create({ data: {
      classId: key('old'), userId: key(user), username, normalizedUsername: username } });
    const question = await tx.theoryQuestion.create({ data: { cloudWorkspaceId: workspaceId, createdByUserId: key('teacher') } });
    const version = await tx.theoryQuestionVersion.create({ data: { questionId: question.id, version: 1, title: '实例费用核对',
      description: '', prompt: '', type: 'practical', tags: [], options: [], correctOptionIds: [], explanation: '', defaultPoints: 1 } });
    const paper = await tx.theoryPaper.create({ data: { cloudWorkspaceId: workspaceId, createdByUserId: key('teacher') } });
    const itemId = key('item');
    const pv = await tx.theoryPaperVersion.create({ data: { paperId: paper.id, version: 1, title: '费用教学卷', description: '',
      questionCount: 1, totalPoints: 1, items: { create: { id: itemId, position: 1, points: 1, questionVersionId: version.id } } } });
    await tx.theoryAssessmentTask.create({ data: { id: key('task'), classId: key('old'), createdByUserId: key('teacher'),
      paperVersionId: pv.id, operationId: key('op'), requestHash: prefix, title: '按实例核对账单', description: '', className: '原运营班',
      paperTitle: '费用教学卷', questions: [{ id: itemId, type: 'practical', title: '实例费用核对' }], totalPoints: 1,
      opensAt: new Date(+birth - 60000), closesAt: future, maxAttempts: 1, aggregation: 'highest', publishedAt: birth,
      participants: { create: Object.entries(names).map(([user, username]) => ({ userId: key(user), username,
        attempts: { create: { id: key('attempt-' + user), number: 1, startedAt: birth, deadline: future } } })) } } });
    for (const user of [...Object.keys(names), 'private']) {
      const actor = key(user === 'private' ? 'learner' : user), jobId = key('create-' + user);
      await tx.rangeInstance.create({ data: { id: key('instance-' + user), name: user === 'private' ? '私人主机名称' : `${names[user]}的教学实例`,
        createdAt: birth, status: 'running', cloudWorkspaceId: workspaceId, instanceMode: user === 'pending' ? 'range' : 'single', ownerUserId: actor, creatorUserId: actor,
        ...(user === 'private' ? {} : { teachingAttemptId: key('attempt-' + user), teachingPaperItemId: itemId }),
        singleInstanceConfig: { cloudAccountUid: account, cloudAccountContextId: key('context'), regionId, zoneId: 'cn-hangzhou-h', nativeCreateJobId: jobId } } });
      await tx.provisionJob.create({ data: { id: jobId, rangeInstanceId: key('instance-' + user), jobType: 'create', triggeredBy: actor,
        cloudWorkspaceId: workspaceId, createdAt: birth, startedAt: birth, finishedAt: birth, status: 'succeeded' } });
    }
    await tx.teachingClass.update({ where: { id: key('old') }, data: { name: '已改名的运营班' } });
    await tx.classEnrollment.updateMany({ where: { classId: key('old'), userId: key('learner') }, data: { removedAt: now } });
    await tx.classEnrollment.create({ data: { classId: key('new'), userId: key('learner'), username: '调班后学员名', normalizedUsername: '调班后学员名' } });
    await tx.theoryAssessmentTask.update({ where: { id: key('task') }, data: { closesAt: new Date(+birth + 1000) } });
    async function ledger(name, user, options = {}) {
      return tx.billingLedgerResource.create({ data: { id: key('ledger-' + name), cloudWorkspaceId: workspaceId, cloudAccountUid: account,
        regionId, cloudResourceId: 'i-' + key(name), cloudResourceType: 'ecs', billingScope: 'user', ownerUserId: key(user === 'private' ? 'learner' : user),
        rangeInstanceId: key('instance-' + user), sourceProvisionJobId: key('create-' + user), billingStartAt: birth, ...options } });
    }
    const host = await ledger('host', 'learner');
    const zero = await ledger('zero', 'zero');
    const shared = await ledger('shared', 'learner', { tagsSnapshot: { PlatformNetworkProfileKey: key('network') } });
    const conflict = await ledger('conflict', 'learner', { sourceProvisionJobId: key('create-private') });
    const image = await ledger('image', 'learner', { cloudResourceType: 'image', platformImageAssetId: key('asset') });
    const privateHost = await ledger('private', 'private');
    async function fee(name, resource, amount, currency, item = '消费') {
      const rawPayload = { ProductCode: resource.cloudResourceType, InstanceID: resource.cloudResourceId, OwnerID: account,
        BillAccountID: account, RegionId: regionId, BillingDate: dayText, Item: item === '退款' ? 'Refund' : 'Consumption' };
      return tx.billingLineItem.create({ data: { id: key('fee-' + name), cloudWorkspaceId: workspaceId, cloudAccountUid: account,
        syncBatchId: (epoch ? `billing-current:${new Date(epoch).toISOString()}:` : '') + prefix,
        sourceFingerprint: key(name), billCycle, billingDate: new Date(dayText + 'T00:00:00Z'), productCode: resource.cloudResourceType,
        billItem: item, cloudResourceId: resource.cloudResourceId, cloudResourceType: resource.cloudResourceType,
        pretaxAmount: amount, currency, billingScope: resource.billingScope, ownerUserId: resource.ownerUserId, matchedLedgerId: resource.id,
        financialGroupKey: key('group-' + resource.id), revisionId: key('revision'), rawPayload } });
    }
    await fee('charge', host, '10.23', 'CNY');
    await fee('refund', host, '-1.11', 'CNY', '退款');
    await fee('usd', host, '0.123456789012345678', 'USD');
    await fee('zero-charge', zero, '0', 'CNY');
    await fee('shared-charge', shared, '882', 'CNY');
    await fee('conflict-charge', conflict, '883', 'CNY');
    await fee('private-charge', privateHost, '884', 'CNY');
    await fee('image-charge', image, '885', 'CNY');
    return { workspaceId, prefix, classId: key('old'), movedClassId: key('new'), taskId: key('task'), learnerId: key('learner'),
      zeroLearnerId: key('zero'), pendingLearnerId: key('pending'), billCycle, expected: { CNY: '9.12', USD: '0.123456789012345678' } };
  }, { timeout: 30000 });
}
module.exports = { seedTeachingBilling };
if (require.main === module) {
  const [flag, workspaceId] = process.argv.slice(2);
  if (flag !== '--workspace-id' || !workspaceId || !['/verify', '/teaching_billing_test'].includes(new URL(process.env.DATABASE_URL).pathname)) {
    throw new Error('Use a disposable verify or teaching_billing_test database and --workspace-id <id>');
  }
  const { PrismaClient } = require(require.resolve('@aliyun-cyber-range/database/generated/client', { paths: [process.cwd(), require('node:path').resolve(__dirname, '../..'), '/app/apps/api'] }));
  const db = new PrismaClient();
  seedTeachingBilling(db, workspaceId).then(record => console.log(JSON.stringify(record))).catch(error => {
    console.error(error.message); process.exitCode = 1;
  }).finally(() => db.$disconnect());
}
