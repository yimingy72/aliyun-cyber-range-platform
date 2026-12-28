import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import type { AddressInfo } from 'node:net';
import net from 'node:net';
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
  ContainerRuntimeController,
  HostBootstrapTokenService,
  createRfc6455Transport,
  isContainerExecWebSocketUpgradeRequest,
  normalizeBareContainerUpstream,
} from '../src/container-runtime';
import { PrismaService } from '../src/database/prisma.service';
import { scopePrismaQuery } from '../src/database/prisma-workspace-scope';
import { LearnerAuthController } from '../src/identity/learner-auth.controller';
import { LearnerAuthService } from '../src/identity/learner-auth.service';

const WS_MAGIC_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

interface RawHttpResponse {
  statusLine: string;
  statusCode: number;
  headers: Record<string, string>;
  body: string;
  raw: string;
}

function parseHttpHeadAndBody(raw: string): RawHttpResponse | null {
  const splitIndex = raw.indexOf('\r\n\r\n');
  if (splitIndex === -1) return null;
  const head = raw.slice(0, splitIndex);
  const rest = raw.slice(splitIndex + 4);
  const lines = head.split('\r\n');
  const statusLine = lines[0] ?? '';
  const statusMatch = /^HTTP\/1\.1\s+(\d{3})\b/.exec(statusLine);
  if (!statusMatch) return null;
  const statusCode = Number(statusMatch[1]);
  const headers: Record<string, string> = {};
  for (const line of lines.slice(1)) {
    const colon = line.indexOf(':');
    if (colon === -1) continue;
    headers[line.slice(0, colon).trim().toLowerCase()] = line.slice(colon + 1).trim();
  }

  if (statusCode === 101 || statusCode === 204) {
    return { statusLine, statusCode, headers, body: '', raw };
  }

  const contentLength = headers['content-length'];
  if (contentLength !== undefined) {
    const expected = Number(contentLength);
    if (Buffer.byteLength(rest, 'utf8') < expected) return null;
    const body = Buffer.from(rest, 'utf8').subarray(0, expected).toString('utf8');
    return { statusLine, statusCode, headers, body, raw };
  }

  if ((headers['transfer-encoding'] ?? '').toLowerCase().includes('chunked')) {
    if (!rest.includes('0\r\n\r\n')) return null;
    return { statusLine, statusCode, headers, body: rest, raw };
  }

  return null;
}

function sendRawHttp(
  port: number,
  requestLines: string[],
  body = '',
  timeoutMs = 2000,
): Promise<RawHttpResponse> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: '127.0.0.1', port }, () => {
      const lines = [...requestLines];
      if (body.length > 0) {
        lines.push(`Content-Length: ${Buffer.byteLength(body, 'utf8')}`);
      }
      socket.write(`${lines.join('\r\n')}\r\n\r\n${body}`);
    });

    let raw = '';
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      fn();
    };

    const timer = setTimeout(() => {
      finish(() =>
        reject(
          new Error(
            `Timed out waiting for HTTP response after ${timeoutMs}ms (received ${raw.length} bytes)`,
          ),
        ),
      );
    }, timeoutMs);

    socket.on('data', (chunk: Buffer) => {
      raw += chunk.toString('utf8');
      const parsed = parseHttpHeadAndBody(raw);
      if (parsed) {
        finish(() => resolve(parsed));
      }
    });

    socket.on('end', () => {
      const parsed = parseHttpHeadAndBody(raw);
      if (parsed) {
        finish(() => resolve(parsed));
      } else {
        const splitIndex = raw.indexOf('\r\n\r\n');
        if (splitIndex !== -1) {
          const headLines = raw.slice(0, splitIndex).split('\r\n');
          const statusLine = headLines[0] ?? '';
          const statusMatch = /^HTTP\/1\.1\s+(\d{3})\b/.exec(statusLine);
          if (statusMatch) {
            const headers: Record<string, string> = {};
            for (const line of headLines.slice(1)) {
              const colon = line.indexOf(':');
              if (colon !== -1) {
                headers[line.slice(0, colon).trim().toLowerCase()] = line.slice(colon + 1).trim();
              }
            }
            finish(() =>
              resolve({
                statusLine,
                statusCode: Number(statusMatch[1]),
                headers,
                body: raw.slice(splitIndex + 4),
                raw,
              }),
            );
            return;
          }
        }
        finish(() => reject(new Error(`Socket ended before complete HTTP response: ${JSON.stringify(raw)}`)));
      }
    });

    socket.on('error', (error) => {
      finish(() => reject(error));
    });
  });
}

async function createRealHttpApp(options: { useConfigureApp: boolean }) {
  const claimedJtis = new Set<string>();
  const keycloakBrowser = jest.fn(async (bearer: string, body: Record<string, unknown>) => ({
    staff: true,
    classes: [],
    echoedBearer: bearer,
    echoedUsername: body.username,
  }));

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
      consumeJtiOnceAsync: jest.fn(async (hash: string) => {
        if (claimedJtis.has(hash)) return false;
        claimedJtis.add(hash);
        return true;
      }),
    },
  );

  const poolService = {
    getHost: jest.fn(() => ({ hostKey: 'host-1' })),
    getDockerClientForHost: jest.fn(() => dockerClient),
    getSingleDeployment: jest.fn(() => undefined),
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
      findUnique: jest.fn(async () => ({
        id: 'user-a',
        role: 'user',
        isPlatformManager: false,
      })),
    },
  };

  const moduleRef = await Test.createTestingModule({
    controllers: [LearnerAuthController],
    providers: [
      { provide: LearnerAuthService, useValue: { keycloakBrowser } },
      { provide: ContainerExecTerminalService, useValue: execTerminal },
      { provide: ContainerHostPoolService, useValue: poolService },
      { provide: ContainerHostPoolPersistenceService, useValue: persistence },
      { provide: PrismaService, useValue: prisma },
      {
        provide: ContainerExecWsGateway,
        useFactory: (httpAdapterHost: HttpAdapterHost) =>
          new ContainerExecWsGateway(
            execTerminal,
            poolService as any,
            httpAdapterHost,
            persistence as any,
            prisma as any,
          ),
        inject: [HttpAdapterHost],
      },
    ],
  }).compile();

  const app: INestApplication = moduleRef.createNestApplication();
  if (options.useConfigureApp) {
    configureApp(app);
  }
  await app.init();
  const httpServer = app.getHttpServer();
  const trackedSockets = new Set<net.Socket>();
  httpServer.on('connection', (socket: net.Socket) => {
    trackedSockets.add(socket);
    socket.on('close', () => trackedSockets.delete(socket));
  });
  await app.listen(0, '127.0.0.1');
  const address = httpServer.address() as AddressInfo;

  return {
    app,
    port: address.port,
    execTerminal,
    keycloakBrowser,
    async close() {
      if (!execStream.destroyed) execStream.destroy();
      for (const socket of trackedSockets) {
        if (!socket.destroyed) socket.destroy();
      }
      if (typeof httpServer?.closeAllConnections === 'function') {
        httpServer.closeAllConnections();
      }
      await app.close();
    },
  };
}

describe('Selective HTTP upgrade policy & ContainerExecWsGateway h2c regression', () => {
  describe('unit predicates', () => {
    it('matches only GET requests with a websocket Upgrade token', () => {
      expect(
        isWebSocketUpgradeRequest({
          method: 'GET',
          headers: { upgrade: 'websocket' },
        }),
      ).toBe(true);
      expect(
        isWebSocketUpgradeRequest({
          method: 'GET',
          headers: { upgrade: 'h2c, WebSocket' },
        }),
      ).toBe(true);
      expect(
        isWebSocketUpgradeRequest({
          method: 'POST',
          headers: { upgrade: 'websocket' },
        }),
      ).toBe(false);
      expect(
        isWebSocketUpgradeRequest({
          method: 'POST',
          headers: { upgrade: 'h2c' },
        }),
      ).toBe(false);
      expect(
        isWebSocketUpgradeRequest({
          method: 'GET',
          headers: { upgrade: 'h2c' },
        }),
      ).toBe(false);
    });

    it('restricts ContainerExecWsGateway upgrades to GET websocket requests on WS_PATH_REGEX', () => {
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
    });

    it('installs an idempotent allowlist shouldUpgradeCallback replacing Node default behavior', () => {
      const fakeServer: any = {};
      ensureSelectiveHttpUpgradePolicy(fakeServer);
      expect(typeof fakeServer.shouldUpgradeCallback).toBe('function');
      expect(
        fakeServer.shouldUpgradeCallback({
          method: 'POST',
          url: '/auth/learners/keycloak-browser',
          headers: { upgrade: 'h2c' },
        }),
      ).toBe(false);

      const firstCallback = fakeServer.shouldUpgradeCallback;
      ensureSelectiveHttpUpgradePolicy(fakeServer, isContainerExecWebSocketUpgradeRequest);
      ensureSelectiveHttpUpgradePolicy(fakeServer, isContainerExecWebSocketUpgradeRequest);
      expect(fakeServer.shouldUpgradeCallback).toBe(firstCallback);
      expect(
        fakeServer.shouldUpgradeCallback({
          method: 'GET',
          url: '/ws/openstack/containers/inst-1/exec',
          headers: { upgrade: 'websocket' },
        }),
      ).toBe(true);
      expect(
        fakeServer.shouldUpgradeCallback({
          method: 'POST',
          url: '/auth/learners/keycloak-browser',
          headers: { upgrade: 'h2c' },
        }),
      ).toBe(false);
    });
  });

  describe('real TCP/HTTP server with configureApp + ContainerExecWsGateway', () => {
    let fixture: Awaited<ReturnType<typeof createRealHttpApp>>;

    beforeAll(async () => {
      fixture = await createRealHttpApp({ useConfigureApp: true });
    });

    afterAll(async () => {
      await fixture.close();
    });

    it('handles POST /auth/learners/keycloak-browser with Java HttpClient Upgrade: h2c headers promptly (including keep-alive reuse)', async () => {
      const payload1 = JSON.stringify({
        username: 'admin',
        address: '127.0.0.1',
        staffSubject: 'staff-1',
      });
      const response1 = await sendRawHttp(
        fixture.port,
        [
          'POST /auth/learners/keycloak-browser HTTP/1.1',
          `Host: 127.0.0.1:${fixture.port}`,
          'Authorization: Bearer keycloak-client-secret',
          'Connection: Upgrade, HTTP2-Settings',
          'HTTP2-Settings: AAEAAEAAAAIAAAAAAAMAAAAAAAQBAAAAAAUAAEAAAAYABgAA',
          'Upgrade: h2c',
          'User-Agent: Java-http-client/21.0.13',
          'Content-Type: application/json',
        ],
        payload1,
      );

      expect(response1.statusCode).toBe(200);
      expect(JSON.parse(response1.body)).toEqual({
        staff: true,
        classes: [],
        echoedBearer: 'keycloak-client-secret',
        echoedUsername: 'admin',
      });

      // Verify back-to-back keep-alive reuse on the same TCP socket with Upgrade: h2c headers.
      const keepAliveResponses = await new Promise<[RawHttpResponse, RawHttpResponse]>(
        (resolve, reject) => {
          const socket = net.createConnection({ host: '127.0.0.1', port: fixture.port });
          const buildRequest = (username: string) => {
            const body = JSON.stringify({ username, address: '127.0.0.1', staffSubject: '' });
            return (
              [
                'POST /auth/learners/keycloak-browser HTTP/1.1',
                `Host: 127.0.0.1:${fixture.port}`,
                'Authorization: Bearer keycloak-client-secret',
                'Connection: Upgrade, HTTP2-Settings',
                'HTTP2-Settings: AAEAAEAAAAIAAAAAAAMAAAAAAAQBAAAAAAUAAEAAAAYABgAA',
                'Upgrade: h2c',
                'User-Agent: Java-http-client/21.0.13',
                'Content-Type: application/json',
                `Content-Length: ${Buffer.byteLength(body, 'utf8')}`,
                '',
                body,
              ].join('\r\n')
            );
          };

          let buffer = '';
          let first: RawHttpResponse | null = null;
          const timer = setTimeout(() => {
            socket.destroy();
            reject(new Error('Keep-alive h2c request timed out'));
          }, 2000);

          socket.on('connect', () => {
            socket.write(buildRequest('learner-1'));
          });

          socket.on('data', (chunk: Buffer) => {
            buffer += chunk.toString('utf8');
            const parsed = parseHttpHeadAndBody(buffer);
            if (!parsed) return;
            if (!first) {
              first = parsed;
              buffer = '';
              socket.write(buildRequest('learner-2'));
            } else {
              clearTimeout(timer);
              socket.destroy();
              resolve([first, parsed]);
            }
          });

          socket.on('error', (error) => {
            clearTimeout(timer);
            reject(error);
          });
        },
      );

      expect(keepAliveResponses[0].statusCode).toBe(200);
      expect(JSON.parse(keepAliveResponses[0].body).echoedUsername).toBe('learner-1');
      expect(keepAliveResponses[1].statusCode).toBe(200);
      expect(JSON.parse(keepAliveResponses[1].body).echoedUsername).toBe('learner-2');
    });

    it('still routes genuine WebSocket upgrades on WS_PATH_REGEX to ContainerExecWsGateway (CSWSH Origin check + 101 handshake)', async () => {
      const wsKey = 'dGhlIHNhbXBsZSBub25jZQ==';
      const rejected = await sendRawHttp(fixture.port, [
        'GET /ws/openstack/containers/inst-1/exec HTTP/1.1',
        `Host: 127.0.0.1:${fixture.port}`,
        'Origin: https://evil.attacker.invalid',
        'Connection: Upgrade',
        'Upgrade: websocket',
        'Sec-WebSocket-Version: 13',
        `Sec-WebSocket-Key: ${wsKey}`,
      ]);
      expect(rejected.statusCode).toBe(403);

      const { token } = fixture.execTerminal.issueExecToken({
        userId: 'user-a',
        workspaceId: 'ws-1',
        instanceId: 'inst-1',
        hostKey: 'host-1',
        containerId: 'ctr-123',
      });
      const subprotocol = `cexec-token.${token}`;
      const accepted = await sendRawHttp(fixture.port, [
        'GET /ws/openstack/containers/inst-1/exec HTTP/1.1',
        `Host: 127.0.0.1:${fixture.port}`,
        `Origin: http://127.0.0.1:${fixture.port}`,
        'Connection: Upgrade',
        'Upgrade: websocket',
        'Sec-WebSocket-Version: 13',
        `Sec-WebSocket-Key: ${wsKey}`,
        `Sec-WebSocket-Protocol: ${subprotocol}`,
      ]);
      const expectedAccept = createHash('sha1').update(`${wsKey}${WS_MAGIC_GUID}`).digest('base64');
      expect(accepted.statusCode).toBe(101);
      expect(accepted.headers.upgrade).toBe('websocket');
      expect(accepted.headers['sec-websocket-accept']).toBe(expectedAccept);
      expect(accepted.headers['sec-websocket-protocol']).toBe(subprotocol);
    });

    it('does not hang sockets on unsupported Upgrade: websocket paths, non-GET websocket upgrades, or h2c on WS path', async () => {
      const unsupportedPath = await sendRawHttp(fixture.port, [
        'GET /not-a-supported-ws-route HTTP/1.1',
        `Host: 127.0.0.1:${fixture.port}`,
        'Connection: Upgrade',
        'Upgrade: websocket',
        'Sec-WebSocket-Version: 13',
        'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
      ]);
      expect(unsupportedPath.statusCode).toBe(404);

      const postOnWsPath = await sendRawHttp(
        fixture.port,
        [
          'POST /ws/openstack/containers/inst-1/exec HTTP/1.1',
          `Host: 127.0.0.1:${fixture.port}`,
          'Connection: Upgrade',
          'Upgrade: websocket',
          'Content-Type: application/json',
        ],
        '{}',
      );
      expect(postOnWsPath.statusCode).toBe(404);

      const h2cOnWsPath = await sendRawHttp(fixture.port, [
        'GET /ws/openstack/containers/inst-1/exec HTTP/1.1',
        `Host: 127.0.0.1:${fixture.port}`,
        'Connection: Upgrade, HTTP2-Settings',
        'HTTP2-Settings: AAEAAEAAAAIAAAAAAAMAAAAAAAQBAAAAAAUAAEAAAAYABgAA',
        'Upgrade: h2c',
      ]);
      expect(h2cOnWsPath.statusCode).toBe(404);
    });
  });

  describe('real TCP/HTTP server without configureApp (ContainerExecWsGateway standalone bootstrap)', () => {
    let fixture: Awaited<ReturnType<typeof createRealHttpApp>>;

    beforeAll(async () => {
      fixture = await createRealHttpApp({ useConfigureApp: false });
    });

    afterAll(async () => {
      await fixture.close();
    });

    it('still protects Upgrade: h2c POST requests when ContainerExecWsGateway is bootstrapped without configureApp', async () => {
      const payload = JSON.stringify({ username: 'admin', address: '127.0.0.1', staffSubject: '' });
      const response = await sendRawHttp(
        fixture.port,
        [
          'POST /auth/learners/keycloak-browser HTTP/1.1',
          `Host: 127.0.0.1:${fixture.port}`,
          'Authorization: Bearer standalone-secret',
          'Connection: Upgrade, HTTP2-Settings',
          'HTTP2-Settings: AAEAAEAAAAIAAAAAAAMAAAAAAAQBAAAAAAUAAEAAAAYABgAA',
          'Upgrade: h2c',
          'User-Agent: Java-http-client/21.0.13',
          'Content-Type: application/json',
        ],
        payload,
      );

      expect(response.statusCode).toBe(200);
      expect(JSON.parse(response.body)).toEqual({
        staff: true,
        classes: [],
        echoedBearer: 'standalone-secret',
        echoedUsername: 'admin',
      });
    });
  });

  describe('P0-4, P0-7, P0-R2 & P0-R3: CSWSH Origin, live lease, subprotocol/RFC6455, HttpOnly proxy cookie & system workspace scope', () => {
    class FakeDuplexSocket extends EventEmitter {
      writes: Buffer[] = [];
      destroyed = false;
      write(data: string | Buffer): boolean { this.writes.push(Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8')); return true; }
      end(data?: string | Buffer): this { if (data) this.write(data); this.destroyed = true; this.emit('close'); return this; }
      destroy(): this { this.destroyed = true; this.emit('close'); return this; }
      outputText(): string { return Buffer.concat(this.writes).toString('utf8'); }
    }
    const buildMaskedFrame = (opcode: number, payload: Buffer, fin = true) => {
      const mask = Buffer.from([0x12, 0x34, 0x56, 0x78]);
      const masked = Buffer.alloc(payload.length);
      for (let i = 0; i < payload.length; i += 1) masked[i] = payload[i]! ^ mask[i % 4]!;
      return Buffer.concat([Buffer.from([(fin ? 0x80 : 0x00) | (opcode & 0x0f), 0x80 | payload.length]), mask, masked]);
    };
    const OS_SCOPE = { cloudWorkspaceId: 'ws-os-sec4b', provider: 'openstack' as const, accountUid: 'sec4b:proj-1' };
    const USER_A = { id: 'user-a', username: 'alice', role: 'user' as const, isPlatformManager: false };
    const USER_B = { id: 'user-b', username: 'bob', role: 'user' as const, isPlatformManager: false };

    function makeExecFixture(leaseOverride?: Partial<any>, failAttach = false) {
      const claimed = new Set<string>();
      const dockerClient = {
        createExec: jest.fn(async () => { if (failAttach) throw new Error('docker daemon unavailable'); return { id: 'exec-1' }; }),
        startExecStream: jest.fn(async () => ({ write: jest.fn(), resize: jest.fn(), close: jest.fn(), onData: jest.fn(), onClose: jest.fn() })),
      };
      const execTerminal = new ContainerExecTerminalService(
        { tokenSecret: 'e'.repeat(40) },
        { resolveDockerClient: async () => dockerClient as any },
        () => new Date(),
        { consumeJtiOnceAsync: jest.fn(async (h: string) => { if (claimed.has(h)) return false; claimed.add(h); return true; }) },
      );
      const poolService = { getDockerClientForHost: jest.fn(() => dockerClient), getSingleDeployment: jest.fn(() => undefined), listRangeDeployments: jest.fn(() => []) };
      const persistence = {
        findActiveLeaseByInstanceId: jest.fn(async () => leaseOverride === null ? null : {
          id: 'lease-1', cloudWorkspaceId: 'ws-1', hostKey: 'host-1', instanceId: 'inst-1',
          ownerUserId: 'user-a', status: 'active', deploymentDetails: { containerId: 'ctr-123' }, externalAccess: {}, ...leaseOverride,
        }),
      };
      const prisma = { platformUser: { findUnique: jest.fn(async ({ where }: any) => ({ id: where.id, role: 'user', isPlatformManager: false })) } };
      const gateway = new ContainerExecWsGateway(execTerminal, poolService as any, undefined, persistence as any, prisma as any);
      return { execTerminal, gateway };
    }

    it('rejects disallowed Origin and mismatched lease before 101, echoes subprotocol, blocks replay, and validates RFC6455 masking/fragmentation', async () => {
      const f1 = makeExecFixture();
      const t1 = f1.execTerminal.issueExecToken({ userId: 'user-a', workspaceId: 'ws-1', instanceId: 'inst-1', hostKey: 'host-1', containerId: 'ctr-123' });
      const sBadOrigin = new FakeDuplexSocket();
      await f1.gateway.handleUpgrade({ url: `/ws/openstack/containers/inst-1/exec?token=${t1.token}`, headers: { host: 'range.example.com', origin: 'https://evil.attacker.tld', 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==' } } as any, sBadOrigin as unknown as Duplex);
      expect(sBadOrigin.outputText()).toContain('HTTP/1.1 403 Forbidden');
      expect(sBadOrigin.outputText()).not.toContain('101 Switching Protocols');

      const f2 = makeExecFixture({ ownerUserId: 'user-b' });
      const t2 = f2.execTerminal.issueExecToken({ userId: 'user-a', workspaceId: 'ws-1', instanceId: 'inst-1', hostKey: 'host-1', containerId: 'ctr-123' });
      const sWrongOwner = new FakeDuplexSocket();
      await f2.gateway.handleUpgrade({ url: `/ws/openstack/containers/inst-1/exec?token=${t2.token}`, headers: { host: 'range.example.com', origin: 'https://range.example.com', 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==' } } as any, sWrongOwner as unknown as Duplex);
      expect(sWrongOwner.outputText()).toContain('HTTP/1.1 403 Forbidden');

      const f3 = makeExecFixture({}, true);
      const t3 = f3.execTerminal.issueExecToken({ userId: 'user-a', workspaceId: 'ws-1', instanceId: 'inst-1', hostKey: 'host-1', containerId: 'ctr-123' });
      const proto = `cexec-token.${t3.token}`;
      const sProto = new FakeDuplexSocket();
      await f3.gateway.handleUpgrade({ url: '/ws/openstack/containers/inst-1/exec', headers: { host: 'range.example.com', origin: 'https://range.example.com', 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==', 'sec-websocket-protocol': proto } } as any, sProto as unknown as Duplex);
      expect(sProto.outputText()).toContain('HTTP/1.1 101 Switching Protocols');
      expect(sProto.outputText()).toContain(`Sec-WebSocket-Protocol: ${proto}`);
      expect(sProto.outputText()).not.toContain('HTTP/1.1 401');

      const sReplay = new FakeDuplexSocket();
      await f3.gateway.handleUpgrade({ url: '/ws/openstack/containers/inst-1/exec', headers: { host: 'range.example.com', origin: 'https://range.example.com', 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==', 'sec-websocket-protocol': proto } } as any, sReplay as unknown as Duplex);
      expect(sReplay.outputText()).toContain('HTTP/1.1 401 Unauthorized');

      const sUnmasked = new FakeDuplexSocket();
      createRfc6455Transport(sUnmasked as unknown as Duplex);
      sUnmasked.emit('data', Buffer.from([0x81, 0x02, 0x68, 0x69]));
      expect(sUnmasked.destroyed).toBe(true);
      expect(Buffer.concat(sUnmasked.writes).readUInt16BE(2)).toBe(1002);

      const sFrag = new FakeDuplexSocket();
      const tFrag = createRfc6455Transport(sFrag as unknown as Duplex);
      const received: string[] = [];
      tFrag.onMessage((msg) => received.push(String(msg)));
      sFrag.emit('data', buildMaskedFrame(0x1, Buffer.from('hel'), false));
      expect(received).toHaveLength(0);
      sFrag.emit('data', buildMaskedFrame(0x0, Buffer.from('lo'), true));
      expect(received).toEqual(['hello']);
    });

    it('normalizes bare upstream, issues HttpOnly proxy cookie, verifies under system workspace scope & enforces proxy-session RBAC', async () => {
      expect(normalizeBareContainerUpstream('http://10.10.2.15:30080')).toBe('10.10.2.15:30080');
      expect(normalizeBareContainerUpstream('10.10.2.15:30080')).toBe('10.10.2.15:30080');
      expect(() => normalizeBareContainerUpstream('http://169.254.169.254:80')).toThrow();
      expect(() => normalizeBareContainerUpstream('http://127.0.0.1:8080')).toThrow();
      expect(() => normalizeBareContainerUpstream('http://10.10.2.15:30080/evil')).toThrow();

      expect(apiPermissionRule('POST', '/admin/openstack/containers/ctr-web-1/proxy-session')).toMatchObject({ all: ['range.instance.read'] });
      expect(() => assertDelegatedApiScopes('POST', '/admin/openstack/containers/ctr-web-1/proxy-session', new Set(['instances:read']))).not.toThrow();
      expect(() => assertDelegatedApiScopes('POST', '/admin/openstack/containers/ctr-web-1/proxy-session', new Set(['templates:read']))).toThrow(ForbiddenException);

      const proxyAuthSvc = new ContainerProxyAuthService('p'.repeat(64));
      const observedScopes: unknown[] = [];
      const lease = {
        id: 'lease-p1', cloudWorkspaceId: OS_SCOPE.cloudWorkspaceId, hostKey: 'host-2', instanceId: 'ctr-web-1',
        ownerUserId: USER_A.id, status: 'active', deploymentDetails: { containerId: 'cid-host2' },
        externalAccess: { mode: 'http_proxy', upstreamUrl: 'http://10.88.0.12:31001' },
      };
      const persistence = {
        findActiveLeaseByInstanceId: jest.fn(async (wsId: string, instId: string, hostKey?: string) => {
          const scope = getCurrentCloudWorkspaceScope();
          observedScopes.push(scope);
          scopePrismaQuery('ContainerHostLease', 'findFirst', { where: { cloudWorkspaceId: wsId, instanceId: instId, ...(hostKey ? { hostKey } : {}) } }, scope);
          return lease;
        }),
        findActiveLeaseByInstanceIdAnyWorkspace: jest.fn(async () => lease),
      };
      const prisma = {
        platformUser: {
          findUnique: jest.fn(async (args: any) => {
            const scope = getCurrentCloudWorkspaceScope();
            observedScopes.push(scope);
            scopePrismaQuery('PlatformUser', 'findUnique', args, scope);
            return { id: USER_A.id, role: 'user', isPlatformManager: false };
          }),
        },
      };

      let setCookie = '';
      await runInCloudWorkspace(OS_SCOPE, async () => {
        const ctrl = new ContainerRuntimeController({} as any, persistence as any, {} as any, proxyAuthSvc);
        const issued = await ctrl.issueContainerProxySession({ adminUser: USER_A } as any, 'ctr-web-1', 'https', { setHeader: (k: string, v: string) => { if (k === 'Set-Cookie') setCookie = v; } } as any);
        expect(issued.proxyPath).toBe('/container-proxy/ctr-web-1/');
        expect(setCookie).toContain('HttpOnly');
        expect(setCookie).toContain('Secure');
        expect(setCookie).toContain('Path=/container-proxy/ctr-web-1');
        await expect(ctrl.issueContainerProxySession({ adminUser: USER_B } as any, 'ctr-web-1', 'https', { setHeader: jest.fn() } as any)).rejects.toThrow(ForbiddenException);
      });

      observedScopes.length = 0;
      expect(getCurrentCloudWorkspaceScope()).toBeNull();
      const bootstrapCtrl = new ContainerHostBootstrapController(new HostBootstrapTokenService({ tokenSecret: 'b'.repeat(40) }), proxyAuthSvc, persistence as any, prisma as any);
      const authHeaders: Record<string, string> = {};
      const verified = await bootstrapCtrl.verifyContainerProxyAuth('/container-proxy/ctr-web-1/static/app.js', setCookie.split(';')[0]!, undefined, undefined, { setHeader: (k: string, v: string) => { authHeaders[k] = v; } } as any);
      expect(verified.authorized).toBe(true);
      expect(authHeaders['X-Container-Upstream']).toBe('10.88.0.12:31001');
      expect(observedScopes.every((s) => s && typeof s === 'object' && 'system' in s && (s as any).system === true)).toBe(true);

      const dockerClient = { createExec: jest.fn(async () => ({ id: 'exec-h2' })), startExecStream: jest.fn(async () => ({ write: jest.fn(), resize: jest.fn(), close: jest.fn(), onData: jest.fn(), onClose: jest.fn() })) };
      const execTerminal = new ContainerExecTerminalService({ tokenSecret: 'e'.repeat(40) }, { resolveDockerClient: async () => dockerClient as any });
      const gateway = new ContainerExecWsGateway(execTerminal, { getDockerClientForHost: jest.fn(() => dockerClient), getSingleDeployment: jest.fn(), listRangeDeployments: jest.fn(() => []) } as any, undefined, persistence as any, prisma as any);
      const tok = execTerminal.issueExecToken({ userId: USER_A.id, workspaceId: OS_SCOPE.cloudWorkspaceId, instanceId: 'ctr-web-1', hostKey: 'host-2', containerId: 'cid-host2' });
      const sock = new FakeDuplexSocket();
      await gateway.handleUpgrade({ url: '/ws/openstack/containers/ctr-web-1/exec', headers: { host: 'range.example.com', origin: 'https://range.example.com', 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==', 'sec-websocket-protocol': `cexec-token.${tok.token}` } } as any, sock as unknown as Duplex);
      expect(sock.outputText()).toContain('HTTP/1.1 101 Switching Protocols');
      expect(persistence.findActiveLeaseByInstanceId).toHaveBeenCalledWith(OS_SCOPE.cloudWorkspaceId, 'ctr-web-1', 'host-2');
    });
  });
});
