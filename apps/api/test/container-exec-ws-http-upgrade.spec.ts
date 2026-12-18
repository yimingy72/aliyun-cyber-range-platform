import { createHash } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import net from 'node:net';
import { PassThrough } from 'node:stream';

import type { INestApplication } from '@nestjs/common';
import { HttpAdapterHost } from '@nestjs/core';
import { Test } from '@nestjs/testing';

import { configureApp } from '../src/bootstrap/configure-app';
import {
  ensureSelectiveHttpUpgradePolicy,
  isWebSocketUpgradeRequest,
} from '../src/bootstrap/http-upgrade-policy';
import {
  ContainerExecTerminalService,
  ContainerExecWsGateway,
  ContainerHostPoolPersistenceService,
  ContainerHostPoolService,
  isContainerExecWebSocketUpgradeRequest,
} from '../src/container-runtime';
import { PrismaService } from '../src/database/prisma.service';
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
});
