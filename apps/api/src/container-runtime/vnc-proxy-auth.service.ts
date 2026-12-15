import { createHmac, timingSafeEqual } from 'node:crypto';
import { Injectable, Optional } from '@nestjs/common';
import type { Response } from 'express';

import {
  isForbiddenRemoteEndpointHost,
  type OpenStackProviderConfig,
} from '../admin/openstack-types';
import {
  getCurrentCloudWorkspaceScope,
  runInSystemCloudWorkspaceScope,
} from '../auth/cloud-workspace-scope';
import { PrismaService } from '../database/prisma.service';
import { deriveContainerRuntimeSubkey } from './container-secret-kdf';

export const VNC_PROXY_COOKIE_NAME = 'cr_vproxy';
const VNC_TOKEN_PREFIX = 'vproxy-v1';
const DEFAULT_VNC_COOKIE_TTL_SECONDS = 3600;
const MAX_VNC_COOKIE_TTL_SECONDS = 7200;

export interface ParsedVncUpstream {
  scheme: 'http' | 'https';
  hostPort: string;
  normalizedUrl: string;
}

export interface VncProxyTokenPayload {
  v: 1;
  userId: string;
  workspaceId: string;
  upstreamUrl: string;
  scheme: 'http' | 'https';
  hostPort: string;
  iat: number;
  exp: number;
}

/**
 * Validates and normalizes an OpenStack nova-novncproxy upstream URL (`http://` or `https://`).
 * Rejects cloud metadata endpoints, loopback/unspecified addresses, embedded credentials, paths,
 * query/hash fragments, and Docker internal container short names to prevent SSRF.
 */
export function parseAndValidateVncUpstream(
  rawUpstream: string,
  options?: { allowHostDockerInternal?: boolean },
): ParsedVncUpstream {
  const trimmed = (rawUpstream ?? '').trim();
  if (!trimmed || /[\r\n\t\s]/.test(trimmed)) {
    throw new Error('noVNC 代理上游地址为空或包含非法空白字符。');
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed.includes('://') ? trimmed : `http://${trimmed}`);
  } catch {
    throw new Error('noVNC 代理上游地址格式无效。');
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('noVNC 代理上游地址仅支持 http:// 或 https:// 协议。');
  }
  if (parsed.username || parsed.password) {
    throw new Error('noVNC 代理上游地址不允许包含内嵌凭据。');
  }
  if ((parsed.pathname && parsed.pathname !== '/') || parsed.search || parsed.hash) {
    throw new Error('noVNC 代理上游地址不允许包含路径、查询参数或锚点。');
  }

  const hostname = parsed.hostname.trim().toLowerCase().replace(/^\[|\]$/g, '');
  const isHostDockerInternal = hostname === 'host.docker.internal';
  if (!isHostDockerInternal && isForbiddenRemoteEndpointHost(hostname)) {
    throw new Error('noVNC 代理上游地址命中 SSRF 防护拦截（禁止回环、云元数据或容器内部短名）。');
  }
  if (isHostDockerInternal && !options?.allowHostDockerInternal) {
    throw new Error('noVNC 代理上游地址不允许直接配置 host.docker.internal。');
  }

  const scheme: 'http' | 'https' = parsed.protocol === 'https:' ? 'https' : 'http';
  const port = parsed.port ? Number(parsed.port) : scheme === 'https' ? 443 : 80;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('noVNC 代理上游端口无效（须为 1-65535 的整数）。');
  }

  const formattedHost = hostname.includes(':') ? `[${hostname}]` : hostname;
  const hostPort = `${formattedHost}:${port}`;
  return {
    scheme,
    hostPort,
    normalizedUrl: `${scheme}://${hostPort}`,
  };
}

@Injectable()
export class VncProxyAuthService {
  private readonly secretKey: Buffer;

  constructor(
    @Optional() private readonly prisma?: PrismaService,
    @Optional() secretOverride?: string,
  ) {
    const hex =
      secretOverride?.trim() ||
      deriveContainerRuntimeSubkey('vnc_proxy_cookie', {
        explicitEnvVar: 'OPENSTACK_VNC_PROXY_SECRET',
      });
    this.secretKey = Buffer.from(hex, 'utf8');
  }

  issueVncProxyToken(input: {
    userId: string;
    workspaceId: string;
    upstreamUrl: string;
    ttlSeconds?: number;
    allowHostDockerInternal?: boolean;
    now?: Date;
  }): {
    token: string;
    expiresAt: string;
    ttlSeconds: number;
    scheme: 'http' | 'https';
    hostPort: string;
  } {
    const userId = input.userId?.trim();
    const workspaceId = input.workspaceId?.trim();
    if (!userId || !workspaceId) {
      throw new Error('userId and workspaceId are required to issue a noVNC proxy token.');
    }
    const parsed = parseAndValidateVncUpstream(input.upstreamUrl, {
      allowHostDockerInternal: input.allowHostDockerInternal,
    });
    const ttlSeconds = Math.min(
      MAX_VNC_COOKIE_TTL_SECONDS,
      Math.max(60, Math.trunc(input.ttlSeconds ?? DEFAULT_VNC_COOKIE_TTL_SECONDS)),
    );
    const nowSec = Math.floor((input.now ?? new Date()).getTime() / 1000);
    const payload: VncProxyTokenPayload = {
      v: 1,
      userId,
      workspaceId,
      upstreamUrl: parsed.normalizedUrl,
      scheme: parsed.scheme,
      hostPort: parsed.hostPort,
      iat: nowSec,
      exp: nowSec + ttlSeconds,
    };
    const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
    const sig = createHmac('sha256', this.secretKey)
      .update(`${VNC_TOKEN_PREFIX}.${encoded}`)
      .digest('base64url');
    return {
      token: `${VNC_TOKEN_PREFIX}.${encoded}.${sig}`,
      expiresAt: new Date(payload.exp * 1000).toISOString(),
      ttlSeconds,
      scheme: parsed.scheme,
      hostPort: parsed.hostPort,
    };
  }

  verifyVncProxyToken(token: string, now = new Date()): VncProxyTokenPayload | null {
    const parts = (token ?? '').trim().split('.');
    if (parts.length !== 3 || parts[0] !== VNC_TOKEN_PREFIX || !parts[1] || !parts[2]) {
      return null;
    }
    const expectedSig = createHmac('sha256', this.secretKey)
      .update(`${VNC_TOKEN_PREFIX}.${parts[1]}`)
      .digest();
    const providedSig = Buffer.from(parts[2], 'base64url');
    if (providedSig.length !== expectedSig.length || !timingSafeEqual(expectedSig, providedSig)) {
      return null;
    }
    try {
      const payload = JSON.parse(
        Buffer.from(parts[1], 'base64url').toString('utf8'),
      ) as Partial<VncProxyTokenPayload>;
      const nowSec = Math.floor(now.getTime() / 1000);
      if (
        payload.v !== 1 ||
        typeof payload.userId !== 'string' ||
        !payload.userId ||
        typeof payload.workspaceId !== 'string' ||
        !payload.workspaceId ||
        typeof payload.upstreamUrl !== 'string' ||
        !payload.upstreamUrl ||
        (payload.scheme !== 'http' && payload.scheme !== 'https') ||
        typeof payload.hostPort !== 'string' ||
        !payload.hostPort ||
        typeof payload.exp !== 'number' ||
        payload.exp < nowSec
      ) {
        return null;
      }
      return payload as VncProxyTokenPayload;
    } catch {
      return null;
    }
  }

  async resolveWorkspaceNoVncUpstream(
    workspaceId: string,
    cloudAccountContextId?: string | null,
  ): Promise<{ upstreamUrl: string; fromWorkspaceConfig: boolean } | null> {
    let configuredUpstream: string | undefined;
    if (this.prisma && workspaceId.trim()) {
      configuredUpstream = await runInSystemCloudWorkspaceScope(async () => {
        if (cloudAccountContextId?.trim() && typeof this.prisma!.cloudAccountContext?.findUnique === 'function') {
          const ctx = await this.prisma!.cloudAccountContext.findUnique({
            where: { id: cloudAccountContextId.trim() },
            select: { provider: true, cloudWorkspaceId: true, providerConfig: true },
          });
          if (ctx?.provider === 'openstack' && ctx.cloudWorkspaceId === workspaceId.trim()) {
            const cfg = ctx.providerConfig as OpenStackProviderConfig | null;
            if (cfg?.novncUpstreamUrl?.trim()) return cfg.novncUpstreamUrl.trim();
          }
        }
        if (typeof this.prisma!.cloudWorkspace?.findUnique === 'function') {
          const ws = await this.prisma!.cloudWorkspace.findUnique({
            where: { id: workspaceId.trim() },
            select: { activeCloudAccountContextId: true, provider: true },
          });
          if (ws?.provider === 'openstack' && ws.activeCloudAccountContextId && typeof this.prisma!.cloudAccountContext?.findUnique === 'function') {
            const ctx = await this.prisma!.cloudAccountContext.findUnique({
              where: { id: ws.activeCloudAccountContextId },
              select: { providerConfig: true },
            });
            const cfg = ctx?.providerConfig as OpenStackProviderConfig | null;
            if (cfg?.novncUpstreamUrl?.trim()) return cfg.novncUpstreamUrl.trim();
          }
        }
        if (typeof this.prisma!.cloudAccountContext?.findFirst === 'function') {
          const ctx = await this.prisma!.cloudAccountContext.findFirst({
            where: { cloudWorkspaceId: workspaceId.trim(), provider: 'openstack', status: 'ready' },
            orderBy: [{ isActive: 'desc' }, { updatedAt: 'desc' }],
            select: { providerConfig: true },
          });
          const cfg = ctx?.providerConfig as OpenStackProviderConfig | null;
          if (cfg?.novncUpstreamUrl?.trim()) return cfg.novncUpstreamUrl.trim();
        }
        return undefined;
      }).catch(() => undefined);
    }

    if (configuredUpstream) {
      return { upstreamUrl: configuredUpstream, fromWorkspaceConfig: true };
    }

    const envFallback = process.env.OPENSTACK_NOVNC_UPSTREAM?.trim();
    if (envFallback) {
      return { upstreamUrl: envFallback, fromWorkspaceConfig: false };
    }
    return null;
  }

  setVncProxyCookie(
    response: Response | undefined,
    token: string,
    ttlSeconds: number,
    forwardedProto?: string,
  ): void {
    if (!response || typeof response.setHeader !== 'function') return;
    const isHttps = (forwardedProto ?? 'https').toLowerCase() !== 'http';
    const cookieValue = [
      `${VNC_PROXY_COOKIE_NAME}=${token}`,
      'HttpOnly',
      'SameSite=Lax',
      'Path=/vnc-proxy',
      `Max-Age=${ttlSeconds}`,
      ...(isHttps ? ['Secure'] : []),
    ].join('; ');
    const existing =
      typeof response.getHeader === 'function' ? response.getHeader('Set-Cookie') : undefined;
    if (Array.isArray(existing)) {
      response.setHeader('Set-Cookie', [...existing, cookieValue]);
    } else if (typeof existing === 'string' && existing) {
      response.setHeader('Set-Cookie', [existing, cookieValue]);
    } else {
      response.setHeader('Set-Cookie', cookieValue);
    }
  }

  async issueCookieForOpenVnc(
    response: Response | undefined,
    input: {
      userId: string;
      workspaceId?: string | null;
      cloudAccountContextId?: string | null;
      forwardedProto?: string;
      vncUrl?: string | null;
    },
  ): Promise<void> {
    if (!response) return;
    const vncUrl = input.vncUrl?.trim() ?? '';
    if (vncUrl && !vncUrl.includes('/vnc-proxy')) {
      return;
    }
    const scope = getCurrentCloudWorkspaceScope();
    const workspaceId =
      input.workspaceId?.trim() ||
      (scope && !('system' in scope) ? scope.cloudWorkspaceId : '');
    if (!workspaceId) return;

    const resolved = await this.resolveWorkspaceNoVncUpstream(
      workspaceId,
      input.cloudAccountContextId,
    );
    if (!resolved) return;

    try {
      const issued = this.issueVncProxyToken({
        userId: input.userId,
        workspaceId,
        upstreamUrl: resolved.upstreamUrl,
        allowHostDockerInternal: !resolved.fromWorkspaceConfig,
      });
      this.setVncProxyCookie(response, issued.token, issued.ttlSeconds, input.forwardedProto);
    } catch {
      // Best-effort cookie issuance; invalid upstream will be caught at forward_auth if invoked.
    }
  }
}
