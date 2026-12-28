import { CanActivate, ExecutionContext, ForbiddenException, Injectable, Optional, UnauthorizedException } from '@nestjs/common';

import { SessionUserProfile } from './admin-user-auth';
import { OidcJwtVerifier } from './oidc-jwt-verifier';
import { OidcPrincipalResolver } from './oidc-principal-resolver';
import type { RequestAuthContext } from '../auth/request-auth-context';
import type { CloudWorkspaceScope } from '../auth/cloud-workspace-scope';
import { CloudWorkspacesService } from './cloud-workspaces.service';
import { assertDelegatedApiScopes, hasDelegatedScopes, resolveDelegatedScopes } from '../auth/delegated-api-scopes';
import { usesKeycloakRoles } from '../auth/keycloak-identity.service';
import { PlatformAccessService } from '../authorization/platform-access.service';
import { ALL_PERMISSIONS, platformRbacMode } from '../authorization/permission-catalog';
import { hasPermission, permissionsForTarget, type AccessTarget } from '../authorization/platform-access';
import { apiPermissionRule, internallyAuthorizedRoute, isWorkbenchResourceRoute } from '../authorization/api-permissions';
import { verifyMcpDelegation } from '../auth/mcp-delegation';

type GuardRequest = {
  headers: Record<string, string | undefined>;
  originalUrl?: string;
  url?: string;
  method?: string;
  adminUser?: SessionUserProfile;
  authContext?: RequestAuthContext;
  cloudWorkspaceScope?: CloudWorkspaceScope;
  rawHeaders?: string[];
  body?: Record<string, unknown>;
};

@Injectable()
export class AdminAuthGuard implements CanActivate {
  private static readonly AUTHENTICATED_USER_PREFIXES = [
    '/admin/scenarios',
    '/admin/ranges',
    '/admin/instances',
    '/admin/provision-jobs',
    '/admin/packed-images',
    '/admin/instance-power',
    '/admin/instance-expiry',
  ] as const;

  constructor(
    private readonly oidcJwtVerifier?: OidcJwtVerifier,
    private readonly oidcPrincipalResolver?: OidcPrincipalResolver,
    @Optional() private readonly cloudWorkspaces?: CloudWorkspacesService,
    @Optional() private readonly access?: PlatformAccessService,
  ) {}

  async canActivate(context: ExecutionContext) {
    const request = context.switchToHttp().getRequest<GuardRequest>();
    const counts = new Map<string, number>();
    for (let index = 0; index < (request.rawHeaders?.length ?? 0); index += 2) {
      const name = request.rawHeaders![index].toLowerCase();
      counts.set(name, (counts.get(name) ?? 0) + 1);
    }
    if (['authorization', 'x-cloud-workspace-id', 'x-idempotency-key', 'idempotency-key', 'x-confirmation-id', 'x-operation-confirmation-id']
      .some(name => (counts.get(name) ?? 0) > 1 || request.headers[name] !== undefined && typeof request.headers[name] !== 'string'))
      throw new UnauthorizedException('Ambiguous authentication or operation headers');
    const authorizationHeader = request.headers.authorization ?? '';
    const token = this.readBearerToken(authorizationHeader);

    if (!token) {
      throw new UnauthorizedException('Missing or invalid admin token');
    }

    if (!this.looksLikeJwt(token)) {
      throw new UnauthorizedException('Missing or invalid admin token');
    }

    return this.authenticateOidc(request, token);
  }

  private async authenticateOidc(
    request: GuardRequest,
    token: string,
  ) {
    if (!this.oidcJwtVerifier || !this.oidcPrincipalResolver) {
      throw new UnauthorizedException('OIDC authentication is not configured');
    }

    const unified = usesKeycloakRoles();
    const path = (request.originalUrl ?? request.url ?? '').split('?')[0];
    const delegated = unified && token.startsWith('mcp-v1.');
    const claims = delegated ? verifyMcpDelegation(token) : await this.oidcJwtVerifier.verifyAccessToken(token);
    if (unified && !delegated && (claims.authorizedParty !== (process.env.OIDC_UNIFIED_CLIENT_ID?.trim() || 'cyber-range') ||
      claims.scopes?.includes('mcp-access'))) {
      throw new UnauthorizedException('Invalid web client');
    }
    const identity = {
      issuer: claims.issuer,
      subject: claims.subject,
    };
    const user = unified && !delegated
      ? await this.oidcPrincipalResolver.resolve(identity, token) : await this.oidcPrincipalResolver.resolve(identity);

    const mode = platformRbacMode();
    const profile: SessionUserProfile = {
      id: user.id,
      username: user.username,
      role: user.role,
      cloudWorkspaceId: user.cloudWorkspaceId ?? null,
      isPlatformManager: user.isPlatformManager === true,
      selectedCloudWorkspaceId: user.selectedCloudWorkspaceId ?? null,
    };
    request.adminUser = profile;
    if (mode === 'enforce' && !profile.isPlatformManager) {
      const requestedWorkspace = request.headers['x-cloud-workspace-id'];
      if (requestedWorkspace !== undefined && requestedWorkspace !== profile.cloudWorkspaceId) throw new ForbiddenException('当前账号不能访问其它云空间。');
      if (profile.cloudWorkspaceId) request.headers['x-cloud-workspace-id'] = profile.cloudWorkspaceId;
    }
    request.authContext = {
      user: profile,
      source: (unified ? delegated : claims.authorizedParty === (process.env.MCP_GATEWAY_CLIENT_ID?.trim() || 'mcp-gateway')) ? 'mcp' : 'web',
      oauthClientId: claims.authorizedParty,
      oidcIdentity: identity,
    };

    const method = (request.method ?? 'GET').toUpperCase();
    if (mode !== 'enforce' && /^\/admin\/(?:learning|teaching)\/theory(?:\/|$)/.test(path)) throw new ForbiddenException('考核需要启用平台授权。');
    if (mode !== 'enforce' && /^\/admin\/(?:authorization|identity|teaching)(?:\/|$)/.test(path)
      && !['GET', 'HEAD', 'OPTIONS'].includes(method)) {
      throw new ForbiddenException('平台授权尚未启用，暂不开放账号、授权和教学写入。');
    }
    const legacyAllowed = !this.requiresAdmin(request) || user.role === 'admin';
    if (mode !== 'enforce' && !legacyAllowed) {
      if (mode === 'shadow') await this.evaluatePlatformAccess(request, path, profile, false);
      throw new ForbiddenException('Admin access required');
    }

    const tokenScopes = (claims as typeof claims & { scopes?: string[] }).scopes;
    if (request.authContext.source === 'mcp' || hasDelegatedScopes(tokenScopes)) {
      const scopes = resolveDelegatedScopes(user.role, tokenScopes);
      assertDelegatedApiScopes(request.method ?? 'GET', path, scopes);
      request.authContext.delegatedScopes = [...scopes];
    }
    if (this.cloudWorkspaces && !this.skipsCloudWorkspace(path) && (mode === 'enforce' || process.env.NODE_ENV !== 'test' || process.env.CLOUD_WORKSPACE_ENFORCE_TEST_SCOPE === '1')) {
      const metadataRoute = path === '/admin/cloud-workspaces' || /^\/admin\/cloud-workspaces\/[^/]+\/switch$/.test(path);
      request.cloudWorkspaceScope = await this.cloudWorkspaces.resolve(profile, metadataRoute ? undefined : request.headers['x-cloud-workspace-id']);
      request.authContext.cloudWorkspaceId = request.cloudWorkspaceScope.cloudWorkspaceId;
      const method = (request.method ?? 'GET').toUpperCase();
      const registryWrite = /^\/admin\/cloud-workspaces\/[^/]+\/switch$/.test(path)
        || /^\/admin\/cloud-workspaces\/[^/]+$/.test(path) && method === 'DELETE'
        || path === '/admin/cloud-contexts' || path === '/admin/tencent-cloud/regions/query'
        || path === '/admin/openstack/test-connection' || path === '/admin/openstack/test-registry' || path === '/admin/openstack/discover';
      if (request.cloudWorkspaceScope.isReadOnly && !['GET', 'HEAD', 'OPTIONS'].includes(method) && !registryWrite) {
        throw new ForbiddenException('历史待核验空间为只读，请选择已绑定的云账号。');
      }
    }

    if (mode !== 'off') await this.evaluatePlatformAccess(request, path, profile, legacyAllowed);
    return true;
  }

  private async evaluatePlatformAccess(request: GuardRequest, path: string, profile: SessionUserProfile, legacyAllowed: boolean) {
    const mode = platformRbacMode();
    try {
      if (!this.access) throw new ForbiddenException('Platform authorization is unavailable');
      const grants = await this.access.grants(profile.id);
      const workspaceId = request.cloudWorkspaceScope?.cloudWorkspaceId ?? request.headers['x-cloud-workspace-id'] ?? profile.cloudWorkspaceId;
      const target: AccessTarget = workspaceId ? { type: 'workspace', id: workspaceId } : { type: 'platform' };
      const method = (request.method ?? 'GET').toUpperCase();
      const rule = apiPermissionRule(method, path, request.body);
      const internal = internallyAuthorizedRoute(method, path);
      const permissions = permissionsForTarget(grants, profile.id, target);
      const granted = internal || Boolean(rule
        && (rule.platform || target.type === 'workspace' && permissions.has('module.range.access'))
        && rule.all.every(permission => rule.platform && target.type !== 'platform'
          ? hasPermission(grants, profile.id, permission, { type: 'platform' }) : permissions.has(permission)));
      this.access.recordComparison(profile.id, `${method} ${path}`, target, legacyAllowed, granted);
      if (mode === 'enforce') {
        if (!internal && !rule?.platform && !request.cloudWorkspaceScope) throw new ForbiddenException('工作空间尚未验证。');
        if (!granted) throw new ForbiddenException('当前账号没有此操作权限。');
        profile.rbacMode = mode;
        profile.permissions = ALL_PERMISSIONS.filter(permission => permissions.has(permission));
      }
    } catch (error) {
      if (mode === 'enforce') throw error;
      this.access?.recordUnavailable(profile.id);
    }
  }

  private skipsCloudWorkspace(pathname: string) {
    return isWorkbenchResourceRoute(pathname)
      || pathname === '/admin/session'
      || pathname === '/admin/session/password'
      || pathname === '/admin/cloud-workspaces'
      || pathname === '/admin/cloud-workspaces/current'
      || /^\/admin\/cloud-workspaces\/[^/]+\/switch$/.test(pathname)
      || pathname.startsWith('/admin/teaching')
      || /^\/admin\/learning\/theory(?:\/|$)/.test(pathname)
      || /^\/learner\/instances(?:\/|$)/.test(pathname)
      || pathname.startsWith('/admin/identity')
      || pathname.startsWith('/admin/authorization')
      || pathname === '/admin/mcp'
      || pathname.startsWith('/admin/mcp/');
  }

  private requiresAdmin(request: { originalUrl?: string; url?: string; method?: string }) {
    const pathname = (request.originalUrl ?? request.url ?? '').split('?')[0];
    const method = (request.method ?? 'GET').toUpperCase();

    if (!this.isAuthenticatedUserRoute(pathname, method)) {
      return true;
    }

    return false;
  }

  private isAuthenticatedUserRoute(pathname: string, method: string) {
    if (isWorkbenchResourceRoute(pathname) || pathname === '/admin/session' || pathname === '/admin/session/password'
      || pathname === '/admin/cloud-workspaces' || pathname.startsWith('/admin/cloud-workspaces/')) return true;
    if (pathname.startsWith('/admin/teaching') || pathname.startsWith('/admin/identity') || pathname.startsWith('/admin/authorization')
      || pathname === '/admin/mcp' || pathname.startsWith('/admin/mcp/')) return true;
    if (AdminAuthGuard.AUTHENTICATED_USER_PREFIXES.some((prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`))) {
      return true;
    }

    if (pathname === '/admin/platform-images' && method === 'GET') {
      return true;
    }

    if (pathname === '/admin/platform-container-images' && method === 'GET') return true;

    if (pathname === '/admin/cloud-contexts' && method === 'GET') {
      return true;
    }

    if (pathname === '/admin/image-imports' || pathname.startsWith('/admin/image-imports/')) {
      return true;
    }
    if (pathname === '/admin/image-exports' || pathname.startsWith('/admin/image-exports/')) {
      return true;
    }
    if (/^\/admin\/image-catalog\/custom\/[^/]+$/.test(pathname) && method === 'DELETE') return true;

    if (/^\/admin\/platform-images\/[^/]+\/openstack-properties$/.test(pathname) && method === 'GET') {
      return true;
    }

    if (/^\/admin\/platform-images\/[^/]+$/.test(pathname) && (method === 'PATCH' || method === 'DELETE')) {
      return true;
    }

    if (/^\/admin\/platform-images\/[^/]+\/tags$/.test(pathname) && method === 'PUT') {
      return true;
    }

    if (/^\/admin\/platform-images\/[^/]+\/(publish|unpublish)$/.test(pathname) && method === 'POST') {
      return true;
    }

    if (pathname === '/admin/image-catalog/mogong' && method === 'GET') return true;
    if (/^\/admin\/image-catalog\/mogong\/\d+\/collect$/.test(pathname) && method === 'POST') return true;
    if (/^\/admin\/platform-images\/[^/]+\/cloud-image$/.test(pathname) && method === 'DELETE') return true;

    if (pathname === '/admin/platform-image-tags' && method === 'GET') {
      return true;
    }

    if (pathname === '/admin/system-config/instance-type-availability' && method === 'GET') {
      return true;
    }

    if (pathname === '/admin/openstack/flavors' && method === 'GET') {
      return true;
    }

    if (
      (/^\/admin\/openstack\/containers\/(?:leases|proxy-auth)$/.test(pathname) && method === 'GET') ||
      (/^\/admin\/openstack\/containers\/(?:single|[^/]+\/(?:proxy-session|start|stop|reset|snapshot|exec-token|destroy))$/.test(pathname) &&
        method === 'POST') ||
      (pathname === '/admin/openstack/port-mappings' && (method === 'GET' || method === 'POST')) ||
      (/^\/admin\/openstack\/port-mappings\/[^/]+$/.test(pathname) && method === 'DELETE') ||
      (/^\/learner\/instances\/[^/]+\/(?:open-vnc|nodes\/[^/]+\/open-vnc|containers\/(?:proxy-session|exec-token))$/.test(pathname) &&
        method === 'POST')
    ) {
      return true;
    }

    return false;
  }

  private readBearerToken(authorizationHeader: string) {
    return /^Bearer\s+([^\s,]+)$/i.exec(authorizationHeader)?.[1] ?? null;
  }

  private looksLikeJwt(token: string) {
    return token.split('.').length === 3;
  }
}
