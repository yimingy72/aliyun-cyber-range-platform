import fs from 'node:fs';
import path from 'node:path';
import { NotFoundException } from '@nestjs/common';
import type { Prisma } from '@aliyun-cyber-range/database/generated/client';
import { accountAccessInclude } from '@aliyun-cyber-range/database/account-lifecycle';
import { assertAuthorizationManagers } from '../src/authorization/authorization-invariants';
import { importCredentialAvailable } from '../src/teaching/import-credential-policy';
import { learnerAccountActions, teacherDisableReason } from '../src/teaching/learner-account-policy';
import { resolveLearnerInstanceTarget } from '../src/teaching/learner-instance-scope';
import { TeachingInstancesService } from '../src/teaching/teaching-instances.service';
import { PRESET_ROLES, customizablePermissions } from '../src/authorization/permission-catalog';
import {
  assertCanRevoke,
  compareAccess,
  hasPermission,
  hasTeachingPermission,
  compatibleRoleScope,
  modulesFor,
  planLegacyMigration,
  type AccessGrant,
} from '../src/authorization/platform-access';

function grant(overrides: Partial<AccessGrant> & Pick<AccessGrant, 'roleKey' | 'scopeType' | 'scopeId'>): AccessGrant {
  return {
    id: overrides.id ?? `${overrides.roleKey}-${overrides.scopeId || 'platform'}`,
    userId: overrides.userId ?? 'user-1',
    permissions: overrides.permissions ?? [],
    status: overrides.status ?? 'active',
    userStatus: overrides.userStatus ?? 'active',
    ...overrides,
  };
}

describe('platform access decisions', () => {
  it('does not combine a write grant in one workspace with another workspace', () => {
    const grants = [grant({ roleKey: 'range_author', scopeType: 'workspace', scopeId: 'space-a' })];
    expect(hasPermission(grants, 'user-1', 'module.range.access', { type: 'workspace', id: 'space-a' })).toBe(true);
    expect(hasPermission(grants, 'user-1', 'module.range.access', { type: 'workspace', id: 'space-b' })).toBe(false);
  });

  it('keeps preset teacher permissions free of range authoring and role assignment', () => {
    expect(PRESET_ROLES.teacher.permissions).not.toContain('module.range.access');
    expect(PRESET_ROLES.teacher.permissions).not.toContain('iam.role.assign');
    expect(customizablePermissions(['iam.role.assign', 'platform.settings.manage', 'teaching.class.read'])).toEqual(['teaching.class.read']);
  });

  it('accepts scoped teaching roles and resolves class permissions only against their stored workspace', () => {
    const grants = [grant({ roleKey: 'teacher', scopeType: 'workspace', scopeId: 'space-a' }),
      grant({ roleKey: 'custom-reader', permissions: ['teaching.class.read'], scopeType: 'workspace', scopeId: 'space-b' })];
    expect(compatibleRoleScope('teacher', true, [], 'workspace', 'space-a')).toBe(true);
    expect(compatibleRoleScope('custom-reader', false, ['teaching.class.read'], 'workspace', 'space-b')).toBe(true);
    expect(hasTeachingPermission(grants, 'user-1', 'teaching.class.manage', 'space-a', 'class-a')).toBe(true);
    expect(hasTeachingPermission(grants, 'user-1', 'teaching.class.manage', 'space-b', 'class-b')).toBe(false);
    expect(hasTeachingPermission(grants, 'user-1', 'teaching.class.read', 'space-b', 'class-b')).toBe(true);
    expect(hasPermission(grants, 'user-1', 'range.instance.create', { type: 'workspace', id: 'space-a' })).toBe(false);
  });

  it('exposes teaching billing only to a verified workspace grant or platform administrator', () => {
    const workspace = { type: 'workspace', id: 'space-a' } as const;
    const fee = grant({ roleKey: 'fee-reader', scopeType: 'workspace', scopeId: workspace.id, permissions: ['teaching.billing.read'] });
    expect(hasPermission([fee], fee.userId, 'teaching.billing.read', workspace)).toBe(true);
    expect(hasPermission([fee], fee.userId, 'teaching.billing.read', { ...workspace, id: 'space-b' })).toBe(false);
    expect(hasPermission([{ ...fee, scopeType: 'platform', scopeId: '' }], fee.userId, 'teaching.billing.read', workspace)).toBe(false);
    expect(hasPermission([{ ...fee, scopeType: 'class' }], fee.userId, 'teaching.billing.read', workspace)).toBe(false);
    expect(hasPermission([{ ...fee, status: 'revoked' }], fee.userId, 'teaching.billing.read', workspace)).toBe(false);
    expect(hasPermission([{ ...fee, roleKey: 'platform_admin' }], fee.userId, 'teaching.billing.read', workspace)).toBe(false);
    expect(hasPermission([{ ...fee, roleKey: 'platform_admin', scopeType: 'platform', scopeId: '' }], fee.userId, 'teaching.billing.read', workspace)).toBe(true);
    expect(modulesFor([fee], fee.userId)).toEqual([]);
    expect(modulesFor([fee], fee.userId, workspace.id)).toEqual(['teaching']);
    expect(modulesFor([fee], fee.userId, 'space-b')).toEqual([]);
  });

  it('makes teaching billing customizable only in a workspace', () => {
    const billing = ['teaching.billing.read'];
    expect(customizablePermissions(billing)).toEqual(billing);
    expect(compatibleRoleScope('fee-reader', false, billing, 'workspace', 'space-a')).toBe(true);
    expect(compatibleRoleScope('fee-reader', false, billing, 'class', 'class-a')).toBe(false);
    expect(compatibleRoleScope('fee-reader', false, billing, 'platform', '')).toBe(false);
    expect(compatibleRoleScope('operator', false, [...billing, 'range.instance.read_all'], 'workspace', 'space-a')).toBe(true);
    expect(compatibleRoleScope('operator', false, [...billing, 'range.instance.read_all', 'teaching.class.read'], 'workspace', 'space-a')).toBe(false);
    for (const role of [PRESET_ROLES.teacher, PRESET_ROLES.teaching_admin, PRESET_ROLES.range_author, PRESET_ROLES.learner]) {
      expect(role.permissions).not.toContain('teaching.billing.read');
    }
  });

  it('protects the last active platform administrator', () => {
    const grants = [grant({ id: 'only-admin', userId: 'admin', roleKey: 'platform_admin', scopeType: 'platform', scopeId: '' })];
    expect(assertCanRevoke(grants, 'only-admin')).toEqual({ ok: false, code: 'last_platform_admin' });
    const revoked = grant({ id: 'old', userId: 'other', roleKey: 'platform_admin', scopeType: 'platform', scopeId: '', status: 'revoked' });
    expect(assertCanRevoke([...grants, revoked], 'only-admin').ok).toBe(false);
    expect(assertCanRevoke([...grants, grant({ id: 'second', userId: 'other', roleKey: 'platform_admin', scopeType: 'platform', scopeId: '' })], 'only-admin').ok).toBe(true);
  });

  it('counts a verified staff administrator and excludes an otherwise active class-managed administrator', async () => {
    const issuer = 'https://fixture.example/realms/platform';
    const env = jest.replaceProperty(process, 'env', { ...process.env, OIDC_ISSUER: issuer, PLATFORM_RBAC_MODE: 'enforce' });
    const account = { status: 'active', oidcIssuer: issuer, oidcSubject: 'subject', accessBlockReasons: [], cloudWorkspaceId: 'space-a' };
    const candidates = [{
      ...account, id: 'mixed-admin', lifecycleType: 'class_managed',
      classEnrollments: [{ normalizedUsername: 'mixed-admin', class: {
        expiresAt: new Date(Date.now() + 60_000), cloudWorkspaceId: 'space-a', cloudWorkspace: { accountUid: 'fixture-account' },
      } }],
    }];
    const findMany = jest.fn(async ({ where }: { where: Prisma.PlatformUserWhereInput }) =>
      candidates.filter(user => where.lifecycleType === undefined || where.lifecycleType === user.lifecycleType));
    const tx = { platformUser: { findMany }, identityProvisioning: { findMany: async () => [] },
      teachingClass: { findMany: async () => [] } } as unknown as Prisma.TransactionClient;
    try {
      await expect(assertAuthorizationManagers(tx, true, [])).rejects.toThrow('必须保留至少一位有效的平台管理员');
      expect(findMany).toHaveBeenCalledWith(expect.objectContaining({ where: {
        lifecycleType: 'staff', roleAssignments: { some: { status: 'active', scopeType: 'platform', scopeId: '', role: { key: 'platform_admin' } } },
      } }));
      candidates.push({ ...account, id: 'staff-admin', lifecycleType: 'staff', classEnrollments: [] });
      await expect(assertAuthorizationManagers(tx, true, [])).resolves.toEqual([]);
    } finally {
      env.restore();
    }
  });

  it('maps legacy accounts without changing their home workspace or adding teacher access', () => {
    expect(planLegacyMigration({
      id: 'admin', status: 'active', dbRole: 'user', dbWorkspaceId: 'space-a', isPlatformManager: false,
      keycloak: { role: 'admin', workspaceIds: [] },
    })).toMatchObject({
      assignments: [{ roleKey: 'platform_admin', scopeType: 'platform', scopeId: '', source: 'keycloak' }],
      memberships: [{ cloudWorkspaceId: 'space-a' }],
    });
    expect(planLegacyMigration({
      id: 'author', status: 'active', dbRole: 'user', dbWorkspaceId: 'space-a', isPlatformManager: false,
      keycloak: { role: 'user', workspaceIds: ['space-a'] },
    }).assignments).toEqual([expect.objectContaining({ roleKey: 'range_author', scopeId: 'space-a' })]);
    const mismatch = planLegacyMigration({
      id: 'mismatch', status: 'active', dbRole: 'user', dbWorkspaceId: 'space-a', isPlatformManager: false,
      keycloak: { role: 'user', workspaceIds: ['space-b'] },
    });
    expect(mismatch.assignments).toEqual([]);
    expect(mismatch.reports).toEqual([{ userId: 'mismatch', code: 'workspace_mismatch' }]);
    expect(planLegacyMigration({
      id: 'disabled', status: 'disabled', dbRole: 'admin', dbWorkspaceId: null, isPlatformManager: true,
    })).toMatchObject({ assignments: [], reports: [{ code: 'disabled_kept' }] });
  });

  it('records a shadow difference without treating it as an allow', () => {
    const profile = { id: 'admin', role: 'admin' as const, status: 'active' as const, isPlatformManager: true, cloudWorkspaceId: null };
    const comparison = compareAccess(profile, [], 'platform.settings.manage', { type: 'platform' });
    expect(comparison).toMatchObject({ legacy: true, platform: false, match: false });
    expect(modulesFor([grant({ userId: 'learner', roleKey: 'learner', scopeType: 'platform', scopeId: '' })], 'learner')).toEqual(['assessment']);
  });
});

describe('multi-class learner enrollment isolation and deterministic ordering', () => {
  const prevRbac = process.env.PLATFORM_RBAC_MODE;
  const prevIssuer = process.env.OIDC_ISSUER;
  beforeEach(() => {
    process.env.PLATFORM_RBAC_MODE = 'enforce';
    process.env.OIDC_ISSUER = 'https://sso.example.com/realms/cyber-range';
  });
  afterAll(() => {
    if (prevRbac === undefined) delete process.env.PLATFORM_RBAC_MODE; else process.env.PLATFORM_RBAC_MODE = prevRbac;
    if (prevIssuer === undefined) delete process.env.OIDC_ISSUER; else process.env.OIDC_ISSUER = prevIssuer;
  });

  it('orders classEnrollments deterministically and scopes deadline triggers by classId in migration SQL', () => {
    expect(accountAccessInclude.classEnrollments.orderBy).toEqual([{ createdAt: 'asc' }, { id: 'asc' }]);
    const sql = fs.readFileSync(
      path.resolve(__dirname, '../../../packages/database/prisma/migrations/20261228160000_scope_assessment_deadline_triggers_by_class/migration.sql'),
      'utf8',
    );
    expect(sql).toContain('CREATE OR REPLACE FUNCTION "theory_assessment_cap_membership_deadline"()');
    expect(sql).toContain('task."classId" = NEW."classId"');
    expect(sql).toContain('CREATE OR REPLACE FUNCTION "theory_assessment_cap_class_deadline"()');
    expect(sql).toContain('IF NEW."deletedAt" IS NOT NULL');
    expect(sql).toContain('task."classId" = NEW."id"');
    expect(sql).toContain('GREATEST(');
  });

  it('enforces multi-class delete/disable/enable rules and second-class import credential lookup', () => {
    const future = new Date(Date.now() + 86_400_000);
    const past = new Date(Date.now() - 60_000);
    const mkClass = (id: string, expiresAt: Date) => ({
      id, deletedAt: null, expiresAt, cloudWorkspaceId: 'ws-1',
      cloudWorkspace: { id: 'ws-1', archivedAt: null, isReadOnly: false, accountUid: 'acc-1' },
    });
    const baseUser: any = {
      id: 'learner-1', lifecycleType: 'class_managed', cloudWorkspaceId: 'ws-1', role: 'user', isPlatformManager: false,
      oidcIssuer: process.env.OIDC_ISSUER!, oidcSubject: 'sub-1', status: 'active', accountDeletedAt: null,
      identitySyncVersion: 1, credentialVersion: 1, identityActiveOperationId: null, identityDisabledByOperationId: null,
      accessBlockReasons: [], classTeacherSeats: [],
      roleAssignments: [{ status: 'active', scopeType: 'platform', role: { key: 'learner', permissions: [{ permission: 'account.self.read' }] } }],
      classEnrollments: [
        { id: 'enr-a', classId: 'class-a', username: 'stu-a', normalizedUsername: 'stu-a', removedAt: null, legacyReviewRequired: false, class: mkClass('class-a', future) },
        { id: 'enr-b', classId: 'class-b', username: 'stu-b', normalizedUsername: 'stu-b', removedAt: null, legacyReviewRequired: false, class: mkClass('class-b', future) },
      ],
    };
    const perms = ['teaching.learner.disable', 'teaching.learner.enable', 'teaching.learner.reset_password', 'teaching.learner.delete'];
    const grants = [
      grant({ id: 'g-1', userId: 'teacher-b', roleKey: 'teacher', permissions: perms, scopeType: 'class', scopeId: 'class-b' }),
      grant({ id: 'g-2', userId: 'teacher-both', roleKey: 'teacher', permissions: perms, scopeType: 'workspace', scopeId: 'ws-1' }),
    ];

    expect(learnerAccountActions(baseUser, 'teacher-b', grants, new Set(['class-b'])).allowedActions.delete).toBe(false);
    expect(learnerAccountActions(baseUser, 'teacher-both', grants, new Set(['class-a', 'class-b'])).allowedActions.delete).toBe(true);

    const disabledByB = { ...baseUser, status: 'disabled', identityDisabledByOperationId: 'op-dis-b', accessBlockReasons: [teacherDisableReason('class-b')] };
    expect(learnerAccountActions(disabledByB, 'teacher-both', grants, new Set(['class-a'])).allowedActions).toMatchObject({ disable: false, enable: false });
    expect(learnerAccountActions(disabledByB, 'teacher-b', grants, new Set(['class-b'])).allowedActions).toMatchObject({ disable: false, enable: true });
    const disabledByExpiredB = { ...disabledByB, classEnrollments: [baseUser.classEnrollments[0], { ...baseUser.classEnrollments[1], class: mkClass('class-b', past) }] };
    expect(learnerAccountActions(disabledByExpiredB, 'teacher-b', grants, new Set(['class-b'])).allowedActions.enable).toBe(false);

    const op: any = { id: 'op-1', targetUserId: 'learner-1', type: 'learner_create', state: 'completed', issuer: process.env.OIDC_ISSUER!, externalSubject: 'sub-1', credentialVersion: 1, savedEncryptedCredential: 'enc', passwordSetAt: new Date() };
    expect(importCredentialAvailable(op, baseUser, 'teacher-b', 'class-b')).toBe(true);
    expect(importCredentialAvailable(op, baseUser, 'teacher-c', 'class-c')).toBe(false);
  });

  it('resolves exact target classId in resolveLearnerInstanceTarget and TeachingInstancesService.powerFacts', async () => {
    const now = Date.now();
    const classAExpiry = new Date(now + 7_200_000);
    const classBExpiry = new Date(now + 1_800_000);
    const classBExpired = new Date(now - 60_000);
    const mkEnrollment = (id: string, exp: Date) => ({
      id: `enr-${id}`, classId: id, username: `stu-${id}`, normalizedUsername: `stu-${id}`, removedAt: null, legacyReviewRequired: false,
      class: { id, name: id, code: id, expiresAt: exp, deletedAt: null, cloudWorkspaceId: 'ws-1', cloudWorkspace: { id: 'ws-1', archivedAt: null, isReadOnly: false, accountUid: 'acc-1' } },
    });
    const makeTx = (expB: Date) => ({
      $queryRaw: jest.fn(async () => [{
        id: 'learner-1', status: 'active', lifecycleType: 'class_managed', cloudWorkspaceId: 'ws-1', accountDeletedAt: null, accessBlockReasons: [],
        classDisabledByOperationId: null, identityDisabledByOperationId: null, oidcIssuer: process.env.OIDC_ISSUER!, oidcSubject: 'sub-1',
        enrollments: [
          { ...mkEnrollment('class-a', classAExpiry), class: { ...mkEnrollment('class-a', classAExpiry).class, expiresAt: classAExpiry.toISOString() } },
          { ...mkEnrollment('class-b', expB), class: { ...mkEnrollment('class-b', expB).class, expiresAt: expB.toISOString() } },
        ],
        roles: [{ key: 'learner', permissions: ['module.assessment.access', 'learning.task.participate'] }],
        overrides: [], pendingPhases: [],
      }]),
      theoryAssessmentAttempt: {
        findFirst: jest.fn(async () => ({
          taskId: 'task-b', startedAt: new Date(now - 60_000), deadline: new Date(now + 3_600_000),
          paperSnapshot: { paperVersionId: 'pv-1', questions: [{ id: 'q-prac-1', type: 'practical' }] },
          participant: { task: { kind: 'practice', classId: 'class-b', opensAt: new Date(now - 120_000), closesAt: new Date(now + 3_600_000), paperVersionId: 'pv-1', questions: [{ id: 'q-prac-1', type: 'practical' }], environmentLimit: 2, class: { expiresAt: expB } } },
        })),
      },
    });
    const ok = await resolveLearnerInstanceTarget(makeTx(classBExpiry) as any, 'learner-1', 'ws-1', { attemptId: 'att-b', paperItemId: 'q-prac-1' });
    expect(ok.classId).toBe('class-b');
    expect(ok.deadline.toISOString()).toBe(classBExpiry.toISOString());
    await expect(resolveLearnerInstanceTarget(makeTx(classBExpired) as any, 'learner-1', 'ws-1', { attemptId: 'att-b', paperItemId: 'q-prac-1' })).rejects.toThrow(NotFoundException);

    const updatedAt = new Date(now - 60_000);
    const row = {
      id: 'inst-class-b', name: 'lab-b', status: 'running', cloudWorkspaceId: 'ws-1', cloudProvider: 'openstack', ownerUserId: 'learner-1', creatorUserId: 'learner-1',
      teachingAttemptId: 'att-b', teachingPaperItemId: 'q-1', instanceMode: 'single',
      singleInstanceConfig: { executionBackend: 'opentofu', hostKey: 'host', cloudAccountContextId: 'ctx-1', cloudAccountUid: 'acc-1', regionId: 'RegionOne' },
      singleInstanceBatchId: null, accessEntry: null, resourceSummary: { mode: 'opentofu', hostIds: { host: '22222222-2222-4222-8222-222222222222' } },
      powerControl: null, updatedAt, expiresAt: classAExpiry, lastJob: null,
      teachingAttempt: {
        userId: 'learner-1', state: 'in_progress', startedAt: updatedAt, deadline: classAExpiry, environmentCloseRequestedAt: null,
        participant: { revokedAt: null, task: { kind: 'practice', classId: 'class-b', paperVersionId: 'pv-1', publishedAt: updatedAt, opensAt: updatedAt, closesAt: classAExpiry, class: { deletedAt: null, cloudWorkspaceId: 'ws-1', expiresAt: classBExpiry, cloudWorkspace: { provider: 'openstack', accountUid: 'acc-1' } } } },
      },
      teachingPaperItem: { paperVersionId: 'pv-1', questionVersion: { type: 'practical' } },
    };
    const powerTx = {
      cloudAccountContext: { findMany: jest.fn(async () => [{ id: 'ctx-1', accountUid: 'acc-1', cloudWorkspaceId: 'ws-1', provider: 'openstack', regionId: 'RegionOne', updatedAt }]) },
      provisionJob: { findMany: jest.fn(async () => []) },
      identityProvisioning: { findMany: jest.fn(async () => []) },
      platformUser: { findMany: jest.fn(async () => [{ id: 'learner-1', status: 'active', lifecycleType: 'class_managed', cloudWorkspaceId: 'ws-1', accountDeletedAt: null, accessBlockReasons: [], oidcIssuer: process.env.OIDC_ISSUER!, oidcSubject: 'sub-1', roleAssignments: [{ role: { key: 'learner', permissions: [{ permission: 'module.assessment.access' }, { permission: 'learning.task.participate' }] } }], classEnrollments: [mkEnrollment('class-a', classAExpiry), mkEnrollment('class-b', classBExpiry)] }]) },
    };
    const facts = await (new TeachingInstancesService({} as any, {} as any, {} as any) as any).powerFacts(powerTx, [row], 'reboot', undefined, true);
    expect(facts.get('inst-class-b').deadline).toBe(classBExpiry.getTime());
  });
});
