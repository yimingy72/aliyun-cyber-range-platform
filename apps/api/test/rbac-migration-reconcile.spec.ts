import { reconcileLegacyRbac } from '../src/authorization/reconcile-legacy-rbac';

const issuer = 'https://migration.invalid/realms/cyber-range';
const account = (id: string, status = 'active', subject: string | null = id) => ({
  id, status, oidcSubject: subject, oidcIssuer: subject ? issuer : null, updatedAt: new Date(0), role: 'user',
  cloudWorkspaceId: null, isPlatformManager: false,
});
describe('legacy reconciliation does not reactivate disabled accounts', () => {
  const env = { ...process.env };
  beforeEach(() => { process.env.PLATFORM_RBAC_MODE = 'shadow'; process.env.OIDC_ISSUER = issuer; });
  afterEach(() => { process.env = { ...env }; });
  function fixture(rows: ReturnType<typeof account>[]) {
    const db: any = {
      platformUser: { count: jest.fn().mockResolvedValue(rows.length), findMany: jest.fn().mockResolvedValue(rows), findUniqueOrThrow: jest.fn().mockImplementation(({ where }) => rows.find(user => user.id === where.id)) },
      userRoleAssignment: { count: jest.fn().mockResolvedValue(0), updateMany: jest.fn(), upsert: jest.fn() },
      platformRole: { findMany: jest.fn().mockResolvedValue([]), upsert: jest.fn() }, $executeRaw: jest.fn(),
    };
    db.$transaction = async (work: (tx: unknown) => Promise<unknown>) => work(db);
    const identity = { inspectMigrationIdentity: jest.fn().mockImplementation(async (subject: string) => subject === 'admin'
      ? { enabled: true, role: 'admin', workspaceIds: [] } : { enabled: false, role: null, workspaceIds: [] }) };
    return { db, identity };
  }
  it('keeps local and Keycloak-disabled users while applying only the verified admin grant', async () => {
    const { db, identity } = fixture([account('admin'), account('disabled-remote'), account('disabled-local', 'disabled', null)]);
    const result = await reconcileLegacyRbac(db, identity as never, true);
    expect(result.blocked).toBe(false);
    expect(result.accounts.slice(1).every(row => row.assignments.length === 0 && row.reports[0].code === 'disabled_kept')).toBe(true);
    expect(identity.inspectMigrationIdentity).toHaveBeenCalledTimes(2);
    expect(db.userRoleAssignment.upsert).toHaveBeenCalledTimes(1);
    expect(db.userRoleAssignment.upsert.mock.calls[0][0].create.userId).toBe('admin');
  });
  it('blocks identity outages and preserves explicit platform assignments on a replay', async () => {
    const { db, identity } = fixture([account('admin'), account('unavailable')]);
    identity.inspectMigrationIdentity.mockRejectedValue(new Error('service unavailable'));
    await expect(reconcileLegacyRbac(db, identity as never, true)).rejects.toThrow('unresolved accounts');
    expect(db.userRoleAssignment.upsert).not.toHaveBeenCalled();
    db.userRoleAssignment.count.mockResolvedValue(1);
    await expect(reconcileLegacyRbac(db, identity as never, true)).rejects.toThrow('Platform grants already exist');
  });
});
