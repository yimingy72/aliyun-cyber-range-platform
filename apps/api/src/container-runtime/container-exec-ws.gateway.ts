import { createHash } from 'node:crypto';
import type { IncomingMessage, Server } from 'node:http';
import type { Duplex } from 'node:stream';

import { accountAccessInclude, accountAccessIssue } from '@aliyun-cyber-range/database/account-lifecycle';
import { Injectable, Logger, OnApplicationBootstrap, Optional } from '@nestjs/common';
import { HttpAdapterHost } from '@nestjs/core';

import { runInSystemCloudWorkspaceScope } from '../auth/cloud-workspace-scope';
import { platformRbacMode } from '../authorization/permission-catalog';
import { isPlatformAdmin } from '../authorization/platform-access';
import { PlatformAccessService } from '../authorization/platform-access.service';
import {
  ensureSelectiveHttpUpgradePolicy,
  isWebSocketUpgradeRequest,
} from '../bootstrap/http-upgrade-policy';
import { PrismaService } from '../database/prisma.service';
import { ContainerExecTerminalService } from './container-exec-terminal.service';
import { ContainerHostPoolPersistenceService } from './container-host-pool-persistence.service';
import { ContainerHostPoolService } from './container-host-pool.service';
import type { ContainerExecBridgeTransport } from './container-runtime.types';

const WS_MAGIC_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_WS_FRAME_BYTES = 64 * 1024;
const WS_PATH_REGEX = /^\/ws\/openstack\/containers\/([^/]+)\/exec(?:\?.*)?$/;
const PROTOCOL_TOKEN_PREFIX = 'cexec-token.';

export function isContainerExecWebSocketUpgradeRequest(
  req: Pick<IncomingMessage, 'method' | 'url' | 'headers'>,
): boolean {
  return isWebSocketUpgradeRequest(req) && WS_PATH_REGEX.test(req.url ?? '');
}

function encodeWsFrame(opcode: number, payload: Buffer): Buffer {
  const len = payload.length;
  let header: Buffer;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x80 | opcode;
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

function encodeCloseFrame(code: number, reason = ''): Buffer {
  const reasonBuf = Buffer.from(reason.slice(0, 100), 'utf8');
  const body = Buffer.alloc(2 + reasonBuf.length);
  body.writeUInt16BE(code, 0);
  reasonBuf.copy(body, 2);
  return encodeWsFrame(0x8, body);
}

export function resolveAllowedContainerWsOrigins(
  req: Pick<IncomingMessage, 'headers'>,
  env: NodeJS.ProcessEnv = process.env,
): Set<string> {
  const allowed = new Set<string>();
  const addOrigin = (raw: string | undefined) => {
    const trimmed = (raw ?? '').trim();
    if (!trimmed) return;
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        allowed.add(parsed.origin.toLowerCase());
      }
    } catch {
      // Ignore invalid origin strings.
    }
  };

  for (const raw of (env.IMAGE_IMPORT_ALLOWED_ORIGINS ?? '').split(',')) addOrigin(raw);
  for (const raw of (env.CONTAINER_EXEC_ALLOWED_ORIGINS ?? '').split(',')) addOrigin(raw);
  for (const raw of (env.CORS_ORIGINS ?? '').split(',')) addOrigin(raw);
  addOrigin(env.PLATFORM_PUBLIC_URL);
  addOrigin(env.WEB_PUBLIC_URL);
  addOrigin(env.NEXT_PUBLIC_API_BASE_URL);

  const publicHost = env.CADDY_PUBLIC_HOST?.trim();
  if (publicHost && !publicHost.includes('://')) {
    allowed.add(`https://${publicHost}`.toLowerCase());
    allowed.add(`http://${publicHost}`.toLowerCase());
  }

  const hostHeader = typeof req.headers.host === 'string' ? req.headers.host.trim() : '';
  if (hostHeader) {
    allowed.add(`https://${hostHeader}`.toLowerCase());
    allowed.add(`http://${hostHeader}`.toLowerCase());
  }

  return allowed;
}

export function createRfc6455Transport(socket: Duplex): ContainerExecBridgeTransport {
  const messageListeners: Array<(raw: string | Buffer) => void> = [];
  const closeListeners: Array<() => void> = [];
  let buffer = Buffer.alloc(0);
  let closed = false;
  let fragmentOpcode: number | null = null;
  let fragmentChunks: Buffer[] = [];
  let fragmentTotalBytes = 0;

  const notifyClose = () => {
    if (closed) return;
    closed = true;
    for (const listener of closeListeners) {
      try {
        listener();
      } catch {
        // Ignore close listener errors.
      }
    }
  };

  const failProtocol = (code: number, reason: string) => {
    if (!socket.destroyed) {
      socket.end(encodeCloseFrame(code, reason));
      socket.destroy();
    }
    notifyClose();
  };

  socket.on('data', (chunk: Buffer) => {
    buffer = Buffer.concat([buffer, chunk]);
    while (buffer.length >= 2) {
      const b0 = buffer[0]!;
      const b1 = buffer[1]!;
      const fin = (b0 & 0x80) !== 0;
      const rsv = b0 & 0x70;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let payloadLen = b1 & 0x7f;
      let offset = 2;

      if (rsv !== 0) {
        failProtocol(1002, 'Unsupported RSV bits');
        return;
      }
      // RFC 6455 §5.1: All client-to-server frames MUST be masked.
      if (!masked) {
        failProtocol(1002, 'Unmasked client frame rejected');
        return;
      }

      if (payloadLen === 126) {
        if (buffer.length < 4) return;
        payloadLen = buffer.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (buffer.length < 10) return;
        const bigLen = buffer.readBigUInt64BE(2);
        if (bigLen > BigInt(MAX_WS_FRAME_BYTES)) {
          failProtocol(1009, 'Frame too large');
          return;
        }
        payloadLen = Number(bigLen);
        offset = 10;
      }

      if (payloadLen > MAX_WS_FRAME_BYTES) {
        failProtocol(1009, 'Frame too large');
        return;
      }

      if (buffer.length < offset + 4 + payloadLen) return;

      const maskKey = buffer.subarray(offset, offset + 4);
      const rawPayload = Buffer.from(buffer.subarray(offset + 4, offset + 4 + payloadLen));
      buffer = buffer.subarray(offset + 4 + payloadLen);

      for (let i = 0; i < rawPayload.length; i += 1) {
        rawPayload[i] = rawPayload[i]! ^ maskKey[i % 4]!;
      }

      // Control frames (0x8..0xF) must not be fragmented and <= 125 bytes.
      if (opcode >= 0x8) {
        if (!fin || payloadLen > 125) {
          failProtocol(1002, 'Invalid control frame');
          return;
        }
        if (opcode === 0x8) {
          socket.end(encodeWsFrame(0x8, Buffer.alloc(0)));
          notifyClose();
          return;
        }
        if (opcode === 0x9) {
          socket.write(encodeWsFrame(0x0a, rawPayload));
          continue;
        }
        if (opcode === 0x0a) {
          continue;
        }
        failProtocol(1002, 'Unsupported control opcode');
        return;
      }

      // Data & continuation frames with full RFC 6455 fragmentation reassembly.
      if (opcode === 0x0) {
        if (fragmentOpcode === null) {
          failProtocol(1002, 'Unexpected continuation frame');
          return;
        }
        fragmentTotalBytes += rawPayload.length;
        if (fragmentTotalBytes > MAX_WS_FRAME_BYTES) {
          failProtocol(1009, 'Fragmented message too large');
          return;
        }
        fragmentChunks.push(rawPayload);
        if (fin) {
          const full = Buffer.concat(fragmentChunks);
          fragmentOpcode = null;
          fragmentChunks = [];
          fragmentTotalBytes = 0;
          const text = full.toString('utf8');
          for (const listener of messageListeners) {
            listener(text);
          }
        }
      } else if (opcode === 0x1 || opcode === 0x2) {
        if (fragmentOpcode !== null) {
          failProtocol(1002, 'Interleaved data frame during fragmentation');
          return;
        }
        if (!fin) {
          fragmentOpcode = opcode;
          fragmentChunks = [rawPayload];
          fragmentTotalBytes = rawPayload.length;
        } else {
          const text = rawPayload.toString('utf8');
          for (const listener of messageListeners) {
            listener(text);
          }
        }
      } else {
        failProtocol(1002, 'Unsupported data opcode');
        return;
      }
    }
  });

  socket.on('close', notifyClose);
  socket.on('error', notifyClose);

  return {
    send(payload: string) {
      if (closed || socket.destroyed) return;
      socket.write(encodeWsFrame(0x1, Buffer.from(payload, 'utf8')));
    },
    close(code = 1000, reason = '') {
      if (closed) return;
      if (!socket.destroyed) {
        socket.end(encodeCloseFrame(code, reason));
      }
      notifyClose();
    },
    onMessage(listener) {
      messageListeners.push(listener);
    },
    onClose(listener) {
      closeListeners.push(listener);
    },
  };
}

function extractContainerIdsFromLease(details: Record<string, unknown>): Set<string> {
  const ids = new Set<string>();
  if (typeof details.containerId === 'string' && details.containerId.trim()) {
    ids.add(details.containerId.trim());
  }
  if (Array.isArray(details.deployments)) {
    for (const item of details.deployments) {
      if (item && typeof item === 'object' && typeof (item as { containerId?: unknown }).containerId === 'string') {
        const cid = (item as { containerId: string }).containerId.trim();
        if (cid) ids.add(cid);
      }
    }
  }
  return ids;
}

function writeHttpRejection(socket: Duplex, statusCode: number, statusText: string): void {
  if (!socket.destroyed) {
    socket.write(`HTTP/1.1 ${statusCode} ${statusText}\r\nConnection: close\r\n\r\n`);
    socket.destroy();
  }
}

@Injectable()
export class ContainerExecWsGateway implements OnApplicationBootstrap {
  private readonly logger = new Logger(ContainerExecWsGateway.name);

  constructor(
    private readonly execTerminal: ContainerExecTerminalService,
    private readonly poolService: ContainerHostPoolService,
    @Optional() private readonly httpAdapterHost?: HttpAdapterHost,
    @Optional() private readonly persistence?: ContainerHostPoolPersistenceService,
    @Optional() private readonly prisma?: PrismaService,
    @Optional() private readonly platformAccess?: PlatformAccessService,
  ) {}

  onApplicationBootstrap(): void {
    const httpServer = this.httpAdapterHost?.httpAdapter?.getHttpServer?.() as Server | undefined;
    if (!httpServer || typeof httpServer.on !== 'function') {
      return;
    }
    ensureSelectiveHttpUpgradePolicy(httpServer, isContainerExecWebSocketUpgradeRequest);
    httpServer.on('upgrade', (req: IncomingMessage, socket: Duplex) => {
      if (!isContainerExecWebSocketUpgradeRequest(req)) {
        if (typeof httpServer.listenerCount === 'function' && httpServer.listenerCount('upgrade') <= 1) {
          writeHttpRejection(socket, 404, 'Not Found');
        }
        return;
      }
      void this.handleUpgrade(req, socket).catch((error) => {
        this.logger.warn(
          `Unhandled container exec WebSocket upgrade error: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
        writeHttpRejection(socket, 400, 'Bad Request');
      });
    });
  }

  async handleUpgrade(req: IncomingMessage, socket: Duplex): Promise<void> {
    let upgraded = false;
    let transport: ContainerExecBridgeTransport | null = null;
    let instanceId = 'unknown';

    try {
      const urlStr = req.url ?? '';
      const match = urlStr.match(WS_PATH_REGEX);
      if (!match) {
        writeHttpRejection(socket, 404, 'Not Found');
        return;
      }
      try {
        instanceId = decodeURIComponent(match[1]!);
      } catch {
        writeHttpRejection(socket, 400, 'Bad Request');
        return;
      }

      // 1. Validate Origin BEFORE 101 to block Cross-Site WebSocket Hijacking (CSWSH).
      const rawOrigin = typeof req.headers.origin === 'string' ? req.headers.origin.trim() : '';
      const allowedOrigins = resolveAllowedContainerWsOrigins(req);
      let originAllowed = false;
      if (rawOrigin) {
        try {
          const normalizedOrigin = new URL(rawOrigin).origin.toLowerCase();
          originAllowed = allowedOrigins.has(normalizedOrigin);
        } catch {
          originAllowed = false;
        }
      }
      if (!originAllowed) {
        writeHttpRejection(socket, 403, 'Forbidden');
        return;
      }

      // 2. Extract token preferentially from Sec-WebSocket-Protocol (avoids leaking token in URL logs).
      let parsedUrl: URL;
      try {
        parsedUrl = new URL(urlStr, 'http://localhost');
      } catch {
        writeHttpRejection(socket, 400, 'Bad Request');
        return;
      }
      let token = '';
      let selectedSubprotocol: string | null = null;
      if (typeof req.headers['sec-websocket-protocol'] === 'string') {
        const protocols = req.headers['sec-websocket-protocol']
          .split(',')
          .map((p) => p.trim())
          .filter(Boolean);
        for (const proto of protocols) {
          if (proto.startsWith(PROTOCOL_TOKEN_PREFIX)) {
            token = proto.slice(PROTOCOL_TOKEN_PREFIX.length).trim();
            selectedSubprotocol = proto;
            break;
          }
          if (proto.startsWith('cexec-v1.')) {
            token = proto;
            selectedSubprotocol = proto;
            break;
          }
        }
      }
      if (!token) {
        token = parsedUrl.searchParams.get('token')?.trim() || '';
      }

      const wsKey = req.headers['sec-websocket-key'];
      if (!token || typeof wsKey !== 'string' || !wsKey.trim()) {
        writeHttpRejection(socket, 401, 'Unauthorized');
        return;
      }

      // 3. Pre-validate signature, structure, and expiration BEFORE 101.
      const decoded = this.execTerminal.inspectTokenUnconsumed(token);
      if (decoded.instanceId !== instanceId) {
        writeHttpRejection(socket, 403, 'Forbidden');
        return;
      }

      // 4. Re-verify live ContainerHostLease + user authorization from database under explicit system scope
      // (WS upgrade has no HTTP CloudWorkspaceInterceptor, and queries strictly filter by cloudWorkspaceId + hostKey).
      if (!this.persistence) {
        writeHttpRejection(socket, 503, 'Service Unavailable');
        return;
      }
      const authResult = await runInSystemCloudWorkspaceScope(async () => {
        const lease = await this.persistence!.findActiveLeaseByInstanceId(
          decoded.workspaceId,
          instanceId,
          decoded.hostKey,
        );
        if (!lease || lease.status === 'released') {
          return { ok: false as const, status: 403, text: 'Forbidden' };
        }
        if (lease.cloudWorkspaceId !== decoded.workspaceId || lease.hostKey !== decoded.hostKey) {
          return { ok: false as const, status: 403, text: 'Forbidden' };
        }

        const leaseContainerIds = extractContainerIdsFromLease(lease.deploymentDetails);
        const liveSingle = this.poolService.getSingleDeployment(instanceId);
        if (liveSingle?.containerId && liveSingle.hostKey === lease.hostKey) {
          leaseContainerIds.add(liveSingle.containerId);
        }
        for (const dep of this.poolService.listRangeDeployments(instanceId)) {
          if (dep.containerId && dep.hostKey === lease.hostKey) {
            leaseContainerIds.add(dep.containerId);
          }
        }
        if (leaseContainerIds.size === 0 || !leaseContainerIds.has(decoded.containerId)) {
          return { ok: false as const, status: 403, text: 'Forbidden' };
        }

        let authorizedUserId: string | null = null;
        let isEffectiveAdmin = false;
        if (this.prisma?.platformUser?.findUnique) {
          const actor = await this.prisma.platformUser
            .findUnique({
              where: { id: decoded.userId },
              include: accountAccessInclude,
            })
            .catch(() => null);
          const lifecycleIssue =
            actor && (actor as { lifecycleType?: string | null }).lifecycleType
              ? accountAccessIssue(actor as Parameters<typeof accountAccessIssue>[0])
              : null;
          const isActive =
            Boolean(actor) &&
            !actor!.accountDeletedAt &&
            (actor!.status === undefined || actor!.status === 'active') &&
            !(Array.isArray(actor!.accessBlockReasons) && actor!.accessBlockReasons.length > 0) &&
            !lifecycleIssue;
          if (!isActive) {
            return { ok: false as const, status: 403, text: 'Forbidden' };
          }
          const mode = platformRbacMode();
          if (mode === 'off') {
            isEffectiveAdmin = actor!.role === 'admin' || actor!.isPlatformManager === true;
          } else if (this.platformAccess) {
            isEffectiveAdmin = await this.platformAccess.platformAdmin({
              id: actor!.id,
              role: actor!.role === 'admin' ? 'admin' : 'user',
              isPlatformManager: actor!.isPlatformManager === true,
            });
          } else if (mode === 'enforce') {
            if (typeof this.prisma.userRoleAssignment?.findMany === 'function') {
              const [rows, overrides] = await Promise.all([
                this.prisma.userRoleAssignment.findMany({
                  where: { userId: actor!.id },
                  include: { role: { include: { permissions: true } }, user: { select: { status: true } } },
                }),
                typeof this.prisma.userPermissionOverride?.findMany === 'function'
                  ? this.prisma.userPermissionOverride.findMany({
                      where: { userId: actor!.id },
                      include: { user: { select: { status: true } } },
                    })
                  : Promise.resolve([]),
              ]);
              const grants = [
                ...rows.map((row) => ({
                  id: row.id,
                  userId: row.userId,
                  roleKey: row.role.key,
                  permissions: row.role.permissions.map((p) => p.permission),
                  scopeType: row.scopeType,
                  scopeId: row.scopeId,
                  status: row.status,
                  userStatus: row.user.status,
                })),
                ...overrides.map((row) => ({
                  id: `override:${row.id}`,
                  userId: row.userId,
                  roleKey: row.effect === 'grant' ? '__user_override_grant__' : '__user_override_deny__',
                  permissions: [row.permission],
                  scopeType: row.scopeType,
                  scopeId: row.scopeId,
                  status: 'active' as const,
                  userStatus: row.user.status,
                  overrideEffect: row.effect,
                })),
              ];
              isEffectiveAdmin = isPlatformAdmin(grants, actor!.id, false, 'enforce');
            } else {
              isEffectiveAdmin = false;
            }
          } else {
            isEffectiveAdmin = actor!.role === 'admin' || actor!.isPlatformManager === true;
          }
          if ((lease.ownerUserId && lease.ownerUserId === decoded.userId) || isEffectiveAdmin) {
            authorizedUserId = actor!.id;
          }
        } else if (lease.ownerUserId && lease.ownerUserId === decoded.userId) {
          authorizedUserId = lease.ownerUserId;
        }
        if (!authorizedUserId) {
          return { ok: false as const, status: 403, text: 'Forbidden' };
        }

        // Verify live instance expiry and teaching attempt state before accepting WS upgrade.
        if (typeof this.prisma?.rangeInstance?.findUnique === 'function') {
          const instanceRow = await this.prisma.rangeInstance
            .findUnique({
              where: { id: lease.instanceId },
              select: {
                id: true,
                status: true,
                expiresAt: true,
                teachingAttemptId: true,
                teachingAttempt: {
                  select: {
                    state: true,
                    deadline: true,
                    environmentCloseRequestedAt: true,
                    participant: {
                      select: {
                        revokedAt: true,
                        task: {
                          select: {
                            closesAt: true,
                            class: { select: { expiresAt: true, deletedAt: true } },
                          },
                        },
                      },
                    },
                  },
                },
              },
            })
            .catch(() => null);
          if (instanceRow) {
            const now = Date.now();
            if (
              (instanceRow.status && ['destroyed', 'pending_destroy', 'destroying', 'create_failed'].includes(instanceRow.status)) ||
              (instanceRow.expiresAt && instanceRow.expiresAt.getTime() <= now)
            ) {
              return { ok: false as const, status: 403, text: 'Forbidden' };
            }
            if (instanceRow.teachingAttemptId && !isEffectiveAdmin) {
              const attempt = instanceRow.teachingAttempt;
              const deadline = Math.min(
                attempt?.deadline?.getTime() ?? Infinity,
                attempt?.participant?.task?.closesAt?.getTime() ?? Infinity,
                attempt?.participant?.task?.class?.expiresAt?.getTime() ?? Infinity,
              );
              if (
                !attempt ||
                attempt.state !== 'in_progress' ||
                attempt.environmentCloseRequestedAt !== null ||
                attempt.participant?.revokedAt !== null ||
                attempt.participant?.task?.class?.deletedAt ||
                deadline <= now
              ) {
                return { ok: false as const, status: 403, text: 'Forbidden' };
              }
            }
          }
        }

        // 5. Verify Docker host client exists (hydrating from DB for cross-process worker deployments) and atomically consume single-use JTI BEFORE 101.
        if (typeof this.poolService.getHost === 'function' && !this.poolService.getHost(lease.hostKey, lease.cloudWorkspaceId)) {
          await this.persistence!.hydrateHostIntoPool(lease.hostKey, lease.cloudWorkspaceId);
        }
        this.poolService.getDockerClientForHost(lease.hostKey, lease.cloudWorkspaceId);
        const verifiedPayload = await this.execTerminal.verifyAndConsumeExecTokenAsync(token, {
          userId: authorizedUserId,
          workspaceId: lease.cloudWorkspaceId,
          instanceId: lease.instanceId,
          containerId: decoded.containerId,
        });

        return { ok: true as const, lease, authorizedUserId, verifiedPayload };
      });

      if (!authResult.ok) {
        writeHttpRejection(socket, authResult.status, authResult.text);
        return;
      }

      const { lease, authorizedUserId, verifiedPayload } = authResult;

      // 6. All auth, Origin, lease, and JTI checks passed — send 101 Switching Protocols.
      const acceptKey = createHash('sha1')
        .update(`${wsKey.trim()}${WS_MAGIC_GUID}`)
        .digest('base64');

      const responseHeaders = [
        'HTTP/1.1 101 Switching Protocols',
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Accept: ${acceptKey}`,
      ];
      if (selectedSubprotocol) {
        responseHeaders.push(`Sec-WebSocket-Protocol: ${selectedSubprotocol}`);
      }
      responseHeaders.push('', '');
      socket.write(responseHeaders.join('\r\n'));
      upgraded = true;

      transport = createRfc6455Transport(socket);
      await this.execTerminal.openTerminalSession({
        token,
        preverifiedPayload: verifiedPayload,
        expectedContext: {
          userId: authorizedUserId,
          workspaceId: lease.cloudWorkspaceId,
          instanceId: lease.instanceId,
          containerId: verifiedPayload.containerId,
        },
        transport,
      });
    } catch (error) {
      this.logger.warn(
        `Container exec WebSocket rejected for instance ${instanceId}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      if (upgraded) {
        // NEVER write HTTP/1.1 after 101; send a valid RFC 6455 Close frame.
        if (transport) {
          transport.close(1011, 'Terminal session initialization failed');
        } else if (!socket.destroyed) {
          socket.end(encodeCloseFrame(1011, 'Terminal session initialization failed'));
          socket.destroy();
        }
      } else {
        writeHttpRejection(socket, 401, 'Unauthorized');
      }
    }
  }
}
