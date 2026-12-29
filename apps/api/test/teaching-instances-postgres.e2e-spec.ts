import { WorkspaceRangeOperationsService } from '../src/admin/workspace-range-operations.service';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { HttpException } from '@nestjs/common';
import { Prisma, type RangeInstanceStatus } from '@aliyun-cyber-range/database/generated/client';
import { CloudAccountContextsService } from '../src/admin/cloud-account-contexts.service';
import { InstanceExpiryController } from '../src/admin/instance-expiry.controller';
import { InstancePowerController } from '../src/admin/instance-power.controller';
import { InstanceExpiryService } from '../src/admin/instance-expiry.service';
import { InstancePowerService } from '../src/admin/instance-power.service';
import { PackedImagesService } from '../src/admin/packed-images.service';
import { ProvisionJobsService } from '../src/admin/provision-jobs.service';
import { RangeInstanceNodeActionsService } from '../src/admin/range-instance-node-actions.service';
import { RangeInstancesService } from '../src/admin/range-instances.service';
import { deployedDnsPolicy } from '../src/admin/range-dns-verification.service';
import { RangesController } from '../src/admin/ranges.controller';
import { SingleInstancesController } from '../src/admin/single-instances.controller';
import { SingleInstancesService } from '../src/admin/single-instances.service';
import { SystemConfigService } from '../src/admin/system-config.service';
import type { AuthenticatedPlatformRequest } from '../src/auth/request-auth-context';
import { runInCloudWorkspace, runInSystemCloudWorkspaceScope } from '../src/auth/cloud-workspace-scope';
import { PERMISSIONS, PRESET_ROLES, WORKSPACE_SINGLE_POWER_PERMISSIONS, WORKSPACE_SINGLE_POWER_VERIFY_PERMISSIONS, WORKSPACE_SINGLE_REBOOT_PERMISSIONS,
  WORKSPACE_SINGLE_RELEASE_PERMISSIONS, WORKSPACE_SINGLE_TIMING_PERMISSIONS, type PermissionKey } from '../src/authorization/permission-catalog';
import { hasPermission } from '../src/authorization/platform-access';
import { PlatformAccessService } from '../src/authorization/platform-access.service';
import { AdminTransactionsService } from '../src/database/admin-transactions.service';
import { PrismaService } from '../src/database/prisma.service';
import { OperationControlService } from '../src/operations/operation-control.service';
import { ClassHostAccessService } from '../src/teaching/class-host-access.service';
import { TeachingClassService } from '../src/teaching/teaching-class.service';
import { TeachingMaintenanceAccess } from '../src/teaching/teaching-maintenance-access';
import { TeachingEnvironmentClosureService } from '../src/provisioning/teaching-environment-closure.service';
import { LearnerInstancesController } from '../src/teaching/learner-instances.controller';
import { LearnerRangeNodePowerService } from '../src/teaching/learner-range-node-power.service';
import { TeachingInstancesController } from '../src/teaching/teaching-instances.controller';
import { TeachingInstancesService } from '../src/teaching/teaching-instances.service';

const url = process.env.TEACHING_INSTANCES_TEST_DATABASE_URL;
(url ? describe : describe.skip)('learner-created range instances in isolated PostgreSQL', () => {
  const prefix = randomUUID();
  const id = (v: string) => `${prefix}-${v}`;
  const issuer = 'https://teaching-instances.local.invalid';
  const at = (minutes: number) => new Date(Date.now() + minutes * 60000);
  const cloudHost = (key: string, rangeId = id(key)) => ({
    InstanceId: 'i-fixture-' + key, RegionId: 'cn-hangzhou', Status: 'Running',
    Tags: { Tag: Object.entries({ CreatedBy: 'cyber-range-platform', RangeInstanceId: rangeId,
      PlatformUserId: id(key === 'a' ? 'learner' : 'other-learner'), PlatformCreateJobId: id('create-' + key),
    }).map(([TagKey, TagValue]) => ({ TagKey, TagValue })) },
  });
  let db: PrismaService;
  let service: TeachingInstancesService;
  const prev = { issuer: process.env.OIDC_ISSUER, mode: process.env.PLATFORM_RBAC_MODE };
  function request(username: string): AuthenticatedPlatformRequest {
    const actor = { id: id(username), username, role: 'user' as const, cloudWorkspaceId: id('workspace') };
    return {
      headers: { 'x-cloud-workspace-id': id('workspace') },
      adminUser: actor,
      authContext: { user: actor, source: 'web', oauthClientId: 'test' },
    };
  }
  function moveLearner(learner: string, newClass: string) {
    return runInSystemCloudWorkspaceScope(() => db.$transaction(async tx => {
      const current = await tx.classEnrollment.findFirstOrThrow({ where: { userId: id(learner), removedAt: null } });
      await tx.classEnrollment.update({ where: { id: current.id }, data: { removedAt: new Date() } });
      await tx.classEnrollment.create({ data: { userId: current.userId, classId: id(newClass),
        username: current.username, normalizedUsername: current.normalizedUsername } });
    }));
  }
  beforeAll(async () => {
    if (!url || !['127.0.0.1', 'teaching-ci-postgres'].includes(new URL(url).hostname) || new URL(url).pathname !== '/teaching_instances_test')
      throw new Error('Requires dedicated local database');
    process.env.OIDC_ISSUER = issuer;
    process.env.PLATFORM_RBAC_MODE = 'enforce';
    db = new PrismaService({ datasources: { db: { url } } });
    const access = new PlatformAccessService(db);
    await access.ensurePresetRoles();
    const config = new SystemConfigService(db, new CloudAccountContextsService(db));
    const actions = new RangeInstanceNodeActionsService(db, config, {} as PackedImagesService);
    service = new TeachingInstancesService(db, new TeachingClassService(db, access), actions, access);
    await runInSystemCloudWorkspaceScope(async () => {
      await db.cloudWorkspace.create({
        data: {
          id: id('workspace'),
          displayName: '隔离验证',
          provider: 'alibaba_cloud',
          accountUid: id('account'),
        },
      });
      await db.cloudAccountContext.create({ data: {
        id: id('origin-context'), cloudWorkspaceId: id('workspace'), displayName: '隔离账号', provider: 'alibaba_cloud',
        accountUid: id('account'), status: 'ready', regionId: 'cn-hangzhou', zoneId: 'cn-hangzhou-i',
        accessKeyId: 'fixture-key', accessKeySecret: 'fixture-secret', imageImportBucket: '',
      } });
      for (const user of ['teacher', 'collaborator', 'other-teacher', 'learner', 'other-learner']) {
        await db.platformUser.create({
          data: {
            id: id(user),
            username: id(user),
            loginUsername: id(user),
            passwordHash: '',
            oidcIssuer: issuer,
            oidcSubject: id(user),
            cloudWorkspaceId: id('workspace'),
            lifecycleType: user.endsWith('learner') ? 'class_managed' : 'staff',
          },
        });
        await db.workspaceMembership.create({
          data: { id: id('member-' + user), userId: id(user), cloudWorkspaceId: id('workspace'), source: 'test' },
        });
        await db.userRoleAssignment.create({
          data: {
            id: id('grant-' + user),
            userId: id(user),
            roleId: user.endsWith('learner') ? 'role-learner' : 'role-teacher',
            scopeType: user.endsWith('learner') ? 'platform' : 'workspace',
            scopeId: user.endsWith('learner') ? '' : id('workspace'),
          },
        });
      }
      const question = await db.theoryQuestion.create({
        data: { cloudWorkspaceId: id('workspace'), createdByUserId: id('teacher') },
      });
      const version = await db.theoryQuestionVersion.create({
        data: {
          questionId: question.id,
          version: 1,
          title: '隔离资料整理',
          description: '',
          prompt: '',
          type: 'practical',
          tags: [],
          options: [],
          correctOptionIds: [],
          explanation: '',
          defaultPoints: 1,
        },
      });
      const paper = await db.theoryPaper.create({
        data: { cloudWorkspaceId: id('workspace'), createdByUserId: id('teacher') },
      });
      const pv = await db.theoryPaperVersion.create({
        data: {
          paperId: paper.id,
          version: 1,
          title: '隔离用卷',
          description: '',
          questionCount: 1,
          totalPoints: 1,
          items: { create: { id: id('item'), position: 1, points: 1, questionVersionId: version.id } },
        },
      });
      for (const [key, teacher, learner, mode] of [
        ['a', 'teacher', 'learner', 'single'],
        ['b', 'other-teacher', 'other-learner', 'single'],
        ['c', 'teacher', 'learner', 'range'],
      ] as const) {
        const teacherIds = key === 'b' ? [teacher] : [teacher, 'collaborator'];
        await db.teachingClass.create({
          data: {
            id: id('class-' + key),
            name: '教学班' + key,
            cloudWorkspaceId: id('workspace'),
            createdByUserId: id(teacher),
            expiresAt: at(200),
            teachers: { create: teacherIds.map((user) => ({ userId: id(user) })) },
          },
        });
        if (key !== 'c') await db.classEnrollment.create({ data: {
          id: id('enrollment-' + key), classId: id('class-' + key), userId: id(learner),
          username: '学员-' + key, normalizedUsername: '学员-' + key,
        } });
        await db.theoryAssessmentTask.create({
          data: {
            id: id('task-' + key),
            kind: key === 'b' ? 'practice' : 'assessment',
            classId: id('class-' + key),
            createdByUserId: id(teacher),
            paperVersionId: pv.id,
            operationId: id('op-' + key),
            requestHash: 'test',
            title: '资料整理' + key,
            description: '',
            className: '教学班' + key,
            paperTitle: '隔离用卷',
            questions: [{ id: id('item'), type: 'practical' }, { id: id('theory-item'), type: 'single_choice' }],
            totalPoints: 1,
            opensAt: at(-5),
            closesAt: at(100),
            maxAttempts: key === 'b' ? null : 1,
            aggregation: 'highest',
            publishedAt: at(-5),
            participants: {
              create: {
                userId: id(learner),
                username: '重名学员',
                attempts: { create: { id: id('attempt-' + key), number: 1, startedAt: at(-2), deadline: at(40) } },
              },
            },
          },
        });
        await db.rangeInstance.create({
          data: {
            id: id(key),
            name: '教学实例' + key,
            status: 'running',
            cloudWorkspaceId: id('workspace'),
            instanceMode: mode,
            ownerUserId: id(learner),
            creatorUserId: id(learner),
            teachingAttemptId: id('attempt-' + key),
            teachingPaperItemId: id('item'),
            ...(mode === 'single' ? { singleInstanceConfig: {
              cloudAccountContextId: id('origin-context'), cloudAccountUid: id('account'), regionId: 'cn-hangzhou', hostKey: 'main',
              nativeCreateJobId: id('create-' + key), zoneId: 'cn-hangzhou-h',
            }, resourceSummary: { mode: 'ecs-native', hostIds: { main: 'i-fixture-' + key } } } : {}),
            accessEntry: { publicIp: '192.0.2.4', ssh: 'private-ssh' },
            runtimeCredentials: { password: 'not-for-teaching' },
          },
        });
        if (mode === 'single') {
          await db.provisionJob.create({ data: { id: id('create-' + key), rangeInstanceId: id(key),
            jobType: 'create', triggeredBy: id(learner), cloudWorkspaceId: id('workspace'),
            startedAt: at(-2), finishedAt: at(-1), status: 'succeeded' } });
          await db.provisionJobStepLog.create({ data: { jobId: id('create-' + key), cloudWorkspaceId: id('workspace'),
            stepName: 'single_instance_creation_receipt', status: 'succeeded', message: JSON.stringify({
              version: 1, cloudProvider: 'alibaba_cloud', cloudWorkspaceId: id('workspace'), rangeInstanceId: id(key),
              sourceJobId: id('create-' + key), ownerUserId: id(learner), executionContext: { provider: 'alibaba_cloud',
                cloudAccountContextId: id('origin-context'), cloudAccountUid: id('account'), regionId: 'cn-hangzhou', zoneId: 'cn-hangzhou-h' },
              resources: { hostIds: { main: 'i-fixture-' + key } },
            }) } });
        }
      }
      await db.rangeInstance.create({
        data: {
          id: id('private'),
          name: '学员的私人实例',
          status: 'running',
          cloudWorkspaceId: id('workspace'),
          instanceMode: 'single',
          creatorUserId: id('learner'),
          ownerUserId: id('learner'),
        },
      });
    });
  });
  afterAll(async () => {
    await db?.$disconnect();
    if (prev.issuer === undefined) delete process.env.OIDC_ISSUER;
    else process.env.OIDC_ISSUER = prev.issuer;
    if (prev.mode === undefined) delete process.env.PLATFORM_RBAC_MODE;
    else process.env.PLATFORM_RBAC_MODE = prev.mode;
  });
  describe('class host access', () => {
    type Area = 'teaching' | 'workspace';
    type Action = 'credentials' | 'vnc';
    type OpenVnc = RangeInstanceNodeActionsService['openVerifiedClassVnc'];
    const system = runInSystemCloudWorkspaceScope;
    const home = { cloudWorkspaceId: id('workspace'), provider: 'alibaba_cloud' as const, accountUid: id('account') };
    const foreign = { ...home, cloudWorkspaceId: id('host-access-foreign'), accountUid: id('host-access-foreign-account') };
    const foreignUser = 'host-access-foreign-operator';
    const managerGrant = id('host-access-manager-grant');
    const singleId = id('a'), rangeId = id('c');
    const makeLogin = () => ({ username: randomUUID(), password: ` ${randomUUID()} ` });
    const singleLogin = makeLogin(), publicLogin = makeLogin(), internalLogin = makeLogin(), unrelatedLogin = makeLogin();
    const ticket = randomUUID();
    const webTerminalUrl = `https://vnc.fixture.invalid/?ticket=${ticket}`;
    const openVerifiedClassVnc = jest.fn<ReturnType<OpenVnc>, Parameters<OpenVnc>>();
    const actions = ['credentials', 'vnc'] as const;
    const credentialsAudit = 'teaching_instance_host_credentials_read';
    const vncRequestAudit = 'teaching_instance_host_vnc_request';
    const vncOpenAudit = 'teaching_instance_host_vnc_open';
    let hosts: ClassHostAccessService;
    let restoreFixtures: (() => Promise<void>) | undefined;

    function auditedRequest(user: string) {
      const actor = request(user);
      actor.headers['x-request-id'] = randomUUID();
      return actor;
    }

    function workspaceRequest(user = 'other-teacher', workspace = home) {
      const actor = auditedRequest(user);
      actor.headers['x-cloud-workspace-id'] = workspace.cloudWorkspaceId;
      Object.assign(actor.adminUser, { rbacMode: 'enforce', cloudWorkspaceId: workspace.cloudWorkspaceId,
        permissions: [...PRESET_ROLES.range_admin.permissions] });
      return actor;
    }

    function accessFor(area: Area, actor: AuthenticatedPlatformRequest, workspace = home) {
      return (mode: 'single' | 'range', instanceId: string, action: Action, nodeId?: string) => {
        const call = () => hosts.access(actor, area, mode, instanceId, action, nodeId);
        return area === 'teaching' ? call() : runInCloudWorkspace({ ...workspace, actorUserId: actor.adminUser.id }, call);
      };
    }

    function statusOf(call: Promise<unknown>) {
      return call.then(() => 200, (error: unknown) => {
        if (error instanceof HttpException) return error.getStatus();
        throw error;
      });
    }

    async function verifyAudit(actor: AuthenticatedPlatformRequest, area: Area, expected: string[], target: 'a' | 'c' = 'a', nodeId = 'main') {
      const events = await system(() => db.platformAuditEvent.findMany({ where: { requestId: actor.headers['x-request-id'] } }));
      expect(events.map(event => event.action).sort()).toEqual([...expected].sort());
      expect(events.every(event => event.actorUserId === actor.adminUser.id && event.targetId === id(target)
        && event.targetType === 'teaching_instance' && isDeepStrictEqual(event.changes, {
          area, mode: target === 'a' ? 'single' : 'range', nodeId, classId: id(`class-${target}`), taskId: id(`task-${target}`),
          attemptId: id(`attempt-${target}`), learnerId: id('learner'), workspaceId: home.cloudWorkspaceId,
        }))).toBe(true);
      const serialized = JSON.stringify(events);
      const logins = [singleLogin, publicLogin, internalLogin, unrelatedLogin];
      const sensitive = [ticket, webTerminalUrl, ...logins.flatMap(login => [login.username, login.password.trim()])];
      expect(sensitive.some(value => serialized.includes(value))).toBe(false);
    }

    beforeAll(async () => {
      const access = new PlatformAccessService(db);
      const classes = new TeachingClassService(db, access);
      const nodeActions = { openVerifiedClassVnc } as unknown as RangeInstanceNodeActionsService;
      hosts = new ClassHostAccessService(db, new TeachingMaintenanceAccess(db, classes, access), nodeActions);
      restoreFixtures = await system(() => db.$transaction(async tx => {
        const single = await tx.rangeInstance.findUniqueOrThrow({ where: { id: singleId }, select: {
          singleInstanceConfig: true, runtimeCredentials: true, expiresAt: true,
        } });
        const range = await tx.rangeInstance.findUniqueOrThrow({ where: { id: rangeId }, select: {
          templateId: true, sourceTemplateVersionId: true, resourceSummary: true, runtimeCredentials: true, expiresAt: true,
        } });
        const singleTask = await tx.theoryAssessmentTask.findUniqueOrThrow({ where: { id: id('task-a') }, select: { id: true, questions: true } });
        const rangeTask = await tx.theoryAssessmentTask.findUniqueOrThrow({ where: { id: id('task-c') }, select: { id: true, questions: true } });
        const origin = { cloudWorkspaceId: home.cloudWorkspaceId, provider: home.provider, cloudAccountUid: home.accountUid,
          cloudAccountContextId: id('origin-context'), regionId: 'cn-hangzhou', zoneId: 'cn-hangzhou-i' };
        const imageSource = { ...origin, assetId: id('host-access-image'), name: '隔离镜像', sourceSnapshotId: id('host-access-image-snapshot'),
          imageId: 'fixture-image', sourceScope: 'public' };
        const template = { id: id('host-access-template'), cloudWorkspaceId: home.cloudWorkspaceId, version: 'v1',
          modulePathOrRef: 'isolation-only', outputSchema: {}, variableSchema: {} };
        const templateSource = { ...origin, templateId: template.id, versionId: id('host-access-template-version'),
          name: '隔离编排', versionFingerprint: 'a'.repeat(64), nodes: [
            { key: 'public', name: '题面节点', imageSource }, { key: 'internal', name: '内部节点', imageSource },
          ] };
        await tx.rangeTemplate.create({ data: { ...template, name: templateSource.name, slug: template.id, ownerUserId: id('teacher') } });
        await tx.rangeTemplateVersion.create({ data: { ...template, id: templateSource.versionId, templateId: template.id, status: 'published' } });
        await tx.theoryAssessmentTask.update({ where: { id: singleTask.id }, data: { questions: [
          { id: id('item'), type: 'practical', imageSource: { ...imageSource, zoneId: 'cn-hangzhou-h' } },
        ] } });
        await tx.theoryAssessmentTask.update({ where: { id: rangeTask.id }, data: { questions: [
          { id: id('item'), type: 'practical', templateSource, visibleNodes: [{ key: 'public', ports: [] }] },
        ] } });
        await tx.rangeInstance.update({ where: { id: singleId }, data: { expiresAt: at(30),
          singleInstanceConfig: { ...single.singleInstanceConfig as Prisma.JsonObject, platformImageAssetId: imageSource.assetId, imageId: imageSource.imageId },
          runtimeCredentials: { main: singleLogin, unrelated: unrelatedLogin },
        } });
        await tx.rangeInstance.update({ where: { id: rangeId }, data: { expiresAt: at(30), templateId: template.id,
          sourceTemplateVersionId: templateSource.versionId, resourceSummary: { mode: 'opentofu', executionContext: origin,
            hostIds: { public: 'i-fixture-public', internal: 'i-fixture-internal', unrelated: 'i-fixture-unrelated' } },
          runtimeCredentials: { public: publicLogin, internal: internalLogin, unrelated: unrelatedLogin },
        } });
        const preset = await tx.platformRole.findFirstOrThrow({ where: { key: 'range_admin', preset: true }, select: { id: true } });
        await tx.userRoleAssignment.create({ data: { id: managerGrant, roleId: preset.id, userId: id('other-teacher'),
          scopeType: 'workspace', scopeId: home.cloudWorkspaceId } });
        await tx.cloudWorkspace.create({ data: { id: foreign.cloudWorkspaceId, provider: foreign.provider,
          accountUid: foreign.accountUid, displayName: '外部隔离空间' } });
        await tx.platformUser.create({ data: { id: id(foreignUser), username: id(foreignUser), loginUsername: id(foreignUser),
          passwordHash: '', oidcIssuer: issuer, oidcSubject: id(foreignUser), lifecycleType: 'staff', cloudWorkspaceId: foreign.cloudWorkspaceId,
          workspaceMemberships: { create: { id: id('host-access-foreign-member'), cloudWorkspaceId: foreign.cloudWorkspaceId, source: 'test' } },
          roleAssignments: { create: { id: id('host-access-foreign-grant'), roleId: preset.id, scopeType: 'workspace', scopeId: foreign.cloudWorkspaceId } },
        } });
        return () => system(() => db.$transaction(async cleanup => {
          await cleanup.rangeInstance.update({ where: { id: singleId }, data: { ...single,
            singleInstanceConfig: single.singleInstanceConfig ?? Prisma.DbNull, runtimeCredentials: single.runtimeCredentials ?? Prisma.DbNull,
          } });
          await cleanup.rangeInstance.update({ where: { id: rangeId }, data: { ...range,
            resourceSummary: range.resourceSummary ?? Prisma.DbNull, runtimeCredentials: range.runtimeCredentials ?? Prisma.DbNull,
          } });
          for (const task of [singleTask, rangeTask]) {
            await cleanup.theoryAssessmentTask.update({ where: { id: task.id }, data: { questions: task.questions as Prisma.InputJsonValue } });
          }
          await cleanup.rangeTemplate.delete({ where: { id: template.id } });
          await cleanup.userRoleAssignment.deleteMany({ where: { id: { in: [managerGrant, id('host-access-foreign-grant')] } } });
          await cleanup.workspaceMembership.delete({ where: { id: id('host-access-foreign-member') } });
          await cleanup.platformUser.delete({ where: { id: id(foreignUser) } });
          await cleanup.cloudWorkspace.delete({ where: { id: foreign.cloudWorkspaceId } });
        }));
      }));
    });

    beforeEach(() => { openVerifiedClassVnc.mockReset().mockResolvedValue(webTerminalUrl); });
    afterAll(async () => { await restoreFixtures?.(); });

    it.each(['teaching', 'workspace'] as const)('returns only the bound single host and records its %s access', async area => {
      const actor = area === 'teaching' ? auditedRequest('teacher') : workspaceRequest();
      const access = accessFor(area, actor);
      const { updatedAt } = await system(() => db.rangeInstance.findUniqueOrThrow({ where: { id: singleId }, select: { updatedAt: true } }));
      expect(isDeepStrictEqual(await access('single', singleId, 'credentials'), singleLogin)).toBe(true);
      expect(isDeepStrictEqual(await access('single', singleId, 'vnc'), { webTerminalUrl })).toBe(true);
      for (const action of actions) await expect(statusOf(access('single', singleId, action, 'unrelated'))).resolves.toBe(400);
      expect(openVerifiedClassVnc.mock.calls).toEqual([[{ instanceId: singleId, workspaceId: home.cloudWorkspaceId,
        ownerUserId: id('learner'), version: updatedAt.toISOString(), mode: 'single', nodeId: 'main', hostId: 'i-fixture-a' }]]);
      await verifyAudit(actor, area, [credentialsAudit, vncRequestAudit, vncOpenAudit]);
    });

    it('requires one deployed frozen node and returns only that node in either access area', async () => {
      await moveLearner('learner', 'class-c');
      try {
        const { updatedAt } = await system(() => db.rangeInstance.findUniqueOrThrow({ where: { id: rangeId }, select: { updatedAt: true } }));
        for (const [area, actor, nodeId, login] of [
          ['teaching', auditedRequest('teacher'), 'public', publicLogin],
          ['workspace', workspaceRequest(), 'internal', internalLogin],
        ] as const) {
          const access = accessFor(area, actor);
          for (const action of actions) {
            await expect(statusOf(access('range', rangeId, action))).resolves.toBe(400);
            await expect(statusOf(access('range', rangeId, action, 'unrelated'))).resolves.toBe(404);
          }
          expect(isDeepStrictEqual(await access('range', rangeId, 'credentials', nodeId), login)).toBe(true);
          expect(isDeepStrictEqual(await access('range', rangeId, 'vnc', nodeId), { webTerminalUrl })).toBe(true);
          await verifyAudit(actor, area, [credentialsAudit, vncRequestAudit, vncOpenAudit], 'c', nodeId);
        }
        expect(openVerifiedClassVnc.mock.calls).toEqual(['public', 'internal'].map(nodeId => [{ instanceId: rangeId,
          workspaceId: home.cloudWorkspaceId, ownerUserId: id('learner'), version: updatedAt.toISOString(),
          mode: 'range', nodeId, hostId: `i-fixture-${nodeId}` }]));
      } finally { await moveLearner('learner', 'class-a'); }
    });

    it('denies cross-class and cross-workspace requests before asking for a VNC link', async () => {
      const otherTeacher = accessFor('teaching', auditedRequest('other-teacher'));
      const otherManager = workspaceRequest(foreignUser, foreign);
      const inForeignWorkspace = accessFor('workspace', otherManager, foreign);
      const forgedWorkspace = accessFor('workspace', { ...otherManager,
        headers: { ...otherManager.headers, 'x-cloud-workspace-id': home.cloudWorkspaceId },
      });
      for (const action of actions) {
        await expect(statusOf(otherTeacher('single', singleId, action))).resolves.toBe(404);
        await expect(statusOf(inForeignWorkspace('single', singleId, action))).resolves.toBe(404);
        await expect(statusOf(forgedWorkspace('single', singleId, action))).resolves.toBe(403);
        await expect(statusOf(accessFor('workspace', workspaceRequest())('single', id('private'), action))).resolves.toBe(404);
      }
      expect(openVerifiedClassVnc).not.toHaveBeenCalled();
    });

    it.each([
      ['teaching', 'single', ['teaching.instance.read', 'module.teaching.access'],
        'teaching.instance.read_credentials', 'teaching.instance.open_vnc'],
      ['workspace', 'single', ['range.instance.read', 'range.instance.read_all', 'module.range.access'],
        'range.credentials.class_read_all', 'range.credentials.class_vnc_all'],
      ['workspace', 'range', ['range.orchestration.read', 'range.orchestration.read_all', 'module.range.access'],
        'range.credentials.class_read_all', 'range.credentials.class_vnc_all'],
    ] as const)('enforces separate credentials, VNC, and read grants for %s %s access', async (area, mode, baseline, credentials, vnc) => {
      const roleId = id(`host-access-limited-${area}-${mode}`), grantId = id('grant-collaborator');
      const actor = area === 'teaching' ? auditedRequest('collaborator') : workspaceRequest('collaborator');
      const access = accessFor(area, actor);
      const invoke = (action: Action) => mode === 'single' ? access(mode, singleId, action) : access(mode, rangeId, action, 'public');
      await system(() => db.$transaction(async tx => {
        await tx.userRoleAssignment.update({ where: { id: grantId }, data: { status: 'revoked' } });
        await tx.platformRole.create({ data: { id: roleId, key: roleId, name: roleId, description: '',
          permissions: { create: [...baseline, credentials].map(permission => ({ permission })) } } });
        await tx.userRoleAssignment.create({ data: { id: roleId, roleId, userId: actor.adminUser.id,
          scopeType: 'workspace', scopeId: home.cloudWorkspaceId } });
      }));
      try {
        if (mode === 'range') await moveLearner('learner', 'class-c');
        expect(isDeepStrictEqual(await invoke('credentials'), mode === 'single' ? singleLogin : publicLogin)).toBe(true);
        await expect(statusOf(invoke('vnc'))).resolves.toBe(403);
        expect(openVerifiedClassVnc).not.toHaveBeenCalled();
        await system(() => db.$transaction(async tx => {
          await tx.platformRolePermission.delete({ where: { roleId_permission: { roleId, permission: credentials } } });
          await tx.platformRolePermission.create({ data: { roleId, permission: vnc } });
        }));
        await expect(statusOf(invoke('credentials'))).resolves.toBe(403);
        expect(isDeepStrictEqual(await invoke('vnc'), { webTerminalUrl })).toBe(true);
        for (const permission of baseline) {
          await system(() => db.platformRolePermission.delete({ where: { roleId_permission: { roleId, permission } } }));
          await expect(statusOf(invoke('vnc'))).resolves.toBe(403);
          await system(() => db.platformRolePermission.create({ data: { roleId, permission } }));
        }
        expect(openVerifiedClassVnc).toHaveBeenCalledTimes(1);
      } finally {
        await system(() => db.$transaction(async tx => {
          await tx.userRoleAssignment.delete({ where: { id: roleId } });
          await tx.platformRole.delete({ where: { id: roleId } });
          await tx.userRoleAssignment.update({ where: { id: grantId }, data: { status: 'active' } });
        }));
        if (mode === 'range') await moveLearner('learner', 'class-a');
      }
    });

    it('rejects reclaimed, reclaiming, and expired environments before cloud access', async () => {
      const where = { id: singleId }, attempt = { id: id('attempt-a') };
      const access = accessFor('teaching', auditedRequest('teacher'));
      const instance = await system(() => db.rangeInstance.findUniqueOrThrow({ where, select: { status: true, expiresAt: true } }));
      const { deadline } = await system(() => db.theoryAssessmentAttempt.findUniqueOrThrow({ where: attempt, select: { deadline: true } }));
      const update = (data: Prisma.RangeInstanceUpdateInput) => system(() => db.rangeInstance.update({ where, data }));
      try {
        for (const state of [{ status: 'pending_destroy' }, { status: 'destroyed' }, { status: 'running', expiresAt: at(-1) }] as const) {
          await update(state);
          for (const action of actions) await expect(statusOf(access('single', singleId, action))).resolves.toBe(409);
        }
        await update(instance);
        await system(() => db.theoryAssessmentAttempt.update({ where: attempt, data: { deadline: at(-1) } }));
        for (const action of actions) await expect(statusOf(access('single', singleId, action))).resolves.toBe(404);
        expect(openVerifiedClassVnc).not.toHaveBeenCalled();
      } finally {
        await update(instance);
        await system(() => db.theoryAssessmentAttempt.update({ where: attempt, data: { deadline } }));
      }
    });

    it.each(['teaching', 'workspace'] as const)('discards the VNC link when %s authorization is lost during the cloud call', async area => {
      const actor = area === 'teaching' ? auditedRequest('teacher') : workspaceRequest();
      const binding = { classId: id('class-a'), userId: id('teacher') };
      openVerifiedClassVnc.mockImplementationOnce(async () => {
        await verifyAudit(actor, area, [vncRequestAudit]);
        await system(async () => {
          if (area === 'teaching') await db.classTeacher.delete({ where: { classId_userId: binding } });
          else await db.userRoleAssignment.update({ where: { id: managerGrant }, data: { status: 'revoked' } });
        });
        return webTerminalUrl;
      });
      try {
        await expect(statusOf(accessFor(area, actor)('single', singleId, 'vnc'))).resolves.toBe(area === 'teaching' ? 404 : 403);
        expect(openVerifiedClassVnc).toHaveBeenCalledTimes(1);
        await verifyAudit(actor, area, [vncRequestAudit]);
        await expect(statusOf(accessFor(area, actor)('single', singleId, 'credentials'))).resolves.toBe(area === 'teaching' ? 404 : 403);
      } finally {
        await system(async () => {
          if (area === 'teaching') await db.classTeacher.upsert({ where: { classId_userId: binding }, create: binding, update: {} });
          else await db.userRoleAssignment.update({ where: { id: managerGrant }, data: { status: 'active' } });
        });
      }
    });
  });

  it('keeps delegated timing on the original single, bounds class deadlines and rechecks revocation at dispatch', async () => {
    const actor = request('collaborator');
    const permissions = [...new Set(['module.range.access', ...WORKSPACE_SINGLE_TIMING_PERMISSIONS.expiry, ...WORKSPACE_SINGLE_TIMING_PERMISSIONS.schedule])];
    Object.assign(actor.adminUser, { rbacMode: 'enforce', permissions });
    const scope = { cloudWorkspaceId: id('workspace'), provider: 'alibaba_cloud' as const, accountUid: id('account'), actorUserId: actor.adminUser.id };
    const run = <T>(work: () => Promise<T>) => runInCloudWorkspace(scope, work);
    const adminTx = new AdminTransactionsService(db);
    const times = new Map<string, string>();
    const stopped = new Set(['i-fixture-a']);
    const cloud = {
      verifyAccount: jest.fn(), assertEconomicalSupported: jest.fn(),
      host: async (_account: unknown, hostId: string) => ({ ...cloudHost(hostId === 'i-fixture-a' ? 'a' : 'timing-private'),
        Status: stopped.has(hostId) ? 'Stopped' : 'Running', StoppedMode: stopped.has(hostId) ? 'StopCharging' : null, AutoReleaseTime: times.get(hostId) }),
      tags: (host: ReturnType<typeof cloudHost>) => Object.fromEntries(host.Tags.Tag.map(tag => [tag.TagKey, tag.TagValue])),
      disks: async (_account: unknown, hostId: string) => [{ DiskId: 'disk-' + hostId, InstanceId: hostId, Type: 'system' }],
      networkDigest: () => 'original-network', runningReady: (host: { Status: string }) => host.Status === 'Running',
      fact: (host: { InstanceId: string; Status: string; StoppedMode: string | null }) => ({ instanceId: host.InstanceId, status: host.Status,
        stoppedMode: host.StoppedMode, publicIp: null, checkedAt: new Date().toISOString() }),
      modifyReleaseTime: jest.fn(async (_account: unknown, host: string, when: string) => { times.set(host, when); return { requestId: 'expiry' }; }),
      start: jest.fn(async (_account: unknown, host: string) => { stopped.delete(host); return { requestId: 'start' }; }), stopEconomical: jest.fn(),
    };
    const settings = { getAccountContextById: async (cloudAccountContextId: string) => ({ provider: scope.provider, accountUidResolved: true,
      cloudAccountContextId, accountUid: scope.accountUid, defaultRegion: 'cn-hangzhou' }) };
    const power = new InstancePowerService(db, settings as never, cloud as never, service, adminTx);
    const expiry = new InstanceExpiryService(db, power, settings as never, cloud as never, adminTx);
    const operations = new OperationControlService(db, adminTx);
    const expiryApi = new InstanceExpiryController(expiry, power, operations), powerApi = new InstancePowerController(power, operations);
    const classTarget = { kind: 'single' as const, id: id('a') }, privateTarget = { ...classTarget, id: id('timing-private') };
    const role = id('timing-role'), grant = id('timing-grant');
    const grantStatus = (status: 'active' | 'revoked') => runInSystemCloudWorkspaceScope(() => db.userRoleAssignment.update({ where: { id: grant }, data: { status } }));
    const originals = await runInSystemCloudWorkspaceScope(() => db.rangeInstance.findMany({ where: { id: classTarget.id } }));
    const classTask = await runInSystemCloudWorkspaceScope(() => db.theoryAssessmentTask.findUniqueOrThrow({ where: { id: id('task-a') }, select: { closesAt: true } }));
    await runInSystemCloudWorkspaceScope(async () => {
      await db.platformRole.create({ data: { id: role, key: role, name: '预约与改期', description: '隔离验证', permissions: { create: permissions.map(permission => ({ permission })) } } });
      await db.userRoleAssignment.create({ data: { id: grant, userId: actor.adminUser.id, roleId: role, scopeType: 'workspace', scopeId: scope.cloudWorkspaceId } });
      await db.rangeInstance.update({ where: { id: classTarget.id }, data: { expiresAt: at(33), powerControl: { version: 1, state: 'economical_stopped' } } });
      const birth = id('create-timing-private'), owner = id('other-learner'), hostIds = { main: 'i-fixture-timing-private' };
      const account = { cloudAccountContextId: id('origin-context'), cloudAccountUid: scope.accountUid, regionId: 'cn-hangzhou', zoneId: 'cn-hangzhou-h' };
      await db.rangeInstance.create({ data: { id: privateTarget.id, name: '私人单机', instanceMode: 'single', status: 'running',
        cloudWorkspaceId: scope.cloudWorkspaceId, creatorUserId: owner, ownerUserId: owner, expiresAt: at(33),
        singleInstanceConfig: { ...account, hostKey: 'main', nativeCreateJobId: birth }, resourceSummary: { mode: 'ecs-native', hostIds } } });
      await db.provisionJob.create({ data: { id: birth, cloudWorkspaceId: scope.cloudWorkspaceId, rangeInstanceId: privateTarget.id,
        triggeredBy: owner, jobType: 'create', status: 'succeeded', startedAt: at(-3), finishedAt: at(-2) } });
      await db.provisionJobStepLog.create({ data: { jobId: birth, cloudWorkspaceId: scope.cloudWorkspaceId, stepName: 'single_instance_creation_receipt', status: 'succeeded',
        message: JSON.stringify({ version: 1, cloudProvider: scope.provider, cloudWorkspaceId: scope.cloudWorkspaceId, rangeInstanceId: privateTarget.id,
          sourceJobId: birth, ownerUserId: owner, executionContext: { provider: scope.provider, ...account }, resources: { hostIds } }) } });
    });
    try {
      const over = at(45).toISOString(), within = at(36).toISOString();
      const teacher = request('teacher'); Object.assign(teacher.adminUser, { rbacMode: 'enforce', permissions: [] });
      const teacherRun = <T>(work: () => Promise<T>) => runInCloudWorkspace({ ...scope, actorUserId: teacher.adminUser.id }, work);
      const classroom = { ...classTarget, classTiming: true as const };
      await expect(teacherRun(() => expiryApi.preview(teacher, 'teaching_single', classroom.id, over))).rejects.toThrow('有效期限');
      await expect(teacherRun(() => expiryApi.preview(teacher, 'teaching_single', privateTarget.id, within))).rejects.toMatchObject({ status: 403 });
      await expect(teacherRun(() => expiryApi.preview(teacher, 'teaching_single', id('b'), within))).rejects.toMatchObject({ status: 404 });
      const plan = await teacherRun(() => expiryApi.preview(teacher, 'teaching_single', classroom.id, within));
      expect(plan.target).toEqual(classroom); expect(JSON.stringify(plan)).not.toMatch(/sourceDigest|diskIds|i-fixture-/);
      const whenTeaching = at(2).toISOString();
      const classroomSchedule = await teacherRun(() => power.preview(classroom, 'resume', teacher.adminUser, whenTeaching));
      await teacherRun(() => power.submit(classroom, 'resume', teacher.adminUser, classroomSchedule.planDigest, whenTeaching));
      const scheduled = (await teacherRun(() => power.list(classroom, teacher.adminUser))).instances[0].powerControl!.schedule!;
      const teacherLink = { classId: id('class-a'), userId: teacher.adminUser.id };
      await runInSystemCloudWorkspaceScope(() => db.classTeacher.delete({ where: { classId_userId: teacherLink } }));
      try {
        await expect(teacherRun(() => power.withTimingPlan(classroomSchedule.plans[0], teacher.adminUser.id, whenTeaching, async () => undefined))).rejects.toMatchObject({ status: 404 });
      } finally { await runInSystemCloudWorkspaceScope(() => db.classTeacher.create({ data: teacherLink })); }
      await teacherRun(() => power.cancel(classroom, teacher.adminUser, [{ instanceId: classroom.id, scheduleId: scheduled.id, revision: scheduled.revision }]));
      await expect(run(() => expiry.preview(classTarget, actor.adminUser, over))).rejects.toThrow('有效期限');
      const onlySchedule = { ...actor.adminUser, permissions: permissions.filter(p => p !== 'range.instance.expiry_all') };
      await expect(run(() => expiry.preview(privateTarget, onlySchedule, over))).rejects.toMatchObject({ status: 403 });
      await expect(run(() => power.preview(privateTarget, 'economical_stop', actor.adminUser))).rejects.toMatchObject({ status: 403 });
      await expect(runInCloudWorkspace({ ...scope, cloudWorkspaceId: id('external') }, () => expiry.preview(privateTarget, actor.adminUser, over))).rejects.toMatchObject({ status: 404 });
      for (const [target, expiresAt] of [[classTarget, within], [privateTarget, over]] as const) {
        const preview = await run(() => expiryApi.preview(actor, 'single', target.id, expiresAt));
        expect(JSON.stringify(preview)).not.toMatch(/sourceDigest|accountUid|diskIds|i-fixture-/);
        const body = { expiresAt, planDigest: preview.planDigest };
        const confirmation = await run(() => expiryApi.submit(actor, 'single', target.id, body)).catch(error => error.getResponse());
        expect(confirmation.code).toBe('CONFIRMATION_REQUIRED');
        const confirmed = { ...actor, headers: { ...actor.headers, 'x-confirmation-id': confirmation.confirmationId, 'x-idempotency-key': confirmation.idempotencyKey } };
        await run(() => expiryApi.submit(confirmed, 'single', target.id, body));
        await run(() => expiryApi.submit(confirmed, 'single', target.id, body));
        const jobs = (await run(() => db.provisionJob.findMany())).filter(job => job.rangeInstanceId === target.id && job.jobType === 'change_expiry');
        expect(jobs).toHaveLength(1);
        await run(async () => expiry.execute((await adminTx.claimProvisionJob(jobs[0].id, new Date()))!, async () => undefined));
        expect(await run(() => db.rangeInstance.findUnique({ where: { id: target.id } }))).toMatchObject({ expiresAt: new Date(expiresAt), ownerUserId: id(target === classTarget ? 'learner' : 'other-learner') });
        await grantStatus('revoked');
        await expect(run(() => expiryApi.submit(confirmed, 'single', target.id, body))).rejects.toMatchObject({ status: 403 });
        await grantStatus('active');
      }
      expect(cloud.modifyReleaseTime).toHaveBeenCalledTimes(2);
      await expect(run(() => power.preview(classTarget, 'resume', actor.adminUser, over))).rejects.toThrow('有效期限');
      const appointment = async (when: string) => {
        const preview = await run(() => powerApi.preview(actor, 'single', classTarget.id, 'resume', when));
        expect(JSON.stringify(preview)).not.toMatch(/sourceDigest|accountUid|diskIds|i-fixture-/);
        return run(() => power.submit(classTarget, 'resume', actor.adminUser, preview.planDigest, when));
      };
      const when = at(1).toISOString();
      await appointment(when);
      const schedule = (await run(() => power.list(classTarget, actor.adminUser))).instances[0].powerControl!.schedule!;
      expect(schedule.action).toBe('resume');
      await appointment(when);
      await expect(run(() => power.cancel(classTarget, actor.adminUser, [{ instanceId: classTarget.id, scheduleId: schedule.id, revision: schedule.revision }]))).rejects.toMatchObject({ status: 409 });
      const cancelBody = { schedules: [{ instanceId: classTarget.id, scheduleId: schedule.id, revision: schedule.revision + 1 }] };
      const mcp = { ...actor, authContext: { ...actor.authContext, source: 'mcp' as const, oauthClientId: 'timing-test' } };
      const challenge = await run(() => powerApi.cancel(mcp, 'single', classTarget.id, cancelBody)).catch(error => error.getResponse());
      expect(challenge).toMatchObject({ code: 'CONFIRMATION_REQUIRED', summary: { appointments: [{ action: 'resume', at: when, revision: schedule.revision + 1 }] } });
      const confirmationHeaders = { ...mcp.headers, 'x-confirmation-id': challenge.confirmationId, 'x-idempotency-key': challenge.idempotencyKey };
      await run(() => powerApi.cancel({ ...mcp, headers: confirmationHeaders }, 'single', classTarget.id, cancelBody));
      expect(((await run(() => db.rangeInstance.findUnique({ where: { id: classTarget.id } }))) as any)!.powerControl?.schedule?.status).toBe('cancelled');
      await appointment(when);
      await run(() => power.processSchedules(new Date(when)));
      const queued = ((await run(() => db.rangeInstance.findUnique({ where: { id: classTarget.id } }))) as any)!.powerControl!.schedule!;
      expect(queued).toMatchObject({ status: 'queued', action: 'resume' });
      const job = (await run(() => adminTx.claimProvisionJob(queued.jobId!, new Date())))!;
      expect(job).toMatchObject({ triggeredBy: actor.adminUser.id, jobType: 'resume' });
      await grantStatus('revoked');
      await expect(run(() => power.execute(job, async () => undefined))).rejects.toMatchObject({ status: 403 });
      expect(cloud.start).not.toHaveBeenCalled();
      await grantStatus('active');
      await run(() => power.execute(job, async () => undefined));
      expect(cloud.start).toHaveBeenCalledTimes(1);
      expect(cloud.stopEconomical).not.toHaveBeenCalled();
      expect(((await run(() => db.rangeInstance.findUnique({ where: { id: classTarget.id } }))) as any)!.powerControl?.schedule?.status).toBe('succeeded');

      const requested = at(38).toISOString();
      const change = await run(() => expiry.preview(classTarget, actor.adminUser, requested));
      const accepted = await run(() => expiry.submit(classTarget, actor.adminUser, requested, change.planDigest));
      await runInSystemCloudWorkspaceScope(() => db.theoryAssessmentTask.update({ where: { id: id('task-a') }, data: { closesAt: at(32) } }));
      const stale = (await run(() => adminTx.claimProvisionJob(accepted.items[0].jobId, new Date())))!;
      await expect(run(() => expiry.execute(stale, async () => undefined))).rejects.toThrow('有效期限');
      expect(cloud.modifyReleaseTime).toHaveBeenCalledTimes(2);
      expect((await run(() => db.rangeInstance.findUnique({ where: { id: classTarget.id } })))!.expiresAt?.toISOString()).toBe(within);
    } finally {
      await grantStatus('revoked');
      await runInSystemCloudWorkspaceScope(async () => {
        await db.theoryAssessmentTask.update({ where: { id: id('task-a') }, data: { closesAt: classTask.closesAt } });
        for (const row of originals) await db.rangeInstance.update({ where: { id: row.id }, data: { expiresAt: row.expiresAt,
          lastJobId: row.lastJobId,
          powerControl: row.powerControl as Prisma.InputJsonValue ?? Prisma.DbNull, resourceSummary: row.resourceSummary as Prisma.InputJsonValue,
          singleInstanceConfig: row.singleInstanceConfig as Prisma.InputJsonValue, accessEntry: row.accessEntry as Prisma.InputJsonValue } });
        await db.provisionJob.deleteMany({ where: { triggeredBy: actor.adminUser.id, rangeInstanceId: { in: originals.map(row => row.id) }, jobType: { in: ['change_expiry', 'resume'] } } });
        await db.rangeInstance.delete({ where: { id: privateTarget.id } });
      });
    }
  });
  it('separates delegated private node power from whole-range release and binds both to the original resource', async () => {
    const actor = request('collaborator');
    const node = 'range.orchestration.private_node_power_all', release = 'range.orchestration.private_destroy_all';
    const permissions = ['module.range.access', 'range.orchestration.read', 'range.orchestration.read_all', 'range.orchestration.control', 'range.orchestration.destroy', node, release];
    Object.assign(actor.adminUser, { rbacMode: 'enforce', permissions });
    const scope = { cloudWorkspaceId: id('workspace'), provider: 'alibaba_cloud' as const, accountUid: id('account'), actorUserId: actor.adminUser.id };
    const context = { provider: scope.provider, cloudAccountUid: scope.accountUid, cloudAccountContextId: id('origin-context'), regionId: 'cn-hangzhou', zoneId: 'cn-hangzhou-i' };
    const target = id('delegated-private-range'), host = 'i-original', owner = id('other-learner'), source = id('private-range-birth');
    const role = id('range-operations-role'), grant = id('range-operations-grant');
    const system = <T>(work: () => Promise<T>) => runInSystemCloudWorkspaceScope(work);
    const run = <T>(work: () => Promise<T>) => runInCloudWorkspace(scope, work);
    const send = jest.fn(async () => undefined);
    const physical = { readTeachingRangeNodes: async () => ({ facts: new Map([['host', { state: 'running', ip: '192.0.2.5' }]]) }), prepareTeachingRangeNodePower: async () => send };
    const access = new PlatformAccessService(db);
    const nodes = new LearnerRangeNodePowerService(db, physical as never, new TeachingClassService(db, access));
    const operations = new WorkspaceRangeOperationsService(db, access, new OperationControlService(db), nodes);
    await system(async () => {
      await db.platformRole.create({ data: { id: role, key: role, name: '编排委派', description: '', permissions: { create: permissions.filter(key => key !== release).map(permission => ({ permission })) } } });
      await db.userRoleAssignment.create({ data: { id: grant, roleId: role, userId: actor.adminUser.id, scopeType: 'workspace', scopeId: scope.cloudWorkspaceId } });
      await db.rangeInstance.create({ data: { id: target, name: '编排测试', status: 'running', instanceMode: 'range', cloudWorkspaceId: scope.cloudWorkspaceId,
        ownerUserId: owner, creatorUserId: owner, expiresAt: at(35), resourceSummary: { mode: 'opentofu', executionContext: context, hostIds: { host } },
        runtimeTopologyGraph: { nodes: [{ kind: 'ecs', id: 'host', label: '应用' }] } } });
      await db.provisionJob.create({ data: { id: source, rangeInstanceId: target, cloudWorkspaceId: scope.cloudWorkspaceId, jobType: 'create', triggeredBy: owner, startedAt: at(-5), finishedAt: at(-4), status: 'succeeded' } });
    });
    const observed = await run(() => operations.inspectNodes(actor, target));
    expect(observed.nodes).toEqual([expect.objectContaining({ id: 'host', canStop: true })]);
    expect(JSON.stringify(observed)).not.toContain('192.0.2.5');
    const command = { action: 'stop', expectedVersion: observed.version, requestId: randomUUID() };
    await expect(run(() => operations.controlNode(actor, target, 'absent', command))).rejects.toMatchObject({ status: 404 });
    await expect(run(() => operations.controlNode(actor, target, 'host', command))).resolves.toMatchObject({ status: 'accepted' });
    await run(() => operations.controlNode(actor, target, 'host', command)); expect(send).toHaveBeenCalledTimes(1);
    await expect(run(() => operations.release(actor, target))).rejects.toMatchObject({ status: 403 });
    await system(() => db.platformRolePermission.create({ data: { roleId: role, permission: release } }));
    await expect(run(() => operations.release(actor, target))).rejects.toThrow('原创建回执');
    await system(() => db.provisionJobStepLog.create({ data: { cloudWorkspaceId: scope.cloudWorkspaceId, jobId: source, stepName: 'range_resource_creation_receipt', status: 'succeeded',
      message: JSON.stringify({ version: 1, cloudProvider: scope.provider, cloudWorkspaceId: scope.cloudWorkspaceId, rangeInstanceId: target, sourceJobId: source, ownerUserId: owner, executionContext: context,
        resources: [{ type: 'ecs', providerResourceType: 'alicloud_instance', address: 'module.range.alicloud_instance.hosts["host"]', id: host, logicalKey: 'host', action: 'create' }] }) } }));
    const receipt = await run(() => operations.release(actor, target)).catch(error => error.getResponse());
    expect(receipt).toMatchObject({ code: 'CONFIRMATION_REQUIRED', summary: { hostCount: 1, resourceCount: 1, source: 'private' } });
    const confirmed = { ...actor, headers: { ...actor.headers, 'x-confirmation-id': receipt.confirmationId, 'x-idempotency-key': receipt.idempotencyKey } };
    await run(() => operations.release(confirmed, target)); await run(() => operations.release(confirmed, target));
    expect(await system(() => db.provisionJob.count({ where: { rangeInstanceId: target, jobType: 'destroy', triggeredBy: actor.adminUser.id } }))).toBe(1);
    await system(() => db.userRoleAssignment.update({ where: { id: grant }, data: { status: 'revoked' } }));
    await expect(run(() => operations.release(confirmed, target))).rejects.toMatchObject({ status: 403 });
  });

  it('summarizes both instance modes within the requested authorized task', async () => {
    expect(await service.taskSummary(request('teacher'), id('task-a'), id('class-a'))).toEqual({ single: { current: 1, history: 0 }, range: { current: 0, history: 0 } });
    expect(await service.taskSummary(request('teacher'), id('task-b'), id('class-b'))).toEqual({ single: { current: 0, history: 0 }, range: { current: 0, history: 0 } });
  });

  it('exports a filtered task roster across pages without sensitive fields or access to another class', async () => {
    const query = { classId: id('class-a'), taskId: id('task-a'), search: '导出夹具', view: 'history' };
    const ids = Array.from({ length: 251 }, (_, n) => id(`export-${n}`));
    await runInSystemCloudWorkspaceScope(async () => {
      const original = await db.rangeInstance.findUniqueOrThrow({ where: { id: id('a') },
        select: { cloudWorkspaceId: true, cloudProvider: true, instanceMode: true, teachingAttemptId: true,
          teachingPaperItemId: true, creatorUserId: true, ownerUserId: true } });
      await db.rangeInstance.createMany({ data: ids.map((value, index) => ({ ...original, id: value,
        name: ` =导出夹具 ${index}`, status: 'destroyed', runtimeCredentials: { example: 'must-not-export' } })) });
    });
    try {
      const csv = await service.exportTaskList(request('teacher'), 'single', query);
      const lines = csv.split('\r\n');
      expect(lines).toHaveLength(ids.length + 1);
      expect(new Set(lines.slice(1)).size).toBe(ids.length);
      expect(lines[1]).toMatch(/^"' =导出夹具 /);
      expect(csv).not.toMatch(/must-not-export|runtimeCredentials|密码/);
      const current = await service.exportTaskList(request('teacher'), 'single', { ...query, view: 'current' });
      expect(current.split('\r\n')).toHaveLength(1);
      await expect(service.exportTaskList(request('other-teacher'), 'single', query)).rejects.toMatchObject({ status: 404 });
      await expect(service.exportTaskList(request('learner'), 'single', query)).rejects.toMatchObject({ status: 403 });
    } finally {
      await runInSystemCloudWorkspaceScope(() => db.rangeInstance.deleteMany({ where: { id: { in: ids } } }));
    }
  });

  it('exports only the task’s deployed hosts for its current teacher, preserving exact passwords and auditing only scope and count', async () => {
    const query = { classId: id('class-a'), taskId: id('task-a') };
    const scoped = <T>(work: () => Promise<T>) => runInSystemCloudWorkspaceScope(work);
    const where = { id: id('a') };
    const binding = { classId: query.classId, userId: id('teacher') };
    const fixture = '=example-only+"123"';
    const learnerGrant = { id: id('grant-learner') };
    const original = await scoped(() => db.rangeInstance.findUniqueOrThrow({ where, select: { runtimeCredentials: true, expiresAt: true } }));
    await scoped(() => db.rangeInstance.update({ where, data: { expiresAt: at(30), runtimeCredentials: {
      main: { username: 'fixture-login', password: fixture }, absent: { username: 'unused', password: 'unbound-fixture' },
    } } }));
    try {
      const workbook = await service.exportTaskCredentials(request('teacher'), 'single', query);
      expect(workbook.subarray(0, 2).toString()).toBe('PK');
      expect(workbook.toString()).toContain(fixture);
      expect(workbook.toString()).not.toMatch(/unbound-fixture|private-ssh|<f>/);
      const audit = await scoped(() => db.platformAuditEvent.findFirstOrThrow({ where: {
        action: 'teaching_instance_credentials_export', targetId: query.taskId, actorUserId: binding.userId,
      } }));
      expect(audit.changes).toEqual({ classId: query.classId, mode: 'single', count: 1 });
      await scoped(() => db.userRoleAssignment.update({ where: learnerGrant, data: { status: 'revoked' } }));
      try {
        await expect(service.exportTaskList(request('teacher'), 'single', query)).resolves.toContain('教学实例a');
        await expect(service.exportTaskCredentials(request('teacher'), 'single', query)).rejects.toMatchObject({
          status: 409, response: { message: '当前筛选范围内暂无可导出的靶机凭据。' },
        });
        expect(await scoped(() => db.platformAuditEvent.count({ where: {
          action: audit.action, targetId: query.taskId, actorUserId: binding.userId,
        } }))).toBe(1);
      } finally {
        await scoped(() => db.userRoleAssignment.update({ where: learnerGrant, data: { status: 'active' } }));
      }
      expect(await service.exportTaskCredentials(request('teacher'), 'single', query)).toEqual(workbook);
      await expect(service.exportTaskCredentials(request('other-teacher'), 'single', query)).rejects.toMatchObject({ status: 404 });
      await expect(service.exportTaskCredentials(request('learner'), 'single', query)).rejects.toMatchObject({ status: 403 });
      await expect(service.exportTaskCredentials(request('teacher'), 'single', { ...query, view: 'history' })).rejects.toMatchObject({ status: 400 });
      await scoped(() => db.classTeacher.delete({ where: { classId_userId: binding } }));
      await expect(service.exportTaskCredentials(request('teacher'), 'single', query)).rejects.toMatchObject({ status: 404 });
      // The same co-teacher has directory access at the workspace level and sensitive access only in class C.
      // Neither a valid task in A nor a cached directory grant may widen that class-specific permission.
      const collaboratorId = id('collaborator');
      await scoped(async () => {
        for (const [suffix, permissions, scopeType, scopeId] of [
          ['reader', ['module.teaching.access', 'teaching.instance.read'], 'workspace', id('workspace')],
          ['exporter', ['teaching.instance.export_credentials'], 'class', id('class-c')],
        ] as const) {
          const roleId = id(`export-${suffix}`);
          await db.platformRole.create({ data: { id: roleId, key: roleId, name: roleId, description: '',
            permissions: { create: permissions.map(permission => ({ permission })) } } });
          await db.userRoleAssignment.create({ data: { id: roleId, roleId, userId: collaboratorId, scopeType, scopeId } });
        }
        await db.userRoleAssignment.updateMany({ where: { userId: collaboratorId, roleId: 'role-teacher' }, data: { status: 'revoked' } });
      });
      await expect(service.exportTaskList(request('collaborator'), 'single', query)).resolves.toContain('教学实例a');
      await expect(service.exportTaskCredentials(request('collaborator'), 'single', query)).rejects.toMatchObject({ status: 404 });
    } finally {
      await scoped(async () => {
        await db.classTeacher.upsert({ where: { classId_userId: binding }, create: binding, update: {} });
        await db.rangeInstance.update({ where, data: { runtimeCredentials: original.runtimeCredentials ?? Prisma.DbNull, expiresAt: original.expiresAt } });
        await db.userRoleAssignment.updateMany({ where: { userId: id('collaborator'), roleId: 'role-teacher' }, data: { status: 'active' } });
        const roleIds = [id('export-reader'), id('export-exporter')];
        await db.userRoleAssignment.deleteMany({ where: { roleId: { in: roleIds } } });
        await db.platformRolePermission.deleteMany({ where: { roleId: { in: roleIds } } });
        await db.platformRole.deleteMany({ where: { id: { in: roleIds } } });
      });
    }
  });

  it('records the original failed job observation and rechecks the delegated grant after the cloud read', async () => {
    const actor = request('collaborator');
    const permissions = ['module.range.access', 'range.instance.read', 'range.instance.read_all', 'range.job.read', 'range.instance.lifecycle_verify_all'];
    Object.assign(actor.adminUser, { rbacMode: 'enforce', permissions });
    const scope = { cloudWorkspaceId: id('workspace'), provider: 'alibaba_cloud' as const, accountUid: id('account'), actorUserId: actor.adminUser.id };
    const jobId = id('create-a'), grant = id('lifecycle-grant');
    const original = await runInSystemCloudWorkspaceScope(() => db.rangeInstance.findUniqueOrThrow({ where: { id: id('a') } }));
    const changed = await runInSystemCloudWorkspaceScope(async () => {
      const role = await db.platformRole.create({ data: { id: id('lifecycle-role'), key: id('lifecycle-role'), name: '原作业核验', description: '', permissions: { create: permissions.map(permission => ({ permission })) } } });
      await db.userRoleAssignment.create({ data: { id: grant, userId: actor.adminUser.id, roleId: role.id, scopeType: 'workspace', scopeId: scope.cloudWorkspaceId } });
      await db.provisionJob.update({ where: { id: jobId }, data: { status: 'failed' } });
      return db.rangeInstance.update({ where: { id: original.id }, data: { lastJobId: jobId, status: 'create_failed' } });
    });
    const snapshot = { regionId: 'cn-hangzhou', matchedInstances: [{ instanceId: 'i-fixture-a', ownerUserId: id('learner') }] };
    const observe = jest.fn(async () => snapshot);
    const check = (job: string) => runInCloudWorkspace(scope, () => service.workspaceLifecycleVerify(actor, original.id, job, changed.updatedAt.toISOString(), observe));
    try {
      await expect(check(id('create-b'))).rejects.toThrow();
      expect(observe).not.toHaveBeenCalled();
      await expect(check(jobId)).resolves.toMatchObject({ jobId, state: 'matched' });
      observe.mockImplementationOnce(async () => {
        await runInSystemCloudWorkspaceScope(() => db.userRoleAssignment.update({ where: { id: grant }, data: { status: 'revoked' } }));
        return snapshot;
      });
      await expect(check(jobId)).rejects.toThrow();
      await runInSystemCloudWorkspaceScope(async () => {
        expect(await db.provisionJobStepLog.count({ where: { jobId, stepName: 'workspace_lifecycle_source_observation' } })).toBe(1);
        expect((await db.provisionJob.findUniqueOrThrow({ where: { id: jobId } })).status).toBe('failed');
      });
    } finally {
      await runInSystemCloudWorkspaceScope(async () => {
        await db.userRoleAssignment.update({ where: { id: grant }, data: { status: 'revoked' } });
        await db.provisionJob.update({ where: { id: jobId }, data: { status: 'succeeded' } });
        await db.rangeInstance.update({ where: { id: original.id }, data: { lastJobId: original.lastJobId, status: original.status } });
      });
    }
  });

  it('lists only the linked class, source and mode; projection never includes access credentials', async () => {
    const rows = await service.list(request('teacher'), 'single', { search: '重名学员' });
    expect(rows.items.map((r) => r.id)).toEqual([id('a')]);
    expect(rows.items[0].ip).toBe('192.0.2.4');
    expect(JSON.stringify(rows)).not.toMatch(/private-ssh|not-for-teaching|runtimeCredentials/);
    expect((await service.list(request('teacher'), 'single', { classId: id('class-b') })).total).toBe(0);
    expect(
      (await service.list(request('collaborator'), 'range', { taskId: id('task-c') })).items.map((r) => r.id),
    ).toEqual([id('c')]);
    await expect(service.list(request('learner'), 'single', {})).rejects.toMatchObject({ status: 403 });
  });
  it('filters authorized teaching instances before counting and paging, using the displayed power and lifecycle states', async () => {
    const teacher = request('teacher');
    const change = (status: RangeInstanceStatus, powerControl: Prisma.InputJsonObject | typeof Prisma.DbNull = Prisma.DbNull) =>
      runInSystemCloudWorkspaceScope(() => db.rangeInstance.update({ where: { id: id('a') }, data: { status, powerControl } }));
    const check = async (status: string, total: number, view = 'current') => {
      const found = await service.list(teacher, 'single', { status, view, pageSize: '1' });
      expect(found.total).toBe(total);
      expect(found.items.map(row => row.id)).toEqual(total ? [id('a')] : []);
    };
    try {
      await check('running', 1);
      await change('running', { state: 'running' });
      await check('running', 1);
      await change('running', { state: 'economical_stopped' });
      await check('running', 0);
      await check('stopped', 1);
      await change('running', { state: 'economical_stopped', phase: 'starting' });
      await check('stopped', 0);
      await check('power_transition', 1);
      await change('running', { state: 'unknown' });
      await check('power_review', 1);
      await change('pending_create');
      await check('opening', 1);
      await change('destroy_failed');
      await check('failed', 1);
      await change('pending_destroy');
      await check('releasing', 1);
      await check('releasing', 0, 'history');
      expect((await service.list(teacher, 'range', { status: 'running' })).items.map(row => row.id)).toEqual([id('c')]);
      expect(() => service.list(teacher, 'single', { status: 'constructor' })).toThrow('实例状态筛选无效');
    } finally {
      await change('running');
    }
  });
  it('shows only verified teaching node fields and a scoped page of original jobs', async () => {
    const rangeId = id('c'), teacher = request('teacher');
    const jobIds = Array.from({ length: 9 }, (_, index) => id(`activity-${index}`));
    const write = (data: Prisma.RangeInstanceUpdateInput) => runInSystemCloudWorkspaceScope(() => db.rangeInstance.update({ where: { id: rangeId }, data }));
    const graph = { nodes: [
        { id: 'gateway', kind: 'ecs', label: '演练入口', password: 'must-not-appear', initScript: 'must-not-appear',
          nics: [{ id: 'nic-1', switchId: 'switch', privateIp: '192.0.2.5', token: 'must-not-appear' }],
          dns: { nicIds: ['nic-1'], servers: ['192.0.2.53'] } },
        { id: 'worker', kind: 'ecs', label: '任务节点' },
        { id: 'switch', kind: 'switch', label: '交换机' },
      ], edges: [{ id: 'sw-gw', fromNodeId: 'switch', toNodeId: 'gateway' }] };
    const policy = deployedDnsPolicy({ runtimeTopologyGraph: graph }, 'gateway');
    await write({
      runtimeTopologyGraph: graph, draftTopologyGraph: { nodes: [{ id: 'draft-must-not-appear' }] },
      resourceSummary: { mode: 'opentofu', hostIds: { gateway: 'i-fixture-one', worker: 'i-fixture-two' }, dnsVerification: {
        gateway: { status: 'failed', instanceId: 'i-fixture-one', policyHash: policy.policyHash, claimId: 'must-not-appear',
          actual: [{ nicId: 'nic-1', privateIp: '192.0.2.5', servers: ['192.0.2.54'] }] },
      } },
      powerControl: { version: 1, state: 'running', hosts: {
        gateway: { instanceId: 'i-fixture-one', status: 'Running', publicIp: '192.0.2.101' },
        worker: { instanceId: 'i-wrong-owner', status: 'Running', publicIp: '192.0.2.102' },
      } },
    });
    await runInSystemCloudWorkspaceScope(() => db.provisionJob.createMany({ data: jobIds.map((jobId, index) => ({
      id: jobId, cloudWorkspaceId: id('workspace'), rangeInstanceId: rangeId, triggeredBy: id('learner'),
      jobType: 'update', status: 'succeeded', createdAt: at(-20 + index), errorSummary: 'must-not-appear',
    })) }));
    try {
      const page = await service.activity(teacher, 'range', rangeId);
      expect(page.nodes).toEqual([
        { id: 'gateway', label: '演练入口', state: 'running', ip: '192.0.2.101' },
        { id: 'worker', label: '任务节点', state: null, ip: null },
      ]);
      expect(page.jobs).toMatchObject({ total: 9, page: 1, pageSize: 8 });
      expect(page.jobs.items.map(job => job.id)).toEqual([...jobIds.slice(1)].reverse());
      expect(JSON.stringify(page)).not.toMatch(/must-not-appear|i-fixture-one|192\.0\.2\.102/);
      const topology = await service.topology(teacher, rangeId);
      expect(topology.graph.edges).toEqual([{ id: 'sw-gw', fromNodeId: 'switch', toNodeId: 'gateway', relationType: 'manual' }]);
      expect(topology.dns).toEqual([expect.objectContaining({ nic: 'nic-1', expected: ['192.0.2.53'], actual: ['192.0.2.54'], status: 'different' })]);
      expect(JSON.stringify(topology)).not.toMatch(/must-not-appear|i-fixture|password|initScript/);
      await expect(service.topology(request('other-teacher'), rangeId)).rejects.toMatchObject({ status: 404 });
      await expect(service.topology(request('learner'), rangeId)).rejects.toMatchObject({ status: 403 });
      expect((await service.activity(teacher, 'range', rangeId, '2')).jobs.items.map(job => job.id)).toEqual([jobIds[0]]);
      await expect(service.activity(teacher, 'single', rangeId)).rejects.toMatchObject({ status: 404 });
      await expect(service.activity(request('other-teacher'), 'range', rangeId)).rejects.toMatchObject({ status: 404 });
      await expect(service.activity(request('learner'), 'range', rangeId)).rejects.toMatchObject({ status: 403 });
      expect((await service.activity(teacher, 'single', id('a'))).nodes).toEqual([]);
      await write({ status: 'destroyed', resourceSummary: Prisma.DbNull });
      expect((await service.topology(teacher, rangeId)).dns[0]).toMatchObject({ actual: null, status: 'unverified' });
      expect((await service.activity(teacher, 'range', rangeId)).nodes.map(node => node.state)).toEqual(['destroyed', 'destroyed']);
    } finally {
      await write({ status: 'running', runtimeTopologyGraph: Prisma.DbNull, draftTopologyGraph: Prisma.DbNull, resourceSummary: Prisma.DbNull, powerControl: Prisma.DbNull });
      await runInSystemCloudWorkspaceScope(() => db.provisionJob.deleteMany({ where: { id: { in: jobIds } } }));
    }
  });
  it('lets managers maintain a frozen hidden node and shares pending-work protection on visible nodes with the learner', async () => {
    const teacher = request('teacher'), learner = request('learner');
    const rangeId = id('c'), classId = id('class-c'), nodeId = 'training-node', hostId = 'i-fixture-training-node';
    const workspace = { cloudWorkspaceId: id('workspace'), cloudAccountContextId: id('origin-context'),
      provider: 'alibaba_cloud' as const, cloudAccountUid: id('account'), regionId: 'cn-hangzhou', zoneId: 'cn-hangzhou-i' };
    const template = { id: id('node-template'), cloudWorkspaceId: workspace.cloudWorkspaceId, version: 'v1',
      modulePathOrRef: 'isolation-only', outputSchema: {}, variableSchema: {} };
    const versionId = id('node-template-version');
    const imageSource = { ...workspace, assetId: id('node-image'), name: '隔离镜像', sourceSnapshotId: id('node-snapshot'),
      imageId: 'fixture-image', sourceScope: 'public' };
    const snapshot = { ...workspace, templateId: template.id, versionId, name: '节点运维演练', versionFingerprint: 'a'.repeat(64),
      nodes: [{ key: nodeId, name: '测试节点', imageSource }, { key: 'internal', name: '内部节点', imageSource }] };
    const scoped = <T>(run: () => Promise<T>) => runInSystemCloudWorkspaceScope(run);
    const original = await scoped(() => db.theoryAssessmentTask.findUniqueOrThrow({ where: { id: id('task-c') }, select: { questions: true } }));
    await moveLearner('learner', 'class-c');
    await scoped(async () => {
      await db.rangeTemplate.create({ data: { ...template, name: snapshot.name, slug: template.id, ownerUserId: teacher.adminUser.id } });
      await db.rangeTemplateVersion.create({ data: { ...template, id: versionId, templateId: template.id, status: 'published' } });
      await db.theoryAssessmentTask.update({ where: { id: id('task-c') }, data: { questions: [
        { id: id('item'), type: 'practical', templateSource: snapshot, visibleNodes: [{ key: nodeId, ports: [] }] },
      ] } });
      await db.rangeInstance.update({ where: { id: rangeId }, data: { templateId: template.id, sourceTemplateVersionId: versionId,
        resourceSummary: { mode: 'opentofu', executionContext: workspace, hostIds: { [nodeId]: hostId, internal: 'i-fixture-internal' } } } });
    });
    const classTeacher = { classId, userId: teacher.adminUser.id };
    let dropped = false, revokeInPrepare = false, stopped = false;
    const dispatch = jest.fn(async (action: string) => {
      if (dropped) throw new Error('fixture receipt lost');
      stopped = action === 'stop';
      return { status: 'accepted', action, response: { RequestId: 'fixture-node' } };
    });
    const actions = {
      readTeachingRangeNodes: async () => ({ facts: new Map([[nodeId, { state: stopped ? 'stopped' : 'running', ip: stopped ? null : '192.0.2.42' }],
        ['internal', { state: 'running', ip: null }]]) }),
      prepareTeachingRangeNodePower: async (_row: unknown, _key: string, action: string) => {
        if (revokeInPrepare) await scoped(() => db.classTeacher.delete({ where: { classId_userId: classTeacher } }));
        return () => dispatch(action);
      },
    };
    const nodePower = new LearnerRangeNodePowerService(db, actions as never, new TeachingClassService(db, new PlatformAccessService(db)));
    const controller = new TeachingInstancesController(service, {} as never, nodePower);
    const command = (action: string, expectedVersion: string) => ({ action, expectedVersion, requestId: randomUUID() });
    const change = (body: ReturnType<typeof command>) => controller.changeNodePower(teacher, rangeId, nodeId, body);
    try {
      let before = await controller.inspectNodes(teacher, rangeId);
      const delegate = request('collaborator');
      const rights = ['module.range.access', 'range.orchestration.read', 'range.orchestration.read_all', 'range.orchestration.control', 'range.orchestration.class_node_power_all'];
      Object.assign(delegate.adminUser, { rbacMode: 'enforce', permissions: rights });
      const role = id('class-range-nodes-role');
      await scoped(async () => {
        await db.platformRole.create({ data: { id: role, key: role, name: '班级题面节点协管', description: '', permissions: { create: rights.map(permission => ({ permission })) } } });
        await db.userRoleAssignment.create({ data: { id: id('class-range-nodes-grant'), userId: delegate.adminUser.id, roleId: role, scopeType: 'workspace', scopeId: workspace.cloudWorkspaceId } });
      });
      const delegated = new WorkspaceRangeOperationsService(db, new PlatformAccessService(db), new OperationControlService(db), nodePower);
      const delegatedRun = <T>(work: () => Promise<T>) => runInCloudWorkspace({ ...workspace, accountUid: workspace.cloudAccountUid, actorUserId: delegate.adminUser.id }, work);
      expect((await delegatedRun(() => delegated.inspectNodes(delegate, rangeId))).nodes.map(node => node.id)).toEqual([nodeId, 'internal']);
      const learnerTarget = { id: rangeId, attemptId: id('attempt-c'), paperItemId: id('item') };
      expect((await nodePower.inspect(learner, learnerTarget)).nodes.map(node => node.id)).toEqual([nodeId]);
      await expect(nodePower.send(learner, { ...learnerTarget, nodeId: 'internal' }, command('reboot', before.version))).rejects.toMatchObject({ status: 404 });
      await expect(controller.changeNodePower(teacher, rangeId, 'internal', command('reboot', before.version))).resolves.toMatchObject({ status: 'accepted' });
      before = await controller.inspectNodes(teacher, rangeId);
      await expect(delegatedRun(() => delegated.controlNode(delegate, rangeId, 'internal', command('reboot', before.version)))).resolves.toMatchObject({ status: 'accepted' });
      before = await controller.inspectNodes(teacher, rangeId);
      expect(dispatch.mock.calls).toEqual([['reboot'], ['reboot']]);
      dispatch.mockClear();
      await expect(delegatedRun(() => delegated.controlNode(delegate, rangeId, 'hidden', { action: 'reboot', requestId: randomUUID(), expectedVersion: before.version }))).rejects.toMatchObject({ status: 404 });
      await expect(delegatedRun(() => delegated.release(delegate, rangeId))).rejects.toMatchObject({ status: 403 });
      expect(before.nodes).toEqual([expect.objectContaining({ id: nodeId, canStop: true, canStart: false, canReboot: true, ip: '192.0.2.42' }),
        expect.objectContaining({ id: 'internal', canReboot: true })]);
      await expect(controller.inspectNodes(request('other-teacher'), rangeId)).rejects.toMatchObject({ status: 404 });
      await expect(controller.inspectNodes(learner, rangeId)).rejects.toMatchObject({ status: 403 });
      await expect(change(command('stop', at(-5).toISOString()))).rejects.toMatchObject({ status: 409 });
      const stop = command('stop', before.version);
      const accepted = await change(stop);
      expect(accepted).toMatchObject({ requestId: stop.requestId, action: 'stop', status: 'accepted', nextVersion: expect.any(String) });
      expect(await change(stop)).toEqual(accepted);
      expect(dispatch.mock.calls).toEqual([['stop']]);
      const stoppedNode = await controller.inspectNodes(teacher, rangeId);
      expect(stoppedNode.version).toBe(accepted.nextVersion);
      expect(stoppedNode.nodes[0]).toMatchObject({ canStart: true, canStop: false });

      revokeInPrepare = true;
      const blocked = command('start', stoppedNode.version);
      expect(await change(blocked)).toMatchObject({ status: 'rejected' });
      expect(dispatch).toHaveBeenCalledTimes(1);
      await expect(controller.nodePowerStatus(teacher, rangeId, nodeId, stop.requestId)).rejects.toMatchObject({ status: 404 });
      await scoped(() => db.classTeacher.create({ data: classTeacher }));
      revokeInPrepare = false;
      dropped = true;
      const uncertain = command('start', stoppedNode.version);
      expect(await change(uncertain)).toMatchObject({ status: 'needs_review' });
      expect(await controller.nodePowerStatus(teacher, rangeId, nodeId, uncertain.requestId)).toMatchObject({ status: 'needs_review' });
      expect((await controller.inspectNodes(teacher, rangeId)).nodes[0]).toMatchObject({
        canStart: false, operation: { requestId: uncertain.requestId, action: 'start', status: 'needs_review' },
      });
      await expect(nodePower.send(learner, { id: rangeId, nodeId, attemptId: id('attempt-c'), paperItemId: id('item') },
        command('start', stoppedNode.version))).rejects.toMatchObject({ status: 409 });
      expect(dispatch.mock.calls).toEqual([['stop'], ['start']]);
    } finally {
      await scoped(async () => {
        await db.userRoleAssignment.deleteMany({ where: { id: id('class-range-nodes-grant') } });
        await db.platformRole.deleteMany({ where: { id: id('class-range-nodes-role') } });
        await db.classTeacher.upsert({ where: { classId_userId: classTeacher }, create: classTeacher, update: {} });
        await db.rangeInstance.update({ where: { id: rangeId }, data: { templateId: null, sourceTemplateVersionId: null, resourceSummary: Prisma.DbNull } });
        await db.theoryAssessmentTask.update({ where: { id: id('task-c') }, data: { questions: original.questions as Prisma.InputJsonValue } });
        await db.idempotentOperation.deleteMany({ where: { toolName: 'teaching_range_node_power', result: { path: ['instanceId'], equals: rangeId } } });
        await db.rangeTemplate.delete({ where: { id: template.id } });
      });
      await moveLearner('learner', 'class-a');
    }
  });
  it('delegates verified reboot in one workspace, shares class receipts and rechecks a revoked grant before dispatch', async () => {
    const actor = request('collaborator');
    const permissions = ['module.range.access', ...WORKSPACE_SINGLE_REBOOT_PERMISSIONS];
    Object.assign(actor.adminUser, { rbacMode: 'enforce', isPlatformManager: false, permissions });
    const scope = { cloudWorkspaceId: id('workspace'), provider: 'alibaba_cloud' as const, accountUid: id('account'), actorUserId: actor.adminUser.id };
    const run = <T>(fn: () => Promise<T>) => runInCloudWorkspace(scope, fn);
    const actions = new RangeInstanceNodeActionsService(db, {} as never, {} as never);
    const single = new SingleInstancesService(db, {} as never, {} as never, {} as never, {} as never, actions, service);
    const controller = new SingleInstancesController(single, new OperationControlService(db), {} as never);
    const privateId = id('delegated-private'), ownerUserId = id('other-learner'), sourceId = id('create-delegated-private');
    const hostId = 'i-fixture-delegated-private';
    const origin = { cloudAccountContextId: id('origin-context'), cloudAccountUid: id('account'), regionId: 'cn-hangzhou', zoneId: 'cn-hangzhou-h' };
    expect(PRESET_ROLES.range_author.permissions).not.toContain('range.instance.reboot_all');
    await runInSystemCloudWorkspaceScope(async () => {
      await db.platformRole.create({ data: { id: id('reboot-role'), key: id('reboot-role'), name: '实例重启验证', description: '隔离回归',
        permissions: { create: permissions.map(permission => ({ permission })) } } });
      await db.userRoleAssignment.create({ data: { id: id('reboot-grant'), userId: actor.adminUser.id, roleId: id('reboot-role'),
        scopeType: 'workspace', scopeId: scope.cloudWorkspaceId } });
      await db.rangeInstance.create({ data: { id: privateId, name: '委派单机', status: 'running', instanceMode: 'single',
        cloudWorkspaceId: scope.cloudWorkspaceId, ownerUserId, creatorUserId: ownerUserId, expiresAt: at(30),
        singleInstanceConfig: { ...origin, hostKey: 'main', nativeCreateJobId: sourceId },
        resourceSummary: { mode: 'ecs-native', hostIds: { main: hostId } }, runtimeCredentials: { password: 'private-fixture' } } });
      await db.provisionJob.create({ data: { id: sourceId, rangeInstanceId: privateId, jobType: 'create', triggeredBy: ownerUserId,
        cloudWorkspaceId: scope.cloudWorkspaceId, startedAt: at(-3), finishedAt: at(-2), status: 'succeeded' } });
      await db.provisionJobStepLog.create({ data: { jobId: sourceId, cloudWorkspaceId: scope.cloudWorkspaceId,
        stepName: 'single_instance_creation_receipt', status: 'succeeded', message: JSON.stringify({
          version: 1, cloudProvider: scope.provider, cloudWorkspaceId: scope.cloudWorkspaceId, rangeInstanceId: privateId, sourceJobId: sourceId,
          ownerUserId, executionContext: { provider: scope.provider, ...origin }, resources: { hostIds: { main: hostId } },
        }) } });
    });
    const grantStatus = (status: 'active' | 'revoked') => runInSystemCloudWorkspaceScope(() => db.userRoleAssignment.update({
      where: { id: id('reboot-grant') }, data: { status },
    }));
    let revokeDuringDescribe = false;
    const sent: string[] = [];
    const cloud = jest.spyOn(globalThis, 'fetch').mockImplementation(async input => {
      const url = new URL(String(input));
      const action = url.searchParams.get('Action');
      if (action === 'DescribeInstances') {
        if (revokeDuringDescribe) await grantStatus('revoked');
        const [host] = JSON.parse(url.searchParams.get('InstanceIds')!);
        const record = host === hostId ? cloudHost('delegated-private', privateId) : cloudHost('a');
        return Response.json({ Instances: { Instance: [record] } });
      }
      expect(action).toBe('RebootInstance');
      sent.push(url.searchParams.get('InstanceId')!);
      return Response.json({ RequestId: 'test-provider-receipt' });
    });
    const read = (use = actor) => run(() => single.list(use.adminUser, 'active', 'all'));
    try {
      const rows = (await read()).standaloneInstances;
      const privateRow = rows.find(row => row.id === privateId)!;
      const classRow = rows.find(row => row.id === id('a'))!;
      expect(privateRow).toMatchObject({ readOnly: true, runtimeCredentials: null, workspaceReboot: { canReboot: true } });
      expect(classRow.workspaceReboot?.canReboot).toBe(true);
      const command = { expectedVersion: privateRow.workspaceReboot!.version, requestId: randomUUID() };
      const reader = { ...actor, adminUser: { ...actor.adminUser, permissions: permissions.filter(p => p !== 'range.instance.reboot_all') } };
      expect((await read(reader)).standaloneInstances.find(row => row.id === privateId)?.workspaceReboot).toBeUndefined();
      await expect(run(async () => controller.workspaceReboot(reader, privateId, command))).rejects.toMatchObject({ status: 403 });
      await expect(runInCloudWorkspace({ ...scope, cloudWorkspaceId: id('other-space') }, async () =>
        controller.workspaceReboot(actor, privateId, command))).rejects.toMatchObject({ status: 403 });
      await expect(run(() => controller.workspaceReboot(actor, id('c'), command))).rejects.toMatchObject({ status: 404 });
      await expect(run(() => controller.workspaceReboot(actor, privateId, { ...command, expectedVersion: at(-10).toISOString() }))).rejects.toMatchObject({ status: 409 });
      await expect(run(() => single.runAction(privateId, 'reboot', actor.adminUser, {}))).rejects.toMatchObject({ status: 403 });
      expect(cloud).not.toHaveBeenCalled();

      const accepted = { requestId: command.requestId, status: 'accepted' };
      expect(await run(() => controller.workspaceReboot(actor, privateId, command))).toEqual(accepted);
      expect(await run(() => controller.workspaceReboot(actor, privateId, command))).toEqual(accepted);
      expect(await run(() => controller.workspaceRebootStatus(actor, privateId, command.requestId))).toEqual(accepted);
      const classCommand = { expectedVersion: classRow.workspaceReboot!.version, requestId: randomUUID() };
      expect(await run(() => controller.workspaceReboot(actor, classRow.id, classCommand))).toMatchObject({ status: 'accepted' });
      expect(await service.rebootStatus(request('teacher'), classRow.id, classCommand.requestId)).toMatchObject({ status: 'accepted' });
      expect(sent).toEqual([hostId, 'i-fixture-a']);

      const mcpRequest = (headers: AuthenticatedPlatformRequest['headers'] = {}): AuthenticatedPlatformRequest => ({
        ...actor, headers: { ...actor.headers, ...headers },
        authContext: { ...actor.authContext, source: 'mcp', oauthClientId: 'mcp-test' },
      });
      const mcpReboot = (request: AuthenticatedPlatformRequest) => run(async () => controller.runAction(request, privateId, 'reboot', {}));
      const confirmation = async () => {
        const result = await mcpReboot(mcpRequest()).catch(error => error.getResponse());
        expect(result).toMatchObject({ code: 'CONFIRMATION_REQUIRED', summary: { targetName: '委派单机', action: 'reboot' } });
        return mcpRequest({ 'x-confirmation-id': result.confirmationId, 'x-idempotency-key': result.idempotencyKey });
      };
      const stale = await confirmation();
      expect(sent).toHaveLength(2);
      await runInSystemCloudWorkspaceScope(() => db.rangeInstance.update({ where: { id: privateId }, data: { updatedAt: at(1) } }));
      await expect(mcpReboot(stale)).rejects.toMatchObject({ status: 409 });
      const confirmed = await confirmation();
      const rebooted = await mcpReboot(confirmed);
      expect(rebooted).toMatchObject({ requestId: expect.any(String), status: 'accepted' });
      const replayed = await mcpReboot(confirmed);
      expect(replayed).toMatchObject({ status: 'succeeded', result: { status: 'accepted' } });
      expect(sent).toEqual([hostId, 'i-fixture-a', hostId]);

      const [latest] = (await read()).standaloneInstances.filter(row => row.id === privateId);
      revokeDuringDescribe = true;
      expect(await run(() => controller.workspaceReboot(actor, privateId, { expectedVersion: latest.workspaceReboot!.version,
        requestId: randomUUID() }))).toMatchObject({ status: 'rejected' });
      expect(sent).toHaveLength(3);
      await expect(run(() => controller.workspaceRebootStatus(actor, privateId, command.requestId))).rejects.toMatchObject({ status: 403 });
      await expect(mcpReboot(confirmed)).rejects.toMatchObject({ status: 403 });
      await runInSystemCloudWorkspaceScope(async () => {
        const row = await db.rangeInstance.findUniqueOrThrow({ where: { id: privateId } });
        expect(row.ownerUserId).toBe(ownerUserId);
        const events = await db.operationAuditEvent.findMany({ where: { requestId: command.requestId }, orderBy: { createdAt: 'asc' } });
        expect(events.map(event => [event.actorUserId, event.targetId, event.phase])).toEqual([
          [actor.adminUser.id, privateId, 'requested'], [actor.adminUser.id, privateId, 'succeeded'],
        ]);
      });
    } finally {
      cloud.mockRestore();
      await grantStatus('revoked');
      await runInSystemCloudWorkspaceScope(() => db.rangeInstance.delete({ where: { id: privateId } }));
    }
  });
  it('keeps delegated single-instance power and release on the original resource and rechecks current authorization', async () => {
    const actor = request('collaborator');
    const permissions = [...new Set(['module.range.access', ...WORKSPACE_SINGLE_POWER_PERMISSIONS,
      ...WORKSPACE_SINGLE_POWER_VERIFY_PERMISSIONS, ...WORKSPACE_SINGLE_RELEASE_PERMISSIONS])];
    Object.assign(actor.adminUser, { rbacMode: 'enforce', isPlatformManager: false, permissions });
    const scope = { cloudWorkspaceId: id('workspace'), provider: 'alibaba_cloud' as const, accountUid: id('account'), actorUserId: actor.adminUser.id };
    const run = <T>(fn: () => Promise<T>) => runInCloudWorkspace(scope, fn);
    const key = 'delegated-power-private';
    const privateId = id(key), ownerUserId = id('other-learner'), sourceId = id('create-' + key);
    const privateHost = 'i-fixture-' + key, classHost = 'i-fixture-a';
    const adminTx = new AdminTransactionsService(db);
    const origin = { cloudAccountContextId: id('origin-context'), cloudAccountUid: id('account'), regionId: 'cn-hangzhou', zoneId: 'cn-hangzhou-h' };
    const grant = id('power-delegation-grant');
    const setGrant = (status: 'active' | 'revoked') => runInSystemCloudWorkspaceScope(() =>
      db.userRoleAssignment.update({ where: { id: grant }, data: { status } }));
    expect(PRESET_ROLES.range_author.permissions).not.toContain('range.instance.power_all');
    expect(PRESET_ROLES.range_author.permissions).not.toContain('range.instance.power_verify_all');
    expect(PRESET_ROLES.range_author.permissions).not.toContain('range.instance.destroy_all');
    const initial = await runInSystemCloudWorkspaceScope(async () => {
      await db.platformRole.create({ data: { id: id('power-delegation-role'), key: id('power-delegation-role'), name: '实例电源验证', description: '隔离回归',
        permissions: { create: permissions.map(permission => ({ permission })) } } });
      await db.userRoleAssignment.create({ data: { id: grant, userId: actor.adminUser.id, roleId: id('power-delegation-role'),
        scopeType: 'workspace', scopeId: scope.cloudWorkspaceId } });
      const row = await db.rangeInstance.create({ data: {
        id: privateId, name: '委派电源单机', status: 'running', instanceMode: 'single', cloudWorkspaceId: scope.cloudWorkspaceId,
        ownerUserId, creatorUserId: ownerUserId, expiresAt: at(30), singleInstanceConfig: { ...origin, hostKey: 'main', nativeCreateJobId: sourceId },
        resourceSummary: { mode: 'ecs-native', hostIds: { main: privateHost } }, runtimeCredentials: { password: 'private-fixture' },
      } });
      await db.provisionJob.create({ data: { id: sourceId, rangeInstanceId: privateId, jobType: 'create', triggeredBy: ownerUserId,
        cloudWorkspaceId: scope.cloudWorkspaceId, startedAt: at(-3), finishedAt: at(-2), status: 'succeeded' } });
      await db.provisionJobStepLog.create({ data: { jobId: sourceId, cloudWorkspaceId: scope.cloudWorkspaceId,
        stepName: 'single_instance_creation_receipt', status: 'succeeded', message: JSON.stringify({
          version: 1, cloudProvider: scope.provider, cloudWorkspaceId: scope.cloudWorkspaceId, rangeInstanceId: privateId, sourceJobId: sourceId,
          ownerUserId, executionContext: { provider: scope.provider, ...origin }, resources: { hostIds: { main: privateHost } },
        }) } });
      return row;
    });
    const stopped = new Set<string>();
    let revokeOnDiskRead = false;
    const cloud = {
      verifyAccount: jest.fn(), assertEconomicalSupported: jest.fn(),
      host: async (_account: unknown, hostId: string) => ({
        ...cloudHost(hostId === privateHost ? key : 'a'),
        Status: stopped.has(hostId) ? 'Stopped' : 'Running', StoppedMode: stopped.has(hostId) ? 'StopCharging' : null,
      }),
      tags: (host: ReturnType<typeof cloudHost>) => Object.fromEntries(host.Tags.Tag.map(tag => [tag.TagKey, tag.TagValue])),
      disks: async (_account: unknown, hostId: string) => {
        if (revokeOnDiskRead) { revokeOnDiskRead = false; await setGrant('revoked'); }
        return [{ DiskId: 'disk-' + hostId, InstanceId: hostId, Type: 'system' }];
      },
      networkDigest: () => 'private-network',
      runningReady: (host: { Status: string }) => host.Status === 'Running',
      fact: (host: { InstanceId: string; Status: string; StoppedMode: string | null }) => ({
        instanceId: host.InstanceId, status: host.Status, stoppedMode: host.StoppedMode, publicIp: null, checkedAt: at(0).toISOString(),
      }),
      stopEconomical: jest.fn(async (_account: unknown, hostId: string) => { stopped.add(hostId); return { requestId: 'stop-receipt' }; }),
      start: jest.fn(async (_account: unknown, hostId: string) => { stopped.delete(hostId); return { requestId: 'start-receipt' }; }),
    };
    const settings = { getAccountContextById: async (accountId: string) => ({
      provider: 'alibaba_cloud', accountUidResolved: true, cloudAccountContextId: accountId,
      accountUid: scope.accountUid, defaultRegion: origin.regionId,
    }) };
    const power = new InstancePowerService(db, settings as never, cloud as never, service, adminTx);
    const nodeActions = new RangeInstanceNodeActionsService(db, {} as never, {} as never);
    const single = new SingleInstancesService(db, {} as never, {} as never, {} as never, {} as never, nodeActions, service);
    const controller = new SingleInstancesController(single, new OperationControlService(db, adminTx), {} as never, power);
    const row = (rowId: string) => run(async () => (await single.list(actor.adminUser, 'active', 'all')).standaloneInstances.find(item => item.id === rowId)!);
    const execute = (jobId: string) => run(async () => {
      const job = await adminTx.claimProvisionJob(jobId, new Date());
      expect(job).toMatchObject({ triggeredBy: actor.adminUser.id, topologySnapshot: { powerPlan: { workspaceDelegated: true } } });
      try { return await power.execute(job!, async () => undefined, job?.topologySnapshot?.powerObserveOnly === true); }
      catch (error) { await power.fail(job!, error, async () => undefined); throw error; }
    });
    const command = (action: 'economical_stop' | 'resume', version: string) =>
      ({ action, expectedVersion: version, requestId: randomUUID() });
    try {
      const readOnly = { ...actor, adminUser: { ...actor.adminUser, permissions: permissions.filter(key => key !== 'range.instance.power_all') } };
      const stop = command('economical_stop', (await row(privateId)).workspacePower!.version);
      await expect(run(async () => controller.workspacePower(readOnly, privateId, stop))).rejects.toMatchObject({ status: 403 });
      await expect(runInCloudWorkspace({ ...scope, cloudWorkspaceId: id('different-space') }, async () =>
        controller.workspacePower(actor, privateId, stop))).rejects.toMatchObject({ status: 403 });
      await expect(run(() => controller.workspacePower(actor, privateId, { ...stop, expectedVersion: at(-10).toISOString() }))).rejects.toMatchObject({ status: 409 });
      expect(await row(privateId)).toMatchObject({ readOnly: true, runtimeCredentials: null, workspacePower: { action: 'economical_stop' } });
      const accepted = await run(() => controller.workspacePower(actor, privateId, stop));
      expect(await run(() => controller.workspacePower(actor, privateId, stop))).toEqual(accepted);
      expect((await row(privateId)).workspacePower?.operation).toEqual(accepted);
      expect(await execute(accepted.jobId)).toMatchObject({ failed: false });
      expect(await run(() => controller.workspacePowerStatus(actor, privateId, stop.requestId))).toMatchObject({ status: 'succeeded' });
      expect(cloud.stopEconomical).toHaveBeenCalledWith(expect.anything(), privateHost);
      const halted = await row(privateId);
      expect(halted.powerControl).toEqual({ version: 1, state: 'economical_stopped', phase: undefined });
      expect(halted.workspacePower?.action).toBe('resume');
      const resumed = await run(() => controller.workspacePower(actor, privateId, command('resume', halted.workspacePower!.version)));
      await expect(run(() => controller.workspaceRelease(actor, privateId, { expectedVersion: halted.workspacePower!.version, requestId: randomUUID() })))
        .rejects.toMatchObject({ status: 409 });
      expect(await execute(resumed.jobId)).toMatchObject({ failed: false });
      expect(cloud.start).toHaveBeenCalledWith(expect.anything(), privateHost);
      expect(await run(() => db.rangeInstance.findUnique({ where: { id: privateId } }))).toMatchObject({ expiresAt: initial.expiresAt, ownerUserId, creatorUserId: ownerUserId });

      const classRow = await row(id('a'));
      const classPower = await run(() => controller.workspacePower(actor, classRow.id, command('economical_stop', classRow.workspacePower!.version)));
      revokeOnDiskRead = true;
      await expect(execute(classPower.jobId)).rejects.toMatchObject({ status: 403 });
      expect(cloud.stopEconomical).toHaveBeenCalledTimes(1);
      expect(stopped.has(classHost)).toBe(false);
      await expect(run(() => controller.workspacePowerStatus(actor, classRow.id, classPower.requestId))).rejects.toMatchObject({ status: 403 });

      await setGrant('active');
      const review = (await row(classRow.id)).workspacePowerReview!;
      expect(review.jobId).toBe(classPower.jobId);
      const cannotVerify = { ...actor, adminUser: { ...actor.adminUser, permissions: permissions.filter(key => key !== 'range.instance.power_verify_all') } };
      const verify = (request = actor, jobId = review.jobId) => run(async () =>
        controller.workspacePowerVerify(request, classRow.id, jobId, { expectedVersion: review.version }));
      await expect(verify(cannotVerify)).rejects.toMatchObject({ status: 403 });
      await expect(verify(actor, accepted.jobId)).rejects.toMatchObject({ status: 404 });
      expect(await verify()).toEqual({ status: 'accepted', jobId: classPower.jobId, observeOnly: true });
      expect(await verify()).toEqual({ status: 'processing', jobId: classPower.jobId });
      expect(await execute(classPower.jobId)).toMatchObject({ failed: true });
      expect(cloud.stopEconomical).toHaveBeenCalledTimes(1);

      const releasable = await row(privateId);
      expect(releasable.workspaceRelease?.canRelease).toBe(true);
      const release = { expectedVersion: releasable.workspaceRelease!.version, requestId: randomUUID() };
      const controlOnly = { ...actor, adminUser: { ...actor.adminUser, permissions: permissions.filter(key => key !== 'range.instance.destroy_all') } };
      await expect(run(async () => controller.workspaceRelease(controlOnly, privateId, release))).rejects.toMatchObject({ status: 403 });
      await expect(run(() => controller.workspaceRelease(actor, privateId, { ...release, expectedVersion: at(-10).toISOString() })))
        .rejects.toMatchObject({ status: 409 });
      const receipt = await run(() => controller.workspaceRelease(actor, privateId, release));
      expect(receipt).toMatchObject({ requestId: release.requestId, status: 'pending_destroy' });
      expect(await run(() => controller.workspaceRelease(actor, privateId, release))).toEqual(receipt);
      expect((await row(privateId)).workspaceRelease).toMatchObject({ canRelease: false, operation: receipt });
      await runInSystemCloudWorkspaceScope(async () => {
        const jobs = await db.provisionJob.findMany({ where: { rangeInstanceId: privateId, jobType: 'destroy' } });
        expect(jobs).toHaveLength(1);
        expect(jobs[0]).toMatchObject({ id: receipt.jobId, triggeredBy: actor.adminUser.id });
        await db.rangeInstance.update({ where: { id: privateId }, data: { status: 'destroyed' } });
      });
      expect(await run(() => controller.workspaceReleaseStatus(actor, privateId, release.requestId))).toMatchObject({ status: 'needs_review' });
      await runInSystemCloudWorkspaceScope(() => db.provisionJob.update({ where: { id: receipt.jobId }, data: { status: 'succeeded' } }));
      expect(await run(() => controller.workspaceReleaseStatus(actor, privateId, release.requestId))).toMatchObject({ status: 'destroyed' });

      const mcp = { ...actor, authContext: { ...actor.authContext, source: 'mcp' as const, oauthClientId: 'mcp-test' } };
      const destroy = (request: AuthenticatedPlatformRequest = mcp) => run(async () => controller.destroy(request, classRow.id, {}));
      const confirmation = await destroy().catch(error => error.getResponse());
      expect(confirmation).toMatchObject({ code: 'CONFIRMATION_REQUIRED', summary: { action: 'destroy', destructive: true } });
      const confirmed = { ...mcp, headers: { ...mcp.headers, 'x-confirmation-id': confirmation.confirmationId,
        'x-idempotency-key': confirmation.idempotencyKey } };
      const classRelease = await destroy(confirmed) as { jobId: string; requestId: string };
      expect(classRelease).toMatchObject({ singleInstanceId: classRow.id, requestId: expect.any(String), status: 'pending_destroy' });
      expect(await destroy(confirmed)).toMatchObject({ result: { jobId: classRelease.jobId } });
      expect(await run(() => controller.workspaceReleaseStatus(mcp, classRow.id, classRelease.requestId)))
        .toMatchObject({ jobId: classRelease.jobId, status: 'pending_destroy' });
      await setGrant('revoked');
      await expect(destroy(confirmed)).rejects.toMatchObject({ status: 403 });
    } finally {
      await setGrant('revoked');
      await runInSystemCloudWorkspaceScope(() => db.$transaction(async tx => {
        const jobs = await tx.provisionJob.findMany({ where: { rangeInstanceId: id('a'), triggeredBy: actor.adminUser.id, jobType: { in: ['economical_stop', 'destroy'] } } });
        if (jobs.length) {
          await tx.rangeInstance.update({ where: { id: id('a') }, data: { status: 'running', powerControl: Prisma.DbNull, lastJobId: null } });
          await tx.provisionJob.deleteMany({ where: { id: { in: jobs.map(job => job.id) } } });
        }
        await tx.rangeInstance.delete({ where: { id: privateId } });
      }));
    }
  });
  it('filters the original single and range lists by verified source and lifecycle within their existing access scope', async () => {
    const adminTx = new AdminTransactionsService(db);
    const actions = new RangeInstanceNodeActionsService(db, {} as never, {} as never);
    const single = new SingleInstancesService(db, {} as never, {} as never, {} as never, {} as never, actions);
    const range = new RangeInstancesService(db, {} as never, {} as never, {} as never, {} as never);
    const singles = new SingleInstancesController(single, {} as never, {} as never);
    const ranges = new RangesController(range, {} as never, {} as never);
    const jobs = new ProvisionJobsService(db);
    const scope = { cloudWorkspaceId: id('workspace'), provider: 'alibaba_cloud' as const, accountUid: id('account') };
    const manager = request('teacher');
    Object.assign(manager.adminUser, { rbacMode: 'enforce', isPlatformManager: true });
    const creator = request('learner');
    Object.assign(creator.adminUser, { rbacMode: 'enforce', isPlatformManager: false,
      permissions: ['module.range.access', 'range.instance.read', 'range.orchestration.read', 'range.credentials.read', 'range.orchestration.control'] });
    const observer = request('collaborator');
    const observerGrantPermissions = ['module.range.access', 'range.instance.read', 'range.orchestration.read',
      'range.instance.read_all', 'range.job.read', 'range.credentials.read', 'range.instance.control',
      'range.instance.destroy', 'range.orchestration.control', 'range.orchestration.destroy'];
    expect(PRESET_ROLES.range_author.permissions).not.toContain('range.instance.read_all');
    expect(PRESET_ROLES.range_author.permissions).not.toContain('range.orchestration.read_all');
    const modes = ['single', 'range'] as const;
    await runInSystemCloudWorkspaceScope(async () => {
      await db.platformRole.create({ data: {
        id: id('observer-role'), key: id('observer-role'), name: '本空间单机只读观察', description: '隔离测试授权',
        permissions: { create: observerGrantPermissions.map(permission => ({ permission })) },
      } });
      await db.userRoleAssignment.create({ data: {
        id: id('observer-grant'), userId: observer.adminUser.id, roleId: id('observer-role'),
        scopeType: 'workspace', scopeId: scope.cloudWorkspaceId, status: 'active',
      } });
      await db.rangeTemplate.create({ data: { id: id('class-range-template'), cloudWorkspaceId: scope.cloudWorkspaceId,
        name: '原编排来源', slug: id('class-range-template'), version: 'v1', modulePathOrRef: 'fixture', variableSchema: {}, outputSchema: {} } });
      const batch = await db.singleInstanceBatch.create({ data: {
        id: id('mixed-batch'), cloudWorkspaceId: scope.cloudWorkspaceId, name: '混合批次', platformImageAssetId: 'fixture',
        imageId: 'fixture', imageDisplayName: 'fixture', cpu: 2, memory: 4, systemDiskSize: 40, quantity: 2, ownerUserId: creator.adminUser.id,
      } });
      for (const [mode, key] of [['single', 'a'], ['range', 'c']] as const) {
        const original = await db.rangeInstance.findUniqueOrThrow({ where: { id: id(key) }, select: { name: true } });
        const originalJob = mode === 'single' ? await db.provisionJob.findUniqueOrThrow({ where: { id: id(`create-${key}`) } })
          : await db.provisionJob.create({ data: { id: id(`create-${key}`), rangeInstanceId: id(key),
            cloudWorkspaceId: scope.cloudWorkspaceId, jobType: 'create', status: 'succeeded', triggeredBy: creator.adminUser.id } });
        await db.rangeInstance.update({ where: { id: id(key) }, data: { lastJobId: originalJob.id,
          ...(mode === 'range' ? { templateId: id('class-range-template'), templateNameSnapshot: '原编排来源',
            accessEntry: { publicIp: '203.0.113.19', privateIp: '192.0.2.19', ssh: 'internal-fixture' }, errorSummary: '内部作业信息' } : {}),
        } });
        await db.rangeInstance.create({ data: { id: id(`same-name-${mode}`), name: original.name,
          status: 'running', cloudWorkspaceId: scope.cloudWorkspaceId, ownerUserId: creator.adminUser.id, instanceMode: mode,
          ...(mode === 'single' ? { singleInstanceBatchId: batch.id } : {}),
        } });
        await db.rangeInstance.create({ data: { id: id(`history-${mode}`), name: original.name,
          status: 'destroyed', cloudWorkspaceId: scope.cloudWorkspaceId, instanceMode: mode,
          ownerUserId: creator.adminUser.id, creatorUserId: creator.adminUser.id,
          teachingAttemptId: id(`attempt-${key}`), teachingPaperItemId: id('item'),
          ...(mode === 'single' ? { singleInstanceBatchId: batch.id } : {}),
        } });
        await db.provisionJob.create({ data: { id: id(`archived-job-${mode}`), rangeInstanceId: id(`history-${mode}`),
          cloudWorkspaceId: scope.cloudWorkspaceId, jobType: 'destroy', status: 'succeeded', triggeredBy: manager.adminUser.id,
          topologySnapshot: { operation: 'destroy', fixture: 'private snapshot' } } });
      }
    });
    const access = new PlatformAccessService(db);
    const observerGrants = await access.grants(observer.adminUser.id);
    Object.assign(observer.adminUser, { rbacMode: 'enforce', isPlatformManager: false,
      permissions: (Object.keys(PERMISSIONS) as PermissionKey[]).filter(permission =>
        hasPermission(observerGrants, observer.adminUser.id, permission, { type: 'workspace', id: scope.cloudWorkspaceId })) });
    const listed = async (mode: (typeof modes)[number], actor: AuthenticatedPlatformRequest, view: 'active' | 'history', owner: 'all' | 'mine', source: string, timeline?: string) => {
      if (mode === 'range') return ranges.list(actor, view, owner, undefined, undefined, source, timeline);
      const result = await singles.list(actor, view, owner, undefined, undefined, source, timeline);
      return [...result.standaloneInstances, ...result.batches.flatMap(batch => batch.instances)];
    };
    await runInCloudWorkspace(scope, async () => {
      for (const [mode, key] of [['single', 'a'], ['range', 'c']] as const) {
        const current = await listed(mode, manager, 'active', 'all', 'class');
        const original = current.find(row => row.id === id(key));
        expect(original).toMatchObject({ id: id(key), name: '教学实例' + key, source: 'class', teachingContext: {
          className: '教学班' + key, taskName: '资料整理' + key, username: '重名学员', questionName: '隔离资料整理',
        } });
        expect(original?.lastJobId).toBe(id(`create-${key}`));
        expect(original?.lastJobId).toBe((await db.rangeInstance.findUnique({ where: { id: id(key) } }))?.lastJobId);
        expect(await listed(mode, manager, 'history', 'all', 'class')).toEqual([
          expect.objectContaining({ id: id(`history-${mode}`), source: 'class' }),
        ]);
        const reader = { ...manager, adminUser: { ...manager.adminUser, permissions: ['range.job.read'] } };
        const withTimeline = await listed(mode, reader, 'history', 'all', 'class', 'true');
        expect(withTimeline).toMatchObject([{ id: id(`history-${mode}`), historyJobs: [{ id: id(`archived-job-${mode}`), status: 'succeeded' }] }]);
        expect(withTimeline[0].historyJobs?.[0]).not.toHaveProperty('topologySnapshot');
        expect(await listed(mode, manager, 'history', 'all', 'class', 'true')).toMatchObject([{ historyJobs: [] }]);
        const privateRows = await listed(mode, manager, 'active', 'all', 'private');
        expect(privateRows).toContainEqual(expect.objectContaining({ id: id(`same-name-${mode}`), name: original?.name,
          source: 'private', teachingContext: null }));
        const mine = await listed(mode, creator, 'active', 'mine', 'class');
        expect(mine).toEqual([expect.objectContaining({ id: id(key), teachingContext: null })]);
        if (mode === 'range') {
          expect(mine[0]).toMatchObject({ name: original?.name, status: 'running', source: 'class', readOnly: true,
            templateId: null, templateNameSnapshot: null, lastJobId: null, powerControl: null, dnatPublicIp: null, errorSummary: null, launchBatch: null });
          expect(mine[0]).not.toHaveProperty('accessEntry');
          expect(mine[0]).not.toHaveProperty('runtimeCredentials');
        }
        await expect(listed(mode, creator, 'active', 'all', 'class')).rejects.toMatchObject({ status: 403 });
        await expect(listed(mode, manager, 'active', 'all', 'unexpected')).rejects.toMatchObject({ status: 400 });
      }
      const privateSingles = await singles.list(manager, 'active', 'all', undefined, undefined, 'private');
      expect(privateSingles.batches).toEqual([]);
      expect(privateSingles.standaloneInstances.some(row => row.id === id('same-name-single'))).toBe(true);
      const mixed = await singles.list(manager, 'active', 'all', undefined, undefined, 'all');
      expect(mixed.batches.find(entry => entry.batch.id === id('mixed-batch'))).toMatchObject({
        instances: [expect.objectContaining({ id: id('same-name-single') })],
      });
      expect(mixed.batches.find(entry => entry.batch.id === id('mixed-batch'))?.batch).not.toHaveProperty('instances');
      expect(await single.getById(id('a'), manager.adminUser)).toMatchObject({ teachingContext: { taskName: '资料整理a' } });
      expect(await range.getById(id('c'), manager.adminUser)).toMatchObject({ teachingContext: { taskName: '资料整理c' } });
      await expect(range.getById(id('c'), creator.adminUser)).rejects.toMatchObject({ status: 403 });
      await expect(range.getAccessById(id('c'), creator.adminUser)).rejects.toMatchObject({ status: 403 });
      await expect(actions.run(id('c'), 'main', 'reboot', {}, creator.adminUser)).rejects.toMatchObject({ status: 403 });
      await expect(range.getById(id('c'), { ...creator.adminUser, id: id('other-learner') })).rejects.toMatchObject({ status: 403 });
      expect(await listed('single', observer, 'active', 'all', 'class')).toContainEqual(expect.objectContaining({
        id: id('a'), readOnly: true, teachingContext: expect.objectContaining({ username: '重名学员' }),
        runtimeCredentials: null, accessEntry: null,
      }));
      await expect(listed('range', observer, 'active', 'all', 'class')).rejects.toMatchObject({ status: 403 });
      await expect(range.getById(id('c'), observer.adminUser)).rejects.toMatchObject({ status: 403 });
      const observed = await single.getById(id('a'), observer.adminUser);
      expect(observed).toMatchObject({ id: id('a'), lastJobId: id('create-a'), readOnly: true, resourceSummary: null });
      expect(JSON.stringify(observed)).not.toMatch(/private-ssh|not-for-teaching|fixture-secret/);
      await expect(single.getAccessById(id('a'), observer.adminUser)).rejects.toMatchObject({ status: 403 });
      await expect(single.runAction(id('a'), 'open-vnc', observer.adminUser, {})).rejects.toMatchObject({ status: 403 });
      await expect(single.destroy(id('a'), observer.adminUser)).rejects.toMatchObject({ status: 403 });
      expect(await jobs.getById(id('create-a'), observer.adminUser, true, true)).toMatchObject({
        id: id('create-a'), rangeInstanceId: id('a'), status: 'succeeded', topologySnapshot: null, errorSummary: null,
      });
      expect((await jobs.listSteps(id('create-a'), observer.adminUser))[0]).not.toHaveProperty('message');
      await expect(jobs.getById(id('create-c'), observer.adminUser)).rejects.toMatchObject({ status: 403 });
      const rangeObserver = { ...observer.adminUser, permissions: [...observer.adminUser.permissions!, 'range.orchestration.read_all'] };
      const observedRange = await range.getById(id('c'), rangeObserver);
      expect(observedRange).toMatchObject({ id: id('c'), lastJobId: id('create-c'), readOnly: true, teachingContext: { taskName: '资料整理c' } });
      expect(observedRange).not.toHaveProperty('runtimeTopologyGraph');
      await expect(range.getAccessById(id('c'), rangeObserver)).rejects.toMatchObject({ status: 403 });
      await expect(range.triggerDestroy(id('c'), rangeObserver)).rejects.toMatchObject({ status: 403 });

      await expect(actions.runSingleInstanceAction(id('a'), 'pack-image', {}, { id: manager.adminUser.id, role: 'admin' })).rejects.toMatchObject({ status: 403 });
      await expect(actions.run(id('c'), 'main', 'pack-image', {}, { id: manager.adminUser.id, role: 'admin' })).rejects.toMatchObject({ status: 403 });
      await expect(range.saveAsNewTemplate(id('c'), { name: '另存', expectedDraftRevision: 1 }, manager.adminUser, randomUUID()))
        .rejects.toMatchObject({ status: 403 });
      const expiry = new InstanceExpiryService(db, new InstancePowerService(db, {} as never, {} as never), {} as never, {} as never);
      await expect(expiry.preview({ kind: 'single', id: id('a') }, { id: manager.adminUser.id, role: 'admin' }, at(120).toISOString()))
        .rejects.toMatchObject({ status: 403 });
    });
    await runInCloudWorkspace({ ...scope, cloudWorkspaceId: id('other-workspace') }, async () => {
      expect(await listed('single', manager, 'active', 'all', 'class')).toEqual([]);
      expect(await listed('range', manager, 'active', 'all', 'class')).toEqual([]);
      await expect(listed('single', observer, 'active', 'all', 'class')).rejects.toMatchObject({ status: 403 });
    });
  });
  it('keeps legacy resources private and rejects mismatched learner provenance', async () => {
    await expect(
      runInSystemCloudWorkspaceScope(() =>
        db.rangeInstance.update({
          where: { id: id('private') },
          data: { teachingAttemptId: id('attempt-a'), teachingPaperItemId: id('item') },
        }),
      ),
    ).rejects.toThrow(/teaching origin/);
    await expect(
      runInSystemCloudWorkspaceScope(() =>
        db.rangeInstance.create({
          data: {
            name: 'mismatch',
            ownerUserId: id('other-learner'),
            creatorUserId: id('other-learner'),
            cloudWorkspaceId: id('workspace'),
            teachingAttemptId: id('attempt-a'),
            teachingPaperItemId: id('item'),
          },
        }),
      ),
    ).rejects.toThrow(/Teaching origin/);
  });
  it('keeps the learner’s own assessment environment after transfer and closes the former practice environment', async () => {
    const learner = request('learner'), practiceLearner = request('other-learner');
    const assessment = { attemptId: id('attempt-a'), paperItemId: id('item') };
    const practice = { ...assessment, attemptId: id('attempt-b') };
    const practiceAttempt = await runInSystemCloudWorkspaceScope(() =>
      db.theoryAssessmentAttempt.findUniqueOrThrow({ where: { id: practice.attemptId } }));
    expect((await service.learnerInstances(practiceLearner, practice)).items).toMatchObject([{ id: id('b'), action: 'economical_stop' }]);
    await moveLearner('learner', 'class-c');
    await moveLearner('other-learner', 'class-c');
    try {
      expect((await service.learnerInstances(learner, assessment)).items).toMatchObject([{ id: id('a'), action: 'economical_stop' }]);
      await expect(service.learnerInstances(practiceLearner, assessment)).rejects.toMatchObject({ status: 404 });
      await expect(service.learnerInstances(practiceLearner, practice)).rejects.toMatchObject({ status: 404 });
      const original = (await service.list(request('teacher'), 'single', { taskId: id('task-a') })).items;
      expect(original).toMatchObject([{ id: id('a'), classId: id('class-a'), powerAction: null, canReboot: false }]);
      expect((await service.list(request('teacher'), 'single', { classId: id('class-c') })).items).toEqual([]);
      await expect(service.previewRangePower(request('teacher').adminUser, id('a'), id('workspace'), 'economical_stop'))
        .rejects.toMatchObject({ status: 409 });
    } finally {
      await moveLearner('learner', 'class-a');
      await moveLearner('other-learner', 'class-b');
      await runInSystemCloudWorkspaceScope(() => db.theoryAssessmentAttempt.update({ where: { id: practice.attemptId },
        data: { deadline: practiceAttempt.deadline, endReason: practiceAttempt.endReason } }));
    }
  });

  it('honors the shorter class deadline and keeps it frozen after extension', async () => {
    const learner = request('learner'), target = { attemptId: id('attempt-a'), paperItemId: id('item') };
    const readAttempt = () => runInSystemCloudWorkspaceScope(() => db.theoryAssessmentAttempt.findUniqueOrThrow({ where: { id: target.attemptId } }));
    const originalDeadline = (await readAttempt()).deadline;
    const originalClass = await runInSystemCloudWorkspaceScope(() =>
      db.teachingClass.findUniqueOrThrow({ where: { id: id('class-c') } }));
    const classDeadline = (expiresAt: Date | null) => runInSystemCloudWorkspaceScope(() =>
      db.teachingClass.update({ where: { id: id('class-c') }, data: { expiresAt } }));
    const short = at(10);
    await classDeadline(short);
    await moveLearner('learner', 'class-c');
    try {
      expect((await readAttempt()).deadline).toEqual(short);
      expect((await service.learnerInstances(learner, target)).items).toMatchObject([{ id: id('a'), action: 'economical_stop' }]);
      const closed = at(-1);
      await classDeadline(closed);
      await expect(service.learnerInstances(learner, target)).rejects.toMatchObject({ status: 403 });
      await classDeadline(at(200));
      expect((await readAttempt()).deadline).toEqual(closed);
      const power = { validateAction: jest.fn(), prepareTeachingSingle: jest.fn() } as unknown as InstancePowerService;
      const route = new LearnerInstancesController(service, power);
      await expect(route.changePower(learner, { ...target, id: id('a') }, {
        action: 'economical_stop', expectedVersion: at(0).toISOString(), requestId: randomUUID(),
      })).rejects.toMatchObject({ status: 404 });
      expect(power.prepareTeachingSingle).not.toHaveBeenCalled();
    } finally {
      await moveLearner('learner', 'class-a');
      await classDeadline(originalClass.expiresAt);
      await runInSystemCloudWorkspaceScope(() => db.theoryAssessmentAttempt.update({ where: { id: target.attemptId },
        data: { deadline: originalDeadline } }));
    }
  });

  it('stops and restores only the original single host, with a final teaching authorization check before dispatch', async () => {
    const adminTx = new AdminTransactionsService(db);
    const scope = { cloudWorkspaceId: id('workspace'), provider: 'alibaba_cloud' as const, accountUid: id('account') };
    const stopping = jest.fn(async () => {
      stopped = true;
      return { requestId: 'stop-receipt' };
    });
    const starting = jest.fn(async () => {
      stopped = false;
      return { requestId: 'start-receipt' };
    });
    let stopped = false;
    let closeOnDiskRead = false;
    const cloud = {
      verifyAccount: jest.fn(), assertEconomicalSupported: jest.fn(),
      host: jest.fn(async () => ({ ...cloudHost('a'), Status: stopped ? 'Stopped' : 'Running', StoppedMode: stopped ? 'StopCharging' : null })),
      tags: (host: ReturnType<typeof cloudHost>) => Object.fromEntries(host.Tags.Tag.map(tag => [tag.TagKey, tag.TagValue])),
      disks: jest.fn(async () => {
        if (closeOnDiskRead) {
          closeOnDiskRead = false;
          await runInSystemCloudWorkspaceScope(() => db.theoryAssessmentAttempt.update({ where: { id: id('attempt-a') }, data: { deadline: at(-1) } }));
        }
        return [{ DiskId: 'd-fixture', InstanceId: 'i-fixture-a', Type: 'system' }];
      }),
      runningReady: (host: { Status: string }) => host.Status === 'Running',
      networkDigest: () => 'original-private-network',
      fact: (host: { InstanceId: string; Status: string; StoppedMode: string | null }) => ({
        instanceId: host.InstanceId, status: host.Status, stoppedMode: host.StoppedMode, publicIp: stopped ? null : '192.0.2.5', checkedAt: at(0).toISOString(),
      }),
      stopEconomical: stopping, start: starting,
    };
    const config = { getAccountContextById: jest.fn(async (id: string) => ({
      provider: 'alibaba_cloud', accountUidResolved: true, cloudAccountContextId: id,
      accountUid: scope.accountUid, defaultRegion: 'cn-hangzhou',
    })) };
    const power = new InstancePowerService(db, config as never, cloud as never, service, adminTx);
    const owner = request('teacher');
    const manager = { id: id('power-manager'), role: 'admin' as const, rbacMode: 'enforce' as const, isPlatformManager: true };
    await runInSystemCloudWorkspaceScope(async () => {
      await db.platformUser.create({ data: {
        id: manager.id, username: manager.id, loginUsername: manager.id, passwordHash: 'fixture',
        oidcIssuer: issuer, oidcSubject: manager.id, role: 'admin', lifecycleType: 'staff', status: 'active',
      } });
      await db.userRoleAssignment.create({ data: { id: id('power-manager-grant'), userId: manager.id,
        roleId: 'role-platform-admin', scopeType: 'platform', scopeId: '', status: 'active' } });
    });
    const current = () => service.list(owner, 'single', {}).then(result => result.items.find(row => row.id === id('a'))!);
    const initial = await current();
    expect(initial.powerAction).toBe('economical_stop');
    const body = { action: 'economical_stop', expectedVersion: initial.version, requestId: randomUUID() } as const;
    for (const target of ['b', 'private', 'mixed-batch', 'c', 'history-single'])
      await expect(service.power(owner, id(target), body, power)).rejects.toMatchObject({ status: target === 'history-single' ? 409 : 404 });
    await expect(service.power(request('learner'), initial.id, body, power)).rejects.toMatchObject({ status: 403 });
    await expect(service.power(owner, initial.id, { ...body, scheduledAt: at(10) } as never, power)).rejects.toMatchObject({ status: 400 });
    const accepted = await service.power(owner, initial.id, body, power);
    expect(accepted).toMatchObject({ status: 'pending', action: 'economical_stop' });
    expect(await service.power(owner, initial.id, body, power)).toEqual(accepted);
    await expect(service.power(owner, initial.id, { ...body, action: 'resume' }, power)).rejects.toMatchObject({ status: 409 });
    expect(stopping).not.toHaveBeenCalled();
    expect(await service.powerStatus(owner, initial.id, body.requestId)).toEqual(accepted);

    const claim = async (jobId: string, actor = 'teacher') => {
      const job = await adminTx.claimProvisionJob(jobId, new Date());
      if (!job) throw new Error('Original job was not claimed');
      expect(job).toMatchObject({ triggeredBy: id(actor), rangeInstanceId: id('a'),
        topologySnapshot: { powerPlan: { teaching: { attemptId: id('attempt-a'), paperItemId: id('item'), deadline: initial.deadline.toISOString() } } } });
      return job;
    };
    const original = await runInCloudWorkspace(scope, () => db.rangeInstance.findUnique({ where: { id: initial.id } }));
    await runInCloudWorkspace(scope, async () => {
      expect(await power.execute(await claim(accepted.jobId), async () => undefined)).toEqual({ pending: false, failed: false });
    });
    const halted = await current();
    expect(halted).toMatchObject({ powerState: 'economical_stopped', powerAction: 'resume', status: 'running', deadline: initial.deadline });
    expect(await service.powerStatus(owner, initial.id, body.requestId)).toMatchObject({ status: 'succeeded' });
    // Early hand-in closes this learner's environment even while the class exam is still open.
    await runInSystemCloudWorkspaceScope(() => db.theoryAssessmentAttempt.update({ where: { id: id('attempt-a') }, data: { state: 'submitted' } }));
    try {
      expect((await current()).powerAction).toBeNull();
      await expect(service.power(owner, initial.id, { action: 'resume', expectedVersion: halted.version, requestId: randomUUID() }, power)).rejects.toMatchObject({ status: 409 });
      await expect(runInCloudWorkspace(scope, () => power.preview({ kind: 'single', id: initial.id }, 'resume', manager))).rejects.toMatchObject({ status: 409 });
      await expect(runInCloudWorkspace({ ...scope, actorUserId: manager.id }, () => power.preview({ kind: 'single', id: initial.id }, 'economical_stop',
        { ...manager, permissions: WORKSPACE_SINGLE_TIMING_PERMISSIONS.schedule }, at(60_000).toISOString()))).rejects.toMatchObject({ status: 409 });
      expect(starting).not.toHaveBeenCalled();
    } finally {
      await runInSystemCloudWorkspaceScope(() => db.theoryAssessmentAttempt.update({ where: { id: id('attempt-a') }, data: { state: 'in_progress' } }));
    }
    const resumed = await service.power(owner, initial.id, { action: 'resume', expectedVersion: halted.version, requestId: randomUUID() }, power);
    await runInCloudWorkspace(scope, async () => {
      try { expect(await power.execute(await claim(resumed.jobId), async () => undefined)).toMatchObject({ failed: false }); }
      finally { expect(starting).toHaveBeenCalledWith(expect.anything(), 'i-fixture-a'); }
      const instance = await db.rangeInstance.findUnique({ where: { id: initial.id } });
      expect(instance).toMatchObject({ ownerUserId: original?.ownerUserId, creatorUserId: original?.creatorUserId,
        expiresAt: original?.expiresAt, status: 'running', resourceSummary: original?.resourceSummary, powerControl: { state: 'running' } });
      expect((await db.provisionJob.findMany()).filter(job => job.rangeInstanceId === initial.id && job.jobType === 'create')).toHaveLength(1);
    });
    const learner = request('learner');
    learner.headers = {};
    const route = new LearnerInstancesController(service, power);
    const target = { attemptId: id('attempt-a'), paperItemId: id('item') };
    const instance = { ...target, id: initial.id };
    const practice = await route.list(request('other-learner'), { ...target, attemptId: id('attempt-b') });
    expect(practice.items).toEqual([expect.objectContaining({ id: id('b'), action: 'economical_stop' })]);
    const { items: [mine], environment } = await route.list(learner, target);
    expect(mine).toEqual({ id: initial.id, mode: 'single', name: initial.name, version: expect.any(String), state: 'running', action: 'economical_stop', canReboot: true, canRelease: true, entries: [] });
    expect(environment).toMatchObject({ source: 'none', canLaunch: false });
    for (const paperItemId of [id('theory-item'), id('missing')]) {
      await expect(route.list(learner, { ...target, paperItemId })).rejects.toMatchObject({ status: 404 });
    }
    await expect(route.list(request('other-learner'), target)).rejects.toMatchObject({ status: 404 });
    await expect(route.list(learner, { ...target, attemptId: id('attempt-c') })).rejects.toMatchObject({ status: 404 });
    for (const wrong of ['b', 'private', 'mixed-batch', 'c']) {
      await expect(route.changePower(learner, { ...target, id: id(wrong) }, body)).rejects.toMatchObject({ status: 404 });
    }
    let completedRequestId = '';
    await moveLearner('learner', 'class-c');
    try {
      for (const action of ['economical_stop', 'resume'] as const) {
        const [row] = (await route.list(learner, target)).items;
        expect(row.action).toBe(action);
        const command = { action, expectedVersion: row.version, requestId: randomUUID() };
        completedRequestId = command.requestId;
        const receipt = await route.changePower(learner, instance, command);
        expect(receipt).toEqual({ action, requestId: command.requestId, status: 'pending' });
        expect(await route.changePower(learner, instance, command)).toEqual(receipt);
        const internal = await service.powerStatus(learner, row.id, command.requestId, target);
        await runInCloudWorkspace(scope, async () => {
          const job = await claim(internal.jobId, 'learner');
          expect(job.topologySnapshot).toMatchObject({ powerPlan: { teaching: { actor: 'learner', classId: id('class-a') } } });
          expect(await power.execute(job, async () => undefined)).toEqual({ pending: false, failed: false });
        });
        expect(await route.status(learner, { ...instance, requestId: command.requestId })).toEqual({ ...receipt, status: 'succeeded' });
        expect(await route.changePower(learner, instance, command)).toEqual({ ...receipt, status: 'succeeded' });
      }
    } finally {
      await moveLearner('learner', 'class-a');
    }
    expect(stopping).toHaveBeenCalledTimes(2);
    expect(starting).toHaveBeenCalledTimes(2);
    const expireInstance = (expiresAt: Date | null) => runInSystemCloudWorkspaceScope(() =>
      db.rangeInstance.update({ where: { id: initial.id }, data: { expiresAt } }));
    await expireInstance(at(-1));
    try {
      expect((await route.list(learner, target)).items).toEqual([]);
      await expect(route.status(learner, { ...instance, requestId: completedRequestId })).rejects.toMatchObject({ status: 404 });
    } finally { await expireInstance(original?.expiresAt ? new Date(original.expiresAt) : null); }
    const setState = (state: 'in_progress' | 'submitted') => runInSystemCloudWorkspaceScope(() =>
      db.theoryAssessmentAttempt.update({ where: { id: target.attemptId }, data: { state } }));
    const pending = { action: 'economical_stop', expectedVersion: (await current()).version, requestId: randomUUID() };
    await route.changePower(learner, instance, pending);
    const queued = await service.powerStatus(learner, instance.id, pending.requestId, target);
    await setState('submitted');
    try {
      await expect(route.changePower(learner, instance, pending)).rejects.toMatchObject({ status: 404 });
      await expect(route.status(learner, { ...instance, requestId: pending.requestId })).rejects.toMatchObject({ status: 404 });
      await runInCloudWorkspace(scope, async () => {
        const job = await claim(queued.jobId, 'learner');
        await expect(power.execute(job, async () => undefined)).rejects.toThrow();
        await power.fail(job, new Error('POWER_ACTOR_NO_LONGER_AUTHORIZED'), async () => undefined);
      });
      expect(stopping).toHaveBeenCalledTimes(2);
    } finally { await setState('in_progress'); }
    const restarted = await current();
    expect(restarted.powerAction).toBe('economical_stop');
    const originalEntry = { kind: 'single' as const, id: initial.id };
    const late = await runInCloudWorkspace(scope, async () => {
      await expect(power.preview(originalEntry, 'economical_stop', {
        ...manager, id: id('collaborator'), isPlatformManager: false,
      })).rejects.toMatchObject({ status: 403 });
      const immediateOnly = { ...manager, permissions: ['range.instance.read', 'range.instance.read_all', 'range.instance.control'] };
      await expect(runInCloudWorkspace({ ...scope, actorUserId: manager.id },
        () => power.preview(originalEntry, 'economical_stop', immediateOnly, at(12).toISOString()))).rejects.toMatchObject({ status: 403 });
      const preview = await power.preview(originalEntry, 'economical_stop', manager);
      expect(preview.plans[0].teaching?.attemptId).toBe(id('attempt-a'));
      return power.submit(originalEntry, 'economical_stop', manager, preview.planDigest);
    });
    closeOnDiskRead = true;
    await runInCloudWorkspace(scope, async () => {
      const job = await adminTx.claimProvisionJob(late.items[0].jobId!, new Date());
      expect(job).toMatchObject({ triggeredBy: manager.id, rangeInstanceId: initial.id });
      if (!job) throw new Error('Original administrator job was not claimed');
      await expect(power.execute(job, async () => undefined)).rejects.toThrow();
      expect(stopping).toHaveBeenCalledTimes(2);
      await power.fail(job, new Error('POWER_SOURCE_CHANGED_OR_EXPIRED'), async () => undefined);
    });
    expect((await current()).powerAction).toBeNull();
    await runInSystemCloudWorkspaceScope(() => db.theoryAssessmentAttempt.update({
      where: { id: id('attempt-a') }, data: { deadline: initial.deadline },
    }));
  }, 30_000);
  it('reboots only the learner’s proven original host without changing the round or its frozen deadline', async () => {
    const learner = request('learner'), instance = { id: id('a'), attemptId: id('attempt-a'), paperItemId: id('item') };
    const controller = new LearnerInstancesController(service, {} as InstancePowerService);
    const read = () => runInSystemCloudWorkspaceScope(() => db.theoryAssessmentAttempt.findUniqueOrThrow({ where: { id: instance.attemptId },
      select: { number: true, deadline: true, revision: true, answers: true } }));
    const before = await read();
    const [row] = (await controller.list(learner, instance)).items;
    const command = { requestId: randomUUID(), expectedVersion: row.version };
    for (const [actor, target] of [[request('other-learner'), instance], [learner, { ...instance, id: id('private') }],
      [learner, { ...instance, paperItemId: id('theory-item') }]] as const) {
      await expect(controller.reboot(actor, target, command)).rejects.toMatchObject({ status: 404 });
    }
    const sent: string[] = [];
    let cloudRunning = false;
    const cloud = jest.spyOn(globalThis, 'fetch').mockImplementation(async value => {
      const url = new URL(String(value));
      if (url.searchParams.get('Action') === 'DescribeInstances') return Response.json({ Instances: { Instance: [
        { ...cloudHost('a'), Status: cloudRunning ? 'Running' : 'Stopped' },
      ] } });
      expect(url.searchParams.get('Action')).toBe('RebootInstance');
      sent.push(url.searchParams.get('InstanceId')!);
      return Response.json({ RequestId: 'local-cloud-receipt' });
    });
    try {
      expect(await controller.reboot(learner, instance, { ...command, requestId: randomUUID() })).toMatchObject({ status: 'rejected' });
      expect(sent).toHaveLength(0);
      cloudRunning = true;
      const result = { requestId: command.requestId, status: 'accepted' };
      await moveLearner('learner', 'class-c');
      expect(await controller.reboot(learner, instance, command)).toEqual(result);
      expect(await controller.reboot(learner, instance, command)).toEqual(result);
      expect(await controller.rebootStatus(learner, { ...instance, requestId: command.requestId })).toEqual(result);
      expect(sent).toEqual(['i-fixture-a']);
      expect(await read()).toEqual(before);
    } finally { cloud.mockRestore(); await moveLearner('learner', 'class-a'); }
  });
  it('refuses a host absent from the creation receipt and a cloud host belonging to another instance', async () => {
    const rowId = id('a');
    const summary = (hostId: string) => ({ mode: 'ecs-native', hostIds: { main: hostId } });
    const mock = jest.spyOn(globalThis, 'fetch').mockImplementation(async value => {
      expect(new URL(String(value)).searchParams.get('Action')).toBe('DescribeInstances');
      return Response.json({ Instances: { Instance: [cloudHost('a', id('b'))] } });
    });
    try {
      for (const [host, expectedCalls] of [['i-fixture-b', 0], ['i-fixture-a', 1]] as const) {
        const row = await runInSystemCloudWorkspaceScope(() => db.rangeInstance.update({ where: { id: rowId }, data: { resourceSummary: summary(host) } }));
        const requestId = randomUUID();
        expect(await service.reboot(request('teacher'), row.id, row.updatedAt.toISOString(), requestId)).toEqual({ requestId, status: 'rejected' });
        expect(mock).toHaveBeenCalledTimes(expectedCalls);
      }
    } finally { mock.mockRestore(); }
  });
  it('restarts only the original bound single host and durably blocks another dispatch after a lost receipt', async () => {
    const requests: { action: string; host: string }[] = [];
    const mock = jest.spyOn(globalThis, 'fetch').mockImplementation(async value => {
      const url = new URL(String(value));
      expect(url.hostname).toBe('ecs.cn-hangzhou.aliyuncs.com');
      expect(url.searchParams.get('AccessKeyId')).toBe('fixture-key');
      const action = url.searchParams.get('Action')!;
      const host = url.searchParams.get('InstanceId') ?? (JSON.parse(url.searchParams.get('InstanceIds') ?? '[]') as string[])[0];
      requests.push({ action, host });
      if (action === 'DescribeInstances') return Response.json({
        Instances: { Instance: [cloudHost(host.slice('i-fixture-'.length))] },
      });
      expect(action).toBe('RebootInstance');
      if (host === 'i-fixture-b') throw new Error('fixture lost receipt');
      return Response.json({ RequestId: 'private-cloud-request-id', AdditionalResponse: 'private-raw-response' });
    });
    try {
      const [row] = (await service.list(request('teacher'), 'single', {})).items;
      expect(row.canReboot).toBe(true);
      for (const target of ['b', 'private', 'c']) {
        await expect(service.reboot(request('teacher'), id(target), row.version, randomUUID())).rejects.toMatchObject({ status: 404 });
      }
      await expect(service.reboot(request('teacher'), row.id, at(-10).toISOString(), randomUUID())).rejects.toMatchObject({ status: 409 });
      const requestId = randomUUID();
      expect(await service.reboot(request('teacher'), row.id, row.version, requestId)).toEqual({ requestId, status: 'accepted' });
      expect(await service.reboot(request('teacher'), row.id, row.version, requestId)).toEqual({ requestId, status: 'accepted' });
      expect(await service.rebootStatus(request('collaborator'), row.id, requestId)).toEqual({ requestId, status: 'accepted' });
      await expect(service.rebootStatus(request('other-teacher'), row.id, requestId)).rejects.toMatchObject({ status: 404 });
      await expect(service.reboot(request('teacher'), row.id, row.version, randomUUID())).rejects.toMatchObject({ status: 409 });
      const [other] = (await service.list(request('other-teacher'), 'single', {})).items;
      const lost = randomUUID();
      expect(await service.reboot(request('other-teacher'), other.id, other.version, lost)).toEqual({ requestId: lost, status: 'needs_review' });
      expect(await service.reboot(request('other-teacher'), other.id, other.version, lost)).toEqual({ requestId: lost, status: 'needs_review' });
      expect(await service.rebootStatus(request('other-teacher'), other.id, lost)).toEqual({ requestId: lost, status: 'needs_review' });
      await expect(service.reboot(request('other-teacher'), other.id, other.version, randomUUID())).rejects.toMatchObject({ status: 409 });
      expect((await service.list(request('other-teacher'), 'single', {})).items[0]).toMatchObject({
        canReboot: false, rebootOperation: { requestId: lost, status: 'needs_review' },
      });
      expect(requests).toEqual([
        { action: 'DescribeInstances', host: 'i-fixture-a' }, { action: 'RebootInstance', host: 'i-fixture-a' },
        { action: 'DescribeInstances', host: 'i-fixture-b' }, { action: 'RebootInstance', host: 'i-fixture-b' },
      ]);
      await runInSystemCloudWorkspaceScope(async () => {
        const instance = await db.rangeInstance.findUniqueOrThrow({ where: { id: row.id } });
        expect(instance).toMatchObject({ ownerUserId: id('learner'), creatorUserId: id('learner'), status: 'running' });
        const operations = await db.operationAuditEvent.findMany({ where: { requestId, cloudWorkspaceId: id('workspace') }, orderBy: { createdAt: 'asc' } });
        expect(operations.map(item => [item.actorUserId, item.phase])).toEqual([[id('teacher'), 'requested'], [id('teacher'), 'succeeded']]);
        expect(JSON.stringify(operations)).not.toMatch(/fixture-secret|private-cloud-request-id|private-raw-response/);
        await db.theoryAssessmentAttempt.update({ where: { id: id('attempt-a') }, data: { deadline: at(-1) } });
      });
      const [expired] = (await service.list(request('teacher'), 'single', {})).items;
      expect(expired.canReboot).toBe(false);
      await expect(service.reboot(request('teacher'), expired.id, expired.version, randomUUID())).rejects.toMatchObject({ status: 409 });
      expect(requests).toHaveLength(4);
    } finally {
      mock.mockRestore();
    }
  });
  it('checks the learner deadline again after validating the original cloud host', async () => {
    const mock = jest.spyOn(globalThis, 'fetch').mockImplementation(async value => {
      const cloudUrl = new URL(String(value));
      expect(cloudUrl.searchParams.get('Action')).toBe('DescribeInstances');
      await runInSystemCloudWorkspaceScope(() => db.theoryAssessmentAttempt.update({
        where: { id: id('attempt-a') }, data: { deadline: at(-1) },
      }));
      return Response.json({
        Instances: { Instance: [cloudHost('a')] },
      });
    });
    try {
      await runInSystemCloudWorkspaceScope(() => db.theoryAssessmentAttempt.update({
        where: { id: id('attempt-a') }, data: { deadline: at(20) },
      }));
      const [row] = (await service.list(request('teacher'), 'single', {})).items;
      const requestId = randomUUID();
      expect(await service.reboot(request('teacher'), row.id, row.version, requestId)).toEqual({ requestId, status: 'rejected' });
      expect(await service.rebootStatus(request('teacher'), row.id, requestId)).toEqual({ requestId, status: 'rejected' });
      expect(mock).toHaveBeenCalledTimes(1);
    } finally {
      mock.mockRestore();
    }
  });
  it('denies foreign and private releases, then enqueues exactly one original job on repeated confirmation', async () => {
    const [row] = (await service.list(request('teacher'), 'single', {})).items;
    for (const target of ['b', 'private'])
      await expect(service.release(request('teacher'), 'single', id(target), row.version)).rejects.toMatchObject({
        status: 404,
      });
    await expect(
      service.release(request('teacher'), 'single', row.id, at(-30).toISOString()),
    ).rejects.toMatchObject({ status: 409 });
    const first = await service.release(request('teacher'), 'single', row.id, row.version);
    expect(await service.release(request('collaborator'), 'single', row.id, row.version)).toEqual(first);
    await runInSystemCloudWorkspaceScope(async () => {
      const jobs = await db.provisionJob.findMany({ where: { rangeInstanceId: row.id, jobType: 'destroy' } });
      expect(jobs).toHaveLength(1);
      expect(jobs[0]).toMatchObject({
        id: first.jobId,
        jobType: 'destroy',
        triggeredBy: id('teacher'),
        status: 'pending',
      });
      await db.classTeacher.delete({
        where: { classId_userId: { classId: id('class-a'), userId: id('teacher') } },
      });
    });
    await expect(service.release(request('teacher'), 'single', row.id, row.version)).rejects.toMatchObject({
      status: 404,
    });
    const workerAdminTx = new AdminTransactionsService(db);
    const source = await runInSystemCloudWorkspaceScope(() => db.provisionJob.findUnique({ where: { id: first.jobId } }));
    expect(source).toMatchObject({ id: first.jobId, rangeInstanceId: row.id, cloudWorkspaceId: id('workspace'), status: 'pending' });
    const config = new SystemConfigService(db, new CloudAccountContextsService(db));
    await config.runInWorkspace(source!.cloudWorkspaceId, async () => {
      const claims = await Promise.all([
        workerAdminTx.claimProvisionJob(first.jobId, new Date()),
        workerAdminTx.claimProvisionJob(first.jobId, new Date()),
      ]);
      expect(claims.filter(Boolean)).toHaveLength(1);
      expect(claims.find(Boolean)).toMatchObject({ id: first.jobId, jobType: 'destroy', triggeredBy: id('teacher'), status: 'running' });
      expect(await workerAdminTx.claimProvisionJob(first.jobId, new Date())).toBeNull();
    });
  });
  it('stores one learner destroy job, fences foreign receipts, and requires both completion records before reporting release', async () => {
    const learner = request('other-learner'), instance = { id: id('b'), attemptId: id('attempt-b'), paperItemId: id('item') };
    const controller = new LearnerInstancesController(service, {} as InstancePowerService);
    const [row] = (await controller.list(learner, instance)).items;
    expect(row.canRelease).toBe(true);
    const body = { requestId: randomUUID(), expectedVersion: row.version };
    for (const target of [{ ...instance, id: id('private') }, { ...instance, paperItemId: id('theory-item') }])
      await expect(controller.release(learner, target, body)).rejects.toMatchObject({ status: 404 });
    await expect(controller.release(request('learner'), instance, body)).rejects.toMatchObject({ status: 404 });
    await expect(controller.release(learner, instance, { ...body, expectedVersion: at(-1).toISOString() })).rejects.toMatchObject({ status: 409 });
    const status = () => controller.releaseStatus(learner, { ...instance, requestId: body.requestId });
    const sent = await Promise.allSettled([controller.release(learner, instance, body), controller.release(learner, instance, body)]);
    expect(sent.some(result => result.status === 'fulfilled')).toBe(true);
    const receipt = await controller.release(learner, instance, body);
    expect(receipt).toEqual({ requestId: body.requestId, status: 'pending_destroy' });
    expect(await status()).toEqual(receipt);
    expect(await controller.release(learner, instance, { ...body, requestId: randomUUID() })).toMatchObject({ status: 'pending_destroy' });
    await expect(controller.releaseStatus(request('learner'), { ...instance, requestId: body.requestId })).rejects.toMatchObject({ status: 404 });
    const jobs = await runInSystemCloudWorkspaceScope(() => db.provisionJob.findMany({ where: { rangeInstanceId: instance.id, jobType: 'destroy' } }));
    expect(jobs).toEqual([expect.objectContaining({ triggeredBy: learner.adminUser.id, status: 'pending' })]);
    const [job] = jobs;
    await runInSystemCloudWorkspaceScope(() => db.provisionJob.update({ where: { id: job.id }, data: { status: 'running' } }));
    expect(await status()).toMatchObject({ status: 'destroying' });
    await runInSystemCloudWorkspaceScope(() => db.rangeInstance.update({ where: { id: instance.id }, data: { status: 'destroyed' } }));
    expect(await status()).toMatchObject({ status: 'needs_review' });
    expect((await controller.list(learner, instance)).items[0].state).toBe('needs_review');
    await runInSystemCloudWorkspaceScope(() => db.provisionJob.update({ where: { id: job.id }, data: { status: 'succeeded' } }));
    expect(await status()).toMatchObject({ status: 'destroyed' });
    expect(await controller.release(learner, instance, body)).toMatchObject({ status: 'destroyed' });
    expect((await controller.list(learner, instance)).items).toEqual([expect.objectContaining({ state: 'destroyed', canReboot: false, canRelease: false })]);
    await runInSystemCloudWorkspaceScope(() => db.theoryAssessmentAttempt.update({ where: { id: instance.attemptId }, data: { state: 'submitted' } }));
    await expect(status()).rejects.toMatchObject({ status: 404 });
    await expect(controller.release(learner, instance, body)).rejects.toMatchObject({ status: 404 });
  });

  it('uses one original destroy job whether learner confirmation or the durable submission intent arrives first', async () => {
    const learner = request('other-learner'), worker = new TeachingEnvironmentClosureService(db);
    const controller = new LearnerInstancesController(service, {} as InstancePowerService);
    for (const [index, order] of ['learner-first', 'submission-first', 'concurrent'].entries()) {
      const target = { id: id(`close-single-${index}`), attemptId: id(`close-attempt-${index}`), paperItemId: id('item') };
      const row = await runInSystemCloudWorkspaceScope(() => db.$transaction(async tx => {
        await tx.theoryAssessmentAttempt.create({ data: { id: target.attemptId, taskId: id('task-b'), userId: learner.adminUser.id,
          number: index + 2, startedAt: at(-1), deadline: at(20) } });
        return tx.rangeInstance.create({ data: { id: target.id, name: '本轮单机', status: 'running', instanceMode: 'single',
          cloudWorkspaceId: id('workspace'), creatorUserId: learner.adminUser.id, ownerUserId: learner.adminUser.id,
          teachingAttemptId: target.attemptId, teachingPaperItemId: target.paperItemId } });
      }));
      const confirmed = () => controller.release(learner, target, { expectedVersion: row.updatedAt.toISOString(), requestId: randomUUID() });
      const submitted = async () => {
        const now = new Date();
        await runInSystemCloudWorkspaceScope(() => db.theoryAssessmentAttempt.update({ where: { id: target.attemptId },
          data: { state: 'submitted', endedAt: now, environmentCloseRequestedAt: now } }));
        await worker.queue(target.id, new Date());
      };
      if (order === 'learner-first') { await confirmed(); await submitted(); }
      else if (order === 'submission-first') { await submitted(); await expect(confirmed()).rejects.toMatchObject({ status: 404 }); }
      else {
        const [manual] = await Promise.all([confirmed().then(() => 200, (error: { status: number }) => error.status), submitted()]);
        expect([200, 404, 409]).toContain(manual);
      }
      await worker.queue(target.id, new Date());
      const jobs = await runInSystemCloudWorkspaceScope(() => db.provisionJob.findMany({ where: { rangeInstanceId: target.id, jobType: 'destroy' } }));
      expect(jobs).toHaveLength(1);
      expect(jobs[0]).toMatchObject({ status: 'pending', cloudWorkspaceId: id('workspace') });
      if (order !== 'concurrent') expect(jobs[0].triggeredBy).toBe(order === 'learner-first' ? learner.adminUser.id : 'system:teaching-attempt-close');
    }
  });

});
