import { credentialExpiry, credentialFingerprint, decryptIdentityCredential, encryptIdentityCredential, identityPassword, identityPasswordInputIssue } from '../src/identity/identity-credential';

describe('short-lived identity credential encryption', () => {
  const env = { ...process.env };
  beforeEach(() => { process.env.IDENTITY_CREDENTIAL_ENCRYPTION_KEY = 'ab'.repeat(32); });
  afterEach(() => { process.env = { ...env }; });

  it('binds ciphertext to the immutable receipt and rejects corrupted envelopes', () => {
    const context = JSON.stringify({ operationId: 'one', userId: 'user', purpose: 'create', version: 1, expiresAt: '2099-01-01T00:00:00Z' });
    const encrypted = encryptIdentityCredential(context, 'directory-current-policy');
    expect(encrypted).not.toContain('directory-current-policy');
    const parts = encrypted.split('.');
    expect(parts).toHaveLength(3);
    expect(Buffer.from(parts[0], 'base64url')).toHaveLength(12);
    expect(Buffer.from(parts[1], 'base64url')).toHaveLength(16);
    for (const [index, length] of [[0, 11], [0, 13], [1, 15], [1, 17]]) {
      const invalid = [...parts]; invalid[index] = Buffer.alloc(length).toString('base64url');
      expect(() => decryptIdentityCredential(context, invalid.join('.'))).toThrow('不可读取');
    }
    expect(decryptIdentityCredential(context, encrypted)).toBe('directory-current-policy');
    for (const field of ['operationId', 'userId', 'purpose', 'version', 'expiresAt']) {
      const changed = { ...JSON.parse(context), [field]: 'changed' };
      expect(() => decryptIdentityCredential(JSON.stringify(changed), encrypted)).toThrow('不可读取');
    }
    for (const invalid of ['', 'one.two', 'one.two.three.four', 'one.two.three', `${encrypted}!`]) expect(() => decryptIdentityCredential(context, invalid)).toThrow('不可读取');
  });
  it('requires a separate key, uses keyed replay fingerprints and delegates password policy to Keycloak', () => {
    expect(identityPassword('weak')).toBe('weak');
    expect(identityPassword()).toMatch(/^Aa1![A-Za-z0-9_-]{32}$/);
    expect(identityPassword()).not.toBe(identityPassword());
    const fingerprint = credentialFingerprint('op', 'weak');
    expect(fingerprint).toHaveLength(64); expect(fingerprint).not.toBe(credentialFingerprint('another-op', 'weak'));
    process.env.IDENTITY_CREDENTIAL_ENCRYPTION_KEY = 'cd'.repeat(32);
    expect(fingerprint).not.toBe(credentialFingerprint('op', 'weak'));
    delete process.env.IDENTITY_CREDENTIAL_ENCRYPTION_KEY;
    expect(() => identityPassword()).toThrow('未配置');
  });
  it('bounds the receipt window independently of account expiry', () => {
    const now = new Date('2026-11-13T00:00:00Z');
    process.env.IDENTITY_CREDENTIAL_TTL_SECONDS = '60';
    expect(credentialExpiry(now).toISOString()).toBe('2026-11-13T00:01:00.000Z');
    process.env.IDENTITY_CREDENTIAL_TTL_SECONDS = '86400';
    expect(credentialExpiry(now).toISOString()).toBe('2026-11-13T00:15:00.000Z');
  });
});


describe('password input Unicode preservation', () => {
  const originalKey = process.env.IDENTITY_CREDENTIAL_ENCRYPTION_KEY;
  afterEach(() => {
    if (originalKey === undefined) delete process.env.IDENTITY_CREDENTIAL_ENCRYPTION_KEY;
    else process.env.IDENTITY_CREDENTIAL_ENCRYPTION_KEY = originalKey;
  });
  it('validates input without requiring credential encryption configuration', () => {
    delete process.env.IDENTITY_CREDENTIAL_ENCRYPTION_KEY;
    expect(identityPasswordInputIssue('Aa1!😀')).toBeNull();
    expect(identityPasswordInputIssue('Aa1!\uD800')).toBeTruthy();
    expect(identityPasswordInputIssue('Aa1!\uDC00')).toBeTruthy();
    expect(identityPasswordInputIssue('Aa1!\uD800x\uDC00')).toBeTruthy();
    expect(identityPasswordInputIssue('x'.repeat(257))).toBeTruthy();
    expect(identityPasswordInputIssue('x\0')).toBeTruthy();
  });
  it('rejects isolated surrogates while preserving valid emoji and literal OOXML-looking text through encryption', () => {
    process.env.IDENTITY_CREDENTIAL_ENCRYPTION_KEY = 'ab'.repeat(32);
    expect(() => identityPassword('Aa1!\uD800')).toThrow('Unicode');
    expect(() => identityPassword('Aa1!\uDC00')).toThrow('Unicode');
    for (const password of ['  Aa1!😀  ', 'Aa1!_xD800_']) {
      expect(identityPassword(password)).toBe(password);
      expect(decryptIdentityCredential('unicode-check', encryptIdentityCredential('unicode-check', password))).toBe(password);
    }
  });
});
