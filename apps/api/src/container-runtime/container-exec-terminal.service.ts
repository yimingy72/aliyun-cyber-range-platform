import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

import { Inject, Injectable, Optional } from '@nestjs/common';

import type {
  ContainerExecBridgeTransport,
  ContainerExecControlMessage,
  ContainerExecServerMessage,
  ContainerExecSessionPublicInfo,
  ContainerExecTokenExpectedContext,
  ContainerExecTokenPayload,
  DockerExecStreamHandle,
} from './container-runtime.types';
import type { DockerMtlsClientLike } from './docker-mtls-client';

export const CONTAINER_EXEC_TERMINAL_CONFIG = Symbol('CONTAINER_EXEC_TERMINAL_CONFIG');
export const CONTAINER_EXEC_CLIENT_RESOLVER = Symbol('CONTAINER_EXEC_CLIENT_RESOLVER');

const TOKEN_PREFIX = 'cexec-v1';
const MIN_SECRET_BYTES = 32;
const MAX_TOKEN_TTL_SECONDS = 300;
const DEFAULT_TOKEN_TTL_SECONDS = 60;
const DEFAULT_IDLE_TIMEOUT_MS = 300_000;
const CLOCK_SKEW_TOLERANCE_SECONDS = 5;

export class ContainerExecAuthError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'ContainerExecAuthError';
    this.code = code;
  }
}

export interface ContainerExecTerminalConfig {
  tokenSecret: string;
  defaultTtlSeconds?: number;
  defaultIdleTimeoutMs?: number;
}

export interface ContainerExecClientResolver {
  resolveDockerClient(hostKey: string): Promise<DockerMtlsClientLike> | DockerMtlsClientLike;
}

export interface IssueContainerExecTokenInput {
  userId: string;
  workspaceId: string;
  instanceId: string;
  hostKey: string;
  containerId: string;
  ttlSeconds?: number;
  shell?: string[];
  user?: string;
}

export interface IssuedContainerExecToken {
  token: string;
  payload: ContainerExecTokenPayload;
  expiresAt: string;
}

export interface OpenContainerExecSessionRequest {
  token: string;
  expectedContext?: ContainerExecTokenExpectedContext;
  transport: ContainerExecBridgeTransport;
  idleTimeoutMs?: number;
  onClosed?: (reason: string) => void;
}

export interface ActiveContainerExecSession {
  readonly info: ContainerExecSessionPublicInfo;
  close(reason?: string): void;
}

@Injectable()
export class ContainerExecTerminalService {
  private readonly secretKey: Buffer;
  private readonly defaultTtlSeconds: number;
  private readonly defaultIdleTimeoutMs: number;
  private readonly consumedJtis = new Map<string, number>();
  private readonly activeSessions = new Map<string, { info: ContainerExecSessionPublicInfo; close: (reason?: string) => void }>();

  constructor(
    @Inject(CONTAINER_EXEC_TERMINAL_CONFIG)
    config: ContainerExecTerminalConfig,
    @Inject(CONTAINER_EXEC_CLIENT_RESOLVER)
    private readonly clientResolver: ContainerExecClientResolver,
    @Optional()
    private readonly clock: () => Date = () => new Date(),
  ) {
    const secretBytes = Buffer.from(config.tokenSecret ?? '', 'utf8');
    if (secretBytes.length < MIN_SECRET_BYTES) {
      throw new Error(`ContainerExecTerminalService tokenSecret must be at least ${MIN_SECRET_BYTES} bytes.`);
    }
    this.secretKey = secretBytes;

    const ttl = config.defaultTtlSeconds ?? DEFAULT_TOKEN_TTL_SECONDS;
    if (!Number.isInteger(ttl) || ttl < 1 || ttl > MAX_TOKEN_TTL_SECONDS) {
      throw new Error(`defaultTtlSeconds must be an integer between 1 and ${MAX_TOKEN_TTL_SECONDS}.`);
    }
    this.defaultTtlSeconds = ttl;

    const idleMs = config.defaultIdleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
    if (!Number.isInteger(idleMs) || idleMs < 100) {
      throw new Error('defaultIdleTimeoutMs must be an integer >= 100.');
    }
    this.defaultIdleTimeoutMs = idleMs;
  }

  issueExecToken(input: IssueContainerExecTokenInput): IssuedContainerExecToken {
    const userId = input.userId.trim();
    const workspaceId = input.workspaceId.trim();
    const instanceId = input.instanceId.trim();
    const hostKey = input.hostKey.trim();
    const containerId = input.containerId.trim();

    if (!userId || !workspaceId || !instanceId || !hostKey || !containerId) {
      throw new ContainerExecAuthError(
        'INVALID_TOKEN_CLAIMS',
        'userId, workspaceId, instanceId, hostKey, and containerId are all required.',
      );
    }

    const ttlSeconds = input.ttlSeconds ?? this.defaultTtlSeconds;
    if (!Number.isInteger(ttlSeconds) || ttlSeconds < 1 || ttlSeconds > MAX_TOKEN_TTL_SECONDS) {
      throw new ContainerExecAuthError(
        'INVALID_TOKEN_TTL',
        `Exec token TTL must be an integer between 1 and ${MAX_TOKEN_TTL_SECONDS} seconds.`,
      );
    }

    const nowSec = Math.floor(this.clock().getTime() / 1000);
    const payload: ContainerExecTokenPayload = {
      v: 1,
      jti: randomBytes(16).toString('base64url'),
      userId,
      workspaceId,
      instanceId,
      hostKey,
      containerId,
      action: 'container_exec',
      iat: nowSec,
      exp: nowSec + ttlSeconds,
      ...(input.shell && input.shell.length > 0 ? { shell: input.shell } : {}),
      ...(input.user ? { user: input.user } : {}),
    };

    const encodedPayload = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
    const signature = createHmac('sha256', this.secretKey)
      .update(`${TOKEN_PREFIX}.${encodedPayload}`)
      .digest('base64url');

    return {
      token: `${TOKEN_PREFIX}.${encodedPayload}.${signature}`,
      payload,
      expiresAt: new Date(payload.exp * 1000).toISOString(),
    };
  }

  verifyExecToken(
    token: string,
    expectedContext?: ContainerExecTokenExpectedContext,
    options?: { consume?: boolean },
  ): ContainerExecTokenPayload {
    const parts = typeof token === 'string' ? token.split('.') : [];
    if (parts.length !== 3) {
      throw new ContainerExecAuthError('MALFORMED_TOKEN', 'Container exec token is malformed.');
    }

    const [prefix, encodedPayload, providedSignature] = parts;
    if (
      prefix !== TOKEN_PREFIX ||
      !encodedPayload ||
      encodedPayload.length > 4096 ||
      !/^[A-Za-z0-9_-]+$/.test(encodedPayload) ||
      !/^[A-Za-z0-9_-]{43}$/.test(providedSignature)
    ) {
      throw new ContainerExecAuthError('MALFORMED_TOKEN', 'Container exec token format is invalid.');
    }

    const expectedSigBuf = createHmac('sha256', this.secretKey)
      .update(`${prefix}.${encodedPayload}`)
      .digest();
    const providedSigBuf = Buffer.from(providedSignature, 'base64url');
    if (providedSigBuf.length !== expectedSigBuf.length || !timingSafeEqual(expectedSigBuf, providedSigBuf)) {
      throw new ContainerExecAuthError('INVALID_SIGNATURE', 'Container exec token signature verification failed.');
    }

    let decoded: Partial<ContainerExecTokenPayload>;
    try {
      decoded = JSON.parse(Buffer.from(encodedPayload, 'base64url').toString('utf8')) as Partial<ContainerExecTokenPayload>;
    } catch {
      throw new ContainerExecAuthError('MALFORMED_PAYLOAD', 'Container exec token payload is invalid JSON.');
    }

    if (
      decoded.v !== 1 ||
      decoded.action !== 'container_exec' ||
      typeof decoded.jti !== 'string' ||
      !decoded.jti ||
      typeof decoded.userId !== 'string' ||
      !decoded.userId ||
      typeof decoded.workspaceId !== 'string' ||
      !decoded.workspaceId ||
      typeof decoded.instanceId !== 'string' ||
      !decoded.instanceId ||
      typeof decoded.hostKey !== 'string' ||
      !decoded.hostKey ||
      typeof decoded.containerId !== 'string' ||
      !decoded.containerId ||
      !Number.isInteger(decoded.iat) ||
      !Number.isInteger(decoded.exp)
    ) {
      throw new ContainerExecAuthError('INVALID_TOKEN_CLAIMS', 'Container exec token claims are incomplete.');
    }

    const nowMs = this.clock().getTime();
    const nowSec = Math.floor(nowMs / 1000);
    this.pruneConsumedJtis(nowMs);

    if (decoded.exp! <= nowSec) {
      throw new ContainerExecAuthError('TOKEN_EXPIRED', 'Container exec token has expired.');
    }
    if (decoded.iat! > nowSec + CLOCK_SKEW_TOLERANCE_SECONDS) {
      throw new ContainerExecAuthError('TOKEN_NOT_YET_VALID', 'Container exec token issued-at time is in the future.');
    }
    if (decoded.exp! - decoded.iat! > MAX_TOKEN_TTL_SECONDS) {
      throw new ContainerExecAuthError('TOKEN_TTL_EXCEEDED', 'Container exec token TTL exceeds maximum allowed window.');
    }

    if (this.consumedJtis.has(decoded.jti)) {
      throw new ContainerExecAuthError('TOKEN_REPLAYED', 'Container exec token has already been used.');
    }

    if (expectedContext?.userId && decoded.userId !== expectedContext.userId) {
      throw new ContainerExecAuthError('CROSS_USER_DENIED', 'Container exec token does not belong to this user.');
    }
    if (expectedContext?.workspaceId && decoded.workspaceId !== expectedContext.workspaceId) {
      throw new ContainerExecAuthError('CROSS_WORKSPACE_DENIED', 'Container exec token workspace mismatch.');
    }
    if (expectedContext?.instanceId && decoded.instanceId !== expectedContext.instanceId) {
      throw new ContainerExecAuthError('CROSS_INSTANCE_DENIED', 'Container exec token instance mismatch.');
    }
    if (expectedContext?.containerId && decoded.containerId !== expectedContext.containerId) {
      throw new ContainerExecAuthError('CROSS_CONTAINER_DENIED', 'Container exec token container mismatch.');
    }

    if (options?.consume) {
      this.consumedJtis.set(decoded.jti, decoded.exp! * 1000);
    }

    return decoded as ContainerExecTokenPayload;
  }

  async openTerminalSession(request: OpenContainerExecSessionRequest): Promise<ActiveContainerExecSession> {
    const payload = this.verifyExecToken(request.token, request.expectedContext, { consume: true });
    const dockerClient = await this.clientResolver.resolveDockerClient(payload.hostKey);

    const exec = await dockerClient.createExec(payload.containerId, {
      cmd: payload.shell && payload.shell.length > 0 ? payload.shell : ['/bin/sh'],
      user: payload.user,
      tty: true,
    });

    let streamHandle: DockerExecStreamHandle;
    try {
      streamHandle = await dockerClient.startExecStream(exec.id, { tty: true });
    } catch {
      // Never forward host management IP, Docker endpoint URL, or TLS details to frontend clients.
      request.transport.close(1011, 'Container terminal backend unavailable');
      throw new ContainerExecAuthError('EXEC_START_FAILED', 'Failed to attach container interactive terminal.');
    }

    const sessionId = randomBytes(12).toString('hex');
    const startedAt = this.clock().toISOString();
    const info: ContainerExecSessionPublicInfo = {
      sessionId,
      userId: payload.userId,
      workspaceId: payload.workspaceId,
      instanceId: payload.instanceId,
      containerId: payload.containerId,
      startedAt,
      lastActivityAt: startedAt,
    };

    const idleTimeoutMs = request.idleTimeoutMs ?? this.defaultIdleTimeoutMs;
    let idleTimer: ReturnType<typeof setTimeout> | undefined;
    let closed = false;

    const sendServerMessage = (msg: ContainerExecServerMessage) => {
      if (closed) return;
      try {
        request.transport.send(JSON.stringify(msg));
      } catch {
        cleanup('transport_send_failed', 1011, 'Terminal transport closed');
      }
    };

    const resetIdleTimer = () => {
      if (closed) return;
      info.lastActivityAt = this.clock().toISOString();
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        cleanup('idle_timeout', 4008, 'Terminal session idle timeout');
      }, idleTimeoutMs);
      idleTimer.unref?.();
    };

    const cleanup = (reason: string, wsCloseCode?: number, wsCloseReason?: string) => {
      if (closed) return;
      closed = true;
      if (idleTimer) {
        clearTimeout(idleTimer);
        idleTimer = undefined;
      }
      this.activeSessions.delete(sessionId);
      try {
        streamHandle.close();
      } catch {
        // Ignore stream close errors during teardown.
      }
      if (wsCloseCode !== undefined) {
        try {
          request.transport.close(wsCloseCode, wsCloseReason);
        } catch {
          // Ignore transport already-closed errors.
        }
      }
      request.onClosed?.(reason);
    };

    streamHandle.stream.on('data', (chunk: Buffer | string) => {
      if (closed) return;
      resetIdleTimer();
      const text = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
      sendServerMessage({ type: 'output', data: text });
    });

    streamHandle.stream.on('end', () => {
      if (closed) return;
      void dockerClient
        .inspectExec(exec.id)
        .then((inspected) => {
          sendServerMessage({ type: 'exit', exitCode: inspected.ExitCode });
        })
        .catch(() => {
          sendServerMessage({ type: 'exit', exitCode: null });
        })
        .finally(() => {
          cleanup('exec_ended', 1000, 'Container shell exited');
        });
    });

    streamHandle.stream.on('error', () => {
      sendServerMessage({
        type: 'error',
        code: 'TERMINAL_STREAM_ERROR',
        message: 'Container terminal stream interrupted.',
      });
      cleanup('exec_stream_error', 1011, 'Terminal stream interrupted');
    });

    request.transport.onMessage((raw) => {
      if (closed) return;
      resetIdleTimer();

      const text = Buffer.isBuffer(raw) ? raw.toString('utf8') : raw;
      let message: ContainerExecControlMessage;
      try {
        message = JSON.parse(text) as ContainerExecControlMessage;
      } catch {
        sendServerMessage({
          type: 'error',
          code: 'INVALID_CONTROL_FRAME',
          message: 'Control message must be valid JSON.',
        });
        return;
      }

      if (message.type === 'input') {
        if (typeof message.data === 'string' && message.data.length > 0) {
          streamHandle.write(message.data);
        }
        return;
      }

      if (message.type === 'resize') {
        if (
          Number.isInteger(message.cols) &&
          message.cols >= 1 &&
          message.cols <= 500 &&
          Number.isInteger(message.rows) &&
          message.rows >= 1 &&
          message.rows <= 500
        ) {
          void dockerClient.resizeExec(exec.id, message.cols, message.rows).catch(() => {
            sendServerMessage({
              type: 'error',
              code: 'RESIZE_FAILED',
              message: 'Failed to resize terminal.',
            });
          });
        } else {
          sendServerMessage({
            type: 'error',
            code: 'INVALID_RESIZE',
            message: 'Resize dimensions must be integers between 1 and 500.',
          });
        }
        return;
      }

      if (message.type === 'ping') {
        sendServerMessage({ type: 'pong', timestamp: this.clock().getTime() });
      }
    });

    request.transport.onClose(() => {
      cleanup('client_disconnected');
    });

    const sessionHandle: ActiveContainerExecSession = {
      info,
      close: (reason = 'server_closed') => cleanup(reason, 1000, reason),
    };

    this.activeSessions.set(sessionId, sessionHandle);
    resetIdleTimer();
    sendServerMessage({
      type: 'ready',
      sessionId,
      instanceId: payload.instanceId,
      containerId: payload.containerId,
    });

    return sessionHandle;
  }

  listActiveSessions(): ContainerExecSessionPublicInfo[] {
    return [...this.activeSessions.values()].map((session) => ({ ...session.info }));
  }

  closeAllSessions(reason = 'service_shutdown'): void {
    for (const session of [...this.activeSessions.values()]) {
      session.close(reason);
    }
  }

  private pruneConsumedJtis(nowMs: number): void {
    for (const [jti, expMs] of this.consumedJtis.entries()) {
      if (expMs <= nowMs) {
        this.consumedJtis.delete(jti);
      }
    }
  }
}
