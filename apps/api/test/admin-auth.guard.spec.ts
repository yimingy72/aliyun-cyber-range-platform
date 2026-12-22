import { AdminAuthGuard } from '../src/admin/admin-auth.guard';

describe('AdminAuthGuard', () => {
  it('treats instance type availability as an authenticated-user route', () => {
    const guard = new AdminAuthGuard({} as never, {} as never);

    expect(
      (guard as unknown as { isAuthenticatedUserRoute: (pathname: string, method: string) => boolean }).isAuthenticatedUserRoute(
        '/admin/system-config/instance-type-availability',
        'GET',
      ),
    ).toBe(true);
  });

  it('keeps cloud source access admin-only while allowing users to browse and collect from 墨攻', () => {
    const guard = new AdminAuthGuard({} as never, {} as never);
    const allowsUser = (path: string, method: string) =>
      (guard as unknown as { isAuthenticatedUserRoute: (pathname: string, method: string) => boolean }).isAuthenticatedUserRoute(path, method);
    expect(allowsUser('/admin/image-catalog/public', 'GET')).toBe(false);
    expect(allowsUser('/admin/image-catalog/custom', 'GET')).toBe(false);
    expect(allowsUser('/admin/image-catalog/mogong', 'GET')).toBe(true);
    expect(allowsUser('/admin/image-catalog/mogong/12/collect', 'POST')).toBe(true);
    expect(allowsUser('/admin/image-catalog/mogong/sync', 'POST')).toBe(false);
  });

  it('rejects legacy non-jwt bearer tokens', async () => {
    const guard = new AdminAuthGuard({} as never, {} as never);

    await expect(
      guard.canActivate({
        switchToHttp: () => ({
          getRequest: () => ({
            headers: { authorization: 'Bearer legacy-session-token' },
            originalUrl: '/admin/scenarios',
            method: 'GET',
          }),
        }),
      } as never),
    ).rejects.toThrow('Missing or invalid admin token');
  });

  it('accepts a verified OIDC token on authenticated-user routes', async () => {
    const request: {
      headers: Record<string, string | undefined>;
      originalUrl: string;
      method: string;
      adminUser?: { id: string; username: string; role: 'admin' | 'user' };
    } = {
      headers: { authorization: 'Bearer header.payload.signature' },
      originalUrl: '/admin/scenarios',
      method: 'GET',
    };
    const verifier = {
      verifyAccessToken: jest.fn().mockResolvedValue({
        issuer: 'https://issuer.example/realms/cyber-range',
        subject: 'alice-subject',
        audience: ['platform-api'],
      }),
    };
    const resolver = {
      resolve: jest.fn().mockResolvedValue({
        id: 'alice',
        username: 'alice',
        role: 'user',
        status: 'active',
        cloudWorkspaceId: 'oidc-fixture-space',
        isPlatformManager: false,
        selectedCloudWorkspaceId: null,
      }),
    };
    const guard = new AdminAuthGuard(verifier as never, resolver as never);
    await expect(guard.canActivate({ switchToHttp: () => ({ getRequest: () => request }) } as never)).resolves.toBe(true);
    expect(request.adminUser).toEqual({
      id: 'alice',
      username: 'alice',
      role: 'user',
      cloudWorkspaceId: 'oidc-fixture-space',
      isPlatformManager: false,
      selectedCloudWorkspaceId: null,
    });
  });
});
