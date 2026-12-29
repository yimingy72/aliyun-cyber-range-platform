import { ServiceUnavailableException } from '@nestjs/common';
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { IdentityAccountOperation, Prisma } from '@aliyun-cyber-range/database/generated/client';

import {
  decryptCloudCredential,
  encryptCloudCredential,
  readCloudCredentialEncryptionKey,
} from '../src/admin/cloud-credential-encryption';
import { KeycloakIdentityService } from '../src/auth/keycloak-identity.service';
import {
  credentialExpiry,
  credentialFingerprint,
  decryptIdentityCredential,
  encryptIdentityCredential,
  identityPassword,
  identityPasswordInputIssue,
} from '../src/identity/identity-credential';
import { KeycloakAccountProvisioner } from '../src/identity/keycloak-account-provisioner';
import {
  hasReadablePassword,
  readSavedPassword,
  savedPasswordData,
} from '../src/identity/saved-password-record';

function runReencryptPlanner(
  rows: Array<
    Pick<
      IdentityAccountOperation,
      'id' | 'targetUserId' | 'issuer' | 'externalSubject' | 'credentialVersion' | 'savedEncryptedCredential'
    >
  >,
  options: { oldIssuer: string; newIssuer: string; key: string },
) {
  const scriptUrl = pathToFileURL(
    resolve(__dirname, '../../../scripts/deploy/reencrypt-identity-passwords.mjs'),
  ).href;
  const out = execFileSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      [
        "import { readFileSync } from 'node:fs';",
        `import { planIdentityOperationReencryption } from ${JSON.stringify(scriptUrl)};`,
        "const i = JSON.parse(readFileSync(0, 'utf8'));",
        'process.stdout.write(JSON.stringify(planIdentityOperationReencryption(i.rows, i.options)));',
      ].join('\n'),
    ],
    { input: JSON.stringify({ rows, options }), encoding: 'utf8' },
  );
  return JSON.parse(out) as {
    updates: Array<{ id: string; newIssuer: string; newSaved: string | null }>;
    stats: Record<string, number>;
  };
}

describe('Keycloak identity/provisioner & credential/password encryption', () => {
  const originalEnv = { ...process.env };
  const originalFetch = global.fetch;

  afterEach(() => {
    process.env = { ...originalEnv };
    global.fetch = originalFetch;
    jest.restoreAllMocks();
  });

  it('KeycloakIdentityService caches kc-admin-api grants, retries failed waves, handles rotation & disabled accounts', async () => {
    Object.assign(process.env, {
      OIDC_UNIFIED_CLIENT_ID: 'cyber-range',
      OIDC_UNIFIED_CLIENT_UUID: 'fixture-client',
      OIDC_UNIFIED_CLIENT_SECRET: 'fixture-secret',
      OIDC_TOKEN_ENDPOINT: 'https://identity.example/token',
      KEYCLOAK_ADMIN_BASE_URL: 'https://identity.example',
      KEYCLOAK_REALM: 'cyber-range',
      OIDC_WORKSPACE_GROUP_MAP: '{"fixture-group":"fixture-workspace"}',
    });
    const f1 = jest.fn(async (url: string) => {
      if (url.endsWith('/introspect')) return Response.json({ active: true, sub: 'member' });
      if (url.endsWith('/token')) return Response.json({ access_token: 'service-token', expires_in: 120 });
      if (url.endsWith('/composite')) return Response.json([{ name: 'user' }]);
      if (url.includes('/groups?')) return Response.json([{ id: 'fixture-group' }]);
      return Response.json({ id: 'member', username: 'member', enabled: true });
    });
    global.fetch = f1 as never;
    const svc = new KeycloakIdentityService();
    await expect(svc.resolve('member', 'web-token')).resolves.toEqual({
      username: 'member',
      role: 'user',
      workspaceIds: ['fixture-workspace'],
    });
    await svc.resolve('member', 'web-token');
    expect(f1.mock.calls.filter(([u]) => u === process.env.OIDC_TOKEN_ENDPOINT)).toHaveLength(1);
    expect(
      f1.mock.calls
        .filter(([u]) => String(u).endsWith('/introspect'))
        .every(([, i]: any) => !i.body.has('scope')),
    ).toBe(true);

    global.fetch = jest.fn().mockResolvedValue(new Response(null, { status: 401 }));
    await expect(new KeycloakIdentityService().resolve('member')).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );

    // Retry failed grant wave + rotate secret
    let issues = 0,
      reads = 0;
    global.fetch = jest.fn(async (input, init) => {
      if (String(input).endsWith('/token'))
        return ++issues === 1
          ? new Response(null, { status: 503 })
          : Response.json({ access_token: `fixture-${issues}`, expires_in: 120 });
      reads++;
      expect(new Headers(init?.headers).get('authorization')).toBe(`Bearer fixture-${issues}`);
      return Response.json({ id: 'member', enabled: true, username: 'member' });
    });
    const svc2 = new KeycloakIdentityService();
    const wave = () => Promise.allSettled(Array.from({ length: 8 }, () => svc2.confirmActive('member')));
    expect((await wave()).every((r) => r.status === 'rejected')).toBe(true);
    expect((await wave()).every((r) => r.status === 'fulfilled')).toBe(true);
    process.env.OIDC_UNIFIED_CLIENT_SECRET = 'rotated-fixture';
    await svc2.confirmActive('member');
    expect([issues, reads]).toEqual([3, 9]);

    // Disabled migration inspection
    const fDis = jest.fn(async (u: string) =>
      u.endsWith('/token')
        ? Response.json({ access_token: 'tok', expires_in: 120 })
        : Response.json({ id: 'disabled', username: 'disabled', enabled: false }),
    );
    global.fetch = fDis as never;
    const svc3 = new KeycloakIdentityService();
    await expect(svc3.inspectMigrationIdentity('disabled')).resolves.toEqual({
      enabled: false,
      role: null,
      workspaceIds: [],
    });
    await expect(svc3.confirmActive('disabled')).rejects.toThrow('Keycloak account is inactive');
    expect(fDis.mock.calls.some(([u]) => String(u).includes('/role-mappings/'))).toBe(false);
  });

  it('KeycloakAccountProvisioner reads password policy, creates non-temporary passwords, rejects 409, and sends bounded writes', async () => {
    Object.assign(process.env, {
      KEYCLOAK_PROVISIONER_CLIENT_ID: 'account-writer',
      KEYCLOAK_PROVISIONER_CLIENT_SECRET: 'synthetic-local-only',
      OIDC_TOKEN_ENDPOINT: 'https://identity.invalid/token',
      KEYCLOAK_ADMIN_BASE_URL: 'https://identity.invalid',
    });
    const tokRes = () => Response.json({ access_token: 'synthetic-service-token', expires_in: 60 });

    const fPol = jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(tokRes())
      .mockResolvedValueOnce(
        Response.json({ realm: 'cyber-range', passwordPolicy: 'length(8) and digits(1)' }),
      );
    expect(await new KeycloakAccountProvisioner().passwordPolicy()).toBe('length(8) and digits(1)');
    expect(fPol.mock.calls[1][0]).toBe('https://identity.invalid/admin/realms/cyber-range');
    fPol
      .mockReset()
      .mockResolvedValueOnce(tokRes())
      .mockResolvedValueOnce(new Response(null, { status: 403 }));
    await expect(new KeycloakAccountProvisioner().passwordPolicy()).rejects.toMatchObject({
      response: { code: 'PASSWORD_POLICY_UNAVAILABLE' },
    });

    fPol
      .mockReset()
      .mockResolvedValueOnce(tokRes())
      .mockResolvedValueOnce(
        new Response(null, {
          status: 201,
          headers: { location: 'https://identity.invalid/admin/realms/cyber-range/users/new-subject' },
        }),
      );
    await expect(
      new KeycloakAccountProvisioner().createUser({
        username: 'student',
        displayName: 'Student',
        temporaryPassword: 'SyntheticInitial!123',
      }),
    ).resolves.toEqual({ id: 'new-subject' });
    expect(JSON.parse(String(fPol.mock.calls[1][1]!.body))).toMatchObject({
      requiredActions: [],
      credentials: [{ type: 'password', temporary: false, value: 'SyntheticInitial!123' }],
    });
    expect(new URLSearchParams(String(fPol.mock.calls[0][1]!.body)).get('scope')).toBe('kc-admin-api');

    fPol
      .mockReset()
      .mockResolvedValueOnce(tokRes())
      .mockResolvedValueOnce(new Response(null, { status: 409 }));
    await expect(
      new KeycloakAccountProvisioner().createUser({
        username: 'student',
        displayName: 'Student',
        temporaryPassword: 'NeverApplied!123',
      }),
    ).rejects.toThrow('同名身份已存在');

    fPol
      .mockReset()
      .mockResolvedValueOnce(tokRes())
      .mockResolvedValueOnce(
        Response.json({ id: 'explicit-subject', username: 'existing', firstName: '原账号', enabled: false }),
      )
      .mockResolvedValue(new Response(null, { status: 204 }));
    const dir = new KeycloakAccountProvisioner();
    expect(await dir.getUser('explicit-subject')).toEqual({
      id: 'explicit-subject',
      username: 'existing',
      displayName: '原账号',
      enabled: false,
      protectedIdentity: false,
    });
    await dir.updateProfile('explicit-subject', '新姓名');
    await dir.setEnabled('explicit-subject', true);
    await dir.logout('explicit-subject');
    await dir.resetPassword('explicit-subject', 'New!123');
    expect(
      fPol.mock.calls
        .slice(2)
        .map(([u, i]) => [String(u), i?.method, i?.body ? JSON.parse(String(i.body)) : null]),
    ).toEqual([
      [
        'https://identity.invalid/admin/realms/cyber-range/users/explicit-subject',
        'PUT',
        { firstName: '新姓名' },
      ],
      ['https://identity.invalid/admin/realms/cyber-range/users/explicit-subject', 'PUT', { enabled: true }],
      ['https://identity.invalid/admin/realms/cyber-range/users/explicit-subject/logout', 'POST', null],
      [
        'https://identity.invalid/admin/realms/cyber-range/users/explicit-subject/reset-password',
        'PUT',
        { type: 'password', value: 'New!123', temporary: false },
      ],
    ]);
  });

  it('encrypts identity & cloud credentials with AAD binding, Unicode/surrogate validation, and TTL caps', () => {
    process.env.IDENTITY_CREDENTIAL_ENCRYPTION_KEY = 'ab'.repeat(32);
    const ctx = JSON.stringify({
      operationId: 'one',
      userId: 'user',
      purpose: 'create',
      version: 1,
      expiresAt: '2099-01-01T00:00:00Z',
    });
    const enc = encryptIdentityCredential(ctx, 'directory-current-policy');
    expect(enc).not.toContain('directory-current-policy');
    const parts = enc.split('.');
    expect([
      parts.length,
      Buffer.from(parts[0], 'base64url').length,
      Buffer.from(parts[1], 'base64url').length,
    ]).toEqual([3, 12, 16]);
    for (const [idx, len] of [
      [0, 11],
      [0, 13],
      [1, 15],
      [1, 17],
    ]) {
      const bad = [...parts];
      bad[idx] = Buffer.alloc(len).toString('base64url');
      expect(() => decryptIdentityCredential(ctx, bad.join('.'))).toThrow('不可读取');
    }
    expect(decryptIdentityCredential(ctx, enc)).toBe('directory-current-policy');
    for (const f of ['operationId', 'userId', 'purpose', 'version', 'expiresAt'])
      expect(() =>
        decryptIdentityCredential(JSON.stringify({ ...JSON.parse(ctx), [f]: 'changed' }), enc),
      ).toThrow('不可读取');
    for (const bad of ['', 'one.two', 'one.two.three.four', 'one.two.three', `${enc}!`])
      expect(() => decryptIdentityCredential(ctx, bad)).toThrow('不可读取');

    expect(identityPassword('weak')).toBe('weak');
    expect(identityPassword()).toMatch(/^Aa1![A-Za-z0-9_-]{32}$/);
    const fp = credentialFingerprint('op', 'weak');
    expect(fp).toHaveLength(64);
    expect(fp).not.toBe(credentialFingerprint('another-op', 'weak'));
    process.env.IDENTITY_CREDENTIAL_ENCRYPTION_KEY = 'cd'.repeat(32);
    expect(fp).not.toBe(credentialFingerprint('op', 'weak'));

    const now = new Date('2026-11-13T00:00:00Z');
    process.env.IDENTITY_CREDENTIAL_TTL_SECONDS = '60';
    expect(credentialExpiry(now).toISOString()).toBe('2026-11-13T00:01:00.000Z');
    process.env.IDENTITY_CREDENTIAL_TTL_SECONDS = '86400';
    expect(credentialExpiry(now).toISOString()).toBe('2026-11-13T00:15:00.000Z');

    // Unicode & surrogate checks
    delete process.env.IDENTITY_CREDENTIAL_ENCRYPTION_KEY;
    expect(() => identityPassword()).toThrow('未配置');
    expect(identityPasswordInputIssue('Aa1!😀')).toBeNull();
    for (const bad of ['Aa1!\uD800', 'Aa1!\uDC00', 'Aa1!\uD800x\uDC00', 'x'.repeat(257), 'x\0'])
      expect(identityPasswordInputIssue(bad)).toBeTruthy();
    process.env.IDENTITY_CREDENTIAL_ENCRYPTION_KEY = 'ab'.repeat(32);
    for (const s of ['Aa1!\uD800', 'Aa1!\uDC00']) expect(() => identityPassword(s)).toThrow('Unicode');
    for (const p of ['  Aa1!😀  ', 'Aa1!_xD800_'])
      expect(decryptIdentityCredential('u', encryptIdentityCredential('u', identityPassword(p)))).toBe(p);

    // Cloud credential AES-GCM encryption
    process.env.CLOUD_CREDENTIALS_ENCRYPTION_KEY = '12'.repeat(32);
    const binding = {
      provider: 'tencent_cloud' as const,
      accountUid: '100001',
      regionId: 'ap-shanghai',
      accessKeyId: 'synthetic-key-id',
    };
    const c1 = encryptCloudCredential('synthetic-secret', binding, readCloudCredentialEncryptionKey());
    const c2 = encryptCloudCredential('synthetic-secret', binding, readCloudCredentialEncryptionKey());
    expect(c1).not.toContain('synthetic-secret');
    expect(c1).not.toEqual(c2);
    expect(decryptCloudCredential(c1, binding)).toBe('synthetic-secret');
    for (const field of ['provider', 'accountUid', 'regionId', 'accessKeyId'] as const) {
      expect(() => decryptCloudCredential(c1, { ...binding, [field]: 'different' })).toThrow('无法解密');
    }
    const cParts = c1.split('.');
    cParts[1] = 'A'.repeat(22);
    for (const bad of [cParts.join('.'), 'synthetic-secret', 'cloud-credential:v1:broken']) {
      expect(() => decryptCloudCredential(bad, binding)).toThrow('无法解密');
    }
    process.env.CLOUD_CREDENTIALS_ENCRYPTION_KEY = '34'.repeat(32);
    expect(() => decryptCloudCredential(c1, binding)).toThrow('无法解密');
    for (const badKey of [undefined, '', 'short', 'g'.repeat(64), '12'.repeat(31)]) {
      if (badKey === undefined) delete process.env.CLOUD_CREDENTIALS_ENCRYPTION_KEY;
      else process.env.CLOUD_CREDENTIALS_ENCRYPTION_KEY = badKey;
      expect(() => readCloudCredentialEncryptionKey()).toThrow('加密密钥未配置或格式无效');
    }
  });

  it('UI01 saved password envelopes authenticate immutable fields, block non-completed states, and re-encrypt across issuer rebind', async () => {
    process.env.IDENTITY_CREDENTIAL_ENCRYPTION_KEY = 'ab'.repeat(32);
    const mkOp = () =>
      ({
        id: 'saved-operation',
        targetUserId: 'stable-user',
        issuer: 'https://local.invalid/realms/test',
        externalSubject: 'stable-subject',
        type: 'learner_create',
        state: 'completed',
        credentialVersion: 1,
        credentialExpiresAt: new Date(1),
        credentialMaterialExpiresAt: new Date(1),
        credentialReadyAt: new Date(1),
        credentialClaimedAt: null,
        encryptedCredential: null,
        savedEncryptedCredential: null,
        passwordSetAt: null,
      }) as IdentityAccountOperation;
    const account = {
      id: 'stable-user',
      oidcIssuer: 'https://local.invalid/realms/test',
      oidcSubject: 'stable-subject',
      credentialVersion: 1,
      identityActiveOperationId: null,
    };
    const tx = (op: IdentityAccountOperation) =>
      ({
        identityAccountOperation: {
          count: jest.fn(async () => 0),
          findFirst: jest.fn(async () => op),
          update: jest.fn(),
        },
      }) as unknown as Prisma.TransactionClient;

    const op = mkOp();
    const pw = '  =中文🔐_xD800_  ';
    Object.assign(op, savedPasswordData(op, pw));
    expect(op.savedEncryptedCredential).not.toContain(pw);
    expect(await readSavedPassword(tx(op), op, account, '')).toBe(pw);
    expect(hasReadablePassword(op, account, new Date('2099-01-01'))).toBe(true);
    expect(savedPasswordData(op, pw).savedEncryptedCredential).not.toBe(op.savedEncryptedCredential);

    for (const field of ['id', 'targetUserId', 'issuer', 'externalSubject', 'credentialVersion'] as const) {
      const changed = { ...op, [field]: field === 'credentialVersion' ? 2 : 'changed' };
      await expect(
        readSavedPassword(
          tx(changed),
          changed,
          {
            ...account,
            id: changed.targetUserId,
            oidcIssuer: changed.issuer,
            oidcSubject: changed.externalSubject,
            credentialVersion: changed.credentialVersion!,
          },
          '',
        ),
      ).rejects.toThrow();
    }
    for (const state of ['queued', 'running', 'identity_unconfirmed', 'failed'])
      expect(hasReadablePassword({ ...op, state }, account)).toBe(false);
    expect(hasReadablePassword(op, { ...account, identityActiveOperationId: 'pending' })).toBe(false);
    expect(
      hasReadablePassword(
        {
          ...op,
          savedEncryptedCredential: null,
          encryptedCredential: 'old',
          credentialClaimedAt: new Date(),
        },
        account,
      ),
    ).toBe(false);

    // Re-encryption planner across issuer rebind
    const oldIssuer = 'https://localhost:8443/realms/cyber-range',
      newIssuer = 'https://10.211.55.2:8443/realms/cyber-range';
    const key = process.env.IDENTITY_CREDENTIAL_ENCRYPTION_KEY!;
    const normalOp = { ...mkOp(), id: 'op-normal', issuer: oldIssuer };
    Object.assign(normalOp, savedPasswordData(normalOp, '  RebindSecret!2026_中文  '));
    const damagedBase = {
      ...mkOp(),
      id: 'op-damaged',
      targetUserId: 'user-damaged',
      externalSubject: 'sub-damaged',
      issuer: oldIssuer,
    };
    Object.assign(damagedBase, savedPasswordData(damagedBase, 'DamagedRow!99'));
    const damagedOp = { ...damagedBase, issuer: newIssuer };
    const nonPwdOp = {
      ...mkOp(),
      id: 'op-non-pwd',
      type: 'disable',
      issuer: oldIssuer,
      savedEncryptedCredential: null,
    };

    const plan = runReencryptPlanner([normalOp, damagedOp, nonPwdOp], { oldIssuer, newIssuer, key });
    expect(plan.stats).toEqual({
      scanned: 3,
      updated: 3,
      reencrypted: 2,
      repaired: 1,
      issuerOnly: 1,
      skipped: 0,
    });
    const updatedNormal = {
      ...normalOp,
      issuer: plan.updates[0].newIssuer,
      savedEncryptedCredential: plan.updates[0].newSaved,
    } as IdentityAccountOperation;
    expect(
      await readSavedPassword(tx(updatedNormal), updatedNormal, { ...account, oidcIssuer: newIssuer }, ''),
    ).toBe('  RebindSecret!2026_中文  ');
    await expect(
      readSavedPassword(
        tx({ ...updatedNormal, issuer: oldIssuer }),
        { ...updatedNormal, issuer: oldIssuer },
        { ...account, oidcIssuer: oldIssuer },
        '',
      ),
    ).rejects.toThrow();
    const repaired = {
      ...damagedOp,
      issuer: plan.updates[1].newIssuer,
      savedEncryptedCredential: plan.updates[1].newSaved,
    } as IdentityAccountOperation;
    expect(
      await readSavedPassword(
        tx(repaired),
        repaired,
        { ...account, id: 'user-damaged', oidcIssuer: newIssuer, oidcSubject: 'sub-damaged' },
        '',
      ),
    ).toBe('DamagedRow!99');

    const rerun = runReencryptPlanner([updatedNormal, repaired, { ...nonPwdOp, issuer: newIssuer }], {
      oldIssuer,
      newIssuer,
      key,
    });
    expect(rerun.stats).toEqual({
      scanned: 3,
      updated: 0,
      reencrypted: 0,
      repaired: 0,
      issuerOnly: 0,
      skipped: 3,
    });
    expect(() =>
      runReencryptPlanner(
        [
          normalOp,
          {
            ...normalOp,
            id: 'op-corrupt',
            savedEncryptedCredential: `${normalOp.savedEncryptedCredential!.slice(0, -4)}AAAA`,
          },
        ],
        { oldIssuer, newIssuer, key },
      ),
    ).toThrow(/op-corrupt/);
  });
});
