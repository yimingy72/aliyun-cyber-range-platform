import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

export type FakeKeycloakIdentity = {
  id: string;
  username: string;
  firstName?: string;
  enabled: boolean;
  email?: string;
  password?: string;
  serviceAccountClientId?: string;
  attributes?: Record<string, string[]>;
};

export type FakeKeycloakCall = {
  method: string;
  path: string;
  body?: unknown;
};

export type FakeKeycloakServerOptions = {
  realm?: string;
  customHandler?: (
    req: IncomingMessage,
    res: ServerResponse,
    ctx: {
      baseUrl: string;
      realm: string;
      identities: Map<string, FakeKeycloakIdentity>;
      calls: FakeKeycloakCall[];
      reply: (status: number, data?: unknown) => void;
      readBody: () => Promise<string>;
    },
  ) => Promise<boolean> | boolean;
};

async function readStreamBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString('utf8');
}

export async function startFakeKeycloakServer(options: FakeKeycloakServerOptions = {}) {
  const realm = options.realm ?? 'test';
  const identities = new Map<string, FakeKeycloakIdentity>();
  const calls: FakeKeycloakCall[] = [];
  const state = {
    passwordPolicy: '',
    tokenFailStatus: 0,
    resetPasswordFailStatus: 0,
    updateFailStatus: 0,
    createMode: 'normal' as 'normal' | 'reject' | 'unavailable' | 'disconnect' | 'no-subject',
  };
  let baseUrl = '';

  const server: Server = createServer(async (req, res) => {
    const reqUrl = req.url ?? '/';
    const pathname = reqUrl.split('?')[0];
    const query = new URLSearchParams(reqUrl.includes('?') ? reqUrl.slice(reqUrl.indexOf('?') + 1) : '');
    const reply = (status: number, data?: unknown) => {
      res.statusCode = status;
      if (data === undefined || status === 204) {
        res.end();
        return;
      }
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify(data));
    };

    let cachedBody: string | undefined;
    const readBody = async () => (cachedBody ??= await readStreamBody(req));

    if (options.customHandler) {
      const handled = await options.customHandler(req, res, { baseUrl, realm, identities, calls, reply, readBody });
      if (handled) return;
    }

    const rawBody = ['POST', 'PUT', 'PATCH'].includes(req.method ?? '') ? await readBody() : '';
    let parsedBody: unknown = undefined;
    if (rawBody) {
      try { parsedBody = JSON.parse(rawBody); } catch { parsedBody = rawBody; }
    }
    calls.push({ method: req.method ?? 'GET', path: reqUrl, body: parsedBody });

    if (pathname === '/token' || pathname === `/realms/${realm}/protocol/openid-connect/token`) {
      if (state.tokenFailStatus) return reply(state.tokenFailStatus, { error: 'server_error' });
      return reply(200, { access_token: 'fake-keycloak-token', expires_in: 300 });
    }
    if (pathname === `/admin/realms/${realm}`) {
      return reply(200, { realm, passwordPolicy: state.passwordPolicy });
    }
    if (pathname === `/admin/realms/${realm}/clients`) {
      return reply(200, [{ id: 'realm-manager', clientId: 'realm-management' }]);
    }
    if (pathname.includes('/role-mappings/')) {
      return reply(200, []);
    }
    if (req.method === 'POST' && pathname === `/admin/realms/${realm}/users`) {
      const payload = (parsedBody ?? {}) as Record<string, any>;
      if (state.createMode === 'reject') return reply(400, { message: 'password policy rejected' });
      if (state.createMode === 'unavailable') return reply(503, { message: 'unavailable' });
      const subject = `sub-${randomUUID()}`;
      const password = Array.isArray(payload.credentials) ? payload.credentials[0]?.value : undefined;
      identities.set(subject, {
        id: subject,
        username: String(payload.username ?? ''),
        firstName: payload.firstName,
        enabled: payload.enabled !== false,
        email: payload.email,
        password,
      });
      if (state.createMode === 'disconnect') { req.socket.destroy(); return; }
      if (state.createMode === 'no-subject') return reply(201);
      res.setHeader('Location', `${baseUrl}/admin/realms/${realm}/users/${subject}`);
      return reply(201);
    }
    if (req.method === 'GET' && pathname === `/admin/realms/${realm}/users`) {
      const username = query.get('username');
      const exact = query.get('exact') === 'true';
      const rows = [...identities.values()].filter((u) =>
        !username ? true : exact ? u.username.toLowerCase() === username.toLowerCase() : u.username.toLowerCase().includes(username.toLowerCase()),
      );
      return reply(200, rows);
    }
    const userPrefix = `/admin/realms/${realm}/users/`;
    if (pathname.startsWith(userPrefix)) {
      const rest = pathname.slice(userPrefix.length);
      const [rawSub, action] = rest.split('/');
      const subject = decodeURIComponent(rawSub);
      const existing = identities.get(subject);
      if (req.method === 'GET' && !action) {
        return existing ? reply(200, existing) : reply(404, { error: 'Not Found' });
      }
      if (req.method === 'PUT' && action === 'reset-password') {
        if (state.resetPasswordFailStatus) return reply(state.resetPasswordFailStatus, { errorMessage: 'reset failed' });
        if (!existing) return reply(404, { error: 'Not Found' });
        existing.password = (parsedBody as { value?: string } | undefined)?.value;
        return reply(204);
      }
      if (req.method === 'POST' && action === 'logout') {
        return existing ? reply(204) : reply(404, { error: 'Not Found' });
      }
      if (req.method === 'PUT' && !action) {
        if (state.updateFailStatus) return reply(state.updateFailStatus, { errorMessage: 'update failed' });
        if (!existing) return reply(404, { error: 'Not Found' });
        Object.assign(existing, parsedBody ?? {});
        return reply(204);
      }
      if (req.method === 'DELETE' && !action) {
        if (!existing) return reply(404, { error: 'Not Found' });
        identities.delete(subject);
        return reply(204);
      }
    }
    return reply(404, { error: `Unhandled path: ${req.method} ${reqUrl}` });
  });

  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${address.port}`;

  return {
    server,
    baseUrl,
    realm,
    issuer: `${baseUrl}/realms/${realm}`,
    tokenUrl: `${baseUrl}/token`,
    adminBaseUrl: `${baseUrl}/admin/realms/${realm}`,
    identities,
    calls,
    state,
    reset() {
      identities.clear();
      calls.length = 0;
      state.passwordPolicy = '';
      state.tokenFailStatus = 0;
      state.resetPasswordFailStatus = 0;
      state.updateFailStatus = 0;
      state.createMode = 'normal';
    },
    async close() {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
