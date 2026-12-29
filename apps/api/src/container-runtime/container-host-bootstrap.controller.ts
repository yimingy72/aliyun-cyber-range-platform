import {
  BadRequestException, Body, Controller, ForbiddenException, Get, Headers,
  HttpCode, HttpException, HttpStatus, Optional, Post, Query, Req, Res, UnauthorizedException,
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
import { CONTAINER_PROXY_COOKIE_NAME, ContainerProxyAuthService, normalizeBareContainerUpstream, parseCookieHeader } from './container-proxy-auth.service';
import { HostBootstrapTokenError, HostBootstrapTokenService } from './host-bootstrap-token.service';
import { VNC_PROXY_COOKIE_NAME, VncProxyAuthService, parseAndValidateVncUpstream } from './vnc-proxy-auth.service';

export type ExchangeHostBootstrapTlsDto = {
  token: string;
  poolId: string;
  hostKey: string;
};

const RATE_LIMIT_WINDOW_MS = 60_000;
const RATE_LIMIT_MAX_FAILURES = 10;

export function isPlatformUserActiveRecord(user: {
  status?: string | null; accountDeletedAt?: Date | string | null; accessBlockReasons?: string[] | null;
  lifecycleType?: string | null; cloudWorkspaceId?: string | null; classEnrollments?: unknown;
} | null): boolean {
  if (!user || user.accountDeletedAt || (user.status !== undefined && user.status !== 'active')) return false;
  if (Array.isArray(user.accessBlockReasons) && user.accessBlockReasons.length > 0) return false;
  if (user.lifecycleType !== undefined && user.lifecycleType !== null && accountAccessIssue(user as Parameters<typeof accountAccessIssue>[0])) return false;
  return true;
}

export async function resolveEffectivePlatformAdmin(
  user: { id: string; role?: 'admin' | 'user' | string; isPlatformManager?: boolean },
  platformAccess?: PlatformAccessService,
  prisma?: PrismaService,
): Promise<boolean> {
  const mode = platformRbacMode();
  const legacyAdmin = user.role === 'admin' || user.isPlatformManager === true;
  if (mode === 'off') return legacyAdmin;
  if (platformAccess) {
    return platformAccess.platformAdmin({ id: user.id, role: user.role === 'admin' ? 'admin' : 'user', isPlatformManager: user.isPlatformManager === true });
  }
  if (mode === 'enforce') {
    if (typeof prisma?.userRoleAssignment?.findMany !== 'function') return false;
    const [rows, overrides] = await Promise.all([
      prisma.userRoleAssignment.findMany({ where: { userId: user.id }, include: { role: { include: { permissions: true } }, user: { select: { status: true } } } }),
      typeof prisma.userPermissionOverride?.findMany === 'function'
        ? prisma.userPermissionOverride.findMany({ where: { userId: user.id }, include: { user: { select: { status: true } } } })
        : Promise.resolve([]),
    ]);
    const grants = [
      ...rows.map((r) => ({
        id: r.id, userId: r.userId, roleKey: r.role.key, permissions: r.role.permissions.map((p) => p.permission),
        scopeType: r.scopeType, scopeId: r.scopeId, status: r.status, userStatus: r.user.status,
      })),
      ...overrides.map((r) => ({
        id: `override:${r.id}`, userId: r.userId, roleKey: r.effect === 'grant' ? '__user_override_grant__' : '__user_override_deny__',
        permissions: [r.permission], scopeType: r.scopeType, scopeId: r.scopeId,
        status: 'active' as const, userStatus: r.user.status, overrideEffect: r.effect,
      })),
    ];
    return isPlatformAdmin(grants, user.id, false, 'enforce');
  }
  return legacyAdmin;
}

export async function assertLiveInstanceAndAttemptAccess(
  prisma: PrismaService | undefined, instanceId: string | undefined, isAdmin: boolean,
): Promise<{ instanceMode?: string | null; teachingAttemptId?: string | null } | null> {
  if (!instanceId?.trim() || typeof prisma?.rangeInstance?.findUnique !== 'function') return null;
  const row = await prisma.rangeInstance.findUnique({
    where: { id: instanceId.trim() },
    select: {
      id: true, status: true, instanceMode: true, expiresAt: true, teachingAttemptId: true,
      teachingAttempt: {
        select: {
          state: true, deadline: true, environmentCloseRequestedAt: true,
          participant: { select: { revokedAt: true, task: { select: { closesAt: true, class: { select: { expiresAt: true, deletedAt: true } } } } } },
        },
      },
    },
  }).catch(() => null);
  if (!row) return null;
  const now = Date.now();
  if (row.status && ['destroyed', 'pending_destroy', 'destroying', 'create_failed'].includes(row.status)) {
    throw new ForbiddenException('环境已回收或不可用。');
  }
  if (row.expiresAt && row.expiresAt.getTime() <= now) throw new ForbiddenException('环境已超过使用期限。');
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
    if (deadline <= now) throw new ForbiddenException('当前作答已超过截止时间。');
  }
  return { instanceMode: row.instanceMode ?? null, teachingAttemptId: row.teachingAttemptId ?? null };
}

type LeaseExternal = {
  mode?: string;
  upstreamUrl?: string;
  nodeKey?: string;
};
type LeaseCandidate = {
  instanceId?: string;
  status?: string;
  leaseKind?: string;
  externalAccess?: Record<string, unknown>;
  deploymentDetails?: Record<string, unknown>;
};

function getNodeExternalMap(details: Record<string, unknown>): Record<string, LeaseExternal> | undefined {
  return details.nodeExternalAccess && typeof details.nodeExternalAccess === 'object' && !Array.isArray(details.nodeExternalAccess)
    ? (details.nodeExternalAccess as Record<string, LeaseExternal>)
    : undefined;
}

function listLeaseDeployments(details: Record<string, unknown>): Array<{ nodeKey?: string; externalAccess?: LeaseExternal }> {
  return (['deployments', 'containers'] as const).flatMap((key) =>
    Array.isArray(details[key]) ? (details[key] as Array<{ nodeKey?: string; externalAccess?: LeaseExternal }>) : [],
  );
}

function leaseMatchesNodeKey(lease: LeaseCandidate, nodeKey: string): boolean {
  const details = lease.deploymentDetails ?? {};
  const nodeMap = getNodeExternalMap(details);
  if (nodeMap && Object.prototype.hasOwnProperty.call(nodeMap, nodeKey)) return true;
  if (listLeaseDeployments(details).some((item) => item && typeof item === 'object' && item.nodeKey === nodeKey)) return true;
  if (typeof details.nodeKey === 'string' && details.nodeKey.trim() === nodeKey) return true;
  const top = lease.externalAccess as { nodeKey?: unknown } | undefined;
  return typeof top?.nodeKey === 'string' && top.nodeKey.trim() === nodeKey;
}

function resolveLeaseExternalHttpProxy(lease: LeaseCandidate, requestedNodeKey?: string): LeaseExternal | undefined {
  const details = lease.deploymentDetails ?? {};
  const top = lease.externalAccess as LeaseExternal | undefined;
  const trimmedNodeKey = requestedNodeKey?.trim();
  if (!trimmedNodeKey) return top;

  const nodeMap = getNodeExternalMap(details);
  if (nodeMap?.[trimmedNodeKey]?.mode === 'http_proxy' && nodeMap[trimmedNodeKey]?.upstreamUrl) {
    return { ...nodeMap[trimmedNodeKey], nodeKey: trimmedNodeKey };
  }
  const deployments = listLeaseDeployments(details);
  const depMatch = deployments.find((d) => d?.nodeKey === trimmedNodeKey)?.externalAccess;
  if (depMatch?.mode === 'http_proxy' && depMatch.upstreamUrl) return { ...depMatch, nodeKey: trimmedNodeKey };

  const topNodeKey = typeof top?.nodeKey === 'string' && top.nodeKey.trim() ? top.nodeKey.trim() : undefined;
  const detailsNodeKey = typeof details.nodeKey === 'string' && details.nodeKey.trim() ? details.nodeKey.trim() : undefined;
  const deploymentKeys = new Set(deployments.map((i) => (typeof i?.nodeKey === 'string' ? i.nodeKey.trim() : '')).filter(Boolean));
  const isSoleUnambiguousNode = !topNodeKey && !(nodeMap && Object.keys(nodeMap).length > 0) &&
    ((lease.leaseKind !== 'range_hybrid' && detailsNodeKey === trimmedNodeKey) || (deploymentKeys.size === 1 && deploymentKeys.has(trimmedNodeKey)));
  if (top?.mode === 'http_proxy' && top.upstreamUrl && (topNodeKey === trimmedNodeKey || isSoleUnambiguousNode)) {
    return { ...top, nodeKey: trimmedNodeKey };
  }
  return undefined;
}

export function resolveTrustedBootstrapSourceIp(
  req: Pick<Request, 'socket'> & { ip?: string },
  forwardedFor?: string,
  trustedProxyIpsEnv = process.env.OPENSTACK_TRUSTED_PROXY_IPS,
): string {
  const peerIp = normalizeBootstrapIp(req.socket?.remoteAddress || req.ip);
  const trustedMatcher = createBootstrapIpMatcher(trustedProxyIpsEnv);
  if (peerIp && trustedMatcher.matches(peerIp) && forwardedFor) {
    const hops = forwardedFor.split(',').map((h) => normalizeBootstrapIp(h)).filter(Boolean);
    for (let i = hops.length - 1; i >= 0; i -= 1) if (!trustedMatcher.matches(hops[i]!)) return hops[i]!;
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

  private touchRateLimit(sourceIp: string, record: boolean): void {
    const now = Date.now();
    const key = sourceIp || 'unknown';
    const history = (this.failedAttemptsByIp.get(key) ?? []).filter((ts) => now - ts < RATE_LIMIT_WINDOW_MS);
    if (record) {
      history.push(now);
      this.failedAttemptsByIp.set(key, history);
      return;
    }
    this.failedAttemptsByIp.set(key, history);
    if (history.length >= RATE_LIMIT_MAX_FAILURES) {
      throw new HttpException('Too many failed bootstrap attempts from this IP.', HttpStatus.TOO_MANY_REQUESTS);
    }
  }

  private async verifyActivePlatformUser(userId: string): Promise<{ isAdmin: boolean; cloudWorkspaceId?: string | null } | null> {
    if (!this.prisma?.platformUser?.findUnique) return null;
    const user = await this.prisma.platformUser.findUnique({ where: { id: userId }, include: accountAccessInclude }).catch(() => null);
    if (!isPlatformUserActiveRecord(user)) throw new ForbiddenException('当前账号已被禁用或不可用。');
    return {
      isAdmin: await resolveEffectivePlatformAdmin(user!, this.platformAccess, this.prisma),
      cloudWorkspaceId: user?.cloudWorkspaceId,
    };
  }

  @Post('container-hosts/bootstrap-tls')
  @HttpCode(200)
  async exchangeBootstrapTls(
    @Body() body: ExchangeHostBootstrapTlsDto,
    @Req() req: Request,
    @Headers('x-forwarded-for') forwardedFor?: string,
  ) {
    const sourceIp = resolveTrustedBootstrapSourceIp(req, forwardedFor);
    this.touchRateLimit(sourceIp, false);
    if (!body?.token?.trim() || !body?.poolId?.trim() || !body?.hostKey?.trim()) {
      this.touchRateLimit(sourceIp, true);
      throw new BadRequestException('token, poolId, and hostKey are required.');
    }
    try {
      const bundle = await this.bootstrapTokens.consumeBootstrapTokenAsync(body.token.trim(), {
        poolId: body.poolId.trim(), hostKey: body.hostKey.trim(), sourceIp,
      });
      return { poolId: bundle.poolId, hostKey: bundle.hostKey, serverCertPem: bundle.serverCertPem, serverKeyPem: bundle.serverKeyPem };
    } catch (error) {
      this.touchRateLimit(sourceIp, true);
      if (error instanceof HostBootstrapTokenError) throw new UnauthorizedException({ code: error.code, message: error.message });
      throw error;
    }
  }

  @Get('containers/proxy-auth')
  async verifyContainerProxyAuth(
    @Headers('x-forwarded-uri') forwardedUri: string | undefined,
    @Headers('cookie') cookieHeader: string | undefined,
    @Headers('authorization') authorizationHeader: string | undefined,
    @Query('instanceId') queryInstanceId: string | undefined,
    @Res({ passthrough: true }) response: Response,
    @Query('nodeKey') queryNodeKey?: string,
  ) {
    const instanceId = (queryInstanceId?.trim() || forwardedUri?.match(/^\/container-proxy\/([A-Za-z0-9_.-]+)(?:\/|$)/)?.[1] || '').trim();
    if (!instanceId) throw new BadRequestException('Missing container instanceId for proxy authentication.');
    if (!this.persistence) throw new UnauthorizedException('Container proxy persistence service is unavailable.');

    return runInSystemCloudWorkspaceScope(async () => {
      let userId: string | null = null;
      let workspaceId: string | null = null;
      let cookieNodeKey: string | undefined;
      let authenticatedViaCookie = false;
      let isAdmin = false;

      const proxyCookieToken = parseCookieHeader(cookieHeader)[CONTAINER_PROXY_COOKIE_NAME];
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
          const expectedClientId = process.env.OIDC_UNIFIED_CLIENT_ID?.trim() || 'cyber-range';
          const claimScopes = (claims as { scopes?: string[] }).scopes;
          if (usesKeycloakRoles() && (claims.authorizedParty !== expectedClientId || claimScopes?.includes('mcp-access'))) {
            throw new UnauthorizedException('Invalid web client');
          }
          const principal = await this.oidcPrincipalResolver.resolve({ issuer: claims.issuer, subject: claims.subject }, bearer);
          userId = principal.id;
          workspaceId = principal.selectedCloudWorkspaceId ?? principal.cloudWorkspaceId ?? null;
          isAdmin = await resolveEffectivePlatformAdmin(principal, this.platformAccess, this.prisma);
        }
      }
      if (!userId) throw new UnauthorizedException('Container proxy session cookie or Bearer token is required.');

      const checkedUser = await this.verifyActivePlatformUser(userId);
      if (checkedUser) {
        isAdmin = checkedUser.isAdmin;
        if (!workspaceId && !isAdmin && checkedUser.cloudWorkspaceId) workspaceId = checkedUser.cloudWorkspaceId;
      }
      if (!workspaceId && !isAdmin) throw new ForbiddenException('Container lease workspace is required.');

      const instanceRow = await assertLiveInstanceAndAttemptAccess(this.prisma, instanceId, isAdmin);
      const isNonAdminTeachingRange = Boolean(!isAdmin && instanceRow?.teachingAttemptId && instanceRow?.instanceMode === 'range');
      if (isNonAdminTeachingRange && (!authenticatedViaCookie || !cookieNodeKey?.trim())) {
        throw new ForbiddenException('教学编排环境容器访问必须通过学员门户签发的代理会话 Cookie。');
      }
      const effectiveNodeKey = isNonAdminTeachingRange ? cookieNodeKey?.trim() : (cookieNodeKey?.trim() || queryNodeKey?.trim() || undefined);

      const selectLease = <T extends LeaseCandidate & { instanceId: string; status: string }>(candidates: T[]): T | null => {
        const active = candidates.filter((c) => c.instanceId === instanceId && c.status !== 'released');
        if (!active.length) return null;
        const hasHttpProxy = (candidate: T, nodeKey?: string) => {
          const ext = resolveLeaseExternalHttpProxy(candidate, nodeKey);
          return ext?.mode === 'http_proxy' && Boolean(ext.upstreamUrl);
        };
        if (effectiveNodeKey) {
          return (
            active.find((c) => hasHttpProxy(c, effectiveNodeKey)) ??
            active.find((c) => leaseMatchesNodeKey(c, effectiveNodeKey)) ??
            active[0]!
          );
        }
        return active.find((c) => hasHttpProxy(c)) ?? active[0]!;
      };

      let lease = null;
      if (workspaceId) {
        if (typeof this.persistence!.listLeases === 'function') {
          lease = selectLease(await this.persistence!.listLeases(workspaceId, { includeReleased: false }).catch(() => []));
        }
        lease ??= await this.persistence!.findActiveLeaseByInstanceId(workspaceId, instanceId);
      } else {
        const firstLease = await this.persistence!.findActiveLeaseByInstanceIdAnyWorkspace(instanceId);
        lease = firstLease;
        if (firstLease && typeof this.persistence!.listLeases === 'function') {
          lease = selectLease(await this.persistence!.listLeases(firstLease.cloudWorkspaceId, { includeReleased: false }).catch(() => [])) ?? firstLease;
        }
      }

      if (!lease || lease.status === 'released') throw new ForbiddenException('Active container lease not found.');
      if (workspaceId && lease.cloudWorkspaceId !== workspaceId) throw new ForbiddenException('Container lease workspace mismatch.');
      if (!isAdmin && lease.ownerUserId !== userId) throw new ForbiddenException('无权访问其他用户的容器代理。');

      const external = resolveLeaseExternalHttpProxy(lease, effectiveNodeKey);
      if (external?.mode !== 'http_proxy' || !external.upstreamUrl) throw new ForbiddenException('该容器实例未开启 HTTP 鉴权反代访问。');

      let bareUpstream: string;
      try { bareUpstream = normalizeBareContainerUpstream(external.upstreamUrl); }
      catch { throw new ForbiddenException('容器代理上游地址无效。'); }

      response.setHeader('X-Container-Upstream', bareUpstream);
      response.setHeader('X-Container-Owner-Id', lease.ownerUserId ?? '');
      return { authorized: true, instanceId: lease.instanceId, upstream: bareUpstream };
    });
  }

  @Get('vnc-proxy-auth')
  async verifyVncProxyAuth(
    @Headers('x-forwarded-uri') forwardedUri: string | undefined,
    @Headers('cookie') cookieHeader: string | undefined,
    @Query('vproxy_token') queryToken: string | undefined,
    @Res({ passthrough: true }) response: Response,
  ) {
    let token = parseCookieHeader(cookieHeader)[VNC_PROXY_COOKIE_NAME]?.trim() || queryToken?.trim() || '';
    if (!token && forwardedUri) {
      const qIdx = forwardedUri.indexOf('?');
      if (qIdx >= 0) token = new URLSearchParams(forwardedUri.slice(qIdx + 1)).get('vproxy_token')?.trim() || '';
    }
    if (!token) {
      const allowFallback = process.env.OPENSTACK_VNC_PROXY_ALLOW_UNAUTHENTICATED_FALLBACK === 'true' || process.env.OPENSTACK_VNC_PROXY_REQUIRE_AUTH === 'false';
      if (process.env.OPENSTACK_NOVNC_UPSTREAM?.trim() && allowFallback) return { authorized: true, mode: 'static_fallback' };
      throw new UnauthorizedException('noVNC 代理会话凭证缺失，请从平台重新打开控制台。');
    }

    const authSvc = this.vncProxyAuth ?? new VncProxyAuthService(this.prisma);
    const verified = authSvc.verifyVncProxyToken(token);
    if (!verified) throw new UnauthorizedException('noVNC 代理会话凭证无效或已过期。');

    const checkedUser = await runInSystemCloudWorkspaceScope(() => this.verifyActivePlatformUser(verified.userId));
    const isAdmin = checkedUser?.isAdmin ?? false;
    if (verified.instanceId) {
      await runInSystemCloudWorkspaceScope(() => assertLiveInstanceAndAttemptAccess(this.prisma, verified.instanceId, isAdmin));
    }

    const allowed = await authSvc.resolveWorkspaceNoVncUpstream(verified.workspaceId, verified.cloudAccountContextId);
    if (!allowed) throw new ForbiddenException('当前工作空间未配置有效的 noVNC 上游白名单或工作空间已不可用。');

    let allowedParsed;
    try { allowedParsed = parseAndValidateVncUpstream(allowed.upstreamUrl, { allowHostDockerInternal: !allowed.fromWorkspaceConfig }); }
    catch { throw new ForbiddenException('当前工作空间配置的 noVNC 上游地址未通过安全校验。'); }
    if (allowedParsed.normalizedUrl !== verified.upstreamUrl) throw new ForbiddenException('noVNC 代理上游地址与工作空间白名单不一致。');

    let validated;
    try { validated = parseAndValidateVncUpstream(allowedParsed.normalizedUrl, { allowHostDockerInternal: !allowed.fromWorkspaceConfig }); }
    catch { throw new ForbiddenException('noVNC 代理上游地址命中安全策略拦截。'); }

    response.setHeader('X-Vnc-Upstream', validated.hostPort);
    response.setHeader('X-Vnc-Upstream-Scheme', validated.scheme);
    return { authorized: true, workspaceId: verified.workspaceId, upstream: validated.hostPort, scheme: validated.scheme };
  }
}
