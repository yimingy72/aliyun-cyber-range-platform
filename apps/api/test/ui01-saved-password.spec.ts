import type { IdentityAccountOperation, Prisma } from '@aliyun-cyber-range/database/generated/client';
import { hasReadablePassword, readSavedPassword, savedPasswordData } from '../src/identity/saved-password-record';

describe('UI01 successful password encryption', () => {
  const originalEnvironment = { ...process.env };
  const operation = () => ({ id: 'saved-operation', targetUserId: 'stable-user', issuer: 'https://local.invalid/realms/test',
    externalSubject: 'stable-subject', type: 'learner_create', state: 'completed', credentialVersion: 1,
    credentialExpiresAt: new Date(1), credentialMaterialExpiresAt: new Date(1), credentialReadyAt: new Date(1),
    credentialClaimedAt: null, encryptedCredential: null, savedEncryptedCredential: null, passwordSetAt: null,
  } as IdentityAccountOperation);
  const account = { id: 'stable-user', oidcIssuer: 'https://local.invalid/realms/test', oidcSubject: 'stable-subject', credentialVersion: 1, identityActiveOperationId: null };
  const transaction = (op: IdentityAccountOperation) => ({ identityAccountOperation: {
    count: jest.fn(async () => 0), findFirst: jest.fn(async () => op), update: jest.fn(),
  } } as unknown as Prisma.TransactionClient);
  beforeEach(() => { process.env.IDENTITY_CREDENTIAL_ENCRYPTION_KEY = 'ab'.repeat(32); });
  afterEach(() => { process.env = { ...originalEnvironment }; });

  it('preserves the exact value beyond execution expiry and does not persist plaintext', async () => {
    const op = operation();
    const password = '  =中文🔐_xD800_  ';
    Object.assign(op, savedPasswordData(op, password));
    expect(op.savedEncryptedCredential).not.toContain(password);
    expect(await readSavedPassword(transaction(op), op, account, '')).toBe(password);
    expect(hasReadablePassword(op, account, new Date('2099-01-01'))).toBe(true);
    expect(savedPasswordData(op, password).savedEncryptedCredential).not.toBe(op.savedEncryptedCredential);
  });

  it.each(['id', 'targetUserId', 'issuer', 'externalSubject', 'credentialVersion'] as const)('authenticates immutable %s in the saved envelope', async field => {
    const op = operation();
    Object.assign(op, savedPasswordData(op, 'BoundSecret!123'));
    const changed = { ...op, [field]: field === 'credentialVersion' ? 2 : 'changed' };
    const matchingAccount = { ...account, id: changed.targetUserId, oidcIssuer: changed.issuer, oidcSubject: changed.externalSubject,
      credentialVersion: changed.credentialVersion! };
    await expect(readSavedPassword(transaction(changed), changed, matchingAccount, '')).rejects.toThrow();
  });

  it('does not expose accepted, unknown, consumed or cleared old material as a successful saved value', () => {
    const op = operation();
    Object.assign(op, savedPasswordData(op, 'CompletedOnly!123'));
    for (const state of ['queued', 'running', 'identity_unconfirmed', 'failed']) expect(hasReadablePassword({ ...op, state }, account)).toBe(false);
    expect(hasReadablePassword(op, { ...account, identityActiveOperationId: 'pending-operation' })).toBe(false);
    expect(hasReadablePassword({ ...op, savedEncryptedCredential: null }, account)).toBe(false);
    expect(hasReadablePassword({ ...op, savedEncryptedCredential: null, encryptedCredential: 'old', credentialClaimedAt: new Date() }, account)).toBe(false);
  });
});
