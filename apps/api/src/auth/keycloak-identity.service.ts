import { BadRequestException, ConflictException, ForbiddenException, HttpException, HttpStatus, Injectable, ServiceUnavailableException, UnauthorizedException } from '@nestjs/common';
import { KeycloakServiceToken } from './keycloak-service-token';

type Configuration = {
  clientId: string;
  clientSecret: string;
  clientUuid: string;
  tokenUrl: string;
  adminUrl: string;
  workspaces: Record<string, string>;
};

export function usesKeycloakRoles() {
  return process.env.PLATFORM_AUTH_MODE === 'keycloak';
}

@Injectable()
export class KeycloakIdentityService {
  private readonly serviceToken = new KeycloakServiceToken('kc-admin-api');

  async resolve(subject: string, browserToken?: string) {
    const config = this.configuration();
    const account = await this.activeAccount(subject, browserToken, config);
    const grants = await this.roleAndWorkspaces(subject, config);
    if (!grants.role) throw new ForbiddenException('No cyber-range client role is assigned');
    return { username: account.username as string, ...grants, role: grants.role };
  }

  // Migration must distinguish a disabled identity from an unavailable identity service.
  async inspectMigrationIdentity(subject: string) {
    const config = this.configuration();
    const token = await this.getServiceToken(config);
    const account = await this.get(config.adminUrl + '/users/' + encodeURIComponent(subject), token);
    if (account.id !== subject || typeof account.username !== 'string' || typeof account.enabled !== 'boolean') {
      throw new ServiceUnavailableException('Keycloak identity response is invalid');
    }
    if (!account.enabled) return { enabled: false, role: null, workspaceIds: [] as string[] };
    return { enabled: true, ...await this.roleAndWorkspaces(subject, config) };
  }

  private async roleAndWorkspaces(subject: string, config: Configuration) {
    const token = await this.getServiceToken(config);
    const path = config.adminUrl + '/users/' + encodeURIComponent(subject);
    const [roles, groups] = await Promise.all([
      this.get(path + '/role-mappings/clients/' + encodeURIComponent(config.clientUuid) + '/composite', token),
      this.get(path + '/groups?first=0&max=101&briefRepresentation=true', token),
    ]);
    if (!Array.isArray(roles) || !Array.isArray(groups) || groups.length > 100) {
      throw new ForbiddenException('Keycloak role or workspace assignment is invalid');
    }
    const role = roles.some(entry => entry.name === 'admin') ? 'admin' as const
      : roles.some(entry => entry.name === 'user') ? 'user' as const : null;
    const workspaceIds = [...new Set(groups.flatMap(group => (
      typeof group.id === 'string' && Object.hasOwn(config.workspaces, group.id) ? [config.workspaces[group.id]] : []
    )))];
    return { role, workspaceIds };
  }

  async confirmActive(subject: string, browserToken?: string) {
    const account = await this.activeAccount(subject, browserToken);
    return { username: account.username as string };
  }

  async changeOwnPassword(authorization: string, currentPassword: string, newPassword: string) {
    const config = this.configuration();
    const endpoint = new URL(config.tokenUrl);
    const realmPath = endpoint.pathname.replace(/\/protocol\/openid-connect\/token$/, '');
    if (realmPath === endpoint.pathname) throw new ServiceUnavailableException('账号服务未配置。');
    endpoint.pathname = `${realmPath}/platform-password`;
    endpoint.search = '';
    let response: Response;
    try {
      response = await fetch(endpoint, {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(10000),
        headers: { Authorization: authorization, 'X-Platform-Client-Secret': config.clientSecret, 'Content-Type': 'application/json' },
        body: JSON.stringify({ currentPassword, newPassword }),
      });
    } catch {
      throw new ServiceUnavailableException('暂时无法确认修改结果。若会话已结束，请用新密码重新登录核对。');
    }
    if (response.status === 204) return;
    if (response.status === 401) throw new UnauthorizedException('当前登录已失效，请重新登录。');
    if (response.status === 409) throw new ConflictException('正在处理此前的密码修改，请稍后再试。');
    if (response.status === 429) throw new HttpException('密码验证次数过多，请稍后再试。', HttpStatus.TOO_MANY_REQUESTS);
    if (response.status === 400) {
      const body = await response.json().catch(() => null);
      if (body?.code === 'CURRENT_PASSWORD_INVALID') throw new BadRequestException('当前密码不正确。');
      if (body?.code === 'PASSWORD_POLICY_REJECTED') throw new BadRequestException('新密码不符合账号密码规则，请换一个密码。');
    }
    throw new ServiceUnavailableException('暂时无法修改密码，请稍后重试。');
  }

  private async activeAccount(subject: string, browserToken?: string, config = this.configuration(), token?: string) {
    if (browserToken) {
      const status = await this.post(config, config.tokenUrl + '/introspect', { token: browserToken });
      if (status.active !== true || status.sub !== subject) throw new UnauthorizedException('Keycloak session is inactive');
    }
    const serviceToken = token ?? await this.getServiceToken(config);
    const account = await this.get(config.adminUrl + '/users/' + encodeURIComponent(subject), serviceToken);
    if (account.id !== subject || account.enabled !== true || typeof account.username !== 'string') {
      throw new UnauthorizedException('Keycloak account is inactive');
    }
    return account;
  }

  private getServiceToken(config: Configuration) {
    return this.serviceToken.get(config, async (url, init) => {
      const body = await this.request(url, init);
      if (typeof body.access_token !== 'string' || typeof body.expires_in !== 'number') {
        throw new ServiceUnavailableException('Keycloak identity lookup is unavailable');
      }
      return { token: body.access_token, expiresIn: body.expires_in };
    });
  }

  private post(config: Configuration, url: string, data: Record<string, string>) {
    return this.request(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ ...data, client_id: config.clientId, client_secret: config.clientSecret }),
    });
  }

  private get(url: string, token: string) {
    return this.request(url, { headers: { Authorization: 'Bearer ' + token } }, true);
  }

  private async request(url: string, init: RequestInit, userLookup = false) {
    let response: Response;
    try {
      response = await fetch(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(5000) });
    } catch {
      throw new ServiceUnavailableException('Keycloak identity lookup is unavailable');
    }
    if (userLookup && response.status === 404) throw new UnauthorizedException('Keycloak identity does not exist');
    if (!response.ok) throw new ServiceUnavailableException('Keycloak identity lookup is unavailable');
    return response.json();
  }

  private configuration(): Configuration {
    const clientId = process.env.OIDC_UNIFIED_CLIENT_ID?.trim() || 'cyber-range';
    const clientSecret = process.env.OIDC_UNIFIED_CLIENT_SECRET?.trim();
    const clientUuid = process.env.OIDC_UNIFIED_CLIENT_UUID?.trim();
    const tokenUrl = process.env.OIDC_TOKEN_ENDPOINT?.trim();
    const base = process.env.KEYCLOAK_ADMIN_BASE_URL?.trim().replace(/\/$/, '');
    const realm = process.env.KEYCLOAK_REALM?.trim() || 'cyber-range';
    try {
      const workspaces: unknown = JSON.parse(process.env.OIDC_WORKSPACE_GROUP_MAP || '{}');
      if (!workspaces || typeof workspaces !== 'object' || Array.isArray(workspaces) ||
          Object.entries(workspaces).some(([group, id]) => !group || typeof id !== 'string' || !id)) throw new Error();
      if (!clientSecret || !clientUuid || !tokenUrl || !base) throw new Error();
      return { clientId, clientSecret, clientUuid, tokenUrl, adminUrl: base + '/admin/realms/' + encodeURIComponent(realm), workspaces: workspaces as Record<string, string> };
    } catch {
      throw new ServiceUnavailableException('Keycloak identity configuration is incomplete');
    }
  }
}
