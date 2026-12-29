import { verifiedTeachingRelease } from '../src/teaching/teaching-instance-destroy';
import { TeachingEnvironmentRebuildService } from '../src/teaching/teaching-environment-rebuild.service';
import { TeachingMaintenanceAccess } from '../src/teaching/teaching-maintenance-access';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Prisma } from '@aliyun-cyber-range/database/generated/client';
import * as imageCapacity from '../src/admin/aliyun-image-capacity';
import { CloudAccountContextsService } from '../src/admin/cloud-account-contexts.service';
import { RangeInstanceNodeActionsService } from '../src/admin/range-instance-node-actions.service';
import { SingleInstanceBatchExecutionService } from '../src/admin/single-instance-batch-execution.service';
import { SingleInstanceNetworkService } from '../src/admin/single-instance-network.service';
import { SingleInstanceOpenTofuExecutionService } from '../src/admin/single-instance-opentofu-execution.service';
import { SingleInstancesService } from '../src/admin/single-instances.service';
import { SystemConfigService } from '../src/admin/system-config.service';
import { practicalScoringVersion } from '../src/assessment/theory-assessment-paper';
import { TheoryAssessmentService } from '../src/assessment/theory-assessment.service';
import { runInSystemCloudWorkspaceScope } from '../src/auth/cloud-workspace-scope';
import type { AuthenticatedPlatformRequest } from '../src/auth/request-auth-context';
import { PlatformAccessService } from '../src/authorization/platform-access.service';
import * as adminQueries from '../src/database/admin-queries';
import { AdminTransactionsService } from '../src/database/admin-transactions.service';
import { PrismaService } from '../src/database/prisma.service';
import { CidrPoolService } from '../src/provisioning/cidr-pool.service';
import { ProvisioningWorkerService } from '../src/provisioning/provisioning-worker.service';
import { singleNetworkWorkspaceKey, type SingleInstanceNetworkBootstrapService } from '../src/provisioning/single-instance-network-bootstrap';
import { TeachingEnvironmentClosureService } from '../src/provisioning/teaching-environment-closure.service';
import { LearnerEnvironmentService } from '../src/teaching/learner-environment.service';
import { LearnerInstancesController } from '../src/teaching/learner-instances.controller';
import { TeachingClassService } from '../src/teaching/teaching-class.service';
import { requireFrozenTeachingImages, requireTeachingImageSource, type TeachingImageSource } from '../src/teaching/teaching-image-source';
import { TeachingInstancesService } from '../src/teaching/teaching-instances.service';

const url = process.env.LEARNER_ENVIRONMENT_TEST_DATABASE_URL;
(url ? describe : describe.skip)('learner single environment intake and original jobs in PostgreSQL', () => {
  const prefix = randomUUID();
  const id = (name: string) => `${prefix}-${name}`;
  const issuer = 'https://learner-environment.local.invalid';
  const at = (minutes: number) => new Date(Date.now() + minutes * 60_000);
  const region = 'cn-shanghai', zone = 'cn-shanghai-e';
  const firstRegion = 'cn-beijing', firstZone = 'cn-beijing-h';
  const sameName = '重名学员';
  const target = (task: string, slot = 1) => ({ attemptId: id(`attempt-${task}`), paperItemId: id(`item-${slot}`) });
  const prev = { issuer: process.env.OIDC_ISSUER, mode: process.env.PLATFORM_RBAC_MODE };
  let db: PrismaService;
  let root: string;
  let learner: LearnerInstancesController;
  let assessment: TheoryAssessmentService;
  let rebuilds: TeachingEnvironmentRebuildService;
  let environments: LearnerEnvironmentService;
  let worker: ProvisioningWorkerService;
  let executor: SingleInstanceOpenTofuExecutionService;
  let closures: TeachingEnvironmentClosureService;
  let activeSource: TeachingImageSource;
  let priorSource: TeachingImageSource;
  let firstSource: TeachingImageSource;
  let specLookup: jest.SpyInstance;
  let profileLookup: jest.SpyInstance;
  let bootstrap: jest.Mock;
  const scope = runInSystemCloudWorkspaceScope;
  const original = (instanceId: string) => scope(() => db.rangeInstance.findUniqueOrThrow({ where: { id: instanceId }, include: { lastJob: true } }));
  const assetEnabled = (enabled: boolean) => scope(() => db.platformImageAsset.update({ where: { id: activeSource.assetId }, data: { enabled } }));
  function request(person = 'learner'): AuthenticatedPlatformRequest {
    const user = { id: id(person), username: sameName, cloudWorkspaceId: id('workspace'), role: 'user' as const };
    return { headers: { 'x-cloud-workspace-id': id('workspace') }, adminUser: user, authContext: { user, source: 'web', oauthClientId: 'test' } };
  }
  const launch = (task: string, slot = 1, requestId: string = randomUUID(), person?: string) => learner.launch(request(person), target(task, slot), { requestId });
  const list = (task: string, slot = 1, person?: string) => learner.list(request(person), target(task, slot));
  const receipt = (task: string, requestId: string, slot = 1) => learner.launchStatus(request(), { ...target(task, slot), requestId });
  async function runOriginalJob(instanceId: string) {
    const row = await original(instanceId);
    expect(row.lastJob?.status).toBe('pending');
    await worker.process(row.lastJobId!);
    return original(instanceId);
  }

  type NetworkIdentity = Parameters<SingleInstanceNetworkBootstrapService['readRecoveryProfile']>[0];
  function networkFixture(identity: NetworkIdentity) {
    return { ...identity, managedByPlatform: true,
      workspaceKey: singleNetworkWorkspaceKey(identity.cloudAccountUid, identity.regionId, identity.zoneId, identity.provider, identity.cloudAccountContextId),
      vpcId: 'vpc-first-region', vpcCidr: '10.221.0.0/16', securityGroupId: 'sg-first-region', securityGroupName: 'isolated',
      vswitchIds: ['vsw-first-1', 'vsw-first-2', 'vsw-first-3'], vswitchCidrs: ['10.221.1.0/24', '10.221.2.0/24', '10.221.3.0/24'] };
  }

  beforeAll(async () => {
    if (!url || !['127.0.0.1', 'r2-learner-api-db', 'teaching-ci-postgres'].includes(new URL(url).hostname) || new URL(url).pathname !== '/learner_environment_test')
      throw new Error('Requires the dedicated isolated learner environment database');
    process.env.OIDC_ISSUER = issuer;
    process.env.PLATFORM_RBAC_MODE = 'enforce';
    db = new PrismaService({ datasources: { db: { url } } });
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'learner-environment-'));
    const access = new PlatformAccessService(db);
    await access.ensurePresetRoles();
    const config = new SystemConfigService(db, new CloudAccountContextsService(db));
    specLookup = jest.spyOn(config, 'getInstanceTypeAvailabilityInContext').mockImplementation(async ({ cpu, memory }, account) => ({
      cpu, memory, regionId: account.defaultRegion, zoneId: account.defaultZoneId, exactAvailable: true, warning: null,
      matches: [{ instanceTypeId: 'ecs.e-c1m1.large', cpu, memoryGiB: memory, family: 'ecs.e', generation: 'fixture', architecture: 'X86_64' }],
    }));
    jest.spyOn(imageCapacity, 'readAliyunImageSystemDisk').mockImplementation(async (_account, imageId) => ({ imageId, minimumSystemDiskSize: 20, requestId: 'fixture-image' }));
    jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('The isolated environment suite does not contact providers'));
    profileLookup = jest.spyOn(adminQueries, 'getSingleInstanceNetworkProfileQuery');
    bootstrap = jest.fn(async (input: Parameters<SingleInstanceNetworkBootstrapService['bootstrapDefaultProfile']>[0]) => {
      expect(input).toMatchObject({ regionId: firstRegion, zoneId: firstZone, cloudAccountContextId: id('first-source'), createdByUserId: id('learner') });
      await input.onApplyStart?.();
      const pending = await scope(() => db.singleInstanceNetworkProfile.findFirstOrThrow({ where: { cloudWorkspaceId: id('workspace'), regionId: firstRegion } }));
      expect(pending).toMatchObject({ status: 'destroying', cloudAccountContextId: id('first-source') });
      return networkFixture(input);
    });
    const networkBootstrap: Pick<SingleInstanceNetworkBootstrapService, 'bootstrapDefaultProfile' | 'readRecoveryProfile'> = {
      bootstrapDefaultProfile: bootstrap,
      readRecoveryProfile: async identity => networkFixture(identity),
    };
    const network = new SingleInstanceNetworkService(db, config, networkBootstrap as SingleInstanceNetworkBootstrapService, new CidrPoolService());
    const native = new SingleInstanceBatchExecutionService(db, config);
    executor = new SingleInstanceOpenTofuExecutionService(db, config, native, { workspacesRootDir: root, env: { RANGE_PROVISIONER_MODE: 'dry-run' } });
    const classes = new TeachingClassService(db, access);
    const maintenance = new TeachingMaintenanceAccess(db, classes);
    closures = new TeachingEnvironmentClosureService(db, maintenance);
    worker = new ProvisioningWorkerService(db, {} as never, config, native, undefined, executor,
      undefined, undefined, undefined, undefined, undefined, undefined, closures);
    const actions = new RangeInstanceNodeActionsService(db, config, {} as never);
    assessment = new TheoryAssessmentService(db, access, classes, {} as never);
    const teaching = new TeachingInstancesService(db, classes, actions);
    const single = new SingleInstancesService(db, config, network, native, worker, actions, teaching);
    environments = new LearnerEnvironmentService(db, single, undefined, maintenance);
    rebuilds = new TeachingEnvironmentRebuildService(db, maintenance, classes, environments);
    learner = new LearnerInstancesController(teaching, {} as never, environments);

    await scope(async () => {
      const cloudWorkspaceId = id('workspace'), accountUid = id('account');
      await db.cloudWorkspace.create({ data: { id: cloudWorkspaceId, displayName: '隔离验证', provider: 'alibaba_cloud', accountUid } });
      for (const [key, regionId, zoneId] of [['primary', 'cn-hangzhou', 'cn-hangzhou-h'], ['source', region, zone], ['first-source', firstRegion, firstZone]]) {
        await db.cloudAccountContext.create({ data: { id: id(key), cloudWorkspaceId, displayName: key, provider: 'alibaba_cloud', accountUid,
          status: 'ready', regionId, zoneId, accessKeyId: 'fixture-account-key', accessKeySecret: 'fixture-account-secret', imageImportBucket: '' } });
      }
      await db.cloudWorkspace.update({ where: { id: cloudWorkspaceId }, data: { activeCloudAccountContextId: id('primary') } });
      await db.singleInstanceNetworkProfile.create({ data: { id: id('profile'), cloudWorkspaceId, cloudAccountUid: accountUid,
        cloudAccountContextId: id('source'), regionId: region, zoneId: zone, vpcId: 'vpc-fixture', vpcCidr: '10.220.0.0/16',
        vswitchIds: ['vsw-fixture-1', 'vsw-fixture-2', 'vsw-fixture-3'], vswitchCidrs: ['10.220.1.0/24', '10.220.2.0/24', '10.220.3.0/24'],
        securityGroupId: 'sg-fixture', securityGroupName: 'isolated' } });
      for (const user of ['teacher', 'learner', 'other']) {
        await db.platformUser.create({ data: { id: id(user), username: id(user), loginUsername: id(user), passwordHash: '', oidcIssuer: issuer,
          oidcSubject: id(user), cloudWorkspaceId, lifecycleType: user === 'teacher' ? 'staff' : 'class_managed' } });
        await db.workspaceMembership.create({ data: { id: id(`membership-${user}`), userId: id(user), cloudWorkspaceId, source: 'test' } });
        if (user !== 'teacher') await db.userRoleAssignment.create({ data: { id: id(`grant-${user}`), userId: id(user), roleId: 'role-learner', scopeType: 'platform', scopeId: '' } });
      }
      for (const tag of ['a', 'b', 'c']) {
        const imageId = `m-isolated-${tag}`;
        const regionId = tag === 'c' ? firstRegion : region;
        const snapshot = await db.cloudImageSnapshot.create({ data: { cloudWorkspaceId, accountUid, accountScopeKey: accountUid, regionId,
          scope: 'self', imageId, sourceImageName: `隔离镜像 ${tag}`, status: 'Available', osType: 'linux', lastSyncedAt: new Date() } });
        await db.platformImageAsset.create({ data: { id: id(`asset-${tag}`), cloudWorkspaceId, accountUid, accountScopeKey: accountUid, regionId,
          sourceScope: 'self', imageId, displayName: `隔离镜像 ${tag}`, sourceSnapshotId: snapshot.id, visibility: 'platform',
          defaultPassword: 'fixture-image-password', ownerUserId: id('teacher') } });
      }
      [activeSource, priorSource, firstSource] = await db.$transaction(async tx => Promise.all([
        requireTeachingImageSource(tx, cloudWorkspaceId, id('asset-a')), requireTeachingImageSource(tx, cloudWorkspaceId, id('asset-b')),
        requireTeachingImageSource(tx, cloudWorkspaceId, id('asset-c')),
      ]));
      const versionData = { title: '隔离资料整理', description: '', prompt: '', type: 'practical' as const, tags: [],
        options: [], correctOptionIds: [], explanation: '', defaultPoints: 1 };
      const paperItems = [];
      for (const slot of [1, 2, 3, 4]) {
        const question = await db.theoryQuestion.create({ data: { cloudWorkspaceId, createdByUserId: id('teacher') } });
        const version = await db.theoryQuestionVersion.create({ data: { ...versionData, questionId: question.id, version: 1, imageSource: activeSource } });
        paperItems.push({ id: id(`item-${slot}`), position: slot, points: 1, questionVersionId: version.id });
        await db.theoryQuestionVersion.create({ data: { ...versionData, questionId: question.id, version: 2, imageSource: priorSource } });
      }
      const paper = await db.theoryPaper.create({ data: { cloudWorkspaceId, createdByUserId: id('teacher') } });
      const paperVersion = await db.theoryPaperVersion.create({ data: { paperId: paper.id, version: 1, title: '隔离卷', description: '',
        questionCount: 4, totalPoints: 4, items: { create: paperItems } } });
      for (const person of ['learner', 'other']) {
        await db.teachingClass.create({ data: { id: id(`class-${person}`), cloudWorkspaceId, name: `隔离班 ${person}`,
          createdByUserId: id('teacher'), expiresAt: at(60), enrollments: { create: { userId: id(person), username: sameName, normalizedUsername: sameName } } } });
      }
      for (const task of ['quota', 'independent', 'lifecycle', 'other', 'withdrawn', 'invalid', 'revoked', 'cutoff', 'later-publish', 'late',
        'first-network', 'first-network-quota', 'first-network-revoked', 'published-private', 'teacher-rebuild', 'cleanup-update']) {
        const person = task === 'other' ? 'other' : 'learner';
        const deadline = at(90);
        const imageSource = task.startsWith('first-network') ? firstSource
          : task === 'later-publish' ? priorSource : task === 'invalid' ? { ...activeSource, imageId: 'm-repointed' } : activeSource;
        await db.theoryAssessmentTask.create({ data: { id: id(`task-${task}`), kind: 'practice', classId: id(`class-${person}`),
          createdByUserId: id('teacher'), paperVersionId: paperVersion.id, operationId: id(`op-${task}`), requestHash: 'isolated',
          title: task, description: '', className: '隔离班', paperTitle: '隔离卷', maxAttempts: null, aggregation: 'highest',
          opensAt: at(-5), closesAt: at(100), publishedAt: at(-5), totalPoints: 4, environmentLimit: task === 'first-network-quota' ? 1 : 3, scoringVersion: practicalScoringVersion,
          questions: Array.from({ length: 4 }, (_, slot) => ({ id: id(`item-${slot + 1}`), type: 'practical', title: '隔离资料整理', stem: '整理资料',
            points: 1, options: [], correctOptionIds: [], attachments: [], subquestions: [{ id: 'part-1', points: 1, prompt: '请填写结果', answers: ['sample'] }],
            imageSource: task === 'first-network-quota' && slot === 1 ? activeSource : imageSource, ports: [2222, 8443] })),
          participants: { create: { userId: id(person), username: sameName, attempts: { create: { id: id(`attempt-${task}`), number: 1, startedAt: at(-2), deadline } } } },
        } });
      }
    });
  });

  afterAll(async () => {
    jest.restoreAllMocks();
    if (root) await fs.rm(root, { recursive: true, force: true });
    await db?.$disconnect();
    for (const [key, value] of [['OIDC_ISSUER', prev.issuer], ['PLATFORM_RBAC_MODE', prev.mode]] as const) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  it('serializes parallel admissions, verifies frozen regional provenance, and keeps request replay and task scopes independent', async () => {
    const outcomes = await Promise.allSettled([1, 2, 3, 4].map(slot => launch('quota', slot)));
    const accepted = outcomes.flatMap((outcome, index) => outcome.status === 'fulfilled' ? [{ ...outcome.value, slot: index + 1 }] : []);
    expect(outcomes.filter(outcome => outcome.status === 'rejected').map(outcome => outcome.reason.status)).toEqual([409]);
    expect(accepted).toHaveLength(3);
    const chosen = accepted[0];
    expect(chosen.status).toBe('accepted');
    expect(await launch('quota', chosen.slot, chosen.requestId)).toEqual({ requestId: chosen.requestId, instanceId: chosen.instanceId, status: 'accepted' });
    await expect(launch('quota', chosen.slot % 4 + 1, chosen.requestId)).rejects.toMatchObject({ status: 409 });
    await expect(list('quota', chosen.slot, 'other')).rejects.toMatchObject({ status: 404 });
    const row = await original(chosen.instanceId);
    const settings = row.singleInstanceConfig as Prisma.JsonObject;
    expect(row).toMatchObject({ teachingAttemptId: target('quota').attemptId, teachingPaperItemId: target('quota', chosen.slot).paperItemId,
      ownerUserId: id('learner'), creatorUserId: id('learner'), status: 'pending_create', lastJob: { jobType: 'create', triggeredBy: id('learner') } });
    expect(settings).toMatchObject({ imageId: activeSource.imageId, cpu: 2, memory: 2, cloudAccountContextId: id('source'), regionId: region, zoneId: zone,
      networkProfileId: id('profile'), teachingLaunchRequestId: chosen.requestId });
    expect(specLookup).toHaveBeenCalledWith({ cpu: 2, memory: 2 }, expect.objectContaining({ cloudAccountContextId: id('source'), defaultRegion: region }));
    expect(profileLookup).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ regionId: region, zoneId: zone, cloudAccountContextId: id('source') }));
    // Retired rows can share an active binding but still lack an original successful destroy job.
    await scope(() => db.rangeInstance.create({ data: { id: id('older-multi-machine-binding'), cloudWorkspaceId: id('workspace'),
      name: '原多机环境', instanceMode: 'range', status: 'destroyed', ownerUserId: id('learner'), creatorUserId: id('learner'),
      teachingAttemptId: row.teachingAttemptId, teachingPaperItemId: row.teachingPaperItemId } }));
    const view = await list('quota', chosen.slot);
    expect(view.environment).toEqual({ source: 'ready', mode: 'single', used: 3, limit: 3, canLaunch: false, deadline: row.expiresAt!.toISOString() });
    const currentClass = await scope(() => db.teachingClass.findUniqueOrThrow({ where: { id: id('class-learner') } }));
    expect(row.expiresAt?.toISOString()).toBe(currentClass.expiresAt?.toISOString());
    expect(view.items.map(item => item.id)).toEqual([chosen.instanceId]);
    expect(view.items[0].entries).toEqual([]);
    expect(() => learner.launch(request(), target('quota', chosen.slot), { requestId: randomUUID(), imageId: 'client-image' } as never)).toThrow();
    const independentRequest = randomUUID();
    const repeated = await Promise.all([launch('independent', 1, independentRequest), launch('independent', 1, independentRequest)]);
    expect(repeated[0]).toEqual(repeated[1]);
    expect((await list('independent')).environment.used).toBe(1);
    const competing = await Promise.allSettled([launch('independent', 2), launch('independent', 2)]);
    expect(competing.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    expect(competing.filter(result => result.status === 'rejected').map(result => result.reason.status)).toEqual([409]);
    expect((await list('independent', 2))).toMatchObject({ environment: { used: 2 }, items: [{ state: 'pending_create' }] });
    expect((await launch('other', 1, undefined, 'other')).status).toBe('accepted');
    const publishedLater = await launch('later-publish');
    expect((await original(publishedLater.instanceId)).singleInstanceConfig).toMatchObject({ imageId: priorSource.imageId });
  });

  it('reserves the original slot until a verified teacher rebuild and retains the learner, actor and earlier deadline', async () => {
    const task = 'teacher-rebuild';
    const originalOpening = await launch(task);
    const old = await runOriginalJob(originalOpening.instanceId);
    await scope(async () => {
      await db.userRoleAssignment.create({ data: { id: id('teacher-rebuild-grant'), userId: id('teacher'), roleId: 'role-teacher', scopeType: 'platform', scopeId: '' } });
      await db.classTeacher.create({ data: { classId: id('class-learner'), userId: id('teacher') } });
    });
    const body = { confirmedName: old.name, expectedVersion: old.updatedAt.toISOString() };
    await expect(rebuilds.start(request('other'), 'single', old.id, body)).rejects.toThrow();
    const [first, replay] = await Promise.all([1,2].map(() => rebuilds.start(request('teacher'), 'single', old.id, body)));
    expect(first).toEqual(replay);
    await rebuilds.resumeDue();
    expect((await rebuilds.status(request('teacher'), 'single', old.id)).operation?.newInstanceId).toBeNull();
    await runOriginalJob(old.id);
    await expect(launch(task)).rejects.toMatchObject({ status: 409 });
    const resumes = jest.spyOn(environments, 'resumeRebuild');
    await Promise.all([rebuilds.resumeDue(), rebuilds.resumeDue()]);
    await Promise.all(resumes.mock.results.filter((_, index) => resumes.mock.calls[index][0].id === first.id).map(record => record.value));
    expect(resumes.mock.calls.filter(([row]) => row.id === first.id)).toHaveLength(1);
    const operation = (await rebuilds.status(request('teacher'), 'single', old.id)).operation!;
    expect(operation.state).toBe('created');
    const replacement = await runOriginalJob(operation.newInstanceId!);
    expect(replacement).toMatchObject({ ownerUserId: id('learner'), creatorUserId: id('teacher'), expiresAt: old.expiresAt,
      teachingAttemptId: old.teachingAttemptId, teachingPaperItemId: old.teachingPaperItemId, status: 'running', lastJob: { id: operation.createJobId, triggeredBy: id('teacher') } });
    expect((await receipt(task, first.id)).status).toBe('running');
    await assessment.submit(request(), target(task).attemptId, 1);
    await closures.queue(replacement.id, new Date());
    expect((await runOriginalJob(replacement.id)).status).toBe('destroyed');
  });

  it('queues one cleanup after a closed teaching range partially applied an update and recognizes verified legacy destroy retries', async () => {
    const task = 'cleanup-update', workspace = id('workspace');
    const teaching = target(task);
    const range = await scope(() => db.rangeInstance.create({ data: { cloudWorkspaceId: workspace, name: '部分更新样本', instanceMode: 'range',
      status: 'destroy_failed', ownerUserId: id('learner'), creatorUserId: id('learner'), teachingAttemptId: teaching.attemptId, teachingPaperItemId: teaching.paperItemId,
      resourceSummary: { mode: 'opentofu', creationAttempted: true, executionContext: { cloudAccountContextId: id('source'), cloudAccountUid: id('account'), regionId: region, zoneId: zone } } } }));
    const failed = await scope(() => db.provisionJob.create({ data: { cloudWorkspaceId: workspace, rangeInstanceId: range.id, triggeredBy: id('teacher'),
      jobType: 'update', status: 'failed', topologySnapshot: { operation: 'update' }, finishedAt: new Date() } }));
    await scope(() => db.rangeInstance.update({ where: { id: range.id }, data: { lastJobId: failed.id } }));
    await assessment.submit(request(), teaching.attemptId, 1);
    const jobs = await Promise.all([closures.queue(range.id, new Date()), closures.queue(range.id, new Date())]);
    expect(jobs.filter(Boolean)).toHaveLength(1);
    const destroyId = jobs.find(Boolean)!;
    await scope(() => db.provisionJob.update({ where: { id: destroyId }, data: { status: 'failed', finishedAt: new Date(Date.now() - 1000) } }));
    const retried = await scope(() => db.provisionJob.create({ data: { cloudWorkspaceId: workspace, rangeInstanceId: range.id, triggeredBy: id('teacher'),
      jobType: 'retry', status: 'succeeded', finishedAt: new Date() } }));
    const released = await scope(() => db.rangeInstance.update({ where: { id: range.id }, data: { status: 'destroyed', lastJobId: retried.id } }));
    expect(await scope(() => verifiedTeachingRelease(db, released, destroyId))).toBeNull();
    await scope(() => db.provisionJobStepLog.create({ data: { jobId: retried.id, cloudWorkspaceId: workspace, stepName: 'verify_destroy', status: 'succeeded', startedAt: new Date() } }));
    expect(await scope(() => verifiedTeachingRelease(db, released, destroyId))).toBe(retried.id);
  });

  it('keeps stopped and unresolved old rounds in quota and returns slots only after the original destroy succeeds', async () => {
    const task = 'lifecycle';
    await launch(task);
    const op = await launch(task, 2);
    const running = await runOriginalJob(op.instanceId);
    expect(running).toMatchObject({ status: 'running', lastJob: { status: 'succeeded', jobType: 'create' }, accessEntry: null });
    const hostKey = (running.singleInstanceConfig as Prisma.JsonObject).hostKey as string;
    const setAccess = (hostRole: string) => scope(() => db.rangeInstance.update({ where: { id: running.id }, data: {
      accessEntry: { hostRole, publicIp: '203.0.113.9', privateIp: '10.220.2.33', ssh: 'fixture-private', credentials: 'fixture-forbidden' },
    } }));
    await setAccess('wrong-host');
    expect((await list(task, 2)).items[0].entries).toEqual([]);
    await setAccess(hostKey);
    const projected = await list(task, 2);
    expect(projected.items[0].entries).toEqual([{ ip: '203.0.113.9', ports: [2222, 8443] }]);
    expect(JSON.stringify(projected)).not.toMatch(/fixture-private|fixture-forbidden|10\.220|networkProfile|runtimeCredentials|m-isolated|snapshot/);
    await scope(() => db.rangeInstance.update({ where: { id: running.id }, data: { powerControl: { state: 'economical_stopped' } } }));
    expect((await list(task, 2)).environment.used).toBe(2);
    const before = await list(task, 2);
    expect(before.items[0]).toMatchObject({ state: 'economical_stopped', entries: [] });
    const releaseRequest = randomUUID();
    const bound = { ...target(task, 2), id: running.id };
    expect(await learner.release(request(), bound, { requestId: releaseRequest, expectedVersion: before.items[0].version }))
      .toEqual({ requestId: releaseRequest, status: 'pending_destroy' });
    expect((await list(task, 2)).environment).toMatchObject({ used: 2, canLaunch: false });
    await expect(launch(task, 2)).rejects.toMatchObject({ status: 409 });
    expect((await runOriginalJob(running.id)).lastJob).toMatchObject({ jobType: 'destroy', status: 'succeeded', triggeredBy: id('learner') });
    expect(await learner.releaseStatus(request(), { ...bound, requestId: releaseRequest })).toEqual({ requestId: releaseRequest, status: 'destroyed' });
    expect((await receipt(task, op.requestId, 2)).status).toBe('released');
    const reopened = await launch(task, 2);
    expect(reopened.instanceId).not.toBe(op.instanceId);
    const newGeneration = await original(reopened.instanceId);
    expect(await learner.release(request(), bound, { requestId: releaseRequest, expectedVersion: before.items[0].version }))
      .toEqual({ requestId: releaseRequest, status: 'destroyed' });
    expect(await learner.releaseStatus(request(), { ...bound, requestId: releaseRequest })).toEqual({ requestId: releaseRequest, status: 'destroyed' });
    expect(await original(reopened.instanceId)).toEqual(newGeneration);
    expect((await list(task, 2)).environment).toMatchObject({ used: 2, canLaunch: false });
    await assessment.submit(request(), target(task).attemptId, 1);
    const later = await assessment.start(request(), id(`task-${task}`), randomUUID());
    await scope(() => db.$transaction(async tx => {
      await tx.provisionJob.update({ where: { id: (await tx.rangeInstance.findUniqueOrThrow({ where: { id: reopened.instanceId } })).lastJobId! }, data: { status: 'failed', finishedAt: new Date() } });
      await tx.rangeInstance.update({ where: { id: reopened.instanceId }, data: { status: 'destroy_failed' } });
    }));
    const sameQuestionNewRound = { ...target(task, 2), attemptId: later.id };
    expect((await learner.list(request(), sameQuestionNewRound)).environment).toMatchObject({ used: 2, canLaunch: true });
    expect((await learner.launch(request(), sameQuestionNewRound, { requestId: randomUUID() })).status).toBe('accepted');
    expect((await learner.list(request(), { ...target(task, 3), attemptId: later.id })).environment).toMatchObject({ used: 3, canLaunch: false });
    expect(await closures.queue(reopened.instanceId, new Date())).toBeTruthy();
    expect(await runOriginalJob(reopened.instanceId)).toMatchObject({ status: 'destroyed', lastJob: { jobType: 'destroy', status: 'succeeded' } });
    expect((await learner.list(request(), { ...target(task, 3), attemptId: later.id })).environment).toMatchObject({ used: 2, canLaunch: true });
  });

  it('serves the published source after a visibility change for first launch and recreation, including dispatch', async () => {
    const task = 'published-private';
    const updateVisibility = (visibility: 'private' | 'platform') => scope(() => db.platformImageAsset.update({
      where: { id: activeSource.assetId }, data: { visibility },
    }));
    await updateVisibility('private');
    try {
      expect((await list(task)).environment).toMatchObject({ source: 'ready', used: 0, canLaunch: true });
      const first = await launch(task);
      expect(await runOriginalJob(first.instanceId)).toMatchObject({status:'running', singleInstanceConfig:{imageId:activeSource.imageId}});
      const [host] = (await list(task)).items;
      await learner.release(request(), {...target(task),id:host.id}, {requestId:randomUUID(),expectedVersion:host.version});
      await runOriginalJob(first.instanceId);
      expect((await list(task)).environment.canLaunch).toBe(true);
      const again = await launch(task);
      expect(again.instanceId).not.toBe(first.instanceId);
      expect(await runOriginalJob(again.instanceId)).toMatchObject({status:'running',teachingAttemptId:target(task).attemptId,
        singleInstanceConfig:{imageId:activeSource.imageId}});
    } finally { await updateVisibility('platform'); }
  });

  it('protects future published source dependencies during concurrent deletion, then releases them after the last environment is recovered', async () => {
    const adminTx = new AdminTransactionsService(db);
    const source = { ...activeSource, imageId: id('retained-physical-image'), sourceSnapshotId: id('retained-snapshot'), assetId:id('retained-asset') };
    const {cloudWorkspaceId,provider,regionId,imageId} = source;
    const resource = {cloudWorkspaceId,provider,regionId,imageId,accountUid:source.cloudAccountUid};
    const remove = () => scope(() => adminTx.guardCloudImageRemoval(resource, true));
    const taskId = id('task-retention'), itemId = target('quota').paperItemId;
    await scope(async () => {
      const physical = { ...resource, accountScopeKey: source.cloudAccountUid };
      await db.cloudImageSnapshot.create({data:{...physical,id:source.sourceSnapshotId,scope:source.sourceScope,sourceImageName:source.name,
        status:'Available',isAvailable:true,lastSyncedAt:new Date()}});
      await db.platformImageAsset.create({data:{...physical,id:source.assetId,sourceScope:source.sourceScope,sourceSnapshotId:source.sourceSnapshotId,
        displayName:source.name,visibility:'platform'}});
      const old=await db.theoryAssessmentTask.findUniqueOrThrow({where:{id:id('task-quota')}});
      await db.theoryAssessmentTask.create({data:{...old,id:taskId,operationId:randomUUID(),publishedAt:null,opensAt:at(20),closesAt:at(90),
        questions:[{id:itemId,templateSource:{nodes:[{imageSource:source}]}}]}});
    });
    let acquired!: () => void, resume!: () => void;
    const publisherHasSource = new Promise<void>(resolve => { acquired=resolve; });
    const finishPublication = new Promise<void>(resolve => { resume=resolve; });
    const publishing = scope(() => db.$transaction(async tx => {
      await requireFrozenTeachingImages(tx,cloudWorkspaceId,[source]); acquired();
      await finishPublication;
      await tx.theoryAssessmentTask.update({where:{id:taskId},data:{publishedAt:new Date()}});
    }));
    await publisherHasSource;
    const deleting=remove();
    resume(); await publishing;
    await expect(deleting).rejects.toMatchObject({status:409});
    await scope(async () => {
      expect((await db.cloudImageSnapshot.findUniqueOrThrow({where:{id:source.sourceSnapshotId}})).isAvailable).toBe(true);
      await db.theoryAssessmentTask.update({where:{id:taskId},data:{opensAt:at(-60)}});
      await db.theoryAssessmentParticipant.create({data:{taskId,userId:id('learner'),username:sameName,attempts:{create:{id:id('retained-attempt'),number:1,startedAt:at(-55),deadline:at(20)}}}});
      await db.rangeInstance.create({data:{id:id('retained-host'),cloudWorkspaceId,ownerUserId:id('learner'),creatorUserId:id('learner'),name:'历史环境',instanceMode:'range',
        teachingAttemptId:id('retained-attempt'),teachingPaperItemId:itemId,status:'pending_create'}});
      const opening = await db.provisionJob.create({data:{cloudWorkspaceId,rangeInstanceId:id('retained-host'),jobType:'create',status:'pending',triggeredBy:id('learner')}});
      await db.rangeInstance.update({where:{id:id('retained-host')},data:{lastJobId:opening.id}});
      await db.theoryAssessmentTask.update({where:{id:taskId},data:{closesAt:at(-1)}});
    });
    await expect(remove()).rejects.toMatchObject({status:409});
    await scope(async () => {
      const incomplete = await db.provisionJob.create({data:{cloudWorkspaceId,rangeInstanceId:id('retained-host'),jobType:'destroy',status:'failed',triggeredBy:'system:auto-expire'}});
      await db.rangeInstance.update({where:{id:id('retained-host')},data:{status:'destroy_failed',lastJobId:incomplete.id}});
    });
    await expect(remove()).rejects.toMatchObject({status:409});
    await scope(async () => {
      const settled=await db.provisionJob.create({data:{cloudWorkspaceId,rangeInstanceId:id('retained-host'),jobType:'destroy',status:'succeeded',triggeredBy:'system:auto-expire',finishedAt:new Date()}});
      await db.rangeInstance.update({where:{id:id('retained-host')},data:{status:'destroyed',lastJobId:settled.id}});
    });
    await expect(remove()).rejects.toMatchObject({status:409});
    await scope(() => db.provisionJob.updateMany({where:{cloudWorkspaceId,rangeInstanceId:id('retained-host'),jobType:'create',status:'pending'},data:{status:'cancelled',finishedAt:new Date()}}));
    await remove();
    await expect(scope(() => db.$transaction(tx=>requireFrozenTeachingImages(tx,cloudWorkspaceId,[source])))).rejects.toMatchObject({status:409});
    expect((await scope(()=>db.theoryAssessmentTask.findUniqueOrThrow({where:{id:taskId}}))).publishedAt).not.toBeNull();
  });

  it('blocks mismatched sources and cancels queued intake after withdrawal, revocation or an earlier cutoff', async () => {
    expect((await list('invalid')).environment).toMatchObject({ source: 'unavailable', canLaunch: false, used: 0 });
    await expect(launch('invalid')).rejects.toMatchObject({ status: 409 });
    const setNetworkStatus = (status: string) => scope(() => db.singleInstanceNetworkProfile.update({ where: { id: id('profile') }, data: { status } }));
    await setNetworkStatus('destroying');
    try {
      expect((await list('withdrawn')).environment).toMatchObject({ source: 'ready', canLaunch: false, used: 0 });
      await expect(launch('withdrawn')).rejects.toMatchObject({ status: 409 });
    } finally { await setNetworkStatus('ready'); }
    const withdrawn = await launch('withdrawn');
    await assetEnabled(false);
    try {
      expect(await launch('withdrawn', 1, withdrawn.requestId)).toEqual(withdrawn);
      expect((await runOriginalJob(withdrawn.instanceId))).toMatchObject({ status: 'destroyed', lastJob: { status: 'cancelled' }, resourceSummary: null });
      expect((await receipt('withdrawn', withdrawn.requestId)).status).toBe('released');
      expect((await list('withdrawn')).environment).toMatchObject({ used: 0, source: 'unavailable', canLaunch: false });
    } finally { await assetEnabled(true); }
    const revoked = await launch('revoked');
    await scope(() => db.theoryAssessmentParticipant.update({ where: { taskId_userId: { taskId: id('task-revoked'), userId: id('learner') } }, data: { revokedAt: at(-1) } }));
    await expect(receipt('revoked', revoked.requestId)).rejects.toMatchObject({ status: 404 });
    expect((await runOriginalJob(revoked.instanceId)).lastJob?.status).toBe('cancelled');
    const elapsed = await launch('cutoff');
    await scope(() => db.theoryAssessmentAttempt.update({ where: { id: target('cutoff').attemptId }, data: { deadline: at(-1) } }));
    expect((await runOriginalJob(elapsed.instanceId)).lastJob?.status).toBe('cancelled');
  });

  it('checks source at the apply boundary and gives a late original resource to the closure worker', async () => {
    const launchDuringPreparation = await launch('late', 2);
    const execute = executor.executeCreateBatch.bind(executor);
    const preparing = jest.spyOn(executor, 'executeCreateBatch').mockImplementationOnce(async (items, lease, beforeCreate) => execute(items, lease, async item => {
      await assetEnabled(false);
      return beforeCreate!(item);
    }));
    try {
      expect((await runOriginalJob(launchDuringPreparation.instanceId))).toMatchObject({ status: 'destroyed', lastJob: { status: 'cancelled' }, resourceSummary: null });
      expect((await receipt('late', launchDuringPreparation.requestId, 2)).status).toBe('released');
    } finally { preparing.mockRestore(); await assetEnabled(true); }
    const late = await launch('late', 3);
    const closing = jest.spyOn(executor, 'executeCreateBatch').mockImplementationOnce(async (items, lease, beforeCreate) => execute(items, lease, async item => {
      if (!await beforeCreate!(item)) return false;
      await assessment.submit(request(), target('late').attemptId, 1);
      return true;
    }));
    try {
      expect(await runOriginalJob(late.instanceId)).toMatchObject({ status: 'creating', lastJob: { status: 'succeeded' },
        accessEntry: null, resourceSummary: { mode: 'dry-run', hostIds: { 'single-ecs-1': `dry-run-${late.instanceId}` } } });
      expect(await closures.list(new Date())).toContainEqual({ id: late.instanceId });
      expect(await closures.queue(late.instanceId, new Date())).toBeTruthy();
      expect(await runOriginalJob(late.instanceId)).toMatchObject({ status: 'destroyed', lastJob: { status: 'succeeded', jobType: 'destroy' } });
    } finally { closing.mockRestore(); }
  });

  it('verifies eligibility and quota before initializing a new region network once for concurrent first launches', async () => {
    const originalLookup = specLookup.getMockImplementation()!;
    specLookup.mockImplementationOnce(async (...args) => {
      await scope(() => db.theoryAssessmentParticipant.update({ where: { taskId_userId: { taskId: id('task-first-network-revoked'), userId: id('learner') } },
        data: { revokedAt: new Date() } }));
      return originalLookup(...args);
    });
    await expect(launch('first-network-revoked')).rejects.toMatchObject({ status: 404 });
    expect(bootstrap).not.toHaveBeenCalled();

    specLookup.mockImplementationOnce(async (...args) => {
      // Occupy the sole slot with an original job in a different region while the first request is checking specifications.
      expect((await launch('first-network-quota', 2)).status).toBe('accepted');
      return originalLookup(...args);
    });
    await expect(launch('first-network-quota')).rejects.toMatchObject({ status: 409 });
    expect(bootstrap).not.toHaveBeenCalled();
    expect(await scope(() => db.singleInstanceNetworkProfile.count({ where: { cloudWorkspaceId: id('workspace'), regionId: firstRegion } }))).toBe(0);

    expect((await list('first-network')).environment).toMatchObject({ source: 'ready', canLaunch: true });
    const launched = await Promise.all([launch('first-network', 1), launch('first-network', 2)]);
    expect(launched.map(result => result.status)).toEqual(['accepted', 'accepted']);
    expect(bootstrap).toHaveBeenCalledTimes(1);
    const profile = await scope(() => db.singleInstanceNetworkProfile.findFirstOrThrow({ where: { cloudWorkspaceId: id('workspace'), regionId: firstRegion } }));
    expect(profile).toMatchObject({ status: 'ready', cloudAccountContextId: id('first-source'), createdByUserId: id('learner') });
    const audit = await scope(() => db.operationAuditEvent.findMany({ where: { toolName: 'single_instance_network_bootstrap', targetId: profile.id },
      orderBy: { createdAt: 'asc' }, select: { phase: true, actorUserId: true } }));
    expect(audit).toEqual([{ phase: 'dispatched', actorUserId: id('learner') }, { phase: 'succeeded', actorUserId: id('learner') }]);
    for (const instance of launched) expect((await original(instance.instanceId)).singleInstanceConfig).toMatchObject({ networkProfileId: profile.id, regionId: firstRegion });
    expect(await runOriginalJob(launched[0].instanceId)).toMatchObject({ status: 'running', lastJob: { status: 'succeeded' } });
  });
});
