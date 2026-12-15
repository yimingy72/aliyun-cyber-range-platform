import { accountAccessIssue, type AccountAccessSnapshot } from '@aliyun-cyber-range/database/account-lifecycle';
import { currentClassIssue } from '../src/teaching/class-lifecycle-policy';
import { learnerAccountActions, ordinaryLearnerIssue } from '../src/teaching/learner-account-policy';
import { IdentityDirectoryPreRequestError, KeycloakAccountProvisioner } from '../src/identity/keycloak-account-provisioner';

describe('teaching users UX backend invariants', () => {
  const prevRbac = process.env.PLATFORM_RBAC_MODE;
  const prevIssuer = process.env.OIDC_ISSUER;

  beforeEach(() => {
    process.env.PLATFORM_RBAC_MODE = 'enforce';
    process.env.OIDC_ISSUER = 'https://issuer.example/realms/cyber-range';
  });

  afterEach(() => {
    process.env.PLATFORM_RBAC_MODE = prevRbac;
    process.env.OIDC_ISSUER = prevIssuer;
  });

  function makeEnrollment(id: string, classId: string, expiresAt: Date | null, workspaceId = 'ws-1') {
    return {
      id,
      classId,
      removedAt: null,
      legacyReviewRequired: false,
      username: 'learner_01',
      normalizedUsername: 'learner_01',
      class: {
        deletedAt: null,
        expiresAt,
        cloudWorkspaceId: workspaceId,
        cloudWorkspace: { archivedAt: null, isReadOnly: false, accountUid: 'uid-1' },
      },
    };
  }

  it('supports learners actively enrolled in multiple classes and stays active while any class is unexpired', () => {
    const future = new Date(Date.now() + 86_400_000);
    const past = new Date(Date.now() - 86_400_000);
    const baseAccount = {
      id: 'learner-1',
      status: 'active' as const,
      lifecycleType: 'class_managed' as const,
      cloudWorkspaceId: 'ws-1',
      role: 'user',
      isPlatformManager: false,
      oidcIssuer: process.env.OIDC_ISSUER!,
      oidcSubject: 'sub-1',
      accountDeletedAt: null,
      identitySyncVersion: 1,
      credentialVersion: 1,
      identityActiveOperationId: null,
      identityDisabledByOperationId: null,
      accessBlockReasons: [] as string[],
      roleAssignments: [{ status: 'active', scopeType: 'platform', role: { key: 'learner', permissions: [{ permission: 'account.self.read' }] } }],
      classTeacherSeats: [],
    };

    const multiActive = {
      ...baseAccount,
      classEnrollments: [makeEnrollment('e1', 'c1', past), makeEnrollment('e2', 'c2', future)],
    };
    expect(accountAccessIssue(multiActive as unknown as AccountAccessSnapshot)).toBeNull();
    expect(currentClassIssue(multiActive as unknown as AccountAccessSnapshot)).toBeNull();
    expect(ordinaryLearnerIssue(multiActive)).toBeNull();

    const grants = [{
      id: 'g1', userId: 'teacher-2', roleKey: 'teacher', status: 'active' as const, userStatus: 'active' as const,
      scopeType: 'class' as const, scopeId: 'c2',
      permissions: ['teaching.learner.reset_password', 'teaching.learner.disable', 'teaching.learner.delete'],
    }];
    expect(learnerAccountActions(multiActive, 'teacher-2', grants).allowedActions).toMatchObject({
      resetPassword: true, disable: true, delete: true,
    });

    const allExpired = {
      ...baseAccount,
      classEnrollments: [makeEnrollment('e1', 'c1', past), makeEnrollment('e2', 'c2', past)],
    };
    expect(accountAccessIssue(allExpired as unknown as AccountAccessSnapshot)).toBe('class_expired');
    expect(currentClassIssue(allExpired as unknown as AccountAccessSnapshot)).toBe('class_expired');

    const unassigned = { ...baseAccount, classEnrollments: [] };
    expect(accountAccessIssue(unassigned as unknown as AccountAccessSnapshot)).toBe('current_class_required');
    expect(currentClassIssue(unassigned as unknown as AccountAccessSnapshot)).toBe('class_unassigned');
  });

  it('throws IdentityDirectoryPreRequestError when provisioner config is missing before issuing POST /users', async () => {
    const prevClient = process.env.KEYCLOAK_PROVISIONER_CLIENT_ID;
    delete process.env.KEYCLOAK_PROVISIONER_CLIENT_ID;
    try {
      const provisioner = new KeycloakAccountProvisioner();
      await expect(provisioner.createUser({
        username: 'os_teacher_test',
        displayName: 'Test Teacher',
        temporaryPassword: 'TempPassword!123',
      })).rejects.toBeInstanceOf(IdentityDirectoryPreRequestError);
    } finally {
      if (prevClient !== undefined) process.env.KEYCLOAK_PROVISIONER_CLIENT_ID = prevClient;
    }
  });
});
