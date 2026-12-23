import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { IdentityAccountOperation, Prisma } from '@aliyun-cyber-range/database/generated/client';
import { hasReadablePassword, readSavedPassword, savedPasswordData } from '../src/identity/saved-password-record';

interface ReencryptPlanResult {
  updates: Array<{ id: string; expectedIssuer: string; expectedSaved: string | null; newIssuer: string; newSaved: string | null }>;
  stats: { scanned: number; updated: number; reencrypted: number; repaired: number; issuerOnly: number; skipped: number };
}

function runReencryptPlanner(
  rows: Array<Pick<IdentityAccountOperation, 'id' | 'targetUserId' | 'issuer' | 'externalSubject' | 'credentialVersion' | 'savedEncryptedCredential'>>,
  options: { oldIssuer: string; newIssuer: string; key: string },
): ReencryptPlanResult {
  const scriptUrl = pathToFileURL(resolve(__dirname, '../../../scripts/deploy/reencrypt-identity-passwords.mjs')).href;
  const output = execFileSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `import { readFileSync } from 'node:fs'; import { planIdentityOperationReencryption } from ${JSON.stringify(scriptUrl)}; const input = JSON.parse(readFileSync(0, 'utf8')); process.stdout.write(JSON.stringify(planIdentityOperationReencryption(input.rows, input.options)));`,
    ],
    { input: JSON.stringify({ rows, options }), encoding: 'utf8' },
  );
  return JSON.parse(output) as ReencryptPlanResult;
}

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

  it('re-encrypts saved password records across issuer rebind with full AES-GCM AAD compatibility, repair, idempotency, and tamper protection', async () => {
    const oldIssuer = 'https://localhost:8443/realms/cyber-range';
    const newIssuer = 'https://10.211.55.2:8443/realms/cyber-range';
    const secret = '  RebindSecret!2026_中文  ';
    const keyHex = process.env.IDENTITY_CREDENTIAL_ENCRYPTION_KEY!;

    const normalOp = { ...operation(), id: 'op-normal', issuer: oldIssuer };
    Object.assign(normalOp, savedPasswordData(normalOp, secret));

    // Simulate a historically damaged row where bare SQL updated issuer without re-encrypting AAD.
    const damagedOpBase = { ...operation(), id: 'op-damaged', targetUserId: 'user-damaged', externalSubject: 'sub-damaged', issuer: oldIssuer };
    Object.assign(damagedOpBase, savedPasswordData(damagedOpBase, 'DamagedRow!99'));
    const damagedOp = { ...damagedOpBase, issuer: newIssuer };

    const nonPasswordOp = { ...operation(), id: 'op-non-pwd', type: 'disable', issuer: oldIssuer, savedEncryptedCredential: null };

    const plan = runReencryptPlanner([normalOp, damagedOp, nonPasswordOp], {
      oldIssuer,
      newIssuer,
      key: keyHex,
    });
    expect(plan.stats).toEqual({ scanned: 3, updated: 3, reencrypted: 2, repaired: 1, issuerOnly: 1, skipped: 0 });

    const updatedNormal = {
      ...normalOp,
      issuer: plan.updates[0].newIssuer,
      savedEncryptedCredential: plan.updates[0].newSaved,
    } as IdentityAccountOperation;
    expect(updatedNormal.savedEncryptedCredential).not.toBe(normalOp.savedEncryptedCredential);
    expect(updatedNormal.savedEncryptedCredential).not.toContain(secret);

    // Readable under newIssuer AAD; fails under oldIssuer AAD.
    const newAccount = { ...account, oidcIssuer: newIssuer };
    expect(await readSavedPassword(transaction(updatedNormal), updatedNormal, newAccount, '')).toBe(secret);
    await expect(readSavedPassword(transaction({ ...updatedNormal, issuer: oldIssuer }), { ...updatedNormal, issuer: oldIssuer }, { ...account, oidcIssuer: oldIssuer }, '')).rejects.toThrow();

    // Historically damaged row is repaired and readable under newIssuer.
    const repairedOp = {
      ...damagedOp,
      issuer: plan.updates[1].newIssuer,
      savedEncryptedCredential: plan.updates[1].newSaved,
    } as IdentityAccountOperation;
    const damagedAccount = { ...account, id: 'user-damaged', oidcIssuer: newIssuer, oidcSubject: 'sub-damaged' };
    expect(await readSavedPassword(transaction(repairedOp), repairedOp, damagedAccount, '')).toBe('DamagedRow!99');

    // Re-running on already-migrated rows is a 100% idempotent no-op.
    const rerun = runReencryptPlanner(
      [updatedNormal, repairedOp, { ...nonPasswordOp, issuer: newIssuer }],
      { oldIssuer, newIssuer, key: keyHex },
    );
    expect(rerun.updates).toHaveLength(0);
    expect(rerun.stats).toEqual({ scanned: 3, updated: 0, reencrypted: 0, repaired: 0, issuerOnly: 0, skipped: 3 });

    // Corrupted ciphertext must fail loudly without leaking secret/ciphertext/key and mutate nothing.
    const corruptedOp = { ...normalOp, id: 'op-corrupt', savedEncryptedCredential: `${normalOp.savedEncryptedCredential!.slice(0, -4)}AAAA` };
    expect(() => runReencryptPlanner([normalOp, corruptedOp], { oldIssuer, newIssuer, key: keyHex })).toThrow(/op-corrupt/);
  });
});
