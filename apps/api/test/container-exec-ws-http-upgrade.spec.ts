import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import net, { type AddressInfo } from 'node:net';
import { PassThrough, type Duplex } from 'node:stream';

import { ForbiddenException, type INestApplication } from '@nestjs/common';
import { HttpAdapterHost } from '@nestjs/core';
import { Test } from '@nestjs/testing';

import { getCurrentCloudWorkspaceScope, runInCloudWorkspace } from '../src/auth/cloud-workspace-scope';
import { assertDelegatedApiScopes } from '../src/auth/delegated-api-scopes';
import { apiPermissionRule } from '../src/authorization/api-permissions';
import { configureApp } from '../src/bootstrap/configure-app';
import {
  ensureSelectiveHttpUpgradePolicy,
  isWebSocketUpgradeRequest,
} from '../src/bootstrap/http-upgrade-policy';
import {
  ContainerExecTerminalService,
  ContainerExecWsGateway,
  ContainerHostBootstrapController,
  ContainerHostPoolPersistenceService,
  ContainerHostPoolService,
  ContainerProxyAuthService,
  CONTAINER_PROXY_COOKIE_NAME,
  ContainerRuntimeController,
  HostBootstrapTokenService,
  VNC_PROXY_COOKIE_NAME,
  VncProxyAuthService,
  createRfc6455Transport,
  isContainerExecWebSocketUpgradeRequest,
  normalizeBareContainerUpstream,
} from '../src/container-runtime';
import { PrismaService } from '../src/database/prisma.service';
import { scopePrismaQuery } from '../src/database/prisma-workspace-scope';
import { LearnerAuthController } from '../src/identity/learner-auth.controller';
import { LearnerAuthService } from '../src/identity/learner-auth.service';
import { saveEnv } from './support/aliyun-harness';
import { FakeSocket, WS_KEY, WS_MAGIC_GUID } from './support/docker-harness';

const runUpgrade = async (gw: ContainerExecWsGateway, url: string, headers: Record<string, string> = {}) => {
  const sock = new FakeSocket();
  await gw.handleUpgrade(
    {
      url,
      headers: {
        host: 'range.example.com',
        origin: 'https://range.example.com',
        'sec-websocket-key': WS_KEY,
        ...headers,
      },
    } as any,
    sock as unknown as Duplex,
  );
  return sock;
};
const mkBootCtrl = (
  proxyAuth: ContainerProxyAuthService,
  persist: any,
  prisma: any,
  oidc?: any,
  userRes?: any,
  vncAuth?: any,
  access?: any,
) =>
  new ContainerHostBootstrapController(
    new HostBootstrapTokenService({ tokenSecret: 'b'.repeat(40) }),
    proxyAuth,
    persist,
    prisma,
    oidc,
    userRes,
    vncAuth,
    access,
  );

interface RawHttpResponse {
  statusCode: number;
  headers: Record<string, string>;
  body: string;
}

function parseHttp(raw: string, eof = false): RawHttpResponse | null {
  const idx = raw.indexOf('\r\n\r\n');
  if (idx === -1) return null;
  const lines = raw.slice(0, idx).split('\r\n');
  const m = /^HTTP\/1\.1\s+(\d{3})\b/.exec(lines[0] ?? '');
  if (!m) return null;
  const statusCode = Number(m[1]);
  const headers: Record<string, string> = {};
  for (const line of lines.slice(1)) {
    const c = line.indexOf(':');
    if (c > 0) headers[line.slice(0, c).trim().toLowerCase()] = line.slice(c + 1).trim();
  }
  const rest = raw.slice(idx + 4);
  if (statusCode === 101 || statusCode === 204 || eof) return { statusCode, headers, body: rest };
  if (headers['content-length'] !== undefined) {
    const exp = Number(headers['content-length']);
    if (Buffer.byteLength(rest, 'utf8') < exp) return null;
    return { statusCode, headers, body: Buffer.from(rest, 'utf8').subarray(0, exp).toString('utf8') };
  }
  return (headers['transfer-encoding'] ?? '').toLowerCase().includes('chunked') && rest.includes('0\r\n\r\n')
    ? { statusCode, headers, body: rest }
    : null;
}

const sendRawHttp = (port: number, requestLines: string[], body = ''): Promise<RawHttpResponse> =>
  new Promise((resolve, reject) => {
    const sock = net.createConnection({ host: '127.0.0.1', port }, () => {
      const lines = body
        ? [...requestLines, `Content-Length: ${Buffer.byteLength(body, 'utf8')}`]
        : requestLines;
      sock.write(`${lines.join('\r\n')}\r\n\r\n${body}`);
    });
    let raw = '';
    let done = false;
    const finish = (fn: () => void) => {
      if (!done) {
        done = true;
        clearTimeout(t);
        sock.destroy();
        fn();
      }
    };
    const t = setTimeout(() => finish(() => reject(new Error(`HTTP timeout (${raw.length}B)`))), 2000);
    sock.on('data', (c: Buffer) => {
      raw += c.toString('utf8');
      const p = parseHttp(raw);
      if (p) finish(() => resolve(p));
    });
    sock.on('end', () => {
      const p = parseHttp(raw, true);
      finish(() => (p ? resolve(p) : reject(new Error(`Incomplete HTTP: ${raw}`))));
    });
    sock.on('error', (e) => finish(() => reject(e)));
  });

const h2cPostLines = (port: number, auth = 'keycloak-client-secret') => [
  'POST /auth/learners/keycloak-browser HTTP/1.1',
  `Host: 127.0.0.1:${port}`,
  `Authorization: Bearer ${auth}`,
  'Connection: Upgrade, HTTP2-Settings',
  'HTTP2-Settings: AAEAAEAAAAIAAAAAAAMAAAAAAAQBAAAAAAUAAEAAAAYABgAA',
  'Upgrade: h2c',
  'User-Agent: Java-http-client/21.0.13',
  'Content-Type: application/json',
];

async function createRealHttpApp(useConfigureApp: boolean) {
  const claimed = new Set<string>();
  const execStream = new PassThrough();
  const dockerClient = {
    createExec: jest.fn(async () => ({ id: 'exec-live-1' })),
    startExecStream: jest.fn(async (execId: string) => ({
      execId,
      tty: true,
      stream: execStream,
      write: jest.fn(() => true),
      close: jest.fn(() => {
        if (!execStream.destroyed) execStream.destroy();
      }),
    })),
    resizeExec: jest.fn(async () => undefined),
    inspectExec: jest.fn(async () => ({ ID: 'exec-live-1', Running: false, ExitCode: 0 })),
  };
  const execTerminal = new ContainerExecTerminalService(
    { tokenSecret: 's'.repeat(40) },
    { resolveDockerClient: async () => dockerClient as any },
    () => new Date(),
    {
      consumeJtiOnceAsync: jest.fn(async (h: string) => {
        if (claimed.has(h)) return false;
        claimed.add(h);
        return true;
      }),
    },
  );
  const poolService = {
    getHost: jest.fn(() => ({ hostKey: 'host-1' })),
    getDockerClientForHost: jest.fn(() => dockerClient),
    getSingleDeployment: jest.fn(),
    listRangeDeployments: jest.fn(() => []),
  };
  const persistence = {
    findActiveLeaseByInstanceId: jest.fn(async () => ({
      id: 'lease-1',
      cloudWorkspaceId: 'ws-1',
      hostKey: 'host-1',
      instanceId: 'inst-1',
      ownerUserId: 'user-a',
      status: 'active',
      deploymentDetails: { containerId: 'ctr-123' },
      externalAccess: {},
    })),
    hydrateHostIntoPool: jest.fn(async () => undefined),
  };
  const prisma = {
    platformUser: {
      findUnique: jest.fn(async () => ({ id: 'user-a', role: 'user', isPlatformManager: false })),
    },
  };
  const moduleRef = await Test.createTestingModule({
    controllers: [LearnerAuthController],
    providers: [
      {
        provide: LearnerAuthService,
        useValue: {
          keycloakBrowser: jest.fn(async (bearer: string, body: Record<string, unknown>) => ({
            staff: true,
            classes: [],
            echoedBearer: bearer,
            echoedUsername: body.username,
          })),
        },
      },
      { provide: ContainerExecTerminalService, useValue: execTerminal },
      { provide: ContainerHostPoolService, useValue: poolService },
      { provide: ContainerHostPoolPersistenceService, useValue: persistence },
      { provide: PrismaService, useValue: prisma },
      {
        provide: ContainerExecWsGateway,
        useFactory: (h: HttpAdapterHost) =>
          new ContainerExecWsGateway(execTerminal, poolService as any, h, persistence as any, prisma as any),
        inject: [HttpAdapterHost],
      },
    ],
  }).compile();
  const app: INestApplication = moduleRef.createNestApplication();
  if (useConfigureApp) configureApp(app);
  await app.init();
  const server = app.getHttpServer();
  const sockets = new Set<net.Socket>();
  server.on('connection', (s: net.Socket) => {
    sockets.add(s);
    s.on('close', () => sockets.delete(s));
  });
  await app.listen(0, '127.0.0.1');
  return {
    port: (server.address() as AddressInfo).port,
    execTerminal,
    async close() {
      if (!execStream.destroyed) execStream.destroy();
      for (const s of sockets) if (!s.destroyed) s.destroy();
      if (typeof server?.closeAllConnections === 'function') server.closeAllConnections();
      await app.close();
    },
  };
}

describe('Selective HTTP upgrade policy, ContainerExecWsGateway & forward-auth security', () => {
  it('enforces upgrade predicates and installs idempotent allowlist shouldUpgradeCallback', () => {
    expect(isWebSocketUpgradeRequest({ method: 'GET', headers: { upgrade: 'websocket' } })).toBe(true);
    expect(isWebSocketUpgradeRequest({ method: 'GET', headers: { upgrade: 'h2c, WebSocket' } })).toBe(true);
    expect(isWebSocketUpgradeRequest({ method: 'POST', headers: { upgrade: 'websocket' } })).toBe(false);
    expect(isWebSocketUpgradeRequest({ method: 'POST', headers: { upgrade: 'h2c' } })).toBe(false);
    expect(isWebSocketUpgradeRequest({ method: 'GET', headers: { upgrade: 'h2c' } })).toBe(false);

    expect(
      isContainerExecWebSocketUpgradeRequest({
        method: 'GET',
        url: '/ws/openstack/containers/inst-1/exec',
        headers: { upgrade: 'websocket' },
      }),
    ).toBe(true);
    expect(
      isContainerExecWebSocketUpgradeRequest({
        method: 'GET',
        url: '/ws/openstack/containers/inst-1/exec?token=abc',
        headers: { upgrade: 'WebSocket' },
      }),
    ).toBe(true);
    expect(
      isContainerExecWebSocketUpgradeRequest({
        method: 'POST',
        url: '/auth/learners/keycloak-browser',
        headers: { upgrade: 'h2c' },
      }),
    ).toBe(false);
    expect(
      isContainerExecWebSocketUpgradeRequest({
        method: 'GET',
        url: '/auth/learners/keycloak-browser',
        headers: { upgrade: 'websocket' },
      }),
    ).toBe(false);
    expect(
      isContainerExecWebSocketUpgradeRequest({
        method: 'POST',
        url: '/ws/openstack/containers/inst-1/exec',
        headers: { upgrade: 'websocket' },
      }),
    ).toBe(false);

    const fakeServer: any = {};
    ensureSelectiveHttpUpgradePolicy(fakeServer);
    const cb = fakeServer.shouldUpgradeCallback;
    expect(cb({ method: 'POST', url: '/auth/learners/keycloak-browser', headers: { upgrade: 'h2c' } })).toBe(
      false,
    );
    ensureSelectiveHttpUpgradePolicy(fakeServer, isContainerExecWebSocketUpgradeRequest);
    ensureSelectiveHttpUpgradePolicy(fakeServer, isContainerExecWebSocketUpgradeRequest);
    expect(fakeServer.shouldUpgradeCallback).toBe(cb);
    expect(
      cb({ method: 'GET', url: '/ws/openstack/containers/inst-1/exec', headers: { upgrade: 'websocket' } }),
    ).toBe(true);
    expect(cb({ method: 'POST', url: '/auth/learners/keycloak-browser', headers: { upgrade: 'h2c' } })).toBe(
      false,
    );
  });

  it('handles real TCP h2c POST (incl. keep-alive & standalone gateway), routes WS 101/CSWSH 403, and returns 404 on unsupported upgrades', async () => {
    const f1 = await createRealHttpApp(true);
    const f2 = await createRealHttpApp(false);
    try {
      const r1 = await sendRawHttp(
        f1.port,
        h2cPostLines(f1.port),
        JSON.stringify({ username: 'admin', address: '127.0.0.1', staffSubject: 'staff-1' }),
      );
      expect(r1.statusCode).toBe(200);
      expect(JSON.parse(r1.body)).toEqual({
        staff: true,
        classes: [],
        echoedBearer: 'keycloak-client-secret',
        echoedUsername: 'admin',
      });

      // Keep-alive reuse on same TCP socket
      const [ka1, ka2] = await new Promise<[RawHttpResponse, RawHttpResponse]>((resolve, reject) => {
        const sock = net.createConnection({ host: '127.0.0.1', port: f1.port });
        const mkReq = (u: string) => {
          const b = JSON.stringify({ username: u, address: '127.0.0.1', staffSubject: '' });
          return `${[...h2cPostLines(f1.port), `Content-Length: ${Buffer.byteLength(b)}`].join('\r\n')}\r\n\r\n${b}`;
        };
        let buf = '';
        let first: RawHttpResponse | null = null;
        const timer = setTimeout(() => {
          sock.destroy();
          reject(new Error('Keep-alive timeout'));
        }, 2000);
        sock.on('connect', () => sock.write(mkReq('learner-1')));
        sock.on('data', (c: Buffer) => {
          buf += c.toString('utf8');
          const p = parseHttp(buf);
          if (!p) return;
          if (!first) {
            first = p;
            buf = '';
            sock.write(mkReq('learner-2'));
          } else {
            clearTimeout(timer);
            sock.destroy();
            resolve([first, p]);
          }
        });
        sock.on('error', (e) => {
          clearTimeout(timer);
          reject(e);
        });
      });
      expect(ka1.statusCode).toBe(200);
      expect(JSON.parse(ka1.body).echoedUsername).toBe('learner-1');
      expect(ka2.statusCode).toBe(200);
      expect(JSON.parse(ka2.body).echoedUsername).toBe('learner-2');

      // Genuine WS upgrade: CSWSH 403 + valid 101
      const badOrigin = await sendRawHttp(f1.port, [
        'GET /ws/openstack/containers/inst-1/exec HTTP/1.1',
        `Host: 127.0.0.1:${f1.port}`,
        'Origin: https://evil.attacker.invalid',
        'Connection: Upgrade',
        'Upgrade: websocket',
        'Sec-WebSocket-Version: 13',
        `Sec-WebSocket-Key: ${WS_KEY}`,
      ]);
      expect(badOrigin.statusCode).toBe(403);
      const { token } = f1.execTerminal.issueExecToken({
        userId: 'user-a',
        workspaceId: 'ws-1',
        instanceId: 'inst-1',
        hostKey: 'host-1',
        containerId: 'ctr-123',
      });
      const proto = `cexec-token.${token}`;
      const okWs = await sendRawHttp(f1.port, [
        'GET /ws/openstack/containers/inst-1/exec HTTP/1.1',
        `Host: 127.0.0.1:${f1.port}`,
        `Origin: http://127.0.0.1:${f1.port}`,
        'Connection: Upgrade',
        'Upgrade: websocket',
        'Sec-WebSocket-Version: 13',
        `Sec-WebSocket-Key: ${WS_KEY}`,
        `Sec-WebSocket-Protocol: ${proto}`,
      ]);
      expect(okWs.statusCode).toBe(101);
      expect(okWs.headers.upgrade).toBe('websocket');
      expect(okWs.headers['sec-websocket-accept']).toBe(
        createHash('sha1').update(`${WS_KEY}${WS_MAGIC_GUID}`).digest('base64'),
      );
      expect(okWs.headers['sec-websocket-protocol']).toBe(proto);

      // Unsupported upgrade paths return 404 promptly
      expect(
        (
          await sendRawHttp(f1.port, [
            'GET /not-a-supported-ws-route HTTP/1.1',
            `Host: 127.0.0.1:${f1.port}`,
            'Connection: Upgrade',
            'Upgrade: websocket',
            'Sec-WebSocket-Version: 13',
            `Sec-WebSocket-Key: ${WS_KEY}`,
          ])
        ).statusCode,
      ).toBe(404);
      expect(
        (
          await sendRawHttp(
            f1.port,
            [
              'POST /ws/openstack/containers/inst-1/exec HTTP/1.1',
              `Host: 127.0.0.1:${f1.port}`,
              'Connection: Upgrade',
              'Upgrade: websocket',
              'Content-Type: application/json',
            ],
            '{}',
          )
        ).statusCode,
      ).toBe(404);
      expect(
        (
          await sendRawHttp(f1.port, [
            'GET /ws/openstack/containers/inst-1/exec HTTP/1.1',
            `Host: 127.0.0.1:${f1.port}`,
            'Connection: Upgrade, HTTP2-Settings',
            'HTTP2-Settings: AAEAAEAAAAIAAAAAAAMAAAAAAAQBAAAAAAUAAEAAAAYABgAA',
            'Upgrade: h2c',
          ])
        ).statusCode,
      ).toBe(404);

      // Standalone gateway (without configureApp) also protects h2c POST
      const r2 = await sendRawHttp(
        f2.port,
        h2cPostLines(f2.port, 'standalone-secret'),
        JSON.stringify({ username: 'admin', address: '127.0.0.1', staffSubject: '' }),
      );
      expect(r2.statusCode).toBe(200);
      expect(JSON.parse(r2.body)).toEqual({
        staff: true,
        classes: [],
        echoedBearer: 'standalone-secret',
        echoedUsername: 'admin',
      });
    } finally {
      await Promise.all([f1.close(), f2.close()]);
    }
  });

  it('enforces CSWSH, live lease/replay, RFC6455 masking/fragmentation, HttpOnly proxy cookie, system workspace scope & malformed-URL 400', async () => {
    const buildMaskedFrame = (opcode: number, payload: Buffer, fin = true) => {
      const mask = Buffer.from([0x12, 0x34, 0x56, 0x78]);
      const masked = Buffer.alloc(payload.length);
      for (let i = 0; i < payload.length; i += 1) masked[i] = payload[i]! ^ mask[i % 4]!;
      return Buffer.concat([
        Buffer.from([(fin ? 0x80 : 0x00) | (opcode & 0x0f), 0x80 | payload.length]),
        mask,
        masked,
      ]);
    };
    const OS_SCOPE = {
      cloudWorkspaceId: 'ws-os-sec4b',
      provider: 'openstack' as const,
      accountUid: 'sec4b:proj-1',
    };
    const USER_A = { id: 'user-a', username: 'alice', role: 'user' as const, isPlatformManager: false };
    const USER_B = { id: 'user-b', username: 'bob', role: 'user' as const, isPlatformManager: false };

    const makeExecFixture = (leaseOverride?: Partial<any>, failAttach = false) => {
      const claimed = new Set<string>();
      const dockerClient = {
        createExec: jest.fn(async () => {
          if (failAttach) throw new Error('docker unavailable');
          return { id: 'exec-1' };
        }),
        startExecStream: jest.fn(async () => ({
          write: jest.fn(),
          resize: jest.fn(),
          close: jest.fn(),
          onData: jest.fn(),
          onClose: jest.fn(),
        })),
      };
      const execTerminal = new ContainerExecTerminalService(
        { tokenSecret: 'e'.repeat(40) },
        { resolveDockerClient: async () => dockerClient as any },
        () => new Date(),
        {
          consumeJtiOnceAsync: jest.fn(async (h: string) => {
            if (claimed.has(h)) return false;
            claimed.add(h);
            return true;
          }),
        },
      );
      const persistence = {
        findActiveLeaseByInstanceId: jest.fn(async () =>
          leaseOverride === null
            ? null
            : {
                id: 'lease-1',
                cloudWorkspaceId: 'ws-1',
                hostKey: 'host-1',
                instanceId: 'inst-1',
                ownerUserId: 'user-a',
                status: 'active',
                deploymentDetails: { containerId: 'ctr-123' },
                externalAccess: {},
                ...leaseOverride,
              },
        ),
      };
      const prisma = {
        platformUser: {
          findUnique: jest.fn(async ({ where }: any) => ({
            id: where.id,
            role: 'user',
            isPlatformManager: false,
          })),
        },
      };
      return {
        execTerminal,
        gateway: new ContainerExecWsGateway(
          execTerminal,
          {
            getDockerClientForHost: jest.fn(() => dockerClient),
            getSingleDeployment: jest.fn(),
            listRangeDeployments: jest.fn(() => []),
          } as any,
          undefined,
          persistence as any,
          prisma as any,
        ),
      };
    };

    // Origin, wrong owner, subprotocol + replay
    const f1 = makeExecFixture();
    const s1 = await runUpgrade(
      f1.gateway,
      `/ws/openstack/containers/inst-1/exec?token=${f1.execTerminal.issueExecToken({ userId: 'user-a', workspaceId: 'ws-1', instanceId: 'inst-1', hostKey: 'host-1', containerId: 'ctr-123' }).token}`,
      { origin: 'https://evil.attacker.tld' },
    );
    expect(s1.writtenText()).toContain('HTTP/1.1 403 Forbidden');
    expect(s1.writtenText()).not.toContain('101 Switching Protocols');

    const f2 = makeExecFixture({ ownerUserId: 'user-b' });
    const s2 = await runUpgrade(
      f2.gateway,
      `/ws/openstack/containers/inst-1/exec?token=${f2.execTerminal.issueExecToken({ userId: 'user-a', workspaceId: 'ws-1', instanceId: 'inst-1', hostKey: 'host-1', containerId: 'ctr-123' }).token}`,
    );
    expect(s2.writtenText()).toContain('HTTP/1.1 403 Forbidden');

    const f3 = makeExecFixture({}, true);
    const proto = `cexec-token.${f3.execTerminal.issueExecToken({ userId: 'user-a', workspaceId: 'ws-1', instanceId: 'inst-1', hostKey: 'host-1', containerId: 'ctr-123' }).token}`;
    const s3 = await runUpgrade(f3.gateway, '/ws/openstack/containers/inst-1/exec', {
      'sec-websocket-protocol': proto,
    });
    expect(s3.writtenText()).toContain('HTTP/1.1 101 Switching Protocols');
    expect(s3.writtenText()).toContain(`Sec-WebSocket-Protocol: ${proto}`);
    expect(
      (
        await runUpgrade(f3.gateway, '/ws/openstack/containers/inst-1/exec', {
          'sec-websocket-protocol': proto,
        })
      ).writtenText(),
    ).toContain('HTTP/1.1 401 Unauthorized');

    // RFC6455 unmasked close 1002 + fragmented text frame reassembly
    const sUnmasked = new FakeSocket();
    createRfc6455Transport(sUnmasked as unknown as Duplex);
    sUnmasked.emit('data', Buffer.from([0x81, 0x02, 0x68, 0x69]));
    expect(sUnmasked.destroyed).toBe(true);
    expect(Buffer.concat(sUnmasked.writes).readUInt16BE(2)).toBe(1002);

    const sFrag = new FakeSocket();
    const received: string[] = [];
    createRfc6455Transport(sFrag as unknown as Duplex).onMessage((m) => received.push(String(m)));
    sFrag.emit('data', buildMaskedFrame(0x1, Buffer.from('hel'), false));
    expect(received).toHaveLength(0);
    sFrag.emit('data', buildMaskedFrame(0x0, Buffer.from('lo'), true));
    expect(received).toEqual(['hello']);

    // Bare upstream SSRF, delegated scopes, HttpOnly proxy cookie, system workspace scope & malformed percent-encoding 400
    expect(normalizeBareContainerUpstream('http://10.10.2.15:30080')).toBe('10.10.2.15:30080');
    expect(normalizeBareContainerUpstream('10.10.2.15:30080')).toBe('10.10.2.15:30080');
    for (const bad of ['http://169.254.169.254:80', 'http://127.0.0.1:8080', 'http://10.10.2.15:30080/evil'])
      expect(() => normalizeBareContainerUpstream(bad)).toThrow();
    expect(apiPermissionRule('POST', '/admin/openstack/containers/ctr-web-1/proxy-session')).toMatchObject({
      all: ['range.instance.read'],
    });
    expect(() =>
      assertDelegatedApiScopes(
        'POST',
        '/admin/openstack/containers/ctr-web-1/proxy-session',
        new Set(['instances:read']),
      ),
    ).not.toThrow();
    expect(() =>
      assertDelegatedApiScopes(
        'POST',
        '/admin/openstack/containers/ctr-web-1/proxy-session',
        new Set(['templates:read']),
      ),
    ).toThrow(ForbiddenException);

    const proxyAuth = new ContainerProxyAuthService('p'.repeat(64));
    const observedScopes: unknown[] = [];
    const lease = {
      id: 'lease-p1',
      cloudWorkspaceId: OS_SCOPE.cloudWorkspaceId,
      hostKey: 'host-2',
      instanceId: 'ctr-web-1',
      ownerUserId: USER_A.id,
      status: 'active',
      deploymentDetails: { containerId: 'cid-host2' },
      externalAccess: { mode: 'http_proxy', upstreamUrl: 'http://10.88.0.12:31001' },
    };
    const persist = {
      findActiveLeaseByInstanceId: jest.fn(async (wsId: string, instId: string, hostKey?: string) => {
        const sc = getCurrentCloudWorkspaceScope();
        observedScopes.push(sc);
        scopePrismaQuery(
          'ContainerHostLease',
          'findFirst',
          { where: { cloudWorkspaceId: wsId, instanceId: instId, ...(hostKey ? { hostKey } : {}) } },
          sc,
        );
        return lease;
      }),
      findActiveLeaseByInstanceIdAnyWorkspace: jest.fn(async () => lease),
    };
    const prisma = {
      platformUser: {
        findUnique: jest.fn(async (a: any) => {
          const sc = getCurrentCloudWorkspaceScope();
          observedScopes.push(sc);
          scopePrismaQuery('PlatformUser', 'findUnique', a, sc);
          return { id: USER_A.id, role: 'user', isPlatformManager: false };
        }),
      },
    };

    let setCookie = '';
    await runInCloudWorkspace(OS_SCOPE, async () => {
      const ctrl = new ContainerRuntimeController({} as any, persist as any, {} as any, proxyAuth);
      expect(
        (
          await ctrl.issueContainerProxySession({ adminUser: USER_A } as any, 'ctr-web-1', 'https', {
            setHeader: (k: string, v: string) => {
              if (k === 'Set-Cookie') setCookie = v;
            },
          } as any)
        ).proxyPath,
      ).toBe('/container-proxy/ctr-web-1/');
      expect(setCookie).toContain('HttpOnly');
      expect(setCookie).toContain('Secure');
      expect(setCookie).toContain('Path=/container-proxy/ctr-web-1');
      await expect(
        ctrl.issueContainerProxySession({ adminUser: USER_B } as any, 'ctr-web-1', 'https', {
          setHeader: jest.fn(),
        } as any),
      ).rejects.toThrow(ForbiddenException);
    });
    observedScopes.length = 0;
    const authHeaders: Record<string, string> = {};
    const verified = await mkBootCtrl(proxyAuth, persist, prisma).verifyContainerProxyAuth(
      '/container-proxy/ctr-web-1/static/app.js',
      setCookie.split(';')[0]!,
      undefined,
      undefined,
      {
        setHeader: (k: string, v: string) => {
          authHeaders[k] = v;
        },
      } as any,
    );
    expect(verified.authorized).toBe(true);
    expect(authHeaders['X-Container-Upstream']).toBe('10.88.0.12:31001');
    expect(observedScopes.every((s) => s && typeof s === 'object' && (s as any).system === true)).toBe(true);

    const dc = {
      createExec: jest.fn(async () => ({ id: 'exec-h2' })),
      startExecStream: jest.fn(async () => ({
        write: jest.fn(),
        resize: jest.fn(),
        close: jest.fn(),
        onData: jest.fn(),
        onClose: jest.fn(),
      })),
    };
    const term = new ContainerExecTerminalService(
      { tokenSecret: 'e'.repeat(40) },
      { resolveDockerClient: async () => dc as any },
    );
    const gw = new ContainerExecWsGateway(
      term,
      {
        getDockerClientForHost: jest.fn(() => dc),
        getSingleDeployment: jest.fn(),
        listRangeDeployments: jest.fn(() => []),
      } as any,
      undefined,
      persist as any,
      prisma as any,
    );
    const sock = await runUpgrade(gw, '/ws/openstack/containers/ctr-web-1/exec', {
      'sec-websocket-protocol': `cexec-token.${term.issueExecToken({ userId: USER_A.id, workspaceId: OS_SCOPE.cloudWorkspaceId, instanceId: 'ctr-web-1', hostKey: 'host-2', containerId: 'cid-host2' }).token}`,
    });
    expect(sock.writtenText()).toContain('HTTP/1.1 101 Switching Protocols');
    expect(persist.findActiveLeaseByInstanceId).toHaveBeenCalledWith(
      OS_SCOPE.cloudWorkspaceId,
      'ctr-web-1',
      'host-2',
    );

    // Malformed percent-encoding & unhandled upgrade error -> 400 Bad Request
    const badPct = await runUpgrade(gw, '/ws/openstack/containers/%E0%A4%A/exec');
    expect(badPct.writtenText()).toContain('HTTP/1.1 400 Bad Request');
    expect(badPct.destroyed).toBe(true);

    const fakeSrv = new EventEmitter();
    const gwSrv = new ContainerExecWsGateway(
      term,
      {} as any,
      { httpAdapter: { getHttpServer: () => fakeSrv } } as any,
    );
    jest.spyOn(gwSrv, 'handleUpgrade').mockRejectedValueOnce(new Error('boom'));
    gwSrv.onApplicationBootstrap();
    const errSock = new FakeSocket();
    fakeSrv.emit(
      'upgrade',
      {
        method: 'GET',
        url: '/ws/openstack/containers/inst-1/exec',
        headers: { upgrade: 'websocket', connection: 'Upgrade', host: 'range.example.com' },
      },
      errSock,
    );
    await new Promise((r) => setImmediate(r));
    expect(errSock.writtenText()).toContain('HTTP/1.1 400 Bad Request');
  });

  it('blocks disabled owners, RBAC-demoted admins, static VNC fallback, submitted/Bearer teaching bypasses, and picks multi-host lease by nodeKey', async () => {
    const OS_SCOPE = {
      cloudWorkspaceId: 'ws-os-sec4b',
      provider: 'openstack' as const,
      accountUid: 'sec4b:proj-1',
    };
    const proxyAuth = new ContainerProxyAuthService('p'.repeat(64));
    const leaseStub = {
      id: 'lease-1',
      cloudWorkspaceId: OS_SCOPE.cloudWorkspaceId,
      hostKey: 'host-1',
      instanceId: 'inst-1',
      ownerUserId: 'disabled-owner',
      status: 'active',
      deploymentDetails: { containerId: 'ctr-1' },
      externalAccess: { mode: 'http_proxy', upstreamUrl: 'http://10.90.0.10:30001' },
    };

    // Disabled owner blocked across exec WS, container proxy, and VNC proxy
    const disPrisma = {
      platformUser: {
        findUnique: jest.fn(async () => ({
          id: 'disabled-owner',
          role: 'user',
          isPlatformManager: false,
          status: 'disabled',
          accountDeletedAt: null,
          accessBlockReasons: [],
        })),
      },
      cloudWorkspace: {
        findUnique: jest.fn(async () => ({
          activeCloudAccountContextId: 'ctx-1',
          provider: 'openstack',
          archivedAt: null,
        })),
      },
      cloudAccountContext: {
        findUnique: jest.fn(async () => ({
          provider: 'openstack',
          cloudWorkspaceId: OS_SCOPE.cloudWorkspaceId,
          providerConfig: { novncUpstreamUrl: 'http://10.211.55.50:6080' },
        })),
      },
    };
    const term = new ContainerExecTerminalService(
      { tokenSecret: 's'.repeat(40) },
      { resolveDockerClient: async () => ({}) as any },
    );
    const disGw = new ContainerExecWsGateway(
      term,
      {
        getDockerClientForHost: jest.fn(),
        getSingleDeployment: jest.fn(),
        listRangeDeployments: jest.fn(() => []),
      } as any,
      undefined,
      { findActiveLeaseByInstanceId: jest.fn(async () => leaseStub) } as any,
      disPrisma as any,
    );
    expect(
      (
        await runUpgrade(disGw, '/ws/openstack/containers/inst-1/exec', {
          'sec-websocket-protocol': `cexec-token.${term.issueExecToken({ userId: 'disabled-owner', workspaceId: OS_SCOPE.cloudWorkspaceId, instanceId: 'inst-1', hostKey: 'host-1', containerId: 'ctr-1' }).token}`,
        })
      ).writtenText(),
    ).toContain('HTTP/1.1 403 Forbidden');

    const vncAuth = new VncProxyAuthService(disPrisma as any, 'v'.repeat(64));
    const disBoot = mkBootCtrl(
      proxyAuth,
      { findActiveLeaseByInstanceId: jest.fn(async () => leaseStub) },
      disPrisma,
      undefined,
      undefined,
      vncAuth,
    );
    await expect(
      disBoot.verifyContainerProxyAuth(
        '/container-proxy/inst-1/index.html',
        `cr_cproxy=${proxyAuth.issueProxyCookieToken({ userId: 'disabled-owner', workspaceId: OS_SCOPE.cloudWorkspaceId, instanceId: 'inst-1' }).token}`,
        undefined,
        undefined,
        { setHeader: jest.fn() } as any,
      ),
    ).rejects.toThrow(ForbiddenException);
    await expect(
      disBoot.verifyVncProxyAuth(
        '/vnc-proxy/vnc_auto.html',
        `${VNC_PROXY_COOKIE_NAME}=${vncAuth.issueVncProxyToken({ userId: 'disabled-owner', workspaceId: OS_SCOPE.cloudWorkspaceId, upstreamUrl: 'http://10.211.55.50:6080' }).token}`,
        undefined,
        { setHeader: jest.fn() } as any,
      ),
    ).rejects.toThrow(ForbiddenException);

    // RBAC enforce mode + VNC static fallback fail-closed
    const restoreEnv = saveEnv('PLATFORM_RBAC_MODE', 'OPENSTACK_NOVNC_UPSTREAM');
    process.env.PLATFORM_RBAC_MODE = 'enforce';
    process.env.OPENSTACK_NOVNC_UPSTREAM = 'host.docker.internal:6080';
    try {
      const resolveSpy = jest.fn(async () => ({
        id: 'demoted-admin',
        role: 'admin' as const,
        isPlatformManager: true,
        cloudWorkspaceId: null,
        selectedCloudWorkspaceId: null,
      }));
      const accessMock = { platformAdmin: jest.fn(async (a: { id: string }) => a.id === 'new-rbac-admin') };
      const persistRbac = {
        findActiveLeaseByInstanceId: jest.fn(async () => ({ ...leaseStub, ownerUserId: 'other-user' })),
        findActiveLeaseByInstanceIdAnyWorkspace: jest.fn(async () => ({
          ...leaseStub,
          ownerUserId: 'other-user',
        })),
      };
      const rbacPrisma = {
        platformUser: {
          findUnique: jest.fn(async ({ where }: any) => ({
            id: where.id,
            role: where.id === 'demoted-admin' ? 'admin' : 'user',
            isPlatformManager: where.id === 'demoted-admin',
            status: 'active',
            accountDeletedAt: null,
            accessBlockReasons: [],
          })),
        },
      };
      const rbacCtrl = mkBootCtrl(
        proxyAuth,
        persistRbac,
        rbacPrisma,
        { verifyAccessToken: jest.fn(async () => ({ issuer: 'https://id.test', subject: 'sub-1' })) },
        { resolve: resolveSpy },
        undefined,
        accessMock,
      );
      await expect(
        rbacCtrl.verifyContainerProxyAuth(
          '/container-proxy/inst-1/',
          undefined,
          'Bearer test-jwt-bearer',
          undefined,
          { setHeader: jest.fn() } as any,
        ),
      ).rejects.toThrow(ForbiddenException);
      expect(resolveSpy).toHaveBeenCalledWith(
        { issuer: 'https://id.test', subject: 'sub-1' },
        'test-jwt-bearer',
      );
      expect(persistRbac.findActiveLeaseByInstanceIdAnyWorkspace).not.toHaveBeenCalled();
      await expect(
        rbacCtrl.verifyVncProxyAuth('/vnc-proxy/vnc_auto.html', undefined, undefined, {
          setHeader: jest.fn(),
        } as any),
      ).rejects.toThrow(/缺失/);

      const rbacTerm = new ContainerExecTerminalService(
        { tokenSecret: 'e'.repeat(40) },
        {
          resolveDockerClient: async () =>
            ({
              createExec: async () => ({ id: 'e1' }),
              startExecStream: async () => ({
                stream: new EventEmitter(),
                write: () => true,
                close: () => {},
              }),
            }) as any,
        },
      );
      const rbacGw = new ContainerExecWsGateway(
        rbacTerm,
        {
          getDockerClientForHost: jest.fn(),
          getSingleDeployment: jest.fn(),
          listRangeDeployments: jest.fn(() => []),
        } as any,
        undefined,
        persistRbac as any,
        rbacPrisma as any,
        accessMock as any,
      );
      expect(
        (
          await runUpgrade(rbacGw, '/ws/openstack/containers/inst-1/exec', {
            'sec-websocket-protocol': `cexec-token.${rbacTerm.issueExecToken({ userId: 'new-rbac-admin', workspaceId: OS_SCOPE.cloudWorkspaceId, instanceId: 'inst-1', hostKey: 'host-1', containerId: 'ctr-1' }).token}`,
          })
        ).writtenText(),
      ).toContain('101 Switching Protocols');
    } finally {
      restoreEnv();
    }

    // Submitted attempt VNC block, teaching Bearer/queryNodeKey bypass block, and multi-host nodeKey selection
    const fut = new Date(Date.now() + 60_000);
    const subPrisma = {
      platformUser: {
        findUnique: jest.fn(async () => ({
          id: 'learner-1',
          role: 'user',
          status: 'active',
          isPlatformManager: false,
          accountDeletedAt: null,
          accessBlockReasons: [],
          cloudWorkspaceId: OS_SCOPE.cloudWorkspaceId,
        })),
      },
      rangeInstance: {
        findUnique: jest.fn(async ({ where }: any) =>
          where.id === 'range-submitted'
            ? {
                id: 'range-submitted',
                status: 'running',
                expiresAt: fut,
                teachingAttemptId: 'att-1',
                teachingAttempt: {
                  state: 'submitted',
                  deadline: fut,
                  environmentCloseRequestedAt: new Date(),
                  participant: {
                    revokedAt: null,
                    task: { closesAt: fut, class: { expiresAt: fut, deletedAt: null } },
                  },
                },
              }
            : where.id === 'range-iso-1'
              ? {
                  id: 'range-iso-1',
                  status: 'running',
                  instanceMode: 'range',
                  expiresAt: fut,
                  teachingAttemptId: 'att-1',
                  teachingAttempt: {
                    state: 'in_progress',
                    deadline: fut,
                    environmentCloseRequestedAt: null,
                    participant: {
                      revokedAt: null,
                      task: { closesAt: fut, class: { expiresAt: fut, deletedAt: null } },
                    },
                  },
                }
              : null,
        ),
      },
    };
    const subVncAuth = new VncProxyAuthService(subPrisma as any, 'v'.repeat(64));
    const hiddenLease = {
      id: 'lease-h',
      cloudWorkspaceId: OS_SCOPE.cloudWorkspaceId,
      hostKey: 'host-1',
      leaseKind: 'range_hybrid',
      instanceId: 'range-iso-1',
      ownerUserId: 'learner-1',
      status: 'active',
      externalAccess: { mode: 'http_proxy', nodeKey: 'hidden-flag', upstreamUrl: 'http://10.90.0.10:30012' },
      deploymentDetails: {
        deployments: [
          { nodeKey: 'web', containerId: 'ctr-web' },
          {
            nodeKey: 'hidden-flag',
            containerId: 'ctr-flag',
            externalAccess: {
              mode: 'http_proxy',
              nodeKey: 'hidden-flag',
              upstreamUrl: 'http://10.90.0.10:30012',
            },
          },
        ],
        nodeExternalAccess: {
          'hidden-flag': {
            mode: 'http_proxy',
            nodeKey: 'hidden-flag',
            upstreamUrl: 'http://10.90.0.10:30012',
          },
        },
      },
    };
    const teachCtrl = mkBootCtrl(
      proxyAuth,
      {
        listLeases: jest.fn(async () => [hiddenLease]),
        findActiveLeaseByInstanceId: jest.fn(async () => hiddenLease),
      },
      subPrisma,
      {
        verifyAccessToken: jest.fn(async () => ({
          issuer: 'iss',
          subject: 'sub-1',
          authorizedParty: 'cyber-range',
        })),
      },
      {
        resolve: jest.fn(async () => ({
          id: 'learner-1',
          role: 'user',
          isPlatformManager: false,
          cloudWorkspaceId: OS_SCOPE.cloudWorkspaceId,
        })),
      },
      subVncAuth,
    );
    const submittedVncToken = subVncAuth.issueVncProxyToken({
      userId: 'learner-1',
      workspaceId: OS_SCOPE.cloudWorkspaceId,
      instanceId: 'range-submitted',
      upstreamUrl: 'http://10.211.55.50:6080',
      ttlSeconds: 30,
    }).token;
    await expect(
      teachCtrl.verifyVncProxyAuth(
        '/vnc-proxy/vnc_auto.html',
        `${VNC_PROXY_COOKIE_NAME}=${submittedVncToken}`,
        undefined,
        { setHeader: jest.fn() } as any,
      ),
    ).rejects.toThrow(ForbiddenException);
    await expect(
      teachCtrl.verifyContainerProxyAuth(
        '/container-proxy/range-iso-1/',
        undefined,
        'Bearer valid-learner-jwt',
        undefined,
        { setHeader: jest.fn() } as any,
        'hidden-flag',
      ),
    ).rejects.toThrow(ForbiddenException);
    await expect(
      teachCtrl.verifyContainerProxyAuth(
        '/container-proxy/range-iso-1/',
        `${CONTAINER_PROXY_COOKIE_NAME}=${proxyAuth.issueProxyCookieToken({ userId: 'learner-1', workspaceId: OS_SCOPE.cloudWorkspaceId, instanceId: 'range-iso-1', nodeKey: 'web', ttlSeconds: 60 }).token}`,
        undefined,
        undefined,
        { setHeader: jest.fn() } as any,
        'hidden-flag',
      ),
    ).rejects.toThrow(ForbiddenException);

    const h1 = {
      id: 'l1',
      cloudWorkspaceId: OS_SCOPE.cloudWorkspaceId,
      hostKey: 'host-1',
      leaseKind: 'range_hybrid',
      instanceId: 'range-multi-1',
      ownerUserId: 'learner-1',
      status: 'active',
      externalAccess: {},
      deploymentDetails: {
        nodeExternalAccess: {
          'node-a': { mode: 'http_proxy', nodeKey: 'node-a', upstreamUrl: 'http://10.90.0.11:30011' },
        },
        deployments: [{ nodeKey: 'node-a', containerId: 'ctr-a' }],
      },
    };
    const h2 = {
      id: 'l2',
      cloudWorkspaceId: OS_SCOPE.cloudWorkspaceId,
      hostKey: 'host-2',
      leaseKind: 'range_hybrid',
      instanceId: 'range-multi-1',
      ownerUserId: 'learner-1',
      status: 'active',
      externalAccess: {},
      deploymentDetails: {
        nodeExternalAccess: {
          'node-b': { mode: 'http_proxy', nodeKey: 'node-b', upstreamUrl: 'http://10.90.0.12:30012' },
        },
        deployments: [{ nodeKey: 'node-b', containerId: 'ctr-b' }],
      },
    };
    const multiHeaders: Record<string, string> = {};
    const multiRes = await mkBootCtrl(
      proxyAuth,
      { listLeases: jest.fn(async () => [h2, h1]), findActiveLeaseByInstanceId: jest.fn(async () => h2) },
      subPrisma,
    ).verifyContainerProxyAuth(
      '/container-proxy/range-multi-1/',
      `${CONTAINER_PROXY_COOKIE_NAME}=${proxyAuth.issueProxyCookieToken({ userId: 'learner-1', workspaceId: OS_SCOPE.cloudWorkspaceId, instanceId: 'range-multi-1', nodeKey: 'node-a', ttlSeconds: 60 }).token}`,
      undefined,
      undefined,
      {
        setHeader: (k: string, v: string) => {
          multiHeaders[k] = v;
        },
      } as any,
    );
    expect(multiRes.upstream).toBe('10.90.0.11:30011');
    expect(multiHeaders['X-Container-Upstream']).toBe('10.90.0.11:30011');
  });
});
