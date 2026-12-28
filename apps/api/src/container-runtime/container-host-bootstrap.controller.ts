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
import { accountAccessInclude, accountAccessIssue } from '@aliyun-cyber-range/database/account-lifecycle';
import type { Request, Response } from 'express';

import { OidcJwtVerifier } from '../admin/oidc-jwt-verifier';
import { OidcPrincipalResolver } from '../admin/oidc-principal-resolver';
import { runInSystemCloudWorkspaceScope } from '../auth/cloud-workspace-scope';
import { usesKeycloakRoles } from '../auth/keycloak-identity.service';
import { platformRbacMode } from '../authorization/permission-catalog';
import { isPlatformAdmin } from '../authorization/platform-access';
import { PlatformAccessService } from '../authorization/platform-access.service';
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
    lifecycleType?: string | null;
    cloudWorkspaceId?: string | null;
    classEnrollments?: unknown;
  } | null,
): boolean {
  if (!user) return false;
  if (user.accountDeletedAt) return false;
  if (user.status !== undefined && user.status !== 'active') return false;
  if (Array.isArray(user.accessBlockReasons) && user.accessBlockReasons.length > 0) return false;
  if (user.lifecycleType !== undefined && user.lifecycleType !== null) {
    const issue = accountAccessIssue(user as Parameters<typeof accountAccessIssue>[0]);
    if (issue) return false;
  }
  return true;
}

async function resolveEffectivePlatformAdmin(
  user: { id: string; role?: 'admin' | 'user' | string; isPlatformManager?: boolean },
  platformAccess?: PlatformAccessService,
  prisma?: PrismaService,
): Promise<boolean> {
  const mode = platformRbacMode();
  const legacyAdmin = user.role === 'admin' || user.isPlatformManager === true;
  if (mode === 'off') {
    return legacyAdmin;
  }
  if (platformAccess) {
    return platformAccess.platformAdmin({
      id: user.id,
      role: user.role === 'admin' ? 'admin' : 'user',
      isPlatformManager: user.isPlatformManager === true,
    });
  }
  if (mode === 'enforce') {
    if (typeof prisma?.userRoleAssignment?.findMany === 'function') {
      const [rows, overrides] = await Promise.all([
        prisma.userRoleAssignment.findMany({
          where: { userId: user.id },
          include: { role: { include: { permissions: true } }, user: { select: { status: true } } },
        }),
        typeof prisma.userPermissionOverride?.findMany === 'function'
          ? prisma.userPermissionOverride.findMany({
              where: { userId: user.id },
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
      return isPlatformAdmin(grants, user.id, false, 'enforce');
    }
    return false;
  }
  return legacyAdmin;
}

async function assertLiveInstanceAndAttemptAccess(
  prisma: PrismaService | undefined,
  instanceId: string | undefined,
  isAdmin: boolean,
): Promise<{ instanceMode?: string | null; teachingAttemptId?: string | null } | null> {
  if (!instanceId?.trim() || typeof prisma?.rangeInstance?.findUnique !== 'function') {
    return null;
  }
  const row = await prisma.rangeInstance
    .findUnique({
      where: { id: instanceId.trim() },
      select: {
        id: true,
        status: true,
        instanceMode: true,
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
  if (!row) return null;
  const now = Date.now();
  if (row.status && ['destroyed', 'pending_destroy', 'destroying', 'create_failed'].includes(row.status)) {
    throw new ForbiddenException('环境已回收或不可用。');
  }
  if (row.expiresAt && row.expiresAt.getTime() <= now) {
    throw new ForbiddenException('环境已超过使用期限。');
  }
  if (row.teachingAttemptId && !isAdmin) {
    const attempt = row.teachingAttempt;
    if (
      !attempt ||
      attempt.state !== 'in_progress' ||
      attempt.environmentCloseRequestedAt !== null ||
      attempt.participant?.revokedAt !== null ||
      attempt.participant?.task?.class?.deletedAt
    ) {
      throw new ForbiddenException('当前作答已结束或无有效访问资格。');
    }
    const deadline = Math.min(
      attempt.deadline?.getTime() ?? Infinity,
      attempt.participant?.task?.closesAt?.getTime() ?? Infinity,
      attempt.participant?.task?.class?.expiresAt?.getTime() ?? Infinity,
    );
    if (deadline <= now) {
      throw new ForbiddenException('当前作答已超过截止时间。');
    }
  }
  return {
    instanceMode: row.instanceMode ?? null,
    teachingAttemptId: row.teachingAttemptId ?? null,
  };
}

function leaseMatchesNodeKey(
  lease: { externalAccess?: Record<string, unknown>; deploymentDetails?: Record<string, unknown> },
  nodeKey: string,
): boolean {
  const details = lease.deploymentDetails ?? {};
  const nodeMap =
    details.nodeExternalAccess &&
    typeof details.nodeExternalAccess === 'object' &&
    !Array.isArray(details.nodeExternalAccess)
      ? (details.nodeExternalAccess as Record<string, unknown>)
      : undefined;
  if (nodeMap && Object.prototype.hasOwnProperty.call(nodeMap, nodeKey)) {
    return true;
  }
  for (const listKey of ['deployments', 'containers'] as const) {
    const list = details[listKey];
    if (
      Array.isArray(list) &&
      list.some((item) => item && typeof item === 'object' && (item as { nodeKey?: unknown }).nodeKey === nodeKey)
    ) {
      return true;
    }
  }
  if (typeof details.nodeKey === 'string' && details.nodeKey.trim() === nodeKey) {
    return true;
  }
  const top = lease.externalAccess as { nodeKey?: unknown } | undefined;
  if (typeof top?.nodeKey === 'string' && top.nodeKey.trim() === nodeKey) {
    return true;
  }
  return false;
}

function resolveLeaseExternalHttpProxy(
  lease: { leaseKind?: string; externalAccess?: Record<string, unknown>; deploymentDetails?: Record<string, unknown> },
  requestedNodeKey?: string,
): { mode?: string; upstreamUrl?: string; nodeKey?: string } | undefined {
  const details = lease.deploymentDetails ?? {};
  const top = lease.externalAccess as { mode?: string; upstreamUrl?: string; nodeKey?: string } | undefined;
  const trimmedNodeKey = requestedNodeKey?.trim();
  if (trimmedNodeKey) {
    const nodeMap =
      details.nodeExternalAccess && typeof details.nodeExternalAccess === 'object' && !Array.isArray(details.nodeExternalAccess)
        ? (details.nodeExternalAccess as Record<string, { mode?: string; upstreamUrl?: string; nodeKey?: string }>)
        : undefined;
    if (nodeMap?.[trimmedNodeKey]?.mode === 'http_proxy' && nodeMap[trimmedNodeKey]?.upstreamUrl) {
      return { ...nodeMap[trimmedNodeKey], nodeKey: trimmedNodeKey };
    }
    for (const listKey of ['deployments', 'containers'] as const) {
      const list = Array.isArray(details[listKey])
        ? (details[listKey] as Array<{
            nodeKey?: string;
            externalAccess?: { mode?: string; upstreamUrl?: string; nodeKey?: string };
          }>)
        : [];
      const depMatch = list.find((d) => d?.nodeKey === trimmedNodeKey)?.externalAccess;
      if (depMatch?.mode === 'http_proxy' && depMatch.upstreamUrl) {
        return { ...depMatch, nodeKey: trimmedNodeKey };
      }
    }
    const topNodeKey = typeof top?.nodeKey === 'string' && top.nodeKey.trim() ? top.nodeKey.trim() : undefined;
    const detailsNodeKey =
      typeof details.nodeKey === 'string' && details.nodeKey.trim() ? details.nodeKey.trim() : undefined;
    const deploymentKeys = new Set<string>();
    for (const listKey of ['deployments', 'containers'] as const) {
      const list = Array.isArray(details[listKey])
        ? (details[listKey] as Array<{ nodeKey?: string }>)
        : [];
      for (const item of list) {
        if (typeof item?.nodeKey === 'string' && item.nodeKey.trim()) {
          deploymentKeys.add(item.nodeKey.trim());
        }
      }
    }
    const hasNodeExternalMap = Boolean(nodeMap && Object.keys(nodeMap).length > 0);
    const isSoleUnambiguousNode =
      !topNodeKey &&
      !hasNodeExternalMap &&
      ((lease.leaseKind !== 'range_hybrid' && detailsNodeKey === trimmedNodeKey) ||
        (deploymentKeys.size === 1 && deploymentKeys.has(trimmedNodeKey)));
    if (
      top?.mode === 'http_proxy' &&
      top.upstreamUrl &&
      (topNodeKey === trimmedNodeKey || isSoleUnambiguousNode)
    ) {
      return { ...top, nodeKey: trimmedNodeKey };
    }
    return undefined;
  }
  return top;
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
    @Optional() private readonly platformAccess?: PlatformAccessService,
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
    @Query('nodeKey') queryNodeKey?: string,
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
      let cookieNodeKey: string | undefined;
      let authenticatedViaCookie = false;
      let isAdmin = false;

      const cookies = parseCookieHeader(cookieHeader);
      const proxyCookieToken = cookies[CONTAINER_PROXY_COOKIE_NAME];
      if (proxyCookieToken && this.proxyAuth) {
        const verified = this.proxyAuth.verifyProxyCookieToken(proxyCookieToken, instanceId);
        if (verified) {
          userId = verified.userId;
          workspaceId = verified.workspaceId;
          cookieNodeKey = verified.nodeKey;
          authenticatedViaCookie = true;
        }
      }

      if (!userId && authorizationHeader) {
        const bearer = /^Bearer\s+([^\s,]+)$/i.exec(authorizationHeader)?.[1];
        if (bearer && this.oidcJwtVerifier && this.oidcPrincipalResolver) {
          const claims = await this.oidcJwtVerifier.verifyAccessToken(bearer);
          if (
            usesKeycloakRoles() &&
            (claims.authorizedParty !== (process.env.OIDC_UNIFIED_CLIENT_ID?.trim() || 'cyber-range') ||
              (claims as { scopes?: string[] }).scopes?.includes('mcp-access'))
          ) {
            throw new UnauthorizedException('Invalid web client');
          }
          const principal = await this.oidcPrincipalResolver.resolve(
            {
              issuer: claims.issuer,
              subject: claims.subject,
            },
            bearer,
          );
          userId = principal.id;
          workspaceId = principal.selectedCloudWorkspaceId ?? principal.cloudWorkspaceId ?? null;
          isAdmin = await resolveEffectivePlatformAdmin(principal, this.platformAccess, this.prisma);
        }
      }

      if (!userId) {
        throw new UnauthorizedException('Container proxy session cookie or Bearer token is required.');
      }

      if (this.prisma?.platformUser?.findUnique) {
        const user = await this.prisma.platformUser
          .findUnique({
            where: { id: userId },
            include: accountAccessInclude,
          })
          .catch(() => null);
        if (!isPlatformUserActiveRecord(user)) {
          throw new ForbiddenException('当前账号已被禁用或不可用。');
        }
        isAdmin = await resolveEffectivePlatformAdmin(user!, this.platformAccess, this.prisma);
        if (!workspaceId && !isAdmin && user?.cloudWorkspaceId) {
          workspaceId = user.cloudWorkspaceId;
        }
      }

      if (!workspaceId && !isAdmin) {
        throw new ForbiddenException('Container lease workspace is required.');
      }

      const instanceRow = await assertLiveInstanceAndAttemptAccess(this.prisma, instanceId, isAdmin);
      const isNonAdminTeachingRange = Boolean(
        !isAdmin && instanceRow?.teachingAttemptId && instanceRow?.instanceMode === 'range',
      );
      if (isNonAdminTeachingRange) {
        if (!authenticatedViaCookie || !cookieNodeKey?.trim()) {
          throw new ForbiddenException('教学编排环境容器访问必须通过学员门户签发的代理会话 Cookie。');
        }
      }

      const effectiveNodeKey = isNonAdminTeachingRange
        ? cookieNodeKey?.trim()
        : (cookieNodeKey?.trim() || queryNodeKey?.trim() || undefined);

      const selectLeaseFromList = <
        T extends {
          instanceId: string;
          status: string;
          leaseKind?: string;
          externalAccess?: Record<string, unknown>;
          deploymentDetails?: Record<string, unknown>;
        },
      >(
        candidates: T[],
      ): T | null => {
        const active = candidates.filter((c) => c.instanceId === instanceId && c.status !== 'released');
        if (active.length === 0) return null;
        if (effectiveNodeKey) {
          return (
            active.find((c) => {
              const ext = resolveLeaseExternalHttpProxy(c, effectiveNodeKey);
              return ext?.mode === 'http_proxy' && Boolean(ext.upstreamUrl);
            }) ??
            active.find((c) => leaseMatchesNodeKey(c, effectiveNodeKey)) ??
            active[0]!
          );
        }
        return (
          active.find((c) => {
            const ext = resolveLeaseExternalHttpProxy(c);
            return ext?.mode === 'http_proxy' && Boolean(ext.upstreamUrl);
          }) ?? active[0]!
        );
      };

      let lease = null;
      if (workspaceId) {
        if (typeof this.persistence!.listLeases === 'function') {
          const allLeases = await this.persistence!
            .listLeases(workspaceId, { includeReleased: false })
            .catch(() => []);
          lease = selectLeaseFromList(allLeases);
        }
        if (!lease) {
          lease = await this.persistence!.findActiveLeaseByInstanceId(workspaceId, instanceId);
        }
      } else {
        const firstLease = await this.persistence!.findActiveLeaseByInstanceIdAnyWorkspace(instanceId);
        lease = firstLease;
        if (firstLease && typeof this.persistence!.listLeases === 'function') {
          const allLeases = await this.persistence!
            .listLeases(firstLease.cloudWorkspaceId, { includeReleased: false })
            .catch(() => []);
          const matchedFromList = selectLeaseFromList(allLeases);
          if (matchedFromList) {
            lease = matchedFromList;
          }
        }
      }

      if (!lease || lease.status === 'released') {
        throw new ForbiddenException('Active container lease not found.');
      }
      if (workspaceId && lease.cloudWorkspaceId !== workspaceId) {
        throw new ForbiddenException('Container lease workspace mismatch.');
      }
      if (!isAdmin && lease.ownerUserId !== userId) {
        throw new ForbiddenException('无权访问其他用户的容器代理。');
      }

      const external = resolveLeaseExternalHttpProxy(lease, effectiveNodeKey);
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
      const allowUnauthenticatedFallback =
        process.env.OPENSTACK_VNC_PROXY_ALLOW_UNAUTHENTICATED_FALLBACK === 'true' ||
        process.env.OPENSTACK_VNC_PROXY_REQUIRE_AUTH === 'false';
      if (staticFallback && allowUnauthenticatedFallback) {
        return { authorized: true, mode: 'static_fallback' };
      }
      throw new UnauthorizedException('noVNC 代理会话凭证缺失，请从平台重新打开控制台。');
    }

    const authSvc = this.vncProxyAuth ?? new VncProxyAuthService(this.prisma);
    const verified = authSvc.verifyVncProxyToken(token);
    if (!verified) {
      throw new UnauthorizedException('noVNC 代理会话凭证无效或已过期。');
    }

    let isAdmin = false;
    if (this.prisma?.platformUser?.findUnique) {
      const user = await runInSystemCloudWorkspaceScope(() =>
        this.prisma!.platformUser.findUnique({
          where: { id: verified.userId },
          include: accountAccessInclude,
        }),
      ).catch(() => null);
      if (!isPlatformUserActiveRecord(user)) {
        throw new ForbiddenException('当前账号已被禁用或不可用。');
      }
      isAdmin = await resolveEffectivePlatformAdmin(user!, this.platformAccess, this.prisma);
    }

    if (verified.instanceId) {
      await runInSystemCloudWorkspaceScope(() =>
        assertLiveInstanceAndAttemptAccess(this.prisma, verified.instanceId, isAdmin),
      );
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
