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
import {
  singleNetworkWorkspaceKey,
  type SingleInstanceNetworkBootstrapService,
} from '../src/provisioning/single-instance-network-bootstrap';
import { TeachingEnvironmentClosureService } from '../src/provisioning/teaching-environment-closure.service';
import { LearnerEnvironmentService } from '../src/teaching/learner-environment.service';
import { LearnerInstancesController } from '../src/teaching/learner-instances.controller';
import { TeachingClassService } from '../src/teaching/teaching-class.service';
import { TeachingEnvironmentRebuildService } from '../src/teaching/teaching-environment-rebuild.service';
import {
  requireFrozenTeachingImages,
  requireTeachingImageSource,
  type TeachingImageSource,
} from '../src/teaching/teaching-image-source';
import { verifiedTeachingRelease } from '../src/teaching/teaching-instance-destroy';
import { TeachingInstancesService } from '../src/teaching/teaching-instances.service';
import { TeachingMaintenanceAccess } from '../src/teaching/teaching-maintenance-access';
import { assertLocalTestDatabaseUrl, seedTeachingImageAsset } from './support/postgres-teaching-harness';

jest.setTimeout(30_000);
const url = process.env.LEARNER_ENVIRONMENT_TEST_DATABASE_URL;

(url ? describe : describe.skip)('learner single environment intake and original jobs in PostgreSQL', () => {
  const prefix = randomUUID();
  const id = (n: string) => `${prefix}-${n}`;
  const issuer = 'https://learner-environment.local.invalid';
  const at = (m: number) => new Date(Date.now() + m * 60_000);
  const region = 'cn-shanghai',
    zone = 'cn-shanghai-e',
    firstRegion = 'cn-beijing',
    firstZone = 'cn-beijing-h',
    sameName = '重名学员';
  const target = (task: string, slot = 1) => ({
    attemptId: id(`attempt-${task}`),
    paperItemId: id(`item-${slot}`),
  });
  const prev = { issuer: process.env.OIDC_ISSUER, mode: process.env.PLATFORM_RBAC_MODE };
  let db: PrismaService,
    root: string,
    learner: LearnerInstancesController,
    assessment: TheoryAssessmentService;
  let rebuilds: TeachingEnvironmentRebuildService,
    environments: LearnerEnvironmentService,
    worker: ProvisioningWorkerService;
  let executor: SingleInstanceOpenTofuExecutionService, closures: TeachingEnvironmentClosureService;
  let activeSource: TeachingImageSource, priorSource: TeachingImageSource, firstSource: TeachingImageSource;
  let specLookup: jest.SpyInstance, profileLookup: jest.SpyInstance, bootstrap: jest.Mock;
  const scope = runInSystemCloudWorkspaceScope;
  const orig = (instId: string) =>
    scope(() => db.rangeInstance.findUniqueOrThrow({ where: { id: instId }, include: { lastJob: true } }));
  const setAssetEn = (enabled: boolean) =>
    scope(() => db.platformImageAsset.update({ where: { id: activeSource.assetId }, data: { enabled } }));
  const req = (p = 'learner'): AuthenticatedPlatformRequest => {
    const user = { id: id(p), username: sameName, cloudWorkspaceId: id('workspace'), role: 'user' as const };
    return {
      headers: { 'x-cloud-workspace-id': id('workspace') },
      adminUser: user,
      authContext: { user, source: 'web', oauthClientId: 'test' },
    };
  };
  const launch = (task: string, slot = 1, requestId: string = randomUUID(), p?: string) =>
    learner.launch(req(p), target(task, slot), { requestId });
  const list = (task: string, slot = 1, p?: string) => learner.list(req(p), target(task, slot));
  const receipt = (task: string, requestId: string, slot = 1) =>
    learner.launchStatus(req(), { ...target(task, slot), requestId });
  async function runOrigJob(instId: string) {
    const row = await orig(instId);
    expect(row.lastJob?.status).toBe('pending');
    await worker.process(row.lastJobId!);
    return orig(instId);
  }
  type NetId = Parameters<SingleInstanceNetworkBootstrapService['readRecoveryProfile']>[0];
  const netFix = (ident: NetId) => ({
    ...ident,
    managedByPlatform: true,
    workspaceKey: singleNetworkWorkspaceKey(
      ident.cloudAccountUid,
      ident.regionId,
      ident.zoneId,
      ident.provider,
      ident.cloudAccountContextId,
    ),
    vpcId: 'vpc-first',
    vpcCidr: '10.221.0.0/16',
    securityGroupId: 'sg-first',
    securityGroupName: 'isolated',
    vswitchIds: ['vsw-1', 'vsw-2', 'vsw-3'],
    vswitchCidrs: ['10.221.1.0/24', '10.221.2.0/24', '10.221.3.0/24'],
  });

  beforeAll(async () => {
    assertLocalTestDatabaseUrl(url!, 'Learner environment tests', '/learner_environment_test');
    Object.assign(process.env, { OIDC_ISSUER: issuer, PLATFORM_RBAC_MODE: 'enforce' });
    db = new PrismaService({ datasources: { db: { url: url! } } });
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'learner-env-'));
    const access = new PlatformAccessService(db);
    await access.ensurePresetRoles();
    const cfg = new SystemConfigService(db, new CloudAccountContextsService(db));
    specLookup = jest
      .spyOn(cfg, 'getInstanceTypeAvailabilityInContext')
      .mockImplementation(async ({ cpu, memory }, acc) => ({
        cpu,
        memory,
        regionId: acc.defaultRegion,
        zoneId: acc.defaultZoneId,
        exactAvailable: true,
        warning: null,
        matches: [
          {
            instanceTypeId: 'ecs.e-c1m1.large',
            cpu,
            memoryGiB: memory,
            family: 'ecs.e',
            generation: 'fixture',
            architecture: 'X86_64',
          },
        ],
      }));
    jest
      .spyOn(imageCapacity, 'readAliyunImageSystemDisk')
      .mockImplementation(async (_a, imageId) => ({ imageId, minimumSystemDiskSize: 20, requestId: 'fix' }));
    jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('No provider contact'));
    profileLookup = jest.spyOn(adminQueries, 'getSingleInstanceNetworkProfileQuery');
    bootstrap = jest.fn(
      async (inp: Parameters<SingleInstanceNetworkBootstrapService['bootstrapDefaultProfile']>[0]) => {
        await inp.onApplyStart?.();
        expect(
          await scope(() =>
            db.singleInstanceNetworkProfile.findFirstOrThrow({
              where: { cloudWorkspaceId: id('workspace'), regionId: firstRegion },
            }),
          ),
        ).toMatchObject({ status: 'destroying', cloudAccountContextId: id('first-source') });
        return netFix(inp);
      },
    );
    const net = new SingleInstanceNetworkService(
      db,
      cfg,
      {
        bootstrapDefaultProfile: bootstrap,
        readRecoveryProfile: async (i: NetId) => netFix(i),
      } as unknown as SingleInstanceNetworkBootstrapService,
      new CidrPoolService(),
    );
    const native = new SingleInstanceBatchExecutionService(db, cfg);
    executor = new SingleInstanceOpenTofuExecutionService(db, cfg, native, {
      workspacesRootDir: root,
      env: { RANGE_PROVISIONER_MODE: 'dry-run' },
    });
    const classes = new TeachingClassService(db, access);
    const maint = new TeachingMaintenanceAccess(db, classes);
    closures = new TeachingEnvironmentClosureService(db, maint);
    worker = new ProvisioningWorkerService(
      db,
      {} as never,
      cfg,
      native,
      undefined,
      executor,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      closures,
    );
    const actions = new RangeInstanceNodeActionsService(db, cfg, {} as never);
    assessment = new TheoryAssessmentService(db, access, classes, {} as never);
    const teaching = new TeachingInstancesService(db, classes, actions);
    environments = new LearnerEnvironmentService(
      db,
      new SingleInstancesService(db, cfg, net, native, worker, actions, teaching),
      undefined,
      maint,
    );
    rebuilds = new TeachingEnvironmentRebuildService(db, maint, classes, environments);
    learner = new LearnerInstancesController(teaching, {} as never, environments);

    await scope(async () => {
      const ws = id('workspace'),
        acc = id('account');
      await db.cloudWorkspace.create({
        data: { id: ws, displayName: '隔离', provider: 'alibaba_cloud', accountUid: acc },
      });
      for (const [k, r, z] of [
        ['primary', 'cn-hangzhou', 'cn-hangzhou-h'],
        ['source', region, zone],
        ['first-source', firstRegion, firstZone],
      ]) {
        await db.cloudAccountContext.create({
          data: {
            id: id(k),
            cloudWorkspaceId: ws,
            displayName: k,
            provider: 'alibaba_cloud',
            accountUid: acc,
            status: 'ready',
            regionId: r,
            zoneId: z,
            accessKeyId: 'fix-k',
            accessKeySecret: 'fix-s',
            imageImportBucket: '',
          },
        });
      }
      await db.cloudWorkspace.update({
        where: { id: ws },
        data: { activeCloudAccountContextId: id('primary') },
      });
      await db.singleInstanceNetworkProfile.create({
        data: {
          id: id('profile'),
          cloudWorkspaceId: ws,
          cloudAccountUid: acc,
          cloudAccountContextId: id('source'),
          regionId: region,
          zoneId: zone,
          vpcId: 'vpc-f',
          vpcCidr: '10.220.0.0/16',
          vswitchIds: ['vsw-1', 'vsw-2', 'vsw-3'],
          vswitchCidrs: ['10.220.1.0/24', '10.220.2.0/24', '10.220.3.0/24'],
          securityGroupId: 'sg-f',
          securityGroupName: 'isolated',
        },
      });
      for (const u of ['teacher', 'learner', 'other']) {
        await db.platformUser.create({
          data: {
            id: id(u),
            username: id(u),
            loginUsername: id(u),
            passwordHash: '',
            oidcIssuer: issuer,
            oidcSubject: id(u),
            cloudWorkspaceId: ws,
            lifecycleType: u === 'teacher' ? 'staff' : 'class_managed',
          },
        });
        await db.workspaceMembership.create({
          data: { id: id(`m-${u}`), userId: id(u), cloudWorkspaceId: ws, source: 'test' },
        });
        if (u !== 'teacher')
          await db.userRoleAssignment.create({
            data: {
              id: id(`g-${u}`),
              userId: id(u),
              roleId: 'role-learner',
              scopeType: 'platform',
              scopeId: '',
            },
          });
      }
      for (const t of ['a', 'b', 'c'])
        await seedTeachingImageAsset(db, {
          cloudWorkspaceId: ws,
          accountUid: acc,
          regionId: t === 'c' ? firstRegion : region,
          assetId: id(`asset-${t}`),
          imageId: `m-isolated-${t}`,
          displayName: `镜像${t}`,
          scope: 'self',
          defaultPassword: 'fix-p',
          ownerUserId: id('teacher'),
        });
      [activeSource, priorSource, firstSource] = await db.$transaction((tx) =>
        Promise.all(['a', 'b', 'c'].map((t) => requireTeachingImageSource(tx, ws, id(`asset-${t}`)))),
      );
      const vd = {
        title: '资料',
        description: '',
        prompt: '',
        type: 'practical' as const,
        tags: [],
        options: [],
        correctOptionIds: [],
        explanation: '',
        defaultPoints: 1,
      };
      const pItems = [];
      for (const slot of [1, 2, 3, 4]) {
        const q = await db.theoryQuestion.create({
          data: { cloudWorkspaceId: ws, createdByUserId: id('teacher') },
        });
        const v = await db.theoryQuestionVersion.create({
          data: { ...vd, questionId: q.id, version: 1, imageSource: activeSource },
        });
        pItems.push({ id: id(`item-${slot}`), position: slot, points: 1, questionVersionId: v.id });
      }
      const p = await db.theoryPaper.create({
        data: { cloudWorkspaceId: ws, createdByUserId: id('teacher') },
      });
      const pv = await db.theoryPaperVersion.create({
        data: {
          paperId: p.id,
          version: 1,
          title: '卷',
          description: '',
          questionCount: 4,
          totalPoints: 4,
          items: { create: pItems },
        },
      });
      for (const u of ['learner', 'other'])
        await db.teachingClass.create({
          data: {
            id: id(`class-${u}`),
            cloudWorkspaceId: ws,
            name: `班${u}`,
            createdByUserId: id('teacher'),
            expiresAt: at(60),
            enrollments: { create: { userId: id(u), username: sameName, normalizedUsername: sameName } },
          },
        });
      for (const task of [
        'quota',
        'independent',
        'lifecycle',
        'other',
        'withdrawn',
        'invalid',
        'revoked',
        'cutoff',
        'later-publish',
        'late',
        'first-network',
        'first-network-quota',
        'first-network-revoked',
        'published-private',
        'teacher-rebuild',
        'cleanup-update',
      ]) {
        const u = task === 'other' ? 'other' : 'learner';
        const imgSrc = task.startsWith('first-network')
          ? firstSource
          : task === 'later-publish'
            ? priorSource
            : task === 'invalid'
              ? { ...activeSource, imageId: 'm-repointed' }
              : activeSource;
        await db.theoryAssessmentTask.create({
          data: {
            id: id(`task-${task}`),
            kind: 'practice',
            classId: id(`class-${u}`),
            createdByUserId: id('teacher'),
            paperVersionId: pv.id,
            operationId: id(`op-${task}`),
            requestHash: 'iso',
            title: task,
            description: '',
            className: '班',
            paperTitle: '卷',
            maxAttempts: null,
            aggregation: 'highest',
            opensAt: at(-5),
            closesAt: at(100),
            publishedAt: at(-5),
            totalPoints: 4,
            environmentLimit: task === 'first-network-quota' ? 1 : 3,
            scoringVersion: practicalScoringVersion,
            questions: Array.from({ length: 4 }, (_, s) => ({
              id: id(`item-${s + 1}`),
              type: 'practical',
              title: '资料',
              stem: '整理',
              points: 1,
              options: [],
              correctOptionIds: [],
              attachments: [],
              subquestions: [{ id: 'part-1', points: 1, prompt: '填', answers: ['sample'] }],
              imageSource: task === 'first-network-quota' && s === 1 ? activeSource : imgSrc,
              ports: [2222, 8443],
            })),
            participants: {
              create: {
                userId: id(u),
                username: sameName,
                attempts: {
                  create: { id: id(`attempt-${task}`), number: 1, startedAt: at(-2), deadline: at(90) },
                },
              },
            },
          },
        });
      }
    });
  });

  afterAll(async () => {
    jest.restoreAllMocks();
    if (root) await fs.rm(root, { recursive: true, force: true });
    await db?.$disconnect();
    if (prev.issuer === undefined) delete process.env.OIDC_ISSUER;
    else process.env.OIDC_ISSUER = prev.issuer;
    if (prev.mode === undefined) delete process.env.PLATFORM_RBAC_MODE;
    else process.env.PLATFORM_RBAC_MODE = prev.mode;
  });

  it('serializes parallel admissions, enforces quota/replay/provenance/visibility & handles rebuild and legacy destroy verification', async () => {
    const outs = await Promise.allSettled([1, 2, 3, 4].map((s) => launch('quota', s)));
    const acc = outs.flatMap((o, i) => (o.status === 'fulfilled' ? [{ ...o.value, slot: i + 1 }] : []));
    expect(
      outs.filter((o) => o.status === 'rejected').map((o) => (o as PromiseRejectedResult).reason.status),
    ).toEqual([409]);
    expect(acc).toHaveLength(3);
    expect(await launch('quota', acc[0].slot, acc[0].requestId)).toEqual({
      requestId: acc[0].requestId,
      instanceId: acc[0].instanceId,
      status: 'accepted',
    });
    await expect(launch('quota', (acc[0].slot % 4) + 1, acc[0].requestId)).rejects.toMatchObject({
      status: 409,
    });
    await expect(list('quota', acc[0].slot, 'other')).rejects.toMatchObject({ status: 404 });
    const row = await orig(acc[0].instanceId);
    expect(row.singleInstanceConfig).toMatchObject({
      imageId: activeSource.imageId,
      cloudAccountContextId: id('source'),
      regionId: region,
      networkProfileId: id('profile'),
    });
    expect(() =>
      learner.launch(req(), target('quota', acc[0].slot), {
        requestId: randomUUID(),
        imageId: 'client',
      } as never),
    ).toThrow();
    const indReq = randomUUID();
    const [r1, r2] = await Promise.all([launch('independent', 1, indReq), launch('independent', 1, indReq)]);
    expect(r1).toEqual(r2);
    const comp = await Promise.allSettled([launch('independent', 2), launch('independent', 2)]);
    expect(comp.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect((await orig((await launch('later-publish')).instanceId)).singleInstanceConfig).toMatchObject({
      imageId: priorSource.imageId,
    });

    // Teacher rebuild reserves slot & retains learner/deadline
    const reb0 = await runOrigJob((await launch('teacher-rebuild')).instanceId);
    await scope(async () => {
      await db.userRoleAssignment.create({
        data: {
          id: id('tr-g'),
          userId: id('teacher'),
          roleId: 'role-teacher',
          scopeType: 'platform',
          scopeId: '',
        },
      });
      await db.classTeacher.create({ data: { classId: id('class-learner'), userId: id('teacher') } });
    });
    const rbBody = { confirmedName: reb0.name, expectedVersion: reb0.updatedAt.toISOString() };
    await expect(rebuilds.start(req('other'), 'single', reb0.id, rbBody)).rejects.toThrow();
    const [f1, f2] = await Promise.all(
      [1, 2].map(() => rebuilds.start(req('teacher'), 'single', reb0.id, rbBody)),
    );
    expect(f1).toEqual(f2);
    await runOrigJob(reb0.id);
    await expect(launch('teacher-rebuild')).rejects.toMatchObject({ status: 409 });
    await Promise.all([rebuilds.resumeDue(), rebuilds.resumeDue()]);
    const rebOp = (await rebuilds.status(req('teacher'), 'single', reb0.id)).operation!;
    const repl = await runOrigJob(rebOp.newInstanceId!);
    expect(repl).toMatchObject({
      ownerUserId: id('learner'),
      creatorUserId: id('teacher'),
      expiresAt: reb0.expiresAt,
      status: 'running',
    });
    await assessment.submit(req(), target('teacher-rebuild').attemptId, 1);
    await closures.queue(repl.id, new Date());
    expect((await runOrigJob(repl.id)).status).toBe('destroyed');

    // Legacy verified destroy retry recognition
    const cuT = target('cleanup-update');
    const rng = await scope(() =>
      db.rangeInstance.create({
        data: {
          cloudWorkspaceId: id('workspace'),
          name: '更新样本',
          instanceMode: 'range',
          status: 'destroy_failed',
          ownerUserId: id('learner'),
          creatorUserId: id('learner'),
          teachingAttemptId: cuT.attemptId,
          teachingPaperItemId: cuT.paperItemId,
          resourceSummary: {
            mode: 'opentofu',
            creationAttempted: true,
            executionContext: {
              cloudAccountContextId: id('source'),
              cloudAccountUid: id('account'),
              regionId: region,
              zoneId: zone,
            },
          },
        },
      }),
    );
    const failU = await scope(() =>
      db.provisionJob.create({
        data: {
          cloudWorkspaceId: id('workspace'),
          rangeInstanceId: rng.id,
          triggeredBy: id('teacher'),
          jobType: 'update',
          status: 'failed',
          topologySnapshot: { operation: 'update' },
          finishedAt: new Date(),
        },
      }),
    );
    await scope(() => db.rangeInstance.update({ where: { id: rng.id }, data: { lastJobId: failU.id } }));
    await assessment.submit(req(), cuT.attemptId, 1);
    const qJobs = await Promise.all([closures.queue(rng.id, new Date()), closures.queue(rng.id, new Date())]);
    expect(qJobs.filter(Boolean)).toHaveLength(1);
    const destId = qJobs.find(Boolean)!;
    await scope(() =>
      db.provisionJob.update({
        where: { id: destId },
        data: { status: 'failed', finishedAt: new Date(Date.now() - 1000) },
      }),
    );
    const ret = await scope(() =>
      db.provisionJob.create({
        data: {
          cloudWorkspaceId: id('workspace'),
          rangeInstanceId: rng.id,
          triggeredBy: id('teacher'),
          jobType: 'retry',
          status: 'succeeded',
          finishedAt: new Date(),
        },
      }),
    );
    const rel = await scope(() =>
      db.rangeInstance.update({ where: { id: rng.id }, data: { status: 'destroyed', lastJobId: ret.id } }),
    );
    expect(await scope(() => verifiedTeachingRelease(db, rel, destId))).toBeNull();
    await scope(() =>
      db.provisionJobStepLog.create({
        data: {
          jobId: ret.id,
          cloudWorkspaceId: id('workspace'),
          stepName: 'verify_destroy',
          status: 'succeeded',
          startedAt: new Date(),
        },
      }),
    );
    expect(await scope(() => verifiedTeachingRelease(db, rel, destId))).toBe(ret.id);
  });

  it('tracks quota across stop/release/new-round/private-visibility & guards concurrent image removal', async () => {
    await launch('lifecycle');
    const op = await launch('lifecycle', 2);
    const running = await runOrigJob(op.instanceId);
    const hostKey = (running.singleInstanceConfig as Prisma.JsonObject).hostKey as string;
    await scope(() =>
      db.rangeInstance.update({
        where: { id: running.id },
        data: {
          accessEntry: {
            hostRole: hostKey,
            publicIp: '203.0.113.9',
            privateIp: '10.220.2.33',
            ssh: 'priv',
            credentials: 'forb',
          },
        },
      }),
    );
    const proj = await list('lifecycle', 2);
    expect(proj.items[0].entries).toEqual([{ ip: '203.0.113.9', ports: [2222, 8443] }]);
    expect(JSON.stringify(proj)).not.toMatch(/priv|forb|10\.220|runtimeCredentials/);
    await scope(() =>
      db.rangeInstance.update({
        where: { id: running.id },
        data: { powerControl: { state: 'economical_stopped' } },
      }),
    );
    const bef = await list('lifecycle', 2);
    expect(bef.environment.used).toBe(2);
    const rId = randomUUID(),
      bnd = { ...target('lifecycle', 2), id: running.id };
    expect(
      await learner.release(req(), bnd, { requestId: rId, expectedVersion: bef.items[0].version }),
    ).toEqual({ requestId: rId, status: 'pending_destroy' });
    await expect(launch('lifecycle', 2)).rejects.toMatchObject({ status: 409 });
    expect((await runOrigJob(running.id)).lastJob).toMatchObject({ jobType: 'destroy', status: 'succeeded' });
    const reop = await launch('lifecycle', 2);
    expect(reop.instanceId).not.toBe(op.instanceId);
    await assessment.submit(req(), target('lifecycle').attemptId, 1);
    const laterAtt = await assessment.start(req(), id('task-lifecycle'), randomUUID());
    await scope(() =>
      db.$transaction(async (tx) => {
        await tx.provisionJob.update({
          where: {
            id: (await tx.rangeInstance.findUniqueOrThrow({ where: { id: reop.instanceId } })).lastJobId!,
          },
          data: { status: 'failed', finishedAt: new Date() },
        });
        await tx.rangeInstance.update({ where: { id: reop.instanceId }, data: { status: 'destroy_failed' } });
      }),
    );
    expect(
      (
        await learner.launch(
          req(),
          { ...target('lifecycle', 2), attemptId: laterAtt.id },
          { requestId: randomUUID() },
        )
      ).status,
    ).toBe('accepted');
    await closures.queue(reop.instanceId, new Date());
    expect((await runOrigJob(reop.instanceId)).status).toBe('destroyed');

    // Published private visibility still launches & recreates
    await scope(() =>
      db.platformImageAsset.update({ where: { id: activeSource.assetId }, data: { visibility: 'private' } }),
    );
    try {
      const f = await launch('published-private');
      expect((await runOrigJob(f.instanceId)).status).toBe('running');
      const [h] = (await list('published-private')).items;
      await learner.release(
        req(),
        { ...target('published-private'), id: h.id },
        { requestId: randomUUID(), expectedVersion: h.version },
      );
      await runOrigJob(f.instanceId);
      expect((await runOrigJob((await launch('published-private')).instanceId)).status).toBe('running');
    } finally {
      await scope(() =>
        db.platformImageAsset.update({
          where: { id: activeSource.assetId },
          data: { visibility: 'platform' },
        }),
      );
    }

    // Concurrent image removal guard with published future task
    const adminTx = new AdminTransactionsService(db);
    const src = {
      ...activeSource,
      imageId: id('ret-img'),
      sourceSnapshotId: id('ret-snap'),
      assetId: id('ret-asset'),
    };
    const res = {
      cloudWorkspaceId: src.cloudWorkspaceId,
      provider: src.provider,
      regionId: src.regionId,
      imageId: src.imageId,
      accountUid: src.cloudAccountUid,
    };
    const rmImg = () => scope(() => adminTx.guardCloudImageRemoval(res, true));
    const tId = id('task-ret'),
      itemId = target('quota').paperItemId;
    await scope(async () => {
      await seedTeachingImageAsset(db, {
        cloudWorkspaceId: src.cloudWorkspaceId,
        accountUid: src.cloudAccountUid,
        regionId: src.regionId,
        assetId: src.assetId,
        imageId: src.imageId,
        snapshotId: src.sourceSnapshotId,
        scope: src.sourceScope,
        displayName: src.name,
      });
      const old = await db.theoryAssessmentTask.findUniqueOrThrow({ where: { id: id('task-quota') } });
      await db.theoryAssessmentTask.create({
        data: {
          ...old,
          id: tId,
          operationId: randomUUID(),
          publishedAt: null,
          opensAt: at(20),
          closesAt: at(90),
          questions: [{ id: itemId, templateSource: { nodes: [{ imageSource: src }] } }],
        },
      });
    });
    let acq!: () => void, resu!: () => void;
    const pAcq = new Promise<void>((r) => {
        acq = r;
      }),
      pFin = new Promise<void>((r) => {
        resu = r;
      });
    const pub = scope(() =>
      db.$transaction(async (tx) => {
        await requireFrozenTeachingImages(tx, src.cloudWorkspaceId, [src]);
        acq();
        await pFin;
        await tx.theoryAssessmentTask.update({ where: { id: tId }, data: { publishedAt: new Date() } });
      }),
    );
    await pAcq;
    const del = rmImg();
    resu();
    await pub;
    await expect(del).rejects.toMatchObject({ status: 409 });
    await scope(async () => {
      await db.theoryAssessmentTask.update({ where: { id: tId }, data: { opensAt: at(-60) } });
      await db.theoryAssessmentParticipant.create({
        data: {
          taskId: tId,
          userId: id('learner'),
          username: sameName,
          attempts: { create: { id: id('ret-att'), number: 1, startedAt: at(-55), deadline: at(20) } },
        },
      });
      await db.rangeInstance.create({
        data: {
          id: id('ret-h'),
          cloudWorkspaceId: src.cloudWorkspaceId,
          ownerUserId: id('learner'),
          creatorUserId: id('learner'),
          name: '历史',
          instanceMode: 'range',
          teachingAttemptId: id('ret-att'),
          teachingPaperItemId: itemId,
          status: 'pending_create',
        },
      });
      const j = await db.provisionJob.create({
        data: {
          cloudWorkspaceId: src.cloudWorkspaceId,
          rangeInstanceId: id('ret-h'),
          jobType: 'create',
          status: 'pending',
          triggeredBy: id('learner'),
        },
      });
      await db.rangeInstance.update({ where: { id: id('ret-h') }, data: { lastJobId: j.id } });
      await db.theoryAssessmentTask.update({ where: { id: tId }, data: { closesAt: at(-1) } });
      await db.rangeInstance.update({ where: { id: id('ret-h') }, data: { status: 'destroyed' } });
    });
    await expect(rmImg()).rejects.toMatchObject({ status: 409 });
    await scope(() =>
      db.provisionJob.updateMany({
        where: { rangeInstanceId: id('ret-h') },
        data: { status: 'cancelled', finishedAt: new Date() },
      }),
    );
    await rmImg();
    await expect(
      scope(() => db.$transaction((tx) => requireFrozenTeachingImages(tx, src.cloudWorkspaceId, [src]))),
    ).rejects.toMatchObject({ status: 409 });
  });

  it('cancels withdrawn/revoked/cutoff/late launches & bootstraps a new region network once under concurrency', async () => {
    await expect(launch('invalid')).rejects.toMatchObject({ status: 409 });
    const w = await launch('withdrawn');
    await setAssetEn(false);
    try {
      expect(await runOrigJob(w.instanceId)).toMatchObject({
        status: 'destroyed',
        lastJob: { status: 'cancelled' },
      });
    } finally {
      await setAssetEn(true);
    }
    const rev = await launch('revoked');
    await scope(() =>
      db.theoryAssessmentParticipant.update({
        where: { taskId_userId: { taskId: id('task-revoked'), userId: id('learner') } },
        data: { revokedAt: at(-1) },
      }),
    );
    await expect(receipt('revoked', rev.requestId)).rejects.toMatchObject({ status: 404 });
    expect((await runOrigJob(rev.instanceId)).lastJob?.status).toBe('cancelled');
    const cut = await launch('cutoff');
    await scope(() =>
      db.theoryAssessmentAttempt.update({
        where: { id: target('cutoff').attemptId },
        data: { deadline: at(-1) },
      }),
    );
    expect((await runOrigJob(cut.instanceId)).lastJob?.status).toBe('cancelled');

    // Apply boundary withdrawal & late submission -> closure worker
    const l2 = await launch('late', 2);
    const execOrig = executor.executeCreateBatch.bind(executor);
    const prepSpy = jest
      .spyOn(executor, 'executeCreateBatch')
      .mockImplementationOnce(async (items, lease, bc) =>
        execOrig(items, lease, async (it) => {
          await setAssetEn(false);
          return bc!(it);
        }),
      );
    try {
      expect((await runOrigJob(l2.instanceId)).lastJob?.status).toBe('cancelled');
    } finally {
      prepSpy.mockRestore();
      await setAssetEn(true);
    }
    const l3 = await launch('late', 3);
    const clSpy = jest
      .spyOn(executor, 'executeCreateBatch')
      .mockImplementationOnce(async (items, lease, bc) =>
        execOrig(items, lease, async (it) => {
          if (!(await bc!(it))) return false;
          await assessment.submit(req(), target('late').attemptId, 1);
          return true;
        }),
      );
    try {
      expect((await runOrigJob(l3.instanceId)).status).toBe('creating');
      expect(await closures.queue(l3.instanceId, new Date())).toBeTruthy();
      expect((await runOrigJob(l3.instanceId)).status).toBe('destroyed');
    } finally {
      clSpy.mockRestore();
    }

    // First-region network bootstrap guards (revoked, quota full) + concurrent single bootstrap
    const origSpec = specLookup.getMockImplementation()!;
    specLookup.mockImplementationOnce(async (...a) => {
      await scope(() =>
        db.theoryAssessmentParticipant.update({
          where: { taskId_userId: { taskId: id('task-first-network-revoked'), userId: id('learner') } },
          data: { revokedAt: new Date() },
        }),
      );
      return origSpec(...a);
    });
    await expect(launch('first-network-revoked')).rejects.toMatchObject({ status: 404 });
    specLookup.mockImplementationOnce(async (...a) => {
      expect((await launch('first-network-quota', 2)).status).toBe('accepted');
      return origSpec(...a);
    });
    await expect(launch('first-network-quota')).rejects.toMatchObject({ status: 409 });
    expect(bootstrap).not.toHaveBeenCalled();

    const launched = await Promise.all([launch('first-network', 1), launch('first-network', 2)]);
    expect(launched.map((r) => r.status)).toEqual(['accepted', 'accepted']);
    expect(bootstrap).toHaveBeenCalledTimes(1);
    const prof = await scope(() =>
      db.singleInstanceNetworkProfile.findFirstOrThrow({
        where: { cloudWorkspaceId: id('workspace'), regionId: firstRegion },
      }),
    );
    expect(prof).toMatchObject({
      status: 'ready',
      cloudAccountContextId: id('first-source'),
      createdByUserId: id('learner'),
    });
    expect(await runOrigJob(launched[0].instanceId)).toMatchObject({
      status: 'running',
      lastJob: { status: 'succeeded' },
    });
  });
});
