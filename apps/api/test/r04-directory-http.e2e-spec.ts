import { NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { KeycloakAccountProvisioner } from '../src/identity/keycloak-account-provisioner';

describe('R0.4 dedicated directory HTTP contract and deletion fault boundaries', () => {
  let server: Server;
  let baseUrl: string;
  let directory: KeycloakAccountProvisioner;
  let identityStatus: number;
  let identity: Record<string, unknown>;
  let deleteStatus: number;
  let malformedMappings: boolean;
  let emptyClients: boolean;
  let inheritedAdministrator: boolean;
  const originalEnv = { ...process.env };
  const requests: Array<{ method: string; path: string }> = [];
  const subject = 'frozen/subject +中文';
  const identityPath = `/admin/realms/r04/users/${encodeURIComponent(subject)}`;

  beforeAll(async () => {
    server = createServer((request, response) => {
      const path = request.url!;
      requests.push({ method: request.method!, path });
      response.setHeader('Content-Type', 'application/json');
      const reply = (status: number, data?: unknown) => { response.statusCode = status; response.end(data === undefined ? undefined : JSON.stringify(data)); };
      if (path === '/token') return reply(200, { access_token: 'synthetic-directory-only', expires_in: 120 });
      if (path === identityPath && request.method === 'DELETE') return reply(deleteStatus);
      if (path === identityPath && request.method === 'GET') return reply(identityStatus, identityStatus === 200 ? identity : { error: 'synthetic-directory-error' });
      if (path.includes('/role-mappings')) {
        if (malformedMappings) return reply(200, { unexpected: 'mapping-shape' });
        if (path.endsWith('/clients/realm-management-id/composite')) return reply(200, inheritedAdministrator ? [{ id: 'inherited-user-manager', name: 'manage-users', clientRole: true, containerId: 'realm-management-id' }] : []);
        if (path.endsWith('/realm/composite')) return reply(200, []);
        if (path.endsWith('/realm')) return reply(200, []);
        if (path.endsWith('/clients/realm-management-id')) return reply(200, []);
        return reply(200, { realmMappings: [], clientMappings: {} });
      }
      if (path.startsWith('/admin/realms/r04/clients')) return reply(200, emptyClients ? [] : [{ id: 'realm-management-id', clientId: 'realm-management' }]);
      return reply(404, { error: 'unexpected-fixture-route' });
    });
    server.listen(0, '127.0.0.1'); await once(server, 'listening');
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    process.env.KEYCLOAK_PROVISIONER_CLIENT_ID = 'r04-account-provisioner';
    process.env.KEYCLOAK_PROVISIONER_CLIENT_SECRET = 'synthetic-directory-secret';
    process.env.OIDC_UNIFIED_CLIENT_ID = 'web-client';
    process.env.OIDC_TOKEN_ENDPOINT = `${baseUrl}/token`;
    process.env.KEYCLOAK_ADMIN_BASE_URL = baseUrl;
    process.env.KEYCLOAK_REALM = 'r04';
  });
  beforeEach(() => {
    requests.length = 0;
    identityStatus = 200; deleteStatus = 204; malformedMappings = false; inheritedAdministrator = false; emptyClients = false;
    identity = { id: subject, username: 'ordinary-learner', firstName: '学员', enabled: true };
    directory = new KeycloakAccountProvisioner();
  });
  afterAll(async () => { await new Promise<void>(resolve => server.close(() => resolve())); process.env = originalEnv; });

  it('deletes exactly the frozen encoded subject and checks the original subject separately', async () => {
    await directory.deleteUser(subject);
    identityStatus = 404;
    await expect(directory.getUser(subject)).rejects.toBeInstanceOf(NotFoundException);
    expect(requests.filter(request => request.path !== '/token')).toEqual([
      { method: 'DELETE', path: identityPath }, { method: 'GET', path: identityPath },
    ]);
  });

  it('treats DELETE404 as an already absent identity while still distinguishing a failed GET', async () => {
    deleteStatus = 404;
    await expect(directory.deleteUser(subject)).resolves.toBeUndefined();
    identityStatus = 403;
    await expect(directory.getUser(subject)).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  it.each([401, 403, 500])('keeps GET%s separate from identity absence and redacts directory details', async status => {
    identityStatus = status;
    try {
      await directory.getUser(subject);
      throw new Error('Directory fault must reject');
    } catch (error) {
      expect(error).toBeInstanceOf(ServiceUnavailableException);
      expect(error).not.toBeInstanceOf(NotFoundException);
      expect(String(error)).not.toMatch(/synthetic-directory-(secret|only|error)/);
    }
  });

  it.each([401, 403, 500])('rejects DELETE%s as an unconfirmed directory result', async status => {
    deleteStatus = status;
    await expect(directory.deleteUser(subject)).rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(requests.filter(request => request.method === 'DELETE')).toHaveLength(1);
  });

  it('protects a service account using directory identity metadata', async () => {
    identity.serviceAccountClientId = 'automation-client';
    expect(await directory.learnerIdentity(subject)).toMatchObject({ protectedIdentity: true });
  });

  it('protects effective client administration inherited from composite or group assignments', async () => {
    inheritedAdministrator = true;
    expect(await directory.learnerIdentity(subject)).toMatchObject({ protectedIdentity: true });
    expect(requests.some(request => request.path.endsWith('/clients/realm-management-id/composite'))).toBe(true);
  });

  it('refuses malformed role mappings before approving a learner identity', async () => {
    malformedMappings = true;
    await expect(directory.learnerIdentity(subject)).rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(requests.some(request => request.method === 'DELETE' || request.method === 'PUT')).toBe(false);
  });
  it('refuses a successful empty client query before approving any directory writes', async () => {
    emptyClients = true;
    await expect(directory.learnerIdentity(subject)).rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(requests.some(request => request.path.startsWith('/admin/realms/r04/clients?'))).toBe(true);
    expect(requests.filter(request => request.path !== '/token').every(request => request.method === 'GET')).toBe(true);
    expect(requests.some(request => request.path.includes('/role-mappings/clients/'))).toBe(false);
  });

});
