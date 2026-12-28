import {
  BadRequestException,
  Body,
  Controller,
  ForbiddenException,
  Get,
  Headers,
  HttpCode,
  HttpException,
  HttpStatus,
  Optional,
  Post,
  Query,
  Req,
  Res,
  UnauthorizedException,
} from '@nestjs/common';
import type { Request, Response } from 'express';

import { OidcJwtVerifier } from '../admin/oidc-jwt-verifier';
import { OidcPrincipalResolver } from '../admin/oidc-principal-resolver';
import { runInSystemCloudWorkspaceScope } from '../auth/cloud-workspace-scope';
import { PrismaService } from '../database/prisma.service';
import { createBootstrapIpMatcher, normalizeBootstrapIp } from './bootstrap-ip-matcher';
import { ContainerHostPoolPersistenceService } from './container-host-pool-persistence.service';
import {
  CONTAINER_PROXY_COOKIE_NAME,
  ContainerProxyAuthService,
  normalizeBareContainerUpstream,
  parseCookieHeader,
} from './container-proxy-auth.service';
import {
  HostBootstrapTokenError,
  HostBootstrapTokenService,
} from './host-bootstrap-token.service';
import {
  VNC_PROXY_COOKIE_NAME,
  VncProxyAuthService,
  parseAndValidateVncUpstream,
} from './vnc-proxy-auth.service';

export type ExchangeHostBootstrapTlsDto = {
  token: string;
  poolId: string;
  hostKey: string;
};

const RATE_LIMIT_WINDOW_MS = 60_000;
const RATE_LIMIT_MAX_FAILURES = 10;

function isPlatformUserActiveRecord(
  user: {
    status?: string | null;
    accountDeletedAt?: Date | string | null;
    accessBlockReasons?: string[] | null;
  } | null,
): boolean {
  if (!user) return false;
  if (user.accountDeletedAt) return false;
  if (user.status !== undefined && user.status !== 'active') return false;
  if (Array.isArray(user.accessBlockReasons) && user.accessBlockReasons.length > 0) return false;
  return true;
}

/**
 * Resolves the direct peer IP from the TCP socket. NEVER trusts client-forged X-Forwarded-For[0].
 * Only when the direct socket peer matches OPENSTACK_TRUSTED_PROXY_IPS (exact IPv4/IPv6 or strict
 * non-/0 IPv4 CIDR such as `172.18.0.0/16`) does it walk X-Forwarded-For from the RIGHT to find
 * the rightmost untrusted hop.
 */
export function resolveTrustedBootstrapSourceIp(
  req: Pick<Request, 'socket'> & { ip?: string },
  forwardedFor?: string,
  trustedProxyIpsEnv = process.env.OPENSTACK_TRUSTED_PROXY_IPS,
): string {
  const peerIp = normalizeBootstrapIp(req.socket?.remoteAddress || req.ip);
  const trustedMatcher = createBootstrapIpMatcher(trustedProxyIpsEnv);
  if (peerIp && trustedMatcher.matches(peerIp) && forwardedFor) {
    const hops = forwardedFor
      .split(',')
      .map((hop) => normalizeBootstrapIp(hop))
      .filter(Boolean);
    for (let i = hops.length - 1; i >= 0; i -= 1) {
      if (!trustedMatcher.matches(hops[i]!)) {
        return hops[i]!;
      }
    }
  }
  return peerIp;
}

@Controller('internal/openstack')
export class ContainerHostBootstrapController {
  private readonly failedAttemptsByIp = new Map<string, number[]>();

  constructor(
    private readonly bootstrapTokens: HostBootstrapTokenService,
    @Optional() private readonly proxyAuth?: ContainerProxyAuthService,
    @Optional() private readonly persistence?: ContainerHostPoolPersistenceService,
    @Optional() private readonly prisma?: PrismaService,
    @Optional() private readonly oidcJwtVerifier?: OidcJwtVerifier,
    @Optional() private readonly oidcPrincipalResolver?: OidcPrincipalResolver,
    @Optional() private readonly vncProxyAuth?: VncProxyAuthService,
  ) {}

  private checkRateLimit(sourceIp: string): void {
    const now = Date.now();
    const key = sourceIp || 'unknown';
    const history = (this.failedAttemptsByIp.get(key) ?? []).filter((ts) => now - ts < RATE_LIMIT_WINDOW_MS);
    if (history.length >= RATE_LIMIT_MAX_FAILURES) {
      this.failedAttemptsByIp.set(key, history);
      throw new HttpException('Too many failed bootstrap attempts from this IP.', HttpStatus.TOO_MANY_REQUESTS);
    }
    this.failedAttemptsByIp.set(key, history);
  }

  private recordFailure(sourceIp: string): void {
    const now = Date.now();
    const key = sourceIp || 'unknown';
    const history = (this.failedAttemptsByIp.get(key) ?? []).filter((ts) => now - ts < RATE_LIMIT_WINDOW_MS);
    history.push(now);
    this.failedAttemptsByIp.set(key, history);
  }

  /**
   * One-time TLS bootstrap exchange invoked by container-host cloud-init on first boot.
   * Blocked at Caddy from external access (`/api/internal/*` and `/internal/*` -> 403).
   * Authenticated by HMAC-signed single-use token + poolId + hostKey + direct socket sourceIp binding.
   */
  @Post('container-hosts/bootstrap-tls')
  @HttpCode(200)
  async exchangeBootstrapTls(
    @Body() body: ExchangeHostBootstrapTlsDto,
    @Req() req: Request,
    @Headers('x-forwarded-for') forwardedFor?: string,
  ) {
    const sourceIp = resolveTrustedBootstrapSourceIp(req, forwardedFor);
    this.checkRateLimit(sourceIp);

    if (!body?.token?.trim() || !body?.poolId?.trim() || !body?.hostKey?.trim()) {
      this.recordFailure(sourceIp);
      throw new BadRequestException('token, poolId, and hostKey are required.');
    }
    try {
      const bundle = await this.bootstrapTokens.consumeBootstrapTokenAsync(body.token.trim(), {
        poolId: body.poolId.trim(),
        hostKey: body.hostKey.trim(),
        sourceIp,
      });
      return {
        poolId: bundle.poolId,
        hostKey: bundle.hostKey,
        serverCertPem: bundle.serverCertPem,
        serverKeyPem: bundle.serverKeyPem,
      };
    } catch (error) {
      this.recordFailure(sourceIp);
      if (error instanceof HostBootstrapTokenError) {
        throw new UnauthorizedException({ code: error.code, message: error.message });
      }
      throw error;
    }
  }

  /**
   * Internal Caddy `forward_auth` verification endpoint for `/container-proxy/<instanceId>/*`.
   * Accepts either:
   * 1. Short-lived HttpOnly signed proxy cookie (`cr_cproxy`) issued via POST /admin/openstack/containers/:instanceId/proxy-session (browser-compatible for HTML/CSS/JS/WS subresources), OR
   * 2. Valid OIDC Bearer JWT in Authorization header.
   * Always returns bare `host:port` in `X-Container-Upstream` (no scheme) after live lease & owner verification.
   */
  @Get('containers/proxy-auth')
  async verifyContainerProxyAuth(
    @Headers('x-forwarded-uri') forwardedUri: string | undefined,
    @Headers('cookie') cookieHeader: string | undefined,
    @Headers('authorization') authorizationHeader: string | undefined,
    @Query('instanceId') queryInstanceId: string | undefined,
    @Res({ passthrough: true }) response: Response,
  ) {
    const match = forwardedUri?.match(/^\/container-proxy\/([A-Za-z0-9_.-]+)(?:\/|$)/);
    const instanceId = (queryInstanceId?.trim() || match?.[1] || '').trim();
    if (!instanceId) {
      throw new BadRequestException('Missing container instanceId for proxy authentication.');
    }
    if (!this.persistence) {
      throw new UnauthorizedException('Container proxy persistence service is unavailable.');
    }

    return runInSystemCloudWorkspaceScope(async () => {
      let userId: string | null = null;
      let workspaceId: string | null = null;
      let isAdmin = false;

      const cookies = parseCookieHeader(cookieHeader);
      const proxyCookieToken = cookies[CONTAINER_PROXY_COOKIE_NAME];
      if (proxyCookieToken && this.proxyAuth) {
        const verified = this.proxyAuth.verifyProxyCookieToken(proxyCookieToken, instanceId);
        if (verified) {
          userId = verified.userId;
          workspaceId = verified.workspaceId;
        }
      }

      if (!userId && authorizationHeader) {
        const bearer = /^Bearer\s+([^\s,]+)$/i.exec(authorizationHeader)?.[1];
        if (bearer && this.oidcJwtVerifier && this.oidcPrincipalResolver) {
          const claims = await this.oidcJwtVerifier.verifyAccessToken(bearer);
          const principal = await this.oidcPrincipalResolver.resolve({
            issuer: claims.issuer,
            subject: claims.subject,
          });
          userId = principal.id;
          workspaceId = principal.selectedCloudWorkspaceId ?? principal.cloudWorkspaceId ?? null;
          isAdmin = principal.role === 'admin' || principal.isPlatformManager === true;
        }
      }

      if (!userId) {
        throw new UnauthorizedException('Container proxy session cookie or Bearer token is required.');
      }

      if (this.prisma?.platformUser?.findUnique) {
        const user = await this.prisma.platformUser
          .findUnique({
            where: { id: userId },
            select: {
              id: true,
              role: true,
              isPlatformManager: true,
              status: true,
              accountDeletedAt: true,
              accessBlockReasons: true,
            },
          })
          .catch(() => null);
        if (!isPlatformUserActiveRecord(user)) {
          throw new ForbiddenException('当前账号已被禁用或不可用。');
        }
        if (user && (user.role === 'admin' || user.isPlatformManager === true)) {
          isAdmin = true;
        }
      }

      const lease = workspaceId
        ? await this.persistence!.findActiveLeaseByInstanceId(workspaceId, instanceId)
        : await this.persistence!.findActiveLeaseByInstanceIdAnyWorkspace(instanceId);
      if (!lease || lease.status === 'released') {
        throw new ForbiddenException('Active container lease not found.');
      }
      if (workspaceId && lease.cloudWorkspaceId !== workspaceId) {
        throw new ForbiddenException('Container lease workspace mismatch.');
      }
      if (!isAdmin && lease.ownerUserId !== userId) {
        throw new ForbiddenException('无权访问其他用户的容器代理。');
      }

      const external = lease.externalAccess as { mode?: string; upstreamUrl?: string } | undefined;
      if (external?.mode !== 'http_proxy' || !external.upstreamUrl) {
        throw new ForbiddenException('该容器实例未开启 HTTP 鉴权反代访问。');
      }

      let bareUpstream: string;
      try {
        bareUpstream = normalizeBareContainerUpstream(external.upstreamUrl);
      } catch {
        throw new ForbiddenException('容器代理上游地址无效。');
      }

      response.setHeader('X-Container-Upstream', bareUpstream);
      response.setHeader('X-Container-Owner-Id', lease.ownerUserId ?? '');
      return { authorized: true, instanceId: lease.instanceId, upstream: bareUpstream };
    });
  }

  /**
   * Internal Caddy `forward_auth` verification endpoint for `/vnc-proxy/*`.
   * Verifies the signed `cr_vproxy` HttpOnly cookie (or `vproxy_token` query param), cross-checks
   * against the workspace's configured `novncUpstreamUrl` (or env fallback), blocks SSRF/metadata/loopback
   * targets, and returns `X-Vnc-Upstream` (`host:port`) + `X-Vnc-Upstream-Scheme` (`http` | `https`).
   *
   * When no signed token is present and static `OPENSTACK_NOVNC_UPSTREAM` is configured (and
   * `OPENSTACK_VNC_PROXY_REQUIRE_AUTH` is not `true`), returns 200 without `X-Vnc-Upstream` so Caddy
   * falls back seamlessly to static single-cluster / lab proxying.
   */
  @Get('vnc-proxy-auth')
  async verifyVncProxyAuth(
    @Headers('x-forwarded-uri') forwardedUri: string | undefined,
    @Headers('cookie') cookieHeader: string | undefined,
    @Query('vproxy_token') queryToken: string | undefined,
    @Res({ passthrough: true }) response: Response,
  ) {
    const cookies = parseCookieHeader(cookieHeader);
    let token = cookies[VNC_PROXY_COOKIE_NAME]?.trim() || queryToken?.trim() || '';
    if (!token && forwardedUri) {
      const qIdx = forwardedUri.indexOf('?');
      if (qIdx >= 0) {
        const params = new URLSearchParams(forwardedUri.slice(qIdx + 1));
        token = params.get('vproxy_token')?.trim() || '';
      }
    }

    if (!token) {
      const staticFallback = process.env.OPENSTACK_NOVNC_UPSTREAM?.trim();
      const requireAuth = process.env.OPENSTACK_VNC_PROXY_REQUIRE_AUTH === 'true';
      if (staticFallback && !requireAuth) {
        return { authorized: true, mode: 'static_fallback' };
      }
      throw new UnauthorizedException('noVNC 代理会话凭证缺失，请从平台重新打开控制台。');
    }

    const authSvc = this.vncProxyAuth ?? new VncProxyAuthService(this.prisma);
    const verified = authSvc.verifyVncProxyToken(token);
    if (!verified) {
      throw new UnauthorizedException('noVNC 代理会话凭证无效或已过期。');
    }

    if (this.prisma?.platformUser?.findUnique) {
      const user = await runInSystemCloudWorkspaceScope(() =>
        this.prisma!.platformUser.findUnique({
          where: { id: verified.userId },
          select: {
            id: true,
            status: true,
            accountDeletedAt: true,
            accessBlockReasons: true,
          },
        }),
      ).catch(() => null);
      if (!isPlatformUserActiveRecord(user)) {
        throw new ForbiddenException('当前账号已被禁用或不可用。');
      }
    }

    const allowed = await authSvc.resolveWorkspaceNoVncUpstream(
      verified.workspaceId,
      verified.cloudAccountContextId,
    );
    if (!allowed) {
      throw new ForbiddenException('当前工作空间未配置有效的 noVNC 上游白名单或工作空间已不可用。');
    }

    let allowedParsed;
    try {
      allowedParsed = parseAndValidateVncUpstream(allowed.upstreamUrl, {
        allowHostDockerInternal: !allowed.fromWorkspaceConfig,
      });
    } catch {
      throw new ForbiddenException('当前工作空间配置的 noVNC 上游地址未通过安全校验。');
    }
    if (allowedParsed.normalizedUrl !== verified.upstreamUrl) {
      throw new ForbiddenException('noVNC 代理上游地址与工作空间白名单不一致。');
    }

    const allowHostDockerInternal = !allowed.fromWorkspaceConfig;
    let validated;
    try {
      validated = parseAndValidateVncUpstream(allowedParsed.normalizedUrl, { allowHostDockerInternal });
    } catch {
      throw new ForbiddenException('noVNC 代理上游地址命中安全策略拦截。');
    }

    response.setHeader('X-Vnc-Upstream', validated.hostPort);
    response.setHeader('X-Vnc-Upstream-Scheme', validated.scheme);
    return {
      authorized: true,
      workspaceId: verified.workspaceId,
      upstream: validated.hostPort,
      scheme: validated.scheme,
    };
  }
}
