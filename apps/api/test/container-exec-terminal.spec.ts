import { PassThrough } from 'node:stream';

import {
  ContainerExecAuthError,
  ContainerExecTerminalService,
  type ContainerExecBridgeTransport,
  type DockerMtlsClientLike,
} from '../src/container-runtime';

const VALID_SECRET = '0123456789abcdef0123456789abcdef-container-exec-secret';

function createMockTransport() {
  const sentMessages: string[] = [];
  const closeEvents: Array<{ code?: number; reason?: string }> = [];
  let messageListener: ((raw: string | Buffer) => void) | null = null;
  let closeListener: ((code?: number, reason?: string) => void) | null = null;

  const transport: ContainerExecBridgeTransport = {
    send: jest.fn((payload: string) => {
      sentMessages.push(payload);
    }),
    close: jest.fn((code?: number, reason?: string) => {
      closeEvents.push({ code, reason });
    }),
    onMessage: (listener) => {
      messageListener = listener;
    },
    onClose: (listener) => {
      closeListener = listener;
    },
  };

  return {
    transport,
    sentMessages,
    closeEvents,
    emitClientMessage: (msg: unknown) => {
      messageListener?.(typeof msg === 'string' ? msg : JSON.stringify(msg));
    },
    emitClientClose: (code = 1000, reason = 'normal') => {
      closeListener?.(code, reason);
    },
  };
}

function createExecDockerClient() {
  const stream = new PassThrough();
  const writtenInputs: string[] = [];
  let streamClosed = false;
  const resizes: Array<{ execId: string; cols: number; rows: number }> = [];

  const dockerClient = {
    createExec: jest.fn(async () => ({ id: 'exec-abc' })),
    startExecStream: jest.fn(async (execId: string) => ({
      execId,
      tty: true,
      stream,
      write: (data: string | Buffer) => {
        writtenInputs.push(Buffer.isBuffer(data) ? data.toString('utf8') : data);
        return true;
      },
      close: () => {
        streamClosed = true;
        if (!stream.destroyed) stream.destroy();
      },
    })),
    resizeExec: jest.fn(async (execId: string, cols: number, rows: number) => {
      resizes.push({ execId, cols, rows });
    }),
    inspectExec: jest.fn(async () => ({ ID: 'exec-abc', Running: false, ExitCode: 0 })),
  } as unknown as DockerMtlsClientLike;

  return {
    dockerClient,
    stream,
    writtenInputs,
    resizes,
    isStreamClosed: () => streamClosed,
  };
}

describe('ContainerExecTerminalService', () => {
  it('enforces >= 32-byte secret key and <= 300s TTL cap', () => {
    expect(
      () =>
        new ContainerExecTerminalService(
          { tokenSecret: 'too-short-secret' },
          { resolveDockerClient: jest.fn() },
        ),
    ).toThrow('at least 32 bytes');

    const service = new ContainerExecTerminalService(
      { tokenSecret: VALID_SECRET },
      { resolveDockerClient: jest.fn() },
    );

    expect(() =>
      service.issueExecToken({
        userId: 'u1',
        workspaceId: 'ws1',
        instanceId: 'inst1',
        hostKey: 'host-01',
        containerId: 'ctr-01',
        ttlSeconds: 301,
      }),
    ).toThrow(ContainerExecAuthError);
  });

  it('verifies valid tokens and rejects tampered, expired, cross-user, cross-instance, and replayed tokens', () => {
    let now = new Date('2026-12-14T12:00:00.000Z');
    const service = new ContainerExecTerminalService(
      { tokenSecret: VALID_SECRET },
      { resolveDockerClient: jest.fn() },
      () => now,
    );

    const issued = service.issueExecToken({
      userId: 'user-1',
      workspaceId: 'ws-alpha',
      instanceId: 'rng-100',
      hostKey: 'host-01',
      containerId: 'ctr-web',
      ttlSeconds: 60,
    });

    const verified = service.verifyExecToken(issued.token, {
      userId: 'user-1',
      workspaceId: 'ws-alpha',
      instanceId: 'rng-100',
      containerId: 'ctr-web',
    });
    expect(verified.action).toBe('container_exec');

    // Cross-user rejected
    expect(() => service.verifyExecToken(issued.token, { userId: 'user-2' })).toThrow(/does not belong to this user/);

    // Cross-instance rejected
    expect(() => service.verifyExecToken(issued.token, { instanceId: 'rng-999' })).toThrow(/instance mismatch/);

    // Tampered signature rejected
    const tampered = `${issued.token.slice(0, -2)}AA`;
    expect(() => service.verifyExecToken(tampered)).toThrow(/signature/);

    // Consume once, then replay is rejected
    service.verifyExecToken(issued.token, { userId: 'user-1' }, { consume: true });
    expect(() => service.verifyExecToken(issued.token, { userId: 'user-1' })).toThrow(/already been used/);

    // Expired token rejected
    const expiring = service.issueExecToken({
      userId: 'user-1',
      workspaceId: 'ws-alpha',
      instanceId: 'rng-100',
      hostKey: 'host-01',
      containerId: 'ctr-web',
      ttlSeconds: 30,
    });
    now = new Date(now.getTime() + 31_000);
    expect(() => service.verifyExecToken(expiring.token)).toThrow(/expired/);
  });

  it('bridges bidirectional input/output/resize/ping without exposing host management IP and cleans up exec stream on disconnect', async () => {
    const docker = createExecDockerClient();
    const transportMock = createMockTransport();
    const service = new ContainerExecTerminalService(
      { tokenSecret: VALID_SECRET, defaultIdleTimeoutMs: 60_000 },
      { resolveDockerClient: async () => docker.dockerClient },
    );

    const issued = service.issueExecToken({
      userId: 'user-1',
      workspaceId: 'ws-alpha',
      instanceId: 'rng-100',
      hostKey: 'host-secret-mgmt-10.240.0.11',
      containerId: 'ctr-web',
      shell: ['/bin/bash'],
    });

    const closedReasons: string[] = [];
    const session = await service.openTerminalSession({
      token: issued.token,
      expectedContext: { userId: 'user-1', workspaceId: 'ws-alpha', instanceId: 'rng-100' },
      transport: transportMock.transport,
      onClosed: (reason) => closedReasons.push(reason),
    });

    expect(service.listActiveSessions()).toHaveLength(1);
    expect(session.info).not.toHaveProperty('hostKey');
    expect(session.info).not.toHaveProperty('managementIp');
    expect(session.info).not.toHaveProperty('dockerEndpoint');

    // Initial ready message never leaks host management IP or endpoint
    const readyFrame = JSON.parse(transportMock.sentMessages[0]);
    expect(readyFrame).toMatchObject({ type: 'ready', instanceId: 'rng-100', containerId: 'ctr-web' });
    expect(transportMock.sentMessages[0]).not.toContain('10.240.0.11');
    expect(transportMock.sentMessages[0]).not.toContain('host-secret');

    // Docker -> Client output
    docker.stream.write('root@web:/# ');
    await new Promise((r) => setImmediate(r));
    expect(JSON.parse(transportMock.sentMessages[1])).toEqual({ type: 'output', data: 'root@web:/# ' });

    // Client -> Docker input, resize, and ping
    transportMock.emitClientMessage({ type: 'input', data: 'whoami\n' });
    transportMock.emitClientMessage({ type: 'resize', cols: 132, rows: 42 });
    transportMock.emitClientMessage({ type: 'ping' });

    await new Promise((r) => setImmediate(r));
    expect(docker.writtenInputs).toEqual(['whoami\n']);
    expect(docker.resizes).toEqual([{ execId: 'exec-abc', cols: 132, rows: 42 }]);
    expect(JSON.parse(transportMock.sentMessages[2]).type).toBe('pong');

    // Client disconnect immediately closes Docker exec stream to prevent zombie processes / FD leaks
    transportMock.emitClientClose();
    expect(docker.isStreamClosed()).toBe(true);
    expect(service.listActiveSessions()).toHaveLength(0);
    expect(closedReasons).toEqual(['client_disconnected']);
  });

  it('closes idle sessions automatically and cleans up Docker exec stream', async () => {
    const docker = createExecDockerClient();
    const transportMock = createMockTransport();
    const service = new ContainerExecTerminalService(
      { tokenSecret: VALID_SECRET, defaultIdleTimeoutMs: 120 },
      { resolveDockerClient: async () => docker.dockerClient },
    );

    const issued = service.issueExecToken({
      userId: 'user-idle',
      workspaceId: 'ws-1',
      instanceId: 'inst-1',
      hostKey: 'host-1',
      containerId: 'ctr-1',
    });

    const closedReasons: string[] = [];
    await service.openTerminalSession({
      token: issued.token,
      transport: transportMock.transport,
      onClosed: (reason) => closedReasons.push(reason),
    });

    await new Promise((r) => setTimeout(r, 200));
    expect(docker.isStreamClosed()).toBe(true);
    expect(service.listActiveSessions()).toHaveLength(0);
    expect(transportMock.closeEvents[0]).toEqual({ code: 4008, reason: 'Terminal session idle timeout' });
    expect(closedReasons).toEqual(['idle_timeout']);
  });

  it('emits exit code and closes transport cleanly when container shell terminates', async () => {
    const docker = createExecDockerClient();
    const transportMock = createMockTransport();
    const service = new ContainerExecTerminalService(
      { tokenSecret: VALID_SECRET },
      { resolveDockerClient: async () => docker.dockerClient },
    );

    const issued = service.issueExecToken({
      userId: 'user-exit',
      workspaceId: 'ws-1',
      instanceId: 'inst-1',
      hostKey: 'host-1',
      containerId: 'ctr-1',
    });

    await service.openTerminalSession({
      token: issued.token,
      transport: transportMock.transport,
    });

    docker.stream.end();
    await new Promise((r) => setTimeout(r, 30));

    const frames = transportMock.sentMessages.map((m) => JSON.parse(m));
    expect(frames).toContainEqual({ type: 'exit', exitCode: 0 });
    expect(transportMock.closeEvents[0]).toEqual({ code: 1000, reason: 'Container shell exited' });
    expect(service.listActiveSessions()).toHaveLength(0);
  });
});
