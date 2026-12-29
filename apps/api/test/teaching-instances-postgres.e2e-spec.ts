import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { HttpException } from '@nestjs/common';
import { Prisma, type RangeInstanceStatus } from '@aliyun-cyber-range/database/generated/client';

import { CloudAccountContextsService } from '../src/admin/cloud-account-contexts.service';
import { InstanceExpiryController } from '../src/admin/instance-expiry.controller';
import { InstanceExpiryService } from '../src/admin/instance-expiry.service';
import { InstancePowerController } from '../src/admin/instance-power.controller';
import { InstancePowerService } from '../src/admin/instance-power.service';
import { PackedImagesService } from '../src/admin/packed-images.service';
import { ProvisionJobsService } from '../src/admin/provision-jobs.service';
import { deployedDnsPolicy } from '../src/admin/range-dns-verification.service';
import { RangeInstanceNodeActionsService } from '../src/admin/range-instance-node-actions.service';
import { RangeInstancesService } from '../src/admin/range-instances.service';
import { RangesController } from '../src/admin/ranges.controller';
import { SingleInstancesController } from '../src/admin/single-instances.controller';
import { SingleInstancesService } from '../src/admin/single-instances.service';
import { SystemConfigService } from '../src/admin/system-config.service';
import { WorkspaceRangeOperationsService } from '../src/admin/workspace-range-operations.service';
import { runInCloudWorkspace, runInSystemCloudWorkspaceScope } from '../src/auth/cloud-workspace-scope';
import type { AuthenticatedPlatformRequest } from '../src/auth/request-auth-context';
import {
  PERMISSIONS,
  PRESET_ROLES,
  WORKSPACE_SINGLE_POWER_PERMISSIONS,
  WORKSPACE_SINGLE_POWER_VERIFY_PERMISSIONS,
  WORKSPACE_SINGLE_REBOOT_PERMISSIONS,
  WORKSPACE_SINGLE_RELEASE_PERMISSIONS,
  WORKSPACE_SINGLE_TIMING_PERMISSIONS,
  type PermissionKey,
} from '../src/authorization/permission-catalog';
import { hasPermission } from '../src/authorization/platform-access';
import { PlatformAccessService } from '../src/authorization/platform-access.service';
import { AdminTransactionsService } from '../src/database/admin-transactions.service';
import { PrismaService } from '../src/database/prisma.service';
import { OperationControlService } from '../src/operations/operation-control.service';
import { TeachingEnvironmentClosureService } from '../src/provisioning/teaching-environment-closure.service';
import { ClassHostAccessService } from '../src/teaching/class-host-access.service';
import { LearnerInstancesController } from '../src/teaching/learner-instances.controller';
import { LearnerRangeNodePowerService } from '../src/teaching/learner-range-node-power.service';
import { TeachingClassService } from '../src/teaching/teaching-class.service';
import { TeachingInstancesController } from '../src/teaching/teaching-instances.controller';
import { TeachingInstancesService } from '../src/teaching/teaching-instances.service';
import { TeachingMaintenanceAccess } from '../src/teaching/teaching-maintenance-access';
import { ecsTags, saveEnv } from './support/aliyun-harness';
import {
  assertLocalTestDatabaseUrl,
  createWorkspaceRoleGrant,
  makeMockAlibabaPowerCloud,
  seedSingleWithReceipt,
} from './support/postgres-teaching-harness';

jest.setTimeout(30_000);
const url = process.env.TEACHING_INSTANCES_TEST_DATABASE_URL;

(url ? describe : describe.skip)('learner-created range instances in isolated PostgreSQL', () => {
  const prefix = randomUUID();
  const id = (v: string) => `${prefix}-${v}`;
  const issuer = 'https://teaching-instances.local.invalid';
  const at = (minutes: number) => new Date(Date.now() + minutes * 60_000);
  const system = <T>(work: () => Promise<T>) => runInSystemCloudWorkspaceScope(work);
  const cloudHost = (key: string, rangeId = id(key)) => ({
    InstanceId: `i-fixture-${key}`,
    RegionId: 'cn-hangzhou',
    Status: 'Running',
    Tags: {
      Tag: ecsTags({
        CreatedBy: 'cyber-range-platform',
        RangeInstanceId: rangeId,
        PlatformUserId: id(key === 'a' ? 'learner' : 'other-learner'),
        PlatformCreateJobId: id(`create-${key}`),
      }),
    },
  });
  let db: PrismaService;
  let service: TeachingInstancesService;
  let restoreEnv: () => void;
  const baseScope = () => ({
    cloudWorkspaceId: id('workspace'),
    provider: 'alibaba_cloud' as const,
    accountUid: id('account'),
  });
  const setGrant = (grantId: string, status: 'active' | 'revoked') =>
    system(() => db.userRoleAssignment.update({ where: { id: grantId }, data: { status } }));
  const delegatedActor = (permissions: string[], user = 'collaborator') => {
    const a = request(user);
    Object.assign(a.adminUser, { rbacMode: 'enforce', isPlatformManager: false, permissions });
    return a;
  };
  const mcpOf = (
    base: AuthenticatedPlatformRequest,
    clientId = 'mcp-test',
  ): AuthenticatedPlatformRequest => ({
    ...base,
    authContext: { ...base.authContext, source: 'mcp', oauthClientId: clientId },
  });
  const confirmOp = async (
    runFn: <R>(w: () => R) => Promise<Awaited<R>>,
    base: AuthenticatedPlatformRequest,
    call: (r: AuthenticatedPlatformRequest) => Promise<any>,
  ) => {
    const chal = await runFn(() => call(base)).catch((e) => e.getResponse());
    expect(chal).toMatchObject({ code: 'CONFIRMATION_REQUIRED' });
    const confirmed: AuthenticatedPlatformRequest = {
      ...base,
      headers: {
        ...base.headers,
        'x-confirmation-id': chal.confirmationId,
        'x-idempotency-key': chal.idempotencyKey,
      },
    };
    return { chal, confirmed, first: await runFn(() => call(confirmed)) };
  };
  const settingsStub = () => ({
    getAccountContextById: jest.fn(async (cloudAccountContextId: string) => ({
      provider: 'alibaba_cloud',
      accountUidResolved: true,
      cloudAccountContextId,
      accountUid: id('account'),
      defaultRegion: 'cn-hangzhou',
    })),
  });

  function request(username: string): AuthenticatedPlatformRequest {
    const actor = { id: id(username), username, role: 'user' as const, cloudWorkspaceId: id('workspace') };
    return {
      headers: { 'x-cloud-workspace-id': id('workspace') },
      adminUser: actor,
      authContext: { user: actor, source: 'web', oauthClientId: 'test' },
    };
  }

  function moveLearner(learner: string, newClass: string) {
    return system(() =>
      db.$transaction(async (tx) => {
        const current = await tx.classEnrollment.findFirstOrThrow({
          where: { userId: id(learner), removedAt: null },
        });
        await tx.classEnrollment.update({ where: { id: current.id }, data: { removedAt: new Date() } });
        await tx.classEnrollment.create({
          data: {
            userId: current.userId,
            classId: id(newClass),
            username: current.username,
            normalizedUsername: current.normalizedUsername,
          },
        });
      }),
    );
  }

  beforeAll(async () => {
    assertLocalTestDatabaseUrl(url!, 'teaching instances test', '/teaching_instances_test');
    restoreEnv = saveEnv('OIDC_ISSUER', 'PLATFORM_RBAC_MODE');
    process.env.OIDC_ISSUER = issuer;
    process.env.PLATFORM_RBAC_MODE = 'enforce';
    db = new PrismaService({ datasources: { db: { url } } });
    const access = new PlatformAccessService(db);
    await access.ensurePresetRoles();
    const config = new SystemConfigService(db, new CloudAccountContextsService(db));
    const actions = new RangeInstanceNodeActionsService(db, config, {} as PackedImagesService);
    service = new TeachingInstancesService(db, new TeachingClassService(db, access), actions, access);
    await system(async () => {
      await db.cloudWorkspace.create({
        data: {
          id: id('workspace'),
          displayName: '隔离验证',
          provider: 'alibaba_cloud',
          accountUid: id('account'),
        },
      });
      await db.cloudAccountContext.create({
        data: {
          id: id('origin-context'),
          cloudWorkspaceId: id('workspace'),
          displayName: '隔离账号',
          provider: 'alibaba_cloud',
          accountUid: id('account'),
          status: 'ready',
          regionId: 'cn-hangzhou',
          zoneId: 'cn-hangzhou-i',
          accessKeyId: 'fixture-key',
          accessKeySecret: 'fixture-secret',
          imageImportBucket: '',
        },
      });
      for (const user of ['teacher', 'collaborator', 'other-teacher', 'learner', 'other-learner']) {
        const isLearner = user.endsWith('learner');
        await db.platformUser.create({
          data: {
            id: id(user),
            username: id(user),
            loginUsername: id(user),
            passwordHash: '',
            oidcIssuer: issuer,
            oidcSubject: id(user),
            cloudWorkspaceId: id('workspace'),
            lifecycleType: isLearner ? 'class_managed' : 'staff',
          },
        });
        await db.workspaceMembership.create({
          data: {
            id: id(`member-${user}`),
            userId: id(user),
            cloudWorkspaceId: id('workspace'),
            source: 'test',
          },
        });
        await db.userRoleAssignment.create({
          data: {
            id: id(`grant-${user}`),
            userId: id(user),
            roleId: isLearner ? 'role-learner' : 'role-teacher',
            scopeType: isLearner ? 'platform' : 'workspace',
            scopeId: isLearner ? '' : id('workspace'),
          },
        });
      }
      const q = await db.theoryQuestion.create({
        data: { cloudWorkspaceId: id('workspace'), createdByUserId: id('teacher') },
      });
      const qv = await db.theoryQuestionVersion.create({
        data: {
          questionId: q.id,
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
          items: { create: { id: id('item'), position: 1, points: 1, questionVersionId: qv.id } },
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
            id: id(`class-${key}`),
            name: `教学班${key}`,
            cloudWorkspaceId: id('workspace'),
            createdByUserId: id(teacher),
            expiresAt: at(200),
            teachers: { create: teacherIds.map((u) => ({ userId: id(u) })) },
          },
        });
        if (key !== 'c')
          await db.classEnrollment.create({
            data: {
              id: id(`enrollment-${key}`),
              classId: id(`class-${key}`),
              userId: id(learner),
              username: `学员-${key}`,
              normalizedUsername: `学员-${key}`,
            },
          });
        await db.theoryAssessmentTask.create({
          data: {
            id: id(`task-${key}`),
            kind: key === 'b' ? 'practice' : 'assessment',
            classId: id(`class-${key}`),
            createdByUserId: id(teacher),
            paperVersionId: pv.id,
            operationId: id(`op-${key}`),
            requestHash: 'test',
            title: `资料整理${key}`,
            description: '',
            className: `教学班${key}`,
            paperTitle: '隔离用卷',
            questions: [
              { id: id('item'), type: 'practical' },
              { id: id('theory-item'), type: 'single_choice' },
            ],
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
                attempts: {
                  create: { id: id(`attempt-${key}`), number: 1, startedAt: at(-2), deadline: at(40) },
                },
              },
            },
          },
        });
        if (mode === 'single') {
          await seedSingleWithReceipt(db, {
            id: id(key),
            name: `教学实例${key}`,
            cloudWorkspaceId: id('workspace'),
            ownerUserId: id(learner),
            cloudAccountContextId: id('origin-context'),
            cloudAccountUid: id('account'),
            hostId: `i-fixture-${key}`,
            jobId: id(`create-${key}`),
            runtimeCredentials: { password: 'not-for-teaching' },
            teachingAttemptId: id(`attempt-${key}`),
            teachingPaperItemId: id('item'),
          });
          await db.rangeInstance.update({
            where: { id: id(key) },
            data: { accessEntry: { publicIp: '192.0.2.4', ssh: 'private-ssh' } },
          });
        } else {
          await db.rangeInstance.create({
            data: {
              id: id(key),
              name: `教学实例${key}`,
              status: 'running',
              cloudWorkspaceId: id('workspace'),
              instanceMode: 'range',
              ownerUserId: id(learner),
              creatorUserId: id(learner),
              teachingAttemptId: id(`attempt-${key}`),
              teachingPaperItemId: id('item'),
              accessEntry: { publicIp: '192.0.2.4', ssh: 'private-ssh' },
              runtimeCredentials: { password: 'not-for-teaching' },
            },
          });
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
    restoreEnv?.();
  });

  describe('class host access', () => {
    type Area = 'teaching' | 'workspace';
    type Action = 'credentials' | 'vnc';
    type OpenVnc = RangeInstanceNodeActionsService['openVerifiedClassVnc'];
    const home = baseScope();
    const foreign = {
      ...home,
      cloudWorkspaceId: id('host-access-foreign'),
      accountUid: id('host-access-foreign-account'),
    };
    const foreignUser = 'host-access-foreign-operator';
    const managerGrant = id('host-access-manager-grant');
    const singleId = id('a'),
      rangeId = id('c');
    const mkLogin = () => ({ username: randomUUID(), password: ` ${randomUUID()} ` });
    const singleLogin = mkLogin(),
      publicLogin = mkLogin(),
      internalLogin = mkLogin(),
      unrelatedLogin = mkLogin();
    const ticket = randomUUID();
    const webTerminalUrl = `https://vnc.fixture.invalid/?ticket=${ticket}`;
    const openVerifiedClassVnc = jest.fn<ReturnType<OpenVnc>, Parameters<OpenVnc>>();
    const actions = ['credentials', 'vnc'] as const;
    const [credAudit, vncReqAudit, vncOpenAudit] = [
      'teaching_instance_host_credentials_read',
      'teaching_instance_host_vnc_request',
      'teaching_instance_host_vnc_open',
    ];
    let hosts: ClassHostAccessService;
    let restoreFixtures: (() => Promise<void>) | undefined;

    const auditedReq = (user: string) => {
      const a = request(user);
      a.headers['x-request-id'] = randomUUID();
      return a;
    };
    const wsReq = (user = 'other-teacher', ws = home) => {
      const a = auditedReq(user);
      a.headers['x-cloud-workspace-id'] = ws.cloudWorkspaceId;
      Object.assign(a.adminUser, {
        rbacMode: 'enforce',
        cloudWorkspaceId: ws.cloudWorkspaceId,
        permissions: [...PRESET_ROLES.range_admin.permissions],
      });
      return a;
    };
    const accessFor =
      (area: Area, actor: AuthenticatedPlatformRequest, ws = home) =>
      (mode: 'single' | 'range', instanceId: string, action: Action, nodeId?: string) => {
        const call = () => hosts.access(actor, area, mode, instanceId, action, nodeId);
        return area === 'teaching'
          ? call()
          : runInCloudWorkspace({ ...ws, actorUserId: actor.adminUser.id }, call);
      };
    const statusOf = (p: Promise<unknown>) =>
      p.then(
        () => 200,
        (e: unknown) => {
          if (e instanceof HttpException) return e.getStatus();
          throw e;
        },
      );

    async function verifyAudit(
      actor: AuthenticatedPlatformRequest,
      area: Area,
      expected: string[],
      target: 'a' | 'c' = 'a',
      nodeId = 'main',
    ) {
      const events = await system(() =>
        db.platformAuditEvent.findMany({ where: { requestId: actor.headers['x-request-id'] } }),
      );
      expect(events.map((e) => e.action).sort()).toEqual([...expected].sort());
      expect(
        events.every(
          (e) =>
            e.actorUserId === actor.adminUser.id &&
            e.targetId === id(target) &&
            e.targetType === 'teaching_instance' &&
            isDeepStrictEqual(e.changes, {
              area,
              mode: target === 'a' ? 'single' : 'range',
              nodeId,
              classId: id(`class-${target}`),
              taskId: id(`task-${target}`),
              attemptId: id(`attempt-${target}`),
              learnerId: id('learner'),
              workspaceId: home.cloudWorkspaceId,
            }),
        ),
      ).toBe(true);
      const serialized = JSON.stringify(events);
      expect(
        [
          ticket,
          webTerminalUrl,
          ...[singleLogin, publicLogin, internalLogin, unrelatedLogin].flatMap((l) => [
            l.username,
            l.password.trim(),
          ]),
        ].some((v) => serialized.includes(v)),
      ).toBe(false);
    }

    beforeAll(async () => {
      const access = new PlatformAccessService(db);
      hosts = new ClassHostAccessService(
        db,
        new TeachingMaintenanceAccess(db, new TeachingClassService(db, access), access),
        { openVerifiedClassVnc } as unknown as RangeInstanceNodeActionsService,
      );
      restoreFixtures = await system(() =>
        db.$transaction(async (tx) => {
          const single = await tx.rangeInstance.findUniqueOrThrow({
            where: { id: singleId },
            select: { singleInstanceConfig: true, runtimeCredentials: true, expiresAt: true },
          });
          const range = await tx.rangeInstance.findUniqueOrThrow({
            where: { id: rangeId },
            select: {
              templateId: true,
              sourceTemplateVersionId: true,
              resourceSummary: true,
              runtimeCredentials: true,
              expiresAt: true,
            },
          });
          const [singleTask, rangeTask] = await Promise.all(
            ['task-a', 'task-c'].map((k) =>
              tx.theoryAssessmentTask.findUniqueOrThrow({
                where: { id: id(k) },
                select: { id: true, questions: true },
              }),
            ),
          );
          const origin = {
            cloudWorkspaceId: home.cloudWorkspaceId,
            provider: home.provider,
            cloudAccountUid: home.accountUid,
            cloudAccountContextId: id('origin-context'),
            regionId: 'cn-hangzhou',
            zoneId: 'cn-hangzhou-i',
          };
          const imageSource = {
            ...origin,
            assetId: id('host-access-image'),
            name: '隔离镜像',
            sourceSnapshotId: id('host-access-image-snapshot'),
            imageId: 'fixture-image',
            sourceScope: 'public',
          };
          const tpl = {
            id: id('host-access-template'),
            cloudWorkspaceId: home.cloudWorkspaceId,
            version: 'v1',
            modulePathOrRef: 'isolation-only',
            outputSchema: {},
            variableSchema: {},
          };
          const tplSource = {
            ...origin,
            templateId: tpl.id,
            versionId: id('host-access-template-version'),
            name: '隔离编排',
            versionFingerprint: 'a'.repeat(64),
            nodes: [
              { key: 'public', name: '题面节点', imageSource },
              { key: 'internal', name: '内部节点', imageSource },
            ],
          };
          await tx.rangeTemplate.create({
            data: { ...tpl, name: tplSource.name, slug: tpl.id, ownerUserId: id('teacher') },
          });
          await tx.rangeTemplateVersion.create({
            data: { ...tpl, id: tplSource.versionId, templateId: tpl.id, status: 'published' },
          });
          await tx.theoryAssessmentTask.update({
            where: { id: singleTask.id },
            data: {
              questions: [
                {
                  id: id('item'),
                  type: 'practical',
                  imageSource: { ...imageSource, zoneId: 'cn-hangzhou-h' },
                },
              ],
            },
          });
          await tx.theoryAssessmentTask.update({
            where: { id: rangeTask.id },
            data: {
              questions: [
                {
                  id: id('item'),
                  type: 'practical',
                  templateSource: tplSource,
                  visibleNodes: [{ key: 'public', ports: [] }],
                },
              ],
            },
          });
          await tx.rangeInstance.update({
            where: { id: singleId },
            data: {
              expiresAt: at(30),
              singleInstanceConfig: {
                ...(single.singleInstanceConfig as Prisma.JsonObject),
                platformImageAssetId: imageSource.assetId,
                imageId: imageSource.imageId,
              },
              runtimeCredentials: { main: singleLogin, unrelated: unrelatedLogin },
            },
          });
          await tx.rangeInstance.update({
            where: { id: rangeId },
            data: {
              expiresAt: at(30),
              templateId: tpl.id,
              sourceTemplateVersionId: tplSource.versionId,
              resourceSummary: {
                mode: 'opentofu',
                executionContext: origin,
                hostIds: {
                  public: 'i-fixture-public',
                  internal: 'i-fixture-internal',
                  unrelated: 'i-fixture-unrelated',
                },
              },
              runtimeCredentials: { public: publicLogin, internal: internalLogin, unrelated: unrelatedLogin },
            },
          });
          const preset = await tx.platformRole.findFirstOrThrow({
            where: { key: 'range_admin', preset: true },
            select: { id: true },
          });
          await tx.userRoleAssignment.create({
            data: {
              id: managerGrant,
              roleId: preset.id,
              userId: id('other-teacher'),
              scopeType: 'workspace',
              scopeId: home.cloudWorkspaceId,
            },
          });
          await tx.cloudWorkspace.create({
            data: {
              id: foreign.cloudWorkspaceId,
              provider: foreign.provider,
              accountUid: foreign.accountUid,
              displayName: '外部隔离空间',
            },
          });
          await tx.platformUser.create({
            data: {
              id: id(foreignUser),
              username: id(foreignUser),
              loginUsername: id(foreignUser),
              passwordHash: '',
              oidcIssuer: issuer,
              oidcSubject: id(foreignUser),
              lifecycleType: 'staff',
              cloudWorkspaceId: foreign.cloudWorkspaceId,
              workspaceMemberships: {
                create: {
                  id: id('host-access-foreign-member'),
                  cloudWorkspaceId: foreign.cloudWorkspaceId,
                  source: 'test',
                },
              },
              roleAssignments: {
                create: {
                  id: id('host-access-foreign-grant'),
                  roleId: preset.id,
                  scopeType: 'workspace',
                  scopeId: foreign.cloudWorkspaceId,
                },
              },
            },
          });
          return () =>
            system(() =>
              db.$transaction(async (cl) => {
                await cl.rangeInstance.update({
                  where: { id: singleId },
                  data: {
                    ...single,
                    singleInstanceConfig: single.singleInstanceConfig ?? Prisma.DbNull,
                    runtimeCredentials: single.runtimeCredentials ?? Prisma.DbNull,
                  },
                });
                await cl.rangeInstance.update({
                  where: { id: rangeId },
                  data: {
                    ...range,
                    resourceSummary: range.resourceSummary ?? Prisma.DbNull,
                    runtimeCredentials: range.runtimeCredentials ?? Prisma.DbNull,
                  },
                });
                for (const t of [singleTask, rangeTask])
                  await cl.theoryAssessmentTask.update({
                    where: { id: t.id },
                    data: { questions: t.questions as Prisma.InputJsonValue },
                  });
                await cl.rangeTemplate.delete({ where: { id: tpl.id } });
                await cl.userRoleAssignment.deleteMany({
                  where: { id: { in: [managerGrant, id('host-access-foreign-grant')] } },
                });
                await cl.workspaceMembership.delete({ where: { id: id('host-access-foreign-member') } });
                await cl.platformUser.delete({ where: { id: id(foreignUser) } });
                await cl.cloudWorkspace.delete({ where: { id: foreign.cloudWorkspaceId } });
              }),
            );
        }),
      );
    });
    beforeEach(() => {
      openVerifiedClassVnc.mockReset().mockResolvedValue(webTerminalUrl);
    });
    afterAll(async () => {
      await restoreFixtures?.();
    });

    it('serves bound single & range hosts with audits, denies cross-scope/stale/expired, and discards VNC when auth lost mid-call', async () => {
      // Single host in teaching & workspace areas
      for (const area of ['teaching', 'workspace'] as const) {
        const actor = area === 'teaching' ? auditedReq('teacher') : wsReq();
        const access = accessFor(area, actor);
        const { updatedAt } = await system(() =>
          db.rangeInstance.findUniqueOrThrow({ where: { id: singleId }, select: { updatedAt: true } }),
        );
        expect(isDeepStrictEqual(await access('single', singleId, 'credentials'), singleLogin)).toBe(true);
        expect(isDeepStrictEqual(await access('single', singleId, 'vnc'), { webTerminalUrl })).toBe(true);
        for (const a of actions)
          await expect(statusOf(access('single', singleId, a, 'unrelated'))).resolves.toBe(400);
        expect(openVerifiedClassVnc).toHaveBeenLastCalledWith({
          instanceId: singleId,
          workspaceId: home.cloudWorkspaceId,
          ownerUserId: id('learner'),
          version: updatedAt.toISOString(),
          mode: 'single',
          nodeId: 'main',
          hostId: 'i-fixture-a',
        });
        await verifyAudit(actor, area, [credAudit, vncReqAudit, vncOpenAudit]);
      }
      openVerifiedClassVnc.mockClear();

      // Range nodes in teaching & workspace areas
      await moveLearner('learner', 'class-c');
      try {
        for (const [area, actor, nodeId, login] of [
          ['teaching', auditedReq('teacher'), 'public', publicLogin],
          ['workspace', wsReq(), 'internal', internalLogin],
        ] as const) {
          const access = accessFor(area, actor);
          for (const a of actions) {
            await expect(statusOf(access('range', rangeId, a))).resolves.toBe(400);
            await expect(statusOf(access('range', rangeId, a, 'unrelated'))).resolves.toBe(404);
          }
          expect(isDeepStrictEqual(await access('range', rangeId, 'credentials', nodeId), login)).toBe(true);
          expect(isDeepStrictEqual(await access('range', rangeId, 'vnc', nodeId), { webTerminalUrl })).toBe(
            true,
          );
          await verifyAudit(actor, area, [credAudit, vncReqAudit, vncOpenAudit], 'c', nodeId);
        }
      } finally {
        await moveLearner('learner', 'class-a');
      }
      openVerifiedClassVnc.mockClear();

      // Cross-class, cross-workspace, forged-workspace & private denied before cloud VNC
      const otherManager = wsReq(foreignUser, foreign);
      for (const a of actions) {
        await expect(
          statusOf(accessFor('teaching', auditedReq('other-teacher'))('single', singleId, a)),
        ).resolves.toBe(404);
        await expect(
          statusOf(accessFor('workspace', otherManager, foreign)('single', singleId, a)),
        ).resolves.toBe(404);
        await expect(
          statusOf(
            accessFor('workspace', {
              ...otherManager,
              headers: { ...otherManager.headers, 'x-cloud-workspace-id': home.cloudWorkspaceId },
            })('single', singleId, a),
          ),
        ).resolves.toBe(403);
        await expect(statusOf(accessFor('workspace', wsReq())('single', id('private'), a))).resolves.toBe(
          404,
        );
      }
      expect(openVerifiedClassVnc).not.toHaveBeenCalled();

      // Reclaimed / reclaiming / expired / attempt-expired rejected before cloud VNC
      const origInst = await system(() =>
        db.rangeInstance.findUniqueOrThrow({
          where: { id: singleId },
          select: { status: true, expiresAt: true },
        }),
      );
      const origAttempt = await system(() =>
        db.theoryAssessmentAttempt.findUniqueOrThrow({
          where: { id: id('attempt-a') },
          select: { deadline: true },
        }),
      );
      const tAccess = accessFor('teaching', auditedReq('teacher'));
      try {
        for (const state of [
          { status: 'pending_destroy' },
          { status: 'destroyed' },
          { status: 'running', expiresAt: at(-1) },
        ] as const) {
          await system(() => db.rangeInstance.update({ where: { id: singleId }, data: state }));
          for (const a of actions) await expect(statusOf(tAccess('single', singleId, a))).resolves.toBe(409);
        }
        await system(() => db.rangeInstance.update({ where: { id: singleId }, data: origInst }));
        await system(() =>
          db.theoryAssessmentAttempt.update({ where: { id: id('attempt-a') }, data: { deadline: at(-1) } }),
        );
        for (const a of actions) await expect(statusOf(tAccess('single', singleId, a))).resolves.toBe(404);
        expect(openVerifiedClassVnc).not.toHaveBeenCalled();
      } finally {
        await system(() => db.rangeInstance.update({ where: { id: singleId }, data: origInst }));
        await system(() =>
          db.theoryAssessmentAttempt.update({
            where: { id: id('attempt-a') },
            data: { deadline: origAttempt.deadline },
          }),
        );
      }

      // Discards VNC link when auth revoked mid-cloud-call
      for (const area of ['teaching', 'workspace'] as const) {
        const actor = area === 'teaching' ? auditedReq('teacher') : wsReq();
        const binding = { classId: id('class-a'), userId: id('teacher') };
        openVerifiedClassVnc.mockImplementationOnce(async () => {
          await verifyAudit(actor, area, [vncReqAudit]);
          await system(async () => {
            if (area === 'teaching') await db.classTeacher.delete({ where: { classId_userId: binding } });
            else
              await db.userRoleAssignment.update({
                where: { id: managerGrant },
                data: { status: 'revoked' },
              });
          });
          return webTerminalUrl;
        });
        try {
          await expect(statusOf(accessFor(area, actor)('single', singleId, 'vnc'))).resolves.toBe(
            area === 'teaching' ? 404 : 403,
          );
          await verifyAudit(actor, area, [vncReqAudit]);
          await expect(statusOf(accessFor(area, actor)('single', singleId, 'credentials'))).resolves.toBe(
            area === 'teaching' ? 404 : 403,
          );
        } finally {
          await system(async () => {
            if (area === 'teaching')
              await db.classTeacher.upsert({
                where: { classId_userId: binding },
                create: binding,
                update: {},
              });
            else
              await db.userRoleAssignment.update({ where: { id: managerGrant }, data: { status: 'active' } });
          });
        }
      }
    });

    it.each([
      [
        'teaching',
        'single',
        ['teaching.instance.read', 'module.teaching.access'],
        'teaching.instance.read_credentials',
        'teaching.instance.open_vnc',
      ],
      [
        'workspace',
        'single',
        ['range.instance.read', 'range.instance.read_all', 'module.range.access'],
        'range.credentials.class_read_all',
        'range.credentials.class_vnc_all',
      ],
      [
        'workspace',
        'range',
        ['range.orchestration.read', 'range.orchestration.read_all', 'module.range.access'],
        'range.credentials.class_read_all',
        'range.credentials.class_vnc_all',
      ],
    ] as const)(
      'enforces separate credentials, VNC, and baseline grants for %s %s',
      async (area, mode, baseline, credentials, vnc) => {
        const roleId = id(`ha-lim-${area}-${mode}`),
          grantId = id('grant-collaborator');
        const actor = area === 'teaching' ? auditedReq('collaborator') : wsReq('collaborator');
        const invoke = (a: Action) =>
          mode === 'single'
            ? accessFor(area, actor)(mode, singleId, a)
            : accessFor(area, actor)(mode, rangeId, a, 'public');
        await system(async () => {
          await db.userRoleAssignment.update({ where: { id: grantId }, data: { status: 'revoked' } });
          await createWorkspaceRoleGrant(db, {
            roleId,
            grantId: roleId,
            userId: actor.adminUser.id,
            workspaceId: home.cloudWorkspaceId,
            permissions: [...baseline, credentials],
          });
        });
        try {
          if (mode === 'range') await moveLearner('learner', 'class-c');
          expect(
            isDeepStrictEqual(await invoke('credentials'), mode === 'single' ? singleLogin : publicLogin),
          ).toBe(true);
          await expect(statusOf(invoke('vnc'))).resolves.toBe(403);
          await system(async () => {
            await db.platformRolePermission.delete({
              where: { roleId_permission: { roleId, permission: credentials } },
            });
            await db.platformRolePermission.create({ data: { roleId, permission: vnc } });
          });
          await expect(statusOf(invoke('credentials'))).resolves.toBe(403);
          expect(isDeepStrictEqual(await invoke('vnc'), { webTerminalUrl })).toBe(true);
          for (const p of baseline) {
            await system(() =>
              db.platformRolePermission.delete({ where: { roleId_permission: { roleId, permission: p } } }),
            );
            await expect(statusOf(invoke('vnc'))).resolves.toBe(403);
            await system(() => db.platformRolePermission.create({ data: { roleId, permission: p } }));
          }
          expect(openVerifiedClassVnc).toHaveBeenCalledTimes(1);
        } finally {
          await system(async () => {
            await db.userRoleAssignment.delete({ where: { id: roleId } });
            await db.platformRole.delete({ where: { id: roleId } });
            await db.userRoleAssignment.update({ where: { id: grantId }, data: { status: 'active' } });
          });
          if (mode === 'range') await moveLearner('learner', 'class-a');
        }
      },
    );
  });

  it('delegates timing, private range ops, and failed-job lifecycle verification with class bounds and revocation rechecks', async () => {
    const timingPerms = [
      ...new Set([
        'module.range.access',
        ...WORKSPACE_SINGLE_TIMING_PERMISSIONS.expiry,
        ...WORKSPACE_SINGLE_TIMING_PERMISSIONS.schedule,
      ]),
    ];
    const actor = delegatedActor(timingPerms);
    const scope = { ...baseScope(), actorUserId: actor.adminUser.id };
    const run = <R>(w: () => R): Promise<Awaited<R>> =>
      runInCloudWorkspace(scope, async () => await w()) as Promise<Awaited<R>>;
    const adminTx = new AdminTransactionsService(db);
    const cloud = makeMockAlibabaPowerCloud({
      resolveHost: (h) => cloudHost(h === 'i-fixture-a' ? 'a' : 'timing-private'),
      initiallyStopped: ['i-fixture-a'],
    });
    const power = new InstancePowerService(db, settingsStub() as never, cloud as never, service, adminTx);
    const expiry = new InstanceExpiryService(db, power, settingsStub() as never, cloud as never, adminTx);
    const ops = new OperationControlService(db, adminTx);
    const expiryApi = new InstanceExpiryController(expiry, power, ops),
      powerApi = new InstancePowerController(power, ops);
    const classTarget = { kind: 'single' as const, id: id('a') },
      privateTarget = { ...classTarget, id: id('timing-private') };
    const grant = id('timing-grant');
    const origA = await system(() => db.rangeInstance.findUniqueOrThrow({ where: { id: classTarget.id } }));
    const origTask = await system(() =>
      db.theoryAssessmentTask.findUniqueOrThrow({ where: { id: id('task-a') }, select: { closesAt: true } }),
    );

    await system(async () => {
      await createWorkspaceRoleGrant(db, {
        roleId: id('timing-role'),
        grantId: grant,
        userId: actor.adminUser.id,
        workspaceId: scope.cloudWorkspaceId,
        permissions: timingPerms,
      });
      await db.rangeInstance.update({
        where: { id: classTarget.id },
        data: { expiresAt: at(33), powerControl: { version: 1, state: 'economical_stopped' } },
      });
      await seedSingleWithReceipt(db, {
        id: privateTarget.id,
        name: '私人单机',
        cloudWorkspaceId: scope.cloudWorkspaceId,
        ownerUserId: id('other-learner'),
        cloudAccountContextId: id('origin-context'),
        cloudAccountUid: scope.accountUid,
        hostId: 'i-fixture-timing-private',
        jobId: id('create-timing-private'),
        expiresAt: at(33),
      });
    });
    try {
      const over = at(45).toISOString(),
        within = at(36).toISOString();
      const teacher = request('teacher');
      Object.assign(teacher.adminUser, { rbacMode: 'enforce', permissions: [] });
      const tRun = <T>(w: () => Promise<T>) =>
        runInCloudWorkspace({ ...scope, actorUserId: teacher.adminUser.id }, w);
      const classroom = { ...classTarget, classTiming: true as const };
      await expect(
        tRun(() => expiryApi.preview(teacher, 'teaching_single', classroom.id, over)),
      ).rejects.toThrow('有效期限');
      await expect(
        tRun(() => expiryApi.preview(teacher, 'teaching_single', privateTarget.id, within)),
      ).rejects.toMatchObject({ status: 403 });
      await expect(
        tRun(() => expiryApi.preview(teacher, 'teaching_single', id('b'), within)),
      ).rejects.toMatchObject({ status: 404 });
      const tPlan = await tRun(() => expiryApi.preview(teacher, 'teaching_single', classroom.id, within));
      expect(JSON.stringify(tPlan)).not.toMatch(/sourceDigest|diskIds|i-fixture-/);

      const whenT = at(2).toISOString();
      const cSched = await tRun(() => power.preview(classroom, 'resume', teacher.adminUser, whenT));
      await tRun(() => power.submit(classroom, 'resume', teacher.adminUser, cSched.planDigest, whenT));
      const schedRow = (await tRun(() => power.list(classroom, teacher.adminUser))).instances[0].powerControl!
        .schedule!;
      const tLink = { classId: id('class-a'), userId: teacher.adminUser.id };
      await system(() => db.classTeacher.delete({ where: { classId_userId: tLink } }));
      try {
        await expect(
          tRun(() =>
            power.withTimingPlan(cSched.plans[0], teacher.adminUser.id, whenT, async () => undefined),
          ),
        ).rejects.toMatchObject({ status: 404 });
      } finally {
        await system(() => db.classTeacher.create({ data: tLink }));
      }
      await tRun(() =>
        power.cancel(classroom, teacher.adminUser, [
          { instanceId: classroom.id, scheduleId: schedRow.id, revision: schedRow.revision },
        ]),
      );

      await expect(run(() => expiry.preview(classTarget, actor.adminUser, over))).rejects.toThrow('有效期限');
      const noExpiryAll = {
        ...actor.adminUser,
        permissions: timingPerms.filter((p) => p !== 'range.instance.expiry_all'),
      };
      await expect(run(() => expiry.preview(privateTarget, noExpiryAll, over))).rejects.toMatchObject({
        status: 403,
      });
      for (const [target, expiresAt] of [
        [classTarget, within],
        [privateTarget, over],
      ] as const) {
        const preview = await run(() => expiryApi.preview(actor, 'single', target.id, expiresAt));
        const body = { expiresAt, planDigest: preview.planDigest };
        const { confirmed } = await confirmOp(run, actor, (r) =>
          expiryApi.submit(r, 'single', target.id, body),
        );
        await run(() => expiryApi.submit(confirmed, 'single', target.id, body));
        const jobs = (await run(() => db.provisionJob.findMany())).filter(
          (j) => j.rangeInstanceId === target.id && j.jobType === 'change_expiry',
        );
        expect(jobs).toHaveLength(1);
        await run(async () =>
          expiry.execute((await adminTx.claimProvisionJob(jobs[0].id, new Date()))!, async () => undefined),
        );
        expect(
          (await run(() => db.rangeInstance.findUnique({ where: { id: target.id } })))?.expiresAt,
        ).toEqual(new Date(expiresAt));
        await setGrant(grant, 'revoked');
        await expect(run(() => expiryApi.submit(confirmed, 'single', target.id, body))).rejects.toMatchObject(
          { status: 403 },
        );
        await setGrant(grant, 'active');
      }
      expect(cloud.modifyReleaseTime).toHaveBeenCalledTimes(2);

      // Schedule + MCP cancel + processSchedules + revocation recheck at dispatch + shortened closesAt recheck
      const when = at(1).toISOString();
      const scheduleResume = async () => {
        const p = await run(() => powerApi.preview(actor, 'single', classTarget.id, 'resume', when));
        return run(() => power.submit(classTarget, 'resume', actor.adminUser, p.planDigest, when));
      };
      await scheduleResume();
      const s1 = (await run(() => power.list(classTarget, actor.adminUser))).instances[0].powerControl!
        .schedule!;
      await scheduleResume();
      await expect(
        run(() =>
          power.cancel(classTarget, actor.adminUser, [
            { instanceId: classTarget.id, scheduleId: s1.id, revision: s1.revision },
          ]),
        ),
      ).rejects.toMatchObject({ status: 409 });
      const cancelBody = {
        schedules: [{ instanceId: classTarget.id, scheduleId: s1.id, revision: s1.revision + 1 }],
      };
      await confirmOp(run, mcpOf(actor, 'timing-test'), (r) =>
        powerApi.cancel(r, 'single', classTarget.id, cancelBody),
      );
      expect(
        ((await run(() => db.rangeInstance.findUnique({ where: { id: classTarget.id } }))) as any)
          .powerControl?.schedule?.status,
      ).toBe('cancelled');

      await scheduleResume();
      await run(() => power.processSchedules(new Date(when)));
      const qRow = await run(() => db.rangeInstance.findUnique({ where: { id: classTarget.id } }));
      const qJob = (await run(() =>
        adminTx.claimProvisionJob((qRow as any).powerControl.schedule.jobId, new Date()),
      ))!;
      await setGrant(grant, 'revoked');
      await expect(run(() => power.execute(qJob, async () => undefined))).rejects.toMatchObject({
        status: 403,
      });
      expect(cloud.start).not.toHaveBeenCalled();
      await setGrant(grant, 'active');
      await run(() => power.execute(qJob, async () => undefined));
      expect(cloud.start).toHaveBeenCalledTimes(1);

      const req38 = at(38).toISOString();
      const ch = await run(() => expiry.preview(classTarget, actor.adminUser, req38));
      const acc = await run(() => expiry.submit(classTarget, actor.adminUser, req38, ch.planDigest));
      await system(() =>
        db.theoryAssessmentTask.update({ where: { id: id('task-a') }, data: { closesAt: at(32) } }),
      );
      await expect(
        run(async () =>
          expiry.execute(
            (await adminTx.claimProvisionJob(acc.items[0].jobId, new Date()))!,
            async () => undefined,
          ),
        ),
      ).rejects.toThrow('有效期限');
    } finally {
      await setGrant(grant, 'revoked');
      await system(async () => {
        await db.theoryAssessmentTask.update({
          where: { id: id('task-a') },
          data: { closesAt: origTask.closesAt },
        });
        await db.rangeInstance.update({
          where: { id: origA.id },
          data: {
            expiresAt: origA.expiresAt,
            lastJobId: origA.lastJobId,
            powerControl: (origA.powerControl as Prisma.InputJsonValue) ?? Prisma.DbNull,
            resourceSummary: origA.resourceSummary as Prisma.InputJsonValue,
            singleInstanceConfig: origA.singleInstanceConfig as Prisma.InputJsonValue,
            accessEntry: origA.accessEntry as Prisma.InputJsonValue,
          },
        });
        await db.provisionJob.deleteMany({
          where: {
            triggeredBy: actor.adminUser.id,
            rangeInstanceId: origA.id,
            jobType: { in: ['change_expiry', 'resume'] },
          },
        });
        await db.rangeInstance.delete({ where: { id: privateTarget.id } });
      });
    }

    // Delegated private range node power vs whole-range release
    const nodePerm = 'range.orchestration.private_node_power_all',
      relPerm = 'range.orchestration.private_destroy_all';
    const rangePerms = [
      'module.range.access',
      'range.orchestration.read',
      'range.orchestration.read_all',
      'range.orchestration.control',
      'range.orchestration.destroy',
      nodePerm,
      relPerm,
    ];
    const rActor = delegatedActor(rangePerms);
    const ctx = {
      provider: scope.provider,
      cloudAccountUid: scope.accountUid,
      cloudAccountContextId: id('origin-context'),
      regionId: 'cn-hangzhou',
      zoneId: 'cn-hangzhou-i',
    };
    const rTarget = id('del-priv-range'),
      rSource = id('priv-range-birth'),
      rRole = id('range-ops-role'),
      rGrant = id('range-ops-grant');
    const send = jest.fn(async () => undefined);
    const access = new PlatformAccessService(db);
    const rOps = new WorkspaceRangeOperationsService(
      db,
      access,
      new OperationControlService(db),
      new LearnerRangeNodePowerService(
        db,
        {
          readTeachingRangeNodes: async () => ({
            facts: new Map([['host', { state: 'running', ip: '192.0.2.5' }]]),
          }),
          prepareTeachingRangeNodePower: async () => send,
        } as never,
        new TeachingClassService(db, access),
      ),
    );
    await system(async () => {
      await createWorkspaceRoleGrant(db, {
        roleId: rRole,
        grantId: rGrant,
        userId: rActor.adminUser.id,
        workspaceId: scope.cloudWorkspaceId,
        permissions: rangePerms.filter((p) => p !== relPerm),
      });
      await db.rangeInstance.create({
        data: {
          id: rTarget,
          name: '编排测试',
          status: 'running',
          instanceMode: 'range',
          cloudWorkspaceId: scope.cloudWorkspaceId,
          ownerUserId: id('other-learner'),
          creatorUserId: id('other-learner'),
          expiresAt: at(35),
          resourceSummary: { mode: 'opentofu', executionContext: ctx, hostIds: { host: 'i-original' } },
          runtimeTopologyGraph: { nodes: [{ kind: 'ecs', id: 'host', label: '应用' }] },
        },
      });
      await db.provisionJob.create({
        data: {
          id: rSource,
          rangeInstanceId: rTarget,
          cloudWorkspaceId: scope.cloudWorkspaceId,
          jobType: 'create',
          triggeredBy: id('other-learner'),
          startedAt: at(-5),
          finishedAt: at(-4),
          status: 'succeeded',
        },
      });
    });
    const obs = await run(() => rOps.inspectNodes(rActor, rTarget));
    expect(JSON.stringify(obs)).not.toContain('192.0.2.5');
    const rCmd = { action: 'stop', expectedVersion: obs.version, requestId: randomUUID() };
    await expect(run(() => rOps.controlNode(rActor, rTarget, 'absent', rCmd))).rejects.toMatchObject({
      status: 404,
    });
    await expect(run(() => rOps.controlNode(rActor, rTarget, 'host', rCmd))).resolves.toMatchObject({
      status: 'accepted',
    });
    await run(() => rOps.controlNode(rActor, rTarget, 'host', rCmd));
    expect(send).toHaveBeenCalledTimes(1);
    await expect(run(() => rOps.release(rActor, rTarget))).rejects.toMatchObject({ status: 403 });
    await system(() => db.platformRolePermission.create({ data: { roleId: rRole, permission: relPerm } }));
    await expect(run(() => rOps.release(rActor, rTarget))).rejects.toThrow('原创建回执');
    await system(() =>
      db.provisionJobStepLog.create({
        data: {
          cloudWorkspaceId: scope.cloudWorkspaceId,
          jobId: rSource,
          stepName: 'range_resource_creation_receipt',
          status: 'succeeded',
          message: JSON.stringify({
            version: 1,
            cloudProvider: scope.provider,
            cloudWorkspaceId: scope.cloudWorkspaceId,
            rangeInstanceId: rTarget,
            sourceJobId: rSource,
            ownerUserId: id('other-learner'),
            executionContext: ctx,
            resources: [
              {
                type: 'ecs',
                providerResourceType: 'alicloud_instance',
                address: 'module.range.alicloud_instance.hosts["host"]',
                id: 'i-original',
                logicalKey: 'host',
                action: 'create',
              },
            ],
          }),
        },
      }),
    );
    const { confirmed: confR } = await confirmOp(run, rActor, (r) => rOps.release(r, rTarget));
    await run(() => rOps.release(confR, rTarget));
    expect(
      await system(() =>
        db.provisionJob.count({
          where: { rangeInstanceId: rTarget, jobType: 'destroy', triggeredBy: rActor.adminUser.id },
        }),
      ),
    ).toBe(1);
    await setGrant(rGrant, 'revoked');
    await expect(run(() => rOps.release(confR, rTarget))).rejects.toMatchObject({ status: 403 });

    // Failed job lifecycle verification rechecks revoked grant after cloud read
    const lcPerms = [
      'module.range.access',
      'range.instance.read',
      'range.instance.read_all',
      'range.job.read',
      'range.instance.lifecycle_verify_all',
    ];
    const lcActor = delegatedActor(lcPerms);
    const jobId = id('create-a'),
      lcGrant = id('lifecycle-grant');
    const changed = await system(async () => {
      await createWorkspaceRoleGrant(db, {
        roleId: id('lifecycle-role'),
        grantId: lcGrant,
        userId: lcActor.adminUser.id,
        workspaceId: scope.cloudWorkspaceId,
        permissions: lcPerms,
      });
      await db.provisionJob.update({ where: { id: jobId }, data: { status: 'failed' } });
      return db.rangeInstance.update({
        where: { id: id('a') },
        data: { lastJobId: jobId, status: 'create_failed' },
      });
    });
    const snap = {
      regionId: 'cn-hangzhou',
      matchedInstances: [{ instanceId: 'i-fixture-a', ownerUserId: id('learner') }],
    };
    const observe = jest.fn(async () => snap);
    const verifyLc = (j: string) =>
      runInCloudWorkspace(scope, () =>
        service.workspaceLifecycleVerify(lcActor, id('a'), j, changed.updatedAt.toISOString(), observe),
      );
    try {
      await expect(verifyLc(id('create-b'))).rejects.toThrow();
      expect(observe).not.toHaveBeenCalled();
      await expect(verifyLc(jobId)).resolves.toMatchObject({ jobId, state: 'matched' });
      observe.mockImplementationOnce(async () => {
        await system(() =>
          db.userRoleAssignment.update({ where: { id: lcGrant }, data: { status: 'revoked' } }),
        );
        return snap;
      });
      await expect(verifyLc(jobId)).rejects.toThrow();
      expect(
        await system(() =>
          db.provisionJobStepLog.count({
            where: { jobId, stepName: 'workspace_lifecycle_source_observation' },
          }),
        ),
      ).toBe(1);
    } finally {
      await system(async () => {
        await db.userRoleAssignment.update({ where: { id: lcGrant }, data: { status: 'revoked' } });
        await db.provisionJob.update({ where: { id: jobId }, data: { status: 'succeeded' } });
        await db.rangeInstance.update({
          where: { id: id('a') },
          data: { lastJobId: origA.lastJobId, status: origA.status },
        });
      });
    }
  });

  it('summarizes tasks, exports filtered roster & credentials XLSX, filters statuses, projects topology/activity, and protects hidden/visible nodes', async () => {
    expect(await service.taskSummary(request('teacher'), id('task-a'), id('class-a'))).toEqual({
      single: { current: 1, history: 0 },
      range: { current: 0, history: 0 },
    });
    expect(await service.taskSummary(request('teacher'), id('task-b'), id('class-b'))).toEqual({
      single: { current: 0, history: 0 },
      range: { current: 0, history: 0 },
    });

    // 251-row CSV roster export (formula escape, no secrets, scope enforcement)
    const expIds = Array.from({ length: 251 }, (_, n) => id(`export-${n}`));
    await system(async () => {
      const orig = await db.rangeInstance.findUniqueOrThrow({
        where: { id: id('a') },
        select: {
          cloudWorkspaceId: true,
          cloudProvider: true,
          instanceMode: true,
          teachingAttemptId: true,
          teachingPaperItemId: true,
          creatorUserId: true,
          ownerUserId: true,
        },
      });
      await db.rangeInstance.createMany({
        data: expIds.map((v, i) => ({
          ...orig,
          id: v,
          name: ` =导出夹具 ${i}`,
          status: 'destroyed',
          runtimeCredentials: { example: 'must-not-export' },
        })),
      });
    });
    try {
      const q = { classId: id('class-a'), taskId: id('task-a'), search: '导出夹具', view: 'history' };
      const csv = await service.exportTaskList(request('teacher'), 'single', q);
      expect(csv.split('\r\n')).toHaveLength(252);
      expect(csv.split('\r\n')[1]).toMatch(/^"' =导出夹具 /);
      expect(csv).not.toMatch(/must-not-export|runtimeCredentials|密码/);
      await expect(service.exportTaskList(request('other-teacher'), 'single', q)).rejects.toMatchObject({
        status: 404,
      });
      await expect(service.exportTaskList(request('learner'), 'single', q)).rejects.toMatchObject({
        status: 403,
      });
    } finally {
      await system(() => db.rangeInstance.deleteMany({ where: { id: { in: expIds } } }));
    }

    // Credentials XLSX export (exact passwords, audit, revoked learner 409, class-scoped co-teacher)
    const credQ = { classId: id('class-a'), taskId: id('task-a') };
    const binding = { classId: credQ.classId, userId: id('teacher') };
    const origCred = await system(() =>
      db.rangeInstance.findUniqueOrThrow({
        where: { id: id('a') },
        select: { runtimeCredentials: true, expiresAt: true },
      }),
    );
    await system(() =>
      db.rangeInstance.update({
        where: { id: id('a') },
        data: {
          expiresAt: at(30),
          runtimeCredentials: {
            main: { username: 'fixture-login', password: '=example-only+"123"' },
            absent: { username: 'unused', password: 'unbound-fixture' },
          },
        },
      }),
    );
    try {
      const wb = await service.exportTaskCredentials(request('teacher'), 'single', credQ);
      expect(wb.subarray(0, 2).toString()).toBe('PK');
      expect(wb.toString()).toContain('=example-only+"123"');
      expect(wb.toString()).not.toMatch(/unbound-fixture|private-ssh|<f>/);
      expect(
        (
          await system(() =>
            db.platformAuditEvent.findFirstOrThrow({
              where: { action: 'teaching_instance_credentials_export', targetId: credQ.taskId },
            }),
          )
        ).changes,
      ).toEqual({ classId: credQ.classId, mode: 'single', count: 1 });
      await system(() =>
        db.userRoleAssignment.update({ where: { id: id('grant-learner') }, data: { status: 'revoked' } }),
      );
      try {
        await expect(
          service.exportTaskCredentials(request('teacher'), 'single', credQ),
        ).rejects.toMatchObject({ status: 409 });
      } finally {
        await system(() =>
          db.userRoleAssignment.update({ where: { id: id('grant-learner') }, data: { status: 'active' } }),
        );
      }
      await expect(
        service.exportTaskCredentials(request('other-teacher'), 'single', credQ),
      ).rejects.toMatchObject({ status: 404 });
      await expect(
        service.exportTaskCredentials(request('teacher'), 'single', { ...credQ, view: 'history' }),
      ).rejects.toMatchObject({ status: 400 });
      await system(async () => {
        for (const [s, perms, st, si] of [
          ['reader', ['module.teaching.access', 'teaching.instance.read'], 'workspace', id('workspace')],
          ['exporter', ['teaching.instance.export_credentials'], 'class', id('class-c')],
        ] as const) {
          const rid = id(`export-${s}`);
          await db.platformRole.create({
            data: {
              id: rid,
              key: rid,
              name: rid,
              description: '',
              permissions: { create: perms.map((permission) => ({ permission })) },
            },
          });
          await db.userRoleAssignment.create({
            data: { id: rid, roleId: rid, userId: id('collaborator'), scopeType: st, scopeId: si },
          });
        }
        await db.userRoleAssignment.updateMany({
          where: { userId: id('collaborator'), roleId: 'role-teacher' },
          data: { status: 'revoked' },
        });
      });
      await expect(service.exportTaskList(request('collaborator'), 'single', credQ)).resolves.toContain(
        '教学实例a',
      );
      await expect(
        service.exportTaskCredentials(request('collaborator'), 'single', credQ),
      ).rejects.toMatchObject({ status: 404 });
    } finally {
      await system(async () => {
        await db.classTeacher.upsert({ where: { classId_userId: binding }, create: binding, update: {} });
        await db.rangeInstance.update({
          where: { id: id('a') },
          data: {
            runtimeCredentials: origCred.runtimeCredentials ?? Prisma.DbNull,
            expiresAt: origCred.expiresAt,
          },
        });
        await db.userRoleAssignment.updateMany({
          where: { userId: id('collaborator'), roleId: 'role-teacher' },
          data: { status: 'active' },
        });
        const rids = [id('export-reader'), id('export-exporter')];
        await db.userRoleAssignment.deleteMany({ where: { roleId: { in: rids } } });
        await db.platformRolePermission.deleteMany({ where: { roleId: { in: rids } } });
        await db.platformRole.deleteMany({ where: { id: { in: rids } } });
      });
    }

    // List projection, status filters, activity & topology DNS
    const listed = await service.list(request('teacher'), 'single', { search: '重名学员' });
    expect(listed.items.map((r) => r.id)).toEqual([id('a')]);
    expect(JSON.stringify(listed)).not.toMatch(/private-ssh|not-for-teaching|runtimeCredentials/);
    await expect(service.list(request('learner'), 'single', {})).rejects.toMatchObject({ status: 403 });
    expect(() => service.list(request('teacher'), 'single', { status: 'constructor' })).toThrow(
      '实例状态筛选无效',
    );

    const statusCases: Array<
      [RangeInstanceStatus, Prisma.InputJsonObject | typeof Prisma.DbNull, string, number]
    > = [
      ['running', { state: 'economical_stopped' }, 'stopped', 1],
      ['running', { state: 'economical_stopped', phase: 'starting' }, 'power_transition', 1],
      ['running', { state: 'unknown' }, 'power_review', 1],
      ['pending_create', Prisma.DbNull, 'opening', 1],
      ['destroy_failed', Prisma.DbNull, 'failed', 1],
      ['pending_destroy', Prisma.DbNull, 'releasing', 1],
    ];
    try {
      for (const [st, pc, filter, total] of statusCases) {
        await system(() =>
          db.rangeInstance.update({ where: { id: id('a') }, data: { status: st, powerControl: pc } }),
        );
        expect(
          (
            await service.list(request('teacher'), 'single', {
              status: filter,
              view: 'current',
              pageSize: '1',
            })
          ).total,
        ).toBe(total);
      }
    } finally {
      await system(() =>
        db.rangeInstance.update({
          where: { id: id('a') },
          data: { status: 'running', powerControl: Prisma.DbNull },
        }),
      );
    }

    // Activity & topology DNS
    const rangeId = id('c'),
      jobIds = Array.from({ length: 9 }, (_, i) => id(`activity-${i}`));
    const graph = {
      nodes: [
        {
          id: 'gateway',
          kind: 'ecs',
          label: '演练入口',
          password: 'must-not-appear',
          initScript: 'must-not-appear',
          nics: [{ id: 'nic-1', switchId: 'switch', privateIp: '192.0.2.5', token: 'must-not-appear' }],
          dns: { nicIds: ['nic-1'], servers: ['192.0.2.53'] },
        },
        { id: 'worker', kind: 'ecs', label: '任务节点' },
        { id: 'switch', kind: 'switch', label: '交换机' },
      ],
      edges: [{ id: 'sw-gw', fromNodeId: 'switch', toNodeId: 'gateway' }],
    };
    const dnsPol = deployedDnsPolicy({ runtimeTopologyGraph: graph }, 'gateway');
    await system(async () => {
      await db.rangeInstance.update({
        where: { id: rangeId },
        data: {
          runtimeTopologyGraph: graph,
          draftTopologyGraph: { nodes: [{ id: 'draft-must-not-appear' }] },
          resourceSummary: {
            mode: 'opentofu',
            hostIds: { gateway: 'i-fixture-one', worker: 'i-fixture-two' },
            dnsVerification: {
              gateway: {
                status: 'failed',
                instanceId: 'i-fixture-one',
                policyHash: dnsPol.policyHash,
                claimId: 'must-not-appear',
                actual: [{ nicId: 'nic-1', privateIp: '192.0.2.5', servers: ['192.0.2.54'] }],
              },
            },
          },
          powerControl: {
            version: 1,
            state: 'running',
            hosts: {
              gateway: { instanceId: 'i-fixture-one', status: 'Running', publicIp: '192.0.2.101' },
              worker: { instanceId: 'i-wrong-owner', status: 'Running', publicIp: '192.0.2.102' },
            },
          },
        },
      });
      await db.provisionJob.createMany({
        data: jobIds.map((jid, i) => ({
          id: jid,
          cloudWorkspaceId: id('workspace'),
          rangeInstanceId: rangeId,
          triggeredBy: id('learner'),
          jobType: 'update',
          status: 'succeeded',
          createdAt: at(-20 + i),
          errorSummary: 'must-not-appear',
        })),
      });
    });
    try {
      const act = await service.activity(request('teacher'), 'range', rangeId);
      expect(act.nodes).toEqual([
        { id: 'gateway', label: '演练入口', state: 'running', ip: '192.0.2.101' },
        { id: 'worker', label: '任务节点', state: null, ip: null },
      ]);
      expect(act.jobs.items.map((j) => j.id)).toEqual([...jobIds.slice(1)].reverse());
      expect(JSON.stringify(act)).not.toMatch(/must-not-appear|i-fixture-one|192\.0\.2\.102/);
      const topo = await service.topology(request('teacher'), rangeId);
      expect(topo.dns).toEqual([
        expect.objectContaining({
          nic: 'nic-1',
          expected: ['192.0.2.53'],
          actual: ['192.0.2.54'],
          status: 'different',
        }),
      ]);
      expect(JSON.stringify(topo)).not.toMatch(/must-not-appear|password|initScript/);
      await expect(service.topology(request('other-teacher'), rangeId)).rejects.toMatchObject({
        status: 404,
      });
      await expect(service.topology(request('learner'), rangeId)).rejects.toMatchObject({ status: 403 });
    } finally {
      await system(async () => {
        await db.rangeInstance.update({
          where: { id: rangeId },
          data: {
            status: 'running',
            runtimeTopologyGraph: Prisma.DbNull,
            draftTopologyGraph: Prisma.DbNull,
            resourceSummary: Prisma.DbNull,
            powerControl: Prisma.DbNull,
          },
        });
        await db.provisionJob.deleteMany({ where: { id: { in: jobIds } } });
      });
    }

    // Hidden vs visible node power maintenance & needs_review conflict with learner
    const nodeId = 'training-node',
      ws = {
        cloudWorkspaceId: id('workspace'),
        cloudAccountContextId: id('origin-context'),
        provider: 'alibaba_cloud' as const,
        cloudAccountUid: id('account'),
        regionId: 'cn-hangzhou',
        zoneId: 'cn-hangzhou-i',
      };
    const tpl = {
      id: id('node-tpl'),
      cloudWorkspaceId: ws.cloudWorkspaceId,
      version: 'v1',
      modulePathOrRef: 'isolation-only',
      outputSchema: {},
      variableSchema: {},
    };
    const imgSrc = {
      ...ws,
      assetId: id('node-img'),
      name: '隔离镜像',
      sourceSnapshotId: id('node-snap'),
      imageId: 'fixture-image',
      sourceScope: 'public',
    };
    const snap = {
      ...ws,
      templateId: tpl.id,
      versionId: id('node-tpl-v'),
      name: '节点运维',
      versionFingerprint: 'a'.repeat(64),
      nodes: [
        { key: nodeId, name: '测试节点', imageSource: imgSrc },
        { key: 'internal', name: '内部节点', imageSource: imgSrc },
      ],
    };
    const origC = await system(() =>
      db.theoryAssessmentTask.findUniqueOrThrow({ where: { id: id('task-c') }, select: { questions: true } }),
    );
    await moveLearner('learner', 'class-c');
    await system(async () => {
      await db.rangeTemplate.create({
        data: { ...tpl, name: snap.name, slug: tpl.id, ownerUserId: id('teacher') },
      });
      await db.rangeTemplateVersion.create({
        data: { ...tpl, id: snap.versionId, templateId: tpl.id, status: 'published' },
      });
      await db.theoryAssessmentTask.update({
        where: { id: id('task-c') },
        data: {
          questions: [
            {
              id: id('item'),
              type: 'practical',
              templateSource: snap,
              visibleNodes: [{ key: nodeId, ports: [] }],
            },
          ],
        },
      });
      await db.rangeInstance.update({
        where: { id: rangeId },
        data: {
          templateId: tpl.id,
          sourceTemplateVersionId: snap.versionId,
          resourceSummary: {
            mode: 'opentofu',
            executionContext: ws,
            hostIds: { [nodeId]: 'i-fixture-training-node', internal: 'i-fixture-internal' },
          },
        },
      });
    });
    let dropped = false,
      revokeInPrep = false,
      stoppedNode = false;
    const dispatch = jest.fn(async (a: string) => {
      if (dropped) throw new Error('lost');
      stoppedNode = a === 'stop';
      return { status: 'accepted', action: a, response: { RequestId: 'r' } };
    });
    const ctLink = { classId: id('class-c'), userId: id('teacher') };
    const nodePower = new LearnerRangeNodePowerService(
      db,
      {
        readTeachingRangeNodes: async () => ({
          facts: new Map([
            [nodeId, { state: stoppedNode ? 'stopped' : 'running', ip: stoppedNode ? null : '192.0.2.42' }],
            ['internal', { state: 'running', ip: null }],
          ]),
        }),
        prepareTeachingRangeNodePower: async (_r: unknown, _k: string, a: string) => {
          if (revokeInPrep) await system(() => db.classTeacher.delete({ where: { classId_userId: ctLink } }));
          return () => dispatch(a);
        },
      } as never,
      new TeachingClassService(db, new PlatformAccessService(db)),
    );
    const tCtrl = new TeachingInstancesController(service, {} as never, nodePower);
    const cmd = (action: string, expectedVersion: string) => ({
      action,
      expectedVersion,
      requestId: randomUUID(),
    });
    try {
      const delegate = request('collaborator');
      const rights = [
        'module.range.access',
        'range.orchestration.read',
        'range.orchestration.read_all',
        'range.orchestration.control',
        'range.orchestration.class_node_power_all',
      ];
      Object.assign(delegate.adminUser, { rbacMode: 'enforce', permissions: rights });
      await system(() =>
        createWorkspaceRoleGrant(db, {
          roleId: id('crn-role'),
          grantId: id('crn-grant'),
          userId: delegate.adminUser.id,
          workspaceId: ws.cloudWorkspaceId,
          permissions: rights,
        }),
      );
      const delOps = new WorkspaceRangeOperationsService(
        db,
        new PlatformAccessService(db),
        new OperationControlService(db),
        nodePower,
      );
      const delRun = <T>(w: () => Promise<T>) =>
        runInCloudWorkspace({ ...ws, accountUid: ws.cloudAccountUid, actorUserId: delegate.adminUser.id }, w);
      expect((await delRun(() => delOps.inspectNodes(delegate, rangeId))).nodes.map((n) => n.id)).toEqual([
        nodeId,
        'internal',
      ]);
      const lTarget = { id: rangeId, attemptId: id('attempt-c'), paperItemId: id('item') };
      expect((await nodePower.inspect(request('learner'), lTarget)).nodes.map((n) => n.id)).toEqual([nodeId]);
      let before = await tCtrl.inspectNodes(request('teacher'), rangeId);
      await expect(
        nodePower.send(request('learner'), { ...lTarget, nodeId: 'internal' }, cmd('reboot', before.version)),
      ).rejects.toMatchObject({ status: 404 });
      await expect(
        tCtrl.changeNodePower(request('teacher'), rangeId, 'internal', cmd('reboot', before.version)),
      ).resolves.toMatchObject({ status: 'accepted' });
      before = await tCtrl.inspectNodes(request('teacher'), rangeId);
      await expect(
        delRun(() => delOps.controlNode(delegate, rangeId, 'internal', cmd('reboot', before.version))),
      ).resolves.toMatchObject({ status: 'accepted' });
      before = await tCtrl.inspectNodes(request('teacher'), rangeId);
      const stopCmd = cmd('stop', before.version);
      const acc = await tCtrl.changeNodePower(request('teacher'), rangeId, nodeId, stopCmd);
      expect(await tCtrl.changeNodePower(request('teacher'), rangeId, nodeId, stopCmd)).toEqual(acc);
      const afterStop = await tCtrl.inspectNodes(request('teacher'), rangeId);
      revokeInPrep = true;
      expect(
        await tCtrl.changeNodePower(request('teacher'), rangeId, nodeId, cmd('start', afterStop.version)),
      ).toMatchObject({ status: 'rejected' });
      await system(() => db.classTeacher.create({ data: ctLink }));
      revokeInPrep = false;
      dropped = true;
      const unc = cmd('start', afterStop.version);
      expect(await tCtrl.changeNodePower(request('teacher'), rangeId, nodeId, unc)).toMatchObject({
        status: 'needs_review',
      });
      await expect(
        nodePower.send(request('learner'), { ...lTarget, nodeId }, cmd('start', afterStop.version)),
      ).rejects.toMatchObject({ status: 409 });
    } finally {
      await system(async () => {
        await db.userRoleAssignment.deleteMany({ where: { id: id('crn-grant') } });
        await db.platformRole.deleteMany({ where: { id: id('crn-role') } });
        await db.classTeacher.upsert({ where: { classId_userId: ctLink }, create: ctLink, update: {} });
        await db.rangeInstance.update({
          where: { id: rangeId },
          data: { templateId: null, sourceTemplateVersionId: null, resourceSummary: Prisma.DbNull },
        });
        await db.theoryAssessmentTask.update({
          where: { id: id('task-c') },
          data: { questions: origC.questions as Prisma.InputJsonValue },
        });
        await db.idempotentOperation.deleteMany({
          where: { toolName: 'teaching_range_node_power', result: { path: ['instanceId'], equals: rangeId } },
        });
        await db.rangeTemplate.delete({ where: { id: tpl.id } });
      });
      await moveLearner('learner', 'class-a');
    }
  });

  it('delegates workspace reboot, power/verify/release with MCP confirmation, and filters single/range lists by source & lifecycle', async () => {
    const scope = { ...baseScope(), actorUserId: id('collaborator') };
    const run = <R>(w: () => R): Promise<Awaited<R>> =>
      runInCloudWorkspace(scope, async () => await w()) as Promise<Awaited<R>>;
    const adminTx = new AdminTransactionsService(db);

    // 1. Delegated reboot + MCP confirmation + mid-describe revocation
    const rebPerms = ['module.range.access', ...WORKSPACE_SINGLE_REBOOT_PERMISSIONS];
    const rebActor = delegatedActor(rebPerms);
    const privReb = id('del-priv-reb'),
      rebHost = 'i-fixture-del-priv-reb';
    expect(PRESET_ROLES.range_author.permissions).not.toContain('range.instance.reboot_all');
    await system(async () => {
      await createWorkspaceRoleGrant(db, {
        roleId: id('reboot-role'),
        grantId: id('reboot-grant'),
        userId: rebActor.adminUser.id,
        workspaceId: scope.cloudWorkspaceId,
        permissions: rebPerms,
      });
      await seedSingleWithReceipt(db, {
        id: privReb,
        name: '委派单机',
        cloudWorkspaceId: scope.cloudWorkspaceId,
        ownerUserId: id('other-learner'),
        cloudAccountContextId: id('origin-context'),
        cloudAccountUid: scope.accountUid,
        hostId: rebHost,
        jobId: id('create-del-priv-reb'),
        expiresAt: at(30),
        runtimeCredentials: { password: 'private-fixture' },
      });
    });
    let revokeOnDesc = false;
    const sentReboots: string[] = [];
    const fetchSpy = jest.spyOn(globalThis, 'fetch').mockImplementation(async (inp) => {
      const u = new URL(String(inp));
      if (u.searchParams.get('Action') === 'DescribeInstances') {
        if (revokeOnDesc)
          await system(() =>
            db.userRoleAssignment.update({ where: { id: id('reboot-grant') }, data: { status: 'revoked' } }),
          );
        const [h] = JSON.parse(u.searchParams.get('InstanceIds')!);
        return Response.json({
          Instances: { Instance: [h === rebHost ? cloudHost('del-priv-reb', privReb) : cloudHost('a')] },
        });
      }
      sentReboots.push(u.searchParams.get('InstanceId')!);
      return Response.json({ RequestId: 'test-provider-receipt' });
    });
    const singleSvc = new SingleInstancesService(
      db,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      new RangeInstanceNodeActionsService(db, {} as never, {} as never),
      service,
    );
    const singleCtrl = new SingleInstancesController(singleSvc, new OperationControlService(db), {} as never);
    try {
      const rows = (await run(() => singleSvc.list(rebActor.adminUser, 'active', 'all'))).standaloneInstances;
      const pRow = rows.find((r) => r.id === privReb)!,
        cRow = rows.find((r) => r.id === id('a'))!;
      const cmd = { expectedVersion: pRow.workspaceReboot!.version, requestId: randomUUID() };
      await expect(
        run(() =>
          singleCtrl.workspaceReboot(
            {
              ...rebActor,
              adminUser: {
                ...rebActor.adminUser,
                permissions: rebPerms.filter((p) => p !== 'range.instance.reboot_all'),
              },
            },
            privReb,
            cmd,
          ),
        ),
      ).rejects.toMatchObject({ status: 403 });
      await expect(run(() => singleCtrl.workspaceReboot(rebActor, privReb, cmd))).resolves.toEqual({
        requestId: cmd.requestId,
        status: 'accepted',
      });
      await expect(
        run(() =>
          singleCtrl.workspaceReboot(rebActor, cRow.id, {
            expectedVersion: cRow.workspaceReboot!.version,
            requestId: randomUUID(),
          }),
        ),
      ).resolves.toMatchObject({ status: 'accepted' });
      const { confirmed: confReq, first: rebFirst } = await confirmOp(run, mcpOf(rebActor), (r) =>
        singleCtrl.runAction(r, privReb, 'reboot', {}),
      );
      expect(rebFirst).toMatchObject({ status: 'accepted' });
      expect(await run(() => singleCtrl.runAction(confReq, privReb, 'reboot', {}))).toMatchObject({
        status: 'succeeded',
      });
      expect(sentReboots).toEqual([rebHost, 'i-fixture-a', rebHost]);
      revokeOnDesc = true;
      const latestV = (
        await run(() => singleSvc.list(rebActor.adminUser, 'active', 'all'))
      ).standaloneInstances.find((r) => r.id === privReb)!.workspaceReboot!.version;
      expect(
        await run(() =>
          singleCtrl.workspaceReboot(rebActor, privReb, {
            expectedVersion: latestV,
            requestId: randomUUID(),
          }),
        ),
      ).toMatchObject({ status: 'rejected' });
    } finally {
      fetchSpy.mockRestore();
      await setGrant(id('reboot-grant'), 'revoked');
      await system(() => db.rangeInstance.delete({ where: { id: privReb } }));
    }

    // 2. Delegated power + verify + release + MCP destroy
    const pPerms = [
      ...new Set([
        'module.range.access',
        ...WORKSPACE_SINGLE_POWER_PERMISSIONS,
        ...WORKSPACE_SINGLE_POWER_VERIFY_PERMISSIONS,
        ...WORKSPACE_SINGLE_RELEASE_PERMISSIONS,
      ]),
    ];
    const pActor = delegatedActor(pPerms);
    const privPow = id('del-pow-priv'),
      powHost = 'i-fixture-del-pow-priv',
      pGrant = id('pow-del-grant');
    await system(async () => {
      await createWorkspaceRoleGrant(db, {
        roleId: id('pow-del-role'),
        grantId: pGrant,
        userId: pActor.adminUser.id,
        workspaceId: scope.cloudWorkspaceId,
        permissions: pPerms,
      });
      await seedSingleWithReceipt(db, {
        id: privPow,
        name: '委派电源单机',
        cloudWorkspaceId: scope.cloudWorkspaceId,
        ownerUserId: id('other-learner'),
        cloudAccountContextId: id('origin-context'),
        cloudAccountUid: scope.accountUid,
        hostId: powHost,
        jobId: id('create-del-pow-priv'),
        expiresAt: at(30),
      });
    });
    let revokeOnDisk = false;
    const pCloud = makeMockAlibabaPowerCloud({
      resolveHost: (h) => cloudHost(h === powHost ? 'del-pow-priv' : 'a'),
      onDiskRead: async () => {
        if (revokeOnDisk) {
          revokeOnDisk = false;
          await setGrant(pGrant, 'revoked');
        }
      },
    });
    const pSvc = new InstancePowerService(db, settingsStub() as never, pCloud as never, service, adminTx);
    const pCtrl = new SingleInstancesController(
      singleSvc,
      new OperationControlService(db, adminTx),
      {} as never,
      pSvc,
    );
    const getRow = (rid: string) =>
      run(async () =>
        (await singleSvc.list(pActor.adminUser, 'active', 'all')).standaloneInstances.find(
          (i) => i.id === rid,
        )!,
      );
    const execPow = (jobId: string) =>
      run(async () => {
        const job = (await adminTx.claimProvisionJob(jobId, new Date()))!;
        try {
          return await pSvc.execute(
            job,
            async () => undefined,
            job.topologySnapshot?.powerObserveOnly === true,
          );
        } catch (e) {
          await pSvc.fail(job, e, async () => undefined);
          throw e;
        }
      });
    try {
      const stopCmd = {
        action: 'economical_stop' as const,
        expectedVersion: (await getRow(privPow)).workspacePower!.version,
        requestId: randomUUID(),
      };
      const acc = await run(() => pCtrl.workspacePower(pActor, privPow, stopCmd));
      expect(await execPow(acc.jobId)).toMatchObject({ failed: false });
      expect(pCloud.stopEconomical).toHaveBeenCalledWith(expect.anything(), powHost);
      const resAcc = await run(async () =>
        pCtrl.workspacePower(pActor, privPow, {
          action: 'resume',
          expectedVersion: (await getRow(privPow)).workspacePower!.version,
          requestId: randomUUID(),
        }),
      );
      expect(await execPow(resAcc.jobId)).toMatchObject({ failed: false });

      const cPow = await run(async () =>
        pCtrl.workspacePower(pActor, id('a'), {
          action: 'economical_stop',
          expectedVersion: (await getRow(id('a'))).workspacePower!.version,
          requestId: randomUUID(),
        }),
      );
      revokeOnDisk = true;
      await expect(execPow(cPow.jobId)).rejects.toMatchObject({ status: 403 });
      await setGrant(pGrant, 'active');
      const rev = (await getRow(id('a'))).workspacePowerReview!;
      expect(
        await run(() =>
          pCtrl.workspacePowerVerify(pActor, id('a'), rev.jobId, { expectedVersion: rev.version }),
        ),
      ).toEqual({ status: 'accepted', jobId: cPow.jobId, observeOnly: true });
      expect(await execPow(cPow.jobId)).toMatchObject({ failed: true });

      const relCmd = {
        expectedVersion: (await getRow(privPow)).workspaceRelease!.version,
        requestId: randomUUID(),
      };
      const relRec = await run(() => pCtrl.workspaceRelease(pActor, privPow, relCmd));
      await system(() => db.rangeInstance.update({ where: { id: privPow }, data: { status: 'destroyed' } }));
      expect(await run(() => pCtrl.workspaceReleaseStatus(pActor, privPow, relCmd.requestId))).toMatchObject({
        status: 'needs_review',
      });
      await system(() =>
        db.provisionJob.update({ where: { id: relRec.jobId }, data: { status: 'succeeded' } }),
      );
      expect(await run(() => pCtrl.workspaceReleaseStatus(pActor, privPow, relCmd.requestId))).toMatchObject({
        status: 'destroyed',
      });

      const { confirmed: confMcp, first: cRel } = await confirmOp(run, mcpOf(pActor), (r) =>
        pCtrl.destroy(r, id('a'), {}),
      );
      expect(cRel).toMatchObject({ singleInstanceId: id('a'), status: 'pending_destroy' });
      await setGrant(pGrant, 'revoked');
      await expect(run(() => pCtrl.destroy(confMcp, id('a'), {}))).rejects.toMatchObject({ status: 403 });
    } finally {
      await setGrant(pGrant, 'revoked');
      await system(() =>
        db.$transaction(async (tx) => {
          const jobs = await tx.provisionJob.findMany({
            where: {
              rangeInstanceId: id('a'),
              triggeredBy: pActor.adminUser.id,
              jobType: { in: ['economical_stop', 'destroy'] },
            },
          });
          if (jobs.length) {
            await tx.rangeInstance.update({
              where: { id: id('a') },
              data: { status: 'running', powerControl: Prisma.DbNull, lastJobId: null },
            });
            await tx.provisionJob.deleteMany({ where: { id: { in: jobs.map((j) => j.id) } } });
          }
          await tx.rangeInstance.delete({ where: { id: privPow } });
        }),
      );
    }

    // 3. Source & lifecycle list filtering (manager, creator, read-only observer, cross-workspace)
    const actions = new RangeInstanceNodeActionsService(db, {} as never, {} as never);
    const singleL = new SingleInstancesService(
      db,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      actions,
    );
    const rangeL = new RangeInstancesService(db, {} as never, {} as never, {} as never, {} as never);
    const singlesCtrl = new SingleInstancesController(singleL, {} as never, {} as never);
    const rangesCtrl = new RangesController(rangeL, {} as never, {} as never);
    const jobsSvc = new ProvisionJobsService(db);
    const manager = request('teacher');
    Object.assign(manager.adminUser, { rbacMode: 'enforce', isPlatformManager: true });
    const creator = request('learner');
    Object.assign(creator.adminUser, {
      rbacMode: 'enforce',
      isPlatformManager: false,
      permissions: [
        'module.range.access',
        'range.instance.read',
        'range.orchestration.read',
        'range.credentials.read',
        'range.orchestration.control',
      ],
    });
    const observer = request('collaborator');
    const obsPerms = [
      'module.range.access',
      'range.instance.read',
      'range.orchestration.read',
      'range.instance.read_all',
      'range.job.read',
      'range.credentials.read',
      'range.instance.control',
      'range.instance.destroy',
      'range.orchestration.control',
      'range.orchestration.destroy',
    ];
    await system(async () => {
      await createWorkspaceRoleGrant(db, {
        roleId: id('obs-role'),
        grantId: id('obs-grant'),
        userId: observer.adminUser.id,
        workspaceId: scope.cloudWorkspaceId,
        permissions: obsPerms,
      });
      await db.rangeTemplate.create({
        data: {
          id: id('class-range-tpl'),
          cloudWorkspaceId: scope.cloudWorkspaceId,
          name: '原编排来源',
          slug: id('class-range-tpl'),
          version: 'v1',
          modulePathOrRef: 'fixture',
          variableSchema: {},
          outputSchema: {},
        },
      });
      const batch = await db.singleInstanceBatch.create({
        data: {
          id: id('mixed-batch'),
          cloudWorkspaceId: scope.cloudWorkspaceId,
          name: '混合批次',
          platformImageAssetId: 'fixture',
          imageId: 'fixture',
          imageDisplayName: 'fixture',
          cpu: 2,
          memory: 4,
          systemDiskSize: 40,
          quantity: 2,
          ownerUserId: creator.adminUser.id,
        },
      });
      for (const [mode, key] of [
        ['single', 'a'],
        ['range', 'c'],
      ] as const) {
        const orig = await db.rangeInstance.findUniqueOrThrow({
          where: { id: id(key) },
          select: { name: true },
        });
        const oJob =
          mode === 'single'
            ? await db.provisionJob.findUniqueOrThrow({ where: { id: id(`create-${key}`) } })
            : await db.provisionJob.create({
                data: {
                  id: id(`create-${key}`),
                  rangeInstanceId: id(key),
                  cloudWorkspaceId: scope.cloudWorkspaceId,
                  jobType: 'create',
                  status: 'succeeded',
                  triggeredBy: creator.adminUser.id,
                },
              });
        await db.rangeInstance.update({
          where: { id: id(key) },
          data: {
            lastJobId: oJob.id,
            ...(mode === 'range'
              ? {
                  templateId: id('class-range-tpl'),
                  templateNameSnapshot: '原编排来源',
                  accessEntry: { publicIp: '203.0.113.19', privateIp: '192.0.2.19', ssh: 'internal-fixture' },
                  errorSummary: '内部作业信息',
                }
              : {}),
          },
        });
        await db.rangeInstance.create({
          data: {
            id: id(`same-name-${mode}`),
            name: orig.name,
            status: 'running',
            cloudWorkspaceId: scope.cloudWorkspaceId,
            ownerUserId: creator.adminUser.id,
            instanceMode: mode,
            ...(mode === 'single' ? { singleInstanceBatchId: batch.id } : {}),
          },
        });
        await db.rangeInstance.create({
          data: {
            id: id(`history-${mode}`),
            name: orig.name,
            status: 'destroyed',
            cloudWorkspaceId: scope.cloudWorkspaceId,
            instanceMode: mode,
            ownerUserId: creator.adminUser.id,
            creatorUserId: creator.adminUser.id,
            teachingAttemptId: id(`attempt-${key}`),
            teachingPaperItemId: id('item'),
            ...(mode === 'single' ? { singleInstanceBatchId: batch.id } : {}),
          },
        });
        await db.provisionJob.create({
          data: {
            id: id(`archived-job-${mode}`),
            rangeInstanceId: id(`history-${mode}`),
            cloudWorkspaceId: scope.cloudWorkspaceId,
            jobType: 'destroy',
            status: 'succeeded',
            triggeredBy: manager.adminUser.id,
            topologySnapshot: { operation: 'destroy', fixture: 'private snapshot' },
          },
        });
      }
    });
    const access = new PlatformAccessService(db);
    const obsGrants = await access.grants(observer.adminUser.id);
    Object.assign(observer.adminUser, {
      rbacMode: 'enforce',
      isPlatformManager: false,
      permissions: (Object.keys(PERMISSIONS) as PermissionKey[]).filter((p) =>
        hasPermission(obsGrants, observer.adminUser.id, p, { type: 'workspace', id: scope.cloudWorkspaceId }),
      ),
    });
    const listMode = async (
      mode: 'single' | 'range',
      a: AuthenticatedPlatformRequest,
      view: 'active' | 'history',
      owner: 'all' | 'mine',
      src: string,
      tl?: string,
    ) => {
      if (mode === 'range') return rangesCtrl.list(a, view, owner, undefined, undefined, src, tl);
      const r = await singlesCtrl.list(a, view, owner, undefined, undefined, src, tl);
      return [...r.standaloneInstances, ...r.batches.flatMap((b) => b.instances)];
    };
    await runInCloudWorkspace(baseScope(), async () => {
      for (const [mode, key] of [
        ['single', 'a'],
        ['range', 'c'],
      ] as const) {
        const cur = await listMode(mode, manager, 'active', 'all', 'class');
        expect(cur.find((r) => r.id === id(key))).toMatchObject({
          source: 'class',
          teachingContext: { className: `教学班${key}`, taskName: `资料整理${key}` },
        });
        const withTl = await listMode(
          mode,
          { ...manager, adminUser: { ...manager.adminUser, permissions: ['range.job.read'] } },
          'history',
          'all',
          'class',
          'true',
        );
        expect(withTl).toMatchObject([
          {
            id: id(`history-${mode}`),
            historyJobs: [{ id: id(`archived-job-${mode}`), status: 'succeeded' }],
          },
        ]);
        expect(withTl[0].historyJobs?.[0]).not.toHaveProperty('topologySnapshot');
        const mine = await listMode(mode, creator, 'active', 'mine', 'class');
        expect(mine).toEqual([expect.objectContaining({ id: id(key), teachingContext: null })]);
        await expect(listMode(mode, creator, 'active', 'all', 'class')).rejects.toMatchObject({
          status: 403,
        });
        await expect(listMode(mode, manager, 'active', 'all', 'unexpected')).rejects.toMatchObject({
          status: 400,
        });
      }
      expect(await listMode('single', observer, 'active', 'all', 'class')).toContainEqual(
        expect.objectContaining({ id: id('a'), readOnly: true, runtimeCredentials: null }),
      );
      await expect(listMode('range', observer, 'active', 'all', 'class')).rejects.toMatchObject({
        status: 403,
      });
      await expect(singleL.getAccessById(id('a'), observer.adminUser)).rejects.toMatchObject({ status: 403 });
      expect(await jobsSvc.getById(id('create-a'), observer.adminUser, true, true)).toMatchObject({
        id: id('create-a'),
        topologySnapshot: null,
      });
      await expect(
        actions.runSingleInstanceAction(
          id('a'),
          'pack-image',
          {},
          { id: manager.adminUser.id, role: 'admin' },
        ),
      ).rejects.toMatchObject({ status: 403 });
      await expect(
        rangeL.saveAsNewTemplate(
          id('c'),
          { name: '另存', expectedDraftRevision: 1 },
          manager.adminUser,
          randomUUID(),
        ),
      ).rejects.toMatchObject({ status: 403 });
    });
    await runInCloudWorkspace({ ...baseScope(), cloudWorkspaceId: id('other-workspace') }, async () => {
      expect(await listMode('single', manager, 'active', 'all', 'class')).toEqual([]);
      await expect(listMode('single', observer, 'active', 'all', 'class')).rejects.toMatchObject({
        status: 403,
      });
    });
  });

  it('enforces provenance immutability, transfer & class-deadline freezing, teacher/learner power & reboot, and release/closure convergence', async () => {
    // 1. Legacy provenance immutability & mismatched owner trigger
    await expect(
      system(() =>
        db.rangeInstance.update({
          where: { id: id('private') },
          data: { teachingAttemptId: id('attempt-a'), teachingPaperItemId: id('item') },
        }),
      ),
    ).rejects.toThrow(/teaching origin/);
    await expect(
      system(() =>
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

    // 2. Assessment vs practice after transfer + shorter class deadline frozen after extension
    const learner = request('learner'),
      pLearner = request('other-learner');
    const assessT = { attemptId: id('attempt-a'), paperItemId: id('item') },
      pracT = { attemptId: id('attempt-b'), paperItemId: id('item') };
    const origPrac = await system(() =>
      db.theoryAssessmentAttempt.findUniqueOrThrow({ where: { id: pracT.attemptId } }),
    );
    const origAssess = await system(() =>
      db.theoryAssessmentAttempt.findUniqueOrThrow({ where: { id: assessT.attemptId } }),
    );
    const origClassC = await system(() =>
      db.teachingClass.findUniqueOrThrow({ where: { id: id('class-c') } }),
    );
    await system(() =>
      db.teachingClass.update({ where: { id: id('class-c') }, data: { expiresAt: at(10) } }),
    );
    await moveLearner('learner', 'class-c');
    await moveLearner('other-learner', 'class-c');
    try {
      expect((await service.learnerInstances(learner, assessT)).items).toMatchObject([
        { id: id('a'), action: 'economical_stop' },
      ]);
      await expect(service.learnerInstances(pLearner, pracT)).rejects.toMatchObject({ status: 404 });
      expect(
        (await service.list(request('teacher'), 'single', { taskId: id('task-a') })).items,
      ).toMatchObject([{ id: id('a'), powerAction: null, canReboot: false }]);
      const closed = at(-1);
      await system(() =>
        db.teachingClass.update({ where: { id: id('class-c') }, data: { expiresAt: closed } }),
      );
      await expect(service.learnerInstances(learner, assessT)).rejects.toMatchObject({ status: 403 });
      await system(() =>
        db.teachingClass.update({ where: { id: id('class-c') }, data: { expiresAt: at(200) } }),
      );
      expect(
        (
          await system(() =>
            db.theoryAssessmentAttempt.findUniqueOrThrow({ where: { id: assessT.attemptId } }),
          )
        ).deadline,
      ).toEqual(closed);
    } finally {
      await moveLearner('learner', 'class-a');
      await moveLearner('other-learner', 'class-b');
      await system(async () => {
        await db.teachingClass.update({
          where: { id: id('class-c') },
          data: { expiresAt: origClassC.expiresAt },
        });
        await db.theoryAssessmentAttempt.update({
          where: { id: assessT.attemptId },
          data: { deadline: origAssess.deadline },
        });
        await db.theoryAssessmentAttempt.update({
          where: { id: pracT.attemptId },
          data: { deadline: origPrac.deadline, endReason: origPrac.endReason },
        });
      });
    }

    // 3. Teacher, learner & manager single-host power lifecycle with mid-disk-read closure check
    const adminTx = new AdminTransactionsService(db);
    const scope = baseScope();
    let closeOnDisk = false;
    const pCloud = makeMockAlibabaPowerCloud({
      resolveHost: () => cloudHost('a'),
      onDiskRead: async () => {
        if (closeOnDisk) {
          closeOnDisk = false;
          await system(() =>
            db.theoryAssessmentAttempt.update({ where: { id: id('attempt-a') }, data: { deadline: at(-1) } }),
          );
        }
      },
      publicIp: (s) => (s ? null : '192.0.2.5'),
    });
    const power = new InstancePowerService(db, settingsStub() as never, pCloud as never, service, adminTx);
    const owner = request('teacher');
    const manager = {
      id: id('power-mgr'),
      role: 'admin' as const,
      rbacMode: 'enforce' as const,
      isPlatformManager: true,
    };
    await system(async () => {
      await db.platformUser.create({
        data: {
          id: manager.id,
          username: manager.id,
          loginUsername: manager.id,
          passwordHash: 'x',
          oidcIssuer: issuer,
          oidcSubject: manager.id,
          role: 'admin',
          lifecycleType: 'staff',
          status: 'active',
        },
      });
      await db.userRoleAssignment.create({
        data: {
          id: id('pmgr-grant'),
          userId: manager.id,
          roleId: 'role-platform-admin',
          scopeType: 'platform',
          scopeId: '',
          status: 'active',
        },
      });
    });
    const curA = () => service.list(owner, 'single', {}).then((r) => r.items.find((x) => x.id === id('a'))!);
    const initA = await curA();
    const stopBody = {
      action: 'economical_stop' as const,
      expectedVersion: initA.version,
      requestId: randomUUID(),
    };
    for (const bad of ['b', 'private', 'mixed-batch', 'c', 'history-single']) {
      await expect(service.power(owner, id(bad), stopBody, power)).rejects.toMatchObject({
        status: bad === 'history-single' ? 409 : 404,
      });
    }
    const accStop = await service.power(owner, initA.id, stopBody, power);
    await runInCloudWorkspace(scope, async () => {
      expect(
        await power.execute(
          (await adminTx.claimProvisionJob(accStop.jobId, new Date()))!,
          async () => undefined,
        ),
      ).toEqual({ pending: false, failed: false });
    });
    const halted = await curA();
    expect(halted).toMatchObject({ powerState: 'economical_stopped', powerAction: 'resume' });

    // Early hand-in blocks resume for teacher & manager
    await system(() =>
      db.theoryAssessmentAttempt.update({ where: { id: id('attempt-a') }, data: { state: 'submitted' } }),
    );
    try {
      await expect(
        service.power(
          owner,
          initA.id,
          { action: 'resume', expectedVersion: halted.version, requestId: randomUUID() },
          power,
        ),
      ).rejects.toMatchObject({ status: 409 });
      await expect(
        runInCloudWorkspace(scope, () => power.preview({ kind: 'single', id: initA.id }, 'resume', manager)),
      ).rejects.toMatchObject({ status: 409 });
    } finally {
      await system(() =>
        db.theoryAssessmentAttempt.update({ where: { id: id('attempt-a') }, data: { state: 'in_progress' } }),
      );
    }

    const accRes = await service.power(
      owner,
      initA.id,
      { action: 'resume', expectedVersion: halted.version, requestId: randomUUID() },
      power,
    );
    await runInCloudWorkspace(scope, async () => {
      expect(
        await power.execute(
          (await adminTx.claimProvisionJob(accRes.jobId, new Date()))!,
          async () => undefined,
        ),
      ).toMatchObject({ failed: false });
    });

    // Learner power + submitted revocation + manager mid-disk-read expiry check
    const lCtrl = new LearnerInstancesController(service, power);
    const lReq = { ...learner, headers: {} };
    const instTarget = { ...assessT, id: initA.id };
    for (const act of ['economical_stop', 'resume'] as const) {
      const [row] = (await lCtrl.list(lReq, assessT)).items;
      const c = { action: act, expectedVersion: row.version, requestId: randomUUID() };
      const r = await lCtrl.changePower(lReq, instTarget, c);
      const st = await service.powerStatus(lReq, row.id, c.requestId, assessT);
      await runInCloudWorkspace(scope, async () => {
        expect(
          await power.execute(
            (await adminTx.claimProvisionJob(st.jobId, new Date()))!,
            async () => undefined,
          ),
        ).toEqual({ pending: false, failed: false });
      });
      expect(await lCtrl.status(lReq, { ...instTarget, requestId: c.requestId })).toEqual({
        ...r,
        status: 'succeeded',
      });
    }
    const lateSub = await runInCloudWorkspace(scope, async () => {
      const p = await power.preview({ kind: 'single', id: initA.id }, 'economical_stop', manager);
      return power.submit({ kind: 'single', id: initA.id }, 'economical_stop', manager, p.planDigest);
    });
    closeOnDisk = true;
    await runInCloudWorkspace(scope, async () => {
      const j = (await adminTx.claimProvisionJob(lateSub.items[0].jobId!, new Date()))!;
      await expect(power.execute(j, async () => undefined)).rejects.toThrow();
      await power.fail(j, new Error('POWER_SOURCE_CHANGED_OR_EXPIRED'), async () => undefined);
    });
    await system(() =>
      db.theoryAssessmentAttempt.update({
        where: { id: id('attempt-a') },
        data: { deadline: initA.deadline },
      }),
    );

    // 4. Learner & teacher reboot, absent/foreign host rejection, needs_review lock & deadline recheck
    let cloudRunning = false;
    let failRebootB = false;
    let expireDuringDesc = false;
    let foreignHost = false;
    const rebMock = jest.spyOn(globalThis, 'fetch').mockImplementation(async (val) => {
      const u = new URL(String(val));
      const a = u.searchParams.get('Action')!;
      const h =
        u.searchParams.get('InstanceId') ??
        (JSON.parse(u.searchParams.get('InstanceIds') ?? '[]') as string[])[0];
      if (a === 'DescribeInstances') {
        if (expireDuringDesc)
          await system(() =>
            db.theoryAssessmentAttempt.update({ where: { id: id('attempt-a') }, data: { deadline: at(-1) } }),
          );
        if (foreignHost) return Response.json({ Instances: { Instance: [cloudHost('a', id('b'))] } });
        return Response.json({
          Instances: {
            Instance: [
              { ...cloudHost(h.slice('i-fixture-'.length)), Status: cloudRunning ? 'Running' : 'Stopped' },
            ],
          },
        });
      }
      if (failRebootB && h === 'i-fixture-b') throw new Error('lost receipt');
      return Response.json({ RequestId: 'local-cloud-receipt' });
    });
    try {
      const [lr] = (await lCtrl.list(lReq, assessT)).items;
      expect(
        await lCtrl.reboot(lReq, instTarget, { requestId: randomUUID(), expectedVersion: lr.version }),
      ).toMatchObject({ status: 'rejected' });
      cloudRunning = true;
      const lrId = randomUUID();
      expect(await lCtrl.reboot(lReq, instTarget, { requestId: lrId, expectedVersion: lr.version })).toEqual({
        requestId: lrId,
        status: 'accepted',
      });

      foreignHost = true;
      const curRow = await curA();
      expect(await service.reboot(owner, curRow.id, curRow.version, randomUUID())).toMatchObject({
        status: 'rejected',
      });
      foreignHost = false;

      failRebootB = true;
      const [otherB] = (await service.list(request('other-teacher'), 'single', {})).items;
      const lostId = randomUUID();
      expect(await service.reboot(request('other-teacher'), otherB.id, otherB.version, lostId)).toEqual({
        requestId: lostId,
        status: 'needs_review',
      });
      await expect(
        service.reboot(request('other-teacher'), otherB.id, otherB.version, randomUUID()),
      ).rejects.toMatchObject({ status: 409 });

      expireDuringDesc = true;
      const curRow2 = await curA();
      expect(await service.reboot(owner, curRow2.id, curRow2.version, randomUUID())).toMatchObject({
        status: 'rejected',
      });
    } finally {
      rebMock.mockRestore();
    }

    // 5. Teacher release + concurrent worker claim + learner release + closure convergence
    const [relRow] = (await service.list(owner, 'single', {})).items;
    const rel1 = await service.release(owner, 'single', relRow.id, relRow.version);
    expect(await service.release(request('collaborator'), 'single', relRow.id, relRow.version)).toEqual(rel1);
    const cfg = new SystemConfigService(db, new CloudAccountContextsService(db));
    await cfg.runInWorkspace(id('workspace'), async () => {
      const claims = await Promise.all([
        adminTx.claimProvisionJob(rel1.jobId, new Date()),
        adminTx.claimProvisionJob(rel1.jobId, new Date()),
      ]);
      expect(claims.filter(Boolean)).toHaveLength(1);
    });

    const bTarget = { id: id('b'), attemptId: id('attempt-b'), paperItemId: id('item') };
    const [bRow] = (await lCtrl.list(pLearner, bTarget)).items;
    const bBody = { requestId: randomUUID(), expectedVersion: bRow.version };
    const bRel = await lCtrl.release(pLearner, bTarget, bBody);
    expect(bRel).toEqual({ requestId: bBody.requestId, status: 'pending_destroy' });
    const [bJob] = await system(() =>
      db.provisionJob.findMany({ where: { rangeInstanceId: bTarget.id, jobType: 'destroy' } }),
    );
    await system(() => db.provisionJob.update({ where: { id: bJob.id }, data: { status: 'running' } }));
    await system(() => db.rangeInstance.update({ where: { id: bTarget.id }, data: { status: 'destroyed' } }));
    expect(await lCtrl.releaseStatus(pLearner, { ...bTarget, requestId: bBody.requestId })).toMatchObject({
      status: 'needs_review',
    });
    await system(() => db.provisionJob.update({ where: { id: bJob.id }, data: { status: 'succeeded' } }));
    expect(await lCtrl.releaseStatus(pLearner, { ...bTarget, requestId: bBody.requestId })).toMatchObject({
      status: 'destroyed',
    });

    const closureWorker = new TeachingEnvironmentClosureService(db);
    await system(() =>
      db.theoryAssessmentAttempt.update({
        where: { id: id('attempt-b') },
        data: { state: 'submitted', endedAt: new Date() },
      }),
    );
    for (const [idx, order] of (['learner-first', 'submission-first', 'concurrent'] as const).entries()) {
      const t = { id: id(`close-s-${idx}`), attemptId: id(`close-a-${idx}`), paperItemId: id('item') };
      const r = await system(() =>
        db.$transaction(async (tx) => {
          await tx.theoryAssessmentAttempt.create({
            data: {
              id: t.attemptId,
              taskId: id('task-b'),
              userId: pLearner.adminUser.id,
              number: idx + 2,
              startedAt: at(-1),
              deadline: at(20),
            },
          });
          return tx.rangeInstance.create({
            data: {
              id: t.id,
              name: '本轮单机',
              status: 'running',
              instanceMode: 'single',
              cloudWorkspaceId: id('workspace'),
              creatorUserId: pLearner.adminUser.id,
              ownerUserId: pLearner.adminUser.id,
              teachingAttemptId: t.attemptId,
              teachingPaperItemId: t.paperItemId,
            },
          });
        }),
      );
      const confirmRel = () =>
        lCtrl.release(pLearner, t, { expectedVersion: r.updatedAt.toISOString(), requestId: randomUUID() });
      const submitClose = async () => {
        const now = new Date();
        await system(() =>
          db.theoryAssessmentAttempt.update({
            where: { id: t.attemptId },
            data: { state: 'submitted', endedAt: now, environmentCloseRequestedAt: now },
          }),
        );
        await closureWorker.queue(t.id, new Date());
      };
      if (order === 'learner-first') {
        await confirmRel();
        await submitClose();
      } else if (order === 'submission-first') {
        await submitClose();
        await expect(confirmRel()).rejects.toMatchObject({ status: 404 });
      } else {
        const [code] = await Promise.all([
          confirmRel().then(
            () => 200,
            (e: { status: number }) => e.status,
          ),
          submitClose(),
        ]);
        expect([200, 404, 409]).toContain(code);
      }
      await closureWorker.queue(t.id, new Date());
      expect(
        await system(() =>
          db.provisionJob.findMany({ where: { rangeInstanceId: t.id, jobType: 'destroy' } }),
        ),
      ).toHaveLength(1);
    }
  }, 45_000);
});
