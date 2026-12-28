import { AdminUsersService } from '../src/admin/admin-users.service';
import { KeycloakAdminService } from '../src/admin/keycloak-admin.service';
import { OidcPrincipalResolver } from '../src/admin/oidc-principal-resolver';
import { ResourcePatrolRepository } from '../src/admin/resource-patrol.repository';
import { runInCloudWorkspace } from '../src/auth/cloud-workspace-scope';
import { decryptIdentityCredential, encryptIdentityCredential, generateRandomPassword, identityPassword, identityPasswordInputIssue, localPasswordPolicyIssue } from '../src/identity/identity-credential';
import { PlatformAccountsService } from '../src/identity/platform-accounts.service';
import { TeachingLearnerLifecycleService } from '../src/teaching/teaching-learner-lifecycle.service';
import { createMemoryAdminRepository } from './support/create-memory-admin-repository';
import { Prisma } from '@aliyun-cyber-range/database/generated/client';
import { BadRequestException, ConflictException, ForbiddenException, Logger, NotFoundException } from '@nestjs/common';

describe('admin-users-keycloak-sync', () => {
const workspace = { cloudWorkspaceId: 'workspace-a', provider: 'alibaba_cloud' as const, accountUid: 'synthetic-account-a' };

const input = { username: 'alice', password: 'SyntheticTestPassword123!', role: 'user' as const };

const user = { cloudWorkspaceId: 'workspace-a', loginUsername: 'alice', isPlatformManager: false, id: 'alice-id', username: 'alice', passwordHash: 'synthetic-hash', role: 'admin' as const, status: 'active' as const, oidcSubject: 'subject-alice', oidcIssuer: 'https://issuer.invalid', createdAt: new Date(), updatedAt: new Date() };

function setup() {
  let persisted = { ...user };
  let rejectCommit = false;
  const tx = {
    $executeRaw: jest.fn(),
    platformUser: {
      findFirst: jest.fn(async () => persisted),
      count: jest.fn(async () => 2),
      update: jest.fn(async ({ data }) => { persisted = { ...persisted, ...data }; return persisted; }),
      create: jest.fn(),
    },
  };
  const prisma = { $transaction: jest.fn(async (operation) => {
    const before = { ...persisted };
    try {
      const result = await operation(tx);
      if (rejectCommit) { rejectCommit = false; throw new Prisma.PrismaClientKnownRequestError('Commit failed', { code: 'P2034', clientVersion: 'test' }); }
      return result;
    } catch (error) { persisted = before; throw error; }
  }) };
  const keycloak = { createUser: jest.fn(), deleteUser: jest.fn(), updateUserRole: jest.fn(), updateUserStatus: jest.fn(), resetUserPassword: jest.fn() };
  const repository = { getPlatformUserById: jest.fn(async () => persisted), updatePlatformUser: jest.fn(async ({}) => persisted) };
  return { tx, prisma, keycloak, repository, service: new AdminUsersService(repository as never, prisma as never, keycloak as never), rejectNextCommit: () => { rejectCommit = true; }, getUser: () => persisted };
}

describe('AdminUsersService Keycloak sync', () => {
  it('stores the oidc identity returned by Keycloak when creating a user', async () => runInCloudWorkspace(workspace, async () => {
    const repository = createMemoryAdminRepository();
    const tx = { $executeRaw: jest.fn(), platformUser: { findFirst: jest.fn().mockResolvedValue(null), create: jest.fn(({ data }) => repository.createPlatformUser(data)) } };
    const prisma = { $transaction: jest.fn((operation) => operation(tx)) };
    const keycloak = { createUser: jest.fn().mockResolvedValue('keycloak-alice-subject') };
    const service = new AdminUsersService(repository, prisma as never, keycloak as never);
    await service.createUser(input);
    await expect(repository.getPlatformUserByUsername('alice')).resolves.toEqual(expect.objectContaining({ username: 'alice', oidcSubject: 'keycloak-alice-subject' }));
    expect(keycloak.createUser).toHaveBeenCalledWith({ ...input, loginUsername: expect.stringMatching(/^alice\.[a-f0-9]{64}$/), status: 'active' });
  }));

  it('removes only the newly created identity when the database write fails, permitting a retry', async () => runInCloudWorkspace(workspace, async () => {
    const s = setup(); const occupied = new Set<string>();
    s.tx.platformUser.findFirst.mockResolvedValue(null as never);
    s.keycloak.createUser.mockImplementation(async () => { if (occupied.size) throw new Error('Username already exists'); occupied.add('new-subject'); return 'new-subject'; });
    s.keycloak.deleteUser.mockImplementation(async (subject) => { occupied.delete(subject); });
    s.tx.platformUser.create.mockRejectedValueOnce(new Error('DB write failed')).mockResolvedValueOnce({ ...user, role: 'user', oidcSubject: 'new-subject' });
    await expect(s.service.createUser(input)).rejects.toThrow('DB write failed');
    expect(occupied.size).toBe(0); expect(s.keycloak.deleteUser).toHaveBeenCalledWith('new-subject');
    await expect(s.service.createUser(input)).resolves.toMatchObject({ username: 'alice', role: 'user' });
  }));

  it('does not create or remove an identity for an existing platform username', async () => runInCloudWorkspace(workspace, async () => {
    const s = setup(); await expect(s.service.createUser(input)).rejects.toThrow('Username already exists');
    expect(s.keycloak.createUser).not.toHaveBeenCalled(); expect(s.keycloak.deleteUser).not.toHaveBeenCalled();
  }));

  it.each(['role', 'status'] as const)('restores identity %s after commit failure, without retrying the external mutation', async (field) => runInCloudWorkspace(workspace, async () => {
    const s = setup(); s.rejectNextCommit();
    const write = field === 'role' ? s.keycloak.updateUserRole : s.keycloak.updateUserStatus;
    const target = field === 'role' ? 'user' : 'disabled';
    await expect(field === 'role' ? s.service.updateUserRole(user.id, 'user') : s.service.updateUserStatus(user.id, 'disabled')).rejects.toThrow('Commit failed');
    expect(write.mock.calls.map(([value]) => value[field])).toEqual([target, user[field]]);
    expect(s.getUser()[field]).toBe(user[field]); expect(s.prisma.$transaction).toHaveBeenCalledTimes(2);
    expect(s.prisma.$transaction).toHaveBeenCalledWith(expect.any(Function), expect.objectContaining({ isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted }));
  }));

  it.each(['role', 'status'] as const)('rejects a last-admin %s change before writing to the identity provider', async (field) => runInCloudWorkspace(workspace, async () => {
    const s = setup(); s.tx.platformUser.count.mockResolvedValue(1);
    await expect(field === 'role' ? s.service.updateUserRole(user.id, 'user') : s.service.updateUserStatus(user.id, 'disabled')).rejects.toThrow(/last active admin/);
    expect(s.keycloak.updateUserRole).not.toHaveBeenCalled(); expect(s.keycloak.updateUserStatus).not.toHaveBeenCalled();
  }));

  it('resynchronizes the identity even when its requested status already matches the database', async () => runInCloudWorkspace(workspace, async () => {
    const s = setup(); await s.service.updateUserStatus(user.id, 'active');
    expect(s.tx.platformUser.update).not.toHaveBeenCalled(); expect(s.keycloak.updateUserStatus).toHaveBeenCalledWith({ subject: user.oidcSubject, status: 'active' });
  }));

  it('reports an explicit recovery failure when a provider is still unavailable', async () => runInCloudWorkspace(workspace, async () => {
    const s = setup(); s.keycloak.updateUserStatus.mockRejectedValue(new Error('Provider unavailable'));
    await expect(s.service.updateUserStatus(user.id, 'disabled')).rejects.toThrow('User identity recovery failed');
    expect(s.getUser().status).toBe('active');
  }));

  it('reports the completed OIDC password reset when local hash metadata cannot be written', async () => runInCloudWorkspace(workspace, async () => {
    const s = setup(); s.repository.updatePlatformUser.mockRejectedValue(new Error('DB unavailable'));
    await expect(s.service.resetUserPassword(user.id, input.password)).resolves.toMatchObject({ id: user.id });
    expect(s.keycloak.resetUserPassword).toHaveBeenCalledWith({ subject: user.oidcSubject, password: input.password });
  }));
});
});

describe('admin-users-workspace-isolation', () => {
const first = { cloudWorkspaceId: 'workspace-a', provider: 'alibaba_cloud' as const, accountUid: 'account-a' };

const second = { cloudWorkspaceId: 'workspace-b', provider: 'tencent_cloud' as const, accountUid: 'account-b' };

const input = { username: 'alice', password: 'SyntheticPassword123!', role: 'user' as const };

function setup() {
  const rows: any[] = [];
  const matches = (row: any, where: Record<string, unknown>) => Object.entries(where).every(([key, value]) => row[key] === value);
  const tx = { $executeRaw: jest.fn(), platformUser: {
    findFirst: jest.fn(async ({ where }) => rows.find((row) => matches(row, where)) ?? null),
    count: jest.fn(async ({ where }) => rows.filter((row) => matches(row, where)).length),
    create: jest.fn(async ({ data }) => { const row = { ...data, createdAt: new Date(), updatedAt: new Date() }; rows.push(row); return row; }),
    update: jest.fn(async ({ where, data }) => { const row = rows.find((entry) => matches(entry, where)); if (!row) throw new Error('No matching user'); Object.assign(row, data); return row; }),
  } };
  const prisma = { $transaction: jest.fn(async (work) => work(tx)) };
  const identities = new Map<string, { subject: string; password: string; status: string; role: string }>();
  const bySubject = (subject: string) => [...identities.values()].find((entry) => entry.subject === subject)!;
  const keycloak = {
    createUser: jest.fn(async (user) => { if (identities.has(user.loginUsername)) throw new Error('Username already exists'); const subject = `subject-${identities.size}`; identities.set(user.loginUsername, { subject, password: user.password, status: user.status, role: user.role }); return subject; }),
    deleteUser: jest.fn(),
    updateUserRole: jest.fn(async ({ subject, role }) => { bySubject(subject).role = role; }),
    updateUserStatus: jest.fn(async ({ subject, status }) => { bySubject(subject).status = status; }),
    resetUserPassword: jest.fn(async ({ subject, password }) => { bySubject(subject).password = password; }),
  };
  const repository = {
    listPlatformUsers: jest.fn(async () => rows),
    getPlatformUserById: jest.fn(async (id) => rows.find((row) => row.id === id) ?? null),
    updatePlatformUser: jest.fn(async (id, data) => { const row = rows.find((entry) => entry.id === id); Object.assign(row, data); return row; }),
  };
  const service = new AdminUsersService(repository as never, prisma as never, keycloak as never);
  return { rows, tx, identities, keycloak, repository, service };
}

describe('Workspace-specific platform users', () => {
  it('keeps matching business names as separate login identities and passwords', async () => {
    const s = setup();
    const a = await runInCloudWorkspace(first, () => s.service.createUser(input));
    const b = await runInCloudWorkspace(second, () => s.service.createUser({ ...input, password: 'OtherSyntheticPassword123!' }));
    expect(a.username).toBe(b.username);
    expect(a.loginUsername).not.toBe(b.loginUsername);
    expect(s.identities.size).toBe(2);
    expect(s.rows[0].oidcSubject).not.toBe(s.rows[1].oidcSubject);
    await runInCloudWorkspace(first, () => s.service.resetUserPassword(a.id, 'UpdatedSyntheticPassword123!'));
    expect(s.identities.get(a.loginUsername)?.password).toBe('UpdatedSyntheticPassword123!');
    expect(s.identities.get(b.loginUsername)?.password).toBe('OtherSyntheticPassword123!');
    await expect(runInCloudWorkspace(first, () => s.service.listUsers())).resolves.toEqual([expect.objectContaining({ id: a.id })]);
    await expect(runInCloudWorkspace(second, () => s.service.listUsers())).resolves.toEqual([expect.objectContaining({ id: b.id })]);
    await expect(runInCloudWorkspace(first, () => s.service.createUser(input))).rejects.toThrow('Username already exists');
    expect(s.keycloak.createUser).toHaveBeenCalledTimes(2);
  });

  it.each(['role', 'status', 'password'] as const)('rejects foreign-space %s writes before any identity mutation', async (field) => {
    const s = setup();
    const b = await runInCloudWorkspace(second, () => s.service.createUser(input));
    const action = () => field === 'role' ? s.service.updateUserRole(b.id, 'admin')
      : field === 'status' ? s.service.updateUserStatus(b.id, 'disabled') : s.service.resetUserPassword(b.id, 'ChangedPassword123!');
    await expect(runInCloudWorkspace(first, action)).rejects.toBeInstanceOf(NotFoundException);
    expect(s.keycloak.updateUserRole).not.toHaveBeenCalled();
    expect(s.keycloak.updateUserStatus).not.toHaveBeenCalled();
    expect(s.keycloak.resetUserPassword).not.toHaveBeenCalled();
  });

  it('counts active business administrators only within their workspace', async () => {
    const s = setup();
    const a = await runInCloudWorkspace(first, () => s.service.createUser({ ...input, role: 'admin' }));
    await runInCloudWorkspace(second, () => s.service.createUser({ ...input, role: 'admin' }));
    await expect(runInCloudWorkspace(first, () => s.service.updateUserRole(a.id, 'user'))).rejects.toThrow('last active admin');
    expect(s.tx.platformUser.count).toHaveBeenCalledWith({ where: { cloudWorkspaceId: first.cloudWorkspaceId, isPlatformManager: false, role: 'admin', status: 'active' } });
    expect(s.keycloak.updateUserRole).not.toHaveBeenCalled();
  });

  it('hides the global manager and rejects business admin mutation of its identity', async () => {
    const s = setup();
    s.rows.push({ id: 'root', username: 'root', loginUsername: 'root', cloudWorkspaceId: null, isPlatformManager: true, role: 'admin', status: 'active', oidcSubject: 'global-subject' });
    await expect(runInCloudWorkspace(first, () => s.service.listUsers())).resolves.toEqual([]);
    await expect(runInCloudWorkspace(first, () => s.service.updateUserRole('root', 'user'))).rejects.toBeInstanceOf(NotFoundException);
    await expect(runInCloudWorkspace(first, () => s.service.updateUserStatus('root', 'disabled'))).rejects.toBeInstanceOf(NotFoundException);
    await expect(runInCloudWorkspace(first, () => s.service.resetUserPassword('root', 'ChangedPassword123!'))).rejects.toBeInstanceOf(NotFoundException);
    expect(s.keycloak.resetUserPassword).not.toHaveBeenCalled();
  });

  it('allows only the global manager itself to reset its own password', async () => {
    const s = setup();
    s.rows.push({ id: 'root', username: 'root', loginUsername: 'root', cloudWorkspaceId: null, isPlatformManager: true, role: 'admin', status: 'active', oidcSubject: 'global-subject' });
    s.identities.set('root', { subject: 'global-subject', password: 'OldSyntheticPassword123!', status: 'active', role: 'admin' });
    await expect(runInCloudWorkspace({ ...first, isPlatformManager: true, actorUserId: 'root' }, () => s.service.resetUserPassword('root', 'ChangedPassword123!'))).resolves.toMatchObject({ id: 'root', loginUsername: 'root' });
    expect(s.identities.get('root')?.password).toBe('ChangedPassword123!');
    await expect(runInCloudWorkspace({ ...first, isPlatformManager: true, actorUserId: 'another-manager' }, () => s.service.resetUserPassword('root', 'OtherPassword123!'))).rejects.toBeInstanceOf(NotFoundException);
  });

  it('rejects read-only and absent scopes before creating an identity', async () => {
    const s = setup();
    await expect(runInCloudWorkspace({ ...first, isReadOnly: true }, () => s.service.createUser(input))).rejects.toBeInstanceOf(ForbiddenException);
    await expect(s.service.createUser(input)).rejects.toThrow('Cloud workspace scope is missing');
    expect(s.keycloak.createUser).not.toHaveBeenCalled();
  });

  it('retains a stable identity alias after an unknown external creation outcome', async () => {
    const s = setup();
    const create = s.keycloak.createUser.getMockImplementation()!;
    s.keycloak.createUser.mockImplementationOnce(async (user) => { await create(user); throw new Error('Identity creation outcome is unknown'); });
    await expect(runInCloudWorkspace(first, () => s.service.createUser(input))).rejects.toThrow('outcome is unknown');
    await expect(runInCloudWorkspace(first, () => s.service.createUser(input))).rejects.toThrow('Username already exists');
    expect(s.keycloak.createUser.mock.calls[0][0].loginUsername).toBe(s.keycloak.createUser.mock.calls[1][0].loginUsername);
    expect(s.identities.size).toBe(1);
    expect(s.rows).toHaveLength(0);
    expect(s.keycloak.deleteUser).not.toHaveBeenCalled();
  });
});
});

describe('password-reset-custom', () => {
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
});

describe('oidc-admin-merge', () => {
const issuer = 'https://issuer.example/realms/cyber-range';

const input = { issuer, subject: 'stable-owner-subject' };

const originalMode = process.env.PLATFORM_AUTH_MODE;

const originalIssuer = process.env.OIDC_ISSUER;

beforeEach(() => {
  process.env.PLATFORM_AUTH_MODE = 'keycloak';
  process.env.OIDC_ISSUER = issuer;
});

afterEach(() => {
  if (originalMode === undefined) delete process.env.PLATFORM_AUTH_MODE; else process.env.PLATFORM_AUTH_MODE = originalMode;
  if (originalIssuer === undefined) delete process.env.OIDC_ISSUER; else process.env.OIDC_ISSUER = originalIssuer;
});

async function fixture() {
  const repository = createMemoryAdminRepository();
  const owner = await repository.createPlatformUser({
    id: 'original-owner-id', username: 'owner', passwordHash: 'unused',
    cloudWorkspaceId: 'space-a', isPlatformManager: false, role: 'user', status: 'active',
    oidcIssuer: issuer, oidcSubject: input.subject,
  });
  const identity = { resolve: jest.fn().mockResolvedValue({ username: 'owner', role: 'admin', workspaceIds: [] }) };
  const prisma = {
    platformUser: { findUnique: jest.fn().mockResolvedValue({ lifecycleType: 'staff', status: 'active', accessBlockReasons: [], classEnrollments: [] }) }, cloudWorkspace: { findUnique: jest.fn().mockResolvedValue({ id: 'space-a', archivedAt: null }) } };
  const resolver = new OidcPrincipalResolver(repository, identity as never, prisma as never);
  return { repository, owner, identity, prisma, resolver };
}

describe('unified administrator role', () => {
  it('gives an existing member platform management without changing resource ownership or their stored home workspace', async () => {
    const { repository, owner, resolver, prisma } = await fixture();
    const profile = await resolver.resolve(input);
    expect(profile).toMatchObject({ id: owner.id, role: 'admin', isPlatformManager: true, cloudWorkspaceId: null });
    expect(await repository.getPlatformUserByOidcIdentity(issuer, input.subject)).toEqual(owner);
    expect(prisma.cloudWorkspace.findUnique).not.toHaveBeenCalled();
  });

  it('allows a new administrator without a workspace group and binds them by stable identity', async () => {
    const { repository, resolver, identity } = await fixture();
    identity.resolve.mockResolvedValue({ username: 'new-admin', role: 'admin', workspaceIds: [] });
    const profile = await resolver.resolve({ issuer, subject: 'new-admin-subject' });
    expect(profile).toMatchObject({ oidcSubject: 'new-admin-subject', role: 'admin', isPlatformManager: true, cloudWorkspaceId: null });
    expect(profile.id).not.toBe('original-owner-id');
    expect((await resolver.resolve({ issuer, subject: 'new-admin-subject' })).id).toBe(profile.id);
    expect(await repository.getPlatformUserByOidcIdentity(issuer, input.subject)).toMatchObject({ id: 'original-owner-id', cloudWorkspaceId: 'space-a' });
  });

  it('removes global access on the next request after demotion and restores the assigned home workspace', async () => {
    const { resolver, identity, owner, repository } = await fixture();
    await resolver.resolve(input);
    identity.resolve.mockResolvedValue({ username: 'owner', role: 'user', workspaceIds: ['space-a'] });
    expect(await resolver.resolve(input)).toMatchObject({ id: owner.id, role: 'user', isPlatformManager: false, cloudWorkspaceId: 'space-a' });
    expect(await repository.getPlatformUserByOidcIdentity(issuer, input.subject)).toEqual(owner);
    identity.resolve.mockResolvedValue({ username: 'owner', role: 'user', workspaceIds: ['space-b'] });
    await expect(resolver.resolve(input)).rejects.toBeInstanceOf(ForbiddenException);
    identity.resolve.mockResolvedValue({ username: 'owner', role: 'user', workspaceIds: [] });
    await expect(resolver.resolve(input)).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('fails closed when current Keycloak identity lookup fails', async () => {
    const { resolver, identity } = await fixture();
    identity.resolve.mockRejectedValue(new Error('identity unavailable'));
    await expect(resolver.resolve(input)).rejects.toThrow('identity unavailable');
  });
});

describe('background patrol administrator eligibility', () => {
  function fixture() {
    const manager = { id: 'member-promoted-to-admin', username: 'member', isPlatformManager: false, status: 'active',
      cloudWorkspaceId: 'space-a', selectedCloudWorkspaceId: 'space-b', oidcIssuer: issuer, oidcSubject: input.subject };
    const prisma = {
      platformUser: { findUnique: jest.fn().mockResolvedValue(manager) },
      cloudWorkspace: { findUnique: jest.fn().mockResolvedValue({
        id: 'space-b', provider: 'alibaba_cloud', accountUid: '222', isReadOnly: false, archivedAt: null, activeCloudAccountContextId: 'context-b',
      }) },
    };
    const identities = { resolve: jest.fn().mockResolvedValue({ id: manager.id, role: 'admin', isPlatformManager: true }) };
    return { store: new ResourcePatrolRepository(prisma as never, identities as never), manager, identities, prisma };
  }

  it('accepts an existing member granted the admin role without a stored superuser marker', async () => {
    const { store, identities } = fixture();
    expect(await store.target('member-promoted-to-admin')).toMatchObject({ managerUserId: 'member-promoted-to-admin', cloudWorkspaceId: 'space-b' });
    expect(identities.resolve).toHaveBeenCalledWith(input);
  });

  it('rejects a former administrator despite their stored marker and does not enter a scan-write transaction', async () => {
    const { store, identities, manager, prisma } = fixture();
    manager.isPlatformManager = true;
    identities.resolve.mockResolvedValue({ id: manager.id, role: 'user', isPlatformManager: false });
    await expect(store.target(manager.id)).rejects.toBeInstanceOf(ConflictException);
    expect(prisma.cloudWorkspace.findUnique).not.toHaveBeenCalled();
  });
});
});
