import { createHmac, timingSafeEqual } from 'node:crypto';
import { isIP } from 'node:net';
import { Injectable, Optional } from '@nestjs/common';

import { deriveContainerRuntimeSubkey } from './container-secret-kdf';

export const CONTAINER_PROXY_COOKIE_NAME = 'cr_cproxy';
const COOKIE_TOKEN_PREFIX = 'cproxy-v1';
const DEFAULT_PROXY_COOKIE_TTL_SECONDS = 900;
const MAX_PROXY_COOKIE_TTL_SECONDS = 3600;

export interface ContainerProxyCookiePayload {
  v: 1;
  userId: string;
  workspaceId: string;
  instanceId: string;
  nodeKey?: string;
  iat: number;
  exp: number;
}

/**
 * Normalizes and validates an internal container upstream target strictly into bare `host:port`
 * (no scheme, no path, no userinfo) for Caddy `reverse_proxy {http.request.header.X-Container-Upstream}`.
 */
export function normalizeBareContainerUpstream(rawUpstream: string): string {
  const trimmed = (rawUpstream ?? '').trim();
  if (!trimmed) {
    throw new Error('Empty container upstream target.');
  }
  let host: string;
  let portStr: string;
  if (/^https?:\/\//i.test(trimmed)) {
    const parsed = new URL(trimmed);
    if (parsed.username || parsed.password || (parsed.pathname && parsed.pathname !== '/') || parsed.search || parsed.hash) {
      throw new Error('Container upstream URL must not contain credentials, path, or query.');
    }
    host = parsed.hostname;
    portStr = parsed.port;
  } else {
    const match = /^([0-9.]+):(\d{1,5})$/.exec(trimmed);
    if (!match) {
      throw new Error('Container upstream must be an IPv4 host:port address.');
    }
    host = match[1]!;
    portStr = match[2]!;
  }

  if (isIP(host) !== 4) {
    throw new Error('Container upstream host must be a valid IPv4 address.');
  }
  const port = Number(portStr);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('Container upstream port must be an integer between 1 and 65535.');
  }
  // Reject link-local cloud metadata IP 169.254.x.x and loopback 127.x.x.x / 0.x.x.x.
  const firstOctet = Number(host.split('.')[0]);
  const secondOctet = Number(host.split('.')[1]);
  if (firstOctet === 0 || firstOctet === 127 || (firstOctet === 169 && secondOctet === 254)) {
    throw new Error('Container upstream IP targets a blocked address range.');
  }
  return `${host}:${port}`;
}

export function parseCookieHeader(cookieHeader: string | undefined): Record<string, string> {
  const result: Record<string, string> = {};
  if (!cookieHeader) return result;
  for (const part of cookieHeader.split(';')) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const key = part.slice(0, eq).trim();
    const val = part.slice(eq + 1).trim();
    if (key) result[key] = val;
  }
  return result;
}

@Injectable()
export class ContainerProxyAuthService {
  private readonly secretKey: Buffer;

  constructor(@Optional() secretOverride?: string) {
    const hex =
      secretOverride?.trim() ||
      deriveContainerRuntimeSubkey('container_proxy_cookie', {
        explicitEnvVar: 'OPENSTACK_CONTAINER_PROXY_SECRET',
      });
    this.secretKey = Buffer.from(hex, 'utf8');
  }

  issueProxyCookieToken(input: {
    userId: string;
    workspaceId: string;
    instanceId: string;
    nodeKey?: string;
    ttlSeconds?: number;
    now?: Date;
  }): { token: string; expiresAt: string; ttlSeconds: number } {
    const ttlSeconds = Math.min(
      MAX_PROXY_COOKIE_TTL_SECONDS,
      Math.max(1, Math.trunc(input.ttlSeconds ?? DEFAULT_PROXY_COOKIE_TTL_SECONDS)),
    );
    const nowSec = Math.floor((input.now ?? new Date()).getTime() / 1000);
    const nodeKey = input.nodeKey?.trim() || undefined;
    const payload: ContainerProxyCookiePayload = {
      v: 1,
      userId: input.userId.trim(),
      workspaceId: input.workspaceId.trim(),
      instanceId: input.instanceId.trim(),
      ...(nodeKey ? { nodeKey } : {}),
      iat: nowSec,
      exp: nowSec + ttlSeconds,
    };
    const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
    const sig = createHmac('sha256', this.secretKey)
      .update(`${COOKIE_TOKEN_PREFIX}.${encoded}`)
      .digest('base64url');
    return {
      token: `${COOKIE_TOKEN_PREFIX}.${encoded}.${sig}`,
      expiresAt: new Date(payload.exp * 1000).toISOString(),
      ttlSeconds,
    };
  }

  verifyProxyCookieToken(
    token: string,
    expectedInstanceId: string,
    now = new Date(),
  ): ContainerProxyCookiePayload | null {
    const parts = (token ?? '').trim().split('.');
    if (parts.length !== 3 || parts[0] !== COOKIE_TOKEN_PREFIX || !parts[1] || !parts[2]) {
      return null;
    }
    const expectedSig = createHmac('sha256', this.secretKey)
      .update(`${COOKIE_TOKEN_PREFIX}.${parts[1]}`)
      .digest();
    const providedSig = Buffer.from(parts[2], 'base64url');
    if (providedSig.length !== expectedSig.length || !timingSafeEqual(expectedSig, providedSig)) {
      return null;
    }
    try {
      const payload = JSON.parse(
        Buffer.from(parts[1], 'base64url').toString('utf8'),
      ) as Partial<ContainerProxyCookiePayload>;
      const nowSec = Math.floor(now.getTime() / 1000);
      if (
        payload.v !== 1 ||
        typeof payload.userId !== 'string' ||
        !payload.userId ||
        typeof payload.workspaceId !== 'string' ||
        !payload.workspaceId ||
        payload.instanceId !== expectedInstanceId ||
        (payload.nodeKey !== undefined && (typeof payload.nodeKey !== 'string' || !payload.nodeKey.trim())) ||
        typeof payload.exp !== 'number' ||
        payload.exp < nowSec
      ) {
        return null;
      }
      return payload as ContainerProxyCookiePayload;
    } catch {
      return null;
    }
  }
}
