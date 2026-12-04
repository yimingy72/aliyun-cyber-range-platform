const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const root = '/app/apps/api/dist/apps/api/src/';
const load = (module, name) => require(root + module)[name];
const db = new (load('database/prisma.service', 'PrismaService'))();
const repo = new (load('database/prisma-admin.repository', 'PrismaAdminRepository'))(db);
const config = new (load('admin/system-config.service', 'SystemConfigService'))(
  db,
  new (load('admin/cloud-account-contexts.service', 'CloudAccountContextsService'))(db),
);
const closure = new (load(
  'provisioning/teaching-environment-closure.service',
  'TeachingEnvironmentClosureService',
))(db);
const provisioner = new (load('provisioning/open-tofu-range-provisioner', 'OpenTofuRangeProvisioner'))();
const worker = new (load('provisioning/provisioning-worker.service', 'ProvisioningWorkerService'))(
  repo,
  provisioner,
  config,
  undefined,
  undefined,
  undefined,
  undefined,
  undefined,
  undefined,
  undefined,
  undefined,
  undefined,
  closure,
);
const access = new (load('authorization/platform-access.service', 'PlatformAccessService'))(db);
const classes = new (load('teaching/teaching-class.service', 'TeachingClassService'))(db, access);
const actions = new (load('admin/range-instance-node-actions.service', 'RangeInstanceNodeActionsService'))(
  repo,
  config,
  {},
);
const templates = new (load('admin/range-templates.service', 'RangeTemplatesService'))(repo);
const ranges = new (load('admin/range-instances.service', 'RangeInstancesService'))(
  repo,
  templates,
  config,
  new (load('provisioning/cidr-pool.service', 'CidrPoolService'))(),
  worker,
  undefined,
  closure,
);
const teaching = new (load('teaching/teaching-instances.service', 'TeachingInstancesService'))(
  db,
  classes,
  actions,
);
const learnerEnv = new (load('teaching/learner-environment.service', 'LearnerEnvironmentService'))(
  db,
  null,
  ranges,
);
const power = new (load('teaching/learner-range-node-power.service', 'LearnerRangeNodePowerService'))(
  db,
  actions,
);
const learner = new (load('teaching/learner-instances.controller', 'LearnerInstancesController'))(
  teaching,
  null,
  learnerEnv,
  power,
);
const { runInSystemCloudWorkspaceScope: sys, runInCloudWorkspace } = require(
  root + 'auth/cloud-workspace-scope',
);
const { requireTeachingTemplateSource } = require(root + 'teaching/teaching-template-source');
const { practicalScoringVersion } = require(root + 'assessment/theory-assessment-paper');
const { compileTemplateTopology } = require(
  require.resolve('@aliyun-cyber-range/scenario-runtime/compiled', { paths: ['/app/apps/api'] }),
);
const provider = 'alibaba_cloud',
  workspace = 'isolated-workspace',
  accountUid = '9900000000000001';
const context = 'isolated-context',
  region = process.env.TEACHING_FIXTURE_REGION,
  zone = `${region}-i`;
const issuer = 'https://range-probe.local.invalid/';
process.env.OIDC_ISSUER = issuer;
process.env.PLATFORM_RBAC_MODE = 'enforce';
const scoped = (fn) =>
  runInCloudWorkspace(
    {
      cloudWorkspaceId: workspace,
      accountUid,
      provider,
      cloudAccountContextId: context,
      actorUserId: 'teacher',
    },
    fn,
  );
const author = {
  id: 'teacher',
  role: 'user',
  rbacMode: 'enforce',
  permissions: ['range.template.write', 'range.template.private.read'],
};
const reader = { id: 'learner', role: 'user', rbacMode: 'enforce', permissions: ['range.template.read'] };
const manager = { id: 'manager', role: 'admin', rbacMode: 'enforce', isPlatformManager: true };
const broadLearner = {
  ...reader,
  permissions: [
    ...reader.permissions,
    'range.orchestration.read',
    'range.orchestration.write',
    'range.job.read',
    'range.credentials.read',
  ],
};
const jobs = new (load('admin/provision-jobs.service', 'ProvisionJobsService'))(repo);
const at = (minutes) => new Date(Date.now() + minutes * 60_000);
const request = (person = 'learner') => {
  const user = { id: person, username: '同名学员', cloudWorkspaceId: workspace, role: 'user' };
  return {
    headers: { 'x-cloud-workspace-id': workspace },
    adminUser: user,
    authContext: { user, source: 'web', oauthClientId: 'test' },
  };
};
const target = { attemptId: 'attempt-learn', paperItemId: 'item1' };
const original = (instanceId) =>
  sys(() => db.rangeInstance.findUniqueOrThrow({ where: { id: instanceId }, include: { lastJob: true } }));
const launch = (requestId = randomUUID(), tgt = target) => learner.launch(request(), tgt, { requestId });
const list = () => learner.list(request(), target);
const input = {
  name: '普通系统编排验证',
  slug: 'learner-frozen-range',
  version: 'v1',
  cloudProvider: provider,
  iacType: 'opentofu',
  modulePathOrRef: 'infra/opentofu/modules/alicloud-enterprise-range',
  primaryVpcCidr: '10.33.0.0/16',
  defaultRegion: region,
  defaultZoneId: zone,
};
const graph = (asset, label) => {
  const host = (key, index, name) => ({
    id: key,
    kind: 'ecs',
    label: name,
    zoneKey: 'ordinary',
    role: index === 10 ? 'entry' : 'service',
    privateIp: `10.33.1.${index}`,
    exposePublic: false,
    image: '普通系统',
    imageId: asset.imageId,
    platformImageAssetId: asset.id,
    imageStrategy: { mode: 'fixed', imageId: asset.imageId },
    instanceTypeStrategy: { mode: 'auto' },
    nics: [
      {
        id: `nic-${key}`,
        switchId: 'switch',
        privateIp: `10.33.1.${index}`,
        secondaryIps: [],
        securityGroupRules: [],
      },
    ],
    networkInterfaces: [],
    dnatMappings: [],
    portGroups: [],
    initScript: '',
  });
  return JSON.parse(
    JSON.stringify(
      compileTemplateTopology(
        {
          schemaVersion: '2.0.0',
          nodes: [
            {
              id: 'router',
              kind: 'router',
              label: 'Router',
              routeRole: 'vpc',
              egressType: 'none',
              bindEip: false,
            },
            {
              id: 'switch',
              kind: 'switch',
              label: 'Switch',
              zoneKey: 'ordinary',
              cidr: '10.33.1.0/24',
              purpose: 'public-entry',
              aclRules: [],
              nat: { snatEnabled: false, dnatMappings: [] },
            },
            host('shown', 10, label),
            host('hidden', 20, '隐蔽主机'),
          ],
          edges: [
            { id: 'a', fromNodeId: 'router', toNodeId: 'switch', relationType: 'manual' },
            { id: 'b', fromNodeId: 'switch', toNodeId: 'shown', relationType: 'manual' },
            { id: 'c', fromNodeId: 'switch', toNodeId: 'hidden', relationType: 'manual' },
          ],
        },
        input,
      ),
    ),
  );
};
async function seed() {
  await access.ensurePresetRoles();
  await sys(async () => {
    await db.cloudWorkspace.create({
      data: { id: workspace, provider, accountUid, displayName: '隔离空间' },
    });
    await db.cloudAccountContext.create({
      data: {
        id: context,
        cloudWorkspaceId: workspace,
        displayName: '仅测试',
        provider,
        accountUid,
        regionId: region,
        zoneId: zone,
        status: 'ready',
        accessKeyId: process.env.TEACHING_FIXTURE_KEY,
        accessKeySecret: 'isolated-password',
        imageImportBucket: '',
      },
    });
    await db.cloudWorkspace.update({
      where: { id: workspace },
      data: { activeCloudAccountContextId: context },
    });
    for (const person of ['teacher', 'learner', 'same-name', 'manager']) {
      await db.platformUser.create({
        data: {
          id: person,
          username: person,
          loginUsername: person,
          passwordHash: '',
          oidcIssuer: issuer,
          oidcSubject: person,
          cloudWorkspaceId: workspace,
          lifecycleType: ['teacher', 'manager'].includes(person) ? 'staff' : 'class_managed',
        },
      });
      await db.workspaceMembership.create({
        data: { id: `member-${person}`, userId: person, cloudWorkspaceId: workspace, source: 'test' },
      });
      if (person !== 'teacher')
        await db.userRoleAssignment.create({
          data: {
            id: `grant-${person}`,
            userId: person,
            roleId: person === 'manager' ? 'role-platform-admin' : 'role-learner',
            scopeType: 'platform',
            scopeId: '',
          },
        });
    }
    await db.teachingClass.create({
      data: {
        id: 'class',
        cloudWorkspaceId: workspace,
        name: '隔离班',
        createdByUserId: 'teacher',
        expiresAt: at(60),
        enrollments: { create: { userId: 'learner', username: '同名学员', normalizedUsername: '同名学员' } },
      },
    });
  });
  return scoped(async () => {
    await repo.upsertImageSnapshots({
      provider,
      accountUid,
      regionId: region,
      scope: 'public',
      snapshots: [
        {
          imageId: 'm-ordinary-os',
          sourceImageName: '普通操作系统',
          status: 'Available',
          isAvailable: true,
          lastSyncedAt: new Date(),
        },
      ],
    });
    const [snapshot] = await repo.listImageSnapshots({ imageId: 'm-ordinary-os' });
    const asset = await repo.collectPlatformImageAsset({
      snapshotId: snapshot.id,
      displayName: '普通系统',
      visibility: 'platform',
      ownerUserId: 'teacher',
    });
    const template = await repo.createRangeTemplate({
      ...input,
      ...graph(asset, '初版公开节点'),
      ownerUserId: 'teacher',
      createdBy: 'teacher',
    });
    await templates.publishToPlatform(template.id, template.revision, author);
    const versionId = (await repo.getRangeTemplateById(template.id)).currentPublishedVersionId;
    const source = await sys(() =>
      db.$transaction((tx) => requireTeachingTemplateSource(tx, workspace, versionId, template.id)),
    );
    return { asset, template, source };
  });
}
async function seedPublishedTask(source) {
  const configuration = (id) =>
    id === 'item1'
      ? { templateSource: source, visibleNodes: [{ key: 'shown', ports: [2222, 8443] }] }
      : { imageSource: source.nodes[0].imageSource, ports: [2222] };
  await sys(async () => {
    const versions = await Promise.all(
      ['item1', 'item2'].map(async (id) => {
        const question = await db.theoryQuestion.create({
          data: { cloudWorkspaceId: workspace, createdByUserId: 'teacher' },
        });
        return db.theoryQuestionVersion.create({
          data: {
            title: '验证公开节点',
            description: '',
            prompt: '检查系统',
            type: 'practical',
            tags: [],
            options: [],
            correctOptionIds: [],
            explanation: '',
            defaultPoints: 1,
            questionId: question.id,
            version: 1,
            ...configuration(id),
          },
        });
      }),
    );
    const paper = await db.theoryPaper.create({
      data: { cloudWorkspaceId: workspace, createdByUserId: 'teacher' },
    });
    const paperVersion = await db.theoryPaperVersion.create({
      data: {
        paperId: paper.id,
        version: 1,
        title: '隔离卷',
        description: '',
        questionCount: 2,
        totalPoints: 2,
        items: {
          create: ['item1', 'item2'].map((id, index) => ({
            id,
            position: index + 1,
            points: 1,
            questionVersionId: versions[index].id,
          })),
        },
      },
    });
    await db.theoryAssessmentTask.create({
      data: {
        id: 'task',
        kind: 'practice',
        classId: 'class',
        createdByUserId: 'teacher',
        paperVersionId: paperVersion.id,
        operationId: 'op',
        requestHash: 'isolated',
        title: '编排演练',
        description: '',
        className: '隔离班',
        paperTitle: '隔离卷',
        maxAttempts: null,
        aggregation: 'highest',
        opensAt: at(-5),
        closesAt: at(100),
        publishedAt: at(-5),
        totalPoints: 2,
        environmentLimit: 1,
        scoringVersion: practicalScoringVersion,
        questions: ['item1', 'item2'].map((id) => ({
          id,
          type: 'practical',
          title: '隔离资料整理',
          stem: '整理资料',
          points: 1,
          options: [],
          correctOptionIds: [],
          attachments: [],
          subquestions: [{ id: 'part-1', points: 1, prompt: '请填写结果', answers: ['sample'] }],
          ...configuration(id),
        })),
        participants: {
          create: {
            userId: 'learner',
            username: '同名学员',
            attempts: { create: { id: target.attemptId, number: 1, startedAt: at(-2), deadline: at(90) } },
          },
        },
      },
    });
  });
}
async function runJob(instanceId, status, type) {
  const before = await original(instanceId);
  assert.equal(before.lastJob.status, 'pending');
  assert.equal(before.lastJob.jobType, type);
  await worker.process(before.lastJob.id);
  const after = await original(instanceId);
  assert.equal(after.status, status, [after.lastJob.status, after.lastJob.errorSummary].join(' '));
  return after;
}
async function probe() {
  assert.equal(new URL(process.env.DATABASE_URL).pathname, '/learner_frozen_range_test');
  const { asset, template, source } = await seed();
  await seedPublishedTask(source);
  await scoped(async () => {
    const read = () => repo.getRangeTemplateById(template.id);
    await templates.returnToPrivate(template.id, (await read()).revision, author);
    await assert.rejects(
      ranges.prepareLaunchConfirmation(
        {
          templateId: template.id,
          usePublishedVersion: true,
          name: '独立启动',
          expiresAt: at(60).toISOString(),
        },
        reader,
      ),
      { status: 403 },
    );
    await assert.rejects(
      sys(() => db.$transaction((tx) => requireTeachingTemplateSource(tx, workspace, source))),
      { status: 409 },
    );
    await db.platformImageAsset.update({ where: { id: asset.id }, data: { visibility: 'private' } });
  });
  assert.deepEqual((await list()).environment, {
    source: 'ready',
    mode: 'range',
    used: 0,
    limit: 1,
    canLaunch: true,
    deadline: (await list()).environment.deadline,
  });
  const launchId = randomUUID();
  const [first, duplicate] = await Promise.all([launch(launchId), launch(launchId)]);
  assert.deepEqual(first, duplicate);
  assert.equal(first.status, 'accepted');
  const singleTarget = { ...target, paperItemId: 'item2' };
  assert.deepEqual((await learner.list(request(), singleTarget)).environment.mode, 'single');
  assert.equal((await learner.list(request(), singleTarget)).environment.used, 1);
  await assert.rejects(launch(randomUUID(), singleTarget), { status: 409 });
  await assert.rejects(learner.list(request('same-name'), target), { status: 403 });
  const running = await runJob(first.instanceId, 'running', 'create');
  assert.equal(running.sourceTemplateVersionId, source.versionId);
  assert.equal(running.lastJob.triggeredBy, 'learner');
  const ledger = (releasedAt) =>
    sys(() =>
      db.billingLedgerResource.count({
        where: {
          cloudWorkspaceId: workspace,
          rangeInstanceId: first.instanceId,
          sourceProvisionJobId: running.lastJob.id,
          ownerUserId: 'learner',
          cloudResourceType: 'ecs',
          releasedAt,
        },
      }),
    );
  assert.equal(await ledger(null), 2);
  assert.equal(running.templateSlugSnapshot, input.slug);
  await scoped(async () => {
    await assert.rejects(ranges.getById(running.id, broadLearner), { status: 403 });
    await assert.rejects(ranges.getAccessById(running.id, broadLearner), { status: 403 });
    await assert.rejects(actions.run(running.id, 'hidden', 'reboot', {}, broadLearner), { status: 403 });
    await assert.rejects(jobs.getById(running.lastJob.id, broadLearner, true), { status: 403 });
  });
  let item = (await list()).items[0];
  assert.deepEqual(item.entries, []);
  assert.deepEqual(item.nodes, [
    {
      id: 'shown',
      name: '初版公开节点',
      state: 'running',
      entries: [{ ip: '203.0.113.11', ports: [2222, 8443] }],
      canStart: false,
      canStop: true,
      canReboot: true,
    },
  ]);
  assert(!JSON.stringify(item).includes('隐蔽主机'));
  const node = { ...target, id: first.instanceId, nodeId: 'shown' };
  const stop = { action: 'stop', requestId: randomUUID(), expectedVersion: item.version };
  await assert.rejects(learner.changeNodePower(request(), { ...node, nodeId: 'hidden' }, stop), {
    status: 404,
  });
  const receipt = await learner.changeNodePower(request(), node, stop);
  assert.deepEqual(receipt, { requestId: stop.requestId, action: 'stop', status: 'accepted' });
  assert.deepEqual(await learner.changeNodePower(request(), node, stop), receipt);
  assert.deepEqual(await learner.nodePowerStatus(request(), { ...node, requestId: stop.requestId }), receipt);
  item = (await list()).items[0];
  assert.equal(item.nodes[0].state, 'stopped');
  assert.deepEqual(item.nodes[0].entries, []);
  assert.equal(
    (
      await learner.changeNodePower(request(), node, {
        action: 'start',
        requestId: randomUUID(),
        expectedVersion: item.version,
      })
    ).status,
    'accepted',
  );
  item = (await list()).items[0];
  assert.equal(
    (
      await learner.changeNodePower(request(), node, {
        action: 'reboot',
        requestId: randomUUID(),
        expectedVersion: item.version,
      })
    ).status,
    'accepted',
  );
  await scoped(async () => {
    await db.platformImageAsset.update({ where: { id: asset.id }, data: { visibility: 'platform' } });
    let current = await repo.getRangeTemplateById(template.id);
    await repo.saveRangeTemplateTopology(template.id, {
      ...graph(asset, '新版节点'),
      expectedRevision: current.revision,
    });
    current = await repo.getRangeTemplateById(template.id);
    await templates.publishToPlatform(template.id, current.revision, author);
    assert.notEqual(
      (await repo.getRangeTemplateById(template.id)).currentPublishedVersionId,
      source.versionId,
    );
    assert.equal((await repo.getRangeTemplateVersionById(source.versionId)).status, 'archived');
    await db.platformImageAsset.update({ where: { id: asset.id }, data: { visibility: 'private' } });
  });
  item = (await list()).items[0];
  const release = { requestId: randomUUID(), expectedVersion: item.version };
  assert.deepEqual(await learner.release(request(), node, release), {
    requestId: release.requestId,
    status: 'pending_destroy',
  });
  await assert.rejects(launch(), { status: 409 });
  await runJob(first.instanceId, 'destroyed', 'destroy');
  assert.deepEqual(await learner.releaseStatus(request(), { ...node, requestId: release.requestId }), {
    requestId: release.requestId,
    status: 'destroyed',
  });
  assert.equal(
    (await learner.launchStatus(request(), { ...target, requestId: launchId })).status,
    'released',
  );
  assert.equal(await ledger({ not: null }), 2);
  assert.equal((await list()).environment.used, 0);
  const second = await launch();
  assert.notEqual(second.instanceId, first.instanceId);
  globalThis.rangeFixtureFailAfterCreate = true;
  const failed = await runJob(second.instanceId, 'create_failed', 'create');
  const proof = await sys(() =>
    db.provisionJobStepLog.findFirstOrThrow({
      where: { jobId: failed.lastJobId, stepName: 'confirm_failed_create_cleanup' },
    }),
  );
  await sys(() =>
    db.provisionJobStepLog.update({ where: { id: proof.id }, data: { message: 'unverified' } }),
  );
  await scoped(() => assert.rejects(ranges.triggerRetry(second.instanceId, manager), { status: 409 }));
  assert.equal((await original(second.instanceId)).lastJobId, failed.lastJob.id);
  await sys(() =>
    db.provisionJobStepLog.update({ where: { id: proof.id }, data: { message: proof.message } }),
  );
  await scoped(() => assert.rejects(ranges.triggerRetry(second.instanceId, broadLearner), { status: 403 }));
  const retry = await scoped(() => ranges.triggerRetry(second.instanceId, manager));
  assert.equal(retry.topologySnapshot.teachingRangeRetryOfJobId, failed.lastJob.id);
  assert.equal(
    (await runJob(second.instanceId, 'running', 'retry')).sourceTemplateVersionId,
    source.versionId,
  );
  assert.equal(
    (await learner.launchStatus(request(), { ...target, requestId: second.requestId })).status,
    'running',
  );
  item = (await list()).items.find((row) => row.id === second.instanceId);
  assert.equal(item.nodes[0].name, '初版公开节点');
  await learner.release(
    request(),
    { ...target, id: second.instanceId },
    { requestId: randomUUID(), expectedVersion: item.version },
  );
  await runJob(second.instanceId, 'destroyed', 'destroy');
  const third = await launch();
  await sys(() => db.platformImageAsset.update({ where: { id: asset.id }, data: { enabled: false } }));
  const cancelled = await runJob(third.instanceId, 'destroyed', 'create');
  assert.equal(cancelled.lastJob.status, 'cancelled');
  assert.equal(cancelled.resourceSummary, null);
  assert.equal((await list()).environment.used, 0);
  await assert.rejects(launch(), { status: 409 });
  await sys(async () => {
    await db.platformImageAsset.update({ where: { id: asset.id }, data: { enabled: true } });
    await db.cloudImageSnapshot.update({
      where: { id: source.nodes[0].imageSource.sourceSnapshotId },
      data: { imageId: 'm-different-ordinary-os' },
    });
  });
  await assert.rejects(launch(), { status: 409 });
  console.log(
    'PASS private first open, frozen original node scope and power, original billing and destroy, archived original reopen and verified retry, generic scope denial, and disabled or changed image rejection',
  );
}
probe()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => db.$disconnect());
