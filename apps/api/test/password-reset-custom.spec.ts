import { BadRequestException, Logger } from '@nestjs/common';
import { AdminUsersService } from '../src/admin/admin-users.service';
import { KeycloakAdminService } from '../src/admin/keycloak-admin.service';
import { runInCloudWorkspace } from '../src/auth/cloud-workspace-scope';
import {
  decryptIdentityCredential,
  encryptIdentityCredential,
  generateRandomPassword,
  identityPassword,
  identityPasswordInputIssue,
  localPasswordPolicyIssue,
} from '../src/identity/identity-credential';
import { PlatformAccountsService } from '../src/identity/platform-accounts.service';
import { TeachingLearnerLifecycleService } from '../src/teaching/teaching-learner-lifecycle.service';

const workspace = {
  cloudWorkspaceId: 'workspace-a',
  provider: 'alibaba_cloud' as const,
  accountUid: 'synthetic-account-a',
};

describe('custom and random password reset contracts', () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    process.env.IDENTITY_CREDENTIAL_ENCRYPTION_KEY = 'ef'.repeat(32);
    process.env.OIDC_ISSUER = 'https://issuer.test/realms/cyber-range';
    process.env.PLATFORM_RBAC_MODE = 'enforce';
  });

  afterEach(() => {
    process.env = { ...originalEnv };
    jest.restoreAllMocks();
  });

  it('rejects whitespace-only, ASCII control chars, overlong, and isolated-surrogate passwords with 400-level issue', () => {
    expect(identityPasswordInputIssue('')).toBeNull();
    expect(identityPasswordInputIssue('   ')).toContain('空白');
    expect(identityPasswordInputIssue('\t\n')).toContain('空白');
    expect(identityPasswordInputIssue('Valid123!\n')).toContain('控制字符');
    expect(identityPasswordInputIssue('Valid123!\r')).toContain('控制字符');
    expect(identityPasswordInputIssue('Valid\t123!')).toContain('控制字符');
    expect(identityPasswordInputIssue('Valid\x7f123!')).toContain('控制字符');
    expect(identityPasswordInputIssue('a'.repeat(257))).toBeTruthy();
    expect(identityPasswordInputIssue('Valid123!\0')).toBeTruthy();
    expect(identityPasswordInputIssue('Valid123!\uD800')).toBeTruthy();
    expect(identityPasswordInputIssue('CustomReset!2026')).toBeNull();

    expect(() => identityPassword('   ')).toThrow(BadRequestException);
    expect(() => identityPassword('Valid\nPass1!')).toThrow(BadRequestException);
    expect(() => identityPassword('Valid\tPass1!')).toThrow(BadRequestException);
    expect(() => identityPassword('x'.repeat(257))).toThrow(BadRequestException);
    expect(() => identityPassword('abc\0def')).toThrow(BadRequestException);
    expect(() => identityPassword('abc\uD800')).toThrow(BadRequestException);

    expect(localPasswordPolicyIssue('short1')).toContain('8 位');
    expect(localPasswordPolicyIssue('onlyletters')).toContain('至少两类');
    expect(localPasswordPolicyIssue('ValidPass1')).toBeNull();

    const randomFromEmpty = identityPassword('');
    const randomFromUndefined = identityPassword(undefined);
    expect(randomFromEmpty.length).toBeGreaterThanOrEqual(16);
    expect(randomFromUndefined.length).toBeGreaterThanOrEqual(16);
    expect(randomFromEmpty).not.toBe(randomFromUndefined);
  });

  it('maps Keycloak HTTP 400 password-policy rejection in resetUserPassword to BadRequestException', async () => {
    process.env.KEYCLOAK_ADMIN_BASE_URL = 'https://kc.test';
    process.env.KEYCLOAK_ADMIN_CLIENT_ID = 'admin-cli';
    process.env.KEYCLOAK_ADMIN_CLIENT_SECRET = 'secret';
    process.env.KEYCLOAK_REALM = 'cyber-range';
    const fetchSpy = jest.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(JSON.stringify({ access_token: 'kc-token', expires_in: 60 }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ errorMessage: 'Invalid password' }), { status: 400 }));

    const kc = new KeycloakAdminService();
    await expect(kc.resetUserPassword({ subject: 'sub-1', password: 'weak' })).rejects.toThrow(BadRequestException);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it('generates strong random passwords containing all four character classes', () => {
    const generated = generateRandomPassword();
    expect(generated.length).toBe(16);
    expect(/[A-Z]/.test(generated)).toBe(true);
    expect(/[a-z]/.test(generated)).toBe(true);
    expect(/[0-9]/.test(generated)).toBe(true);
    expect(/[!@#$%&*\-_]/.test(generated)).toBe(true);
  });

  describe('AdminUsersService.resetUserPassword', () => {
    const userRecord = {
      id: 'user-1',
      username: 'teacher-1',
      loginUsername: 'teacher-1',
      cloudWorkspaceId: 'workspace-a',
      isPlatformManager: false,
      passwordHash: 'old-hash',
      role: 'user' as const,
      status: 'active' as const,
      oidcSubject: 'subject-teacher-1',
      oidcIssuer: 'https://issuer.test/realms/cyber-range',
      createdAt: new Date(),
      updatedAt: new Date(),
    };

    function createService() {
      const keycloak = { resetUserPassword: jest.fn(async (_input: { subject: string; password: string }) => undefined) };
      const repository = {
        getPlatformUserById: jest.fn(async () => ({ ...userRecord })),
        updatePlatformUser: jest.fn(async (_id: string, data: { passwordHash: string }) => ({ ...userRecord, ...data })),
      };
      const prisma = { $transaction: jest.fn() };
      return {
        keycloak,
        repository,
        service: new AdminUsersService(repository as never, prisma as never, keycloak as never),
      };
    }

    it('generates a random strong password when omitted or empty string without leaking it in logs or response', async () =>
      runInCloudWorkspace(workspace, async () => {
        const logSpy = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
        const warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
        const { keycloak, service } = createService();

        const resOmitted = await service.resetUserPassword(userRecord.id);
        const resEmpty = await service.resetUserPassword(userRecord.id, '');

        expect(keycloak.resetUserPassword).toHaveBeenCalledTimes(2);
        const firstPwd = keycloak.resetUserPassword.mock.calls[0]![0].password;
        const secondPwd = keycloak.resetUserPassword.mock.calls[1]![0].password;
        expect(firstPwd.length).toBeGreaterThanOrEqual(12);
        expect(secondPwd.length).toBeGreaterThanOrEqual(12);
        expect(firstPwd).not.toBe(secondPwd);
        expect(JSON.stringify(resOmitted)).not.toContain(firstPwd);
        expect(JSON.stringify(resEmpty)).not.toContain(secondPwd);
        expect(JSON.stringify(logSpy.mock.calls)).not.toContain(firstPwd);
        expect(JSON.stringify(warnSpy.mock.calls)).not.toContain(firstPwd);
      }));

    it('sets a valid custom password and rejects malformed custom passwords with HTTP 400 before touching Keycloak', async () =>
      runInCloudWorkspace(workspace, async () => {
        const { keycloak, repository, service } = createService();

        await expect(service.resetUserPassword(userRecord.id, '   ')).rejects.toThrow(BadRequestException);
        await expect(service.resetUserPassword(userRecord.id, 'Bad\nPass1!')).rejects.toThrow(BadRequestException);
        await expect(service.resetUserPassword(userRecord.id, 'x'.repeat(257))).rejects.toThrow(BadRequestException);
        await expect(service.resetUserPassword(userRecord.id, 'Bad\0Pass!')).rejects.toThrow(BadRequestException);
        expect(keycloak.resetUserPassword).not.toHaveBeenCalled();

        const custom = 'CustomTeacher!2026';
        const result = await service.resetUserPassword(userRecord.id, custom);
        expect(keycloak.resetUserPassword).toHaveBeenCalledWith({
          subject: userRecord.oidcSubject,
          password: custom,
        });
        expect(repository.updatePlatformUser).toHaveBeenCalledTimes(1);
        expect(JSON.stringify(result)).not.toContain(custom);
      }));

    it('enforces local password policy fallback when oidcSubject is absent', async () =>
      runInCloudWorkspace(workspace, async () => {
        const localUser = { ...userRecord, oidcSubject: null };
        const keycloak = { resetUserPassword: jest.fn(async () => undefined) };
        const repository = {
          getPlatformUserById: jest.fn(async () => ({ ...localUser })),
          updatePlatformUser: jest.fn(async (_id: string, data: { passwordHash: string }) => ({ ...localUser, ...data })),
        };
        const service = new AdminUsersService(repository as never, { $transaction: jest.fn() } as never, keycloak as never);

        await expect(service.resetUserPassword(localUser.id, 'short1')).rejects.toThrow(BadRequestException);
        await expect(service.resetUserPassword(localUser.id, 'alllowercase')).rejects.toThrow(BadRequestException);
        expect(repository.updatePlatformUser).not.toHaveBeenCalled();

        await expect(service.resetUserPassword(localUser.id, 'LocalStrong1!')).resolves.toMatchObject({ id: localUser.id });
        expect(repository.updatePlatformUser).toHaveBeenCalledTimes(1);
      }));
  });

  describe('PlatformAccountsService.password (teacher & platform accounts)', () => {
    function buildPlatformMock() {
      const operations = new Map<string, Record<string, unknown>>();
      const audits: Array<Record<string, unknown>> = [];
      const teacherUser = {
        id: 'teacher-1',
        username: 'teacher1',
        loginUsername: 'teacher1',
        displayName: '张老师',
        status: 'active',
        role: 'user',
        isPlatformManager: false,
        lifecycleType: 'staff',
        cloudWorkspaceId: 'space-a',
        accountDeletedAt: null,
        oidcIssuer: 'https://issuer.test/realms/cyber-range',
        oidcSubject: 'sub-teacher-1',
        accessBlockReasons: [] as string[],
        identitySyncVersion: 1,
        identityProfileVersion: 1,
        credentialVersion: 1,
        identityActiveOperationId: null as string | null,
        classEnrollments: [],
        classTeacherSeats: [],
        roleAssignments: [],
        cloudWorkspace: { id: 'space-a', displayName: '教学空间 A', provider: 'alibaba_cloud' },
      };
      const actorUser = {
        ...teacherUser,
        id: 'admin-1',
        username: 'admin',
        loginUsername: 'admin',
        displayName: '管理员',
        oidcSubject: 'sub-admin-1',
        isPlatformManager: true,
        selectedCloudWorkspaceId: 'space-a',
      };
      const workspaceRow = { id: 'space-a', archivedAt: null, isReadOnly: false, accountUid: 'uid-a' };

      const tx = {
        $executeRaw: jest.fn(async () => 1),
        platformUser: {
          findUnique: jest.fn(async ({ where }: { where: { id: string } }) =>
            where.id === 'admin-1' ? { ...actorUser } : where.id === 'teacher-1' ? { ...teacherUser } : null,
          ),
          findUniqueOrThrow: jest.fn(async ({ where }: { where: { id: string } }) =>
            where.id === 'admin-1' ? { ...actorUser } : { ...teacherUser },
          ),
          findFirst: jest.fn(async ({ where }: { where: { id?: string } }) =>
            where.id === 'teacher-1' ? { ...teacherUser } : null,
          ),
          count: jest.fn(async () => 1),
          update: jest.fn(async ({ data }: { data: Record<string, unknown> }) => {
            if (data.identitySyncVersion && typeof data.identitySyncVersion === 'object') teacherUser.identitySyncVersion += 1;
            if (data.credentialVersion && typeof data.credentialVersion === 'object') teacherUser.credentialVersion += 1;
            if ('identityActiveOperationId' in data) teacherUser.identityActiveOperationId = data.identityActiveOperationId as string | null;
            if ('accessBlockReasons' in data) teacherUser.accessBlockReasons = data.accessBlockReasons as string[];
            return { ...teacherUser };
          }),
        },
        cloudWorkspace: {
          findUnique: jest.fn(async () => workspaceRow),
          findFirst: jest.fn(async () => workspaceRow),
        },
        identityProvisioning: {
          findFirst: jest.fn(async () => null),
          findMany: jest.fn(async () => []),
        },
        teachingClass: {
          findMany: jest.fn(async () => []),
        },
        classIdentityOperation: { count: jest.fn(async () => 0) },
        userRoleAssignment: { count: jest.fn(async () => 0) },
        identityAccountOperation: {
          findUnique: jest.fn(async ({ where }: { where: { id: string } }) => operations.get(where.id) ?? null),
          findUniqueOrThrow: jest.fn(async ({ where }: { where: { id: string } }) => operations.get(where.id)!),
          findFirst: jest.fn(async ({ where }: { where?: { id?: { not?: string }; type?: { in?: string[] } } } = {}) => {
            const list = [...operations.values()].filter(op => {
              if (where?.id?.not && op.id === where.id.not) return false;
              if (where?.type?.in && !where.type.in.includes(String(op.type))) return false;
              return true;
            });
            return list.at(-1) ?? null;
          }),
          count: jest.fn(async ({ where }: { where?: { state?: { notIn?: string[] } } }) => {
            if (where?.state?.notIn) {
              return [...operations.values()].filter(op => !where.state!.notIn!.includes(String(op.state))).length;
            }
            return operations.size;
          }),
          create: jest.fn(async ({ data }: { data: Record<string, unknown> }) => {
            const now = new Date();
            const row = {
              state: 'queued',
              stage: 'intent',
              errorCode: null,
              executionToken: null,
              leaseExpiresAt: null,
              savedEncryptedCredential: null,
              passwordSetAt: null,
              credentialClaimedAt: null,
              credentialMaterialExpiresAt: null,
              credentialReadyAt: null,
              createdAt: now,
              updatedAt: now,
              ...data,
            };
            operations.set(String(data.id), row);
            return row;
          }),
          update: jest.fn(async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
            const next = { ...operations.get(where.id)!, ...data, updatedAt: new Date() };
            operations.set(where.id, next);
            return next;
          }),
          updateMany: jest.fn(async ({ where, data }: { where: { id?: string; targetUserId?: string }; data: Record<string, unknown> }) => {
            if (where.id && operations.has(where.id)) {
              const next = { ...operations.get(where.id)!, ...data, updatedAt: new Date() };
              operations.set(where.id, next);
              return { count: 1 };
            }
            return { count: 0 };
          }),
        },
        platformAuditEvent: {
          create: jest.fn(async ({ data }: { data: Record<string, unknown> }) => {
            audits.push(data);
            return data;
          }),
        },
      };

      const prisma = {
        ...tx,
        $transaction: jest.fn(async (work: (client: typeof tx) => Promise<unknown>) => work(tx)),
      };
      const access = {
        teaching: jest.fn(async () => ({
          ok: true,
          grants: [{ userId: 'admin-1', roleKey: 'platform_admin', permissions: ['teaching.teacher.manage', 'module.teaching.access'], scopeType: 'platform', scopeId: '', status: 'active', userStatus: 'active' }],
        })),
        grants: jest.fn(async () => [
          { userId: 'admin-1', roleKey: 'platform_admin', permissions: ['platform.admin'], scopeType: 'platform', scopeId: '', status: 'active', userStatus: 'active' },
        ]),
      };
      const directory = {
        getUser: jest.fn(async (subject: string) => ({
          id: subject,
          username: subject === 'sub-admin-1' ? 'admin' : 'teacher1',
          displayName: subject === 'sub-admin-1' ? '管理员' : '张老师',
          enabled: true,
          protectedIdentity: false,
        })),
        learnerIdentity: jest.fn(async (subject: string) => ({
          id: subject,
          username: 'teacher1',
          displayName: '张老师',
          enabled: true,
          protectedIdentity: false,
        })),
        resetPassword: jest.fn(async (_subject: string, _password: string) => undefined),
        logout: jest.fn(async () => undefined),
      };
      const request = {
        headers: { 'x-cloud-workspace-id': 'space-a' },
        adminUser: { id: 'admin-1', username: 'admin', role: 'admin', isPlatformManager: true },
        authContext: { source: 'web', oauthClientId: 'platform-web' },
      } as never;

      const service = new PlatformAccountsService(prisma as never, access as never, directory as never);
      return { service, directory, operations, audits, request };
    }

    it('supports custom password reset, saves encrypted password readable afterwards, and keeps plaintext out of audits and responses', async () => {
      const { service, directory, operations, audits, request } = buildPlatformMock();
      const custom = 'TeacherCustom!2026';

      const receipt = await service.password(request, 'teacher-1', { operationId: 'op-teacher-custom-1', password: custom }, 'space-a');
      expect(receipt.status).toBe('completed');
      expect(receipt.credentialAvailable).toBe(true);
      expect(directory.resetPassword).toHaveBeenCalledWith('sub-teacher-1', custom);
      expect(directory.logout).toHaveBeenCalledWith('sub-teacher-1');

      // Plaintext must never appear in operation DTO, stored row, or audit events
      expect(JSON.stringify(receipt)).not.toContain(custom);
      expect(JSON.stringify(operations.get('op-teacher-custom-1'))).not.toContain(custom);
      expect(JSON.stringify(audits)).not.toContain(custom);

      // Saved password must be readable through the teacher credential endpoint
      const record = await service.credential(request, 'op-teacher-custom-1', 'space-a');
      expect(record).toMatchObject({
        operationId: 'op-teacher-custom-1',
        userId: 'teacher-1',
        username: 'teacher1',
        password: custom,
        passwordMeaning: 'platform_last_set',
      });
    });

    it('generates random password when password is omitted or empty, and rejects invalid password with 400', async () => {
      const { service, directory, request } = buildPlatformMock();

      await expect(
        service.password(request, 'teacher-1', { operationId: 'op-teacher-bad-1', password: '   ' }, 'space-a'),
      ).rejects.toThrow(BadRequestException);
      expect(directory.resetPassword).not.toHaveBeenCalled();

      const receipt = await service.password(request, 'teacher-1', { operationId: 'op-teacher-rand-1', password: '' }, 'space-a');
      expect(receipt.status).toBe('completed');
      expect(directory.resetPassword).toHaveBeenCalledTimes(1);
      const generated = directory.resetPassword.mock.calls[0]![1];
      expect(generated.length).toBeGreaterThanOrEqual(16);
      expect(JSON.stringify(receipt)).not.toContain(generated);

      const saved = await service.credential(request, 'op-teacher-rand-1', 'space-a');
      expect(saved.password).toBe(generated);
    });
  });

  describe('TeachingLearnerLifecycleService.password validation & encryption', () => {
    it('rejects non-string or invalid password payloads before mutating Keycloak', async () => {
      const directory = { resetPassword: jest.fn(), logout: jest.fn(), learnerIdentity: jest.fn() };
      const prisma = {
        $transaction: jest.fn(),
        identityAccountOperation: { findUnique: jest.fn() },
      };
      const service = new TeachingLearnerLifecycleService(prisma as never, {} as never, {} as never, directory as never);
      const request = {
        headers: {},
        adminUser: { id: 'teacher-1', username: 'teacher', role: 'user', isPlatformManager: false },
        authContext: { source: 'web', oauthClientId: 'platform-web' },
      } as never;

      await expect(
        service.password(request, 'learner-1', { operationId: 'short', expectedVersion: 1, password: 'Valid!123' }, 'space-a'),
      ).rejects.toThrow(BadRequestException);
      expect(directory.resetPassword).not.toHaveBeenCalled();

      // Verify AES-256-GCM envelope keeps custom password encrypted and round-trippable
      const aad = JSON.stringify({ operationId: 'op-learner-1', userId: 'learner-1', purpose: 'learner_password', version: 2 });
      const encrypted = encryptIdentityCredential(aad, 'LearnerCustom!2026');
      expect(encrypted).not.toContain('LearnerCustom!2026');
      expect(decryptIdentityCredential(aad, encrypted)).toBe('LearnerCustom!2026');
    });
  });
});
