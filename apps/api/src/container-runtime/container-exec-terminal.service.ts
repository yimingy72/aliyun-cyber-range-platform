import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';
import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import type {
  ContainerExecBridgeTransport, ContainerExecControlMessage, ContainerExecServerMessage,
  ContainerExecSessionPublicInfo, ContainerExecTokenExpectedContext, ContainerExecTokenPayload, DockerExecStreamHandle,
} from './container-runtime.types';
import type { DockerMtlsClientLike } from './docker-mtls-client';
import type { AsyncExecJtiStore } from './prisma-container-token-store';

export const CONTAINER_EXEC_TERMINAL_CONFIG = Symbol('CONTAINER_EXEC_TERMINAL_CONFIG');
export const CONTAINER_EXEC_CLIENT_RESOLVER = Symbol('CONTAINER_EXEC_CLIENT_RESOLVER');
export const CONTAINER_EXEC_JTI_STORE = Symbol('CONTAINER_EXEC_JTI_STORE');

const TOKEN_PREFIX = 'cexec-v1';
const MIN_SECRET_BYTES = 32;
const MAX_TOKEN_TTL_SECONDS = 300;
const DEFAULT_TOKEN_TTL_SECONDS = 60;
const DEFAULT_IDLE_TIMEOUT_MS = 300_000;
const DEFAULT_MAX_INPUT_FRAME_BYTES = 64 * 1024;
const CLOCK_SKEW_TOLERANCE_SECONDS = 5;

export class ContainerExecAuthError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = 'ContainerExecAuthError';
  }
}

export interface ContainerExecTerminalConfig {
  tokenSecret: string;
  defaultTtlSeconds?: number;
  defaultIdleTimeoutMs?: number;
  maxInputFrameBytes?: number;
}

export interface ContainerExecClientResolver {
  resolveDockerClient(hostKey: string, cloudWorkspaceId?: string): Promise<DockerMtlsClientLike> | DockerMtlsClientLike;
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
  maxSessionEndAt?: number;
}

export interface IssuedContainerExecToken {
  token: string;
  payload: ContainerExecTokenPayload;
  expiresAt: string;
}

export interface OpenContainerExecSessionRequest {
  token: string;
  expectedContext: ContainerExecTokenExpectedContext;
  transport: ContainerExecBridgeTransport;
  preverifiedPayload?: ContainerExecTokenPayload;
  idleTimeoutMs?: number;
  onClosed?: (reason: string) => void;
}

export interface ActiveContainerExecSession {
  readonly info: ContainerExecSessionPublicInfo;
  close(reason?: string): void;
}

@Injectable()
export class ContainerExecTerminalService {
  private readonly logger = new Logger(ContainerExecTerminalService.name);
  private readonly secretKey: Buffer;
  private readonly defaultTtlSeconds: number;
  private readonly defaultIdleTimeoutMs: number;
  private readonly maxInputFrameBytes: number;
  private readonly consumedJtis = new Map<string, number>();
  private readonly activeSessions = new Map<string, { info: ContainerExecSessionPublicInfo; close: (reason?: string) => void }>();

  constructor(
    @Inject(CONTAINER_EXEC_TERMINAL_CONFIG) config: ContainerExecTerminalConfig,
    @Inject(CONTAINER_EXEC_CLIENT_RESOLVER) private readonly clientResolver: ContainerExecClientResolver,
    @Optional() private readonly clock: () => Date = () => new Date(),
    @Optional() @Inject(CONTAINER_EXEC_JTI_STORE) private readonly asyncJtiStore?: AsyncExecJtiStore,
  ) {
    const secretBytes = Buffer.from(config.tokenSecret ?? '', 'utf8');
    if (secretBytes.length < MIN_SECRET_BYTES) throw new Error(`ContainerExecTerminalService tokenSecret must be at least ${MIN_SECRET_BYTES} bytes.`);
    this.secretKey = secretBytes;

    const ttl = config.defaultTtlSeconds ?? DEFAULT_TOKEN_TTL_SECONDS;
    if (!Number.isInteger(ttl) || ttl < 1 || ttl > MAX_TOKEN_TTL_SECONDS) throw new Error(`defaultTtlSeconds must be an integer between 1 and ${MAX_TOKEN_TTL_SECONDS}.`);
    this.defaultTtlSeconds = ttl;

    const idleMs = config.defaultIdleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
    if (!Number.isInteger(idleMs) || idleMs < 100) throw new Error('defaultIdleTimeoutMs must be an integer >= 100.');
    this.defaultIdleTimeoutMs = idleMs;

    const maxInput = config.maxInputFrameBytes ?? DEFAULT_MAX_INPUT_FRAME_BYTES;
    if (!Number.isInteger(maxInput) || maxInput < 64) throw new Error('maxInputFrameBytes must be an integer >= 64.');
    this.maxInputFrameBytes = maxInput;
  }

  issueExecToken(input: IssueContainerExecTokenInput): IssuedContainerExecToken {
    const userId = input.userId.trim();
    const workspaceId = input.workspaceId.trim();
    const instanceId = input.instanceId.trim();
    const hostKey = input.hostKey.trim();
    const containerId = input.containerId.trim();
    if (!userId || !workspaceId || !instanceId || !hostKey || !containerId) {
      throw new ContainerExecAuthError('INVALID_TOKEN_CLAIMS', 'userId, workspaceId, instanceId, hostKey, and containerId are all required.');
    }
    const ttlSeconds = input.ttlSeconds ?? this.defaultTtlSeconds;
    if (!Number.isInteger(ttlSeconds) || ttlSeconds < 1 || ttlSeconds > MAX_TOKEN_TTL_SECONDS) {
      throw new ContainerExecAuthError('INVALID_TOKEN_TTL', `Exec token TTL must be an integer between 1 and ${MAX_TOKEN_TTL_SECONDS} seconds.`);
    }

    const nowSec = Math.floor(this.clock().getTime() / 1000);
    const payload: ContainerExecTokenPayload = {
      v: 1, jti: randomBytes(16).toString('base64url'), userId, workspaceId, instanceId, hostKey, containerId,
      action: 'container_exec', iat: nowSec, exp: nowSec + ttlSeconds,
      ...(input.shell?.length ? { shell: input.shell } : {}),
      ...(input.user ? { user: input.user } : {}),
      ...(input.maxSessionEndAt !== undefined && Number.isInteger(input.maxSessionEndAt) ? { maxSessionEndAt: input.maxSessionEndAt } : {}),
    };
    const encodedPayload = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
    const signature = createHmac('sha256', this.secretKey).update(`${TOKEN_PREFIX}.${encodedPayload}`).digest('base64url');
    return { token: `${TOKEN_PREFIX}.${encodedPayload}.${signature}`, payload, expiresAt: new Date(payload.exp * 1000).toISOString() };
  }

  private parseAndVerifyToken(
    token: string,
    strictFormat: boolean,
    codes: { format: string; sig: string; payload: string },
  ): { payload: ContainerExecTokenPayload; nowMs: number } {
    const raw = typeof token === 'string' ? (strictFormat ? token : token.trim()) : '';
    const parts = raw ? raw.split('.') : [];
    const [prefix, encodedPayload, providedSig] = parts;
    const formatBad =
      parts.length !== 3 || prefix !== TOKEN_PREFIX || !encodedPayload || !providedSig ||
      (strictFormat && (encodedPayload.length > 4096 || !/^[A-Za-z0-9_-]+$/.test(encodedPayload) || !/^[A-Za-z0-9_-]{43}$/.test(providedSig)));
    if (formatBad) throw new ContainerExecAuthError(codes.format, 'Container exec token is malformed.');

    const expectedSigBuf = createHmac('sha256', this.secretKey).update(`${prefix}.${encodedPayload}`).digest();
    const providedSigBuf = Buffer.from(providedSig, 'base64url');
    if (providedSigBuf.length !== expectedSigBuf.length || !timingSafeEqual(expectedSigBuf, providedSigBuf)) {
      throw new ContainerExecAuthError(codes.sig, 'Container exec token signature verification failed.');
    }

    let decoded: Partial<ContainerExecTokenPayload>;
    try { decoded = JSON.parse(Buffer.from(encodedPayload, 'base64url').toString('utf8')); }
    catch { throw new ContainerExecAuthError(codes.payload, 'Container exec token payload is invalid JSON.'); }

    if (
      decoded.v !== 1 || decoded.action !== 'container_exec' ||
      typeof decoded.jti !== 'string' || !decoded.jti || typeof decoded.userId !== 'string' || !decoded.userId ||
      typeof decoded.workspaceId !== 'string' || !decoded.workspaceId || typeof decoded.instanceId !== 'string' || !decoded.instanceId ||
      typeof decoded.hostKey !== 'string' || !decoded.hostKey || typeof decoded.containerId !== 'string' || !decoded.containerId ||
      !Number.isInteger(decoded.iat) || !Number.isInteger(decoded.exp)
    ) throw new ContainerExecAuthError('INVALID_TOKEN_CLAIMS', 'Container exec token claims are missing or invalid.');

    const nowMs = this.clock().getTime();
    const nowSec = Math.floor(nowMs / 1000);
    if (decoded.exp! <= nowSec) throw new ContainerExecAuthError('TOKEN_EXPIRED', 'Container exec token has expired.');
    if (decoded.iat! > nowSec + CLOCK_SKEW_TOLERANCE_SECONDS) throw new ContainerExecAuthError('TOKEN_NOT_YET_VALID', 'Container exec token issued-at time is in the future.');
    if (decoded.exp! - decoded.iat! > MAX_TOKEN_TTL_SECONDS) throw new ContainerExecAuthError('TOKEN_TTL_EXCEEDED', 'Container exec token TTL exceeds maximum allowed window.');
    return { payload: decoded as ContainerExecTokenPayload, nowMs };
  }

  inspectTokenUnconsumed(token: string): ContainerExecTokenPayload {
    return this.parseAndVerifyToken(token, false, { format: 'INVALID_TOKEN_FORMAT', sig: 'INVALID_TOKEN_SIGNATURE', payload: 'INVALID_TOKEN_PAYLOAD' }).payload;
  }

  async verifyAndConsumeExecTokenAsync(token: string, expectedContext: ContainerExecTokenExpectedContext): Promise<ContainerExecTokenPayload> {
    const payload = this.verifyExecToken(token, expectedContext, { consume: false });
    if (this.asyncJtiStore) {
      const jtiHash = createHash('sha256').update(payload.jti).digest('hex');
      if (!(await this.asyncJtiStore.consumeJtiOnceAsync(jtiHash, payload.exp * 1000))) {
        throw new ContainerExecAuthError('TOKEN_REPLAYED', 'Container exec token has already been used.');
      }
    }
    if (this.consumedJtis.has(payload.jti)) throw new ContainerExecAuthError('TOKEN_REPLAYED', 'Container exec token has already been used.');
    this.consumedJtis.set(payload.jti, payload.exp * 1000);
    return payload;
  }

  verifyExecToken(token: string, expectedContext: ContainerExecTokenExpectedContext, options?: { consume?: boolean }): ContainerExecTokenPayload {
    if (!expectedContext?.userId?.trim() || !expectedContext.workspaceId?.trim() || !expectedContext.instanceId?.trim()) {
      throw new ContainerExecAuthError('MISSING_EXPECTED_CONTEXT', 'userId, workspaceId, and instanceId expectedContext are required for exec verification.');
    }
    const { payload, nowMs } = this.parseAndVerifyToken(token, true, { format: 'MALFORMED_TOKEN', sig: 'INVALID_SIGNATURE', payload: 'MALFORMED_PAYLOAD' });
    this.pruneConsumedJtis(nowMs);
    if (this.consumedJtis.has(payload.jti)) throw new ContainerExecAuthError('TOKEN_REPLAYED', 'Container exec token has already been used.');
    if (payload.userId !== expectedContext.userId.trim()) throw new ContainerExecAuthError('CROSS_USER_DENIED', 'Container exec token does not belong to this user.');
    if (payload.workspaceId !== expectedContext.workspaceId.trim()) throw new ContainerExecAuthError('CROSS_WORKSPACE_DENIED', 'Container exec token workspace mismatch.');
    if (payload.instanceId !== expectedContext.instanceId.trim()) throw new ContainerExecAuthError('CROSS_INSTANCE_DENIED', 'Container exec token instance mismatch.');
    if (expectedContext.containerId && payload.containerId !== expectedContext.containerId.trim()) {
      throw new ContainerExecAuthError('CROSS_CONTAINER_DENIED', 'Container exec token container mismatch.');
    }
    if (options?.consume) this.consumedJtis.set(payload.jti, payload.exp * 1000);
    return payload;
  }

  async openTerminalSession(request: OpenContainerExecSessionRequest): Promise<ActiveContainerExecSession> {
    const payload = request.preverifiedPayload ?? this.verifyExecToken(request.token, request.expectedContext, { consume: true });
    let closed = false;
    let closeHandler: ((reason: string) => void) | null = null;
    request.transport.onClose(() => { if (closeHandler) closeHandler('client_disconnected'); else closed = true; });

    let dockerClient: DockerMtlsClientLike;
    let exec: { id: string };
    let streamHandle: DockerExecStreamHandle;
    try {
      dockerClient = await this.clientResolver.resolveDockerClient(payload.hostKey, payload.workspaceId);
      if (closed) {
        request.onClosed?.('client_disconnected_during_handshake');
        throw new ContainerExecAuthError('CLIENT_DISCONNECTED', 'Client disconnected before terminal attach completed.');
      }
      exec = await dockerClient.createExec(payload.containerId, {
        cmd: payload.shell?.length ? payload.shell : ['/bin/sh'],
        user: payload.user,
        tty: true,
        privileged: false,
        env: { TERM: 'xterm-256color', COLORTERM: 'truecolor' },
        consoleSize: [24, 80],
      });
      if (closed) {
        request.onClosed?.('client_disconnected_during_handshake');
        throw new ContainerExecAuthError('CLIENT_DISCONNECTED', 'Client disconnected before terminal stream started.');
      }
      streamHandle = await dockerClient.startExecStream(exec.id, { tty: true });
    } catch (err) {
      if (err instanceof ContainerExecAuthError) throw err;
      if (!closed) {
        try {
          request.transport.close(1011, 'Container terminal backend unavailable');
        } catch {
          /* ignore */
        }
      }
      throw new ContainerExecAuthError('EXEC_START_FAILED', 'Failed to attach container interactive terminal.');
    }

    if (closed) {
      try {
        streamHandle.close();
      } catch {
        /* ignore */
      }
      request.onClosed?.('client_disconnected_during_handshake');
      throw new ContainerExecAuthError('CLIENT_DISCONNECTED', 'Client disconnected during terminal handshake.');
    }

    const sessionId = randomBytes(12).toString('hex');
    const startedAt = this.clock().toISOString();
    const info: ContainerExecSessionPublicInfo = {
      sessionId, userId: payload.userId, workspaceId: payload.workspaceId,
      instanceId: payload.instanceId, containerId: payload.containerId, startedAt, lastActivityAt: startedAt,
    };
    const idleTimeoutMs = request.idleTimeoutMs ?? this.defaultIdleTimeoutMs;
    const utf8Decoder = new StringDecoder('utf8');
    let idleTimer: ReturnType<typeof setTimeout> | undefined;
    let deadlineTimer: ReturnType<typeof setTimeout> | undefined;

    const sendServerMessage = (msg: ContainerExecServerMessage) => {
      if (closed) return;
      try { request.transport.send(JSON.stringify(msg)); }
      catch { cleanup('transport_send_failed', 1011, 'Terminal transport closed'); }
    };
    const resetIdleTimer = () => {
      if (closed) return;
      info.lastActivityAt = this.clock().toISOString();
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => cleanup('idle_timeout', 4008, 'Terminal session idle timeout'), idleTimeoutMs);
      idleTimer.unref?.();
    };
    const cleanup = (reason: string, wsCloseCode?: number, wsCloseReason?: string) => {
      if (closed) return;
      closed = true;
      if (idleTimer) {
        clearTimeout(idleTimer);
        idleTimer = undefined;
      }
      if (deadlineTimer) {
        clearTimeout(deadlineTimer);
        deadlineTimer = undefined;
      }
      this.activeSessions.delete(sessionId);
      try {
        streamHandle.close();
      } catch {
        /* ignore */
      }
      if (wsCloseCode !== undefined) {
        try {
          request.transport.close(wsCloseCode, wsCloseReason);
        } catch {
          /* ignore */
        }
      }
      if (reason === 'client_disconnected' || reason === 'idle_timeout') {
        void dockerClient.inspectExec(exec.id).catch(() => undefined);
      }
      request.onClosed?.(reason);
    };
    closeHandler = (reason: string) => cleanup(reason);

    streamHandle.stream.on('data', (chunk: Buffer | string) => {
      if (closed) return;
      resetIdleTimer();
      const text = Buffer.isBuffer(chunk) ? utf8Decoder.write(chunk) : String(chunk);
      if (text.length > 0) sendServerMessage({ type: 'output', data: text });
    });
    streamHandle.stream.on('end', () => {
      if (closed) return;
      const trailing = utf8Decoder.end();
      if (trailing.length > 0) sendServerMessage({ type: 'output', data: trailing });
      void dockerClient.inspectExec(exec.id)
        .then((inspected) => sendServerMessage({ type: 'exit', exitCode: inspected.ExitCode }))
        .catch(() => sendServerMessage({ type: 'exit', exitCode: null }))
        .finally(() => cleanup('exec_ended', 1000, 'Container shell exited'));
    });
    streamHandle.stream.on('error', () => {
      sendServerMessage({ type: 'error', code: 'TERMINAL_STREAM_ERROR', message: 'Container terminal stream interrupted.' });
      cleanup('exec_stream_error', 1011, 'Terminal stream interrupted');
    });

    request.transport.onMessage((raw) => {
      if (closed) return;
      resetIdleTimer();
      let parsed: unknown;
      try {
        parsed = JSON.parse(Buffer.isBuffer(raw) ? raw.toString('utf8') : raw);
      } catch {
        sendServerMessage({ type: 'error', code: 'INVALID_CONTROL_FRAME', message: 'Control message must be valid JSON.' });
        return;
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        sendServerMessage({ type: 'error', code: 'INVALID_CONTROL_FRAME', message: 'Control message must be a JSON object.' });
        return;
      }
      const message = parsed as ContainerExecControlMessage;
      if (message.type === 'input') {
        if (typeof message.data === 'string' && message.data.length > 0) {
          if (Buffer.byteLength(message.data, 'utf8') > this.maxInputFrameBytes) {
            sendServerMessage({ type: 'error', code: 'INPUT_TOO_LARGE', message: `Input frame exceeds maximum ${this.maxInputFrameBytes} bytes.` });
            return;
          }
          streamHandle.write(message.data);
        }
      } else if (message.type === 'resize') {
        if (Number.isInteger(message.cols) && message.cols >= 10 && message.cols <= 500 && Number.isInteger(message.rows) && message.rows >= 4 && message.rows <= 200) {
          void dockerClient.resizeExec(exec.id, message.cols, message.rows).catch((error: unknown) =>
            this.logger.warn(`Container exec resize failed for session ${sessionId} (${message.cols}x${message.rows}): ${error instanceof Error ? error.message : String(error)}`),
          );
        } else {
          sendServerMessage({ type: 'error', code: 'INVALID_RESIZE', message: 'Resize dimensions must be integers (cols 10..500, rows 4..200).' });
        }
      } else if (message.type === 'ping') {
        sendServerMessage({ type: 'pong', timestamp: this.clock().getTime() });
      }
    });

    const sessionHandle: ActiveContainerExecSession = { info, close: (reason = 'server_closed') => cleanup(reason, 1000, reason) };
    this.activeSessions.set(sessionId, sessionHandle);
    resetIdleTimer();
    if (typeof payload.maxSessionEndAt === 'number' && Number.isFinite(payload.maxSessionEndAt)) {
      const remainingMs = payload.maxSessionEndAt * 1000 - this.clock().getTime();
      if (remainingMs <= 0) {
        cleanup('attempt_deadline_reached', 4008, 'Session deadline reached');
        return sessionHandle;
      }
      deadlineTimer = setTimeout(() => cleanup('attempt_deadline_reached', 4008, 'Session deadline reached'), Math.min(remainingMs, 2_147_483_647));
      deadlineTimer.unref?.();
    }
    sendServerMessage({ type: 'ready', sessionId, instanceId: payload.instanceId, containerId: payload.containerId });
    return sessionHandle;
  }

  listActiveSessions(): ContainerExecSessionPublicInfo[] {
    return [...this.activeSessions.values()].map((s) => ({ ...s.info }));
  }

  closeSessionsForInstance(instanceId: string, reason = 'instance_closed'): number {
    let closedCount = 0;
    for (const session of [...this.activeSessions.values()]) {
      if (session.info.instanceId === instanceId) {
        session.close(reason);
        closedCount += 1;
      }
    }
    return closedCount;
  }

  closeAllSessions(reason = 'service_shutdown'): void {
    for (const session of [...this.activeSessions.values()]) session.close(reason);
  }

  private pruneConsumedJtis(nowMs: number): void {
    for (const [jti, expMs] of this.consumedJtis.entries()) if (expMs <= nowMs) this.consumedJtis.delete(jti);
  }
}
