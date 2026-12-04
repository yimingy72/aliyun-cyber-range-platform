import { KeycloakAccountProvisioner } from '../src/identity/keycloak-account-provisioner';

describe('account creation password policy', () => {
  const original = { ...process.env };
  afterEach(() => { process.env = { ...original }; jest.restoreAllMocks(); });
  it('reads the realm policy through dedicated service credentials without directory writes', async () => {
    process.env.KEYCLOAK_PROVISIONER_CLIENT_ID = 'account-writer';
    process.env.KEYCLOAK_PROVISIONER_CLIENT_SECRET = 'synthetic-local-only';
    process.env.OIDC_TOKEN_ENDPOINT = 'https://identity.invalid/token';
    process.env.KEYCLOAK_ADMIN_BASE_URL = 'https://identity.invalid';
    const fetchMock = jest.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(Response.json({ access_token: 'synthetic-service-token', expires_in: 60 }))
      .mockResolvedValueOnce(Response.json({ realm: 'cyber-range', passwordPolicy: 'length(8) and digits(1)' }));
    expect(await new KeycloakAccountProvisioner().passwordPolicy()).toBe('length(8) and digits(1)');
    expect(fetchMock.mock.calls[1][0]).toBe('https://identity.invalid/admin/realms/cyber-range');
    expect(fetchMock.mock.calls[1][1]?.method).toBeUndefined();
  });
  it('fails clearly if realm policy read is forbidden or malformed', async () => {
    process.env.KEYCLOAK_PROVISIONER_CLIENT_ID = 'account-writer';
    process.env.KEYCLOAK_PROVISIONER_CLIENT_SECRET = 'synthetic-local-only';
    process.env.OIDC_TOKEN_ENDPOINT = 'https://identity.invalid/token';
    process.env.KEYCLOAK_ADMIN_BASE_URL = 'https://identity.invalid';
    jest.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(Response.json({ access_token: 'synthetic-service-token', expires_in: 60 }))
      .mockResolvedValueOnce(new Response(null, { status: 403 }));
    await expect(new KeycloakAccountProvisioner().passwordPolicy()).rejects.toMatchObject({ response: { code: 'PASSWORD_POLICY_UNAVAILABLE' } });
  });
  it('creates a usable initial password without requiring a first-login password change', async () => {
    process.env.KEYCLOAK_PROVISIONER_CLIENT_ID = 'account-writer';
    process.env.KEYCLOAK_PROVISIONER_CLIENT_SECRET = 'synthetic-local-only';
    process.env.OIDC_TOKEN_ENDPOINT = 'https://identity.invalid/token';
    process.env.KEYCLOAK_ADMIN_BASE_URL = 'https://identity.invalid';
    const fetchMock = jest.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(JSON.stringify({ access_token: 'synthetic-service-token', expires_in: 60 }), { status: 200 }))
      .mockResolvedValueOnce(new Response(null, { status: 201, headers: { location: 'https://identity.invalid/admin/realms/cyber-range/users/new-subject' } }));
    await expect(new KeycloakAccountProvisioner().createUser({ username: 'student', displayName: 'Student', temporaryPassword: 'SyntheticInitial!123' })).resolves.toEqual({ id: 'new-subject' });
    const request = fetchMock.mock.calls[1][1]!;
    expect(JSON.parse(String(request.body))).toMatchObject({ requiredActions: [], credentials: [{ type: 'password', temporary: false, value: 'SyntheticInitial!123' }] });
    expect(new URLSearchParams(String(fetchMock.mock.calls[0][1]!.body)).get('scope')).toBe('kc-admin-api');
  });
  it('rejects a concurrent same-name identity instead of taking it over or delivering a fabricated password', async () => {
    process.env.KEYCLOAK_PROVISIONER_CLIENT_ID = 'account-writer';
    process.env.KEYCLOAK_PROVISIONER_CLIENT_SECRET = 'synthetic-local-only';
    process.env.OIDC_TOKEN_ENDPOINT = 'https://identity.invalid/token';
    process.env.KEYCLOAK_ADMIN_BASE_URL = 'https://identity.invalid';
    const fetchMock = jest.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(Response.json({ access_token: 'synthetic-service-token', expires_in: 60 }))
      .mockResolvedValueOnce(new Response(null, { status: 409 }));
    await expect(new KeycloakAccountProvisioner().createUser({ username: 'student', displayName: 'Student', temporaryPassword: 'NeverApplied!123' }))
      .rejects.toThrow('同名身份已存在');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
  it('reads an explicit subject and only uses bounded profile, status, session and password writes', async () => {
    process.env.KEYCLOAK_PROVISIONER_CLIENT_ID = 'account-writer';
    process.env.KEYCLOAK_PROVISIONER_CLIENT_SECRET = 'synthetic-local-only';
    process.env.OIDC_TOKEN_ENDPOINT = 'https://identity.invalid/token';
    process.env.KEYCLOAK_ADMIN_BASE_URL = 'https://identity.invalid';
    const fetchMock = jest.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(Response.json({ access_token: 'synthetic-service-token', expires_in: 60 }))
      .mockResolvedValueOnce(Response.json({ id: 'explicit-subject', username: 'existing', firstName: '原账号', enabled: false }))
      .mockResolvedValue(new Response(null, { status: 204 }));
    const directory = new KeycloakAccountProvisioner();
    expect(await directory.getUser('explicit-subject')).toEqual({ id: 'explicit-subject', username: 'existing', displayName: '原账号', enabled: false, protectedIdentity: false });
    await directory.updateProfile('explicit-subject', '新姓名'); await directory.setEnabled('explicit-subject', true);
    await directory.logout('explicit-subject'); await directory.resetPassword('explicit-subject', 'New!123');
    expect(fetchMock.mock.calls.slice(2).map(([url, init]) => [String(url), init?.method, init?.body ? JSON.parse(String(init.body)) : null])).toEqual([
      ['https://identity.invalid/admin/realms/cyber-range/users/explicit-subject', 'PUT', { firstName: '新姓名' }],
      ['https://identity.invalid/admin/realms/cyber-range/users/explicit-subject', 'PUT', { enabled: true }],
      ['https://identity.invalid/admin/realms/cyber-range/users/explicit-subject/logout', 'POST', null],
      ['https://identity.invalid/admin/realms/cyber-range/users/explicit-subject/reset-password', 'PUT', { type: 'password', value: 'New!123', temporary: false }],
    ]);
  });
});
