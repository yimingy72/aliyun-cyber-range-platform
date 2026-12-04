import { BadRequestException, ConflictException, ServiceUnavailableException } from '@nestjs/common';
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { IdentityDirectoryTimeout, KeycloakAccountProvisioner } from '../src/identity/keycloak-account-provisioner';

describe('R1.2 directory creation HTTP fault boundaries', () => {
  let server: Server;
  let directory: KeycloakAccountProvisioner;
  let createStatus: number;
  let location: string | undefined;
  let disconnectAfterCreate: boolean;
  const originalEnv = { ...process.env };
  const creations: Array<Record<string, unknown>> = [];
  const requests: Array<{ method: string; path: string }> = [];
  const input = { username: 'stable-technical-account', displayName: '中文学员', temporaryPassword: '=中文🔐  +密碼\t123!' };

  beforeAll(async () => {
    server = createServer(async (request, response) => {
      requests.push({ method: request.method!, path: request.url! });
      response.setHeader('Content-Type', 'application/json');
      if (request.url === '/token') {
        response.end(JSON.stringify({ access_token: 'directory-only-token', expires_in: 120 }));
        return;
      }
      if (request.method === 'POST' && request.url === '/admin/realms/r12/users') {
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(Buffer.from(chunk));
        creations.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        if (disconnectAfterCreate) {
          request.socket.destroy();
          return;
        }
        response.statusCode = createStatus;
        if (location !== undefined) response.setHeader('Location', location);
        response.end(JSON.stringify({ detail: 'directory-private-error-details' }));
        return;
      }
      response.statusCode = 404;
      response.end('{}');
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    process.env.KEYCLOAK_PROVISIONER_CLIENT_ID = 'r12-account-provisioner';
    process.env.KEYCLOAK_PROVISIONER_CLIENT_SECRET = 'directory-private-client-secret';
    process.env.OIDC_UNIFIED_CLIENT_ID = 'web-client';
    process.env.OIDC_TOKEN_ENDPOINT = `${baseUrl}/token`;
    process.env.KEYCLOAK_ADMIN_BASE_URL = baseUrl;
    process.env.KEYCLOAK_REALM = 'r12';
  });

  beforeEach(() => {
    creations.length = 0;
    requests.length = 0;
    createStatus = 201;
    location = '/admin/realms/r12/users/frozen-subject';
    disconnectAfterCreate = false;
    directory = new KeycloakAccountProvisioner();
  });

  afterAll(async () => {
    await new Promise<void>(resolve => server.close(() => resolve()));
    process.env = originalEnv;
  });

  it('sends the exact Unicode credential once without required first-login changes', async () => {
    expect(await directory.createUser(input)).toEqual({ id: 'frozen-subject' });
    expect(creations).toEqual([{
      username: input.username, enabled: true, firstName: input.displayName, requiredActions: [],
      credentials: [{ type: 'password', value: input.temporaryPassword, temporary: false }],
    }]);
    expect(requests.filter(request => request.method === 'POST' && request.path.endsWith('/users'))).toHaveLength(1);
    expect(requests.some(request => request.path.includes('username='))).toBe(false);
  });

  it.each([400, 409])('returns a known POST%s rejection without looking up or taking over a same-name identity', async status => {
    createStatus = status;
    await expect(directory.createUser(input)).rejects.toBeInstanceOf(status === 400 ? BadRequestException : ConflictException);
    expect(creations).toHaveLength(1);
    expect(requests.filter(request => request.path !== '/token')).toEqual([{ method: 'POST', path: '/admin/realms/r12/users' }]);
  });

  it.each([401, 403, 503])('does not retry POST%s and hides directory response details', async status => {
    createStatus = status;
    const error = await directory.createUser(input).catch(value => value);
    expect(error).toBeInstanceOf(ServiceUnavailableException);
    expect(String(error)).not.toMatch(/directory-private|directory-only|中文🔐/);
    expect(creations).toHaveLength(1);
    expect(requests.filter(request => request.path !== '/token')).toEqual([{ method: 'POST', path: '/admin/realms/r12/users' }]);
  });

  it('keeps a successful create without a subject distinguishable from a known validation rejection', async () => {
    location = undefined;
    const error = await directory.createUser(input).catch(value => value);
    expect(error).toBeInstanceOf(ServiceUnavailableException);
    expect(error).not.toBeInstanceOf(BadRequestException);
    expect(error).not.toBeInstanceOf(ConflictException);
    expect(creations).toHaveLength(1);
  });

  it('does not repeat a create after the server receives its body and drops the response', async () => {
    disconnectAfterCreate = true;
    await expect(directory.createUser(input)).rejects.toBeInstanceOf(IdentityDirectoryTimeout);
    expect(creations).toHaveLength(1);
    expect(requests.filter(request => request.path !== '/token')).toEqual([{ method: 'POST', path: '/admin/realms/r12/users' }]);
  });
});
