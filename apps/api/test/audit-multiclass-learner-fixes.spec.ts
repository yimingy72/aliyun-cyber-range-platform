import fs from 'node:fs';
import path from 'node:path';
import { NotFoundException } from '@nestjs/common';
import { accountAccessInclude } from '@aliyun-cyber-range/database/account-lifecycle';
import { importCredentialAvailable } from '../src/teaching/import-credential-policy';
import { learnerAccountActions, teacherDisableReason } from '../src/teaching/learner-account-policy';
import { resolveLearnerInstanceTarget } from '../src/teaching/learner-instance-scope';
import { TeachingInstancesService } from '../src/teaching/teaching-instances.service';

const REPO_ROOT = path.resolve(__dirname, '../../..');

describe('D2-P1-3: Multi-class learner enrollment isolation and deterministic ordering', () => {
  const prevRbac = process.env.PLATFORM_RBAC_MODE;
  const prevIssuer = process.env.OIDC_ISSUER;

  beforeEach(() => {
    process.env.PLATFORM_RBAC_MODE = 'enforce';
    process.env.OIDC_ISSUER = 'https://sso.example.com/realms/cyber-range';
  });

  afterAll(() => {
    if (prevRbac === undefined) delete process.env.PLATFORM_RBAC_MODE;
    else process.env.PLATFORM_RBAC_MODE = prevRbac;
    if (prevIssuer === undefined) delete process.env.OIDC_ISSUER;
    else process.env.OIDC_ISSUER = prevIssuer;
  });

  it('orders classEnrollments deterministically in accountAccessInclude and scopes deadline triggers by classId in migration SQL', () => {
    expect(accountAccessInclude.classEnrollments.orderBy).toEqual([{ createdAt: 'asc' }, { id: 'asc' }]);

    const sql = fs.readFileSync(
      path.join(
        REPO_ROOT,
        'packages/database/prisma/migrations/20261228160000_scope_assessment_deadline_triggers_by_class/migration.sql',
      ),
      'utf8',
    );
    expect(sql).toContain('CREATE OR REPLACE FUNCTION "theory_assessment_cap_membership_deadline"()');
    expect(sql).toContain('task."classId" = NEW."classId"');
    expect(sql).toContain('CREATE OR REPLACE FUNCTION "theory_assessment_cap_class_deadline"()');
    expect(sql).toContain('IF NEW."deletedAt" IS NOT NULL');
    expect(sql).toContain('task."classId" = NEW."id"');
    expect(sql).toContain('GREATEST(');
  });

  it('learnerAccountActions requires all active classes for delete and matches exact disabling class for enable/disable (P1-1 & P1-2)', () => {
    const future = new Date(Date.now() + 86_400_000);
    const past = new Date(Date.now() - 60_000);
    const baseUser = {
      id: 'learner-1',
      lifecycleType: 'class_managed',
      cloudWorkspaceId: 'ws-1',
      role: 'user',
      isPlatformManager: false,
      oidcIssuer: process.env.OIDC_ISSUER!,
      oidcSubject: 'sub-1',
      status: 'active',
      accountDeletedAt: null,
      identitySyncVersion: 1,
      credentialVersion: 1,
      identityActiveOperationId: null,
      identityDisabledByOperationId: null,
      accessBlockReasons: [] as string[],
      roleAssignments: [
        { status: 'active', scopeType: 'platform', role: { key: 'learner', permissions: [{ permission: 'account.self.read' }] } },
      ],
      classTeacherSeats: [],
      classEnrollments: [
        { id: 'enr-a', classId: 'class-a', removedAt: null, legacyReviewRequired: false, class: { deletedAt: null, expiresAt: future, cloudWorkspaceId: 'ws-1' } },
        { id: 'enr-b', classId: 'class-b', removedAt: null, legacyReviewRequired: false, class: { deletedAt: null, expiresAt: future, cloudWorkspaceId: 'ws-1' } },
      ],
    };
    const grants = [
      {
        id: 'g-1',
        userId: 'teacher-b',
        roleKey: 'teacher',
        permissions: ['teaching.learner.disable', 'teaching.learner.enable', 'teaching.learner.reset_password', 'teaching.learner.delete'],
        scopeType: 'class' as const,
        scopeId: 'class-b',
        status: 'active' as const,
        userStatus: 'active' as const,
      },
      {
        id: 'g-2',
        userId: 'teacher-both',
        roleKey: 'teacher',
        permissions: ['teaching.learner.disable', 'teaching.learner.enable', 'teaching.learner.reset_password', 'teaching.learner.delete'],
        scopeType: 'workspace' as const,
        scopeId: 'ws-1',
        status: 'active' as const,
        userStatus: 'active' as const,
      },
    ];

    // Single-class teacher cannot delete a multi-class learner; dual-class teacher can
    expect(learnerAccountActions(baseUser, 'teacher-b', grants, new Set(['class-b'])).allowedActions.delete).toBe(false);
    expect(learnerAccountActions(baseUser, 'teacher-both', grants, new Set(['class-a', 'class-b'])).allowedActions.delete).toBe(true);

    // When disabled by class-b, no teacher can stack another disable, and only class-b's teacher (when class-b is unexpired) can enable
    const disabledByB = {
      ...baseUser,
      status: 'disabled',
      identityDisabledByOperationId: 'op-dis-b',
      accessBlockReasons: [teacherDisableReason('class-b')],
    };
    expect(learnerAccountActions(disabledByB, 'teacher-both', grants, new Set(['class-a'])).allowedActions).toMatchObject({
      disable: false,
      enable: false,
    });
    expect(learnerAccountActions(disabledByB, 'teacher-b', grants, new Set(['class-b'])).allowedActions).toMatchObject({
      disable: false,
      enable: true,
    });

    // If disabling class-b is expired while class-a is unexpired, enable must be false!
    const disabledByExpiredB = {
      ...disabledByB,
      classEnrollments: [
        baseUser.classEnrollments[0],
        { ...baseUser.classEnrollments[1], class: { deletedAt: null, expiresAt: past, cloudWorkspaceId: 'ws-1' } },
      ],
    };
    expect(learnerAccountActions(disabledByExpiredB, 'teacher-b', grants, new Set(['class-b'])).allowedActions.enable).toBe(false);
  });

  it('importCredentialAvailable matches a learner enrolled in the target class as their second class', () => {
    const future = new Date(Date.now() + 86_400_000);
    const op = {
      id: 'op-1',
      targetUserId: 'learner-1',
      type: 'learner_create',
      state: 'completed',
      issuer: process.env.OIDC_ISSUER!,
      externalSubject: 'sub-1',
      credentialVersion: 1,
      savedEncryptedCredential: 'enc',
      passwordSetAt: new Date(),
    } as any;
    const user = {
      id: 'learner-1',
      status: 'active',
      lifecycleType: 'class_managed',
      cloudWorkspaceId: 'ws-1',
      accountDeletedAt: null,
      accessBlockReasons: [],
      role: 'user',
      isPlatformManager: false,
      oidcIssuer: process.env.OIDC_ISSUER!,
      oidcSubject: 'sub-1',
      credentialVersion: 1,
      classTeacherSeats: [],
      roleAssignments: [
        {
          status: 'active',
          scopeType: 'platform',
          role: { key: 'learner', permissions: [{ permission: 'account.self.read' }] },
        },
      ],
      classEnrollments: [
        {
          id: 'enr-a',
          classId: 'class-a',
          username: 'stu-a',
          normalizedUsername: 'stu-a',
          removedAt: null,
          legacyReviewRequired: false,
          class: {
            id: 'class-a',
            deletedAt: null,
            expiresAt: future,
            cloudWorkspaceId: 'ws-1',
            cloudWorkspace: { id: 'ws-1', archivedAt: null, isReadOnly: false, accountUid: 'acc-1' },
          },
        },
        {
          id: 'enr-b',
          classId: 'class-b',
          username: 'stu-b',
          normalizedUsername: 'stu-b',
          removedAt: null,
          legacyReviewRequired: false,
          class: {
            id: 'class-b',
            deletedAt: null,
            expiresAt: future,
            cloudWorkspaceId: 'ws-1',
            cloudWorkspace: { id: 'ws-1', archivedAt: null, isReadOnly: false, accountUid: 'acc-1' },
          },
        },
      ],
    } as any;

    expect(importCredentialAvailable(op, user, 'teacher-b', 'class-b')).toBe(true);
    expect(importCredentialAvailable(op, user, 'teacher-c', 'class-c')).toBe(false);
  });

  it('resolveLearnerInstanceTarget validates target task classId and rejects expired Class B even when Class A is unexpired', async () => {
    const now = Date.now();
    const classAExpiry = new Date(now + 3_600_000).toISOString();
    const classBExpiry = new Date(now + 1_800_000).toISOString();
    const classBExpired = new Date(now - 60_000).toISOString();

    const makeTx = (classBExpiresAt: string) => ({
      $queryRaw: jest.fn(async () => [
        {
          id: 'learner-1',
          status: 'active',
          lifecycleType: 'class_managed',
          cloudWorkspaceId: 'ws-1',
          accountDeletedAt: null,
          accessBlockReasons: [],
          classDisabledByOperationId: null,
          identityDisabledByOperationId: null,
          oidcIssuer: process.env.OIDC_ISSUER!,
          oidcSubject: 'sub-1',
          enrollments: [
            {
              classId: 'class-a',
              username: 'stu-a',
              normalizedUsername: 'stu-a',
              removedAt: null,
              legacyReviewRequired: false,
              class: {
                id: 'class-a',
                name: 'Class A',
                code: 'A',
                expiresAt: classAExpiry,
                deletedAt: null,
                cloudWorkspaceId: 'ws-1',
                cloudWorkspace: { id: 'ws-1', archivedAt: null, isReadOnly: false, accountUid: 'acc-1' },
              },
            },
            {
              classId: 'class-b',
              username: 'stu-b',
              normalizedUsername: 'stu-b',
              removedAt: null,
              legacyReviewRequired: false,
              class: {
                id: 'class-b',
                name: 'Class B',
                code: 'B',
                expiresAt: classBExpiresAt,
                deletedAt: null,
                cloudWorkspaceId: 'ws-1',
                cloudWorkspace: { id: 'ws-1', archivedAt: null, isReadOnly: false, accountUid: 'acc-1' },
              },
            },
          ],
          roles: [
            { key: 'learner', permissions: ['module.assessment.access', 'learning.task.participate'] },
          ],
          overrides: [],
          pendingPhases: [],
        },
      ]),
      theoryAssessmentAttempt: {
        findFirst: jest.fn(async () => ({
          taskId: 'task-b',
          startedAt: new Date(now - 60_000),
          deadline: new Date(now + 3_600_000),
          paperSnapshot: {
            paperVersionId: 'pv-1',
            questions: [{ id: 'q-prac-1', type: 'practical' }],
          },
          participant: {
            task: {
              kind: 'practice',
              classId: 'class-b',
              opensAt: new Date(now - 120_000),
              closesAt: new Date(now + 3_600_000),
              paperVersionId: 'pv-1',
              questions: [{ id: 'q-prac-1', type: 'practical' }],
              environmentLimit: 2,
              class: { expiresAt: new Date(classBExpiresAt) },
            },
          },
        })),
      },
    });

    // Unexpired Class B practice task succeeds and uses Class B's expiry (not Class A's longer expiry)
    const ok = await resolveLearnerInstanceTarget(makeTx(classBExpiry) as any, 'learner-1', 'ws-1', {
      attemptId: 'att-b',
      paperItemId: 'q-prac-1',
    });
    expect(ok.classId).toBe('class-b');
    expect(ok.deadline.toISOString()).toBe(classBExpiry);

    // Expired Class B practice task is rejected even though Class A is unexpired
    await expect(
      resolveLearnerInstanceTarget(makeTx(classBExpired) as any, 'learner-1', 'ws-1', {
        attemptId: 'att-b',
        paperItemId: 'q-prac-1',
      }),
    ).rejects.toThrow(NotFoundException);
  });

  it('TeachingInstancesService.powerFacts resolves the instance class enrollment instead of classEnrollments[0]', async () => {
    const now = Date.now();
    const classAExpiry = new Date(now + 7_200_000);
    const classBExpiry = new Date(now + 1_800_000);
    const updatedAt = new Date(now - 60_000);
    const row = {
      id: 'inst-class-b',
      name: 'lab-b',
      status: 'running',
      cloudWorkspaceId: 'ws-1',
      cloudProvider: 'openstack',
      ownerUserId: 'learner-1',
      creatorUserId: 'learner-1',
      teachingAttemptId: 'att-b',
      teachingPaperItemId: 'q-1',
      instanceMode: 'single',
      singleInstanceConfig: {
        executionBackend: 'opentofu',
        hostKey: 'host',
        cloudAccountContextId: 'ctx-1',
        cloudAccountUid: 'acc-1',
        regionId: 'RegionOne',
      },
      singleInstanceBatchId: null,
      accessEntry: null,
      resourceSummary: { mode: 'opentofu', hostIds: { host: '22222222-2222-4222-8222-222222222222' } },
      powerControl: null,
      updatedAt,
      expiresAt: new Date(now + 7_200_000),
      teachingAttempt: {
        userId: 'learner-1',
        state: 'in_progress',
        startedAt: new Date(now - 60_000),
        deadline: new Date(now + 7_200_000),
        environmentCloseRequestedAt: null,
        participant: {
          revokedAt: null,
          task: {
            kind: 'practice',
            classId: 'class-b',
            paperVersionId: 'pv-1',
            publishedAt: new Date(now - 120_000),
            opensAt: new Date(now - 120_000),
            closesAt: new Date(now + 7_200_000),
            class: {
              deletedAt: null,
              cloudWorkspaceId: 'ws-1',
              expiresAt: classBExpiry,
              cloudWorkspace: { provider: 'openstack', accountUid: 'acc-1' },
            },
          },
        },
      },
      teachingPaperItem: { paperVersionId: 'pv-1', questionVersion: { type: 'practical' } },
      lastJob: null,
    };

    const tx = {
      cloudAccountContext: {
        findMany: jest.fn(async () => [
          {
            id: 'ctx-1',
            accountUid: 'acc-1',
            cloudWorkspaceId: 'ws-1',
            provider: 'openstack',
            regionId: 'RegionOne',
            updatedAt,
          },
        ]),
      },
      provisionJob: { findMany: jest.fn(async () => []) },
      platformUser: {
        findMany: jest.fn(async () => [
          {
            id: 'learner-1',
            status: 'active',
            lifecycleType: 'class_managed',
            cloudWorkspaceId: 'ws-1',
            accountDeletedAt: null,
            accessBlockReasons: [],
            oidcIssuer: process.env.OIDC_ISSUER!,
            oidcSubject: 'sub-1',
            roleAssignments: [
              {
                role: {
                  key: 'learner',
                  permissions: [{ permission: 'module.assessment.access' }, { permission: 'learning.task.participate' }],
                },
              },
            ],
            classEnrollments: [
              {
                id: 'enr-a',
                classId: 'class-a',
                username: 'stu-a',
                normalizedUsername: 'stu-a',
                removedAt: null,
                legacyReviewRequired: false,
                class: {
                  id: 'class-a',
                  deletedAt: null,
                  expiresAt: classAExpiry,
                  cloudWorkspaceId: 'ws-1',
                  cloudWorkspace: { id: 'ws-1', archivedAt: null, isReadOnly: false, accountUid: 'acc-1' },
                },
              },
              {
                id: 'enr-b',
                classId: 'class-b',
                username: 'stu-b',
                normalizedUsername: 'stu-b',
                removedAt: null,
                legacyReviewRequired: false,
                class: {
                  id: 'class-b',
                  deletedAt: null,
                  expiresAt: classBExpiry,
                  cloudWorkspaceId: 'ws-1',
                  cloudWorkspace: { id: 'ws-1', archivedAt: null, isReadOnly: false, accountUid: 'acc-1' },
                },
              },
            ],
          },
        ]),
      },
      identityProvisioning: { findMany: jest.fn(async () => []) },
    };

    const service = new TeachingInstancesService({} as any, {} as any, {} as any);
    const facts = await (service as any).powerFacts(tx, [row], 'reboot', undefined, true);
    expect(facts.has('inst-class-b')).toBe(true);
    expect(facts.get('inst-class-b').deadline).toBe(classBExpiry.getTime());
  });
});
