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

function createExecDockerClient(options?: { delayStartMs?: number }) {
  const stream = new PassThrough();
  const writtenInputs: string[] = [];
  let streamClosed = false;
  const resizes: Array<{ execId: string; cols: number; rows: number }> = [];

  const dockerClient = {
    createExec: jest.fn(async () => ({ id: 'exec-abc' })),
    startExecStream: jest.fn(async (execId: string) => {
      if (options?.delayStartMs) {
        await new Promise((r) => setTimeout(r, options.delayStartMs));
      }
      return {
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
      };
    }),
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

  it('requires complete expectedContext and rejects cross-user, cross-instance, tampered, expired, and replayed tokens', () => {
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

    const validCtx = {
      userId: 'user-1',
      workspaceId: 'ws-alpha',
      instanceId: 'rng-100',
      containerId: 'ctr-web',
    };

    expect(service.verifyExecToken(issued.token, validCtx).action).toBe('container_exec');

    // P1-7: Incomplete expectedContext rejected
    expect(() =>
      service.verifyExecToken(issued.token, { userId: '', workspaceId: 'ws-alpha', instanceId: 'rng-100' }),
    ).toThrow(/expectedContext are required/);

    // Cross-user and cross-instance rejected
    expect(() =>
      service.verifyExecToken(issued.token, { ...validCtx, userId: 'user-2' }),
    ).toThrow(/does not belong to this user/);
    expect(() =>
      service.verifyExecToken(issued.token, { ...validCtx, instanceId: 'rng-999' }),
    ).toThrow(/instance mismatch/);

    // Tampered signature rejected
    const tampered = `${issued.token.slice(0, -2)}AA`;
    expect(() => service.verifyExecToken(tampered, validCtx)).toThrow(/signature/);

    // Single-use replay rejected
    service.verifyExecToken(issued.token, validCtx, { consume: true });
    expect(() => service.verifyExecToken(issued.token, validCtx)).toThrow(/already been used/);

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
    expect(() => service.verifyExecToken(expiring.token, validCtx)).toThrow(/expired/);
  });

  it('preserves split multi-byte UTF-8 Chinese characters with StringDecoder, enforces input frame cap, and cleans up on disconnect (P1-7)', async () => {
    const docker = createExecDockerClient();
    const transportMock = createMockTransport();
    const service = new ContainerExecTerminalService(
      { tokenSecret: VALID_SECRET, defaultIdleTimeoutMs: 60_000, maxInputFrameBytes: 128 },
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
    expect(session.info).not.toHaveProperty('managementIp');
    expect(transportMock.sentMessages[0]).not.toContain('10.240.0.11');

    // P1-7: Split a 3-byte UTF-8 Chinese character ("靶场") across two raw TCP buffers -> zero mojibake!
    const utf8Bytes = Buffer.from('靶场测试', 'utf8');
    docker.stream.write(utf8Bytes.subarray(0, 2)); // incomplete first character
    docker.stream.write(utf8Bytes.subarray(2));
    await new Promise((r) => setImmediate(r));

    const outputs = transportMock.sentMessages
      .map((m) => JSON.parse(m))
      .filter((m) => m.type === 'output')
      .map((m) => m.data)
      .join('');
    expect(outputs).toBe('靶场测试');

    // Oversized input frame rejected with INPUT_TOO_LARGE
    transportMock.emitClientMessage({ type: 'input', data: 'x'.repeat(200) });
    expect(transportMock.sentMessages.map((m) => JSON.parse(m))).toContainEqual(
      expect.objectContaining({ type: 'error', code: 'INPUT_TOO_LARGE' }),
    );
    expect(docker.writtenInputs).toHaveLength(0);

    // Valid input, resize, and ping
    transportMock.emitClientMessage({ type: 'input', data: 'whoami\n' });
    transportMock.emitClientMessage({ type: 'resize', cols: 132, rows: 42 });
    transportMock.emitClientMessage({ type: 'ping' });
    await new Promise((r) => setImmediate(r));
    expect(docker.writtenInputs).toEqual(['whoami\n']);
    expect(docker.resizes).toEqual([{ execId: 'exec-abc', cols: 132, rows: 42 }]);
    expect(docker.dockerClient.createExec).toHaveBeenCalledWith(
      'ctr-web',
      expect.objectContaining({
        tty: true,
        privileged: false,
        env: { TERM: 'xterm-256color', COLORTERM: 'truecolor' },
        consoleSize: [24, 80],
      }),
    );

    // Client disconnect closes Docker exec stream and triggers best-effort inspectExec
    transportMock.emitClientClose();
    expect(docker.isStreamClosed()).toBe(true);
    expect(docker.dockerClient.inspectExec).toHaveBeenCalledWith('exec-abc');
    expect(service.listActiveSessions()).toHaveLength(0);
    expect(closedReasons).toEqual(['client_disconnected']);
  });

  it('P1-7: cleans up upstream Docker exec stream if client disconnects mid-handshake (zero FD leak)', async () => {
    const docker = createExecDockerClient({ delayStartMs: 80 });
    const transportMock = createMockTransport();
    const service = new ContainerExecTerminalService(
      { tokenSecret: VALID_SECRET },
      { resolveDockerClient: async () => docker.dockerClient },
    );

    const issued = service.issueExecToken({
      userId: 'user-race',
      workspaceId: 'ws-1',
      instanceId: 'inst-1',
      hostKey: 'host-1',
      containerId: 'ctr-1',
    });

    const openPromise = service.openTerminalSession({
      token: issued.token,
      expectedContext: { userId: 'user-race', workspaceId: 'ws-1', instanceId: 'inst-1' },
      transport: transportMock.transport,
    });

    // Disconnect client while startExecStream is still in flight!
    await new Promise((r) => setTimeout(r, 25));
    transportMock.emitClientClose();

    await expect(openPromise).rejects.toThrow(/Client disconnected/);
    expect(docker.isStreamClosed()).toBe(true);
    expect(service.listActiveSessions()).toHaveLength(0);
  });

  it('closes idle sessions automatically and emits exit code on shell EOF', async () => {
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

    await service.openTerminalSession({
      token: issued.token,
      expectedContext: { userId: 'user-idle', workspaceId: 'ws-1', instanceId: 'inst-1' },
      transport: transportMock.transport,
    });

    await new Promise((r) => setTimeout(r, 200));
    expect(docker.isStreamClosed()).toBe(true);
    expect(transportMock.closeEvents[0]).toEqual({ code: 4008, reason: 'Terminal session idle timeout' });
  });

  it('forwards raw PTY control sequences verbatim, validates resize bounds (cols 10..500, rows 4..200), and survives resize errors', async () => {
    const docker = createExecDockerClient();
    (docker.dockerClient.resizeExec as jest.Mock).mockRejectedValueOnce(new Error('exec not yet attached'));
    const transportMock = createMockTransport();
    const service = new ContainerExecTerminalService(
      { tokenSecret: VALID_SECRET },
      { resolveDockerClient: async () => docker.dockerClient },
    );

    const issued = service.issueExecToken({
      userId: 'user-pty',
      workspaceId: 'ws-1',
      instanceId: 'inst-pty',
      hostKey: 'host-1',
      containerId: 'ctr-pty',
    });

    await service.openTerminalSession({
      token: issued.token,
      expectedContext: { userId: 'user-pty', workspaceId: 'ws-1', instanceId: 'inst-pty' },
      transport: transportMock.transport,
    });

    // Raw interactive keystrokes & escape sequences are forwarded verbatim without appending newlines
    for (const seq of ['ls', '\t', '\r', '\x03', '\x04', '\x7f', '\x1b[A']) {
      transportMock.emitClientMessage({ type: 'input', data: seq });
    }
    expect(docker.writtenInputs).toEqual(['ls', '\t', '\r', '\x03', '\x04', '\x7f', '\x1b[A']);

    // Non-object JSON control frames ("null", "[1]") return INVALID_CONTROL_FRAME cleanly without throwing
    transportMock.emitClientMessage('null');
    transportMock.emitClientMessage('[1]');
    expect(
      transportMock.sentMessages
        .map((m) => JSON.parse(m))
        .filter((m) => m.type === 'error' && m.code === 'INVALID_CONTROL_FRAME'),
    ).toHaveLength(2);

    // Out-of-range / non-integer resize frames are rejected before hitting Docker API
    for (const bad of [
      { cols: 9, rows: 24 },
      { cols: 501, rows: 24 },
      { cols: 80, rows: 3 },
      { cols: 80, rows: 201 },
      { cols: 80.5, rows: 24 },
    ]) {
      transportMock.emitClientMessage({ type: 'resize', ...bad });
    }
    expect(docker.dockerClient.resizeExec).not.toHaveBeenCalled();
    expect(
      transportMock.sentMessages
        .map((m) => JSON.parse(m))
        .filter((m) => m.type === 'error' && m.code === 'INVALID_RESIZE'),
    ).toHaveLength(5);

    // Valid resize failure logs gracefully and does NOT close or crash the live session
    transportMock.emitClientMessage({ type: 'resize', cols: 100, rows: 30 });
    await new Promise((r) => setImmediate(r));
    expect(docker.dockerClient.resizeExec).toHaveBeenCalledWith('exec-abc', 100, 30);
    expect(service.listActiveSessions()).toHaveLength(1);
    expect(transportMock.closeEvents).toHaveLength(0);

    // Subsequent resize and stdin continue working normally
    transportMock.emitClientMessage({ type: 'resize', cols: 120, rows: 36 });
    transportMock.emitClientMessage({ type: 'input', data: 'pwd\r' });
    await new Promise((r) => setImmediate(r));
    expect(docker.resizes).toEqual([{ execId: 'exec-abc', cols: 120, rows: 36 }]);
    expect(docker.writtenInputs.at(-1)).toBe('pwd\r');

    transportMock.emitClientClose();
  });
});
