import { decryptIdentityCredential, encryptIdentityCredential, startCredentialDelivery } from '../src/identity/identity-credential';

describe('R1.2 completion starts a bounded credential delivery window', () => {
  const environment = { ...process.env };
  const aad = (expiresAt: Date) => JSON.stringify({ purpose: 'controlled-test', operationId: 'original-operation', expiresAt: expiresAt.toISOString() });
  beforeEach(() => { process.env.IDENTITY_CREDENTIAL_ENCRYPTION_KEY = 'c8'.repeat(32); process.env.IDENTITY_CREDENTIAL_TTL_SECONDS = '900'; });
  afterAll(() => { process.env = environment; });
  it('reencrypts only live material under the completion expiry and never extends an existing delivery window', () => {
    const materialExpiry = new Date('2030-01-01T00:01:00Z'), completedAt = new Date('2030-01-01T00:00:59Z');
    const material = { credentialExpiresAt: materialExpiry, credentialMaterialExpiresAt: materialExpiry, encryptedCredential: encryptIdentityCredential(aad(materialExpiry), '=OriginalSecret!123') };
    const delivery = startCredentialDelivery(material, aad, completedAt);
    expect(delivery.credentialReadyAt).toEqual(completedAt);
    expect(delivery.credentialExpiresAt).toEqual(new Date('2030-01-01T00:15:59Z'));
    expect(decryptIdentityCredential(aad(delivery.credentialExpiresAt!), delivery.encryptedCredential!)).toBe('=OriginalSecret!123');
    expect(() => decryptIdentityCredential(aad(materialExpiry), delivery.encryptedCredential!)).toThrow();
    expect(startCredentialDelivery({ ...material, ...delivery }, aad, new Date('2030-01-01T00:05:00Z'))).toEqual({});
  });
  it('does not revive expired or cleared material', () => {
    const expiresAt = new Date('2030-01-01T00:01:00Z');
    const encryptedCredential = encryptIdentityCredential(aad(expiresAt), 'OriginalSecret!123');
    expect(startCredentialDelivery({ credentialExpiresAt: expiresAt, encryptedCredential }, aad, expiresAt)).toEqual({ encryptedCredential: null });
    expect(startCredentialDelivery({ credentialExpiresAt: expiresAt, encryptedCredential: null }, aad, new Date('2030-01-01T00:00:30Z'))).toEqual({ encryptedCredential: null });
    expect(startCredentialDelivery({ credentialExpiresAt: new Date('2030-01-01T01:00:00Z'), credentialMaterialExpiresAt: expiresAt, encryptedCredential }, aad, new Date('2030-01-01T00:02:00Z'))).toEqual({ encryptedCredential: null });
  });
});
