import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { NotFoundException } from '@nestjs/common';

export type FakeKeycloakIdentity = {
  id: string;
  username: string;
  firstName?: string;
  displayName?: string;
  enabled: boolean;
  email?: string;
  password?: string;
  protectedIdentity?: boolean;
  serviceAccountClientId?: string;
  attributes?: Record<string, string[]>;
};
export type FakeKeycloakCall = { method: string; path: string; body?: unknown };
export type FakeKeycloakCreateMode =
  'normal' | 'reject' | 'unavailable' | 'disconnect' | 'no-subject' | 'hold';
export type FakeKeycloakResetMode = 'normal' | 'reject' | 'unavailable' | 'disconnect' | 'hold';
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
  const identities = new Map<string, FakeKeycloakIdentity>(),
    calls: FakeKeycloakCall[] = [];
  const createdInputs: Array<{ username: string; firstName: string; credentials: Array<{ value: string }> }> =
      [],
    passwordWrites: Array<{ subject: string; password: string }> = [];
  const resetModes = new Map<string, FakeKeycloakResetMode>(),
    logoutFailures = new Set<string>(),
    logoutSubjects: string[] = [];
  const initialState = () => ({
    passwordPolicy: '',
    policyFault: false,
    policyReadCount: 0,
    tokenFailStatus: 0,
    resetPasswordFailStatus: 0,
    updateFailStatus: 0,
    createMode: 'normal' as FakeKeycloakCreateMode,
    heldResponse: undefined as ServerResponse | undefined,
    heldPolicyResponse: undefined as ServerResponse | undefined,
    heldIdentityResponse: undefined as ServerResponse | undefined,
    heldIdentityBody: undefined as FakeKeycloakIdentity | undefined,
    heldResetResponse: undefined as ServerResponse | undefined,
    holdIdentityUsername: undefined as string | undefined,
    enteredCreate: undefined as (() => void) | undefined,
    enteredReset: undefined as (() => void) | undefined,
    enteredIdentityRead: undefined as (() => void) | undefined,
    enterPolicy: undefined as (() => void) | undefined,
    onIdentityRead: undefined as (() => Promise<void>) | undefined,
    onPolicyRead: undefined as ((count: number) => Promise<void>) | undefined,
  });
  const state = initialState();
  let baseUrl = '';

  const server: Server = createServer(async (req, res) => {
    const reqUrl = req.url ?? '/',
      pathname = reqUrl.split('?')[0],
      query = new URLSearchParams(reqUrl.includes('?') ? reqUrl.slice(reqUrl.indexOf('?') + 1) : '');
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
    if (
      options.customHandler &&
      (await options.customHandler(req, res, { baseUrl, realm, identities, calls, reply, readBody }))
    )
      return;
    const rawBody = ['POST', 'PUT', 'PATCH'].includes(req.method ?? '') ? await readBody() : '';
    let parsedBody: unknown;
    if (rawBody) {
      try {
        parsedBody = JSON.parse(rawBody);
      } catch {
        parsedBody = rawBody;
      }
    }
    calls.push({ method: req.method ?? 'GET', path: reqUrl, body: parsedBody });
    if (pathname === '/token' || pathname === `/realms/${realm}/protocol/openid-connect/token`)
      return state.tokenFailStatus
        ? reply(state.tokenFailStatus, { error: 'server_error' })
        : reply(200, { access_token: 'fake-keycloak-token', expires_in: 300 });
    if (pathname === `/admin/realms/${realm}`) {
      state.policyReadCount += 1;
      await state.onPolicyRead?.(state.policyReadCount);
      if (state.policyFault && state.policyReadCount === 1) {
        state.heldPolicyResponse = res;
        state.enterPolicy?.();
        return;
      }
      return state.policyFault ? reply(503, {}) : reply(200, { realm, passwordPolicy: state.passwordPolicy });
    }
    if (pathname === `/admin/realms/${realm}/clients`)
      return reply(200, [{ id: 'realm-manager', clientId: 'realm-management' }]);
    if (pathname.includes('/role-mappings/')) return reply(200, []);
    if (req.method === 'POST' && pathname === `/admin/realms/${realm}/users`) {
      const payload = (parsedBody ?? {}) as Record<string, any>;
      createdInputs.push(payload as any);
      if (state.createMode === 'reject')
        return reply(400, { message: 'controlled password policy rejection' });
      if (state.createMode === 'unavailable') return reply(503, { message: 'controlled uncertain response' });
      const subject = `subject-${randomUUID()}`;
      identities.set(subject, {
        id: subject,
        username: String(payload.username ?? ''),
        firstName: payload.firstName,
        enabled: payload.enabled !== false,
        email: payload.email,
        password: Array.isArray(payload.credentials) ? payload.credentials[0]?.value : undefined,
      });
      if (state.createMode === 'disconnect') {
        req.socket.destroy();
        return;
      }
      if (state.createMode === 'no-subject') return reply(201, {});
      res.setHeader('Location', `${baseUrl}/admin/realms/${realm}/users/${subject}`);
      if (state.createMode === 'hold') {
        state.heldResponse = res;
        state.enteredCreate?.();
        return;
      }
      return reply(201, {});
    }
    if (req.method === 'GET' && pathname === `/admin/realms/${realm}/users`) {
      const username = query.get('username'),
        exact = query.get('exact') === 'true';
      return reply(
        200,
        [...identities.values()].filter((u) =>
          !username
            ? true
            : exact
              ? u.username.toLowerCase() === username.toLowerCase()
              : u.username.toLowerCase().includes(username.toLowerCase()),
        ),
      );
    }
    const userPrefix = `/admin/realms/${realm}/users/`;
    if (pathname.startsWith(userPrefix)) {
      const [rawSub, action] = pathname.slice(userPrefix.length).split('/'),
        subject = decodeURIComponent(rawSub),
        existing = identities.get(subject);
      if (req.method === 'GET' && !action) {
        if (existing && existing.username === state.holdIdentityUsername) {
          state.holdIdentityUsername = undefined;
          state.heldIdentityResponse = res;
          state.heldIdentityBody = { ...existing };
          state.enteredIdentityRead?.();
          return;
        }
        if (
          existing &&
          createdInputs.some((inp) => inp.username === existing.username) &&
          state.onIdentityRead
        ) {
          const change = state.onIdentityRead;
          state.onIdentityRead = undefined;
          await change();
        }
        return existing ? reply(200, existing) : reply(404, { error: 'Not Found' });
      }
      if (req.method === 'PUT' && action === 'reset-password') {
        const value = (parsedBody as { value?: string } | undefined)?.value ?? '';
        passwordWrites.push({ subject, password: value });
        const mode = resetModes.get(subject) ?? 'normal';
        if (mode === 'reject') return reply(400, {});
        if (mode === 'unavailable') return reply(503, {});
        if (mode === 'disconnect') {
          req.socket.destroy();
          return;
        }
        if (mode === 'hold') {
          state.heldResetResponse = res;
          state.enteredReset?.();
          return;
        }
        if (state.resetPasswordFailStatus)
          return reply(state.resetPasswordFailStatus, { errorMessage: 'reset failed' });
        if (!existing) return reply(404, { error: 'Not Found' });
        existing.password = value;
        return reply(204);
      }
      if (req.method === 'POST' && action === 'logout') {
        logoutSubjects.push(subject);
        return logoutFailures.has(subject)
          ? reply(503, {})
          : existing
            ? reply(204)
            : reply(404, { error: 'Not Found' });
      }
      if (req.method === 'PUT' && !action) {
        if (state.updateFailStatus) return reply(state.updateFailStatus, { errorMessage: 'update failed' });
        if (!existing) return reply(404, { error: 'Not Found' });
        Object.assign(existing, parsedBody ?? {});
        return reply(204);
      }
      if (req.method === 'DELETE' && !action) {
        identities.delete(subject);
        return reply(204);
      }
    }
    return reply(404, { error: `Unhandled path: ${req.method} ${reqUrl}` });
  });

  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    server,
    baseUrl,
    realm,
    issuer: `${baseUrl}/realms/${realm}`,
    tokenUrl: `${baseUrl}/token`,
    adminBaseUrl: `${baseUrl}/admin/realms/${realm}`,
    identities,
    calls,
    createdInputs,
    passwordWrites,
    resetModes,
    logoutFailures,
    logoutSubjects,
    state,
    closeHeld() {
      state.heldResponse?.destroy();
      state.heldPolicyResponse?.destroy();
      state.heldResetResponse?.destroy();
      state.heldIdentityResponse?.destroy();
    },
    reset() {
      identities.clear();
      calls.length = 0;
      createdInputs.length = 0;
      passwordWrites.length = 0;
      resetModes.clear();
      logoutFailures.clear();
      logoutSubjects.length = 0;
      Object.assign(state, initialState());
    },
    async close() {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

export function createInMemoryDirectoryMock(
  opts: { notFoundError?: boolean; protectedSuffix?: string } = {},
) {
  const identities = new Map<
    string,
    { id: string; username: string; displayName: string; enabled: boolean; protectedIdentity?: boolean }
  >();
  const getImpl = async (subject: string) => {
    const f = identities.get(subject);
    if (!f)
      throw opts.notFoundError
        ? new NotFoundException('原身份不存在')
        : new Error('fixture identity missing');
    return { ...f };
  };
  const getUser = jest.fn(getImpl);
  const learnerImpl = async (subject: string) => {
    const u = await getUser(subject);
    return {
      ...u,
      protectedIdentity: opts.protectedSuffix
        ? subject.endsWith(opts.protectedSuffix) || u.protectedIdentity
        : u.protectedIdentity,
    };
  };
  const deleteImpl = async (subject: string) => {
    identities.delete(subject);
  };
  const directory = {
    getUser,
    learnerIdentity: jest.fn(learnerImpl),
    createUser: jest.fn(async ({ username, displayName }: { username: string; displayName: string }) => {
      const id = `subject-${randomUUID()}`;
      identities.set(id, { id, username, displayName, enabled: true, protectedIdentity: false });
      return { id };
    }),
    updateProfile: jest.fn(async (subject: string, name: string) => {
      identities.get(subject)!.displayName = name;
    }),
    setEnabled: jest.fn(async (subject: string, enabled: boolean) => {
      identities.get(subject)!.enabled = enabled;
    }),
    logout: jest.fn(async () => undefined),
    resetPassword: jest.fn(async (_s: string, _p: string) => undefined),
    deleteUser: jest.fn(deleteImpl),
  };
  return {
    identities,
    directory,
    reset() {
      identities.clear();
      jest.clearAllMocks();
      directory.getUser.mockImplementation(getImpl);
      directory.learnerIdentity.mockImplementation(learnerImpl);
      directory.deleteUser.mockImplementation(deleteImpl);
    },
  };
}
