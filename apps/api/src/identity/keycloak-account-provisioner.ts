import { BadRequestException, ConflictException, Injectable, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { KeycloakServiceToken } from '../auth/keycloak-service-token';

export class IdentityDirectoryTimeout extends Error {}
export class IdentityDirectoryPreRequestError extends ServiceUnavailableException {}
export class IdentityDirectoryValidation extends BadRequestException {}

type Configuration = {
  clientId: string;
  clientSecret: string;
  tokenUrl: string;
  adminUrl: string;
};

@Injectable()
export class KeycloakAccountProvisioner {
  private readonly serviceToken = new KeycloakServiceToken('kc-admin-api');

  async passwordPolicy(): Promise<string> {
    try {
      const config = this.configuration();
      const token = await this.token(config);
      const realm = await this.request(config.adminUrl, { headers: { Authorization: `Bearer ${token}` } });
      if (!realm || typeof realm !== 'object' || typeof realm.realm !== 'string'
        || realm.passwordPolicy !== undefined && typeof realm.passwordPolicy !== 'string') throw new Error();
      return realm.passwordPolicy ?? '';
    } catch {
      throw new ServiceUnavailableException({ code: 'PASSWORD_POLICY_UNAVAILABLE', message: '暂时无法读取身份服务密码规则，请稍后重新预检。' });
    }
  }

  async findByUsername(username: string) {
    const config = this.configuration();
    const token = await this.token(config);
    const url = `${config.adminUrl}/users?username=${encodeURIComponent(username)}&exact=true&max=2`;
    const accounts = await this.request(url, { headers: { Authorization: `Bearer ${token}` } });
    if (!Array.isArray(accounts) || accounts.length !== 1 || accounts[0]?.username !== username || typeof accounts[0].id !== 'string') return null;
    return { id: accounts[0].id as string, enabled: accounts[0].enabled === true };
  }

  async createUser(input: { username: string; displayName: string; temporaryPassword: string }) {
    let config: Configuration;
    let token: string;
    try {
      config = this.configuration();
      token = await this.token(config);
    } catch (error) {
      throw new IdentityDirectoryPreRequestError(error instanceof Error ? error.message : '账号开通服务暂时不可用。');
    }
    const response = await this.raw(`${config.adminUrl}/users`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: input.username,
        enabled: true,
        firstName: input.displayName,
        requiredActions: [],
        credentials: [{ type: 'password', value: input.temporaryPassword, temporary: false }],
      }),
    });
    if (response.status === 409) throw new ConflictException('同名身份已存在，请重新预检核验。');
    if (response.status === 400) throw new IdentityDirectoryValidation('账号资料或密码未满足身份服务策略，请修改后重新发起。');
    if (response.status !== 201) throw new ServiceUnavailableException('账号开通服务暂时不可用。');
    const location = response.headers.get('location') ?? '';
    const id = location.split('/').pop();
    if (!id) throw new ServiceUnavailableException('账号开通服务没有返回身份标识。');
    return { id };
  }

  async getUser(subject: string) {
    const config = this.configuration();
    const token = await this.token(config);
    const response = await this.raw(`${config.adminUrl}/users/${encodeURIComponent(subject)}`, { headers: { Authorization: `Bearer ${token}` } });
    if (response.status === 404) throw new NotFoundException('指定身份不存在，请核对 subject。');
    if (!response.ok) throw new ServiceUnavailableException('账号同步服务暂时不可用。');
    const account = await response.json();
    if (account.id !== subject || typeof account.username !== 'string' || typeof account.enabled !== 'boolean') throw new ServiceUnavailableException('账号同步服务返回了无效身份。');
    return { id: subject, username: account.username as string, displayName: typeof account.firstName === 'string' ? account.firstName : account.username as string,
      enabled: account.enabled as boolean, protectedIdentity: Boolean(account.serviceAccountClientId || account.federationLink) };
  }

  async learnerIdentity(subject: string) {
    const identity = await this.getUser(subject);
    const config = this.configuration();
    const token = await this.token(config);
    const headers = { Authorization: `Bearer ${token}` };
    const realmRoles = await this.request(`${config.adminUrl}/users/${encodeURIComponent(subject)}/role-mappings/realm/composite`, { headers });
    const clients = await this.request(`${config.adminUrl}/clients?clientId=realm-management&max=2`, { headers });
    if (!Array.isArray(realmRoles) || realmRoles.some(role => !role || typeof role.name !== 'string')
      || !Array.isArray(clients) || clients.length !== 1 || typeof clients[0]?.id !== 'string' || clients[0]?.clientId !== 'realm-management') {
      throw new ServiceUnavailableException('账号身份权限暂时无法核验。');
    }
    const clientRoles = await this.request(`${config.adminUrl}/users/${encodeURIComponent(subject)}/role-mappings/clients/${encodeURIComponent(clients[0].id)}/composite`, { headers });
    if (!Array.isArray(clientRoles) || clientRoles.some(role => !role || typeof role.name !== 'string')) throw new ServiceUnavailableException('账号身份权限暂时无法核验。');
    const privilegedRealm = realmRoles.some(role => role.name === 'admin' || role.name === 'platform_admin');
    return { ...identity, protectedIdentity: identity.protectedIdentity || privilegedRealm || clientRoles.length > 0 };
  }

  async deleteUser(subject: string) {
    const config = this.configuration();
    const token = await this.token(config);
    const response = await this.raw(`${config.adminUrl}/users/${encodeURIComponent(subject)}`, { method: 'DELETE', headers: { Authorization: `Bearer ${token}` } });
    if (response.status !== 404 && !response.ok) throw new ServiceUnavailableException('账号删除服务暂时不可用。');
  }

  async updateProfile(subject: string, displayName: string, username?: string) {
    if (!username) {
      return this.mutate(subject, '', 'PUT', { firstName: displayName });
    }
    const normalizedUsername = username.trim().toLowerCase();
    const config = this.configuration();
    const token = await this.token(config);
    const send = () => this.raw(`${config.adminUrl}/users/${encodeURIComponent(subject)}`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: normalizedUsername, firstName: displayName }),
    });
    let response = await send();
    if (response.status === 400) {
      await this.tryEnableEditUsername(config, token);
      response = await send();
    }
    if (response.status === 404) throw new NotFoundException('指定身份不存在，请核对 subject。');
    if (response.status === 409) throw new ConflictException('用户名已在身份服务中被占用，请更换用户名。');
    if (response.status === 400) throw new IdentityDirectoryValidation('用户名或姓名未满足身份服务策略，请修改后重试。');
    if (!response.ok) throw new ServiceUnavailableException('账号同步服务暂时不可用。');
    let verified = await this.getUser(subject);
    if (verified.username.toLowerCase() !== normalizedUsername) {
      await this.tryEnableEditUsername(config, token);
      const retry = await send();
      if (retry.status === 409) throw new ConflictException('用户名已在身份服务中被占用，请更换用户名。');
      if (retry.status === 400) throw new IdentityDirectoryValidation('用户名修改未满足身份服务策略，请检查格式或 Realm 配置。');
      if (!retry.ok) throw new ServiceUnavailableException('账号同步服务暂时不可用。');
      verified = await this.getUser(subject);
      if (verified.username.toLowerCase() !== normalizedUsername) {
        throw new ConflictException('身份服务未开启用户名修改（editUsernameAllowed），请更新 Realm 配置后重试。');
      }
    }
  }

  private async tryEnableEditUsername(config: Configuration, token: string) {
    try {
      await this.raw(config.adminUrl, {
        method: 'PUT',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ editUsernameAllowed: true }),
      });
    } catch {
      // Service account may lack manage-realm role; verification below handles it cleanly.
    }
  }

  setEnabled(subject: string, enabled: boolean) { return this.mutate(subject, '', 'PUT', { enabled }); }
  logout(subject: string) { return this.mutate(subject, '/logout', 'POST'); }
  resetPassword(subject: string, password: string) { return this.mutate(subject, '/reset-password', 'PUT', { type: 'password', value: password, temporary: false }); }

  private async mutate(subject: string, suffix: string, method: string, body?: Record<string, unknown>) {
    const config = this.configuration();
    const token = await this.token(config);
    const response = await this.raw(`${config.adminUrl}/users/${encodeURIComponent(subject)}${suffix}`, {
      method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    if (response.status === 404) throw new NotFoundException('指定身份不存在，请核对 subject。');
    if (response.status === 400) throw new IdentityDirectoryValidation('账号资料或密码未满足身份服务策略，请修改后重新发起。');
    if (!response.ok) throw new ServiceUnavailableException('账号同步服务暂时不可用。');
  }

  private configuration(): Configuration {
    const clientId = process.env.KEYCLOAK_PROVISIONER_CLIENT_ID?.trim();
    const clientSecret = process.env.KEYCLOAK_PROVISIONER_CLIENT_SECRET?.trim();
    const loginClient = process.env.OIDC_UNIFIED_CLIENT_ID?.trim() || 'cyber-range';
    const tokenUrl = process.env.OIDC_TOKEN_ENDPOINT?.trim();
    const base = process.env.KEYCLOAK_ADMIN_BASE_URL?.trim().replace(/\/$/, '');
    const realm = process.env.KEYCLOAK_REALM?.trim() || 'cyber-range';
    if (!clientId || !clientSecret || !tokenUrl || !base || clientId === loginClient) {
      throw new ServiceUnavailableException('账号开通服务未配置。');
    }
    return { clientId, clientSecret, tokenUrl, adminUrl: `${base}/admin/realms/${encodeURIComponent(realm)}` };
  }

  private token(config: Configuration) {
    return this.serviceToken.get(config, async (url, init) => {
      const body = await this.request(url, init);
      if (typeof body.access_token !== 'string' || typeof body.expires_in !== 'number') {
        throw new ServiceUnavailableException('账号开通服务暂时不可用。');
      }
      return { token: body.access_token, expiresIn: body.expires_in };
    });
  }

  private async request(url: string, init: RequestInit) {
    const response = await this.raw(url, init);
    if (!response.ok) throw new ServiceUnavailableException('账号开通服务暂时不可用。');
    return response.json();
  }

  private async raw(url: string, init: RequestInit) {
    try {
      return await fetch(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(5000) });
    } catch {
      throw new IdentityDirectoryTimeout('账号开通服务没有及时响应。');
    }
  }
}
