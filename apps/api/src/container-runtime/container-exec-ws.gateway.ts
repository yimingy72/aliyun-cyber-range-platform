import { createHash } from 'node:crypto';
import type { IncomingMessage, Server } from 'node:http';
import type { Duplex } from 'node:stream';

import { Injectable, Logger, OnApplicationBootstrap, Optional } from '@nestjs/common';
import { HttpAdapterHost } from '@nestjs/core';

import { ContainerExecTerminalService } from './container-exec-terminal.service';
import { ContainerHostPoolService } from './container-host-pool.service';
import type { ContainerExecBridgeTransport } from './container-runtime.types';

const WS_MAGIC_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_WS_FRAME_BYTES = 64 * 1024;
const WS_PATH_REGEX = /^\/ws\/openstack\/containers\/([^/]+)\/exec(?:\?.*)?$/;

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

function createRfc6455Transport(socket: Duplex): ContainerExecBridgeTransport {
  const messageListeners: Array<(raw: string | Buffer) => void> = [];
  const closeListeners: Array<() => void> = [];
  let buffer = Buffer.alloc(0);
  let closed = false;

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

  socket.on('data', (chunk: Buffer) => {
    buffer = Buffer.concat([buffer, chunk]);
    while (buffer.length >= 2) {
      const b0 = buffer[0]!;
      const b1 = buffer[1]!;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let payloadLen = b1 & 0x7f;
      let offset = 2;

      if (payloadLen === 126) {
        if (buffer.length < 4) return;
        payloadLen = buffer.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (buffer.length < 10) return;
        const bigLen = buffer.readBigUInt64BE(2);
        if (bigLen > BigInt(MAX_WS_FRAME_BYTES)) {
          socket.end(encodeWsFrame(0x8, Buffer.from([0x03, 0xf1])));
          socket.destroy();
          notifyClose();
          return;
        }
        payloadLen = Number(bigLen);
        offset = 10;
      }

      if (payloadLen > MAX_WS_FRAME_BYTES) {
        socket.end(encodeWsFrame(0x8, Buffer.from([0x03, 0xf1])));
        socket.destroy();
        notifyClose();
        return;
      }

      const maskBytes = masked ? 4 : 0;
      if (buffer.length < offset + maskBytes + payloadLen) return;

      const maskKey = masked ? buffer.subarray(offset, offset + 4) : null;
      const rawPayload = Buffer.from(
        buffer.subarray(offset + maskBytes, offset + maskBytes + payloadLen),
      );
      buffer = buffer.subarray(offset + maskBytes + payloadLen);

      if (maskKey) {
        for (let i = 0; i < rawPayload.length; i += 1) {
          rawPayload[i] = rawPayload[i]! ^ maskKey[i % 4]!;
        }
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
      if (opcode === 0x1 || opcode === 0x2) {
        const text = rawPayload.toString('utf8');
        for (const listener of messageListeners) {
          listener(text);
        }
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
      const reasonBuf = Buffer.from(reason.slice(0, 100), 'utf8');
      const body = Buffer.alloc(2 + reasonBuf.length);
      body.writeUInt16BE(code, 0);
      reasonBuf.copy(body, 2);
      if (!socket.destroyed) {
        socket.end(encodeWsFrame(0x8, body));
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

@Injectable()
export class ContainerExecWsGateway implements OnApplicationBootstrap {
  private readonly logger = new Logger(ContainerExecWsGateway.name);

  constructor(
    private readonly execTerminal: ContainerExecTerminalService,
    private readonly poolService: ContainerHostPoolService,
    @Optional() private readonly httpAdapterHost?: HttpAdapterHost,
  ) {}

  onApplicationBootstrap(): void {
    const httpServer = this.httpAdapterHost?.httpAdapter?.getHttpServer?.() as Server | undefined;
    if (!httpServer || typeof httpServer.on !== 'function') {
      return;
    }
    httpServer.on('upgrade', (req: IncomingMessage, socket: Duplex) => {
      const url = req.url ?? '';
      if (!WS_PATH_REGEX.test(url)) return;
      void this.handleUpgrade(req, socket);
    });
  }

  async handleUpgrade(req: IncomingMessage, socket: Duplex): Promise<void> {
    const urlStr = req.url ?? '';
    const match = urlStr.match(WS_PATH_REGEX);
    if (!match) {
      socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    const instanceId = decodeURIComponent(match[1]!);
    const parsedUrl = new URL(urlStr, 'http://localhost');
    const token =
      parsedUrl.searchParams.get('token')?.trim() ||
      (typeof req.headers['sec-websocket-protocol'] === 'string'
        ? req.headers['sec-websocket-protocol'].split(',')[0]?.trim()
        : '');
    const wsKey = req.headers['sec-websocket-key'];
    if (!token || typeof wsKey !== 'string' || !wsKey.trim()) {
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    try {
      const decoded = this.execTerminal.inspectTokenUnconsumed(token);
      if (decoded.instanceId !== instanceId) {
        socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
        socket.destroy();
        return;
      }
      // Verify host exists before upgrading the socket.
      this.poolService.getDockerClientForHost(decoded.hostKey);
      const acceptKey = createHash('sha1')
        .update(`${wsKey.trim()}${WS_MAGIC_GUID}`)
        .digest('base64');

      socket.write(
        [
          'HTTP/1.1 101 Switching Protocols',
          'Upgrade: websocket',
          'Connection: Upgrade',
          `Sec-WebSocket-Accept: ${acceptKey}`,
          '',
          '',
        ].join('\r\n'),
      );

      const transport = createRfc6455Transport(socket);
      await this.execTerminal.openTerminalSession({
        token,
        expectedContext: {
          userId: decoded.userId,
          workspaceId: decoded.workspaceId,
          instanceId,
          containerId: decoded.containerId,
        },
        transport,
      });
    } catch (error) {
      this.logger.warn(
        `Container exec WebSocket upgrade rejected for instance ${instanceId}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      if (!socket.destroyed) {
        socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
        socket.destroy();
      }
    }
  }
}
